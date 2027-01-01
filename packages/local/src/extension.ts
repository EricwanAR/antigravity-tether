import { fork } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import * as vscode from "vscode";
import {
  CMD_CONFIGURE_LOCAL_PROXY,
  CMD_DISABLE_AND_CLEANUP,
  CMD_LOCAL_CONNECT_TUNNEL,
  CMD_LOCAL_DISCONNECT_TUNNEL,
  CMD_LOCAL_GET_STATUS,
  CMD_LOCAL_NOTIFY_REMOTE_STATE,
  CMD_LOCAL_PROBE_PROXY,
  CMD_LOCAL_UPDATE_PROXY,
  CMD_OPEN_PANEL,
  CMD_RECONNECT,
  CMD_RESOLVE_PROXY_SCOPE_CONFLICT,
  CMD_RUN_DIAGNOSTICS,
  CMD_SHOW_LOCAL_LOGS,
  CMD_SHOW_REMOTE_LOGS,
  CMD_TOGGLE_PROXY_AGENT_TERMINAL,
  CMD_TOGGLE_ROUTING_MODE,
  CONFIG_SECTION,
  DEFAULT_LOCAL_PROXY_HOST,
  DEFAULT_LOCAL_PROXY_PORT,
  DEFAULT_LOCAL_PROXY_TYPE,
  REMOTE_EXTENSION_ID,
  STATUS_BAR_ITEM_ID,
  STATUS_BAR_ITEM_NAME,
  detectAntigravityVersion,
  isLocalProxyType,
  normalizeLocalProxyType,
  resolveLocale,
  t,
} from "@antigravity-tether/shared";
import type {
  AntigravityVersionResult,
  ConnectTunnelPayload,
  ConnectTunnelResult,
  LocalExtToWorkerMessage,
  LocalProbeResult,
  LocalProxyConfig,
  LocalProxyType,
  LocalWorkerStatus,
  LocalWorkerToExtMessage,
  RemoteStateNotification,
  TunnelState,
} from "@antigravity-tether/shared";
import type {
  LocalStatusPanelCallbacks,
  LocalStatusPanelController,
  LocalStatusPanelSnapshot,
} from "./panel.ts";

const CMD_LOCAL_STATUS = "antigravityTether.localStatus" as const;
const CMD_LOCAL_STATUS_BAR_CLICK = "antigravityTether.internal.local.statusBarClick" as const;
const CMD_LOCAL_OPEN_SETTINGS = "antigravityTether.internal.local.openSettings" as const;
const WORKER_REQUEST_TIMEOUT_MS = 12_000;
const REMOTE_EXT_GRACE_DELAY_MS = 4_000;

const HOVER_TRUSTED_COMMANDS: readonly string[] = [
  CMD_RESOLVE_PROXY_SCOPE_CONFLICT,
  CMD_OPEN_PANEL,
  CMD_TOGGLE_PROXY_AGENT_TERMINAL,
  CMD_TOGGLE_ROUTING_MODE,
  CMD_RUN_DIAGNOSTICS,
  CMD_RECONNECT,
  CMD_SHOW_REMOTE_LOGS,
  CMD_SHOW_LOCAL_LOGS,
  CMD_LOCAL_OPEN_SETTINGS,
  CMD_DISABLE_AND_CLEANUP,
  CMD_LOCAL_STATUS,
];

interface PendingWorkerRequest<T> {
  resolve: (value: T) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface WorkerStatusReply {
  status: LocalWorkerStatus;
  error?: string;
  fatal?: boolean;
}

interface StatusBarRenderState {
  visible: boolean;
  text: string;
  tooltipMarkdown: string;
  isWarning: boolean;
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
  private readonly output: vscode.LogOutputChannel;
  private readonly onStateChange: (
    state: TunnelState,
    status: LocalWorkerStatus,
    reason?: string,
  ) => void;

