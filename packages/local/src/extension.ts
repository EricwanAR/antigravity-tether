import { fork } from "node:child_process";
import type { ChildProcess } from "node:child_process";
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
  CMD_OPEN_PANEL,
  CONFIG_SECTION,
  DEFAULT_LOCAL_PROXY_HOST,
  DEFAULT_LOCAL_PROXY_PORT,
  DEFAULT_LOCAL_PROXY_TYPE,
  REMOTE_EXTENSION_ID,
  detectAntigravityVersion,
  resolveLocale,
  t,
} from "@antigravity-tether/shared";
import type {
  AntigravityVersionResult,
  ConnectTunnelPayload,
  LocalExtToWorkerMessage,
  LocalProbeResult,
  LocalProxyConfig,
  LocalProxyType,
  LocalWorkerStatus,
  LocalWorkerToExtMessage,
  TunnelState,
} from "@antigravity-tether/shared";
import type {
  LocalStatusPanelCallbacks,
  LocalStatusPanelController,
  LocalStatusPanelSnapshot,
} from "./panel.ts";

const CMD_LOCAL_STATUS = "antigravityTether.localStatus" as const;
const WORKER_REQUEST_TIMEOUT_MS = 10_000;
const REMOTE_EXT_GRACE_DELAY_MS = 4_000;

interface PendingWorkerRequest<T> {
  resolve: (value: T) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface RemoteStateNotification {
  tunnelState?: TunnelState;
  healthy?: boolean;
  reason?: string;
}

interface PanelModule {
  showLocalStatusPanel: (
    initialSnapshot: LocalStatusPanelSnapshot,
    callbacks: LocalStatusPanelCallbacks,
  ) => LocalStatusPanelController;
}

class LocalWorkerClient {
  private child: ChildProcess | null = null;
  private readonly workerScriptPath: string;
  private readonly output: vscode.OutputChannel;
  private readonly onStateChange: (
    state: TunnelState,
    status: LocalWorkerStatus,
    reason?: string,
  ) => void;

  private readonly pendingStatusRequests = new Map<
    string,
    PendingWorkerRequest<LocalWorkerStatus>
  >();
  private readonly pendingProbeRequests = new Map<
    string,
    PendingWorkerRequest<LocalProbeResult>
  >();

  private nextRequestSeq = 0;
  private lastStatus: LocalWorkerStatus | null = null;
  private disposed = false;

  constructor(
    workerScriptPath: string,
    output: vscode.OutputChannel,
    onStateChange: (state: TunnelState, status: LocalWorkerStatus, reason?: string) => void,
  ) {
    this.workerScriptPath = workerScriptPath;
    this.output = output;
    this.onStateChange = onStateChange;
  }

