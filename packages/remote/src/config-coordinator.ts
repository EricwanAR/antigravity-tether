import * as vscode from "vscode";
import {
  CMD_LOCAL_DISCONNECT_TUNNEL,
  CONFIG_SECTION,
} from "@antigravity-tether/shared";
import type { RemoteRuntimeConfig } from "@antigravity-tether/shared";
import type { DaemonUdsClient } from "./daemon-client.ts";
import { ensureRemoteDaemon } from "./early-bind.ts";
import type { MachineSettingsManager } from "./machine-settings.ts";
import {
  buildEnsureDaemonOptions,
  DaemonPortMismatchError,
  getFailedRollbackKeys,
  hasNonPortConfigDiff,
  MultiWindowPortConflictError,
  readRuntimeConfig,
  SettingsRollbackError,
} from "./remote-config.ts";
import type { WrittenSettingSnapshot } from "./remote-config.ts";

export type ConfigCoordinatorMachineSettings = Pick<
  MachineSettingsManager,
  | "hasManagedMachineSettings"
  | "resetConverged"
  | "convergeMachineSettings"
  | "rollbackWrittenRemoteSettings"
>;

export type ConfigCoordinatorDaemonClient = Pick<
  DaemonUdsClient,
  | "isConnected"
  | "sendNotification"
  | "requestDaemonShutdown"
  | "detachUdsSocket"
  | "stopTimers"
  | "setSocketPath"
  | "connectToDaemon"
  | "scheduleDaemonReconnect"
>;

export interface ConfigCoordinatorDeps {
  locale: "en" | "zh";
  windowId: string;
  logger: vscode.LogOutputChannel;
  machineSettings: ConfigCoordinatorMachineSettings;
  daemonClient: ConfigCoordinatorDaemonClient;
  isStaleGeneration: (gen: number) => boolean;
  hasEstablishedDaemonSession: () => boolean;
  getActiveDaemonPorts: () => { proxyPort: number | null; tunnelPort: number | null };
  getRuntimeConfig: () => RemoteRuntimeConfig;
  setRuntimeConfig: (config: RemoteRuntimeConfig) => void;
  attachToDaemon: (gen: number) => Promise<unknown>;
  handleAttachFailure: (
    err: unknown,
    logPrefix: string,
    options?: { warnOnConflict?: boolean; showGenericErrorToast?: boolean },
  ) => void;
  syncPanelAndLocalState: () => void;
}

export class ConfigCoordinator {
  private readonly deps: ConfigCoordinatorDeps;

  constructor(deps: ConfigCoordinatorDeps) {
    this.deps = deps;
  }

  async applyNonPortConfigUpdate(
    nextConfig: RemoteRuntimeConfig,
    prevConfig: RemoteRuntimeConfig,
    gen: number,
  ): Promise<void> {
    this.deps.setRuntimeConfig(nextConfig);

    // H1: Without an established daemon session, only run Machine cleanup if disabling autoConfigureHttpProxy
    if (!this.deps.hasEstablishedDaemonSession()) {
      if (!nextConfig.autoConfigureHttpProxy && this.deps.machineSettings.hasManagedMachineSettings()) {
        await this.deps.machineSettings.convergeMachineSettings({ force: true });
      }
      if (!this.deps.isStaleGeneration(gen)) {
        this.deps.syncPanelAndLocalState();
      }
      return;
    }

    if (!this.deps.isStaleGeneration(gen) && this.deps.daemonClient.isConnected()) {
      this.deps.daemonClient.sendNotification({
        type: "UPDATE_CONFIG",
        config: nextConfig,
      });
    }

    const machineSettingChanged =
      nextConfig.remoteProxyPort !== prevConfig.remoteProxyPort ||
      nextConfig.tunnelPort !== prevConfig.tunnelPort ||
      nextConfig.autoConfigureHttpProxy !== prevConfig.autoConfigureHttpProxy;

    await this.deps.machineSettings.convergeMachineSettings({
      force: machineSettingChanged,
    });

    if (this.deps.isStaleGeneration(gen)) {
      return;
    }
    this.deps.syncPanelAndLocalState();
  }

