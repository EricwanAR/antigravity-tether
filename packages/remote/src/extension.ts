import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import net from "node:net";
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
  CMD_OPEN_SETTINGS,
  CMD_RECONNECT,
  CMD_RELOAD_WINDOW,
  CMD_REMOTE_SHOW_MENU,
  CMD_RUN_DIAGNOSTICS,
  CMD_SHOW_LOCAL_LOGS,
  CMD_SHOW_REMOTE_LOGS,
  CMD_TOGGLE_PROXY_AGENT_TERMINAL,
  CMD_TOGGLE_ROUTING_MODE,
  CONFIG_SECTION,
  DEFAULT_CONFIG,
  DEFAULT_LOG_LEVEL,
  DEFAULT_NO_PROXY,
  DEFAULT_ROUTING_MODE,
  detectAntigravityVersion,
  mergeNoProxy,
  MIN_ANTIGRAVITY_IDE_VERSION,
  NdjsonFramer,
  PROTOCOL_VERSION,
  resolveLocale,
  sendNdjson,
  t,
  TUNNEL_PORT_LABEL,
  type ConnectTunnelPayload,
  type DaemonRole,
  type DaemonStatusSnapshot,
  type DaemonToRemoteExtMessage,
  type DiagnosticCheckItem,
  type FullDiagnosticsReport,
  type LocalProbeResult,
  type LocalProxyConfig,
  type LocalWorkerStatus,
  type LogLevel,
  type RemoteDiagnosticsResult,
  type RemoteExtToDaemonMessage,
  type RemoteRuntimeConfig,
  type RemoteStateNotification,
  type RoutingMode,
} from "@antigravity-tether/shared";
import { ensureRemoteDaemon, type EnsureRemoteDaemonResult } from "./early-bind.ts";
import { detectRunningAgyPids } from "./worker/proc-classifier.ts";
import type {
  createTetherPanel,
  PanelStatePayload,
  RemoteSettingsUpdate,
  TetherPanelController,
} from "./panel.ts";

const STATE_KEY_SAVED_HTTP_SETTINGS = "antigravityTether.savedHttpSettings.v1";

interface SavedHttpSettings {
  proxy: string | undefined;
  noProxy: string[] | string | undefined;
}

interface LocalGetStatusEnvelope {
  ok?: boolean;
  status?: LocalWorkerStatus;
  lastProbe?: LocalProbeResult | null;
  probe?: LocalProbeResult | null;
}

function unwrapLocalStatusResponse(raw: unknown): {
  status: LocalWorkerStatus | null;
  lastProbe: LocalProbeResult | null;
} {
  if (!isRecord(raw)) {
    return { status: null, lastProbe: null };
  }
  const envelope = raw as LocalGetStatusEnvelope;
  const rawProbe = envelope.lastProbe ?? envelope.probe;
  const probe =
    isRecord(rawProbe) && typeof rawProbe["ok"] === "boolean"
      ? (rawProbe as unknown as LocalProbeResult)
      : null;

  if (isRecord(envelope.status) && typeof envelope.status["state"] === "string") {
    return { status: envelope.status, lastProbe: probe };
  }
  if (typeof raw["state"] === "string" && isRecord(raw["localProxy"])) {
    return { status: raw as unknown as LocalWorkerStatus, lastProbe: null };
  }
  return { status: null, lastProbe: probe };
}

