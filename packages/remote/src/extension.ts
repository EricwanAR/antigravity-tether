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
  CMD_RESOLVE_PROXY_SCOPE_CONFLICT,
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
  formatLocalProxyLogLabel,
  mergeNoProxyEntries,
  MIN_ANTIGRAVITY_IDE_VERSION,
  NdjsonFramer,
  normalizeLogLevel,
  normalizeRoutingMode,
  PROTOCOL_VERSION,
  resolveLocale,
  sendNdjson,
  t,
  TUNNEL_PORT_LABEL,
  validateRemotePorts,
  validateSecureSocketPath,
  type ConnectTunnelPayload,
  type ConnectTunnelResult,
  type DaemonRole,
  type DaemonStatusSnapshot,
  type DaemonToRemoteExtMessage,
  type DiagnosticCheckItem,
  type FullDiagnosticsReport,
  type LocalProbeResult,
  type LocalProxyConfig,
  type LocalWorkerStatus,
  type LogLevel,
  type ProxyConflictReason,
  type RemoteDiagnosticsResult,
  type RemoteExtToDaemonMessage,
  type RemoteRuntimeConfig,
  type RemoteStateNotification,
  type RoutingMode,
} from "@antigravity-tether/shared";
import {
  ensureRemoteDaemon,
  probeDaemonSocket,
  type EnsureRemoteDaemonOptions,
  type EnsureRemoteDaemonResult,
} from "./early-bind.ts";
import { detectRunningAgyPids } from "./worker/proc-classifier.ts";
import type {
  createTetherPanel,
  PanelStatePayload,
  RemoteSettingsUpdate,
  TetherPanelController,
} from "./panel.ts";

declare const __ANTIGRAVITY_TETHER_VERSION__: string | undefined;

const STATE_KEY_SAVED_MACHINE_SETTINGS_V2 = "antigravityTether.savedMachineSettings.v2";
const UDS_WELCOME_TIMEOUT_MS = 5_000;
const REMOTE_SETTINGS_KEYS: ReadonlyArray<keyof RemoteSettingsUpdate> = [
  "remoteProxyPort",
  "tunnelPort",
  "remoteIdleTimeoutMinutes",
  "bootQueueTimeoutMs",
  "autoConfigureHttpProxy",
];

interface SavedPortAttributeRecord {
  existed: boolean;
  original: unknown;
  lastWrittenLabel: string;
  originalHadLabel?: boolean;
  originalLabel?: unknown;
  originalHadOnAutoForward?: boolean;
  originalOnAutoForward?: unknown;
  lastWrittenOnAutoForward?: string;
}

interface PendingNoProxyWrite {
  before: string[];
  target: string[];
  added: string[];
}

interface SavedMachineSettingsV2 {
  proxy: {
    existed: boolean;
    original: string | undefined;
    lastWritten: string | undefined;
    /** Candidate proxy value persisted BEFORE `http.proxy` update completes (Finding #2). */
    pendingWritten?: string;
  };
  noProxy: {
    existed: boolean;
    original: string[] | string | undefined;
    addedEntries: string[];
    /** Single structured pending write record (`before -> target`) for crash-safe confirmation (M1). */
    pendingWrite?: PendingNoProxyWrite;
  };
  portAttributes: Record<string, SavedPortAttributeRecord>;
}

interface WrittenSettingSnapshot {
  key: keyof RemoteSettingsUpdate;
  existed: boolean;
  globalValue: unknown;
  /** Exact `globalValue` written/observed in Global scope for ownership verification during rollback (M3). */
  writtenGlobalValue: unknown;
}

class DaemonPortMismatchError extends Error {
  readonly actualProxyPort: number;
  readonly actualTunnelPort: number;
  readonly connectedWindows: number;

  constructor(
    expectedProxyPort: number,
    expectedTunnelPort: number,
    actualProxyPort: number,
    actualTunnelPort: number,
    connectedWindows: number,
  ) {
    super(
      `Daemon WELCOME port mismatch (expected ${expectedProxyPort}/${expectedTunnelPort}, got ${actualProxyPort}/${actualTunnelPort}, activeWindows=${connectedWindows})`,
    );
    this.name = "DaemonPortMismatchError";
    this.actualProxyPort = actualProxyPort;
    this.actualTunnelPort = actualTunnelPort;
    this.connectedWindows = connectedWindows;
  }
}

class SettingsRollbackError extends Error {
  readonly failedRollbackKeys: readonly string[];

  constructor(message: string, failedRollbackKeys: readonly string[]) {
    super(message);
    this.name = "SettingsRollbackError";
    this.failedRollbackKeys = failedRollbackKeys;
  }
}

class MultiWindowPortConflictError extends Error {
  readonly failedRollbackKeys: readonly string[];

  constructor(message: string, failedRollbackKeys: readonly string[] = []) {
    super(message);
    this.name = "MultiWindowPortConflictError";
    this.failedRollbackKeys = failedRollbackKeys;
  }
}

function getFailedRollbackKeys(err: unknown): readonly string[] {
  if (err instanceof SettingsRollbackError || err instanceof MultiWindowPortConflictError) {
    return err.failedRollbackKeys;
  }
  return [];
}

function buildEnsureDaemonOptions(cfg: RemoteRuntimeConfig): EnsureRemoteDaemonOptions {
  return {
    remoteProxyPort: cfg.remoteProxyPort,
    tunnelPort: cfg.tunnelPort,
    bootQueueTimeoutMs: cfg.bootQueueTimeoutMs,
    config: cfg,
  };
}

function resolveExtensionVersionFromContext(context: vscode.ExtensionContext): string {
  const pkgJson = context.extension.packageJSON as { version?: unknown } | undefined;
  if (typeof pkgJson?.version === "string" && pkgJson.version.length > 0) {
    return pkgJson.version;
  }
  return typeof __ANTIGRAVITY_TETHER_VERSION__ === "string"
    ? __ANTIGRAVITY_TETHER_VERSION__
    : "0.4.0";
}

function waitSocketClose(sock: net.Socket, timeoutMs = 500): Promise<void> {
  if (sock.destroyed) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let settled = false;
    const done = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.off("close", done);
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    timer.unref?.();
    sock.once("close", done);
  });
}

interface LocalGetStatusEnvelope {
  ok?: boolean;
  status?: LocalWorkerStatus;
  lastProbe?: LocalProbeResult | null;
  probe?: LocalProbeResult | null;
  error?: string;
}

type WelcomeMessage = Extract<DaemonToRemoteExtMessage, { type: "WELCOME" }>;

function unwrapLocalStatusResponse(raw: unknown): {
  ok: boolean;
  status: LocalWorkerStatus | null;
  lastProbe: LocalProbeResult | null;
  error?: string;
} {
  if (!isRecord(raw)) {
    return { ok: false, status: null, lastProbe: null };
  }
  const envelope = raw as LocalGetStatusEnvelope;
  const rawProbe = envelope.lastProbe ?? envelope.probe;
  const probe =
    isRecord(rawProbe) && typeof rawProbe["ok"] === "boolean"
      ? (rawProbe as unknown as LocalProbeResult)
      : null;

  if (isRecord(envelope.status) && typeof envelope.status["state"] === "string") {
    return {
      ok: envelope.ok !== false,
      status: envelope.status,
      lastProbe: probe,
      error: typeof envelope.error === "string" ? envelope.error : undefined,
    };
  }
  if (typeof raw["state"] === "string" && isRecord(raw["localProxy"])) {
    return { ok: true, status: raw as unknown as LocalWorkerStatus, lastProbe: null };
  }
  return {
    ok: envelope.ok === true,
    status: null,
    lastProbe: probe,
    error: typeof envelope.error === "string" ? envelope.error : undefined,
  };
}

