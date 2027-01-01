import { createRequire } from "node:module";
import path from "node:path";
import * as vscode from "vscode";
import {
  CMD_CONFIGURE_LOCAL_PROXY,
  CMD_LOCAL_CONNECT_TUNNEL,
  CMD_LOCAL_DISCONNECT_TUNNEL,
  CMD_LOCAL_GET_STATUS,
  CMD_LOCAL_NOTIFY_REMOTE_STATE,
  CMD_LOCAL_PROBE_PROXY,
  CMD_LOCAL_UPDATE_PROXY,
  CMD_OPEN_PANEL,
  CMD_SHOW_LOCAL_LOGS,
  CONFIG_SECTION,
  REMOTE_EXTENSION_ID,
  detectAntigravityVersion,
  t,
} from "@antigravity-tether/shared";
import type {
  AntigravityVersionResult,
  ConnectTunnelResult,
  LocalProbeResult,
  LocalProxyConfig,
  RemoteStateNotification,
} from "@antigravity-tether/shared";
import {
  configureLocalProxyInteractive,
  parseProbeProxyOptions,
  persistLocalProxyConfig,
  readLocalProxyConfig,
  validateConnectPayload,
  validateLocalProxyConfig,
} from "./config.ts";
import type {
  LocalStatusPanelCallbacks,
  LocalStatusPanelController,
  LocalStatusPanelSnapshot,
} from "./panel.ts";
import {
  CMD_LOCAL_OPEN_SETTINGS,
  CMD_LOCAL_STATUS,
  CMD_LOCAL_STATUS_BAR_CLICK,
  LocalStatusBarController,
  mergeRemoteStateNotification,
} from "./status-bar.ts";
import { LocalWorkerClient, createFallbackWorkerStatus } from "./worker-client.ts";

const REMOTE_EXT_GRACE_DELAY_MS = 4_000;

interface PanelModule {
  showLocalStatusPanel: (
    initialSnapshot: LocalStatusPanelSnapshot,
    callbacks: LocalStatusPanelCallbacks,
  ) => LocalStatusPanelController;
}