  async reconfigureDaemonPorts(
    nextConfig: RemoteRuntimeConfig,
    prevConfig: RemoteRuntimeConfig,
    gen: number,
    writtenSnapshots: readonly WrittenSettingSnapshot[],
  ): Promise<void> {
    const activePorts = this.deps.getActiveDaemonPorts();
    const prevProxyPort = activePorts.proxyPort ?? prevConfig.remoteProxyPort;
    const prevTunnelPort = activePorts.tunnelPort ?? prevConfig.tunnelPort;
    const restoredConfig: RemoteRuntimeConfig = {
      ...prevConfig,
      remoteProxyPort: prevProxyPort,
      tunnelPort: prevTunnelPort,
    };

    this.deps.logger.info(
      `Reconfiguring remote daemon ports (${prevProxyPort}/${prevTunnelPort} -> ${nextConfig.remoteProxyPort}/${nextConfig.tunnelPort})`,
    );

    // H2 & M1: Request atomic sole-window shutdown BEFORE touching network/tunnel/runtimeConfig.
    // On "rejected" or "uncertain", keep existing UDS, Leader & MuxStreams 100% uninterrupted!
    const stopOutcome = await this.deps.daemonClient.requestDaemonShutdown("port-reconfigure", {
      onlyIfSoleWindow: true,
    });
    if (stopOutcome !== "accepted") {
      const { failedKeys } = await this.deps.machineSettings.rollbackWrittenRemoteSettings(
        writtenSnapshots,
      );
      await this.reconcileSurvivingNonPortSettings(gen, failedKeys);
      this.deps.syncPanelAndLocalState();
      const rollbackSuffix =
        failedKeys.length > 0
          ? this.deps.locale === "zh"
            ? `（部分设置回滚失败：${failedKeys.join(", ")}）`
            : ` (partial settings rollback failed for: ${failedKeys.join(", ")})`
          : "";
      if (stopOutcome === "rejected") {
        throw new MultiWindowPortConflictError(
          (this.deps.locale === "zh"
            ? `无法切换远端端口：另一窗口正在使用当前守护进程（${prevProxyPort}/${prevTunnelPort}）。`
            : `Cannot switch remote ports while another window is connected to the active daemon (${prevProxyPort}/${prevTunnelPort}).`) +
            rollbackSuffix,
          failedKeys,
        );
      }
      const uncertainMsg =
        (this.deps.locale === "zh"
          ? `无法确认当前守护进程已安全停止，已中止端口切换（保持 ${prevProxyPort}/${prevTunnelPort}）。`
          : `Could not confirm current daemon stopped safely; aborted port switch (keeping ${prevProxyPort}/${prevTunnelPort}).`) +
        rollbackSuffix;
      throw failedKeys.length > 0
        ? new SettingsRollbackError(uncertainMsg, failedKeys)
        : new Error(uncertainMsg);
    }

    if (this.deps.isStaleGeneration(gen)) {
      return;
    }

    let machineSettingsTouched = false;

    try {
      try {
        await vscode.commands.executeCommand(CMD_LOCAL_DISCONNECT_TUNNEL, {
          remoteWindowId: this.deps.windowId,
          reason: "port-reconfigure",
        });
      } catch {
        // Ignore if local extension isn't available
      }

      if (this.deps.isStaleGeneration(gen)) {
        return;
      }

      this.deps.setRuntimeConfig(nextConfig);
      const bootRes = await ensureRemoteDaemon(buildEnsureDaemonOptions(nextConfig));

      if (this.deps.isStaleGeneration(gen)) {
        return;
      }

      this.deps.daemonClient.setSocketPath(bootRes.socketPath);
      await this.deps.daemonClient.connectToDaemon(bootRes.socketPath, {
        proxyPort: nextConfig.remoteProxyPort,
        tunnelPort: nextConfig.tunnelPort,
      });

      if (this.deps.isStaleGeneration(gen)) {
        const cancelOutcome = await this.deps.daemonClient.requestDaemonShutdown(
          "port-reconfigure-cancelled",
          {
            onlyIfSoleWindow: true,
          },
        );
        if (cancelOutcome !== "accepted") {
          this.deps.daemonClient.detachUdsSocket(true);
        }
        return;
      }

      machineSettingsTouched =
        nextConfig.autoConfigureHttpProxy || this.deps.machineSettings.hasManagedMachineSettings();
      await this.deps.machineSettings.convergeMachineSettings({
        force: true,
      });

      if (this.deps.isStaleGeneration(gen)) {
        return;
      }

      this.deps.syncPanelAndLocalState();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.deps.logger.error(
        `Failed to switch daemon to ${nextConfig.remoteProxyPort}/${nextConfig.tunnelPort}: ${msg}; rolling back to ${prevProxyPort}/${prevTunnelPort}`,
      );

      if (this.deps.daemonClient.isConnected()) {
        const rbOutcome = await this.deps.daemonClient.requestDaemonShutdown(
          "port-reconfigure-rollback",
          {
            onlyIfSoleWindow: true,
          },
        );
        if (rbOutcome !== "accepted") {
          this.deps.daemonClient.detachUdsSocket(true);
        }
      } else {
        this.deps.daemonClient.detachUdsSocket(true);
      }

      this.deps.setRuntimeConfig(restoredConfig);

      // (2) Recover the old daemon FIRST so settings rollback errors can NEVER skip network recovery
      if (!this.deps.isStaleGeneration(gen)) {
        try {
          const recovered = await ensureRemoteDaemon(buildEnsureDaemonOptions(restoredConfig));
          if (!this.deps.isStaleGeneration(gen)) {
            this.deps.daemonClient.setSocketPath(recovered.socketPath);
            try {
              await this.deps.daemonClient.connectToDaemon(recovered.socketPath, {
                proxyPort: prevProxyPort,
                tunnelPort: prevTunnelPort,
              });
            } catch (recoverConnectErr) {
              if (recoverConnectErr instanceof DaemonPortMismatchError) {
                this.deps.daemonClient.detachUdsSocket(true);
              }
              throw recoverConnectErr;
            }
          }
        } catch (recoverErr) {
          this.deps.logger.error(
            `Failed to recover previous daemon: ${recoverErr instanceof Error ? recoverErr.message : String(recoverErr)}`,
          );
          if (!this.deps.isStaleGeneration(gen)) {
            this.deps.daemonClient.scheduleDaemonReconnect();
          }
        }
      }

      // (3) M2 & M3: Roll back recorded written snapshots with scope-exact globalValue guard
      const { failedKeys } = await this.deps.machineSettings.rollbackWrittenRemoteSettings(
        writtenSnapshots,
      );

      // (4) Independently restore / re-converge Machine settings if touched during failed switch,
      //     then apply any surviving non-port edits (M2) shared by both Panel & IDE Settings!
      if (machineSettingsTouched && !this.deps.isStaleGeneration(gen)) {
        await this.deps.machineSettings.convergeMachineSettings({
          force: true,
          isolateErrors: true,
        });
      }
      await this.reconcileSurvivingNonPortSettings(gen, failedKeys);

      this.deps.syncPanelAndLocalState();
      if (failedKeys.length > 0) {
        throw new SettingsRollbackError(
          `${msg} (partial settings rollback failed for: ${failedKeys.join(", ")})`,
          failedKeys,
        );
      }
      throw err instanceof Error ? err : new Error(msg);
    }
  }