function parseConnectTunnelResult(raw: unknown): ConnectTunnelResult | null {
  if (!isRecord(raw) || typeof raw["ok"] !== "boolean") {
    return null;
  }
  if (raw["ok"] === true) {
    return {
      ok: true,
      status: raw["status"] as LocalWorkerStatus,
    };
  }
  return {
    ok: false,
    status: raw["status"] as LocalWorkerStatus,
    error: typeof raw["error"] === "string" ? raw["error"] : "Local tunnel connect failed",
    fatal: typeof raw["fatal"] === "boolean" ? raw["fatal"] : undefined,
  };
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

/**
 * M1: Shared reconciliation for an interrupted `http.noProxy` write (`before -> target`).
 * Promotes `pendingWrite.added` into confirmed `addedEntries` ONLY when the current disk value
 * proves Tether's target write actually landed; discards ambiguous pending state to preserve user entries.
 */
function reconcilePendingNoProxyWrite(
  saved: SavedMachineSettingsV2,
  currentNoProxyRaw: unknown,
): boolean {
  const pending = saved.noProxy.pendingWrite;
  if (!pending) {
    return false;
  }
  const currentEntries = mergeNoProxyEntries(
    currentNoProxyRaw as string[] | string | undefined,
    [],
  ).merged;
  const currentExact = new Set(currentEntries);
  const confirmed =
    pending.added.length > 0 && pending.target.every((entry) => currentExact.has(entry));
  if (confirmed) {
    const ownedLower = new Set(saved.noProxy.addedEntries.map((e) => e.toLowerCase()));
    for (const entry of pending.added) {
      const lower = entry.toLowerCase();
      if (!ownedLower.has(lower)) {
        saved.noProxy.addedEntries.push(entry);
        ownedLower.add(lower);
      }
    }
  }
  delete saved.noProxy.pendingWrite;
  return true;
}

function hasNonPortConfigDiff(a: RemoteRuntimeConfig, b: RemoteRuntimeConfig): boolean {
  return (
    a.proxyAgentTerminal !== b.proxyAgentTerminal ||
    a.routingMode !== b.routingMode ||
    a.logLevel !== b.logLevel ||
    a.remoteIdleTimeoutMinutes !== b.remoteIdleTimeoutMinutes ||
    a.bootQueueTimeoutMs !== b.bootQueueTimeoutMs ||
    a.autoConfigureHttpProxy !== b.autoConfigureHttpProxy ||
    !stringArraysEqual(a.directDomains, b.directDomains) ||
    !stringArraysEqual(a.proxyDomains, b.proxyDomains)
  );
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

function readRuntimeConfig(logger?: vscode.LogOutputChannel): RemoteRuntimeConfig {
  const cfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
  let remoteProxyPort = cfg.get<number>("remoteProxyPort", DEFAULT_CONFIG.remoteProxyPort);
  let tunnelPort = cfg.get<number>("tunnelPort", DEFAULT_CONFIG.tunnelPort);

  // L2: Enforce valid distinct remote ports, falling back to defaults if settings are invalid
  const portErr = validateRemotePorts(remoteProxyPort, tunnelPort);
  if (portErr !== null) {
    logger?.warn(
      `Invalid port configuration (${remoteProxyPort}/${tunnelPort}): ${portErr}; falling back to defaults ${DEFAULT_CONFIG.remoteProxyPort}/${DEFAULT_CONFIG.tunnelPort}`,
    );
    remoteProxyPort = DEFAULT_CONFIG.remoteProxyPort;
    tunnelPort = DEFAULT_CONFIG.tunnelPort;
  }

  return {
    remoteProxyPort,
    tunnelPort,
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

function isUseLocalProxyConfigEnabled(): boolean {
  return (
    vscode.workspace.getConfiguration("http").get<boolean>("useLocalProxyConfiguration") === true
  );
}

function getProxyConflictReason(cfg: RemoteRuntimeConfig): ProxyConflictReason | null {
  return cfg.autoConfigureHttpProxy && isUseLocalProxyConfigEnabled()
    ? "useLocalProxyConfiguration"
    : null;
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

function buildFieldLevelPortAttrRecord(
  existed: boolean,
  originalValue: unknown,
): SavedPortAttributeRecord {
  const origRec = existed && isRecord(originalValue) ? originalValue : null;
  const originalHadLabel = Boolean(
    origRec && Object.prototype.hasOwnProperty.call(origRec, "label"),
  );
  const originalHadOnAutoForward = Boolean(
    origRec && Object.prototype.hasOwnProperty.call(origRec, "onAutoForward"),
  );
  return {
    existed,
    original: existed ? (origRec ? { ...origRec } : originalValue) : undefined,
    lastWrittenLabel: TUNNEL_PORT_LABEL,
    originalHadLabel,
    originalLabel: originalHadLabel ? origRec?.["label"] : undefined,
    originalHadOnAutoForward,
    originalOnAutoForward: originalHadOnAutoForward ? origRec?.["onAutoForward"] : undefined,
    lastWrittenOnAutoForward: "silent",
  };
}

/**
 * Restores/removes ONLY the two Tether-managed fields (`label` and `onAutoForward`)
 * if they still match what Tether wrote, preserving any pre-existing or user-added fields
 * (e.g. `protocol: "https"`).
 */
function restoreFieldLevelPortAttr(
  currentAttr: unknown,
  rec: SavedPortAttributeRecord,
): { mutated: boolean; nextValue: Record<string, unknown> | undefined } {
  if (!isRecord(currentAttr)) {
    return { mutated: false, nextValue: undefined };
  }

  const nextObj: Record<string, unknown> = { ...currentAttr };
  const origRec = isRecord(rec.original) ? rec.original : null;
  let mutated = false;

  if (nextObj["label"] === rec.lastWrittenLabel) {
    const hadLabel =
      rec.originalHadLabel ??
      Boolean(origRec && Object.prototype.hasOwnProperty.call(origRec, "label"));
    const origLabel =
      rec.originalHadLabel !== undefined ? rec.originalLabel : origRec?.["label"];
    if (hadLabel) {
      nextObj["label"] = origLabel;
    } else {
      delete nextObj["label"];
    }
    mutated = true;
  }

  const expectedOnAutoForward = rec.lastWrittenOnAutoForward ?? "silent";
  if (nextObj["onAutoForward"] === expectedOnAutoForward) {
    const hadOaf =
      rec.originalHadOnAutoForward ??
      Boolean(origRec && Object.prototype.hasOwnProperty.call(origRec, "onAutoForward"));
    const origOaf =
      rec.originalHadOnAutoForward !== undefined
        ? rec.originalOnAutoForward
        : origRec?.["onAutoForward"];
    if (hadOaf) {
      nextObj["onAutoForward"] = origOaf;
    } else {
      delete nextObj["onAutoForward"];
    }
    mutated = true;
  }

  if (!mutated) {
    return { mutated: false, nextValue: undefined };
  }

  if (Object.keys(nextObj).length === 0 && !rec.existed) {
    return { mutated: true, nextValue: undefined };
  }

  return { mutated: true, nextValue: nextObj };
}

class RemoteExtensionController implements vscode.Disposable {
  private readonly context: vscode.ExtensionContext;
  private readonly locale: "en" | "zh";
  private readonly windowId: string = randomUUID();
  private readonly extensionVersion: string;
  private readonly logger: vscode.LogOutputChannel;

  private runtimeConfig: RemoteRuntimeConfig;
  private activeDaemonProxyPort: number | null = null;
  private activeDaemonTunnelPort: number | null = null;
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
  private conflictReason: ProxyConflictReason | null = null;
  private conflictNotified = false;
  private missingLocalNotified = false;
  private staleTunnelNotified = false;
  private lastNotifiedLocalStateKey: string | null = null;
  private lastShutdownReason: string | null = null;

  private lifecycleChain: Promise<void> = Promise.resolve();
  private lifecycleGeneration = 0;
  private machineSettingsConverged = false;
  private suppressConfigEventsDepth = 0;

  private panel: TetherPanelController | null = null;
  private readonly pendingRequests = new Map<string, PendingIpcRequest>();
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private connectSequence = 0;

  constructor(context: vscode.ExtensionContext, initialConfig: RemoteRuntimeConfig) {
    this.context = context;
    this.locale = resolveLocale(vscode.env.language);
    this.runtimeConfig = initialConfig;
    this.extensionVersion = resolveExtensionVersionFromContext(context);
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
    this.checkAntigravityIdeVersion();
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
          this.checkColdStartRunningAgy();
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
    this.sendStatsSubscription(false);
    this.rejectAllPending(new Error("Extension deactivated"));
    this.detachUdsSocket(true);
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
    this.machineSettingsConverged = false;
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
    this.scheduleDaemonReconnect();
  }

  private async persistSavedMachineSettings(
    saved: SavedMachineSettingsV2 | undefined,
    bestEffort = false,
  ): Promise<void> {
    try {
      await this.context.globalState.update(STATE_KEY_SAVED_MACHINE_SETTINGS_V2, saved);
    } catch (err) {
      if (!bestEffort) {
        throw err;
      }
    }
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

    this.socketPath = bootResult.socketPath;
    this.logger.info(
      `Remote daemon ready (coldStart=${bootResult.coldStart}, socketPath=${bootResult.socketPath}, daemonPid=${bootResult.daemonPid ?? "?"}, earlySockets=${bootResult.earlySocketsTransferred})`,
    );

    try {
      await this.connectToDaemon(bootResult.socketPath, expectedPorts);
    } catch (err) {
      if (!(err instanceof DaemonPortMismatchError)) {
        throw err;
      }

      // H1/H2/H3: Atomically shut down mismatched daemon ONLY if sole window;
      // on confirmed conflict detach AND clear stale active ports so the user can recover!
      const stopOutcome = await this.requestDaemonShutdown("port-mismatch-restart", {
        onlyIfSoleWindow: true,
      });
      if (stopOutcome !== "accepted") {
        this.detachUdsSocket(true);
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
      this.socketPath = bootResult.socketPath;
      try {
        await this.connectToDaemon(bootResult.socketPath, expectedPorts);
      } catch (retryErr) {
        if (retryErr instanceof DaemonPortMismatchError) {
          this.detachUdsSocket(true);
          this.clearActiveDaemonSession();
        }
        throw retryErr;
      }
    }

    if (this.isStaleGeneration(gen)) {
      this.detachUdsSocket(true);
      return null;
    }

    await this.convergeMachineSettings({ isolateErrors: true });
    return bootResult;
  }

  /**
   * Single unified ownership-aware Machine convergence used across startup, reconnect,
   * Settings edits, Panel save, and port reconfiguration.
   */
  private async convergeMachineSettings(options?: {
    force?: boolean;
    isolateErrors?: boolean;
  }): Promise<void> {
    const needed =
      Boolean(options?.force) ||
      !this.machineSettingsConverged ||
      (!this.runtimeConfig.autoConfigureHttpProxy && this.hasManagedMachineSettings());
    if (!needed) {
      return;
    }

    try {
      if (!this.runtimeConfig.autoConfigureHttpProxy) {
        if (this.hasManagedMachineSettings()) {
          await this.restoreMachineSettings();
        }
        this.machineSettingsConverged = true;
        return;
      }

      await this.configureMachineSettings();
      this.machineSettingsConverged = true;
    } catch (err) {
      this.machineSettingsConverged = false;
      this.syncPanelAndLocalState();
      if (!options?.isolateErrors) {
        throw err;
      }
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`Failed to converge Machine proxy settings (keeping active daemon): ${msg}`);
    }
  }

  /**
   * H2 & M1: Requests daemon shutdown over UDS with tri-state result (`"accepted" | "rejected" | "uncertain"`).
   * - Registers a scoped `close` listener removed in `finally` so rejected/uncertain paths leak ZERO listeners/timers.
   * - When `onlyIfSoleWindow: true` and rejected/uncertain, NEVER detaches or destroys `this.udsSocket`.
   */
  private async requestDaemonShutdown(
    reason: string,
    options?: { onlyIfSoleWindow?: boolean },
  ): Promise<"accepted" | "rejected" | "uncertain"> {
    const sock = this.udsSocket;
    if (!sock || sock.destroyed) {
      if (!options?.onlyIfSoleWindow) {
        this.detachUdsSocket(true);
        return "accepted";
      }
      return "uncertain";
    }

    const finalizeAcceptedClose = async (): Promise<"accepted"> => {
      this.detachUdsSocket(false);
      await waitSocketClose(sock, 500);
      if (!sock.destroyed) {
        sock.destroy();
      }
      await delay(50);
      return "accepted";
    };

    if (options?.onlyIfSoleWindow) {
      let socketClosed = false;
      const onClose = (): void => {
        socketClosed = true;
      };
      sock.once("close", onClose);
      try {
        const reply = await this.sendDaemonRequest(
          { type: "SHUTDOWN", reason, onlyIfSoleWindowId: this.windowId },
          1_500,
        );
        if (reply.type === "SHUTDOWN_RESULT") {
          if (!reply.accepted) {
            this.logger.warn(
              `Daemon refused sole-window shutdown (reason=${reason}): another window is active; preserving connection`,
            );
            return "rejected";
          }
          return await finalizeAcceptedClose();
        }
        this.logger.warn(
          `Unexpected reply to sole-window SHUTDOWN (type=${reply.type}, reason=${reason}); treating as uncertain`,
        );
        return "uncertain";
      } catch {
        if (!socketClosed && !sock.destroyed) {
          this.logger.warn(
            `Timed out waiting for sole-window SHUTDOWN_RESULT (reason=${reason}); preserving connection`,
          );
          return "uncertain";
        }
        await waitSocketClose(sock, 500);
        await delay(50);
        if (this.socketPath) {
          try {
            if (!(await probeDaemonSocket(this.socketPath, 150))) {
              this.detachUdsSocket(true);
              return "accepted";
            }
          } catch {
            // Probe error cannot confirm shutdown
          }
        }
        return "uncertain";
      } finally {
        sock.off("close", onClose);
      }
    }

    sendNdjson(sock, { type: "SHUTDOWN", reason } satisfies RemoteExtToDaemonMessage);
    sock.end();
    return finalizeAcceptedClose();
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

  /**
   * Safely detaches `this.udsSocket` BEFORE closing/destroying it so any stale `close`
   * event from the old socket is ignored and never clobbers a newer connection.
   */
  private detachUdsSocket(destroy: boolean): void {
    this.stopTimers();
    const old = this.udsSocket;
    this.udsSocket = null;
    if (destroy && old) {
      try {
        old.destroy();
      } catch {
        // Ignore already-destroyed socket
      }
    }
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
    if (
      versionResult.isAntigravityIde &&
      versionResult.raw !== null &&
      versionResult.parsed !== null &&
      !versionResult.meetsMinimum
    ) {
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
    this.machineSettingsConverged = false;
    this.stopTimers();

    try {
      await vscode.commands.executeCommand(CMD_LOCAL_DISCONNECT_TUNNEL, {
        remoteWindowId: this.windowId,
        reason: "proxy-scope-conflict",
      });
    } catch {
      // Ignore if local extension isn't available
    }

    if (this.udsSocket && !this.udsSocket.destroyed) {
      const stopOutcome = await this.requestDaemonShutdown("proxy-scope-conflict", {
        onlyIfSoleWindow: true,
      });
      if (stopOutcome !== "accepted") {
        this.detachUdsSocket(true);
      }
    } else if (this.udsSocket) {
      this.detachUdsSocket(true);
    }

    this.clearActiveDaemonSession();
    this.syncPanelAndLocalState();
    this.notifyProxyScopeConflict();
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

  private hasManagedMachineSettings(): boolean {
    return (
      this.context.globalState.get<SavedMachineSettingsV2>(STATE_KEY_SAVED_MACHINE_SETTINGS_V2) !==
      undefined
    );
  }

  /**
   * Loads persisted Machine settings ownership record, returning `null` when Tether never wrote settings.
   */
  private readExistingSavedMachineSettings(): SavedMachineSettingsV2 | null {
    const existingV2 = this.context.globalState.get<SavedMachineSettingsV2>(
      STATE_KEY_SAVED_MACHINE_SETTINGS_V2,
    );
    if (!existingV2) {
      return null;
    }
    const clonedAttrs: Record<string, SavedPortAttributeRecord> = {};
    for (const [key, rec] of Object.entries(existingV2.portAttributes)) {
      clonedAttrs[key] = { ...rec };
    }
    return {
      proxy: { ...existingV2.proxy },
      noProxy: {
        ...existingV2.noProxy,
        addedEntries: [...existingV2.noProxy.addedEntries],
        ...(existingV2.noProxy.pendingWrite
          ? {
              pendingWrite: {
                before: [...existingV2.noProxy.pendingWrite.before],
                target: [...existingV2.noProxy.pendingWrite.target],
                added: [...existingV2.noProxy.pendingWrite.added],
              },
            }
          : {}),
      },
      portAttributes: clonedAttrs,
    };
  }

  private async configureMachineSettings(): Promise<void> {
    if (!this.runtimeConfig.autoConfigureHttpProxy || isUseLocalProxyConfigEnabled()) {
      return;
    }

    const httpCfg = vscode.workspace.getConfiguration("http");
    const proxyInspect = httpCfg.inspect<string>("proxy");
    const noProxyInspect = httpCfg.inspect<string[] | string>("noProxy");
    const remoteCfg = vscode.workspace.getConfiguration("remote");
    const desiredProxy = `http://127.0.0.1:${this.runtimeConfig.remoteProxyPort}`;
    const portKey = String(this.runtimeConfig.tunnelPort);

    const existing = this.readExistingSavedMachineSettings();
    const saved: SavedMachineSettingsV2 =
      existing ??
      (() => {
        const origProxy =
          typeof proxyInspect?.globalValue === "string" ? proxyInspect.globalValue : undefined;
        const rawOrigNoProxy = noProxyInspect?.globalValue as string[] | string | undefined;
        const origNoProxy = Array.isArray(rawOrigNoProxy) ? [...rawOrigNoProxy] : rawOrigNoProxy;
        return {
          proxy: {
            existed: origProxy !== undefined,
            original: origProxy,
            lastWritten: undefined,
          },
          noProxy: {
            existed: origNoProxy !== undefined,
            original: origNoProxy,
            addedEntries: [],
          },
          portAttributes: {},
        };
      })();

    // Finding #2: Keep `proxy.lastWritten` as the last CONFIRMED written value; persist `pendingWritten`
    // BEFORE mutating `http.proxy`, then converge `lastWritten` ONLY after `httpCfg.update` succeeds.
    const needsProxyWrite = proxyInspect?.globalValue !== desiredProxy;
    if (needsProxyWrite) {
      saved.proxy.pendingWritten = desiredProxy;
    } else {
      saved.proxy.lastWritten = desiredProxy;
      delete saved.proxy.pendingWritten;
    }

    await this.persistSavedMachineSettings(saved);

    if (needsProxyWrite) {
      try {
        await httpCfg.update("proxy", desiredProxy, vscode.ConfigurationTarget.Global);
        this.logger.info(`Configured Machine http.proxy = ${desiredProxy}`);
      } catch (err) {
        delete saved.proxy.pendingWritten;
        await this.persistSavedMachineSettings(saved, true);
        throw err;
      }
      saved.proxy.lastWritten = desiredProxy;
      delete saved.proxy.pendingWritten;
      await this.persistSavedMachineSettings(saved);
    }

    // M1: Use `before` as a precondition so `pendingWrite` ALWAYS matches the exact write.
    // Reconcile any prior interrupted write first; if concurrent edits change `before` while
    // staging `pendingWrite`, recompute once from fresh disk state instead of diverging.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const preNoProxyRaw = httpCfg.inspect<string[] | string>("noProxy")?.globalValue;
      const reconciled = attempt === 0 && reconcilePendingNoProxyWrite(saved, preNoProxyRaw);
      const beforeEntries = mergeNoProxyEntries(preNoProxyRaw, []).merged;
      const { merged: targetMerged, added: targetAdded } = mergeNoProxyEntries(
        preNoProxyRaw,
        DEFAULT_NO_PROXY,
      );
      const currentNoProxyArray = Array.isArray(preNoProxyRaw) ? preNoProxyRaw : undefined;
      if (stringArraysEqual(currentNoProxyArray, targetMerged)) {
        if (reconciled) {
          await this.persistSavedMachineSettings(saved);
        }
        break;
      }

      saved.noProxy.pendingWrite = {
        before: beforeEntries,
        target: targetMerged,
        added: targetAdded,
      };
      await this.persistSavedMachineSettings(saved);

      const latestNoProxyRaw = httpCfg.inspect<string[] | string>("noProxy")?.globalValue;
      const latestEntries = mergeNoProxyEntries(latestNoProxyRaw, []).merged;
      if (!stringArraysEqual(latestEntries, beforeEntries)) {
        delete saved.noProxy.pendingWrite;
        if (attempt === 0) {
          continue;
        }
        await this.persistSavedMachineSettings(saved, true);
        throw new Error("http.noProxy changed concurrently during configuration; deferring to next convergence");
      }

      try {
        await httpCfg.update("noProxy", targetMerged, vscode.ConfigurationTarget.Global);
        this.logger.info(`Updated Machine http.noProxy (${targetMerged.length} entries)`);
      } catch (err) {
        delete saved.noProxy.pendingWrite;
        await this.persistSavedMachineSettings(saved, true);
        throw err;
      }

      const addedSet = new Set(saved.noProxy.addedEntries.map((e) => e.toLowerCase()));
      for (const reqEntry of targetAdded) {
        const lower = reqEntry.toLowerCase();
        if (!addedSet.has(lower)) {
          saved.noProxy.addedEntries.push(reqEntry);
          addedSet.add(lower);
        }
      }
      delete saved.noProxy.pendingWrite;
      await this.persistSavedMachineSettings(saved);
      break;
    }

    // Cleanliness #2: Single-pass remote.portsAttributes write — record current portKey before write
    // (keeping stale keys tracked until write succeeds), then re-inspect with ZERO awaits before update,
    // retire stale keys + merge current portKey in ONE update, and drop retired keys after success.
    const freshGlobalAttrsRaw = remoteCfg.inspect<Record<string, unknown>>("portsAttributes")?.globalValue;
    const freshGlobalAttrs = isRecord(freshGlobalAttrsRaw) ? freshGlobalAttrsRaw : undefined;
    if (!saved.portAttributes[portKey]) {
      const existed = Boolean(
        freshGlobalAttrs && Object.prototype.hasOwnProperty.call(freshGlobalAttrs, portKey),
      );
      saved.portAttributes[portKey] = buildFieldLevelPortAttrRecord(
        existed,
        existed ? freshGlobalAttrs?.[portKey] : undefined,
      );
    } else {
      saved.portAttributes[portKey].lastWrittenLabel = TUNNEL_PORT_LABEL;
      saved.portAttributes[portKey].lastWrittenOnAutoForward = "silent";
    }
    await this.persistSavedMachineSettings(saved);

    const latestGlobalAttrsRaw =
      remoteCfg.inspect<Record<string, unknown>>("portsAttributes")?.globalValue;
    const latestGlobalAttrs = isRecord(latestGlobalAttrsRaw) ? latestGlobalAttrsRaw : undefined;
    const nextAttrs: Record<string, unknown> = { ...(latestGlobalAttrs ?? {}) };
    let attrsMutated = false;

    const staleKeys: string[] = [];
    for (const [trackedKey, trackedRec] of Object.entries(saved.portAttributes)) {
      if (trackedKey === portKey) {
        continue;
      }
      staleKeys.push(trackedKey);
      const retired = restoreFieldLevelPortAttr(nextAttrs[trackedKey], trackedRec);
      if (retired.mutated) {
        if (retired.nextValue === undefined) {
          delete nextAttrs[trackedKey];
        } else {
          nextAttrs[trackedKey] = retired.nextValue;
        }
        attrsMutated = true;
      }
    }

    const latestPortAttr = isRecord(nextAttrs[portKey]) ? nextAttrs[portKey] : null;
    if (
      latestPortAttr?.["label"] !== TUNNEL_PORT_LABEL ||
      latestPortAttr?.["onAutoForward"] !== "silent"
    ) {
      nextAttrs[portKey] = {
        ...(latestPortAttr ?? {}),
        label: TUNNEL_PORT_LABEL,
        onAutoForward: "silent",
      };
      attrsMutated = true;
    }

    if (attrsMutated) {
      await remoteCfg.update(
        "portsAttributes",
        Object.keys(nextAttrs).length > 0 ? nextAttrs : undefined,
        vscode.ConfigurationTarget.Global,
      );
      this.logger.info(
        `Configured Machine remote.portsAttributes[${portKey}] = silent (${TUNNEL_PORT_LABEL})`,
      );
    }

    if (staleKeys.length > 0) {
      for (const staleKey of staleKeys) {
        delete saved.portAttributes[staleKey];
      }
      await this.persistSavedMachineSettings(saved);
    }
  }

  /**
   * Non-destructive restoration strictly from persisted ownership records.
   * Skips entirely when Tether never wrote Machine settings.
   */
  private async restoreMachineSettings(): Promise<void> {
    const httpCfg = vscode.workspace.getConfiguration("http");
    const remoteCfg = vscode.workspace.getConfiguration("remote");
    const saved = this.readExistingSavedMachineSettings();
    if (!saved) {
      return;
    }

    const useLocalProxyCfg = isUseLocalProxyConfigEnabled();
    let skippedHttpRestore = false;

    // 1. Finding #2: Match `currentProxy` against BOTH `lastWritten` and `pendingWritten` (ignoring undefined)
    const proxyInspect = httpCfg.inspect<string>("proxy") as
      | (ReturnType<typeof httpCfg.inspect<string>> & { globalRemoteValue?: unknown })
      | undefined;
    const currentProxy = proxyInspect?.globalValue;
    const proxyMatchesManaged =
      currentProxy !== undefined &&
      ((saved.proxy.lastWritten !== undefined && currentProxy === saved.proxy.lastWritten) ||
        (saved.proxy.pendingWritten !== undefined && currentProxy === saved.proxy.pendingWritten));
    if (proxyMatchesManaged) {
      if (useLocalProxyCfg && proxyInspect?.globalRemoteValue === undefined) {
        skippedHttpRestore = true;
        this.logger.warn(
          "Skipping http.proxy restore while http.useLocalProxyConfiguration is true (globalRemoteValue is undefined; keeping backup to avoid overwriting local settings)",
        );
      } else {
        await httpCfg.update(
          "proxy",
          saved.proxy.existed ? saved.proxy.original : undefined,
          vscode.ConfigurationTarget.Global,
        );
      }
    }

    // 2. M1: Reconcile any interrupted pending write using current disk value before removing owned entries
    const noProxyInspect = httpCfg.inspect<string[] | string>("noProxy") as
      | (ReturnType<typeof httpCfg.inspect<string[] | string>> & { globalRemoteValue?: unknown })
      | undefined;
    const currentNoProxy = noProxyInspect?.globalValue;
    reconcilePendingNoProxyWrite(saved, currentNoProxy);
    if (saved.noProxy.addedEntries.length > 0 && currentNoProxy !== undefined) {
      if (useLocalProxyCfg && noProxyInspect?.globalRemoteValue === undefined) {
        skippedHttpRestore = true;
        this.logger.warn(
          "Skipping http.noProxy restore while http.useLocalProxyConfiguration is true (globalRemoteValue is undefined; keeping backup to avoid overwriting local settings)",
        );
      } else {
        const addedLower = new Set(saved.noProxy.addedEntries.map((e) => e.toLowerCase()));
        const remaining = mergeNoProxyEntries(currentNoProxy, []).merged.filter(
          (e) => !addedLower.has(e.toLowerCase()),
        );
        const origEntries = mergeNoProxyEntries(saved.noProxy.original, []).merged;
        if (stringArraysEqual(remaining, origEntries)) {
          await httpCfg.update(
            "noProxy",
            saved.noProxy.existed ? saved.noProxy.original : undefined,
            vscode.ConfigurationTarget.Global,
          );
        } else {
          await httpCfg.update(
            "noProxy",
            remaining.length > 0 ? remaining : undefined,
            vscode.ConfigurationTarget.Global,
          );
        }
      }
    }

    // 3. Field-level restoration of tracked remote.portsAttributes entries from globalValue ONLY
    const globalAttrs = remoteCfg.inspect<Record<string, unknown>>("portsAttributes")?.globalValue;
    if (isRecord(globalAttrs)) {
      const nextAttrs: Record<string, unknown> = { ...globalAttrs };
      let mutated = false;
      for (const [portKey, rec] of Object.entries(saved.portAttributes)) {
        const result = restoreFieldLevelPortAttr(nextAttrs[portKey], rec);
        if (result.mutated) {
          if (result.nextValue === undefined) {
            delete nextAttrs[portKey];
          } else {
            nextAttrs[portKey] = result.nextValue;
          }
          mutated = true;
        }
      }
      if (mutated) {
        await remoteCfg.update(
          "portsAttributes",
          Object.keys(nextAttrs).length > 0 ? nextAttrs : undefined,
          vscode.ConfigurationTarget.Global,
        );
      }
    }

    if (skippedHttpRestore) {
      this.logger.warn(
        "Retained saved Machine proxy backup because http.useLocalProxyConfiguration is enabled",
      );
      return;
    }

    await this.context.globalState.update(STATE_KEY_SAVED_MACHINE_SETTINGS_V2, undefined);
    this.logger.info("Restored Machine http.proxy, http.noProxy, and remote.portsAttributes safely");
  }

  /**
   * Finding #1 & #7 (Convergence #3): Validates the UDS trust boundary BEFORE connecting,
   * sends `HELLO`, and verifies `WELCOME` ports against `expectedPorts` BEFORE invoking
   * `handleDaemonMessage(msg)` or triggering any tunnel/state side effects.
   */
  private connectToDaemon(
    socketPath: string,
    expectedPorts: { proxyPort: number; tunnelPort: number },
  ): Promise<WelcomeMessage> {
    return new Promise<WelcomeMessage>((resolve, reject) => {
      this.detachUdsSocket(true);

      const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
      try {
        validateSecureSocketPath(socketPath, uid, { allowMissing: false });
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }

      const socket = net.createConnection(socketPath);
      this.udsSocket = socket;
      this.lastShutdownReason = null;
      let handshakeSettled = false;
      let mismatchRejected = false;

      const finishHandshakeError = (err: Error): void => {
        if (handshakeSettled) return;
        handshakeSettled = true;
        clearTimeout(welcomeTimer);
        if (this.udsSocket === socket) {
          this.udsSocket = null;
        }
        if (!socket.destroyed) {
          socket.destroy();
        }
        reject(err);
      };

      const welcomeTimer = setTimeout(() => {
        finishHandshakeError(
          new Error(`Timed out waiting for daemon WELCOME after ${UDS_WELCOME_TIMEOUT_MS}ms`),
        );
      }, UDS_WELCOME_TIMEOUT_MS);
      welcomeTimer.unref?.();

      const framer = new NdjsonFramer({
        onMessage: (raw) => {
          if (!isRecord(raw) || typeof raw["type"] !== "string") {
            return;
          }
          const msg = raw as DaemonToRemoteExtMessage;
          if (!handshakeSettled) {
            if (msg.type === "WELCOME") {
              handshakeSettled = true;
              clearTimeout(welcomeTimer);
              // Finding #7: Verify ports BEFORE handleDaemonMessage() so zero side effects occur on mismatch
              if (
                msg.proxyPort !== expectedPorts.proxyPort ||
                msg.tunnelPort !== expectedPorts.tunnelPort
              ) {
                mismatchRejected = true;
                if (this.heartbeatTimer !== null) {
                  clearInterval(this.heartbeatTimer);
                  this.heartbeatTimer = null;
                }
                reject(
                  new DaemonPortMismatchError(
                    expectedPorts.proxyPort,
                    expectedPorts.tunnelPort,
                    msg.proxyPort,
                    msg.tunnelPort,
                    msg.status.connectedWindows,
                  ),
                );
                return;
              }
              this.handleDaemonMessage(msg);
              resolve(msg);
              return;
            }
            if (msg.type === "SHUTTING_DOWN") {
              this.lastShutdownReason = msg.reason;
              finishHandshakeError(new Error(`Daemon shutting down during handshake: ${msg.reason}`));
              return;
            }
          }
          this.handleDaemonMessage(msg);
        },
      });

      socket.on("data", (chunk: Buffer) => {
        framer.push(chunk);
      });

      socket.once("connect", () => {
        if (this.udsSocket !== socket || handshakeSettled) {
          return;
        }
        const helloMsg = {
          type: "HELLO" as const,
          windowId: this.windowId,
          pid: process.pid,
          ppid: process.ppid,
          execPath: process.execPath,
          extensionPath: this.context.extensionPath,
          extensionVersion: this.extensionVersion,
          protocolVersion: PROTOCOL_VERSION,
          expectedProxyPort: expectedPorts.proxyPort,
          expectedTunnelPort: expectedPorts.tunnelPort,
          config: this.runtimeConfig,
        };
        sendNdjson(socket, helloMsg);
        this.logger.info(`Sent HELLO to remote daemon (${socketPath})`);
        this.startHeartbeatLoop();
      });

      socket.once("error", (err: Error) => {
        if (!handshakeSettled) {
          finishHandshakeError(err);
        }
      });

      // H1: Guard the ENTIRE close handler against stale sockets!
      socket.on("close", () => {
        if (!handshakeSettled) {
          finishHandshakeError(new Error("Daemon Unix socket closed before WELCOME"));
          return;
        }
        if (this.udsSocket !== socket) {
          return;
        }
        this.udsSocket = null;
        this.rejectAllPending(new Error("Daemon Unix socket closed"));
        if (this.heartbeatTimer !== null) {
          clearInterval(this.heartbeatTimer);
          this.heartbeatTimer = null;
        }
        if (mismatchRejected) {
          return;
        }
        // H9 & M3: Never reconnect if sibling window disabled Tether or user intentionally disabled
        if (this.lastShutdownReason === "user-disabled") {
          this.disabled = true;
          this.lifecycleGeneration += 1;
          this.machineSettingsConverged = false;
          this.clearActiveDaemonSession();
          this.syncPanelAndLocalState();
          return;
        }
        if (!this.disposed && !this.disabled && this.conflictReason === null) {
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
    if (
      this.disposed ||
      this.disabled ||
      this.conflictReason !== null ||
      this.reconnectTimer !== null
    ) {
      return;
    }
    const gen = this.lifecycleGeneration;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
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
    }, 1_000);
    this.reconnectTimer.unref?.();
  }

  private forwardDaemonLog(level: LogLevel, message: string): void {
    this.logger[level](`[daemon] ${message}`);
  }

  private handleDaemonMessage(msg: DaemonToRemoteExtMessage): void {
    let matchedPending = false;
    if ("requestId" in msg && typeof msg.requestId === "string") {
      const pending = this.pendingRequests.get(msg.requestId);
      if (pending) {
        matchedPending = true;
        this.pendingRequests.delete(msg.requestId);
        clearTimeout(pending.timer);
        pending.resolve(msg);
      }
    }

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
          this.sendStatsSubscription(true);
        }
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
        const tunnelPort =
          this.activeDaemonTunnelPort ??
          this.remoteStatus?.tunnelPort ??
          this.runtimeConfig.tunnelPort;
        if (msg.role === "leader" && msg.tokenHex) {
          this.activeTokenHex = msg.tokenHex;
          // L1: Only unsolicited daemon pushes trigger establishReverseTunnel here; matched
          // CLAIM_LEADER callers (reconnectTunnel / auth refresh) own their single await call!
          if (!matchedPending) {
            void this.establishReverseTunnel(tunnelPort, msg.tokenHex, {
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
            void this.releaseIdeTunnelForward(tunnelPort, "standby-failover-release");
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
          this.staleTunnelNotified = false;
        }
        this.syncPanelAndLocalState();
        break;
      }

      case "LOG": {
        this.forwardDaemonLog(msg.level, msg.message);
        break;
      }

      case "SHUTTING_DOWN": {
        this.lastShutdownReason = msg.reason;
        this.logger.info(`Daemon announced shutdown (reason=${msg.reason})`);
        if (msg.reason === "user-disabled") {
          // H9: Sibling window disabled Tether — enter disabled state immediately and never auto-respawn!
          this.disabled = true;
          this.lifecycleGeneration += 1;
          this.machineSettingsConverged = false;
          this.detachUdsSocket(true);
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
          this.scheduleDaemonReconnect();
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

  /**
   * Plan A: Releases this window's IDE forwarded tunnel reference for the exact configured
   * `tunnelPort` (`127.0.0.1` and `localhost`) via the workbench `remote.tunnel.closeInline`
   * explicit-payload branch (`Ype(r)`).
   *
   * Note: Clearing `tunnelViewMultiSelection` before each call is a best-effort safeguard for
   * current Antigravity/VS Code workbench internals (the two commands execute across an async
   * boundary, and internal command behavior may change in future IDE releases).
   */
  private async releaseIdeTunnelForward(tunnelPort: number, reason: string): Promise<void> {
    if (this.disposed || this.disabled) {
      return;
    }
    this.logger.info(
      `Releasing IDE forwarded tunnel for port ${tunnelPort} (reason=${reason})`,
    );
    try {
      for (const remoteHost of ["127.0.0.1", "localhost"] as const) {
        await vscode.commands.executeCommand("setContext", "tunnelViewMultiSelection", undefined);
        await vscode.commands.executeCommand("remote.tunnel.closeInline", {
          tunnelType: "Forwarded",
          remoteHost,
          remotePort: tunnelPort,
          source: { source: 0, description: "" },
        });
      }
    } catch (err) {
      this.logger.warn(
        `Failed to release IDE forwarded tunnel for port ${tunnelPort}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private notifyStaleTunnelFallback(tunnelPort: number): void {
    if (this.staleTunnelNotified || this.disposed || this.disabled) {
      return;
    }
    this.staleTunnelNotified = true;
    const openPortsLabel = t(this.locale, "notify.action.openPortsView");
    const reconnectLabel = t(this.locale, "notify.action.reconnect");
    void vscode.window
      .showWarningMessage(
        t(this.locale, "notify.staleTunnelFallback", { port: tunnelPort }),
        openPortsLabel,
        reconnectLabel,
      )
      .then((choice) => {
        if (choice === openPortsLabel) {
          void vscode.commands.executeCommand("~remote.forwardedPorts.focus");
        } else if (choice === reconnectLabel) {
          void this.reconnectTunnel();
        }
      });
  }

  /**
   * M2 & M3: Resolves `asExternalUri` + invokes `CMD_LOCAL_CONNECT_TUNNEL` inside a bounded
   * exponential backoff loop, honoring `ConnectTunnelResult` (`{ ok, status, error?, fatal? }`).
   */
  private async establishReverseTunnel(
    tunnelPort: number,
    tokenHex: string,
    options?: { allowAuthTokenRefresh?: boolean; releaseStaleForwardFirst?: boolean },
  ): Promise<void> {
    if (this.disposed || this.disabled || this.role !== "leader" || !tokenHex) {
      return;
    }

    const allowAuthTokenRefresh = options?.allowAuthTokenRefresh ?? true;
    const seq = ++this.connectSequence;
    const localUri = vscode.Uri.parse(`http://127.0.0.1:${tunnelPort}`);
    const retryDelaysMs = [500, 1_500, 3_000];
    let commandMissing = false;

    if (options?.releaseStaleForwardFirst) {
      await this.releaseIdeTunnelForward(tunnelPort, "leader-failover");
      if (this.disposed || this.disabled || this.role !== "leader" || seq !== this.connectSequence) {
        return;
      }
    }

    for (let attempt = 0; attempt <= retryDelaysMs.length; attempt += 1) {
      if (this.disposed || this.disabled || this.role !== "leader" || seq !== this.connectSequence) {
        return;
      }
      if (attempt > 0 && this.remoteStatus?.tunnelState === "connected") {
        return;
      }

      let externalUri: vscode.Uri;
      try {
        externalUri = await vscode.env.asExternalUri(localUri);
        this.logger.info(
          `Resolved asExternalUri for tunnel port ${tunnelPort}: ${externalUri.toString(true)} (attempt=${attempt + 1})`,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.warn(
          `asExternalUri failed for port ${tunnelPort} (attempt=${attempt + 1}): ${msg}`,
        );
        const waitMs = retryDelaysMs[attempt];
        if (waitMs === undefined) {
          this.logger.error(`asExternalUri exhausted retries for port ${tunnelPort}: ${msg}`);
          return;
        }
        await delay(waitMs);
        continue;
      }

      if (this.disposed || this.disabled || this.role !== "leader" || seq !== this.connectSequence) {
        return;
      }

      const payload: ConnectTunnelPayload = {
        tunnelUri: externalUri.toString(true),
        tokenHex,
        remoteWindowId: this.windowId,
        tunnelPort,
        remoteProxyPort: this.runtimeConfig.remoteProxyPort,
      };

      try {
        const rawResult = await vscode.commands.executeCommand<unknown>(
          CMD_LOCAL_CONNECT_TUNNEL,
          payload,
        );
        const result = parseConnectTunnelResult(rawResult);

        if (result && !result.ok) {
          this.logger.warn(
            `${CMD_LOCAL_CONNECT_TUNNEL} returned error (fatal=${Boolean(result.fatal)}, attempt=${attempt + 1}): ${result.error}`,
          );
          if (result.status) {
            this.localStatus = result.status;
          }
          if (result.fatal) {
            const errUpper = result.error.toUpperCase();
            const isAuthErr = errUpper.includes("AUTH") || errUpper.includes("TOKEN");
            if (isAuthErr && allowAuthTokenRefresh && this.udsSocket && !this.udsSocket.destroyed) {
              this.logger.info("Requesting fresh leader token after fatal tunnel auth rejection");
              try {
                const reply = await this.sendDaemonRequest({
                  type: "CLAIM_LEADER",
                  windowId: this.windowId,
                  force: true,
                });
                if (
                  reply.type === "ROLE_ASSIGNED" &&
                  reply.role === "leader" &&
                  reply.tokenHex &&
                  reply.tokenHex !== tokenHex
                ) {
                  this.activeTokenHex = reply.tokenHex;
                  await this.establishReverseTunnel(tunnelPort, reply.tokenHex, {
                    allowAuthTokenRefresh: false,
                  });
                }
              } catch (claimErr) {
                this.logger.error(
                  `Failed to refresh leader token: ${claimErr instanceof Error ? claimErr.message : String(claimErr)}`,
                );
              }
            }
            this.syncPanelAndLocalState();
            return;
          }
          // Non-fatal error: release stale IDE forwarded tunnel reference, then re-resolve asExternalUri
          const waitMs = retryDelaysMs[attempt];
          if (waitMs === undefined) {
            this.logger.warn(
              `${CMD_LOCAL_CONNECT_TUNNEL} did not reach connected state after ${attempt + 1} attempt(s); local worker continues background reconnect`,
            );
            this.syncPanelAndLocalState();
            this.notifyStaleTunnelFallback(tunnelPort);
            return;
          }
          await delay(waitMs);
          if (
            this.disposed ||
            this.disabled ||
            this.role !== "leader" ||
            seq !== this.connectSequence ||
            this.remoteStatus?.tunnelState === "connected"
          ) {
            return;
          }
          await this.releaseIdeTunnelForward(tunnelPort, `retry-attempt-${attempt + 2}`);
          continue;
        }

        if (result?.status) {
          this.localStatus = result.status;
        }
        this.missingLocalNotified = false;
        this.staleTunnelNotified = false;
        this.logger.info(`Invoked ${CMD_LOCAL_CONNECT_TUNNEL} successfully (attempt=${attempt + 1})`);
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
      const unwrapped = unwrapLocalStatusResponse(raw);
      if (!unwrapped.ok) {
        throw new Error(unwrapped.error ?? "Local extension rejected proxy configuration");
      }
      if (unwrapped.status) {
        this.localStatus = unwrapped.status;
      }
      if (unwrapped.lastProbe) {
        this.localProbe = unwrapped.lastProbe;
      }
      this.logger.info(
        `Updated local upstream via panel to ${formatLocalProxyLogLabel(config)} (ok=${String(unwrapped.lastProbe?.ok ?? "unknown")})`,
      );
      this.panel?.postState(this.getPanelState());
      return unwrapped.lastProbe;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Failed to update local proxy via ${CMD_LOCAL_UPDATE_PROXY}: ${msg}`);
      throw err instanceof Error ? err : new Error(msg);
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

  private async writeChangedRemoteSettings(
    to: RemoteSettingsUpdate,
  ): Promise<WrittenSettingSnapshot[]> {
    const written: WrittenSettingSnapshot[] = [];
    try {
      await this.runWithSuppressedConfigEvents(async () => {
        const cfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
        for (const key of REMOTE_SETTINGS_KEYS) {
          const inspected = cfg.inspect<unknown>(key);
          const existed = inspected?.globalValue !== undefined;
          const currentEffective = existed ? inspected.globalValue : cfg.get<unknown>(key);
          if (currentEffective === to[key]) {
            continue;
          }
          await cfg.update(key, to[key], vscode.ConfigurationTarget.Global);
          written.push({
            key,
            existed,
            globalValue: inspected?.globalValue,
            writtenGlobalValue: to[key],
          });
        }
      });
    } catch (err) {
      const { failedKeys } = await this.rollbackWrittenRemoteSettings(written);
      if (failedKeys.length > 0) {
        const baseMsg = err instanceof Error ? err.message : String(err);
        throw new SettingsRollbackError(
          `${baseMsg} (partial settings rollback failed for: ${failedKeys.join(", ")})`,
          failedKeys,
        );
      }
      throw err;
    }
    return written;
  }

  /**
   * M3: Best-effort reverse per-key rollback over recorded `written` snapshots.
   * Compares strictly within Global scope (`inspect().globalValue`) so user deletions/resets are preserved.
   */
  private async rollbackWrittenRemoteSettings(
    written: readonly WrittenSettingSnapshot[],
  ): Promise<{ failedKeys: string[] }> {
    const failedKeys: string[] = [];
    if (written.length === 0) {
      return { failedKeys };
    }
    await this.runWithSuppressedConfigEvents(async () => {
      const cfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
      for (let i = written.length - 1; i >= 0; i -= 1) {
        const item = written[i]!;
        if (cfg.inspect<unknown>(item.key)?.globalValue !== item.writtenGlobalValue) {
          continue;
        }
        try {
          await cfg.update(
            item.key,
            item.existed ? item.globalValue : undefined,
            vscode.ConfigurationTarget.Global,
          );
        } catch (err) {
          failedKeys.push(item.key);
          this.logger.error(
            `Failed to roll back setting ${item.key}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    });
    return { failedKeys };
  }

  private async applyNonPortConfigUpdate(
    nextConfig: RemoteRuntimeConfig,
    prevConfig: RemoteRuntimeConfig,
    gen: number,
  ): Promise<void> {
    this.runtimeConfig = nextConfig;

    // H1: Without an established daemon session, only run Machine cleanup if disabling autoConfigureHttpProxy
    if (!this.hasEstablishedDaemonSession()) {
      if (!nextConfig.autoConfigureHttpProxy && this.hasManagedMachineSettings()) {
        await this.convergeMachineSettings({ force: true });
      }
      if (!this.isStaleGeneration(gen)) {
        this.syncPanelAndLocalState();
      }
      return;
    }

    if (!this.isStaleGeneration(gen) && this.udsSocket && !this.udsSocket.destroyed) {
      sendNdjson(this.udsSocket, {
        type: "UPDATE_CONFIG",
        config: this.runtimeConfig,
      } satisfies RemoteExtToDaemonMessage);
    }

    const machineSettingChanged =
      nextConfig.remoteProxyPort !== prevConfig.remoteProxyPort ||
      nextConfig.tunnelPort !== prevConfig.tunnelPort ||
      nextConfig.autoConfigureHttpProxy !== prevConfig.autoConfigureHttpProxy;

    await this.convergeMachineSettings({
      force: machineSettingChanged,
    });

    if (this.isStaleGeneration(gen)) {
      return;
    }
    this.syncPanelAndLocalState();
  }

  private async reconfigureDaemonPorts(
    nextConfig: RemoteRuntimeConfig,
    prevConfig: RemoteRuntimeConfig,
    gen: number,
    writtenSnapshots: readonly WrittenSettingSnapshot[],
  ): Promise<void> {
    const prevProxyPort = this.activeDaemonProxyPort ?? prevConfig.remoteProxyPort;
    const prevTunnelPort = this.activeDaemonTunnelPort ?? prevConfig.tunnelPort;
    const restoredConfig: RemoteRuntimeConfig = {
      ...prevConfig,
      remoteProxyPort: prevProxyPort,
      tunnelPort: prevTunnelPort,
    };

    this.logger.info(
      `Reconfiguring remote daemon ports (${prevProxyPort}/${prevTunnelPort} -> ${nextConfig.remoteProxyPort}/${nextConfig.tunnelPort})`,
    );

    // H2 & M1: Request atomic sole-window shutdown BEFORE touching network/tunnel/runtimeConfig.
    // On "rejected" or "uncertain", keep existing UDS, Leader & MuxStreams 100% uninterrupted!
    const stopOutcome = await this.requestDaemonShutdown("port-reconfigure", {
      onlyIfSoleWindow: true,
    });
    if (stopOutcome !== "accepted") {
      const { failedKeys } = await this.rollbackWrittenRemoteSettings(writtenSnapshots);
      await this.reconcileSurvivingNonPortSettings(gen, failedKeys);
      this.syncPanelAndLocalState();
      const rollbackSuffix =
        failedKeys.length > 0
          ? this.locale === "zh"
            ? `（部分设置回滚失败：${failedKeys.join(", ")}）`
            : ` (partial settings rollback failed for: ${failedKeys.join(", ")})`
          : "";
      if (stopOutcome === "rejected") {
        throw new MultiWindowPortConflictError(
          (this.locale === "zh"
            ? `无法切换远端端口：另一窗口正在使用当前守护进程（${prevProxyPort}/${prevTunnelPort}）。`
            : `Cannot switch remote ports while another window is connected to the active daemon (${prevProxyPort}/${prevTunnelPort}).`) +
            rollbackSuffix,
          failedKeys,
        );
      }
      const uncertainMsg =
        (this.locale === "zh"
          ? `无法确认当前守护进程已安全停止，已中止端口切换（保持 ${prevProxyPort}/${prevTunnelPort}）。`
          : `Could not confirm current daemon stopped safely; aborted port switch (keeping ${prevProxyPort}/${prevTunnelPort}).`) +
        rollbackSuffix;
      throw failedKeys.length > 0
        ? new SettingsRollbackError(uncertainMsg, failedKeys)
        : new Error(uncertainMsg);
    }

    if (this.isStaleGeneration(gen)) {
      return;
    }

    let machineSettingsTouched = false;

    try {
      try {
        await vscode.commands.executeCommand(CMD_LOCAL_DISCONNECT_TUNNEL, {
          remoteWindowId: this.windowId,
          reason: "port-reconfigure",
        });
      } catch {
        // Ignore if local extension isn't available
      }

      if (this.isStaleGeneration(gen)) {
        return;
      }

      this.runtimeConfig = nextConfig;
      const bootRes = await ensureRemoteDaemon(buildEnsureDaemonOptions(nextConfig));

      if (this.isStaleGeneration(gen)) {
        return;
      }

      this.socketPath = bootRes.socketPath;
      await this.connectToDaemon(bootRes.socketPath, {
        proxyPort: nextConfig.remoteProxyPort,
        tunnelPort: nextConfig.tunnelPort,
      });

      if (this.isStaleGeneration(gen)) {
        const cancelOutcome = await this.requestDaemonShutdown("port-reconfigure-cancelled", {
          onlyIfSoleWindow: true,
        });
        if (cancelOutcome !== "accepted") {
          this.detachUdsSocket(true);
        }
        return;
      }

      machineSettingsTouched =
        nextConfig.autoConfigureHttpProxy || this.hasManagedMachineSettings();
      await this.convergeMachineSettings({
        force: true,
      });

      if (this.isStaleGeneration(gen)) {
        return;
      }

      this.syncPanelAndLocalState();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(
        `Failed to switch daemon to ${nextConfig.remoteProxyPort}/${nextConfig.tunnelPort}: ${msg}; rolling back to ${prevProxyPort}/${prevTunnelPort}`,
      );

      if (this.udsSocket && !this.udsSocket.destroyed) {
        const rbOutcome = await this.requestDaemonShutdown("port-reconfigure-rollback", {
          onlyIfSoleWindow: true,
        });
        if (rbOutcome !== "accepted") {
          this.detachUdsSocket(true);
        }
      } else {
        this.detachUdsSocket(true);
      }

      this.runtimeConfig = restoredConfig;

      // (2) Recover the old daemon FIRST so settings rollback errors can NEVER skip network recovery
      if (!this.isStaleGeneration(gen)) {
        try {
          const recovered = await ensureRemoteDaemon(buildEnsureDaemonOptions(restoredConfig));
          if (!this.isStaleGeneration(gen)) {
            this.socketPath = recovered.socketPath;
            try {
              await this.connectToDaemon(recovered.socketPath, {
                proxyPort: prevProxyPort,
                tunnelPort: prevTunnelPort,
              });
            } catch (recoverConnectErr) {
              if (recoverConnectErr instanceof DaemonPortMismatchError) {
                this.detachUdsSocket(true);
              }
              throw recoverConnectErr;
            }
          }
        } catch (recoverErr) {
          this.logger.error(
            `Failed to recover previous daemon: ${recoverErr instanceof Error ? recoverErr.message : String(recoverErr)}`,
          );
          if (!this.isStaleGeneration(gen)) {
            this.scheduleDaemonReconnect();
          }
        }
      }

      // (3) M2 & M3: Roll back recorded written snapshots with scope-exact globalValue guard
      const { failedKeys } = await this.rollbackWrittenRemoteSettings(writtenSnapshots);

      // (4) Independently restore / re-converge Machine settings if touched during failed switch,
      //     then apply any surviving non-port edits (M2) shared by both Panel & IDE Settings!
      if (machineSettingsTouched && !this.isStaleGeneration(gen)) {
        await this.convergeMachineSettings({
          force: true,
          isolateErrors: true,
        });
      }
      await this.reconcileSurvivingNonPortSettings(gen, failedKeys);

      this.syncPanelAndLocalState();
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
  private async reconcileSurvivingNonPortSettings(
    gen: number,
    failedRollbackKeys: readonly string[],
  ): Promise<void> {
    if (this.isStaleGeneration(gen)) {
      return;
    }
    const surviving = readRuntimeConfig(this.logger);
    const failedSet = new Set(failedRollbackKeys);
    const activeProxy = this.activeDaemonProxyPort ?? this.runtimeConfig.remoteProxyPort;
    const activeTunnel = this.activeDaemonTunnelPort ?? this.runtimeConfig.tunnelPort;
    const reconciled: RemoteRuntimeConfig = {
      ...surviving,
      remoteProxyPort: activeProxy,
      tunnelPort: activeTunnel,
      ...(failedSet.has("remoteIdleTimeoutMinutes")
        ? { remoteIdleTimeoutMinutes: this.runtimeConfig.remoteIdleTimeoutMinutes }
        : {}),
      ...(failedSet.has("bootQueueTimeoutMs")
        ? { bootQueueTimeoutMs: this.runtimeConfig.bootQueueTimeoutMs }
        : {}),
      ...(failedSet.has("autoConfigureHttpProxy")
        ? { autoConfigureHttpProxy: this.runtimeConfig.autoConfigureHttpProxy }
        : {}),
    };
    if (!hasNonPortConfigDiff(this.runtimeConfig, reconciled)) {
      return;
    }
    try {
      await this.applyNonPortConfigUpdate(reconciled, this.runtimeConfig, gen);
    } catch (reconcileErr) {
      this.logger.error(
        `Failed to apply surviving non-port settings: ${reconcileErr instanceof Error ? reconcileErr.message : String(reconcileErr)}`,
      );
      this.syncPanelAndLocalState();
    }
  }

  /**
   * H1, M2 & Convergence: Single unified config application & error routing shared by
   * `handleConfigurationChanged()` (`source: "settings"`) and `saveRemoteSettings()` (`source: "panel"`).
   */
  private async applyRemoteConfigChange(
    nextConfig: RemoteRuntimeConfig,
    prevConfig: RemoteRuntimeConfig,
    gen: number,
    options: {
      source: "settings" | "panel";
      writtenSnapshots?: readonly WrittenSettingSnapshot[];
    },
  ): Promise<{ restarted: boolean }> {
    const hasSession = this.hasEstablishedDaemonSession();
    const activeProxy = this.activeDaemonProxyPort ?? prevConfig.remoteProxyPort;
    const activeTunnel = this.activeDaemonTunnelPort ?? prevConfig.tunnelPort;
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
        this.stopTimers();
        if (machineConfigChanged) {
          this.machineSettingsConverged = false;
        }
        this.runtimeConfig = nextConfig;
        await this.attachToDaemon(gen);
        this.syncPanelAndLocalState();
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
        this.syncPanelAndLocalState();
        throw err;
      }
      if (this.isStaleGeneration(gen)) {
        return { restarted: false };
      }
      if (isDirectAttach) {
        this.handleAttachFailure(err, "Failed to attach daemon on updated ports", {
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
            ? this.locale === "zh"
              ? `切换远端端口失败且部分设置未能回滚：${msg}`
              : `Failed to switch remote ports and settings rollback was incomplete: ${msg}`
            : this.locale === "zh"
              ? `切换远端端口失败，已保持 ${activeProxy}/${activeTunnel}：${msg}`
              : `Failed to switch remote ports; keeping ${activeProxy}/${activeTunnel}: ${msg}`,
        );
        return { restarted: false };
      }
      this.logger.error(`Failed to apply configuration update: ${msg}`);
      this.syncPanelAndLocalState();
      return { restarted: false };
    }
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
          this.udsSocket !== null;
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
        this.machineSettingsConverged = false;
        this.runtimeConfig = nextConfig;
        this.syncPanelAndLocalState();
        try {
          const bootResult = await this.attachToDaemon(gen);
          if (bootResult?.coldStart && !this.isStaleGeneration(gen)) {
            this.checkColdStartRunningAgy();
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

      await this.applyRemoteConfigChange(nextConfig, prevConfig, gen, { source: "settings" });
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
      if (!this.disabled && this.udsSocket && !this.udsSocket.destroyed) {
        sendNdjson(this.udsSocket, {
          type: "UPDATE_CONFIG",
          config: { [key]: next },
        } satisfies RemoteExtToDaemonMessage);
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

      const writtenSnapshots = await this.writeChangedRemoteSettings(settings);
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
          this.udsSocket !== null;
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
        this.machineSettingsConverged = false;
        this.runtimeConfig = nextConfig;
        await this.attachToDaemon(gen);
        this.syncPanelAndLocalState();
        return { restarted: true };
      }

      return this.applyRemoteConfigChange(nextConfig, prevConfig, gen, {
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
      this.machineSettingsConverged = false;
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

      this.lastShutdownReason = null;
      this.syncPanelAndLocalState();

      if (!this.udsSocket || this.udsSocket.destroyed) {
        await this.attachToDaemon(gen);
        return;
      }

      await this.convergeMachineSettings({ isolateErrors: true });
      if (this.isStaleGeneration(gen)) {
        return;
      }

      try {
        const reply = await this.sendDaemonRequest({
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
          await this.establishReverseTunnel(tunnelPort, reply.tokenHex, {
            releaseStaleForwardFirst: this.remoteStatus?.tunnelState !== "connected",
          });
        }
      } catch {
        if (!this.isStaleGeneration(gen) && this.activeTokenHex) {
          const tunnelPort = this.remoteStatus?.tunnelPort ?? this.runtimeConfig.tunnelPort;
          await this.establishReverseTunnel(tunnelPort, this.activeTokenHex);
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
    this.machineSettingsConverged = false;
    this.lastShutdownReason = "user-disabled";
    this.stopTimers();

    await this.enqueueLifecycle(async () => {
      if (this.disposed || !this.disabled) {
        return;
      }

      this.logger.info("Disabling Antigravity Tether and restoring managed settings");

      // M4: Restore errors must NEVER leave disconnect / daemon shutdown half-completed
      let restoreError: string | null = null;
      try {
        await this.restoreMachineSettings();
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

        await this.requestDaemonShutdown("user-disabled");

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

    // Augment remote checks with VS Code http.proxy / scope / proxySupport settings
    const httpCfg = vscode.workspace.getConfiguration("http");
    const httpProxyVal = httpCfg.get<string>("proxy") ?? null;
    const httpProxySupportVal = httpCfg.get<string>("proxySupport");
    const useLocalProxyCfg = isUseLocalProxyConfigEnabled();
    const activeConflict = getProxyConflictReason(this.runtimeConfig);
    const expectedProxy = `http://127.0.0.1:${this.runtimeConfig.remoteProxyPort}`;
    const envProxy =
      process.env["HTTP_PROXY"] ??
      process.env["http_proxy"] ??
      process.env["HTTPS_PROXY"] ??
      process.env["https_proxy"] ??
      null;

    const proxyScopeConflictCheck: DiagnosticCheckItem =
      activeConflict !== null
        ? {
            id: "proxyScopeConflict",
            label: t(this.locale, "diag.check.proxyScopeConflict"),
            status: "fail",
            detail:
              "http.useLocalProxyConfiguration is true while autoConfigureHttpProxy is true; Antigravity Tether is paused safely to avoid overwriting local IDE settings.",
          }
        : useLocalProxyCfg
          ? {
              id: "proxyScopeConflict",
              label: t(this.locale, "diag.check.proxyScopeConflict"),
              status: "warn",
              detail:
                "http.useLocalProxyConfiguration is true (manual mode active because autoConfigureHttpProxy is false).",
            }
          : {
              id: "proxyScopeConflict",
              label: t(this.locale, "diag.check.proxyScopeConflict"),
              status: "pass",
              detail: "http.useLocalProxyConfiguration = false",
            };

    const httpProxySupportCheck: DiagnosticCheckItem | null =
      typeof httpProxySupportVal === "string" && httpProxySupportVal.toLowerCase() === "off"
        ? {
            id: "httpProxySupport",
            label: t(this.locale, "diag.check.httpProxySupport"),
            status: "warn",
            detail:
              'http.proxySupport = "off" disables proxy propagation for VS Code / google.google-antigravity.',
          }
        : null;

    const isPausedForConflict = this.conflictReason !== null;
    const httpProxyCheck: DiagnosticCheckItem =
      isPausedForConflict && !remoteDiagnostics
        ? {
            id: "httpProxySetting",
            label: t(this.locale, "diag.check.httpProxySetting"),
            status: "skip",
            detail: "Not modified while paused due to http.useLocalProxyConfiguration conflict.",
          }
        : {
            id: "httpProxySetting",
            label: t(this.locale, "diag.check.httpProxySetting"),
            status: httpProxyVal === expectedProxy ? "pass" : "warn",
            detail:
              httpProxyVal === expectedProxy
                ? `http.proxy = ${httpProxyVal}`
                : `http.proxy is "${httpProxyVal ?? "(unset)"}" (expected ${expectedProxy})`,
          };

    const extraChecks: DiagnosticCheckItem[] = [
      proxyScopeConflictCheck,
      httpProxyCheck,
      ...(httpProxySupportCheck ? [httpProxySupportCheck] : []),
    ];

    if (remoteDiagnostics) {
      remoteDiagnostics = {
        ...remoteDiagnostics,
        httpProxySetting: httpProxyVal,
        envProxyConfigured: Boolean(envProxy),
        checks: [...remoteDiagnostics.checks, ...extraChecks],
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
          isPausedForConflict
            ? {
                id: "remoteDaemon",
                label: t(this.locale, "diag.check.remoteDaemon"),
                status: "skip",
                detail: "Daemon paused due to http.useLocalProxyConfiguration conflict.",
              }
            : {
                id: "remoteDaemon",
                label: t(this.locale, "diag.check.remoteDaemon"),
                status: "fail",
                detail: `Daemon UDS unreachable (${this.socketPath ?? "not initialized"})`,
              },
          ...extraChecks,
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
      onResolveProxyScopeConflict: () => this.resolveProxyScopeConflict(),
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
