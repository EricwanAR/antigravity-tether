import fs from "node:fs";
import path from "node:path";
import type {
  DiagnosticCheckItem,
  RemoteDiagnosticsResult,
  RemoteRuntimeConfig,
  TunnelState,
} from "@antigravity-tether/shared";
import type { DaemonLogger } from "./logger.ts";
import type { ProcClassifier } from "./proc-classifier.ts";

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return "0 B";
  }
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return idx === 0
    ? `${Math.round(value)} B`
    : `${value.toFixed(value >= 100 ? 0 : 1)} ${units[idx]}`;
}

export interface RemoteDiagnosticsInput {
  bindHost: string;
  socketPath: string;
  proxyPort: number;
  tunnelPort: number;
  proxyListening: boolean;
  tunnelListening: boolean;
  tunnelState: TunnelState;
  tunnelRttMs: number | null;
  lastTunnelError: string | null;
  connectedWindows: number;
  config: RemoteRuntimeConfig;
  classifier: ProcClassifier;
  logger: DaemonLogger;
}

/**
 * Builds a structured remote diagnostics report covering UDS/dir permissions,
 * proxy & tunnel listeners, `/proc` classifier status, and daemon log health.
 */
export function buildRemoteDiagnostics(input: RemoteDiagnosticsInput): RemoteDiagnosticsResult {
  const {
    bindHost,
    socketPath,
    proxyPort,
    tunnelPort,
    proxyListening,
    tunnelListening,
    tunnelState,
    tunnelRttMs,
    lastTunnelError,
    connectedWindows,
    config,
    classifier,
    logger,
  } = input;

  const classifierDiag = classifier.getDiagnosticInfo();
  const procReadable = classifierDiag.procReadable;
  const classifierMode = classifierDiag.mode;
  const envProxy =
    process.env["HTTP_PROXY"] ??
    process.env["http_proxy"] ??
    process.env["HTTPS_PROXY"] ??
    process.env["https_proxy"] ??
    null;

  const trackedSummary = classifierDiag.trackedCorePids
    .slice(0, 8)
    .map((entry) => `${entry.pid}:${entry.exe ? path.basename(entry.exe) : "?"}`)
    .join(", ");
  const trackedOverflow =
    classifierDiag.trackedCorePids.length > 8
      ? ` (+${classifierDiag.trackedCorePids.length - 8} more)`
      : "";
  const geminiSummary = classifierDiag.geminiDirs.join(", ");
  const serverRootsSummary =
    classifierDiag.serverRootDirs.length > 0
      ? `; serverRoots=[${classifierDiag.serverRootDirs.join(", ")}]`
      : "";

  let procCheckStatus: "pass" | "warn" = "pass";
  let procCheckDetail: string;
  if (classifierMode === "proc") {
    procCheckStatus = "pass";
    const fallbackSuffix = classifierDiag.lastFallbackReason
      ? `; lastNote=${classifierDiag.lastFallbackReason}`
      : "";
    procCheckDetail = `mode=auto (active: /proc) · ${classifierDiag.trackedCorePids.length} core PID(s): ${trackedSummary || "none"}${trackedOverflow}; gemini=[${geminiSummary}]${serverRootsSummary}${fallbackSuffix}`;
  } else if (classifierMode === "domain-manual") {
    procCheckStatus = "pass";
    procCheckDetail = `mode=domain (manual) · proxyDomains=${config.proxyDomains.length}, directDomains=${config.directDomains.length}`;
  } else {
    procCheckStatus = "warn";
    const reasonSuffix = classifierDiag.lastFallbackReason
      ? ` (${classifierDiag.lastFallbackReason})`
      : "";
    procCheckDetail = `mode=auto (fallback: domain)${reasonSuffix} · gemini=[${geminiSummary}]`;
  }

  // L3 & Finding #1: Inspect actual runtime dir (0700/owner) and UDS socket (0600/owner) permissions
  let udsModeStr = "unknown";
  let udsDirNote = "";
  let udsModeStatus: "pass" | "warn" = "pass";
  const expectedUid = typeof process.getuid === "function" ? process.getuid() : undefined;
  try {
    const dirStat = fs.lstatSync(path.dirname(socketPath));
    const dirMode = dirStat.mode & 0o777;
    udsDirNote = `, dir=0${dirMode.toString(8).padStart(3, "0")}`;
    if (
      dirStat.isSymbolicLink() ||
      !dirStat.isDirectory() ||
      (process.platform !== "win32" &&
        ((typeof expectedUid === "number" && dirStat.uid !== expectedUid) ||
          (dirMode & 0o077) !== 0))
    ) {
      udsModeStatus = "warn";
    }
  } catch {
    udsDirNote = ", dir=missing";
    udsModeStatus = "warn";
  }
  try {
    const udsStat = fs.lstatSync(socketPath);
    const udsMode = udsStat.mode & 0o777;
    udsModeStr = `0${udsMode.toString(8).padStart(3, "0")}`;
    if (
      udsStat.isSymbolicLink() ||
      !udsStat.isSocket() ||
      (process.platform !== "win32" &&
        (udsMode !== 0o600 || (typeof expectedUid === "number" && udsStat.uid !== expectedUid)))
    ) {
      udsModeStatus = "warn";
    }
  } catch {
    udsModeStr = "missing";
    udsModeStatus = "warn";
  }

  // L3: Inspect actual DaemonLogger health (write/rotate errors & file permissions)
  const logHealth = logger.getHealthInfo();
  let logCheckStatus: "pass" | "warn" | "fail" = "pass";
  const logHealthNotes: string[] = [];
  if (logHealth.lastWriteError) {
    logCheckStatus = "fail";
    logHealthNotes.push(`writeError=${logHealth.lastWriteError}`);
  }
  if (logHealth.lastRotateError) {
    logCheckStatus = "fail";
    logHealthNotes.push(`rotateError=${logHealth.lastRotateError}`);
  }
  if (logHealth.droppedCount > 0) {
    if (logCheckStatus === "pass") {
      logCheckStatus = "warn";
    }
    logHealthNotes.push(`dropped=${logHealth.droppedCount}`);
  }
  if (logCheckStatus === "pass" && logHealth.exists && !logHealth.modeOk) {
    logCheckStatus = "warn";
    logHealthNotes.push(`unsafeMode=0${(logHealth.mode ?? 0).toString(8)} (expected 0600)`);
  }
  const logModeNote = logHealth.mode !== null ? `, mode=0${logHealth.mode.toString(8)}` : "";
  const logNotesSuffix = logHealthNotes.length > 0 ? ` — ${logHealthNotes.join("; ")}` : "";

  const checks: DiagnosticCheckItem[] = [
    {
      id: "remoteDaemon",
      label: "Remote Tether Daemon (UDS)",
      status: udsModeStatus,
      detail: `PID ${process.pid} · ${socketPath} (${udsModeStr}${udsDirNote}, ${connectedWindows} window(s))`,
    },
    {
      id: "remoteProxy",
      label: "Remote Proxy Listener",
      status: proxyListening ? "pass" : "fail",
      detail: proxyListening
        ? `Listening on ${bindHost}:${proxyPort}`
        : `Not listening on ${bindHost}:${proxyPort}`,
    },
    {
      id: "tunnelConnection",
      label: "Reverse Binary Tunnel Connection",
      status:
        tunnelState === "connected"
          ? "pass"
          : tunnelState === "connecting" || tunnelState === "reconnecting"
            ? "warn"
            : "fail",
      detail:
        tunnelState === "connected"
          ? `Connected on ${bindHost}:${tunnelPort}${tunnelRttMs !== null ? ` (RTT ${tunnelRttMs}ms)` : ""}`
          : `State: ${tunnelState} on ${bindHost}:${tunnelPort}${lastTunnelError ? ` — ${lastTunnelError}` : ""}`,
      durationMs: tunnelRttMs ?? undefined,
    },
    {
      id: "procClassifier",
      label: "Linux /proc Process Classifier",
      status: procCheckStatus,
      detail: procCheckDetail,
    },
    {
      id: "remoteLogFile",
      label: "Remote Log File",
      status: logCheckStatus,
      detail: `${logHealth.logFilePath} (level=${logHealth.level}, ${formatByteSize(logHealth.sizeBytes)} / ${formatByteSize(logHealth.maxBytes)}${logModeNote})${logNotesSuffix}`,
    },
  ];

  return {
    timestamp: Date.now(),
    daemonReachable: true,
    daemonPid: process.pid,
    proxyListening,
    tunnelListening,
    tunnelState,
    tunnelRttMs,
    classifierMode,
    procReadable,
    envProxyConfigured: Boolean(envProxy),
    httpProxySetting: envProxy,
    checks,
  };
}
