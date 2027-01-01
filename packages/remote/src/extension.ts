import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import * as vscode from "vscode";
import {
  CMD_DISABLE_AND_CLEANUP,
  CMD_LOCAL_DISCONNECT_TUNNEL,
  CMD_LOCAL_NOTIFY_REMOTE_STATE,
  CMD_OPEN_PANEL,
  CMD_OPEN_SETTINGS,
  CMD_RECONNECT,
  CMD_REMOTE_SHOW_MENU,
  CMD_RESOLVE_PROXY_SCOPE_CONFLICT,
  CMD_RUN_DIAGNOSTICS,
  CMD_SHOW_LOCAL_LOGS,
  CMD_SHOW_REMOTE_LOGS,
  CMD_TOGGLE_PROXY_AGENT_TERMINAL,
  CMD_TOGGLE_ROUTING_MODE,
  CONFIG_SECTION,
  DEFAULT_CONFIG,
  DEFAULT_ROUTING_MODE,
  normalizeRoutingMode,
  resolveLocale,
  t,
  validateRemotePorts,
} from "@antigravity-tether/shared";
import type {
  DaemonRole,
  DaemonStatusSnapshot,
  DaemonToRemoteExtMessage,
  FullDiagnosticsReport,
  LocalProbeResult,
  LocalWorkerStatus,
  LogLevel,
  ProxyConflictReason,
  RemoteRuntimeConfig,
  RemoteStateNotification,
  RoutingMode,
} from "@antigravity-tether/shared";
import { ConfigCoordinator } from "./config-coordinator.ts";
import { DaemonUdsClient } from "./daemon-client.ts";
import {
  checkAntigravityIdeVersion,
  checkColdStartRunningAgy,
  runFullDiagnostics,
  showQuickPickMenu,
} from "./diagnostics.ts";
import { ensureRemoteDaemon } from "./early-bind.ts";
import type { EnsureRemoteDaemonResult } from "./early-bind.ts";
import { MachineSettingsManager } from "./machine-settings.ts";
import type {
  PanelStatePayload,
  RemoteSettingsUpdate,
  TetherPanelController,
} from "./panel.ts";
import {
  buildEnsureDaemonOptions,
  DaemonPortMismatchError,
  getProxyConflictReason,
  isUseLocalProxyConfigEnabled,
  MultiWindowPortConflictError,
  readRuntimeConfig,
  resolveExtensionVersionFromContext,
} from "./remote-config.ts";
import type { PanelModuleExports } from "./remote-config.ts";
import { TunnelConnector } from "./tunnel-connector.ts";

function loadPanelModule(): PanelModuleExports {
  // Kept external in esbuild (`--external:./panel.js`) so extension.ts stays ultra-minimal at startup
  const req = createRequire(__filename);
  return req("./panel.js") as PanelModuleExports;
}

class RemoteExtensionController implements vscode.Disposable {
  private readonly context: vscode.ExtensionContext;
  private readonly locale: "en" | "zh";
  private readonly windowId: string = randomUUID();
  private readonly extensionVersion: string;
  private readonly logger: vscode.LogOutputChannel;

  private readonly machineSettings: MachineSettingsManager;
  private readonly daemonClient: DaemonUdsClient;
  private readonly tunnelConnector: TunnelConnector;
  private readonly configCoordinator: ConfigCoordinator;

  private runtimeConfig: RemoteRuntimeConfig;
  private activeDaemonProxyPort: number | null = null;
  private activeDaemonTunnelPort: number | null = null;
  private role: DaemonRole | null = null;
  private activeTokenHex = "";
  private remoteStatus: DaemonStatusSnapshot | null = null;
  private localStatus: LocalWorkerStatus | null = null;
  private localProbe: LocalProbeResult | null = null;
  private lastDiagnostics: FullDiagnosticsReport | null = null;
  private runningDiagnostics = false;
  private disabled = false;
  private disposed = false;
  private conflictReason: ProxyConflictReason | null = null;
  private conflictNotified = false;
  private lastNotifiedLocalStateKey: string | null = null;

  private lifecycleChain: Promise<void> = Promise.resolve();
  private lifecycleGeneration = 0;
  private suppressConfigEventsDepth = 0;

  private panel: TetherPanelController | null = null;

