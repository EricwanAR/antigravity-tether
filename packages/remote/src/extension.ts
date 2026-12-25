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
  validateRemotePorts,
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

const STATE_KEY_SAVED_HTTP_SETTINGS_V1 = "antigravityTether.savedHttpSettings.v1";
const STATE_KEY_SAVED_MACHINE_SETTINGS_V2 = "antigravityTether.savedMachineSettings.v2";
const UDS_WELCOME_TIMEOUT_MS = 5_000;

interface LegacySavedHttpSettingsV1 {
  proxy: string | undefined;
  noProxy: string[] | string | undefined;
}

interface SavedPortAttributeRecord {
  existed: boolean;
  original: unknown;
  lastWrittenLabel: string;
  /** Field-level originals & last-written values (v0.2.1+ M2). */
  originalHadLabel?: boolean;
  originalLabel?: unknown;
  originalHadOnAutoForward?: boolean;
  originalOnAutoForward?: unknown;
  lastWrittenOnAutoForward?: string;
}

interface SavedMachineSettingsV2 {
  proxy: {
    existed: boolean;
    original: string | undefined;
    lastWritten: string;
  };
  noProxy: {
    existed: boolean;
    original: string[] | string | undefined;
    addedEntries: string[];
  };
  portAttributes: Record<string, SavedPortAttributeRecord>;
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

function splitNoProxyEntries(value: string[] | string | undefined): string[] {
  if (Array.isArray(value)) {
    return value.map((e) => e.trim()).filter((e) => e.length > 0);
  }
  if (typeof value === "string") {
    return value
      .split(",")
      .map((e) => e.trim())
      .filter((e) => e.length > 0);
  }
  return [];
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

function isLegacyV1GeneratedPortAttr(value: unknown): boolean {
  if (!isRecord(value)) {
    return false;
  }
  const keys = Object.keys(value);
  return (
    keys.length === 2 &&
    value["label"] === TUNNEL_PORT_LABEL &&
    value["onAutoForward"] === "silent"
  );
}

/**
 * M1 & M2: Restores/removes ONLY the two Tether-managed fields (`label` and `onAutoForward`)
 * if they still match what Tether wrote, preserving any pre-existing or user-added fields
 * (e.g. `protocol: "https"`). Also recovers extra original keys from legacy v0.2.0 V2 snapshots
 * (where `originalHadLabel === undefined`) that had been wiped by v0.2.0's whole-object overwrite.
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
  const isLegacyV2Overwrite = rec.originalHadLabel === undefined && origRec !== null;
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

  // M1: Recover any non-managed keys wiped by v0.2.0's whole-object overwrite without clobbering newer user keys
  if (isLegacyV2Overwrite && origRec) {
    for (const [k, v] of Object.entries(origRec)) {
      if (k !== "label" && k !== "onAutoForward" && !Object.prototype.hasOwnProperty.call(nextObj, k)) {
        nextObj[k] = v;
        mutated = true;
      }
    }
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
  private missingLocalNotified = false;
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
    const pkgJson = context.extension.packageJSON as { version?: unknown } | undefined;
    this.extensionVersion = typeof pkgJson?.version === "string" ? pkgJson.version : "0.2.2";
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
    const gen = this.lifecycleGeneration;

    await this.enqueueLifecycle(async () => {
      if (this.isStaleGeneration(gen)) {
        return;
      }
      try {
        const bootResult = await this.attachToDaemon(gen, { bootPromise: daemonBootPromise });
        if (bootResult?.coldStart && !this.isStaleGeneration(gen)) {
          this.checkColdStartRunningAgy();
        }
      } catch (err) {
        if (this.isStaleGeneration(gen)) {
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.error(`Failed to initialize remote daemon: ${msg}`);
        this.syncPanelAndLocalState();
        this.scheduleDaemonReconnect();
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

  /**
   * Unified daemon attach shared by `initialize()`, automatic reconnect, and manual reconnect.
   * - H1: On cancellation, only detaches this window's own UDS socket; NEVER kills a shared daemon.
   * - H2: Isolates Machine-settings convergence errors from daemon-connection errors so a failed
   *   settings write keeps the healthy daemon & tunnel alive without triggering a reconnect loop.
   */
  private async attachToDaemon(
    gen: number,
    options?: { bootPromise?: Promise<EnsureRemoteDaemonResult>; forceConverge?: boolean },
  ): Promise<EnsureRemoteDaemonResult | null> {
    const bootResult = options?.bootPromise
      ? await options.bootPromise
      : await ensureRemoteDaemon({
          remoteProxyPort: this.runtimeConfig.remoteProxyPort,
          tunnelPort: this.runtimeConfig.tunnelPort,
          bootQueueTimeoutMs: this.runtimeConfig.bootQueueTimeoutMs,
          config: this.runtimeConfig,
        });
    if (this.isStaleGeneration(gen)) {
      return null;
    }

    this.socketPath = bootResult.socketPath;
    this.logger.info(
      `Remote daemon ready (coldStart=${bootResult.coldStart}, socketPath=${bootResult.socketPath}, daemonPid=${bootResult.daemonPid ?? "?"}, earlySockets=${bootResult.earlySocketsTransferred})`,
    );

    await this.connectToDaemon(bootResult.socketPath);
    if (this.isStaleGeneration(gen)) {
      this.detachUdsSocket(true);
      return null;
    }

    await this.tryConvergeMachineSettings(gen, options?.forceConverge);
    return bootResult;
  }

  private async tryConvergeMachineSettings(gen: number, forceConverge = false): Promise<void> {
    if (this.isStaleGeneration(gen)) {
      return;
    }
    if (this.machineSettingsConverged && !forceConverge) {
      return;
    }
    if (!this.runtimeConfig.autoConfigureHttpProxy) {
      this.machineSettingsConverged = true;
      return;
    }
    try {
      await this.configureMachineSettings();
      if (!this.isStaleGeneration(gen)) {
        this.machineSettingsConverged = true;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`Failed to converge Machine proxy settings (keeping active daemon): ${msg}`);
      this.syncPanelAndLocalState();
    }
  }

  private async shutdownCurrentDaemonAndWait(reason: string): Promise<void> {
    const sock = this.udsSocket;
    if (!sock || sock.destroyed) {
      this.detachUdsSocket(true);
      return;
    }

    const closedPromise = new Promise<void>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, 500);
      timer.unref?.();
      sock.once("close", done);
    });

    sendNdjson(sock, {
      type: "SHUTDOWN",
      reason,
    } satisfies RemoteExtToDaemonMessage);
    sock.end();
    this.detachUdsSocket(false);

    await closedPromise;
    if (!sock.destroyed) {
      sock.destroy();
    }
    await delay(50);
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

  private hasManagedMachineSettings(): boolean {
    return (
      this.context.globalState.get<SavedMachineSettingsV2>(STATE_KEY_SAVED_MACHINE_SETTINGS_V2) !==
        undefined ||
      this.context.globalState.get<LegacySavedHttpSettingsV1>(STATE_KEY_SAVED_HTTP_SETTINGS_V1) !==
        undefined
    );
  }

  /**
   * Single V2/V1 ownership loader used by both `configureMachineSettings()` and `restoreMachineSettings()`.
   * Returns `null` when Tether has no ownership record (H4: never fabricate ownership).
   */
  private readExistingSavedMachineSettings(
    noProxyInspect: ReturnType<vscode.WorkspaceConfiguration["inspect"]>,
    attrsInspect: ReturnType<vscode.WorkspaceConfiguration["inspect"]>,
    fallbackLastWrittenProxy: string,
  ): SavedMachineSettingsV2 | null {
    const existingV2 = this.context.globalState.get<SavedMachineSettingsV2>(
      STATE_KEY_SAVED_MACHINE_SETTINGS_V2,
    );
    if (existingV2) {
      const clonedAttrs: Record<string, SavedPortAttributeRecord> = {};
      for (const [key, rec] of Object.entries(existingV2.portAttributes)) {
        clonedAttrs[key] = { ...rec };
      }
      return {
        proxy: { ...existingV2.proxy },
        noProxy: {
          ...existingV2.noProxy,
          addedEntries: [...existingV2.noProxy.addedEntries],
        },
        portAttributes: clonedAttrs,
      };
    }

    const legacyV1 = this.context.globalState.get<LegacySavedHttpSettingsV1>(
      STATE_KEY_SAVED_HTTP_SETTINGS_V1,
    );
    if (!legacyV1) {
      return null;
    }

    const legacyNoProxy = Array.isArray(legacyV1.noProxy)
      ? [...legacyV1.noProxy]
      : legacyV1.noProxy;
    const currentNoProxyEntries = splitNoProxyEntries(
      noProxyInspect?.globalValue as string[] | string | undefined,
    );
    const origNoProxyLower = new Set(splitNoProxyEntries(legacyNoProxy).map((e) => e.toLowerCase()));
    const defaultLowerMap = new Map(DEFAULT_NO_PROXY.map((d) => [d.toLowerCase(), d]));
    const migratedAddedEntries: string[] = [];
    const seenAdded = new Set<string>();
    for (const entry of currentNoProxyEntries) {
      const lower = entry.toLowerCase();
      if (!origNoProxyLower.has(lower) && defaultLowerMap.has(lower) && !seenAdded.has(lower)) {
        migratedAddedEntries.push(defaultLowerMap.get(lower) ?? entry);
        seenAdded.add(lower);
      }
    }

    const migratedPortAttributes: Record<string, SavedPortAttributeRecord> = {};
    const globalAttrs = isRecord(attrsInspect?.globalValue) ? attrsInspect.globalValue : undefined;
    if (globalAttrs) {
      for (const [portKey, attrVal] of Object.entries(globalAttrs)) {
        if (isLegacyV1GeneratedPortAttr(attrVal)) {
          migratedPortAttributes[portKey] = buildFieldLevelPortAttrRecord(false, undefined);
        }
      }
    }

    return {
      proxy: {
        existed: legacyV1.proxy !== undefined,
        original: legacyV1.proxy,
        lastWritten: fallbackLastWrittenProxy,
      },
      noProxy: {
        existed: legacyNoProxy !== undefined,
        original: legacyNoProxy,
        addedEntries: migratedAddedEntries,
      },
      portAttributes: migratedPortAttributes,
    };
  }

  private async configureMachineSettings(): Promise<void> {
    if (!this.runtimeConfig.autoConfigureHttpProxy) {
      return;
    }

    const httpCfg = vscode.workspace.getConfiguration("http");
    const proxyInspect = httpCfg.inspect<string>("proxy");
    const noProxyInspect = httpCfg.inspect<string[] | string>("noProxy");
    const remoteCfg = vscode.workspace.getConfiguration("remote");
    const attrsInspect = remoteCfg.inspect<Record<string, unknown>>("portsAttributes");
    const desiredProxy = `http://127.0.0.1:${this.runtimeConfig.remoteProxyPort}`;
    const portKey = String(this.runtimeConfig.tunnelPort);

    const existing = this.readExistingSavedMachineSettings(noProxyInspect, attrsInspect, desiredProxy);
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
            lastWritten: desiredProxy,
          },
          noProxy: {
            existed: origNoProxy !== undefined,
            original: origNoProxy,
            addedEntries: [],
          },
          portAttributes: {},
        };
      })();

    // M2: Compute the COMPLETE ownership record and persist it BEFORE mutating any Machine setting
    // so a failure mid-update never orphans Tether-written values as "original user settings".
    saved.proxy.lastWritten = desiredProxy;

    const existingNoProxyRaw = noProxyInspect?.globalValue;
    const existingEntries = splitNoProxyEntries(existingNoProxyRaw);
    const existingLower = new Set(existingEntries.map((e) => e.toLowerCase()));
    const addedSet = new Set(saved.noProxy.addedEntries.map((e) => e.toLowerCase()));
    for (const reqEntry of DEFAULT_NO_PROXY) {
      const lower = reqEntry.toLowerCase();
      if (!existingLower.has(lower) && !addedSet.has(lower)) {
        saved.noProxy.addedEntries.push(reqEntry);
        addedSet.add(lower);
      }
    }

    const globalAttrs = isRecord(attrsInspect?.globalValue) ? attrsInspect.globalValue : undefined;
    if (!saved.portAttributes[portKey]) {
      const existed = Boolean(
        globalAttrs && Object.prototype.hasOwnProperty.call(globalAttrs, portKey),
      );
      saved.portAttributes[portKey] = buildFieldLevelPortAttrRecord(
        existed,
        existed ? globalAttrs?.[portKey] : undefined,
      );
    } else {
      saved.portAttributes[portKey].lastWrittenLabel = TUNNEL_PORT_LABEL;
      saved.portAttributes[portKey].lastWrittenOnAutoForward = "silent";
    }

    await this.context.globalState.update(STATE_KEY_SAVED_MACHINE_SETTINGS_V2, saved);
    if (
      this.context.globalState.get<LegacySavedHttpSettingsV1>(STATE_KEY_SAVED_HTTP_SETTINGS_V1) !==
      undefined
    ) {
      await this.context.globalState.update(STATE_KEY_SAVED_HTTP_SETTINGS_V1, undefined);
    }

    if (proxyInspect?.globalValue !== desiredProxy) {
      await httpCfg.update("proxy", desiredProxy, vscode.ConfigurationTarget.Global);
      this.logger.info(`Configured Machine http.proxy = ${desiredProxy}`);
    }

    const mergedNoProxyList = mergeNoProxy(existingEntries.join(","), DEFAULT_NO_PROXY)
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
    const currentNoProxyArray = Array.isArray(existingNoProxyRaw) ? existingNoProxyRaw : undefined;
    if (!stringArraysEqual(currentNoProxyArray, mergedNoProxyList)) {
      await httpCfg.update("noProxy", mergedNoProxyList, vscode.ConfigurationTarget.Global);
      this.logger.info(`Updated Machine http.noProxy (${mergedNoProxyList.length} entries)`);
    }

    const currentPortAttr =
      globalAttrs && isRecord(globalAttrs[portKey]) ? globalAttrs[portKey] : null;
    if (
      currentPortAttr?.["label"] !== TUNNEL_PORT_LABEL ||
      currentPortAttr?.["onAutoForward"] !== "silent"
    ) {
      const updatedAttrs: Record<string, unknown> = {
        ...(globalAttrs ?? {}),
        [portKey]: {
          ...(currentPortAttr ?? {}),
          label: TUNNEL_PORT_LABEL,
          onAutoForward: "silent",
        },
      };
      await remoteCfg.update("portsAttributes", updatedAttrs, vscode.ConfigurationTarget.Global);
      this.logger.info(
        `Configured Machine remote.portsAttributes[${portKey}] = silent (${TUNNEL_PORT_LABEL})`,
      );
    }
  }

  /**
   * H4 & M2: Safely retires a single tracked `remote.portsAttributes[portKey]` entry.
   * Skips immediately when no ownership record exists (never mutates unowned user settings).
   */
  private async retirePortAttribute(portKey: string): Promise<void> {
    const saved = this.context.globalState.get<SavedMachineSettingsV2>(
      STATE_KEY_SAVED_MACHINE_SETTINGS_V2,
    );
    const rec = saved?.portAttributes[portKey];
    if (!saved || !rec) {
      return;
    }

    const remoteCfg = vscode.workspace.getConfiguration("remote");
    const globalAttrs = remoteCfg.inspect<Record<string, unknown>>("portsAttributes")?.globalValue;
    if (isRecord(globalAttrs) && Object.prototype.hasOwnProperty.call(globalAttrs, portKey)) {
      const { mutated, nextValue } = restoreFieldLevelPortAttr(globalAttrs[portKey], rec);
      if (mutated) {
        const nextAttrs: Record<string, unknown> = { ...globalAttrs };
        if (nextValue === undefined) {
          delete nextAttrs[portKey];
        } else {
          nextAttrs[portKey] = nextValue;
        }
        await remoteCfg.update(
          "portsAttributes",
          Object.keys(nextAttrs).length > 0 ? nextAttrs : undefined,
          vscode.ConfigurationTarget.Global,
        );
      }
    }

    const updatedSaved: SavedMachineSettingsV2 = {
      ...saved,
      portAttributes: { ...saved.portAttributes },
    };
    delete updatedSaved.portAttributes[portKey];
    await this.context.globalState.update(STATE_KEY_SAVED_MACHINE_SETTINGS_V2, updatedSaved);
  }

  /**
   * H4, M1 & M2: Non-destructive restoration strictly from persisted ownership records.
   * Skips entirely when Tether never wrote Machine settings (no V2/V1 backup present).
   */
  private async restoreMachineSettings(overridePorts?: {
    remoteProxyPort: number;
  }): Promise<void> {
    const httpCfg = vscode.workspace.getConfiguration("http");
    const remoteCfg = vscode.workspace.getConfiguration("remote");
    const proxyPort = overridePorts?.remoteProxyPort ?? this.runtimeConfig.remoteProxyPort;
    const saved = this.readExistingSavedMachineSettings(
      httpCfg.inspect<string[] | string>("noProxy"),
      remoteCfg.inspect<Record<string, unknown>>("portsAttributes"),
      `http://127.0.0.1:${proxyPort}`,
    );
    if (!saved) {
      return;
    }

    // 1. Only revert http.proxy if user has not overwritten it since Tether wrote it
    const currentProxy = httpCfg.inspect<string>("proxy")?.globalValue;
    if (currentProxy === saved.proxy.lastWritten) {
      await httpCfg.update(
        "proxy",
        saved.proxy.existed ? saved.proxy.original : undefined,
        vscode.ConfigurationTarget.Global,
      );
    }

    // 2. Preserve any user-added http.noProxy entries by removing ONLY what Tether added
    const currentNoProxy = httpCfg.inspect<string[] | string>("noProxy")?.globalValue;
    if (saved.noProxy.addedEntries.length > 0 && currentNoProxy !== undefined) {
      const addedLower = new Set(saved.noProxy.addedEntries.map((e) => e.toLowerCase()));
      const remaining = splitNoProxyEntries(currentNoProxy).filter(
        (e) => !addedLower.has(e.toLowerCase()),
      );
      const origEntries = splitNoProxyEntries(saved.noProxy.original);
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
    } else if (!saved.noProxy.existed && currentNoProxy !== undefined) {
      const remaining = splitNoProxyEntries(currentNoProxy).filter(
        (e) => !DEFAULT_NO_PROXY.some((d) => d.toLowerCase() === e.toLowerCase()),
      );
      await httpCfg.update(
        "noProxy",
        remaining.length > 0 ? remaining : undefined,
        vscode.ConfigurationTarget.Global,
      );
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

    await this.context.globalState.update(STATE_KEY_SAVED_MACHINE_SETTINGS_V2, undefined);
    await this.context.globalState.update(STATE_KEY_SAVED_HTTP_SETTINGS_V1, undefined);
    this.logger.info("Restored Machine http.proxy, http.noProxy, and remote.portsAttributes safely");
  }

  /**
   * H1 & H3: Connects to the daemon UDS, sends `HELLO`, and resolves ONLY once `WELCOME`
   * arrives (with bounded `UDS_WELCOME_TIMEOUT_MS` handshake timeout).
   */
  private connectToDaemon(socketPath: string): Promise<WelcomeMessage> {
    return new Promise<WelcomeMessage>((resolve, reject) => {
      this.detachUdsSocket(true);

      const socket = net.createConnection(socketPath);
      this.udsSocket = socket;
      this.lastShutdownReason = null;
      let handshakeSettled = false;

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
              this.activeDaemonProxyPort = msg.proxyPort;
              this.activeDaemonTunnelPort = msg.tunnelPort;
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
          config: this.runtimeConfig,
        };
        sendNdjson(socket, helloMsg);
        this.logger.info(`Sent HELLO to remote daemon (${socketPath})`);
        if (this.panel) {
          this.sendStatsSubscription(true);
        }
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
        // H9 & M3: Never reconnect if sibling window disabled Tether or user intentionally disabled
        if (this.lastShutdownReason === "user-disabled") {
          this.disabled = true;
          this.lifecycleGeneration += 1;
          this.machineSettingsConverged = false;
          this.remoteStatus = null;
          this.role = null;
          this.activeTokenHex = "";
          this.syncPanelAndLocalState();
          return;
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
        } catch {
          if (!this.isStaleGeneration(gen)) {
            this.scheduleDaemonReconnect();
          }
        }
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
        this.activeDaemonProxyPort = msg.proxyPort;
        this.activeDaemonTunnelPort = msg.tunnelPort;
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
        this.lastShutdownReason = msg.reason;
        this.logger.info(`Daemon announced shutdown (reason=${msg.reason})`);
        if (msg.reason === "user-disabled") {
          // H9: Sibling window disabled Tether — enter disabled state immediately and never auto-respawn!
          this.disabled = true;
          this.lifecycleGeneration += 1;
          this.machineSettingsConverged = false;
          this.detachUdsSocket(true);
          this.remoteStatus = null;
          this.role = null;
          this.activeTokenHex = "";
          this.syncPanelAndLocalState();
          return;
        }
        if (!this.disabled && msg.reason !== "port-reconfigure") {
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

  /**
   * M2 & M3: Resolves `asExternalUri` + invokes `CMD_LOCAL_CONNECT_TUNNEL` inside a bounded
   * exponential backoff loop, honoring `ConnectTunnelResult` (`{ ok, status, error?, fatal? }`).
   */
  private async establishReverseTunnel(
    tunnelPort: number,
    tokenHex: string,
    allowAuthTokenRefresh = true,
  ): Promise<void> {
    if (this.disposed || this.disabled || this.role !== "leader" || !tokenHex) {
      return;
    }

    const seq = ++this.connectSequence;
    const localUri = vscode.Uri.parse(`http://127.0.0.1:${tunnelPort}`);
    const retryDelaysMs = [250, 500, 1_000, 2_000, 4_000, 5_000];
    let commandMissing = false;

    for (let attempt = 0; attempt <= retryDelaysMs.length; attempt += 1) {
      if (this.disposed || this.disabled || this.role !== "leader" || seq !== this.connectSequence) {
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
                  await this.establishReverseTunnel(tunnelPort, reply.tokenHex, false);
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
          // Non-fatal error: retry with backoff
          const waitMs = retryDelaysMs[attempt];
          if (waitMs === undefined) {
            this.syncPanelAndLocalState();
            return;
          }
          await delay(waitMs);
          continue;
        }

        if (result?.status) {
          this.localStatus = result.status;
        }
        this.missingLocalNotified = false;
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
        `Updated local upstream proxy via panel to ${config.type}://${config.host}:${config.port} (ok=${String(unwrapped.lastProbe?.ok ?? "unknown")})`,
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

  /**
   * H2, H4, H6 & M3: Unified serialized port-reconfiguration compensating transaction shared by
   * both panel save and IDE Settings edits.
   * Tracks `{ newDaemonStarted, machineSettingsApplied }`, checks `lifecycleGeneration` after
   * every `await`, handles `autoConfigureHttpProxy` `true -> false`, and cleanly tears down the
   * new daemon + restores old daemon & Machine settings if any step fails.
   */
  private async writeChangedRemoteSettings(
    from: RemoteSettingsUpdate,
    to: RemoteSettingsUpdate,
  ): Promise<Array<keyof RemoteSettingsUpdate>> {
    const keys: Array<keyof RemoteSettingsUpdate> = [
      "remoteProxyPort",
      "tunnelPort",
      "remoteIdleTimeoutMinutes",
      "bootQueueTimeoutMs",
      "autoConfigureHttpProxy",
    ];
    const written: Array<keyof RemoteSettingsUpdate> = [];
    await this.runWithSuppressedConfigEvents(async () => {
      const cfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
      try {
        for (const key of keys) {
          if (from[key] === to[key]) {
            continue;
          }
          await cfg.update(key, to[key], vscode.ConfigurationTarget.Global);
          written.push(key);
        }
      } catch (err) {
        for (let i = written.length - 1; i >= 0; i -= 1) {
          const key = written[i]!;
          try {
            await cfg.update(key, from[key], vscode.ConfigurationTarget.Global);
          } catch {
            // Best-effort revert of already-written keys
          }
        }
        throw err;
      }
    });
    return written;
  }

  private async applyMachineSettingsForConfig(
    nextConfig: RemoteRuntimeConfig,
    prevProxyPort: number,
    prevTunnelPort: number,
  ): Promise<void> {
    if (!nextConfig.autoConfigureHttpProxy) {
      if (this.hasManagedMachineSettings()) {
        await this.restoreMachineSettings({ remoteProxyPort: prevProxyPort });
      }
      this.machineSettingsConverged = true;
      return;
    }
    if (prevTunnelPort !== nextConfig.tunnelPort) {
      await this.retirePortAttribute(String(prevTunnelPort));
    }
    await this.configureMachineSettings();
    this.machineSettingsConverged = true;
  }

  private async applyNonPortConfigUpdate(
    nextConfig: RemoteRuntimeConfig,
    prevConfig: RemoteRuntimeConfig,
    activeProxy: number,
    activeTunnel: number,
    gen: number,
  ): Promise<void> {
    this.runtimeConfig = nextConfig;
    try {
      await this.applyMachineSettingsForConfig(nextConfig, activeProxy, activeTunnel);
    } catch (err) {
      this.runtimeConfig = prevConfig;
      this.machineSettingsConverged = false;
      throw err;
    }
    if (this.isStaleGeneration(gen)) {
      return;
    }
    if (this.udsSocket && !this.udsSocket.destroyed) {
      sendNdjson(this.udsSocket, {
        type: "UPDATE_CONFIG",
        config: this.runtimeConfig,
      } satisfies RemoteExtToDaemonMessage);
    }
    this.syncPanelAndLocalState();
  }

  private async reconfigureDaemonPorts(
    nextConfig: RemoteRuntimeConfig,
    prevConfig: RemoteRuntimeConfig,
    gen: number,
  ): Promise<void> {
    const prevProxyPort = this.activeDaemonProxyPort ?? prevConfig.remoteProxyPort;
    const prevTunnelPort = this.activeDaemonTunnelPort ?? prevConfig.tunnelPort;

    this.logger.info(
      `Reconfiguring remote daemon ports (${prevProxyPort}/${prevTunnelPort} -> ${nextConfig.remoteProxyPort}/${nextConfig.tunnelPort})`,
    );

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

    await this.shutdownCurrentDaemonAndWait("port-reconfigure");

    if (this.isStaleGeneration(gen)) {
      return;
    }

    let newDaemonColdStarted = false;
    let newDaemonPid: number | null = null;
    let machineSettingsTouched = false;

    try {
      this.runtimeConfig = nextConfig;
      const bootRes = await ensureRemoteDaemon({
        remoteProxyPort: nextConfig.remoteProxyPort,
        tunnelPort: nextConfig.tunnelPort,
        bootQueueTimeoutMs: nextConfig.bootQueueTimeoutMs,
        config: nextConfig,
      });
      // H1: Only mark ownership of the new daemon if THIS call actually spawned it (`coldStart === true`)
      newDaemonColdStarted = bootRes.coldStart;
      newDaemonPid = bootRes.coldStart ? (bootRes.daemonPid ?? null) : null;

      if (this.isStaleGeneration(gen)) {
        return;
      }

      this.socketPath = bootRes.socketPath;
      const welcome = await this.connectToDaemon(bootRes.socketPath);
      if (
        welcome.proxyPort !== nextConfig.remoteProxyPort ||
        welcome.tunnelPort !== nextConfig.tunnelPort
      ) {
        throw new Error(
          `Daemon WELCOME port mismatch (expected ${nextConfig.remoteProxyPort}/${nextConfig.tunnelPort}, got ${welcome.proxyPort}/${welcome.tunnelPort})`,
        );
      }

      if (this.isStaleGeneration(gen)) {
        if (newDaemonColdStarted) {
          await this.shutdownCurrentDaemonAndWait("port-reconfigure-cancelled");
        } else {
          this.detachUdsSocket(true);
        }
        return;
      }

      machineSettingsTouched =
        nextConfig.autoConfigureHttpProxy || this.hasManagedMachineSettings();
      await this.applyMachineSettingsForConfig(nextConfig, prevProxyPort, prevTunnelPort);

      if (this.isStaleGeneration(gen)) {
        return;
      }

      this.syncPanelAndLocalState();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(
        `Failed to switch daemon to ${nextConfig.remoteProxyPort}/${nextConfig.tunnelPort}: ${msg}; rolling back to ${prevProxyPort}/${prevTunnelPort}`,
      );

      // (1) H1: Only shut down the new daemon if THIS call cold-started it; otherwise just detach UDS
      if (newDaemonColdStarted && this.udsSocket && !this.udsSocket.destroyed) {
        try {
          await this.shutdownCurrentDaemonAndWait("port-reconfigure-rollback");
        } catch {
          this.detachUdsSocket(true);
        }
      } else {
        this.detachUdsSocket(true);
        if (newDaemonColdStarted && newDaemonPid !== null) {
          try {
            process.kill(newDaemonPid, "SIGTERM");
          } catch {
            // Already exited
          }
          await delay(80);
        }
      }

      const restoredConfig: RemoteRuntimeConfig = {
        ...prevConfig,
        remoteProxyPort: prevProxyPort,
        tunnelPort: prevTunnelPort,
      };
      this.runtimeConfig = restoredConfig;

      // (2) H3: Recover the old daemon FIRST so settings rollback errors can NEVER skip network recovery!
      if (!this.isStaleGeneration(gen)) {
        try {
          const recovered = await ensureRemoteDaemon({
            remoteProxyPort: prevProxyPort,
            tunnelPort: prevTunnelPort,
            bootQueueTimeoutMs: restoredConfig.bootQueueTimeoutMs,
            config: restoredConfig,
          });
          if (!this.isStaleGeneration(gen)) {
            this.socketPath = recovered.socketPath;
            const recoveredWelcome = await this.connectToDaemon(recovered.socketPath);
            if (
              recoveredWelcome.proxyPort !== prevProxyPort ||
              recoveredWelcome.tunnelPort !== prevTunnelPort
            ) {
              this.logger.warn(
                `Recovered daemon port mismatch (expected ${prevProxyPort}/${prevTunnelPort}, got ${recoveredWelcome.proxyPort}/${recoveredWelcome.tunnelPort})`,
              );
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

      // (3) H3: Independently roll back only changed Tether settings (never blocks step 2 or 4)
      try {
        await this.writeChangedRemoteSettings(nextConfig, restoredConfig);
      } catch (cfgRollbackErr) {
        this.logger.error(
          `Failed to roll back Tether settings after port switch failure: ${cfgRollbackErr instanceof Error ? cfgRollbackErr.message : String(cfgRollbackErr)}`,
        );
      }

      // (4) Independently restore / re-converge Machine settings if touched during failed switch
      if (machineSettingsTouched && !this.isStaleGeneration(gen)) {
        try {
          await this.applyMachineSettingsForConfig(
            restoredConfig,
            nextConfig.remoteProxyPort,
            nextConfig.tunnelPort,
          );
        } catch (restoreErr) {
          this.machineSettingsConverged = false;
          this.logger.error(
            `Failed to roll back Machine settings after port switch failure: ${restoreErr instanceof Error ? restoreErr.message : String(restoreErr)}`,
          );
        }
      }

      this.syncPanelAndLocalState();
      throw err instanceof Error ? err : new Error(msg);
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

      this.logger.info(
        `Configuration changed (routingMode=${nextConfig.routingMode}, proxyAgentTerminal=${nextConfig.proxyAgentTerminal}, logLevel=${nextConfig.logLevel}, autoConfigureHttpProxy=${nextConfig.autoConfigureHttpProxy}, ports=${nextConfig.remoteProxyPort}/${nextConfig.tunnelPort})`,
      );

      if (this.disabled) {
        this.runtimeConfig = nextConfig;
        this.syncPanelAndLocalState();
        return;
      }

      const activeProxy = this.activeDaemonProxyPort ?? prevConfig.remoteProxyPort;
      const activeTunnel = this.activeDaemonTunnelPort ?? prevConfig.tunnelPort;
      const portsChanged =
        nextConfig.remoteProxyPort !== activeProxy || nextConfig.tunnelPort !== activeTunnel;

      if (portsChanged) {
        try {
          await this.reconfigureDaemonPorts(nextConfig, prevConfig, gen);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          void vscode.window.showErrorMessage(
            this.locale === "zh"
              ? `切换远端端口失败，已回滚至 ${activeProxy}/${activeTunnel}：${msg}`
              : `Failed to switch remote ports; rolled back to ${activeProxy}/${activeTunnel}: ${msg}`,
          );
        }
        return;
      }

      try {
        await this.applyNonPortConfigUpdate(nextConfig, prevConfig, activeProxy, activeTunnel, gen);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.error(`Failed to apply configuration update: ${msg}`);
        this.syncPanelAndLocalState();
      }
    });
  }

  private async toggleProxyAgentTerminal(explicitNext?: boolean): Promise<void> {
    await this.enqueueLifecycle(async () => {
      if (this.disposed) {
        return;
      }
      const cfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
      const current = cfg.get<boolean>("proxyAgentTerminal", DEFAULT_CONFIG.proxyAgentTerminal);
      const next = typeof explicitNext === "boolean" ? explicitNext : !current;
      await this.runWithSuppressedConfigEvents(async () => {
        await cfg.update("proxyAgentTerminal", next, vscode.ConfigurationTarget.Global);
      });
      this.runtimeConfig.proxyAgentTerminal = next;

      if (!this.disabled && this.udsSocket && !this.udsSocket.destroyed) {
        sendNdjson(this.udsSocket, {
          type: "UPDATE_CONFIG",
          config: { proxyAgentTerminal: next },
        } satisfies RemoteExtToDaemonMessage);
      }

      this.syncPanelAndLocalState();
    });
  }

  private async setRoutingMode(mode: RoutingMode): Promise<void> {
    await this.enqueueLifecycle(async () => {
      if (this.disposed) {
        return;
      }
      const cfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
      await this.runWithSuppressedConfigEvents(async () => {
        await cfg.update("routingMode", mode, vscode.ConfigurationTarget.Global);
      });
      this.runtimeConfig.routingMode = mode;

      if (!this.disabled && this.udsSocket && !this.udsSocket.destroyed) {
        sendNdjson(this.udsSocket, {
          type: "UPDATE_CONFIG",
          config: { routingMode: mode },
        } satisfies RemoteExtToDaemonMessage);
      }

      this.syncPanelAndLocalState();
    });
  }

  private async toggleRoutingMode(): Promise<void> {
    const current = this.runtimeConfig.routingMode ?? DEFAULT_ROUTING_MODE;
    const next: RoutingMode = current === "domain" ? "auto" : "domain";
    await this.setRoutingMode(next);
  }

  private async setLogLevel(level: LogLevel): Promise<void> {
    await this.enqueueLifecycle(async () => {
      if (this.disposed) {
        return;
      }
      const cfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
      await this.runWithSuppressedConfigEvents(async () => {
        await cfg.update("logLevel", level, vscode.ConfigurationTarget.Global);
      });
      this.runtimeConfig.logLevel = level;

      if (!this.disabled && this.udsSocket && !this.udsSocket.destroyed) {
        sendNdjson(this.udsSocket, {
          type: "UPDATE_CONFIG",
          config: { logLevel: level },
        } satisfies RemoteExtToDaemonMessage);
      }

      this.syncPanelAndLocalState();
    });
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

      // H3: Write only changed settings (reverts already-written keys on mid-loop failure)
      await this.writeChangedRemoteSettings(prevConfig, settings);

      // M3: Saving while disabled persists settings AND updates in-memory runtimeConfig for next enable
      if (this.disabled) {
        this.runtimeConfig = nextConfig;
        this.syncPanelAndLocalState();
        return { restarted: false, pendingEnable: true };
      }

      if (this.isStaleGeneration(gen)) {
        return { restarted: false };
      }

      const activeProxy = this.activeDaemonProxyPort ?? prevConfig.remoteProxyPort;
      const activeTunnel = this.activeDaemonTunnelPort ?? prevConfig.tunnelPort;
      const portsChanged =
        settings.remoteProxyPort !== activeProxy || settings.tunnelPort !== activeTunnel;

      if (!portsChanged) {
        await this.applyNonPortConfigUpdate(nextConfig, prevConfig, activeProxy, activeTunnel, gen);
        return { restarted: false };
      }

      await this.reconfigureDaemonPorts(nextConfig, prevConfig, gen);
      return { restarted: true };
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

      this.lastShutdownReason = null;
      this.syncPanelAndLocalState();

      if (!this.udsSocket || this.udsSocket.destroyed) {
        await this.attachToDaemon(gen, { forceConverge: wasDisabled });
        return;
      }

      await this.tryConvergeMachineSettings(gen, wasDisabled);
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
          const tunnelPort = this.remoteStatus?.tunnelPort ?? this.runtimeConfig.tunnelPort;
          await this.establishReverseTunnel(tunnelPort, reply.tokenHex);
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

        await this.shutdownCurrentDaemonAndWait("user-disabled");

        this.remoteStatus = null;
        this.role = null;
        this.activeTokenHex = "";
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