  /**
   * Immediately forks the local tunnel worker process so it is pre-warmed
   * before the remote extension requests a tunnel connection.
   */
  start(): void {
    if (this.disposed || (this.child && this.child.connected)) {
      return;
    }

    const child = fork(this.workerScriptPath, [], {
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    this.child = child;

    child.on("message", (raw: unknown) => {
      if (typeof raw !== "object" || raw === null || !("type" in raw)) {
        return;
      }
      this.handleWorkerMessage(raw as LocalWorkerToExtMessage);
    });

    child.on("error", (err: Error) => {
      this.output.appendLine(`[worker:error] ${err.message}`);
    });

    child.on("exit", (code, signal) => {
      if (this.child === child) {
        this.child = null;
      }
      const reason = `Local tunnel worker exited (code=${String(code)}, signal=${String(signal)})`;
      this.rejectAllPending(new Error(reason));
      if (!this.disposed) {
        this.output.appendLine(`[worker:warn] ${reason}`);
      }
    });
  }

  getCachedStatus(): LocalWorkerStatus | null {
    return this.lastStatus;
  }

  async connect(payload: {
    tunnelUri: string;
    tokenHex: string;
    localProxy: LocalProxyConfig;
    tunnelPort?: number;
  }): Promise<LocalWorkerStatus> {
    this.ensureRunning();
    return this.sendStatusRequest({
      type: "CONNECT",
      tunnelUri: payload.tunnelUri,
      tokenHex: payload.tokenHex,
      localProxy: payload.localProxy,
      tunnelPort: payload.tunnelPort,
    });
  }

  async disconnect(reason?: string): Promise<LocalWorkerStatus> {
    this.ensureRunning();
    return this.sendStatusRequest({
      type: "DISCONNECT",
      reason,
    });
  }

  async updateLocalProxy(localProxy: LocalProxyConfig): Promise<LocalWorkerStatus> {
    this.ensureRunning();
    return this.sendStatusRequest({
      type: "UPDATE_LOCAL_PROXY",
      localProxy,
    });
  }

  async getStatus(): Promise<LocalWorkerStatus> {
    this.ensureRunning();
    return this.sendStatusRequest({
      type: "GET_STATUS",
    });
  }

  async probeLocalProxy(
    localProxy?: LocalProxyConfig,
    timeoutMs?: number,
  ): Promise<LocalProbeResult> {
    this.ensureRunning();
    const requestId = this.allocateRequestId();
    return new Promise<LocalProbeResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingProbeRequests.delete(requestId);
        reject(new Error("Local proxy probe request timed out"));
      }, (timeoutMs ?? 3_000) + 2_000);

      this.pendingProbeRequests.set(requestId, { resolve, reject, timer });
      this.sendMessage({
        type: "PROBE_LOCAL_PROXY",
        requestId,
        localProxy,
        timeoutMs,
      });
    });
  }

  shutdown(): void {
    this.disposed = true;
    this.rejectAllPending(new Error("Local extension deactivated"));
    const child = this.child;
    this.child = null;
    if (!child) {
      return;
    }

    try {
      if (child.connected) {
        child.send({ type: "SHUTDOWN", reason: "extension_deactivate" } satisfies LocalExtToWorkerMessage);
      }
    } catch {
      // Ignore IPC errors on shutdown
    }

    const killTimer = setTimeout(() => {
      if (!child.killed) {
        child.kill();
      }
    }, 500);
    killTimer.unref?.();
  }

  private ensureRunning(): void {
    if (this.disposed) {
      throw new Error("Local worker client has been shut down");
    }
    if (!this.child || !this.child.connected) {
      this.start();
    }
  }

  private allocateRequestId(): string {
    this.nextRequestSeq += 1;
    return `req-${this.nextRequestSeq}`;
  }

  private sendMessage(msg: LocalExtToWorkerMessage): void {
    if (!this.child || !this.child.connected) {
      throw new Error("Local tunnel worker IPC channel is not connected");
    }
    this.child.send(msg);
  }

  private sendStatusRequest(
    msg:
      | Omit<Extract<LocalExtToWorkerMessage, { type: "CONNECT" }>, "requestId">
      | Omit<Extract<LocalExtToWorkerMessage, { type: "DISCONNECT" }>, "requestId">
      | Omit<Extract<LocalExtToWorkerMessage, { type: "UPDATE_LOCAL_PROXY" }>, "requestId">
      | Omit<Extract<LocalExtToWorkerMessage, { type: "GET_STATUS" }>, "requestId">,
  ): Promise<LocalWorkerStatus> {
    const requestId = this.allocateRequestId();
    return new Promise<LocalWorkerStatus>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingStatusRequests.delete(requestId);
        reject(new Error(`Worker request ${msg.type} timed out`));
      }, WORKER_REQUEST_TIMEOUT_MS);

      this.pendingStatusRequests.set(requestId, { resolve, reject, timer });
      this.sendMessage({ ...msg, requestId } as LocalExtToWorkerMessage);
    });
  }

  private handleWorkerMessage(msg: LocalWorkerToExtMessage): void {
    switch (msg.type) {
      case "READY": {
        this.output.appendLine(
          `[worker] ready (pid=${msg.pid}, protocol=v${msg.protocolVersion})`,
        );
        break;
      }
      case "STATE_CHANGED": {
        this.lastStatus = msg.status;
        this.onStateChange(msg.state, msg.status, msg.reason);
        break;
      }
      case "STATUS_RESULT": {
        this.lastStatus = msg.status;
        if (msg.requestId) {
          const pending = this.pendingStatusRequests.get(msg.requestId);
          if (pending) {
            this.pendingStatusRequests.delete(msg.requestId);
            clearTimeout(pending.timer);
            pending.resolve(msg.status);
          }
        }
        break;
      }
      case "PROBE_RESULT": {
        if (msg.requestId) {
          const pending = this.pendingProbeRequests.get(msg.requestId);
          if (pending) {
            this.pendingProbeRequests.delete(msg.requestId);
            clearTimeout(pending.timer);
            pending.resolve(msg.result);
          }
        }
        break;
      }
      case "LOG": {
        this.output.appendLine(`[worker:${msg.level}] ${msg.message}`);
        break;
      }
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [, pending] of this.pendingStatusRequests) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    this.pendingStatusRequests.clear();

    for (const [, pending] of this.pendingProbeRequests) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    this.pendingProbeRequests.clear();
  }
}