  constructor(context: vscode.ExtensionContext, initialConfig: RemoteRuntimeConfig) {
    this.context = context;
    this.locale = resolveLocale(vscode.env.language);
    this.runtimeConfig = initialConfig;
    this.extensionVersion = resolveExtensionVersionFromContext(context);
    this.logger = vscode.window.createOutputChannel("Antigravity Tether (Remote)", { log: true });
    this.logger.info(
      `Activating Antigravity Tether (Remote) v${this.extensionVersion} (windowId=${this.windowId}, proxyPort=${initialConfig.remoteProxyPort}, tunnelPort=${initialConfig.tunnelPort})`,
    );

    this.machineSettings = new MachineSettingsManager({
      context: this.context,
      logger: this.logger,
      getRuntimeConfig: () => this.runtimeConfig,
      runWithSuppressedConfigEvents: (fn) => this.runWithSuppressedConfigEvents(fn),
      onConvergenceError: () => this.syncPanelAndLocalState(),
    });

    this.daemonClient = new DaemonUdsClient({
      windowId: this.windowId,
      extensionPath: this.context.extensionPath,
      extensionVersion: this.extensionVersion,
      logger: this.logger,
      getRuntimeConfig: () => this.runtimeConfig,
      getLifecycleGeneration: () => this.lifecycleGeneration,
      shouldReconnect: () => !this.disposed && !this.disabled && this.conflictReason === null,
      onMessage: (msg, matchedPending) => this.handleDaemonMessage(msg, matchedPending),
      onUserDisabledShutdown: () => {
        this.disabled = true;
        this.lifecycleGeneration += 1;
        this.machineSettings.resetConverged();
        this.clearActiveDaemonSession();
        this.syncPanelAndLocalState();
      },
      onUnexpectedClose: () => {
        if (this.remoteStatus) {
          this.remoteStatus = {
            ...this.remoteStatus,
            tunnelState: "reconnecting",
            tunnelRttMs: null,
          };
        }
        this.syncPanelAndLocalState();
      },
      onReconnectTick: (gen) => {
        if (this.isStaleGeneration(gen)) {
          return;
        }
        void this.enqueueLifecycle(async () => {
          if (this.isStaleGeneration(gen)) {
            return;
          }
          try {
            await this.attachToDaemon(gen);
          } catch (err) {
            if (!this.isStaleGeneration(gen)) {
              this.handleAttachFailure(err, "Daemon reconnect failed");
            }
          }
        });
      },
    });

    this.tunnelConnector = new TunnelConnector({
      locale: this.locale,
      windowId: this.windowId,
      logger: this.logger,
      isInactive: () => this.disposed || this.disabled,
      getRole: () => this.role,
      getRemoteTunnelState: () => this.remoteStatus?.tunnelState,
      getRemoteProxyPort: () => this.runtimeConfig.remoteProxyPort,
      isDaemonConnected: () => this.daemonClient.isConnected(),
      claimLeaderForAuthRefresh: () =>
        this.daemonClient.sendDaemonRequest({
          type: "CLAIM_LEADER",
          windowId: this.windowId,
          force: true,
        }),
      onTokenRefreshed: (tokenHex) => {
        this.activeTokenHex = tokenHex;
      },
      onLocalStatusUpdated: (status) => {
        this.localStatus = status;
      },
      onLocalProbeUpdated: (probe) => {
        this.localProbe = probe;
      },
      onSyncState: (resetLocalNotifyKey) => {
        if (resetLocalNotifyKey) {
          this.lastNotifiedLocalStateKey = null;
        }
        this.syncPanelAndLocalState();
      },
      onPostPanelState: () => {
        this.panel?.postState(this.getPanelState());
      },
      onRequestReconnect: () => {
        void this.reconnectTunnel();
      },
    });

    this.configCoordinator = new ConfigCoordinator({
      locale: this.locale,
      windowId: this.windowId,
      logger: this.logger,
      isStaleGeneration: (gen) => this.isStaleGeneration(gen),
      hasEstablishedDaemonSession: () => this.hasEstablishedDaemonSession(),
      getActiveDaemonPorts: () => ({
        proxyPort: this.activeDaemonProxyPort,
        tunnelPort: this.activeDaemonTunnelPort,
      }),
      getRuntimeConfig: () => this.runtimeConfig,
      setRuntimeConfig: (config) => {
        this.runtimeConfig = config;
      },
      hasManagedMachineSettings: () => this.machineSettings.hasManagedMachineSettings(),
      resetMachineSettingsConverged: () => this.machineSettings.resetConverged(),
      convergeMachineSettings: (options) => this.machineSettings.convergeMachineSettings(options),
      rollbackWrittenRemoteSettings: (written) =>
        this.machineSettings.rollbackWrittenRemoteSettings(written),
      isDaemonConnected: () => this.daemonClient.isConnected(),
      sendDaemonNotification: (msg) => this.daemonClient.sendNotification(msg),
      requestDaemonShutdown: (reason, options) =>
        this.daemonClient.requestDaemonShutdown(reason, options),
      detachUdsSocket: (destroy) => this.daemonClient.detachUdsSocket(destroy),
      stopTimers: () => this.daemonClient.stopTimers(),
      setSocketPath: (path) => this.daemonClient.setSocketPath(path),
      connectToDaemon: (socketPath, expectedPorts) =>
        this.daemonClient.connectToDaemon(socketPath, expectedPorts),
      attachToDaemon: (gen) => this.attachToDaemon(gen),
      handleAttachFailure: (err, logPrefix, options) =>
        this.handleAttachFailure(err, logPrefix, options),
      scheduleDaemonReconnect: () => this.daemonClient.scheduleDaemonReconnect(),
      syncPanelAndLocalState: () => this.syncPanelAndLocalState(),
    });
  }

