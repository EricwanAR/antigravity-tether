import type net from "node:net";
import * as vscode from "vscode";
import {
  CONFIG_SECTION,
  DEFAULT_CONFIG,
  DEFAULT_LOG_LEVEL,
  DEFAULT_NO_PROXY,
  DEFAULT_ROUTING_MODE,
  mergeNoProxyEntries,
  normalizeLogLevel,
  normalizeRoutingMode,
  TUNNEL_PORT_LABEL,
  validateRemotePorts,
} from "@antigravity-tether/shared";
import type {
  ConnectTunnelResult,
  DaemonToRemoteExtMessage,
  LocalProbeResult,
  LocalWorkerStatus,
  ProxyConflictReason,
  RemoteRuntimeConfig,
} from "@antigravity-tether/shared";
import type { EnsureRemoteDaemonOptions } from "./early-bind.ts";
import type { createTetherPanel, RemoteSettingsUpdate } from "./panel.ts";

declare const __ANTIGRAVITY_TETHER_VERSION__: string | undefined;

export interface SavedPortAttributeRecord {
  existed: boolean;
  original: unknown;
  lastWrittenLabel: string;
  originalHadLabel?: boolean;
  originalLabel?: unknown;
  originalHadOnAutoForward?: boolean;
  originalOnAutoForward?: unknown;
  lastWrittenOnAutoForward?: string;
}

export interface PendingNoProxyWrite {
  before: string[];
  target: string[];
  added: string[];
}

export interface SavedMachineSettingsV2 {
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

export interface WrittenSettingSnapshot {
  key: keyof RemoteSettingsUpdate;
  existed: boolean;
  globalValue: unknown;
  /** Exact `globalValue` written/observed in Global scope for ownership verification during rollback (M3). */
  writtenGlobalValue: unknown;
}

export interface LocalGetStatusEnvelope {
  ok?: boolean;
  status?: LocalWorkerStatus;
  lastProbe?: LocalProbeResult | null;
  probe?: LocalProbeResult | null;
  error?: string;
}

export type WelcomeMessage = Extract<DaemonToRemoteExtMessage, { type: "WELCOME" }>;

export interface PanelModuleExports {
  createTetherPanel: typeof createTetherPanel;
}

export interface PendingIpcRequest {
  resolve: (msg: DaemonToRemoteExtMessage) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class DaemonPortMismatchError extends Error {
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

export class SettingsRollbackError extends Error {
  readonly failedRollbackKeys: readonly string[];

  constructor(message: string, failedRollbackKeys: readonly string[]) {
    super(message);
    this.name = "SettingsRollbackError";
    this.failedRollbackKeys = failedRollbackKeys;
  }
}

export class MultiWindowPortConflictError extends Error {
  readonly failedRollbackKeys: readonly string[];

  constructor(message: string, failedRollbackKeys: readonly string[] = []) {
    super(message);
    this.name = "MultiWindowPortConflictError";
    this.failedRollbackKeys = failedRollbackKeys;
  }
}

export function getFailedRollbackKeys(err: unknown): readonly string[] {
  if (err instanceof SettingsRollbackError || err instanceof MultiWindowPortConflictError) {
    return err.failedRollbackKeys;
  }
  return [];
}

export function buildEnsureDaemonOptions(cfg: RemoteRuntimeConfig): EnsureRemoteDaemonOptions {
  return {
    remoteProxyPort: cfg.remoteProxyPort,
    tunnelPort: cfg.tunnelPort,
    bootQueueTimeoutMs: cfg.bootQueueTimeoutMs,
    config: cfg,
  };
}

export function resolveExtensionVersionFromContext(context: vscode.ExtensionContext): string {
  const pkgJson = context.extension.packageJSON as { version?: unknown } | undefined;
  if (typeof pkgJson?.version === "string" && pkgJson.version.length > 0) {
    return pkgJson.version;
  }
  return typeof __ANTIGRAVITY_TETHER_VERSION__ === "string"
    ? __ANTIGRAVITY_TETHER_VERSION__
    : "0.4.0";
}

export function waitSocketClose(sock: net.Socket, timeoutMs = 500): Promise<void> {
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

export function unwrapLocalStatusResponse(raw: unknown): {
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

export function parseConnectTunnelResult(raw: unknown): ConnectTunnelResult | null {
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

export function stringArraysEqual(a: readonly string[] | undefined, b: readonly string[]): boolean {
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
export function reconcilePendingNoProxyWrite(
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

export function hasNonPortConfigDiff(a: RemoteRuntimeConfig, b: RemoteRuntimeConfig): boolean {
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

export function readRuntimeConfig(logger?: vscode.LogOutputChannel): RemoteRuntimeConfig {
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

export function isUseLocalProxyConfigEnabled(): boolean {
  return (
    vscode.workspace.getConfiguration("http").get<boolean>("useLocalProxyConfiguration") === true
  );
}

export function getProxyConflictReason(cfg: RemoteRuntimeConfig): ProxyConflictReason | null {
  return cfg.autoConfigureHttpProxy && isUseLocalProxyConfigEnabled()
    ? "useLocalProxyConfiguration"
    : null;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

export function buildFieldLevelPortAttrRecord(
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
export function restoreFieldLevelPortAttr(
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