function readLocalProxyConfig(): LocalProxyConfig {
  const cfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
  const rawHost = cfg.get<string>("localProxyHost", DEFAULT_LOCAL_PROXY_HOST);
  const rawPort = cfg.get<number>("localProxyPort", DEFAULT_LOCAL_PROXY_PORT);
  const rawType = cfg.get<string>("localProxyType", DEFAULT_LOCAL_PROXY_TYPE);

  const host = typeof rawHost === "string" && rawHost.trim().length > 0
    ? rawHost.trim()
    : DEFAULT_LOCAL_PROXY_HOST;
  const port = Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535
    ? rawPort
    : DEFAULT_LOCAL_PROXY_PORT;
  const type: LocalProxyType = rawType === "socks5" ? "socks5" : "http";

  return { host, port, type };
}

function validateConnectPayload(raw: unknown): ConnectTunnelPayload {
  if (typeof raw !== "object" || raw === null) {
    throw new Error("Invalid connectTunnel payload: expected object");
  }
  const obj = raw as Record<string, unknown>;
  const tunnelUri = obj["tunnelUri"];
  const tokenHex = obj["tokenHex"] ?? obj["authToken"];
  const remoteWindowId = obj["remoteWindowId"] ?? obj["sessionId"] ?? "remote";
  const tunnelPort = obj["tunnelPort"];

  if (typeof tunnelUri !== "string" || tunnelUri.trim().length === 0) {
    throw new Error("Invalid connectTunnel payload: missing tunnelUri");
  }
  if (typeof tokenHex !== "string" || tokenHex.trim().length === 0) {
    throw new Error("Invalid connectTunnel payload: missing tokenHex");
  }

  const parsedPort =
    typeof tunnelPort === "number" && Number.isInteger(tunnelPort) && tunnelPort > 0
      ? tunnelPort
      : 0;

  let localProxy: LocalProxyConfig | undefined;
  const rawLocalProxy = obj["localProxy"];
  if (typeof rawLocalProxy === "object" && rawLocalProxy !== null) {
    const lp = rawLocalProxy as Record<string, unknown>;
    if (
      typeof lp["host"] === "string" &&
      typeof lp["port"] === "number" &&
      (lp["type"] === "http" || lp["type"] === "socks5")
    ) {
      localProxy = {
        host: lp["host"],
        port: lp["port"],
        type: lp["type"],
      };
    }
  }

  return {
    tunnelUri: tunnelUri.trim(),
    tokenHex: tokenHex.trim(),
    remoteWindowId: typeof remoteWindowId === "string" ? remoteWindowId : "remote",
    tunnelPort: parsedPort,
    localProxy,
  };
}