  register(subscriptions: vscode.Disposable[]): void {
    subscriptions.push(
      this.logger,
      vscode.commands.registerCommand(CMD_REMOTE_SHOW_MENU, () => this.showQuickPickMenu()),
      vscode.commands.registerCommand(CMD_OPEN_PANEL, () => this.openPanel()),
      vscode.commands.registerCommand(CMD_TOGGLE_PROXY_AGENT_TERMINAL, () =>
        this.toggleProxyAgentTerminal(),
      ),
      vscode.commands.registerCommand(CMD_TOGGLE_ROUTING_MODE, () => this.toggleRoutingMode()),
      vscode.commands.registerCommand(CMD_RUN_DIAGNOSTICS, () => this.runDiagnostics(true)),
      vscode.commands.registerCommand(CMD_RECONNECT, () => this.reconnectTunnel()),
      vscode.commands.registerCommand(CMD_SHOW_REMOTE_LOGS, () => {
        this.logger.show(true);
      }),
      vscode.commands.registerCommand(CMD_OPEN_SETTINGS, (query?: unknown) =>
        this.openIdeSettings(typeof query === "string" ? query : undefined),
      ),
      vscode.commands.registerCommand(CMD_DISABLE_AND_CLEANUP, () => this.disableAndCleanup()),
      vscode.commands.registerCommand(CMD_RESOLVE_PROXY_SCOPE_CONFLICT, () =>
        this.resolveProxyScopeConflict(),
      ),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (
          event.affectsConfiguration(CONFIG_SECTION) ||
          event.affectsConfiguration("http.useLocalProxyConfiguration")
        ) {
          void this.handleConfigurationChanged();
        }
      }),
      this,
    );
  }

  async initialize(daemonBootPromise: Promise<EnsureRemoteDaemonResult> | null): Promise<void> {
    checkAntigravityIdeVersion(this.logger, this.locale);
    const gen = this.lifecycleGeneration;

    await this.enqueueLifecycle(async () => {
      if (this.isStaleGeneration(gen)) {
        return;
      }
      const conflict = getProxyConflictReason(this.runtimeConfig);
      if (conflict !== null || daemonBootPromise === null) {
        this.conflictReason = conflict;
        this.syncPanelAndLocalState();
        if (conflict !== null) {
          this.notifyProxyScopeConflict();
        }
        return;
      }
      try {
        const bootResult = await this.attachToDaemon(gen, { bootPromise: daemonBootPromise });
        if (bootResult?.coldStart && !this.isStaleGeneration(gen)) {
          checkColdStartRunningAgy(this.logger, this.locale);
        }
      } catch (err) {
        if (!this.isStaleGeneration(gen)) {
          this.handleAttachFailure(err, "Failed to initialize remote daemon", {
            warnOnConflict: true,
          });
        }
      }
    });
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.lifecycleGeneration += 1;
    this.daemonClient.sendStatsSubscription(false);
    this.daemonClient.rejectAllPending(new Error("Extension deactivated"));
    this.daemonClient.detachUdsSocket(true);
    if (this.panel) {
      const activePanel = this.panel;
      this.panel = null;
      activePanel.dispose();
    }
  }

  private isStaleGeneration(gen: number): boolean {
    return this.disposed || this.disabled || gen !== this.lifecycleGeneration;
  }

  private hasEstablishedDaemonSession(): boolean {
    return this.activeDaemonProxyPort !== null && this.activeDaemonTunnelPort !== null;
  }

  private clearActiveDaemonSession(): void {
    this.activeDaemonProxyPort = null;
    this.activeDaemonTunnelPort = null;
    this.machineSettings.resetConverged();
    this.remoteStatus = null;
    this.role = null;
    this.activeTokenHex = "";
  }

  private handleAttachFailure(
    err: unknown,
    logPrefix: string,
    options?: { warnOnConflict?: boolean; showGenericErrorToast?: boolean },
  ): void {
    const msg = err instanceof Error ? err.message : String(err);
    this.logger.error(`${logPrefix}: ${msg}`);
    this.syncPanelAndLocalState();
    if (err instanceof MultiWindowPortConflictError) {
      if (options?.warnOnConflict) {
        void vscode.window.showWarningMessage(msg);
      }
      return;
    }
    if (options?.showGenericErrorToast) {
      void vscode.window.showErrorMessage(msg);
    }
    this.daemonClient.scheduleDaemonReconnect();
  }

  /**
   * Unified daemon attach shared by `initialize()`, automatic reconnect, and manual reconnect.
   */
  private async attachToDaemon(
    gen: number,
    options?: { bootPromise?: Promise<EnsureRemoteDaemonResult> },
  ): Promise<EnsureRemoteDaemonResult | null> {
    let bootResult = options?.bootPromise
      ? await options.bootPromise
      : await ensureRemoteDaemon(buildEnsureDaemonOptions(this.runtimeConfig));
    if (this.isStaleGeneration(gen)) {
      return null;
    }

    const expectedPorts = {
      proxyPort: this.runtimeConfig.remoteProxyPort,
      tunnelPort: this.runtimeConfig.tunnelPort,
    };

    this.daemonClient.setSocketPath(bootResult.socketPath);
    this.logger.info(
      `Remote daemon ready (coldStart=${bootResult.coldStart}, socketPath=${bootResult.socketPath}, daemonPid=${bootResult.daemonPid ?? "?"}, earlySockets=${bootResult.earlySocketsTransferred})`,
    );

    try {
      await this.daemonClient.connectToDaemon(bootResult.socketPath, expectedPorts);
    } catch (err) {
      if (!(err instanceof DaemonPortMismatchError)) {
        throw err;
      }

      // H1/H2/H3: Atomically shut down mismatched daemon ONLY if sole window;
      // on confirmed conflict detach AND clear stale active ports so the user can recover!
      const stopOutcome = await this.daemonClient.requestDaemonShutdown("port-mismatch-restart", {
        onlyIfSoleWindow: true,
      });
      if (stopOutcome !== "accepted") {
        this.daemonClient.detachUdsSocket(true);
        if (stopOutcome === "rejected") {
          this.clearActiveDaemonSession();
          throw new MultiWindowPortConflictError(
            this.locale === "zh"
              ? `远端端口冲突：另一窗口正在使用端口 ${err.actualProxyPort}/${err.actualTunnelPort}（当前配置为 ${expectedPorts.proxyPort}/${expectedPorts.tunnelPort}），请保持多窗口端口一致或先关闭其它窗口。`
              : `Remote port conflict: another window is actively using daemon ports ${err.actualProxyPort}/${err.actualTunnelPort} (configured ${expectedPorts.proxyPort}/${expectedPorts.tunnelPort}).`,
          );
        }
        throw new Error(
          `Unable to confirm shutdown of mismatched daemon on ${err.actualProxyPort}/${err.actualTunnelPort}`,
        );
      }
      if (this.isStaleGeneration(gen)) {
        return null;
      }

      bootResult = await ensureRemoteDaemon(buildEnsureDaemonOptions(this.runtimeConfig));
      if (this.isStaleGeneration(gen)) {
        return null;
      }
      this.daemonClient.setSocketPath(bootResult.socketPath);
      try {
        await this.daemonClient.connectToDaemon(bootResult.socketPath, expectedPorts);
      } catch (retryErr) {
        if (retryErr instanceof DaemonPortMismatchError) {
          this.daemonClient.detachUdsSocket(true);
          this.clearActiveDaemonSession();
        }
        throw retryErr;
      }
    }

    if (this.isStaleGeneration(gen)) {
      this.daemonClient.detachUdsSocket(true);
      return null;
    }

    await this.machineSettings.convergeMachineSettings({ isolateErrors: true });
    return bootResult;
  }

  private async runWithSuppressedConfigEvents<T>(fn: () => Promise<T>): Promise<T> {
    this.suppressConfigEventsDepth += 1;
    try {
      return await fn();
    } finally {
      this.suppressConfigEventsDepth = Math.max(0, this.suppressConfigEventsDepth - 1);
    }
  }

  private enqueueLifecycle<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.lifecycleChain.then(fn, fn);
    this.lifecycleChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private openIdeSettings(query?: string): Promise<void> {
    const filter = query && query.trim().length > 0 ? query.trim() : CONFIG_SECTION;
    return Promise.resolve(
      vscode.commands.executeCommand("workbench.action.openSettings", filter),
    ).then(() => undefined);
  }

  private notifyProxyScopeConflict(force = false): void {
    if ((!force && this.conflictNotified) || this.disposed || this.disabled) {
      return;
    }
    this.conflictNotified = true;
    const actionLabel = t(this.locale, "notify.action.disableLocalProxyConfig");
    void vscode.window
      .showWarningMessage(t(this.locale, "notify.proxyScopeConflict"), actionLabel)
      .then((choice) => {
        if (choice === actionLabel) {
          void this.resolveProxyScopeConflict();
        }
      });
  }

  private async resolveProxyScopeConflict(): Promise<void> {
    try {
      await vscode.workspace
        .getConfiguration("http")
        .update("useLocalProxyConfiguration", false, vscode.ConfigurationTarget.Global);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`Failed to disable http.useLocalProxyConfiguration: ${msg}`);
      void vscode.window.showErrorMessage(
        this.locale === "zh"
          ? `无法关闭 http.useLocalProxyConfiguration：${msg}`
          : `Failed to disable http.useLocalProxyConfiguration: ${msg}`,
      );
      return;
    }
    if (this.conflictReason !== null && !isUseLocalProxyConfigEnabled()) {
      void this.handleConfigurationChanged();
    }
  }

  private async enterProxyScopeConflict(reason: ProxyConflictReason): Promise<void> {
    this.conflictReason = reason;
    this.lifecycleGeneration += 1;
    this.machineSettings.resetConverged();
    this.daemonClient.stopTimers();

    try {
      await vscode.commands.executeCommand(CMD_LOCAL_DISCONNECT_TUNNEL, {
        remoteWindowId: this.windowId,
        reason: "proxy-scope-conflict",
      });
    } catch {
      // Ignore if local extension isn't available
    }

    if (this.daemonClient.isConnected()) {
      const stopOutcome = await this.daemonClient.requestDaemonShutdown("proxy-scope-conflict", {
        onlyIfSoleWindow: true,
      });
      if (stopOutcome !== "accepted") {
        this.daemonClient.detachUdsSocket(true);
      }
    } else if (this.daemonClient.hasSocket()) {
      this.daemonClient.detachUdsSocket(true);
    }

    this.clearActiveDaemonSession();
    this.syncPanelAndLocalState();
    this.notifyProxyScopeConflict();
  }

  private forwardDaemonLog(level: LogLevel, message: string): void {
    this.logger[level](`[daemon] ${message}`);
  }

  private handleDaemonMessage(msg: DaemonToRemoteExtMessage, matchedPending: boolean): void {
    switch (msg.type) {
      case "WELCOME": {
        this.role = msg.role;
        this.remoteStatus = msg.status;
        this.activeDaemonProxyPort = msg.proxyPort;
        this.activeDaemonTunnelPort = msg.tunnelPort;
        this.logger.info(
          `Received WELCOME from daemon PID ${msg.daemonPid} (role=${msg.role}, proxy=${msg.proxyPort}, tunnel=${msg.tunnelPort}, classifier=${msg.status.classifierMode})`,
        );
        // M4: Defer SUBSCRIBE_STATS until verified WELCOME (never subscribe on mismatched daemon)
        if (this.panel) {
          this.daemonClient.sendStatsSubscription(true);
        }
        if (msg.role === "leader" && msg.tokenHex) {
          this.activeTokenHex = msg.tokenHex;
          void this.tunnelConnector.establishReverseTunnel(msg.tunnelPort, msg.tokenHex);
        }
        this.syncPanelAndLocalState();
        break;
      }

      case "ROLE_ASSIGNED": {
        this.role = msg.role;
        this.logger.info(
          `Role updated: ${msg.role} (leader=${msg.leaderWindowId ?? "none"}, reason=${msg.reason ?? "-"})`,
        );
        const tunnelPort =
          this.activeDaemonTunnelPort ??
          this.remoteStatus?.tunnelPort ??
          this.runtimeConfig.tunnelPort;
        if (msg.role === "leader" && msg.tokenHex) {
          this.activeTokenHex = msg.tokenHex;
          // L1: Only unsolicited daemon pushes trigger establishReverseTunnel here; matched
          // CLAIM_LEADER callers (reconnectTunnel / auth refresh) own their single await call!
          if (!matchedPending) {
            void this.tunnelConnector.establishReverseTunnel(tunnelPort, msg.tokenHex, {
              releaseStaleForwardFirst: msg.reason === "leader-disconnected-failover",
            });
          }
        } else if (msg.role === "standby") {
          this.activeTokenHex = "";
          // Multi-window (3+ windows) failover: release this Standby window's refcount on the
          // departed Leader's stale IDE SharedProcessTunnel (both UDS-first and Mux-TCP-first
          // disconnect orders) so the newly promoted Leader can recreate a fresh tunnel.
          if (
            msg.reason === "leader-disconnected-failover" ||
            msg.reason === "tunnel-lost-failover"
          ) {
            void this.tunnelConnector.releaseIdeTunnelForward(
              tunnelPort,
              "standby-failover-release",
            );
          }
        }
        this.syncPanelAndLocalState();
        break;
      }

      case "TUNNEL_LOST": {
        this.logger.warn(`Tunnel lost: ${msg.reason}`);
        if (this.remoteStatus) {
          this.remoteStatus = {
            ...this.remoteStatus,
            tunnelState: "reconnecting",
            tunnelRttMs: null,
          };
        }
        this.syncPanelAndLocalState();
        break;
      }

      case "STATUS_UPDATE": {
        this.remoteStatus = msg.status;
        if (msg.status.tunnelState === "connected") {
          this.tunnelConnector.resetStaleTunnelNotified();
        }
        this.syncPanelAndLocalState();
        break;
      }

      case "LOG": {
        this.forwardDaemonLog(msg.level, msg.message);
        break;
      }

      case "SHUTTING_DOWN": {
        this.daemonClient.setLastShutdownReason(msg.reason);
        this.logger.info(`Daemon announced shutdown (reason=${msg.reason})`);
        if (msg.reason === "user-disabled") {
          // H9: Sibling window disabled Tether — enter disabled state immediately and never auto-respawn!
          this.disabled = true;
          this.lifecycleGeneration += 1;
          this.machineSettings.resetConverged();
          this.daemonClient.detachUdsSocket(true);
          this.clearActiveDaemonSession();
          this.syncPanelAndLocalState();
          return;
        }
        if (
          !this.disabled &&
          this.conflictReason === null &&
          msg.reason !== "port-reconfigure" &&
          msg.reason !== "proxy-scope-conflict"
        ) {
          this.daemonClient.scheduleDaemonReconnect();
        }
        break;
      }

      case "DIAGNOSTICS_RESULT":
      case "SHUTDOWN_RESULT":
        break;

      case "ERROR":
        this.logger.error(`Daemon IPC error [${msg.code}]: ${msg.message}`);
        break;
    }
  }

  private syncPanelAndLocalState(): void {
    if (this.panel) {
      this.panel.postState(this.getPanelState());
    }

    const payload: RemoteStateNotification = {
      windowId: this.windowId,
      role: this.role,
      tunnelState:
        this.disabled || this.conflictReason !== null
          ? "disconnected"
          : (this.remoteStatus?.tunnelState ?? "connecting"),
      tunnelRttMs:
        this.disabled || this.conflictReason !== null
          ? null
          : (this.remoteStatus?.tunnelRttMs ?? null),
      proxyAgentTerminal: this.runtimeConfig.proxyAgentTerminal,
      classifierMode: this.remoteStatus?.classifierMode,
      routingMode: this.remoteStatus?.routingMode ?? this.runtimeConfig.routingMode,
      logLevel: this.remoteStatus?.logLevel ?? this.runtimeConfig.logLevel,
      remoteProxyPort: this.remoteStatus?.proxyPort ?? this.runtimeConfig.remoteProxyPort,
      tunnelPort: this.remoteStatus?.tunnelPort ?? this.runtimeConfig.tunnelPort,
      disabled: this.disabled,
      conflictReason: this.conflictReason,
    };

    const stateKey = JSON.stringify(payload);
    if (stateKey === this.lastNotifiedLocalStateKey) {
      return;
    }
    this.lastNotifiedLocalStateKey = stateKey;

    void Promise.resolve(
      vscode.commands.executeCommand(CMD_LOCAL_NOTIFY_REMOTE_STATE, payload),
    ).catch(() => {
      // Local extension may still be activating; allow retry on next state update
      if (this.lastNotifiedLocalStateKey === stateKey) {
        this.lastNotifiedLocalStateKey = null;
      }
    });
  }

  private async handleConfigurationChanged(): Promise<void> {
    if (this.suppressConfigEventsDepth > 0) {
      return;
    }

    await this.enqueueLifecycle(async () => {
      if (this.disposed) {
        return;
      }
      const gen = this.lifecycleGeneration;
      const prevConfig = {
        ...this.runtimeConfig,
        directDomains: [...this.runtimeConfig.directDomains],
        proxyDomains: [...this.runtimeConfig.proxyDomains],
      };
      const nextConfig = readRuntimeConfig(this.logger);
      const nextConflict = getProxyConflictReason(nextConfig);

      this.logger.info(
        `Configuration changed (routingMode=${nextConfig.routingMode}, proxyAgentTerminal=${nextConfig.proxyAgentTerminal}, logLevel=${nextConfig.logLevel}, autoConfigureHttpProxy=${nextConfig.autoConfigureHttpProxy}, ports=${nextConfig.remoteProxyPort}/${nextConfig.tunnelPort}, conflict=${nextConflict ?? "none"})`,
      );

      if (this.disabled) {
        this.runtimeConfig = nextConfig;
        this.conflictReason = nextConflict;
        this.syncPanelAndLocalState();
        return;
      }

      if (nextConflict !== null) {
        const wasActive =
          this.conflictReason === null ||
          this.hasEstablishedDaemonSession() ||
          this.daemonClient.hasSocket();
        this.runtimeConfig = nextConfig;
        if (wasActive) {
          await this.enterProxyScopeConflict(nextConflict);
        } else {
          this.conflictReason = nextConflict;
          this.syncPanelAndLocalState();
          this.notifyProxyScopeConflict();
        }
        return;
      }

      if (nextConflict === null && this.conflictReason !== null) {
        this.conflictReason = null;
        this.conflictNotified = false;
        this.machineSettings.resetConverged();
        this.runtimeConfig = nextConfig;
        this.syncPanelAndLocalState();
        try {
          const bootResult = await this.attachToDaemon(gen);
          if (bootResult?.coldStart && !this.isStaleGeneration(gen)) {
            checkColdStartRunningAgy(this.logger, this.locale);
          }
        } catch (err) {
          if (!this.isStaleGeneration(gen)) {
            this.handleAttachFailure(
              err,
              "Failed to start remote daemon after resolving proxy scope conflict",
              { warnOnConflict: true },
            );
          }
        }
        return;
      }

      await this.configCoordinator.applyRemoteConfigChange(nextConfig, prevConfig, gen, {
        source: "settings",
      });
    });
  }

  private async updateLiveConfigSetting<K extends "proxyAgentTerminal" | "routingMode" | "logLevel">(
    key: K,
    computeNext: (cfg: vscode.WorkspaceConfiguration) => RemoteRuntimeConfig[K],
  ): Promise<void> {
    await this.enqueueLifecycle(async () => {
      if (this.disposed) {
        return;
      }
      const cfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
      const next = computeNext(cfg);
      await this.runWithSuppressedConfigEvents(async () => {
        await cfg.update(key, next, vscode.ConfigurationTarget.Global);
      });
      this.runtimeConfig[key] = next;
      if (!this.disabled && this.daemonClient.isConnected()) {
        this.daemonClient.sendNotification({
          type: "UPDATE_CONFIG",
          config: { [key]: next },
        });
      }
      this.syncPanelAndLocalState();
    });
  }

  private toggleProxyAgentTerminal(explicitNext?: boolean): Promise<void> {
    return this.updateLiveConfigSetting("proxyAgentTerminal", (cfg) =>
      typeof explicitNext === "boolean"
        ? explicitNext
        : !cfg.get<boolean>("proxyAgentTerminal", DEFAULT_CONFIG.proxyAgentTerminal),
    );
  }

  private setRoutingMode(explicitNext?: RoutingMode): Promise<void> {
    return this.updateLiveConfigSetting("routingMode", (cfg) => {
      const current = normalizeRoutingMode(
        cfg.get<string>("routingMode", this.runtimeConfig.routingMode ?? DEFAULT_ROUTING_MODE),
      );
      return explicitNext ?? (current === "domain" ? "auto" : "domain");
    });
  }

  private toggleRoutingMode(): Promise<void> {
    return this.setRoutingMode();
  }

  private setLogLevel(level: LogLevel): Promise<void> {
    return this.updateLiveConfigSetting("logLevel", () => level);
  }

  private async saveRemoteSettings(
    settings: RemoteSettingsUpdate,
  ): Promise<{ restarted: boolean; pendingEnable?: boolean }> {
    const portErr = validateRemotePorts(settings.remoteProxyPort, settings.tunnelPort);
    if (portErr !== null) {
      throw new Error(portErr);
    }

    return this.enqueueLifecycle(async () => {
      if (this.disposed) {
        return { restarted: false };
      }
      const gen = this.lifecycleGeneration;
      const prevConfig: RemoteRuntimeConfig = {
        ...this.runtimeConfig,
        directDomains: [...this.runtimeConfig.directDomains],
        proxyDomains: [...this.runtimeConfig.proxyDomains],
      };
      const nextConfig: RemoteRuntimeConfig = {
        ...this.runtimeConfig,
        ...settings,
      };

      const writtenSnapshots = await this.machineSettings.writeChangedRemoteSettings(settings);
      const nextConflict = getProxyConflictReason(nextConfig);

      if (this.disabled) {
        this.runtimeConfig = nextConfig;
        this.conflictReason = nextConflict;
        this.syncPanelAndLocalState();
        return { restarted: false, pendingEnable: true };
      }

      if (this.isStaleGeneration(gen)) {
        return { restarted: false };
      }

      if (nextConflict !== null) {
        const wasActive =
          this.conflictReason === null ||
          this.hasEstablishedDaemonSession() ||
          this.daemonClient.hasSocket();
        this.runtimeConfig = nextConfig;
        if (wasActive) {
          await this.enterProxyScopeConflict(nextConflict);
        } else {
          this.conflictReason = nextConflict;
          this.syncPanelAndLocalState();
          this.notifyProxyScopeConflict();
        }
        return { restarted: false };
      }

      if (nextConflict === null && this.conflictReason !== null) {
        this.conflictReason = null;
        this.conflictNotified = false;
        this.machineSettings.resetConverged();
        this.runtimeConfig = nextConfig;
        await this.attachToDaemon(gen);
        this.syncPanelAndLocalState();
        return { restarted: true };
      }

      return this.configCoordinator.applyRemoteConfigChange(nextConfig, prevConfig, gen, {
        source: "panel",
        writtenSnapshots,
      });
    });
  }

  private async reconnectTunnel(): Promise<void> {
    const wasDisabled = this.disabled;
    if (wasDisabled) {
      this.disabled = false;
      this.lifecycleGeneration += 1;
      this.machineSettings.resetConverged();
    }
    const gen = this.lifecycleGeneration;

    await this.enqueueLifecycle(async () => {
      if (this.isStaleGeneration(gen)) {
        return;
      }

      // M3: Reload persisted config from disk when re-enabling after disabled state
      if (wasDisabled) {
        this.runtimeConfig = readRuntimeConfig(this.logger);
      }

      const conflict = getProxyConflictReason(this.runtimeConfig);
      if (conflict !== null) {
        this.conflictReason = conflict;
        this.syncPanelAndLocalState();
        this.notifyProxyScopeConflict(true);
        return;
      }

      if (this.conflictReason !== null) {
        this.conflictReason = null;
        this.conflictNotified = false;
      }

      this.daemonClient.setLastShutdownReason(null);
      this.syncPanelAndLocalState();

      if (!this.daemonClient.isConnected()) {
        await this.attachToDaemon(gen);
        return;
      }

      await this.machineSettings.convergeMachineSettings({ isolateErrors: true });
      if (this.isStaleGeneration(gen)) {
        return;
      }

      try {
        const reply = await this.daemonClient.sendDaemonRequest({
          type: "CLAIM_LEADER",
          windowId: this.windowId,
          force: true,
        });
        if (this.isStaleGeneration(gen)) {
          return;
        }
        if (reply.type === "ROLE_ASSIGNED" && reply.role === "leader" && reply.tokenHex) {
          const tunnelPort =
            this.activeDaemonTunnelPort ??
            this.remoteStatus?.tunnelPort ??
            this.runtimeConfig.tunnelPort;
          await this.tunnelConnector.establishReverseTunnel(tunnelPort, reply.tokenHex, {
            releaseStaleForwardFirst: this.remoteStatus?.tunnelState !== "connected",
          });
        }
      } catch {
        if (!this.isStaleGeneration(gen) && this.activeTokenHex) {
          const tunnelPort = this.remoteStatus?.tunnelPort ?? this.runtimeConfig.tunnelPort;
          await this.tunnelConnector.establishReverseTunnel(tunnelPort, this.activeTokenHex);
        }
      }
    });
  }

  private async disableAndCleanup(): Promise<void> {
    const confirmLabel = t(this.locale, "notify.action.confirmCleanup");
    const choice = await vscode.window.showWarningMessage(
      t(this.locale, "notify.confirmCleanup"),
      confirmLabel,
    );
    if (choice !== confirmLabel) {
      return;
    }

    this.disabled = true;
    this.lifecycleGeneration += 1;
    this.machineSettings.resetConverged();
    this.daemonClient.setLastShutdownReason("user-disabled");
    this.daemonClient.stopTimers();

    await this.enqueueLifecycle(async () => {
      if (this.disposed || !this.disabled) {
        return;
      }

      this.logger.info("Disabling Antigravity Tether and restoring managed settings");

      // M4: Restore errors must NEVER leave disconnect / daemon shutdown half-completed
      let restoreError: string | null = null;
      try {
        await this.machineSettings.restoreMachineSettings();
      } catch (err) {
        restoreError = err instanceof Error ? err.message : String(err);
        this.logger.error(`Failed to restore Machine settings during disable: ${restoreError}`);
      } finally {
        try {
          await vscode.commands.executeCommand(CMD_LOCAL_DISCONNECT_TUNNEL, {
            remoteWindowId: this.windowId,
          });
        } catch {
          // Ignore if local extension isn't available
        }

        await this.daemonClient.requestDaemonShutdown("user-disabled");

        this.clearActiveDaemonSession();
        this.syncPanelAndLocalState();
      }

      if (restoreError) {
        void vscode.window.showWarningMessage(
          this.locale === "zh"
            ? `已停用 Antigravity Tether，但恢复代理设置失败（已保留备份）：${restoreError}`
            : `Antigravity Tether disabled, but failed to restore proxy settings (backup kept): ${restoreError}`,
        );
      } else {
        void vscode.window.showInformationMessage(t(this.locale, "notify.cleanupComplete"));
      }
    });
  }

  private runDiagnostics(showToast: boolean): Promise<FullDiagnosticsReport> {
    return runFullDiagnostics({
      locale: this.locale,
      runtimeConfig: this.runtimeConfig,
      conflictReason: this.conflictReason,
      remoteStatus: this.remoteStatus,
      socketPath: this.daemonClient.getSocketPath(),
      isDaemonConnected: () => this.daemonClient.isConnected(),
      sendDaemonRequest: (msg, timeoutMs) => this.daemonClient.sendDaemonRequest(msg, timeoutMs),
      onRemoteStatusUpdated: (status) => {
        this.remoteStatus = status;
      },
      onLocalProbeUpdated: (probe) => {
        this.localProbe = probe;
      },
      onLocalStatusUpdated: (status) => {
        this.localStatus = status;
      },
      onStart: () => {
        this.runningDiagnostics = true;
        this.panel?.postState(this.getPanelState());
      },
      onFinish: (report) => {
        this.lastDiagnostics = report;
        this.runningDiagnostics = false;
        this.syncPanelAndLocalState();
      },
      showToast,
    });
  }

  private openPanel(): void {
    if (this.panel) {
      this.panel.reveal();
      this.panel.postState(this.getPanelState());
      return;
    }

    const panelMod = loadPanelModule();
    const created = panelMod.createTetherPanel({
      getState: () => this.getPanelState(),
      onRefresh: async () => {
        if (this.daemonClient.isConnected()) {
          try {
            const msg = await this.daemonClient.sendDaemonRequest({ type: "GET_STATUS" }, 3_000);
            if (msg.type === "STATUS_UPDATE") {
              this.remoteStatus = msg.status;
            }
          } catch {
            // Ignore
          }
        }
        await this.tunnelConnector.refreshLocalStatus();
      },
      onToggleTerminalProxy: (next) => this.toggleProxyAgentTerminal(next),
      onSetRoutingMode: (mode) => this.setRoutingMode(mode),
      onSetLogLevel: (level) => this.setLogLevel(level),
      onSaveLocalProxy: (cfg) => this.tunnelConnector.saveLocalProxyFromPanel(cfg),
      onProbeLocalProxy: () => this.tunnelConnector.probeLocalProxyNow(),
      onSaveRemoteSettings: (settings) => this.saveRemoteSettings(settings),
      onReconnect: () => this.reconnectTunnel(),
      onRunDiagnostics: () => this.runDiagnostics(false),
      onCopyDiagnosticsReport: async () => {
        const report = this.lastDiagnostics ?? (await this.runDiagnostics(false));
        const exportPayload = {
          ...report,
          logFilePath: report.remoteStatus?.logFilePath ?? null,
          recentLogs: report.remoteStatus?.recentLogs ?? [],
        };
        await vscode.env.clipboard.writeText(JSON.stringify(exportPayload, null, 2));
      },
      onShowRemoteLogs: async () => {
        this.logger.show(true);
      },
      onShowLocalLogs: async () => {
        try {
          await vscode.commands.executeCommand(CMD_SHOW_LOCAL_LOGS);
        } catch {
          void vscode.window.showWarningMessage(t(this.locale, "notify.missingLocalExt"));
        }
      },
      onOpenSettings: (query) => this.openIdeSettings(query),
      onResolveProxyScopeConflict: () => this.resolveProxyScopeConflict(),
      onDisableAndCleanup: () => this.disableAndCleanup(),
      onDispose: () => {
        this.panel = null;
        this.daemonClient.sendStatsSubscription(false);
      },
    });

    this.panel = created;
    this.daemonClient.sendStatsSubscription(true);
    this.panel.postState(this.getPanelState());
    void this.tunnelConnector.refreshLocalStatus();
  }

  private showQuickPickMenu(): Promise<void> {
    return showQuickPickMenu({
      locale: this.locale,
      runtimeConfig: this.runtimeConfig,
      openPanel: () => this.openPanel(),
      toggleProxyAgentTerminal: () => this.toggleProxyAgentTerminal(),
      toggleRoutingMode: () => this.toggleRoutingMode(),
      runFullDiagnostics: (showToast) => this.runDiagnostics(showToast),
      reconnectTunnel: () => this.reconnectTunnel(),
      showRemoteLogs: () => {
        this.logger.show(true);
      },
      openIdeSettings: () => this.openIdeSettings(),
      disableAndCleanup: () => this.disableAndCleanup(),
    });
  }

  private getPanelState(): PanelStatePayload {
    return {
      locale: this.locale,
      disabled: this.disabled,
      conflictReason: this.conflictReason,
      role: this.role,
      windowId: this.windowId,
      remoteStatus: this.remoteStatus,
      runtimeConfig: {
        ...this.runtimeConfig,
        directDomains: [...this.runtimeConfig.directDomains],
        proxyDomains: [...this.runtimeConfig.proxyDomains],
      },
      localStatus: this.localStatus,
      localProbe: this.localProbe,
      diagnostics: this.lastDiagnostics,
      runningDiagnostics: this.runningDiagnostics,
    };
  }
}