  /**
   * M2: Re-reads persisted config after a failed port migration and applies any surviving
   * non-port edits (excluding keys whose own rollback failed) via `applyNonPortConfigUpdate()`.
   */
  async reconcileSurvivingNonPortSettings(
    gen: number,
    failedRollbackKeys: readonly string[],
  ): Promise<void> {
    if (this.deps.isStaleGeneration(gen)) {
      return;
    }
    const currentConfig = this.deps.getRuntimeConfig();
    const surviving = readRuntimeConfig(this.deps.logger);
    const failedSet = new Set(failedRollbackKeys);
    const activePorts = this.deps.getActiveDaemonPorts();
    const activeProxy = activePorts.proxyPort ?? currentConfig.remoteProxyPort;
    const activeTunnel = activePorts.tunnelPort ?? currentConfig.tunnelPort;
    const reconciled: RemoteRuntimeConfig = {
      ...surviving,
      remoteProxyPort: activeProxy,
      tunnelPort: activeTunnel,
      ...(failedSet.has("remoteIdleTimeoutMinutes")
        ? { remoteIdleTimeoutMinutes: currentConfig.remoteIdleTimeoutMinutes }
        : {}),
      ...(failedSet.has("bootQueueTimeoutMs")
        ? { bootQueueTimeoutMs: currentConfig.bootQueueTimeoutMs }
        : {}),
      ...(failedSet.has("autoConfigureHttpProxy")
        ? { autoConfigureHttpProxy: currentConfig.autoConfigureHttpProxy }
        : {}),
    };
    if (!hasNonPortConfigDiff(currentConfig, reconciled)) {
      return;
    }
    try {
      await this.applyNonPortConfigUpdate(reconciled, currentConfig, gen);
    } catch (reconcileErr) {
      this.deps.logger.error(
        `Failed to apply surviving non-port settings: ${reconcileErr instanceof Error ? reconcileErr.message : String(reconcileErr)}`,
      );
      this.deps.syncPanelAndLocalState();
    }
  }