let activeWorkerClient: LocalWorkerClient | null = null;
let remoteCheckTimer: ReturnType<typeof setTimeout> | null = null;

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel("Antigravity Tether (Local)");
  context.subscriptions.push(output);

  const locale = vscode.env.language;
  const ideVersion: AntigravityVersionResult = detectAntigravityVersion(vscode.env.appRoot);
  let lastProbe: LocalProbeResult | null = null;
  let localProxyReachable: boolean | null = null;
  let remoteContacted = false;
  let remoteHealthy = false;
  let activeRemoteWindowId: string | null = null;
  let panelController: LocalStatusPanelController | null = null;

  // Status bar item is ONLY shown when local proxy is unreachable (never duplicates remote's healthy status bar)
  const warningStatusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 95);
  warningStatusBar.command = CMD_LOCAL_STATUS;
  warningStatusBar.backgroundColor = new vscode.ThemeColor("statusBarItem.warningBackground");
  context.subscriptions.push(warningStatusBar);

  const updateWarningStatusBar = (): void => {
    if (localProxyReachable === false) {
      const proxy = readLocalProxyConfig();
      const isZh = resolveLocale(vscode.env.language) === "zh";
      warningStatusBar.text = isZh
        ? "$(warning) Tether: 本地代理不可用"
        : "$(warning) Tether: local proxy down";
      warningStatusBar.tooltip = t(vscode.env.language, "notify.localProxyUnreachable", {
        endpoint: `${proxy.type}://${proxy.host}:${proxy.port}`,
        error: lastProbe?.error ?? "unreachable",
      });
      warningStatusBar.show();
      return;
    }

    if (remoteHealthy) {
      warningStatusBar.hide();
      return;
    }

    warningStatusBar.hide();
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
      updateWarningStatusBar();
    }
    refreshPanelIfOpen();
  });
  activeWorkerClient = workerClient;

  // 1. Immediate pre-warm: fork local-tunnel-worker.js right at activation
  workerClient.start();

  const runProbe = async (
    overrideConfig?: LocalProxyConfig,
    timeoutMs?: number,
  ): Promise<LocalProbeResult> => {
    const config = overrideConfig ?? readLocalProxyConfig();
    const result = await workerClient.probeLocalProxy(config, timeoutMs);
    lastProbe = result;
    localProxyReachable = result.ok;
    updateWarningStatusBar();
    refreshPanelIfOpen();
    return result;
  };

  // Initial non-blocking local proxy probe
  void runProbe().catch((err: unknown) => {
    output.appendLine(
      `[probe:warn] Initial local proxy probe failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  });

  // 2. Non-blocking Antigravity IDE version check (>= 2.6.0)
  if (ideVersion.parsed !== null && !ideVersion.meetsMinimum && ideVersion.raw !== null) {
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
        void vscode.window.showWarningMessage(t(vscode.env.language, "notify.missingRemoteExt"));
      });
    }, REMOTE_EXT_GRACE_DELAY_MS);
  }

  // 4. Control-plane JSON-RPC commands (control only — never data!)
  context.subscriptions.push(
    vscode.commands.registerCommand(CMD_LOCAL_CONNECT_TUNNEL, async (rawPayload: unknown) => {
      remoteContacted = true;
      const payload = validateConnectPayload(rawPayload);
      activeRemoteWindowId = payload.remoteWindowId;
      const localProxy = payload.localProxy ?? readLocalProxyConfig();
      const status = await workerClient.connect({
        tunnelUri: payload.tunnelUri,
        tokenHex: payload.tokenHex,
        localProxy,
        tunnelPort: payload.tunnelPort,
      });
      refreshPanelIfOpen();
      return { ok: true, status };
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(CMD_LOCAL_DISCONNECT_TUNNEL, async (rawPayload?: unknown) => {
      remoteContacted = true;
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
      refreshPanelIfOpen();
      return { ok: true, status };
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(CMD_LOCAL_GET_STATUS, async () => {
      remoteContacted = true;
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
      let overrideProxy: LocalProxyConfig | undefined;
      let timeoutMs: number | undefined;
      if (typeof rawOptions === "object" && rawOptions !== null) {
        const obj = rawOptions as Record<string, unknown>;
        if (typeof obj["timeoutMs"] === "number" && obj["timeoutMs"] > 0) {
          timeoutMs = obj["timeoutMs"];
        }
        const lp = obj["localProxy"];
        if (typeof lp === "object" && lp !== null) {
          const lpo = lp as Record<string, unknown>;
          if (
            typeof lpo["host"] === "string" &&
            typeof lpo["port"] === "number" &&
            (lpo["type"] === "http" || lpo["type"] === "socks5")
          ) {
            overrideProxy = { host: lpo["host"], port: lpo["port"], type: lpo["type"] };
          }
        }
      }
      return runProbe(overrideProxy, timeoutMs);
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(
      CMD_LOCAL_NOTIFY_REMOTE_STATE,
      (rawState?: RemoteStateNotification) => {
        remoteContacted = true;
        if (rawState && typeof rawState === "object") {
          if (typeof rawState.healthy === "boolean") {
            remoteHealthy = rawState.healthy;
          } else if (rawState.tunnelState === "connected") {
            remoteHealthy = true;
          } else if (rawState.tunnelState === "disconnected") {
            remoteHealthy = false;
          }
        }
        updateWarningStatusBar();
        refreshPanelIfOpen();
        return { ok: true };
      },
    ),
  );

  // 5. Watch local proxy configuration changes -> live-update worker & re-probe
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (
        event.affectsConfiguration(`${CONFIG_SECTION}.localProxyHost`) ||
        event.affectsConfiguration(`${CONFIG_SECTION}.localProxyPort`) ||
        event.affectsConfiguration(`${CONFIG_SECTION}.localProxyType`)
      ) {
        const updated = readLocalProxyConfig();
        void workerClient
          .updateLocalProxy(updated)
          .then(() => runProbe(updated))
          .catch((err: unknown) => {
            output.appendLine(
              `[config:warn] Failed to apply local proxy config update: ${err instanceof Error ? err.message : String(err)}`,
            );
          });
      }
    }),
  );

  // 6. User-facing commands
  const configureLocalProxyInteractive = async (): Promise<void> => {
    const current = readLocalProxyConfig();
    const isZh = resolveLocale(vscode.env.language) === "zh";

    const pickedType = await vscode.window.showQuickPick(
      [
        {
          label: "http",
          description: isZh ? "HTTP / HTTPS CONNECT 代理" : "HTTP / HTTPS CONNECT proxy",
          picked: current.type === "http",
        },
        {
          label: "socks5",
          description: isZh ? "SOCKS5 (RFC 1928) 代理" : "SOCKS5 (RFC 1928) proxy",
          picked: current.type === "socks5",
        },
      ],
      {
        title: t(vscode.env.language, "quickPick.configureLocalProxy"),
        placeHolder: isZh ? "选择本地上游代理协议" : "Select local upstream proxy protocol",
      },
    );
    if (!pickedType) {
      return;
    }

    const hostInput = await vscode.window.showInputBox({
      title: t(vscode.env.language, "quickPick.configureLocalProxy"),
      prompt: isZh ? "输入本地代理主机名或 IP" : "Enter local proxy host or IP address",
      value: current.host,
      validateInput: (val) => {
        if (val.trim().length === 0) {
          return isZh ? "主机名不能为空" : "Host cannot be empty";
        }
        return undefined;
      },
    });
    if (hostInput === undefined) {
      return;
    }

    const portInput = await vscode.window.showInputBox({
      title: t(vscode.env.language, "quickPick.configureLocalProxy"),
      prompt: isZh ? "输入本地代理端口 (1-65535)" : "Enter local proxy port (1-65535)",
      value: String(current.port),
      validateInput: (val) => {
        const n = Number(val.trim());
        if (!Number.isInteger(n) || n < 1 || n > 65535) {
          return isZh ? "端口必须是 1 到 65535 之间的整数" : "Port must be an integer between 1 and 65535";
        }
        return undefined;
      },
    });
    if (portInput === undefined) {
      return;
    }

    const nextType: LocalProxyType = pickedType.label === "socks5" ? "socks5" : "http";
    const nextHost = hostInput.trim();
    const nextPort = Number(portInput.trim());

    const cfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
    await cfg.update("localProxyType", nextType, vscode.ConfigurationTarget.Global);
    await cfg.update("localProxyHost", nextHost, vscode.ConfigurationTarget.Global);
    await cfg.update("localProxyPort", nextPort, vscode.ConfigurationTarget.Global);

    const endpoint = `${nextType}://${nextHost}:${nextPort}`;
    void vscode.window.showInformationMessage(
      t(vscode.env.language, "notify.configUpdated", { endpoint }),
    );
  };

  context.subscriptions.push(
    vscode.commands.registerCommand(CMD_CONFIGURE_LOCAL_PROXY, configureLocalProxyInteractive),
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
        onConfigureLocalProxy: configureLocalProxyInteractive,
      });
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