let activeController: RemoteExtensionController | null = null;

export function activate(context: vscode.ExtensionContext): void {
  // M12: Guard synchronously (0-await!) against accidental activation in local workspaces
  if (!vscode.env.remoteName) {
    const locale = resolveLocale(vscode.env.language);
    const warningMsg =
      locale === "zh"
        ? "Antigravity Tether (Remote) 仅用于远端 SSH 主机，本地工作区只需安装 Antigravity Tether (Local)。已跳过启动。"
        : "Antigravity Tether (Remote) belongs on the remote SSH host rather than local workspaces. Activation skipped.";
    void vscode.window.showWarningMessage(warningMsg);
    return;
  }

  // 0-await synchronous early bind FIRST before any async work or heavy VS Code API calls!
  const initialConfig = readRuntimeConfig();
  const initialConflict = getProxyConflictReason(initialConfig);
  const daemonBootPromise =
    initialConflict === null ? ensureRemoteDaemon(buildEnsureDaemonOptions(initialConfig)) : null;

  const controller = new RemoteExtensionController(context, initialConfig);
  activeController = controller;
  controller.register(context.subscriptions);

  void controller.initialize(daemonBootPromise);
}

export function deactivate(): void {
  if (activeController) {
    activeController.dispose();
    activeController = null;
  }
}