  /**
   * H1, M2 & Convergence: Single unified config application & error routing shared by
   * `handleConfigurationChanged()` (`source: "settings"`) and `saveRemoteSettings()` (`source: "panel"`).
   */
  async applyRemoteConfigChange(
    nextConfig: RemoteRuntimeConfig,
    prevConfig: RemoteRuntimeConfig,
    gen: number,
    options: {
      source: "settings" | "panel";
      writtenSnapshots?: readonly WrittenSettingSnapshot[];
    },
  ): Promise<{ restarted: boolean }> {
    const hasSession = this.deps.hasEstablishedDaemonSession();
    const activePorts = this.deps.getActiveDaemonPorts();
    const activeProxy = activePorts.proxyPort ?? prevConfig.remoteProxyPort;
    const activeTunnel = activePorts.tunnelPort ?? prevConfig.tunnelPort;
    const portsChanged =
      nextConfig.remoteProxyPort !== activeProxy || nextConfig.tunnelPort !== activeTunnel;
    const machineConfigChanged =
      portsChanged ||
      nextConfig.remoteProxyPort !== prevConfig.remoteProxyPort ||
      nextConfig.tunnelPort !== prevConfig.tunnelPort ||
      nextConfig.autoConfigureHttpProxy !== prevConfig.autoConfigureHttpProxy;
    const isDirectAttach = !hasSession && (portsChanged || options.source === "panel");

    try {
      if (isDirectAttach) {
        this.deps.daemonClient.stopTimers();
        if (machineConfigChanged) {
          this.deps.machineSettings.resetConverged();
        }
        this.deps.setRuntimeConfig(nextConfig);
        await this.deps.attachToDaemon(gen);
        this.deps.syncPanelAndLocalState();
        return { restarted: true };
      }

      if (!portsChanged) {
        await this.applyNonPortConfigUpdate(nextConfig, prevConfig, gen);
        return { restarted: false };
      }

      const snapshots: readonly WrittenSettingSnapshot[] =
        options.writtenSnapshots ??
        (() => {
          const cfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
          const portSnaps: WrittenSettingSnapshot[] = [];
          if (nextConfig.remoteProxyPort !== activeProxy) {
            portSnaps.push({
              key: "remoteProxyPort",
              existed: true,
              globalValue: activeProxy,
              writtenGlobalValue: cfg.inspect<unknown>("remoteProxyPort")?.globalValue,
            });
          }
          if (nextConfig.tunnelPort !== activeTunnel) {
            portSnaps.push({
              key: "tunnelPort",
              existed: true,
              globalValue: activeTunnel,
              writtenGlobalValue: cfg.inspect<unknown>("tunnelPort")?.globalValue,
            });
          }
          return portSnaps;
        })();

      await this.reconfigureDaemonPorts(nextConfig, prevConfig, gen, snapshots);
      return { restarted: true };
    } catch (err) {
      if (options.source === "panel") {
        this.deps.syncPanelAndLocalState();
        throw err;
      }
      if (this.deps.isStaleGeneration(gen)) {
        return { restarted: false };
      }
      if (isDirectAttach) {
        this.deps.handleAttachFailure(err, "Failed to attach daemon on updated ports", {
          warnOnConflict: true,
          showGenericErrorToast: true,
        });
        return { restarted: false };
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (portsChanged) {
        const partialRollback = getFailedRollbackKeys(err).length > 0;
        void vscode.window.showErrorMessage(
          partialRollback
            ? this.deps.locale === "zh"
              ? `切换远端端口失败且部分设置未能回滚：${msg}`
              : `Failed to switch remote ports and settings rollback was incomplete: ${msg}`
            : this.deps.locale === "zh"
              ? `切换远端端口失败，已保持 ${activeProxy}/${activeTunnel}：${msg}`
              : `Failed to switch remote ports; keeping ${activeProxy}/${activeTunnel}: ${msg}`,
        );
        return { restarted: false };
      }
      this.deps.logger.error(`Failed to apply configuration update: ${msg}`);
      this.deps.syncPanelAndLocalState();
      return { restarted: false };
    }
  }
}