function stringArraysEqual(a: readonly string[] | undefined, b: readonly string[]): boolean {
  if (!a || a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

interface PanelModuleExports {
  createTetherPanel: typeof createTetherPanel;
}

interface PendingIpcRequest {
  resolve: (msg: DaemonToRemoteExtMessage) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

function loadPanelModule(): PanelModuleExports {
  // Kept external in esbuild (`--external:./panel.js`) so extension.ts stays ultra-minimal at startup
  const req = createRequire(__filename);
  return req("./panel.js") as PanelModuleExports;
}

function normalizeRoutingMode(value: unknown): RoutingMode {
  return value === "domain" ? "domain" : DEFAULT_ROUTING_MODE;
}

function normalizeLogLevel(value: unknown): LogLevel {
  if (value === "debug" || value === "info" || value === "warn" || value === "error") {
    return value;
  }
  return DEFAULT_LOG_LEVEL;
}

function readRuntimeConfig(): RemoteRuntimeConfig {
  const cfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
  return {
    remoteProxyPort: cfg.get<number>("remoteProxyPort", DEFAULT_CONFIG.remoteProxyPort),
    tunnelPort: cfg.get<number>("tunnelPort", DEFAULT_CONFIG.tunnelPort),
    proxyAgentTerminal: cfg.get<boolean>("proxyAgentTerminal", DEFAULT_CONFIG.proxyAgentTerminal),
    routingMode: normalizeRoutingMode(cfg.get<string>("routingMode", DEFAULT_ROUTING_MODE)),
    logLevel: normalizeLogLevel(cfg.get<string>("logLevel", DEFAULT_LOG_LEVEL)),
    remoteIdleTimeoutMinutes: cfg.get<number>(
      "remoteIdleTimeoutMinutes",
      DEFAULT_CONFIG.remoteIdleTimeoutMinutes,
    ),
    bootQueueTimeoutMs: cfg.get<number>("bootQueueTimeoutMs", DEFAULT_CONFIG.bootQueueTimeoutMs),
    autoConfigureHttpProxy: cfg.get<boolean>(
      "autoConfigureHttpProxy",
      DEFAULT_CONFIG.autoConfigureHttpProxy,
    ),
    directDomains: cfg.get<string[]>("directDomains", [...DEFAULT_CONFIG.directDomains]),
    proxyDomains: cfg.get<string[]>("proxyDomains", [...DEFAULT_CONFIG.proxyDomains]),
    noProxy: [...DEFAULT_NO_PROXY],
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

class RemoteExtensionController implements vscode.Disposable {
  private readonly context: vscode.ExtensionContext;
  private readonly locale: "en" | "zh";
  private readonly windowId: string = randomUUID();
  private readonly extensionVersion: string;
  private readonly logger: vscode.LogOutputChannel;

  private runtimeConfig: RemoteRuntimeConfig;
  private udsSocket: net.Socket | null = null;
  private socketPath: string | null = null;
  private role: DaemonRole | null = null;
  private activeTokenHex = "";
  private remoteStatus: DaemonStatusSnapshot | null = null;
  private localStatus: LocalWorkerStatus | null = null;
  private localProbe: LocalProbeResult | null = null;
  private lastDiagnostics: FullDiagnosticsReport | null = null;
  private runningDiagnostics = false;
  private disabled = false;
  private disposed = false;
  private missingLocalNotified = false;
  private lastNotifiedLocalStateKey: string | null = null;

  private panel: TetherPanelController | null = null;
  private readonly pendingRequests = new Map<string, PendingIpcRequest>();
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private connectSequence = 0;

  constructor(context: vscode.ExtensionContext, initialConfig: RemoteRuntimeConfig) {
    this.context = context;
    this.locale = resolveLocale(vscode.env.language);
    this.runtimeConfig = initialConfig;
    const pkgJson = context.extension.packageJSON as { version?: unknown } | undefined;
    this.extensionVersion = typeof pkgJson?.version === "string" ? pkgJson.version : "0.1.2";
    this.logger = vscode.window.createOutputChannel("Antigravity Tether (Remote)", { log: true });
    this.logger.info(
      `Activating Antigravity Tether (Remote) v${this.extensionVersion} (windowId=${this.windowId}, proxyPort=${initialConfig.remoteProxyPort}, tunnelPort=${initialConfig.tunnelPort})`,
    );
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
      vscode.commands.registerCommand(CMD_RUN_DIAGNOSTICS, () => this.runFullDiagnostics(true)),
      vscode.commands.registerCommand(CMD_RECONNECT, () => this.reconnectTunnel()),
      vscode.commands.registerCommand(CMD_SHOW_REMOTE_LOGS, () => {
        this.logger.show(true);
      }),
      vscode.commands.registerCommand(CMD_OPEN_SETTINGS, (query?: unknown) =>
        this.openIdeSettings(typeof query === "string" ? query : undefined),
      ),
      vscode.commands.registerCommand(CMD_DISABLE_AND_CLEANUP, () => this.disableAndCleanup()),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration(CONFIG_SECTION)) {
          void this.handleConfigurationChanged();
        }
      }),
      this,
    );
  }

  async initialize(daemonBootPromise: Promise<EnsureRemoteDaemonResult>): Promise<void> {
    this.checkAntigravityIdeVersion();

    try {
      const bootResult = await daemonBootPromise;
      if (this.disposed || this.disabled) {
        return;
      }
      this.socketPath = bootResult.socketPath;
      this.logger.info(
        `Remote daemon ready (coldStart=${bootResult.coldStart}, socketPath=${bootResult.socketPath}, daemonPid=${bootResult.daemonPid ?? "?"}, earlySockets=${bootResult.earlySocketsTransferred})`,
      );

      await this.configureMachineSettings();
      await this.connectToDaemon(bootResult.socketPath);

      if (bootResult.coldStart) {
        this.checkColdStartRunningAgy();
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`Failed to initialize remote daemon: ${msg}`);
      this.syncPanelAndLocalState();
      this.scheduleDaemonReconnect();
    }
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.stopTimers();
    this.sendStatsSubscription(false);
    this.rejectAllPending(new Error("Extension deactivated"));
    if (this.udsSocket) {
      this.udsSocket.destroy();
      this.udsSocket = null;
    }
    if (this.panel) {
      const activePanel = this.panel;
      this.panel = null;
      activePanel.dispose();
    }
  }

  private stopTimers(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private sendStatsSubscription(enabled: boolean): void {
    if (this.udsSocket && !this.udsSocket.destroyed) {
      sendNdjson(this.udsSocket, {
        type: "SUBSCRIBE_STATS",
        windowId: this.windowId,
        enabled,
      } satisfies RemoteExtToDaemonMessage);
    }
  }

  private openIdeSettings(query?: string): Promise<void> {
    const filter = query && query.trim().length > 0 ? query.trim() : CONFIG_SECTION;
    return Promise.resolve(
      vscode.commands.executeCommand("workbench.action.openSettings", filter),
    ).then(() => undefined);
  }

  private checkAntigravityIdeVersion(): void {
    const versionResult = detectAntigravityVersion(vscode.env.appRoot, MIN_ANTIGRAVITY_IDE_VERSION);
    if (versionResult.raw !== null && versionResult.parsed !== null && !versionResult.meetsMinimum) {
      this.logger.warn(
        `Antigravity IDE version ${versionResult.raw} is below recommended ${versionResult.minRequired}`,
      );
      void vscode.window.showWarningMessage(
        t(this.locale, "notify.ideVersionTooOld", {
          current: versionResult.raw,
          minRequired: versionResult.minRequired,
        }),
      );
    }
  }

  private checkColdStartRunningAgy(): void {
    const runningAgy = detectRunningAgyPids();
    if (runningAgy.length === 0) {
      return;
    }
    this.logger.info(`Detected pre-existing agy PID(s) on cold start: ${runningAgy.join(", ")}`);
    const reloadLabel = t(this.locale, "notify.action.reloadWindow");
    const dismissLabel = t(this.locale, "notify.action.dismiss");
    void vscode.window
      .showInformationMessage(t(this.locale, "notify.coldStartReload"), reloadLabel, dismissLabel)
      .then((choice) => {
        if (choice === reloadLabel) {
          void vscode.commands.executeCommand(CMD_RELOAD_WINDOW);
        }
      });
  }

  private async configureMachineSettings(): Promise<void> {
    if (!this.runtimeConfig.autoConfigureHttpProxy) {
      return;
    }

    const httpCfg = vscode.workspace.getConfiguration("http");
    const proxyInspect = httpCfg.inspect<string>("proxy");
    const noProxyInspect = httpCfg.inspect<string[] | string>("noProxy");

    const saved = this.context.globalState.get<SavedHttpSettings>(STATE_KEY_SAVED_HTTP_SETTINGS);
    if (!saved) {
      const savedNoProxy = Array.isArray(noProxyInspect?.globalValue)
        ? [...noProxyInspect.globalValue]
        : noProxyInspect?.globalValue;
      await this.context.globalState.update(STATE_KEY_SAVED_HTTP_SETTINGS, {
        proxy: proxyInspect?.globalValue,
        noProxy: savedNoProxy,
      } satisfies SavedHttpSettings);
    }

    const desiredProxy = `http://127.0.0.1:${this.runtimeConfig.remoteProxyPort}`;
    if (proxyInspect?.globalValue !== desiredProxy) {
      await httpCfg.update("proxy", desiredProxy, vscode.ConfigurationTarget.Global);
      this.logger.info(`Configured Machine http.proxy = ${desiredProxy}`);
    }

    const existingNoProxyRaw = noProxyInspect?.globalValue;
    const existingNoProxyCsv = Array.isArray(existingNoProxyRaw)
      ? existingNoProxyRaw.join(",")
      : existingNoProxyRaw;
    const mergedNoProxyList = mergeNoProxy(existingNoProxyCsv, DEFAULT_NO_PROXY)
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
    const currentNoProxyArray = Array.isArray(existingNoProxyRaw) ? existingNoProxyRaw : undefined;
    if (!stringArraysEqual(currentNoProxyArray, mergedNoProxyList)) {
      await httpCfg.update("noProxy", mergedNoProxyList, vscode.ConfigurationTarget.Global);
      this.logger.info(`Updated Machine http.noProxy (${mergedNoProxyList.length} entries)`);
    }

    // Auto-write remote.portsAttributes for fixed tunnelPort (silent auto-forward, friendly label)
    const remoteCfg = vscode.workspace.getConfiguration("remote");
    const existingAttrs = remoteCfg.get<Record<string, unknown>>("portsAttributes") ?? {};
    const portKey = String(this.runtimeConfig.tunnelPort);
    const currentPortAttr = isRecord(existingAttrs[portKey]) ? existingAttrs[portKey] : null;
    if (
      currentPortAttr?.["label"] !== TUNNEL_PORT_LABEL ||
      currentPortAttr?.["onAutoForward"] !== "silent"
    ) {
      const updatedAttrs: Record<string, unknown> = {
        ...existingAttrs,
        [portKey]: {
          label: TUNNEL_PORT_LABEL,
          onAutoForward: "silent",
        },
      };
      await remoteCfg.update("portsAttributes", updatedAttrs, vscode.ConfigurationTarget.Global);
      this.logger.info(`Configured remote.portsAttributes[${portKey}] = silent (${TUNNEL_PORT_LABEL})`);
    }
  }

  private async restoreMachineSettings(overridePorts?: {
    remoteProxyPort: number;
    tunnelPort: number;
  }): Promise<void> {
    const httpCfg = vscode.workspace.getConfiguration("http");
    const saved = this.context.globalState.get<SavedHttpSettings>(STATE_KEY_SAVED_HTTP_SETTINGS);
    const proxyPort = overridePorts?.remoteProxyPort ?? this.runtimeConfig.remoteProxyPort;
    const tunnelPort = overridePorts?.tunnelPort ?? this.runtimeConfig.tunnelPort;

    if (saved) {
      await httpCfg.update("proxy", saved.proxy, vscode.ConfigurationTarget.Global);
      await httpCfg.update("noProxy", saved.noProxy, vscode.ConfigurationTarget.Global);
      await this.context.globalState.update(STATE_KEY_SAVED_HTTP_SETTINGS, undefined);
      this.logger.info("Restored original Machine http.proxy and http.noProxy settings");
    } else {
      const currentProxy = httpCfg.inspect<string>("proxy")?.globalValue;
      const expectedManaged = `http://127.0.0.1:${proxyPort}`;
      if (currentProxy === expectedManaged) {
        await httpCfg.update("proxy", undefined, vscode.ConfigurationTarget.Global);
      }
    }

    const remoteCfg = vscode.workspace.getConfiguration("remote");
    const existingAttrs = remoteCfg.get<Record<string, unknown>>("portsAttributes");
    const portKey = String(tunnelPort);
    if (existingAttrs && isRecord(existingAttrs[portKey])) {
      if (existingAttrs[portKey]["label"] === TUNNEL_PORT_LABEL) {
        const nextAttrs: Record<string, unknown> = { ...existingAttrs };
        delete nextAttrs[portKey];
        await remoteCfg.update(
          "portsAttributes",
          Object.keys(nextAttrs).length > 0 ? nextAttrs : undefined,
          vscode.ConfigurationTarget.Global,
        );
      }
    }
  }

  private connectToDaemon(socketPath: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (this.udsSocket) {
        this.udsSocket.destroy();
        this.udsSocket = null;
      }

      const socket = net.createConnection(socketPath);
      this.udsSocket = socket;
      let settled = false;

      const framer = new NdjsonFramer({
        onMessage: (raw) => {
          if (!isRecord(raw) || typeof raw["type"] !== "string") {
            return;
          }
          this.handleDaemonMessage(raw as DaemonToRemoteExtMessage);
        },
      });

      socket.on("data", (chunk: Buffer) => {
        framer.push(chunk);
      });

      socket.once("connect", () => {
        if (settled) return;
        settled = true;

        const helloMsg = {
          type: "HELLO" as const,
          windowId: this.windowId,
          pid: process.pid,
          ppid: process.ppid,
          execPath: process.execPath,
          extensionPath: this.context.extensionPath,
          extensionVersion: this.extensionVersion,
          protocolVersion: PROTOCOL_VERSION,
          config: this.runtimeConfig,
        };
        sendNdjson(socket, helloMsg);
        this.logger.info(`Sent HELLO to remote daemon (${socketPath})`);
        if (this.panel) {
          this.sendStatsSubscription(true);
        }
        this.startHeartbeatLoop();
        resolve();
      });

      socket.once("error", (err: Error) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      });

      socket.on("close", () => {
        if (this.udsSocket === socket) {
          this.udsSocket = null;
        }
        this.rejectAllPending(new Error("Daemon Unix socket closed"));
        if (this.heartbeatTimer !== null) {
          clearInterval(this.heartbeatTimer);
          this.heartbeatTimer = null;
        }
        if (!this.disposed && !this.disabled) {
          this.logger.warn("Daemon Unix socket closed; scheduling reconnect");
          if (this.remoteStatus) {
            this.remoteStatus = {
              ...this.remoteStatus,
              tunnelState: "reconnecting",
              tunnelRttMs: null,
            };
          }
          this.syncPanelAndLocalState();
          this.scheduleDaemonReconnect();
        }
      });
    });
  }

  private startHeartbeatLoop(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
    }
    this.heartbeatTimer = setInterval(() => {
      if (this.udsSocket && !this.udsSocket.destroyed) {
        sendNdjson(this.udsSocket, {
          type: "HEARTBEAT",
          windowId: this.windowId,
          timestamp: Date.now(),
        } satisfies RemoteExtToDaemonMessage);
      }
    }, 15_000);
    this.heartbeatTimer.unref?.();
  }

  private scheduleDaemonReconnect(): void {
    if (this.disposed || this.disabled || this.reconnectTimer !== null) {
      return;
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.disposed || this.disabled) {
        return;
      }
      void ensureRemoteDaemon({
        remoteProxyPort: this.runtimeConfig.remoteProxyPort,
        tunnelPort: this.runtimeConfig.tunnelPort,
        bootQueueTimeoutMs: this.runtimeConfig.bootQueueTimeoutMs,
        config: this.runtimeConfig,
      })
        .then((res) => {
          this.socketPath = res.socketPath;
          return this.connectToDaemon(res.socketPath);
        })
        .catch(() => {
          this.scheduleDaemonReconnect();
        });
    }, 1_000);
    this.reconnectTimer.unref?.();
  }

  private forwardDaemonLog(level: LogLevel, message: string): void {
    const line = `[daemon] ${message}`;
    switch (level) {
      case "debug":
        this.logger.debug(line);
        break;
      case "info":
        this.logger.info(line);
        break;
      case "warn":
        this.logger.warn(line);
        break;
      case "error":
        this.logger.error(line);
        break;
    }
  }

  private handleDaemonMessage(msg: DaemonToRemoteExtMessage): void {
    if ("requestId" in msg && typeof msg.requestId === "string") {
      const pending = this.pendingRequests.get(msg.requestId);
      if (pending) {
        this.pendingRequests.delete(msg.requestId);
        clearTimeout(pending.timer);
        pending.resolve(msg);
      }
    }

    switch (msg.type) {
      case "WELCOME": {
        this.role = msg.role;
        this.remoteStatus = msg.status;
        this.logger.info(
          `Received WELCOME from daemon PID ${msg.daemonPid} (role=${msg.role}, proxy=${msg.proxyPort}, tunnel=${msg.tunnelPort}, classifier=${msg.status.classifierMode})`,
        );
        if (msg.role === "leader" && msg.tokenHex) {
          this.activeTokenHex = msg.tokenHex;
          void this.establishReverseTunnel(msg.tunnelPort, msg.tokenHex);
        }
        this.syncPanelAndLocalState();
        break;
      }

      case "ROLE_ASSIGNED": {
        this.role = msg.role;
        this.logger.info(
          `Role updated: ${msg.role} (leader=${msg.leaderWindowId ?? "none"}, reason=${msg.reason ?? "-"})`,
        );
        if (msg.role === "leader" && msg.tokenHex) {
          this.activeTokenHex = msg.tokenHex;
          const tunnelPort = this.remoteStatus?.tunnelPort ?? this.runtimeConfig.tunnelPort;
          void this.establishReverseTunnel(tunnelPort, msg.tokenHex);
        } else if (msg.role === "standby") {
          this.activeTokenHex = "";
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
        this.syncPanelAndLocalState();
        break;
      }

      case "LOG": {
        this.forwardDaemonLog(msg.level, msg.message);
        break;
      }

      case "SHUTTING_DOWN": {
        this.logger.info(`Daemon announced shutdown (reason=${msg.reason})`);
        if (!this.disabled && msg.reason !== "user-disabled" && msg.reason !== "port-reconfigure") {
          this.scheduleDaemonReconnect();
        }
        break;
      }

      case "DIAGNOSTICS_RESULT":
        break;

      case "ERROR":
        this.logger.error(`Daemon IPC error [${msg.code}]: ${msg.message}`);
        break;
    }
  }

  private async establishReverseTunnel(tunnelPort: number, tokenHex: string): Promise<void> {
    if (this.disposed || this.disabled || this.role !== "leader" || !tokenHex) {
      return;
    }

    const seq = ++this.connectSequence;
    const localUri = vscode.Uri.parse(`http://127.0.0.1:${tunnelPort}`);

    let externalUri: vscode.Uri;
    try {
      externalUri = await vscode.env.asExternalUri(localUri);
      this.logger.info(
        `Resolved asExternalUri for tunnel port ${tunnelPort}: ${externalUri.toString(true)}`,
      );
    } catch (err) {
      this.logger.error(
        `asExternalUri failed for port ${tunnelPort}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }

    if (this.disposed || this.disabled || seq !== this.connectSequence) {
      return;
    }

    const payload: ConnectTunnelPayload = {
      tunnelUri: externalUri.toString(true),
      tokenHex,
      remoteWindowId: this.windowId,
      tunnelPort,
      remoteProxyPort: this.runtimeConfig.remoteProxyPort,
    };

    const retryDelaysMs = [250, 500, 750, 1000, 1500, 2000, 2500, 3000];
    let commandMissing = false;

    for (let attempt = 0; attempt <= retryDelaysMs.length; attempt += 1) {
      if (this.disposed || this.disabled || seq !== this.connectSequence) {
        return;
      }
      try {
        await vscode.commands.executeCommand(CMD_LOCAL_CONNECT_TUNNEL, payload);
        this.missingLocalNotified = false;
        this.logger.info(`Invoked ${CMD_LOCAL_CONNECT_TUNNEL} successfully (attempt=${attempt + 1})`);
        // Local extension is now guaranteed active: push latest state immediately
        this.lastNotifiedLocalStateKey = null;
        this.syncPanelAndLocalState();
        void this.refreshLocalStatus();
        return;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        commandMissing = msg.includes("not found") || msg.includes("command");
        const waitMs = retryDelaysMs[attempt];
        if (waitMs === undefined) {
          this.logger.warn(`Failed to invoke ${CMD_LOCAL_CONNECT_TUNNEL}: ${msg}`);
          break;
        }
        await delay(waitMs);
      }
    }

    if (commandMissing && !this.missingLocalNotified && !this.disposed && !this.disabled) {
      this.missingLocalNotified = true;
      void vscode.window.showWarningMessage(t(this.locale, "notify.missingLocalExt"));
    }
  }

  private async refreshLocalStatus(): Promise<void> {
    try {
      const raw = await vscode.commands.executeCommand<unknown>(CMD_LOCAL_GET_STATUS);
      const { status, lastProbe } = unwrapLocalStatusResponse(raw);
      if (status) {
        this.localStatus = status;
      }
      if (lastProbe) {
        this.localProbe = lastProbe;
      }
    } catch {
      // Local extension may not be installed or active yet
    }

    try {
      const probe = await vscode.commands.executeCommand<LocalProbeResult | undefined>(
        CMD_LOCAL_PROBE_PROXY,
      );
      if (probe && typeof probe === "object") {
        this.localProbe = probe;
      }
    } catch {
      // Best-effort probe
    }

    this.panel?.postState(this.getPanelState());
  }

  private async probeLocalProxyNow(): Promise<LocalProbeResult | null> {
    try {
      const probe = await vscode.commands.executeCommand<LocalProbeResult | undefined>(
        CMD_LOCAL_PROBE_PROXY,
      );
      if (probe && typeof probe === "object") {
        this.localProbe = probe;
        this.panel?.postState(this.getPanelState());
        return probe;
      }
    } catch (err) {
      this.logger.warn(
        `Local proxy probe command failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return null;
  }

  private async saveLocalProxyFromPanel(config: LocalProxyConfig): Promise<LocalProbeResult | null> {
    try {
      const raw = await vscode.commands.executeCommand<unknown>(CMD_LOCAL_UPDATE_PROXY, config);
      const { status, lastProbe } = unwrapLocalStatusResponse(raw);
      if (status) {
        this.localStatus = status;
      }
      if (lastProbe) {
        this.localProbe = lastProbe;
      }
      this.logger.info(
        `Updated local upstream proxy via panel to ${config.type}://${config.host}:${config.port} (ok=${String(lastProbe?.ok ?? "unknown")})`,
      );
      this.panel?.postState(this.getPanelState());
      return lastProbe;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Failed to update local proxy via ${CMD_LOCAL_UPDATE_PROXY}: ${msg}`);
      return null;
    }
  }

  private syncPanelAndLocalState(): void {
    if (this.panel) {
      this.panel.postState(this.getPanelState());
    }

    const payload: RemoteStateNotification = {
      windowId: this.windowId,
      role: this.role,
      tunnelState: this.disabled
        ? "disconnected"
        : (this.remoteStatus?.tunnelState ?? "connecting"),
      tunnelRttMs: this.disabled ? null : (this.remoteStatus?.tunnelRttMs ?? null),
      proxyAgentTerminal: this.runtimeConfig.proxyAgentTerminal,
      classifierMode: this.remoteStatus?.classifierMode,
      routingMode: this.remoteStatus?.routingMode ?? this.runtimeConfig.routingMode,
      logLevel: this.remoteStatus?.logLevel ?? this.runtimeConfig.logLevel,
      remoteProxyPort: this.remoteStatus?.proxyPort ?? this.runtimeConfig.remoteProxyPort,
      tunnelPort: this.remoteStatus?.tunnelPort ?? this.runtimeConfig.tunnelPort,
      disabled: this.disabled,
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

  private sendDaemonRequest(
    msg: RemoteExtToDaemonMessage,
    timeoutMs = 5_000,
  ): Promise<DaemonToRemoteExtMessage> {
    if (!this.udsSocket || this.udsSocket.destroyed) {
      return Promise.reject(new Error("Remote tether daemon is not connected"));
    }
    const requestId = randomUUID();
    const withId = { ...msg, requestId };

    return new Promise<DaemonToRemoteExtMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(requestId);
        reject(new Error(`Daemon IPC request ${msg.type} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();

      this.pendingRequests.set(requestId, { resolve, reject, timer });
      const ok = sendNdjson(this.udsSocket!, withId);
      if (!ok && (!this.udsSocket || this.udsSocket.destroyed)) {
        clearTimeout(timer);
        this.pendingRequests.delete(requestId);
        reject(new Error("Failed to write IPC request to daemon"));
      }
    });
  }

  private rejectAllPending(err: Error): void {
    for (const [id, pending] of this.pendingRequests) {
      clearTimeout(pending.timer);
      pending.reject(err);
      this.pendingRequests.delete(id);
    }
  }

  private async handleConfigurationChanged(): Promise<void> {
    const nextConfig = readRuntimeConfig();
    this.runtimeConfig = nextConfig;
    this.logger.info(
      `Configuration changed (routingMode=${nextConfig.routingMode}, proxyAgentTerminal=${nextConfig.proxyAgentTerminal}, logLevel=${nextConfig.logLevel})`,
    );

    if (this.disabled) {
      return;
    }

    if (nextConfig.autoConfigureHttpProxy) {
      await this.configureMachineSettings();
    }

    if (this.udsSocket && !this.udsSocket.destroyed) {
      sendNdjson(this.udsSocket, {
        type: "UPDATE_CONFIG",
        config: nextConfig,
      } satisfies RemoteExtToDaemonMessage);
    }

    this.syncPanelAndLocalState();
  }

  private async toggleProxyAgentTerminal(explicitNext?: boolean): Promise<void> {
    const cfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
    const current = cfg.get<boolean>("proxyAgentTerminal", DEFAULT_CONFIG.proxyAgentTerminal);
    const next = typeof explicitNext === "boolean" ? explicitNext : !current;
    await cfg.update("proxyAgentTerminal", next, vscode.ConfigurationTarget.Global);
    this.runtimeConfig.proxyAgentTerminal = next;

    if (this.udsSocket && !this.udsSocket.destroyed) {
      sendNdjson(this.udsSocket, {
        type: "UPDATE_CONFIG",
        config: { proxyAgentTerminal: next },
      } satisfies RemoteExtToDaemonMessage);
    }

    this.syncPanelAndLocalState();
  }

  private async setRoutingMode(mode: RoutingMode): Promise<void> {
    const cfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
    await cfg.update("routingMode", mode, vscode.ConfigurationTarget.Global);
    this.runtimeConfig.routingMode = mode;

    if (this.udsSocket && !this.udsSocket.destroyed) {
      sendNdjson(this.udsSocket, {
        type: "UPDATE_CONFIG",
        config: { routingMode: mode },
      } satisfies RemoteExtToDaemonMessage);
    }

    this.syncPanelAndLocalState();
  }

  private async toggleRoutingMode(): Promise<void> {
    const current = this.runtimeConfig.routingMode ?? DEFAULT_ROUTING_MODE;
    const next: RoutingMode = current === "domain" ? "auto" : "domain";
    await this.setRoutingMode(next);
  }

  private async setLogLevel(level: LogLevel): Promise<void> {
    const cfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
    await cfg.update("logLevel", level, vscode.ConfigurationTarget.Global);
    this.runtimeConfig.logLevel = level;

    if (this.udsSocket && !this.udsSocket.destroyed) {
      sendNdjson(this.udsSocket, {
        type: "UPDATE_CONFIG",
        config: { logLevel: level },
      } satisfies RemoteExtToDaemonMessage);
    }

    this.syncPanelAndLocalState();
  }

  private async saveRemoteSettings(
    settings: RemoteSettingsUpdate,
  ): Promise<{ restarted: boolean }> {
    const prevProxyPort = this.runtimeConfig.remoteProxyPort;
    const prevTunnelPort = this.runtimeConfig.tunnelPort;
    const portsChanged =
      settings.remoteProxyPort !== prevProxyPort || settings.tunnelPort !== prevTunnelPort;

    const cfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
    await cfg.update("remoteProxyPort", settings.remoteProxyPort, vscode.ConfigurationTarget.Global);
    await cfg.update("tunnelPort", settings.tunnelPort, vscode.ConfigurationTarget.Global);
    await cfg.update(
      "remoteIdleTimeoutMinutes",
      settings.remoteIdleTimeoutMinutes,
      vscode.ConfigurationTarget.Global,
    );
    await cfg.update(
      "bootQueueTimeoutMs",
      settings.bootQueueTimeoutMs,
      vscode.ConfigurationTarget.Global,
    );
    await cfg.update(
      "autoConfigureHttpProxy",
      settings.autoConfigureHttpProxy,
      vscode.ConfigurationTarget.Global,
    );

    this.runtimeConfig = {
      ...this.runtimeConfig,
      ...settings,
    };

    if (!portsChanged) {
      if (settings.autoConfigureHttpProxy) {
        await this.configureMachineSettings();
      }
      if (this.udsSocket && !this.udsSocket.destroyed) {
        sendNdjson(this.udsSocket, {
          type: "UPDATE_CONFIG",
          config: this.runtimeConfig,
        } satisfies RemoteExtToDaemonMessage);
      }
      this.syncPanelAndLocalState();
      return { restarted: false };
    }

    // Ports changed: cleanly restart daemon on new ports, update Machine settings & reconnect tunnel
    this.logger.info(
      `Remote ports changed (${prevProxyPort}/${prevTunnelPort} -> ${settings.remoteProxyPort}/${settings.tunnelPort}); restarting daemon`,
    );

    if (prevTunnelPort !== settings.tunnelPort) {
      const remoteCfg = vscode.workspace.getConfiguration("remote");
      const existingAttrs = remoteCfg.get<Record<string, unknown>>("portsAttributes");
      const oldKey = String(prevTunnelPort);
      if (existingAttrs && isRecord(existingAttrs[oldKey]) && existingAttrs[oldKey]["label"] === TUNNEL_PORT_LABEL) {
        const nextAttrs: Record<string, unknown> = { ...existingAttrs };
        delete nextAttrs[oldKey];
        await remoteCfg.update(
          "portsAttributes",
          Object.keys(nextAttrs).length > 0 ? nextAttrs : undefined,
          vscode.ConfigurationTarget.Global,
        );
      }
    }

    try {
      await vscode.commands.executeCommand(CMD_LOCAL_DISCONNECT_TUNNEL, {
        remoteWindowId: this.windowId,
        reason: "port-reconfigure",
      });
    } catch {
      // Ignore if local extension isn't available
    }

    if (this.udsSocket && !this.udsSocket.destroyed) {
      sendNdjson(this.udsSocket, {
        type: "SHUTDOWN",
        reason: "port-reconfigure",
      } satisfies RemoteExtToDaemonMessage);
      this.udsSocket.end();
      this.udsSocket.destroy();
      this.udsSocket = null;
    }

    await delay(150);

    const bootRes = await ensureRemoteDaemon({
      remoteProxyPort: this.runtimeConfig.remoteProxyPort,
      tunnelPort: this.runtimeConfig.tunnelPort,
      bootQueueTimeoutMs: this.runtimeConfig.bootQueueTimeoutMs,
      config: this.runtimeConfig,
    });
    this.socketPath = bootRes.socketPath;

    if (this.runtimeConfig.autoConfigureHttpProxy) {
      await this.configureMachineSettings();
    }
    await this.connectToDaemon(bootRes.socketPath);
    this.syncPanelAndLocalState();
    return { restarted: true };
  }

  private async reconnectTunnel(): Promise<void> {
    this.disabled = false;
    this.syncPanelAndLocalState();

    if (!this.udsSocket || this.udsSocket.destroyed) {
      const res = await ensureRemoteDaemon({
        remoteProxyPort: this.runtimeConfig.remoteProxyPort,
        tunnelPort: this.runtimeConfig.tunnelPort,
        bootQueueTimeoutMs: this.runtimeConfig.bootQueueTimeoutMs,
        config: this.runtimeConfig,
      });
      this.socketPath = res.socketPath;
      await this.configureMachineSettings();
      await this.connectToDaemon(res.socketPath);
      return;
    }

    try {
      const reply = await this.sendDaemonRequest({
        type: "CLAIM_LEADER",
        windowId: this.windowId,
        force: true,
      });
      if (reply.type === "ROLE_ASSIGNED" && reply.role === "leader" && reply.tokenHex) {
        const tunnelPort = this.remoteStatus?.tunnelPort ?? this.runtimeConfig.tunnelPort;
        await this.establishReverseTunnel(tunnelPort, reply.tokenHex);
      }
    } catch {
      if (this.activeTokenHex) {
        const tunnelPort = this.remoteStatus?.tunnelPort ?? this.runtimeConfig.tunnelPort;
        await this.establishReverseTunnel(tunnelPort, this.activeTokenHex);
      }
    }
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
    this.stopTimers();
    this.logger.info("Disabling Antigravity Tether and restoring managed settings");

    await this.restoreMachineSettings();

    try {
      await vscode.commands.executeCommand(CMD_LOCAL_DISCONNECT_TUNNEL, {
        remoteWindowId: this.windowId,
      });
    } catch {
      // Ignore if local extension isn't available
    }

    if (this.udsSocket && !this.udsSocket.destroyed) {
      sendNdjson(this.udsSocket, {
        type: "SHUTDOWN",
        reason: "user-disabled",
      } satisfies RemoteExtToDaemonMessage);
      this.udsSocket.end();
      this.udsSocket = null;
    }

    this.remoteStatus = null;
    this.role = null;
    this.activeTokenHex = "";
    this.syncPanelAndLocalState();

    void vscode.window.showInformationMessage(t(this.locale, "notify.cleanupComplete"));
  }

  private async runFullDiagnostics(showToast: boolean): Promise<FullDiagnosticsReport> {
    this.runningDiagnostics = true;
    this.panel?.postState(this.getPanelState());

    let remoteDiagnostics: RemoteDiagnosticsResult | null = null;
    let remoteStatus: DaemonStatusSnapshot | null = this.remoteStatus;
    let localProbe: LocalProbeResult | null = null;
    let localWorkerStatus: LocalWorkerStatus | null = null;

    // 1. Remote daemon diagnostics + live status (including recentLogs tail)
    if (this.udsSocket && !this.udsSocket.destroyed) {
      try {
        const diagMsg = await this.sendDaemonRequest({ type: "RUN_DIAGNOSTICS" }, 5_000);
        if (diagMsg.type === "DIAGNOSTICS_RESULT") {
          remoteDiagnostics = diagMsg.result;
        }
      } catch {
        // Handled below
      }
      try {
        const statusMsg = await this.sendDaemonRequest({ type: "GET_STATUS" }, 5_000);
        if (statusMsg.type === "STATUS_UPDATE") {
          remoteStatus = statusMsg.status;
          this.remoteStatus = statusMsg.status;
        }
      } catch {
        // Ignore
      }
    }

    // Augment remote checks with VS Code http.proxy setting
    const httpProxyVal = vscode.workspace.getConfiguration("http").get<string>("proxy") ?? null;
    const expectedProxy = `http://127.0.0.1:${this.runtimeConfig.remoteProxyPort}`;
    const envProxy =
      process.env["HTTP_PROXY"] ??
      process.env["http_proxy"] ??
      process.env["HTTPS_PROXY"] ??
      process.env["https_proxy"] ??
      null;

    const httpProxyCheck: DiagnosticCheckItem = {
      id: "httpProxySetting",
      label: t(this.locale, "diag.check.httpProxySetting"),
      status: httpProxyVal === expectedProxy ? "pass" : "warn",
      detail:
        httpProxyVal === expectedProxy
          ? `http.proxy = ${httpProxyVal}`
          : `http.proxy is "${httpProxyVal ?? "(unset)"}" (expected ${expectedProxy})`,
    };

    if (remoteDiagnostics) {
      remoteDiagnostics = {
        ...remoteDiagnostics,
        httpProxySetting: httpProxyVal,
        envProxyConfigured: Boolean(envProxy),
        checks: [...remoteDiagnostics.checks, httpProxyCheck],
      };
    } else {
      remoteDiagnostics = {
        timestamp: Date.now(),
        daemonReachable: false,
        daemonPid: null,
        proxyListening: false,
        tunnelListening: false,
        tunnelState: "disconnected",
        tunnelRttMs: null,
        classifierMode: "domain-fallback",
        procReadable: false,
        envProxyConfigured: Boolean(envProxy),
        httpProxySetting: httpProxyVal,
        checks: [
          {
            id: "remoteDaemon",
            label: t(this.locale, "diag.check.remoteDaemon"),
            status: "fail",
            detail: `Daemon UDS unreachable (${this.socketPath ?? "not initialized"})`,
          },
          httpProxyCheck,
        ],
      };
    }

    // 2. Local extension status & probe
    try {
      const probe = await vscode.commands.executeCommand<LocalProbeResult | undefined>(
        CMD_LOCAL_PROBE_PROXY,
      );
      if (probe && typeof probe === "object") {
        localProbe = probe;
        this.localProbe = probe;
      }
    } catch {
      // Local extension missing or busy
    }

    try {
      const raw = await vscode.commands.executeCommand<unknown>(CMD_LOCAL_GET_STATUS);
      const { status } = unwrapLocalStatusResponse(raw);
      if (status) {
        localWorkerStatus = status;
        this.localStatus = status;
      }
    } catch {
      // Local extension missing or busy
    }

    let passed = 0;
    let warnings = 0;
    let failed = 0;

    if (localProbe) {
      if (localProbe.ok) passed += 1;
      else failed += 1;
    } else {
      warnings += 1;
    }

    for (const check of remoteDiagnostics.checks) {
      if (check.status === "pass") passed += 1;
      else if (check.status === "warn") warnings += 1;
      else if (check.status === "fail") failed += 1;
    }

    const report: FullDiagnosticsReport = {
      timestamp: Date.now(),
      localProbe,
      localWorkerStatus,
      remoteDiagnostics,
      remoteStatus,
      summary: { passed, warnings, failed },
    };

    this.lastDiagnostics = report;
    this.runningDiagnostics = false;
    this.syncPanelAndLocalState();

    if (showToast) {
      void vscode.window.showInformationMessage(t(this.locale, "diag.summary", report.summary));
    }

    return report;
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
        if (this.udsSocket && !this.udsSocket.destroyed) {
          try {
            const msg = await this.sendDaemonRequest({ type: "GET_STATUS" }, 3_000);
            if (msg.type === "STATUS_UPDATE") {
              this.remoteStatus = msg.status;
            }
          } catch {
            // Ignore
          }
        }
        await this.refreshLocalStatus();
      },
      onToggleTerminalProxy: (next) => this.toggleProxyAgentTerminal(next),
      onSetRoutingMode: (mode) => this.setRoutingMode(mode),
      onSetLogLevel: (level) => this.setLogLevel(level),
      onSaveLocalProxy: (cfg) => this.saveLocalProxyFromPanel(cfg),
      onProbeLocalProxy: () => this.probeLocalProxyNow(),
      onSaveRemoteSettings: (settings) => this.saveRemoteSettings(settings),
      onReconnect: () => this.reconnectTunnel(),
      onRunDiagnostics: () => this.runFullDiagnostics(false),
      onCopyDiagnosticsReport: async () => {
        const report = this.lastDiagnostics ?? (await this.runFullDiagnostics(false));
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
      onDisableAndCleanup: () => this.disableAndCleanup(),
      onDispose: () => {
        this.panel = null;
        this.sendStatsSubscription(false);
      },
    });

    this.panel = created;
    this.sendStatsSubscription(true);
    this.panel.postState(this.getPanelState());
    void this.refreshLocalStatus();
  }

  private async showQuickPickMenu(): Promise<void> {
    const termState = this.runtimeConfig.proxyAgentTerminal
      ? t(this.locale, "statusBar.terminalProxyOn")
      : t(this.locale, "statusBar.terminalProxyOff");

    interface ActionItem extends vscode.QuickPickItem {
      action: () => Promise<void> | void;
    }

    const items: ActionItem[] = [
      {
        label: `$(dashboard) ${t(this.locale, "quickPick.openPanel")}`,
        description: t(this.locale, "quickPick.openPanelDesc"),
        action: () => this.openPanel(),
      },
      {
        label: `$(terminal) ${t(this.locale, "quickPick.toggleTerminalProxy")}`,
        description: t(this.locale, "quickPick.toggleTerminalProxyDesc", { state: termState }),
        action: () => this.toggleProxyAgentTerminal(),
      },
      {
        label: `$(git-branch) ${
          this.runtimeConfig.routingMode === "domain"
            ? t(this.locale, "hover.switchToAuto")
            : t(this.locale, "hover.switchToDomain")
        }`,
        action: () => this.toggleRoutingMode(),
      },
      {
        label: `$(pulse) ${t(this.locale, "quickPick.runDiagnostics")}`,
        description: t(this.locale, "quickPick.runDiagnosticsDesc"),
        action: async () => {
          this.openPanel();
          await this.runFullDiagnostics(true);
        },
      },
      {
        label: `$(sync) ${t(this.locale, "quickPick.reconnect")}`,
        description: t(this.locale, "quickPick.reconnectDesc"),
        action: () => this.reconnectTunnel(),
      },
      {
        label: `$(output) ${t(this.locale, "hover.showRemoteLogs")}`,
        action: () => {
          this.logger.show(true);
        },
      },
      {
        label: `$(settings-gear) ${t(this.locale, "quickPick.configureLocalProxy")}`,
        description: t(this.locale, "quickPick.configureLocalProxyDesc"),
        action: async () => {
          try {
            await vscode.commands.executeCommand(CMD_CONFIGURE_LOCAL_PROXY);
          } catch {
            void vscode.window.showWarningMessage(t(this.locale, "notify.missingLocalExt"));
          }
        },
      },
      {
        label: `$(gear) ${t(this.locale, "hover.openSettings")}`,
        action: () => this.openIdeSettings(),
      },
      {
        label: `$(trash) ${t(this.locale, "quickPick.disableAndCleanup")}`,
        description: t(this.locale, "quickPick.disableAndCleanupDesc"),
        action: () => this.disableAndCleanup(),
      },
    ];

    const picked = await vscode.window.showQuickPick(items, {
      title: t(this.locale, "quickPick.title"),
      placeHolder: t(this.locale, "quickPick.placeholder"),
    });
    if (picked) {
      await picked.action();
    }
  }

  private getPanelState(): PanelStatePayload {
    return {
      locale: this.locale,
      disabled: this.disabled,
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
  // 0-await synchronous early bind FIRST before any async work or heavy VS Code API calls!
  const initialConfig = readRuntimeConfig();
  const daemonBootPromise = ensureRemoteDaemon({
    remoteProxyPort: initialConfig.remoteProxyPort,
    tunnelPort: initialConfig.tunnelPort,
    bootQueueTimeoutMs: initialConfig.bootQueueTimeoutMs,
    config: initialConfig,
  });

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