let activeWorkerClient: LocalWorkerClient | null = null;
let remoteCheckTimer: ReturnType<typeof setTimeout> | null = null;

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel("Antigravity Tether (Local)", { log: true });
  context.subscriptions.push(output);

  const locale = vscode.env.language;
  const ideVersion: AntigravityVersionResult = detectAntigravityVersion(vscode.env.appRoot);
  let lastProbe: LocalProbeResult | null = null;
  let localProxyReachable: boolean | null = null;
  let remoteContacted = false;
  let remoteMissing = false;
  let remoteState: RemoteStateNotification | null = null;
  let activeRemoteWindowId: string | null = null;
  let panelController: LocalStatusPanelController | null = null;
  let proxyConfigRevision = 0;
  let suppressConfigEventsDepth = 0;

  const bumpRevision = (): number => {
    proxyConfigRevision += 1;
    return proxyConfigRevision;
  };

  const withConfigEventsSuppressed = async <T>(fn: () => Promise<T>): Promise<T> => {
    suppressConfigEventsDepth += 1;
    try {
      return await fn();
    } finally {
      suppressConfigEventsDepth -= 1;
    }
  };

  const statusBarController = new LocalStatusBarController();
  context.subscriptions.push(statusBarController);

  const updateStatusBar = (): void => {
    statusBarController.update({
      remoteContacted,
      remoteMissing,
      remoteState,
      localProxyReachable,
      workerStatus: workerClient.getCachedStatus(),
      localProxy: readLocalProxyConfig(),
    });
  };

  const buildPanelSnapshot = async (): Promise<LocalStatusPanelSnapshot> => {
    let workerStatus = workerClient.getCachedStatus();
    try {
      workerStatus = await workerClient.getStatus();
    } catch {
      // Fall back to cached status if worker is restarting
    }
    return {
      workerStatus,
      localProxy: readLocalProxyConfig(),
      lastProbe,
      ideVersion,
      remoteName: vscode.env.remoteName ?? null,
      remoteContacted,
    };
  };

  const refreshPanelIfOpen = (): void => {
    if (!panelController) return;
    void buildPanelSnapshot().then((snap) => {
      panelController?.update(snap);
    });
  };

  const workerScriptPath = path.join(__dirname, "local-tunnel-worker.js");
  const workerClient = new LocalWorkerClient(workerScriptPath, output, (_state, _status, reason) => {
    if (reason === "localProxyUnreachable") {
      localProxyReachable = false;
    } else if (reason === "localProxyRecovered") {
      localProxyReachable = true;
    }
    updateStatusBar();
    refreshPanelIfOpen();
  });
  activeWorkerClient = workerClient;

  // Render initial status bar immediately (visible in remote windows, hidden in pure local windows)
  updateStatusBar();

  // 1. Immediate pre-warm: fork local-tunnel-worker.js right at activation
  workerClient.start();

  const runProbe = async (
    overrideConfig?: LocalProxyConfig,
    timeoutMs?: number,
    expectedRevision?: number,
  ): Promise<LocalProbeResult> => {
    const rev = expectedRevision ?? proxyConfigRevision;
    const config = overrideConfig ?? readLocalProxyConfig();
    const result = await workerClient.probeLocalProxy(config, timeoutMs);
    if (rev === proxyConfigRevision) {
      lastProbe = result;
      localProxyReachable = result.ok;
      updateStatusBar();
      refreshPanelIfOpen();
    }
    return result;
  };

  // Initial non-blocking local proxy probe
  void runProbe().catch((err: unknown) => {
    output.warn(
      `[probe] Initial local proxy probe failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  });

  // 2. Non-blocking Antigravity IDE version check (>= 2.6.0)
  if (
    ideVersion.isAntigravityIde &&
    ideVersion.parsed !== null &&
    !ideVersion.meetsMinimum &&
    ideVersion.raw !== null
  ) {
    void vscode.window.showWarningMessage(
      t(locale, "notify.ideVersionTooOld", {
        current: ideVersion.raw,
        minRequired: ideVersion.minRequired,
      }),
    );
  }

  // 3. Non-blocking missing remote extension check in remote SSH windows
  if (vscode.env.remoteName) {
    remoteCheckTimer = setTimeout(() => {
      remoteCheckTimer = null;
      if (remoteContacted) {
        return;
      }
      const extInstalled = vscode.extensions.getExtension(REMOTE_EXTENSION_ID) !== undefined;
      if (extInstalled) {
        return;
      }
      void vscode.commands.getCommands(true).then((commands) => {
        if (remoteContacted || commands.includes(CMD_OPEN_PANEL)) {
          return;
        }
        remoteMissing = true;
        updateStatusBar();
        void vscode.window.showWarningMessage(t(vscode.env.language, "notify.missingRemoteExt"));
      });
    }, REMOTE_EXT_GRACE_DELAY_MS);
  }

  // 4. Control-plane JSON-RPC commands (control only — never data!)
  context.subscriptions.push(
    vscode.commands.registerCommand(
      CMD_LOCAL_CONNECT_TUNNEL,
      async (rawPayload: unknown): Promise<ConnectTunnelResult> => {
        remoteContacted = true;
        remoteMissing = false;
        try {
          const payload = validateConnectPayload(rawPayload);
          activeRemoteWindowId = payload.remoteWindowId;
          const localProxy = payload.localProxy ?? readLocalProxyConfig();
          const result = await workerClient.connect({
            tunnelUri: payload.tunnelUri,
            tokenHex: payload.tokenHex,
            localProxy,
            tunnelPort: payload.tunnelPort,
          });
          updateStatusBar();
          refreshPanelIfOpen();
          return result;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          output.error(`[connectTunnel] ${message}`);
          updateStatusBar();
          refreshPanelIfOpen();
          return {
            ok: false,
            status: createFallbackWorkerStatus(
              workerClient.getCachedStatus(),
              readLocalProxyConfig,
              message,
            ),
            error: message,
            fatal: true,
          };
        }
      },
    ),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(CMD_LOCAL_DISCONNECT_TUNNEL, async (rawPayload?: unknown) => {
      remoteContacted = true;
      remoteMissing = false;
      let reason = "remote_disconnect";
      if (typeof rawPayload === "object" && rawPayload !== null) {
        const obj = rawPayload as Record<string, unknown>;
        const targetId = obj["remoteWindowId"] ?? obj["sessionId"];
        if (
          typeof targetId === "string" &&
          activeRemoteWindowId !== null &&
          targetId !== activeRemoteWindowId
        ) {
          return { ok: true, ignored: true, status: workerClient.getCachedStatus() };
        }
        if (typeof obj["reason"] === "string") {
          reason = obj["reason"];
        }
      }
      activeRemoteWindowId = null;
      const status = await workerClient.disconnect(reason);
      updateStatusBar();
      refreshPanelIfOpen();
      return { ok: true, status };
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(CMD_LOCAL_GET_STATUS, async () => {
      remoteContacted = true;
      remoteMissing = false;
      updateStatusBar();
      const status = await workerClient.getStatus();
      return {
        ok: true,
        status,
        localProxy: readLocalProxyConfig(),
        ideVersion,
        lastProbe,
      };
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(CMD_LOCAL_PROBE_PROXY, async (rawOptions?: unknown) => {
      remoteContacted = true;
      remoteMissing = false;
      const { overrideProxy, timeoutMs } = parseProbeProxyOptions(rawOptions);
      return runProbe(overrideProxy, timeoutMs);
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(CMD_LOCAL_UPDATE_PROXY, async (rawProxy: unknown) => {
      remoteContacted = true;
      remoteMissing = false;
      const current = readLocalProxyConfig();
      const parsed = validateLocalProxyConfig(rawProxy, current);
      const nextConfig: LocalProxyConfig =
        parsed.type === "direct"
          ? { type: "direct", host: current.host, port: current.port }
          : parsed;
      const rev = bumpRevision();
      await persistLocalProxyConfig(nextConfig, withConfigEventsSuppressed);
      await workerClient.updateLocalProxy(nextConfig);
      const probe = await runProbe(nextConfig, undefined, rev);
      return {
        ok: true,
        localProxy: nextConfig,
        probe,
        status: workerClient.getCachedStatus(),
      };
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(
      CMD_LOCAL_NOTIFY_REMOTE_STATE,
      (rawState?: Partial<RemoteStateNotification>) => {
        remoteContacted = true;
        remoteMissing = false;
        if (rawState && typeof rawState === "object") {
          remoteState = mergeRemoteStateNotification(remoteState, rawState);
        }
        updateStatusBar();
        refreshPanelIfOpen();
        return { ok: true };
      },
    ),
  );

  // 5. Watch local proxy configuration changes -> live-update worker & re-probe
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (suppressConfigEventsDepth > 0) {
        return;
      }
      if (
        event.affectsConfiguration(`${CONFIG_SECTION}.localProxyHost`) ||
        event.affectsConfiguration(`${CONFIG_SECTION}.localProxyPort`) ||
        event.affectsConfiguration(`${CONFIG_SECTION}.localProxyType`)
      ) {
        const rev = bumpRevision();
        const updated = readLocalProxyConfig();
        void workerClient
          .updateLocalProxy(updated)
          .then(() => runProbe(updated, undefined, rev))
          .catch((err: unknown) => {
            output.warn(
              `[config] Failed to apply local proxy config update: ${err instanceof Error ? err.message : String(err)}`,
            );
          });
      }
    }),
  );

  // 6. User-facing commands
  const runConfigureLocalProxy = (): Promise<void> =>
    configureLocalProxyInteractive({
      bumpRevision,
      withConfigEventsSuppressed,
      updateWorkerProxy: (cfg) => workerClient.updateLocalProxy(cfg),
      runProbe: (cfg, timeoutMs, rev) => runProbe(cfg, timeoutMs, rev),
      output,
    });

  context.subscriptions.push(
    vscode.commands.registerCommand(CMD_CONFIGURE_LOCAL_PROXY, runConfigureLocalProxy),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(CMD_LOCAL_STATUS, async () => {
      // Lazy-load ./panel.js ONLY when the user opens the local status panel (external to extension.js)
      const localRequire = createRequire(__filename);
      const panelMod = localRequire("./panel.js") as PanelModule;
      const snapshot = await buildPanelSnapshot();
      panelController = panelMod.showLocalStatusPanel(snapshot, {
        getSnapshot: buildPanelSnapshot,
        onProbeProxy: () => runProbe(),
        onConfigureLocalProxy: runConfigureLocalProxy,
      });
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(CMD_SHOW_LOCAL_LOGS, () => {
      output.show(true);
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(CMD_LOCAL_OPEN_SETTINGS, async () => {
      await vscode.commands.executeCommand("workbench.action.openSettings", CONFIG_SECTION);
    }),
  );

  // Left-click status bar: directly opens/focuses the Control Panel (NO top QuickPick popup!).
  // Falls back to local status panel if the remote extension is not installed/responding.
  context.subscriptions.push(
    vscode.commands.registerCommand(CMD_LOCAL_STATUS_BAR_CLICK, async () => {
      if (remoteContacted || vscode.extensions.getExtension(REMOTE_EXTENSION_ID) !== undefined) {
        try {
          await vscode.commands.executeCommand(CMD_OPEN_PANEL);
          return;
        } catch {
          // Fall back to local status panel when remote command is unavailable
        }
      }
      await vscode.commands.executeCommand(CMD_LOCAL_STATUS);
    }),
  );

  context.subscriptions.push({
    dispose: () => {
      if (remoteCheckTimer !== null) {
        clearTimeout(remoteCheckTimer);
        remoteCheckTimer = null;
      }
      workerClient.shutdown();
      if (activeWorkerClient === workerClient) {
        activeWorkerClient = null;
      }
    },
  });
}

export function deactivate(): void {
  if (remoteCheckTimer !== null) {
    clearTimeout(remoteCheckTimer);
    remoteCheckTimer = null;
  }
  if (activeWorkerClient) {
    activeWorkerClient.shutdown();
    activeWorkerClient = null;
  }
}