  private readonly pendingStatusRequests = new Map<
    string,
    PendingWorkerRequest<WorkerStatusReply>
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
    output: vscode.LogOutputChannel,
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
      this.output.error(`[worker] ${err.message}`);
    });

    child.on("exit", (code, signal) => {
      if (this.child === child) {
        this.child = null;
      }
      const reason = `Local tunnel worker exited (code=${String(code)}, signal=${String(signal)})`;
      this.rejectAllPending(new Error(reason));
      if (!this.disposed) {
        this.output.warn(`[worker] ${reason}`);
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
  }): Promise<ConnectTunnelResult> {
    this.ensureRunning();
    const reply = await this.sendStatusRequest({
      type: "CONNECT",
      tunnelUri: payload.tunnelUri,
      tokenHex: payload.tokenHex,
      localProxy: payload.localProxy,
      tunnelPort: payload.tunnelPort,
    });
    if (reply.fatal === true) {
      return {
        ok: false,
        status: reply.status,
        error: reply.error ?? reply.status.lastError ?? "Tunnel connection failed",
        fatal: true,
      };
    }
    if (reply.error || reply.status.state !== "connected") {
      return {
        ok: false,
        status: reply.status,
        error:
          reply.error ??
          reply.status.lastError ??
          `Tunnel not connected (state=${reply.status.state})`,
        fatal: false,
      };
    }
    return { ok: true, status: reply.status };
  }

  async disconnect(reason?: string): Promise<LocalWorkerStatus> {
    this.ensureRunning();
    const reply = await this.sendStatusRequest({
      type: "DISCONNECT",
      reason,
    });
    return reply.status;
  }

  async updateLocalProxy(localProxy: LocalProxyConfig): Promise<LocalWorkerStatus> {
    this.ensureRunning();
    const reply = await this.sendStatusRequest({
      type: "UPDATE_LOCAL_PROXY",
      localProxy,
    });
    return reply.status;
  }

  async getStatus(): Promise<LocalWorkerStatus> {
    this.ensureRunning();
    const reply = await this.sendStatusRequest({
      type: "GET_STATUS",
    });
    return reply.status;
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
  ): Promise<WorkerStatusReply> {
    const requestId = this.allocateRequestId();
    return new Promise<WorkerStatusReply>((resolve, reject) => {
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
        this.output.info(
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
            pending.resolve({
              status: msg.status,
              error: msg.error,
              fatal: msg.fatal,
            });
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
        const line = `[worker] ${msg.message}`;
        if (msg.level === "error") {
          this.output.error(line);
        } else if (msg.level === "warn") {
          this.output.warn(line);
        } else if (msg.level === "debug") {
          this.output.debug(line);
        } else {
          this.output.info(line);
        }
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
  const type: LocalProxyType = normalizeLocalProxyType(rawType);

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
    if (isLocalProxyType(lp["type"])) {
      const hasValidHost = typeof lp["host"] === "string" && lp["host"].trim().length > 0;
      const hasValidPort =
        typeof lp["port"] === "number" &&
        Number.isInteger(lp["port"]) &&
        lp["port"] >= 1 &&
        lp["port"] <= 65535;
      if (lp["type"] === "direct") {
        const fallback = readLocalProxyConfig();
        localProxy = {
          host: hasValidHost ? (lp["host"] as string).trim() : fallback.host,
          port: hasValidPort ? (lp["port"] as number) : fallback.port,
          type: "direct",
        };
      } else if (hasValidHost && hasValidPort) {
        localProxy = {
          host: (lp["host"] as string).trim(),
          port: lp["port"] as number,
          type: lp["type"],
        };
      }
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

function validateLocalProxyConfig(raw: unknown, fallback?: LocalProxyConfig): LocalProxyConfig {
  if (typeof raw !== "object" || raw === null) {
    throw new Error("Invalid localProxy payload: expected object");
  }
  const obj = raw as Record<string, unknown>;
  const rawHost = obj["host"];
  const rawPort = obj["port"];
  const rawType = obj["type"];

  if (!isLocalProxyType(rawType)) {
    throw new Error('Invalid localProxy payload: type must be "http", "socks5", or "direct"');
  }

  if (rawType === "direct") {
    const base = fallback ?? readLocalProxyConfig();
    const host =
      typeof rawHost === "string" && rawHost.trim().length > 0 ? rawHost.trim() : base.host;
    const port =
      typeof rawPort === "number" && Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535
        ? rawPort
        : base.port;
    return {
      host,
      port,
      type: "direct",
    };
  }

  if (typeof rawHost !== "string" || rawHost.trim().length === 0) {
    throw new Error("Invalid localProxy payload: host must be a non-empty string");
  }
  if (typeof rawPort !== "number" || !Number.isInteger(rawPort) || rawPort < 1 || rawPort > 65535) {
    throw new Error("Invalid localProxy payload: port must be an integer between 1 and 65535");
  }

  return {
    host: rawHost.trim(),
    port: rawPort,
    type: rawType,
  };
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
  let lastStatusBarRender: StatusBarRenderState | null = null;
  let proxyConfigRevision = 0;
  let suppressConfigEventsDepth = 0;

  const createFallbackStatus = (error: string): LocalWorkerStatus => {
    const cached = workerClient.getCachedStatus();
    if (cached) {
      return { ...cached, lastError: error };
    }
    return {
      state: "disconnected",
      localProxy: readLocalProxyConfig(),
      tunnelEndpoint: null,
      rttMs: null,
      activeStreams: 0,
      totalStreams: 0,
      bytesUp: 0,
      bytesDown: 0,
      connectedAt: null,
      reconnectAttempt: 0,
      lastError: error,
      pid: null,
    };
  };

  // Single unified bottom-left status bar owned by the Local UI Extension Host
  const statusBar = vscode.window.createStatusBarItem(
    STATUS_BAR_ITEM_ID,
    vscode.StatusBarAlignment.Left,
    100,
  );
  statusBar.name = STATUS_BAR_ITEM_NAME;
  statusBar.command = CMD_LOCAL_STATUS_BAR_CLICK;
  context.subscriptions.push(statusBar);

  const buildHoverMarkdown = (
    lang: string,
    effectiveTunnelState: TunnelState,
    effectiveRtt: number | null,
    isDomainMode: boolean,
    isAll: boolean,
    remoteActive: boolean,
  ): string => {
    const isZh = resolveLocale(lang) === "zh";
    const proxy = readLocalProxyConfig();
    const isDirectProxy = proxy.type === "direct";
    const proxyEndpoint = isDirectProxy
      ? t(lang, "localProxy.directLabel")
      : `${proxy.type}://${proxy.host}:${proxy.port}`;

    const hasProxyConflict =
      !remoteState?.disabled && remoteState?.conflictReason === "useLocalProxyConfiguration";

    let stateSummary: string;
    if (remoteState?.disabled) {
      stateSummary = isZh ? "已停用" : "Disabled";
    } else if (hasProxyConflict) {
      stateSummary = isZh ? "代理配置冲突" : "Proxy conflict";
    } else if (!isDirectProxy && localProxyReachable === false) {
      stateSummary = isZh ? "本地代理不可用" : "Local proxy down";
    } else if (remoteMissing) {
      stateSummary = isZh ? "远端未安装" : "Remote missing";
    } else if (remoteState?.role === "standby" && remoteState.tunnelState === "connected") {
      stateSummary = isZh ? "待机" : "Standby";
    } else if (effectiveTunnelState === "connected") {
      const base = isZh ? "已连接" : "Connected";
      stateSummary = effectiveRtt !== null ? `${base} (${effectiveRtt}ms)` : base;
    } else if (effectiveTunnelState === "reconnecting") {
      stateSummary = isZh ? "重连中..." : "Reconnecting...";
    } else if (effectiveTunnelState === "connecting") {
      stateSummary = isZh ? "连接中..." : "Connecting...";
    } else {
      stateSummary = isZh ? "未连接" : "Disconnected";
    }

    let modeLabel: string;
    if (remoteState?.classifierMode === "domain-fallback") {
      modeLabel = isZh ? "域名降级" : "Domain fallback";
    } else if (isDomainMode) {
      modeLabel = t(lang, "panel.routingMode.domain");
    } else {
      modeLabel = "/proc";
    }

    const lines: string[] = [
      `**Antigravity Tether** — ${stateSummary}  `,
      `${proxyEndpoint} · ${modeLabel}`,
      "",
      "---",
      "",
    ];

    if (remoteActive && !remoteMissing) {
      const toggleLabel = isDomainMode
        ? t(lang, isAll ? "hover.disableGlobalProxy" : "hover.enableGlobalProxy")
        : t(lang, isAll ? "hover.disableAgentCmd" : "hover.enableAgentCmd");
      const routingLabel =
        remoteState?.routingMode === "domain"
          ? t(lang, "hover.switchToAuto")
          : t(lang, "hover.switchToDomain");

      if (hasProxyConflict) {
        lines.push(
          `[${t(lang, "hover.resolveProxyConflict")}](command:${CMD_RESOLVE_PROXY_SCOPE_CONFLICT})  `,
        );
      }

      lines.push(
        `[${t(lang, "hover.openPanel")}](command:${CMD_OPEN_PANEL})  `,
        `[${toggleLabel}](command:${CMD_TOGGLE_PROXY_AGENT_TERMINAL})  `,
        `[${routingLabel}](command:${CMD_TOGGLE_ROUTING_MODE})  `,
        `[${t(lang, "hover.runDiagnostics")}](command:${CMD_RUN_DIAGNOSTICS})  `,
        `[${t(lang, "hover.reconnect")}](command:${CMD_RECONNECT})`,
        "",
        "---",
        "",
        `[${t(lang, "hover.showRemoteLogs")}](command:${CMD_SHOW_REMOTE_LOGS})  `,
        `[${t(lang, "hover.openSettings")}](command:${CMD_LOCAL_OPEN_SETTINGS})`,
        "",
        "---",
        "",
        `[${t(lang, "hover.disableAndCleanup")}](command:${CMD_DISABLE_AND_CLEANUP})`,
      );
    } else {
      const localPanelLabel = isZh ? "打开本地状态面板" : "Open Local Status Panel";
      lines.push(
        `[${localPanelLabel}](command:${CMD_LOCAL_STATUS})  `,
        `[${t(lang, "hover.showLocalLogs")}](command:${CMD_SHOW_LOCAL_LOGS})  `,
        `[${t(lang, "hover.openSettings")}](command:${CMD_LOCAL_OPEN_SETTINGS})`,
      );
    }

    return lines.join("\n");
  };

  const updateStatusBar = (): void => {
    const visible = Boolean(vscode.env.remoteName) || remoteContacted;
    const lang = vscode.env.language;
    const workerStatus = workerClient.getCachedStatus();
    const effectiveTunnelState: TunnelState =
      remoteState?.tunnelState ?? workerStatus?.state ?? "disconnected";
    const effectiveRtt: number | null =
      remoteState?.tunnelRttMs ?? workerStatus?.rttMs ?? null;
    const isAll = Boolean(remoteState?.proxyAgentTerminal);
    const isDomainMode =
      remoteState?.classifierMode === "domain-manual" ||
      remoteState?.classifierMode === "domain-fallback" ||
      remoteState?.routingMode === "domain";
    const remoteActive =
      remoteContacted || vscode.extensions.getExtension(REMOTE_EXTENSION_ID) !== undefined;
    const isDirectProxy = readLocalProxyConfig().type === "direct";
    const hasProxyConflict =
      !remoteState?.disabled && remoteState?.conflictReason === "useLocalProxyConfiguration";

    let text: string;
    let isWarning = false;

    if (remoteState?.disabled) {
      text = `$(circle-slash) ${t(lang, "statusBar.disabled")}`;
    } else if (hasProxyConflict) {
      text = `$(warning) ${t(lang, "statusBar.proxyConflict")}`;
      isWarning = true;
    } else if (!isDirectProxy && localProxyReachable === false) {
      text = `$(warning) ${t(lang, "statusBar.localProxyDown")}`;
      isWarning = true;
    } else if (remoteMissing) {
      text = `$(warning) ${t(lang, "statusBar.remoteMissing")}`;
      isWarning = true;
    } else if (remoteState?.role === "standby" && remoteState.tunnelState === "connected") {
      text = `$(eye) ${t(lang, "statusBar.standby")}`;
    } else if (effectiveTunnelState === "connected") {
      if (isAll) {
        text =
          effectiveRtt !== null
            ? `$(plug) ${t(lang, "statusBar.modeAllRtt", { rtt: effectiveRtt })}`
            : `$(plug) ${t(lang, "statusBar.modeAll")}`;
      } else if (isDomainMode) {
        text =
          effectiveRtt !== null
            ? `$(plug) ${t(lang, "statusBar.modeDomainRtt", { rtt: effectiveRtt })}`
            : `$(plug) ${t(lang, "statusBar.modeDomain")}`;
      } else {
        text =
          effectiveRtt !== null
            ? `$(plug) ${t(lang, "statusBar.modeAgyRtt", { rtt: effectiveRtt })}`
            : `$(plug) ${t(lang, "statusBar.modeAgy")}`;
      }
    } else if (effectiveTunnelState === "reconnecting") {
      text = `$(sync~spin) ${t(lang, "statusBar.reconnecting")}`;
    } else if (effectiveTunnelState === "connecting") {
      text = `$(sync~spin) ${t(lang, "statusBar.connecting")}`;
    } else {
      text = `$(debug-disconnect) ${t(lang, "statusBar.disconnected")}`;
    }

    const tooltipMarkdown = buildHoverMarkdown(
      lang,
      effectiveTunnelState,
      effectiveRtt,
      isDomainMode,
      isAll,
      remoteActive,
    );

    const prev = lastStatusBarRender;
    if (
      prev !== null &&
      prev.visible === visible &&
      prev.text === text &&
      prev.tooltipMarkdown === tooltipMarkdown &&
      prev.isWarning === isWarning
    ) {
      return;
    }

    if (prev === null || prev.text !== text) {
      statusBar.text = text;
    }
    if (prev === null || prev.tooltipMarkdown !== tooltipMarkdown) {
      const md = new vscode.MarkdownString(tooltipMarkdown, false);
      md.isTrusted = { enabledCommands: [...HOVER_TRUSTED_COMMANDS] };
      statusBar.tooltip = md;
    }
    if (prev === null || prev.isWarning !== isWarning) {
      statusBar.backgroundColor = isWarning
        ? new vscode.ThemeColor("statusBarItem.warningBackground")
        : undefined;
    }
    if (prev === null || prev.visible !== visible) {
      if (visible) {
        statusBar.show();
      } else {
        statusBar.hide();
      }
    }

    lastStatusBarRender = { visible, text, tooltipMarkdown, isWarning };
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
            status: createFallbackStatus(message),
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
          if (isLocalProxyType(lpo["type"])) {
            const hasValidHost = typeof lpo["host"] === "string" && lpo["host"].trim().length > 0;
            const hasValidPort =
              typeof lpo["port"] === "number" &&
              Number.isInteger(lpo["port"]) &&
              lpo["port"] >= 1 &&
              lpo["port"] <= 65535;
            if (lpo["type"] === "direct") {
              const fallback = readLocalProxyConfig();
              overrideProxy = {
                host: hasValidHost ? (lpo["host"] as string).trim() : fallback.host,
                port: hasValidPort ? (lpo["port"] as number) : fallback.port,
                type: "direct",
              };
            } else if (hasValidHost && hasValidPort) {
              overrideProxy = {
                host: (lpo["host"] as string).trim(),
                port: lpo["port"] as number,
                type: lpo["type"],
              };
            }
          }
        }
      }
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
      proxyConfigRevision += 1;
      const rev = proxyConfigRevision;
      const cfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
      suppressConfigEventsDepth += 1;
      try {
        await cfg.update("localProxyType", nextConfig.type, vscode.ConfigurationTarget.Global);
        if (nextConfig.type !== "direct") {
          await cfg.update("localProxyHost", nextConfig.host, vscode.ConfigurationTarget.Global);
          await cfg.update("localProxyPort", nextConfig.port, vscode.ConfigurationTarget.Global);
        }
      } finally {
        suppressConfigEventsDepth -= 1;
      }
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
          const prev = remoteState;
          remoteState = {
            windowId: rawState.windowId ?? prev?.windowId,
            role: rawState.role !== undefined ? rawState.role : (prev?.role ?? null),
            tunnelState: rawState.tunnelState ?? prev?.tunnelState ?? "disconnected",
            tunnelRttMs:
              rawState.tunnelRttMs !== undefined
                ? rawState.tunnelRttMs
                : (prev?.tunnelRttMs ?? null),
            proxyAgentTerminal:
              typeof rawState.proxyAgentTerminal === "boolean"
                ? rawState.proxyAgentTerminal
                : (prev?.proxyAgentTerminal ?? false),
            routingMode: rawState.routingMode ?? prev?.routingMode,
            classifierMode: rawState.classifierMode ?? prev?.classifierMode,
            logLevel: rawState.logLevel ?? prev?.logLevel,
            remoteProxyPort: rawState.remoteProxyPort ?? prev?.remoteProxyPort,
            tunnelPort: rawState.tunnelPort ?? prev?.tunnelPort,
            disabled:
              typeof rawState.disabled === "boolean"
                ? rawState.disabled
                : (prev?.disabled ?? false),
            conflictReason:
              rawState.conflictReason !== undefined
                ? rawState.conflictReason
                : (prev?.conflictReason ?? null),
          };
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
        proxyConfigRevision += 1;
        const rev = proxyConfigRevision;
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
        {
          label: "direct",
          description: isZh
            ? "直连本机网络栈（适用于 TUN / VPN / 本机可直连）"
            : "Direct via local OS network stack (for TUN / VPN / direct access)",
          picked: current.type === "direct",
        },
      ],
      {
        title: t(vscode.env.language, "quickPick.configureLocalProxy"),
        placeHolder: isZh ? "选择本地上游代理或直连模式" : "Select local outbound proxy or direct mode",
      },
    );
    if (!pickedType) {
      return;
    }

    const nextType: LocalProxyType = normalizeLocalProxyType(pickedType.label);
    let nextHost = current.host;
    let nextPort = current.port;

    if (nextType !== "direct") {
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

      nextHost = hostInput.trim();
      nextPort = Number(portInput.trim());
    }

    const nextConfig: LocalProxyConfig = {
      type: nextType,
      host: nextHost,
      port: nextPort,
    };

    proxyConfigRevision += 1;
    const rev = proxyConfigRevision;
    const cfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
    suppressConfigEventsDepth += 1;
    try {
      await cfg.update("localProxyType", nextConfig.type, vscode.ConfigurationTarget.Global);
      if (nextConfig.type !== "direct") {
        await cfg.update("localProxyHost", nextConfig.host, vscode.ConfigurationTarget.Global);
        await cfg.update("localProxyPort", nextConfig.port, vscode.ConfigurationTarget.Global);
      }
    } finally {
      suppressConfigEventsDepth -= 1;
    }

    await workerClient.updateLocalProxy(nextConfig);
    void runProbe(nextConfig, undefined, rev).catch((err: unknown) => {
      output.warn(
        `[probe] Local proxy probe after interactive config failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    });

    if (nextType === "direct") {
      void vscode.window.showInformationMessage(
        t(vscode.env.language, "notify.configUpdatedDirect"),
      );
    } else {
      const endpoint = `${nextType}://${nextHost}:${nextPort}`;
      void vscode.window.showInformationMessage(
        t(vscode.env.language, "notify.configUpdated", { endpoint }),
      );
    }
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
