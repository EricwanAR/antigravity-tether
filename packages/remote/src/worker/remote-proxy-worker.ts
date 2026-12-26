import { EventEmitter } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import {
  compareSemver,
  createEmptyTrafficStats,
  DEFAULT_AUTH_TIMEOUT_MS,
  DEFAULT_BOOT_QUEUE_TIMEOUT_MS,
  DEFAULT_CONFIG,
  DEFAULT_LOG_LEVEL,
  DEFAULT_NO_PROXY,
  DEFAULT_PING_INTERVAL_MS,
  DEFAULT_PING_TIMEOUT_MS,
  DEFAULT_REMOTE_IDLE_TIMEOUT_MINUTES,
  DEFAULT_REMOTE_PROXY_PORT,
  DEFAULT_ROUTING_MODE,
  DEFAULT_STANDBY_GRACE_MS,
  DEFAULT_TUNNEL_PORT,
  ensurePrivateRuntimeDir,
  generateAuthToken,
  getDaemonLogPath,
  getDaemonSocketPath,
  MuxSession,
  NdjsonFramer,
  normalizeLogLevel,
  normalizeRoutingMode,
  parseSemver,
  PROTOCOL_VERSION,
  sendNdjson,
  tokenToHex,
  validateRemotePorts,
  validateSecureSocketPath,
  verifyAuthToken,
  type DaemonStatusSnapshot,
  type DaemonToRemoteExtMessage,
  type DiagnosticCheckItem,
  type LogLevel,
  type RemoteDiagnosticsResult,
  type RemoteExtToDaemonMessage,
  type RemoteHelloMessage,
  type RemoteRuntimeConfig,
  type TrafficStats,
  type TunnelState,
} from "@antigravity-tether/shared";
import type {
  TakeoverServerIpcMessage,
  WorkerToParentTakeoverMessage,
} from "../early-bind.ts";
import {
  createHttpProxyServer,
  TunnelUnavailableError,
  type HttpProxyBridge,
  type RouteDecisionDetail,
  type TrafficBucketKey,
} from "./http-proxy.ts";
import { DaemonLogger, DEFAULT_DAEMON_LOG_MAX_BYTES } from "./logger.ts";
import { ProcClassifier, type ProcClassifierOptions } from "./proc-classifier.ts";

declare const __ANTIGRAVITY_TETHER_VERSION__: string | undefined;

export const DEFAULT_MAX_BOOT_QUEUE_SIZE = 256;
export const DEFAULT_CORE_IDE_RESERVED_SLOTS = 64;
export const DEFAULT_BOOT_QUEUE_FLUSH_BATCH_SIZE = 16;
export const DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS = 1_500;
export const DEFAULT_MAX_PENDING_UNAUTH_TUNNEL_CONNECTIONS = 8;

export interface RemoteProxyDaemonOptions {
  remoteProxyPort?: number;
  tunnelPort?: number;
  bindHost?: string;
  socketPath?: string;
  extensionVersion?: string;
  logFilePath?: string;
  logMaxBytes?: number;
  idleTimeoutMs?: number;
  standbyGraceMs?: number;
  bootQueueTimeoutMs?: number;
  maxBootQueueSize?: number;
  coreIdeReservedSlots?: number;
  bootQueueFlushBatchSize?: number;
  shutdownDrainTimeoutMs?: number;
  /** HTTP proxy header-read timeout in ms (default 30000). */
  headerTimeoutMs?: number;
  /** HTTP proxy Keep-Alive idle timeout in ms (default 5000). */
  keepAliveTimeoutMs?: number;
  /** Maximum concurrent unauthenticated connections allowed on the reverse tunnel port (default 8). */
  maxPendingUnauthTunnelConnections?: number;
  pingIntervalMs?: number;
  pingTimeoutMs?: number;
  authTimeoutMs?: number;
  uninstallCheckIntervalMs?: number;
  config?: Partial<RemoteRuntimeConfig>;
  classifier?: ProcClassifier;
  classifierOptions?: ProcClassifierOptions;
  onExit?: (code: number, reason: string) => void;
}

export interface RemoteProxyDaemonEventMap {
  ready: [snapshot: DaemonStatusSnapshot];
  tunnelConnected: [session: MuxSession];
  tunnelDisconnected: [reason: string];
  leaderChanged: [leaderWindowId: string | null];
  shutdown: [reason: string, code: number];
}

interface WindowClient {
  windowId: string;
  socket: net.Socket;
  pid: number;
  ppid?: number;
  execPath?: string;
  extensionPath?: string;
  extensionVersion?: string;
  protocolVersion: number;
  connectedAt: number;
  lastHeartbeatAt: number;
  statsSubscribed: boolean;
}

interface BootQueueEntry {
  resolve: (session: MuxSession) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  clientSocket: net.Socket;
  onClientClose: () => void;
}

function buildInitialConfig(options: RemoteProxyDaemonOptions): RemoteRuntimeConfig {
  const cfg = options.config;
  return {
    remoteProxyPort: options.remoteProxyPort ?? cfg?.remoteProxyPort ?? DEFAULT_REMOTE_PROXY_PORT,
    tunnelPort: options.tunnelPort ?? cfg?.tunnelPort ?? DEFAULT_TUNNEL_PORT,
    proxyAgentTerminal: cfg?.proxyAgentTerminal ?? DEFAULT_CONFIG.proxyAgentTerminal,
    routingMode: normalizeRoutingMode(cfg?.routingMode),
    logLevel: normalizeLogLevel(cfg?.logLevel),
    remoteIdleTimeoutMinutes:
      cfg?.remoteIdleTimeoutMinutes ?? DEFAULT_REMOTE_IDLE_TIMEOUT_MINUTES,
    bootQueueTimeoutMs:
      options.bootQueueTimeoutMs ?? cfg?.bootQueueTimeoutMs ?? DEFAULT_BOOT_QUEUE_TIMEOUT_MS,
    autoConfigureHttpProxy: cfg?.autoConfigureHttpProxy ?? DEFAULT_CONFIG.autoConfigureHttpProxy,
    directDomains: cfg?.directDomains ? [...cfg.directDomains] : [...DEFAULT_CONFIG.directDomains],
    proxyDomains: cfg?.proxyDomains ? [...cfg.proxyDomains] : [...DEFAULT_CONFIG.proxyDomains],
    noProxy: cfg?.noProxy ? [...cfg.noProxy] : [...DEFAULT_NO_PROXY],
  };
}

function getEffectiveUid(): number {
  return typeof process.getuid === "function" ? process.getuid() : 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function formatByteSize(bytes: number): string {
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
  return idx === 0 ? `${Math.round(value)} B` : `${value.toFixed(value >= 100 ? 0 : 1)} ${units[idx]}`;
}

/**
 * Detached background daemon running on the remote SSH host.
 *
 * Responsibilities:
 * - Serves HTTP/HTTPS proxy on `127.0.0.1:<remoteProxyPort>` (direct start OR `SCM_RIGHTS` takeover).
 * - Accepts authenticated reverse binary Mux tunnel on fixed `127.0.0.1:<tunnelPort>`.
 * - Classifies connections via Linux `/proc` PID-tree, manual domain mode, or automatic fallback.
 * - Holds tunnel-bound requests in memory via Boot Hold Queue (with 30s standby grace rule).
 * - Manages multi-window Leader / Standby election with `< 1ms` failover over `0600` Unix Domain Socket.
 * - Persists `0600` rotating logs and streams live `LOG` events to connected extensions.
 * - Auto-exits after continuous idle timeout or extension uninstall.
 */
export class RemoteProxyDaemon extends EventEmitter<RemoteProxyDaemonEventMap> {
  private readonly bindHost: string;
  private socketPath: string;
  private readonly explicitSocketPath: boolean;
  private readonly explicitLogFilePath: boolean;
  private readonly logMaxBytes: number;
  private readonly maxBootQueueSize: number;
  private readonly coreIdeReservedSlots: number;
  private readonly bootQueueFlushBatchSize: number;
  private readonly shutdownDrainTimeoutMs: number;
  private readonly maxPendingUnauthTunnelConnections: number;
  private idleTimeoutMsOverride: number | undefined;
  private standbyGraceMs: number;
  private pingIntervalMs: number;
  private pingTimeoutMs: number;
  private authTimeoutMs: number;
  private readonly uninstallCheckIntervalMs: number;
  private readonly onExit?: (code: number, reason: string) => void;

  private readonly classifier: ProcClassifier;
  private readonly httpProxy: HttpProxyBridge;
  private logger: DaemonLogger;
  private config: RemoteRuntimeConfig;
  private readonly startedAt = Date.now();

  private proxyServer: net.Server | null = null;
  private tunnelServer: net.Server | null = null;
  private udsServer: net.Server | null = null;
  private ownedSocketIno: number | null = null;

  private actualProxyPort: number;
  private actualTunnelPort: number;

  private readonly acceptedUdsSockets = new Set<net.Socket>();
  private readonly activeProxySockets = new Set<net.Socket>();
  private readonly pendingUnauthTunnelSockets = new Set<net.Socket>();
  private readonly allTunnelSockets = new Set<net.Socket>();
  private lastUnauthCapWarnAt = 0;
  private readonly windows = new Map<string, WindowClient>();
  private readonly knownExtensionPaths = new Set<string>();
  private daemonExtensionVersion: string | null;

  private leaderWindowId: string | null = null;
  private activeToken: Buffer | null = null;
  private activeTokenHex = "";

  private tunnelSession: MuxSession | null = null;
  private tunnelState: TunnelState = "disconnected";
  private tunnelRttMs: number | null = null;
  private lastTunnelConnectedAt: number | null = null;
  private lastTunnelError: string | null = null;

  private readonly bootQueue = new Set<BootQueueEntry>();
  private allWindowsDisconnectedAt: number | null = null;
  private proxyDrainResolvers: Array<() => void> = [];

  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private uninstallTimer: ReturnType<typeof setInterval> | null = null;
  private statusBroadcastTimer: ReturnType<typeof setTimeout> | null = null;
  private trafficBroadcastTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly traffic: TrafficStats = createEmptyTrafficStats();
  private started = false;
  private stopping = false;

  constructor(options: RemoteProxyDaemonOptions = {}) {
    super();
    this.config = buildInitialConfig(options);
    this.actualProxyPort = this.config.remoteProxyPort;
    this.actualTunnelPort = this.config.tunnelPort;
    this.bindHost = options.bindHost ?? "127.0.0.1";
    this.explicitSocketPath = options.socketPath !== undefined;
    this.socketPath =
      options.socketPath ?? getDaemonSocketPath(getEffectiveUid(), this.actualProxyPort);
    this.daemonExtensionVersion =
      options.extensionVersion ??
      (typeof __ANTIGRAVITY_TETHER_VERSION__ === "string"
        ? __ANTIGRAVITY_TETHER_VERSION__
        : null);
    this.explicitLogFilePath = options.logFilePath !== undefined;
    this.logMaxBytes = options.logMaxBytes ?? DEFAULT_DAEMON_LOG_MAX_BYTES;
    this.maxBootQueueSize = Math.max(1, options.maxBootQueueSize ?? DEFAULT_MAX_BOOT_QUEUE_SIZE);
    this.coreIdeReservedSlots = Math.min(
      this.maxBootQueueSize,
      Math.max(0, options.coreIdeReservedSlots ?? DEFAULT_CORE_IDE_RESERVED_SLOTS),
    );
    this.bootQueueFlushBatchSize = Math.max(
      1,
      options.bootQueueFlushBatchSize ?? DEFAULT_BOOT_QUEUE_FLUSH_BATCH_SIZE,
    );
    this.shutdownDrainTimeoutMs = Math.max(
      0,
      options.shutdownDrainTimeoutMs ?? DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS,
    );
    this.maxPendingUnauthTunnelConnections = Math.max(
      1,
      options.maxPendingUnauthTunnelConnections ?? DEFAULT_MAX_PENDING_UNAUTH_TUNNEL_CONNECTIONS,
    );
    this.idleTimeoutMsOverride = options.idleTimeoutMs;
    this.standbyGraceMs = options.standbyGraceMs ?? DEFAULT_STANDBY_GRACE_MS;
    this.pingIntervalMs = options.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS;
    this.pingTimeoutMs = options.pingTimeoutMs ?? DEFAULT_PING_TIMEOUT_MS;
    this.authTimeoutMs = options.authTimeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS;
    this.uninstallCheckIntervalMs = options.uninstallCheckIntervalMs ?? 30_000;
    this.onExit = options.onExit;
    this.classifier =
      options.classifier ??
      new ProcClassifier({
        ...options.classifierOptions,
        routingMode: this.config.routingMode ?? DEFAULT_ROUTING_MODE,
      });
    if (options.classifier && this.config.routingMode) {
      this.classifier.setRoutingMode(this.config.routingMode);
    }

    const initialLogPath =
      options.logFilePath ?? getDaemonLogPath(getEffectiveUid(), this.actualProxyPort);
    this.logger = this.createLogger(initialLogPath, this.config.logLevel ?? DEFAULT_LOG_LEVEL);

    this.httpProxy = createHttpProxyServer({
      getConfig: () => this.config,
      getClassifierMode: () => this.classifier.getMode(),
      classify: (sock) =>
        this.classifier.classifyConnection({
          remoteAddress: sock.remoteAddress,
          remotePort: sock.remotePort,
          localAddress: sock.localAddress,
          localPort: sock.localPort,
        }),
      classifyDetailed: (sock) =>
        this.classifier.classifyConnectionDetailed({
          remoteAddress: sock.remoteAddress,
          remotePort: sock.remotePort,
          localAddress: sock.localAddress,
          localPort: sock.localPort,
        }),
      isDebugRouteLogEnabled: () => this.logger.isLevelEnabled("debug"),
      onRouteDecision: (detail) => {
        this.logger.debug(this.formatRouteDecisionLog(detail));
      },
      acquireTunnel: (isCoreIde, sock) => this.acquireTunnel(isCoreIde, sock),
      onConnectionStart: (bucket) => this.recordConnectionStart(bucket),
      onConnectionEnd: (bucket) => this.recordConnectionEnd(bucket),
      onBytesUp: (bucket, bytes) => this.recordBytesUp(bucket, bytes),
      onBytesDown: (bucket, bytes) => this.recordBytesDown(bucket, bytes),
      headerTimeoutMs: options.headerTimeoutMs,
      keepAliveTimeoutMs: options.keepAliveTimeoutMs,
    });
  }

  get proxyPort(): number {
    return this.actualProxyPort;
  }

  get tunnelPort(): number {
    return this.actualTunnelPort;
  }

  get udsPath(): string {
    return this.socketPath;
  }

  get logFilePath(): string {
    return this.logger.getLogFilePath();
  }

  get currentTokenHex(): string {
    return this.activeTokenHex;
  }

  get isStopped(): boolean {
    return this.stopping;
  }

  /**
   * Synchronously flushes any queued daemon log entries to disk (emergency crash path).
   */
  flushLogsSync(): void {
    this.logger.flushSync();
  }

  /**
   * Gracefully awaits flushing all queued daemon log entries to disk in strict FIFO order.
   */
  async flushLogs(): Promise<void> {
    await this.logger.flush();
  }

  private createLogger(logPath: string, level: LogLevel): DaemonLogger {
    if (!this.explicitLogFilePath) {
      try {
        ensurePrivateRuntimeDir(path.dirname(logPath), getEffectiveUid());
      } catch {
        // Logger's ensureFdSync will record any error safely without throwing in constructor
      }
    }
    return new DaemonLogger({
      logFilePath: logPath,
      level,
      maxBytes: this.logMaxBytes,
      onEmit: (entry) => {
        if (this.windows.size === 0 || this.stopping) {
          return;
        }
        this.broadcast({
          type: "LOG",
          level: entry.level,
          message: entry.message,
          timestamp: entry.timestamp,
        });
      },
    });
  }

  /**
   * Applies updated options received via `TAKEOVER_SERVER` IPC.
   */
  applyTakeoverOptions(msg: TakeoverServerIpcMessage): void {
    const portChanged = this.actualProxyPort !== msg.remoteProxyPort;
    this.actualProxyPort = msg.remoteProxyPort;
    this.config.remoteProxyPort = msg.remoteProxyPort;
    this.actualTunnelPort = msg.tunnelPort;
    this.config.tunnelPort = msg.tunnelPort;
    this.socketPath = msg.socketPath;
    if (msg.extensionVersion) {
      this.daemonExtensionVersion = msg.extensionVersion;
    }
    if (msg.idleTimeoutMs !== undefined) {
      this.idleTimeoutMsOverride = msg.idleTimeoutMs;
    }
    if (msg.standbyGraceMs !== undefined) {
      this.standbyGraceMs = msg.standbyGraceMs;
    }
    if (msg.bootQueueTimeoutMs !== undefined) {
      this.config.bootQueueTimeoutMs = msg.bootQueueTimeoutMs;
    }
    if (msg.pingIntervalMs !== undefined) {
      this.pingIntervalMs = msg.pingIntervalMs;
    }
    if (msg.pingTimeoutMs !== undefined) {
      this.pingTimeoutMs = msg.pingTimeoutMs;
    }
    if (msg.authTimeoutMs !== undefined) {
      this.authTimeoutMs = msg.authTimeoutMs;
    }
    if (msg.config) {
      this.mergeRuntimeConfig(msg.config);
    }
    if (!this.explicitLogFilePath && portChanged) {
      void this.logger.close();
      this.logger = this.createLogger(
        getDaemonLogPath(getEffectiveUid(), this.actualProxyPort),
        this.config.logLevel ?? DEFAULT_LOG_LEVEL,
      );
    }
    if (msg.bootAnchor) {
      this.classifier.registerAnchor({
        windowId: "__early_boot__",
        pid: msg.bootAnchor.pid,
        ppid: msg.bootAnchor.ppid,
        execPath: msg.bootAnchor.execPath,
      });
    }
  }

  /**
   * Starts tunnel listener, Unix domain socket control server, and (unless `skipProxyListen`
   * is true for `SCM_RIGHTS` takeover) the HTTP proxy listener.
   */
  async start(options?: { skipProxyListen?: boolean }): Promise<DaemonStatusSnapshot> {
    if (this.started) {
      return this.getStatusSnapshot();
    }
    this.started = true;

    if (!options?.skipProxyListen) {
      await this.startProxyServer();
    }
    await this.startTunnelServer();
    await this.startUdsServer();

    this.startUninstallMonitor();
    this.reconcileIdleTimer();

    this.logger.info(
      `Daemon started (pid=${process.pid}, proxy=${this.bindHost}:${this.actualProxyPort}, tunnel=${this.bindHost}:${this.actualTunnelPort}, uds=${this.socketPath}, classifier=${this.classifier.getMode()}, routingMode=${this.config.routingMode ?? DEFAULT_ROUTING_MODE}, takeover=${Boolean(options?.skipProxyListen)})`,
    );

    const snapshot = this.getStatusSnapshot();
    this.emit("ready", snapshot);
    return snapshot;
  }

  /**
   * Adopts a listening `net.Server` FD transferred from `early-bind.ts` via `SCM_RIGHTS`.
   * Explicitly restores `allowHalfOpen = true` on both the server and every accepted socket (H4).
   */
  adoptTakeoverServer(server: net.Server): void {
    this.proxyServer = server;
    (server as net.Server & { allowHalfOpen?: boolean }).allowHalfOpen = true;
    const addr = server.address();
    if (typeof addr === "object" && addr !== null) {
      this.actualProxyPort = addr.port;
      this.config.remoteProxyPort = addr.port;
    }
    this.logger.info(`Adopted listening proxy server FD via SCM_RIGHTS on ${this.bindHost}:${this.actualProxyPort}`);
    server.on("connection", (socket) => {
      socket.allowHalfOpen = true;
      this.handleProxyConnection(socket);
    });
    server.on("error", (err) => {
      this.logger.warn(`Proxy server transient error: ${err.message}`);
    });
  }

  /**
   * Adopts a buffered early client `net.Socket` transferred via `SCM_RIGHTS`.
   */
  adoptTakeoverSocket(socket: net.Socket): void {
    socket.allowHalfOpen = true;
    this.logger.debug(
      `Adopted buffered early socket via SCM_RIGHTS (${socket.remoteAddress ?? "?"}:${socket.remotePort ?? "?"})`,
    );
    this.handleProxyConnection(socket, true);
  }

  /**
   * Issues or rotates a fresh 256-bit tunnel authentication token.
   * Exposed for tests and leader failover.
   */
  issueFreshAuthToken(): string {
    this.activeToken = generateAuthToken();
    this.activeTokenHex = tokenToHex(this.activeToken);
    return this.activeTokenHex;
  }

  /**
   * Returns a live point-in-time status snapshot.
   */
  getStatusSnapshot(options?: { includeRecentLogs?: boolean }): DaemonStatusSnapshot {
    const routingMode = this.config.routingMode ?? DEFAULT_ROUTING_MODE;
    const logLevel = this.config.logLevel ?? DEFAULT_LOG_LEVEL;
    const classifierMode = this.classifier.getMode();
    const diagInfo =
      classifierMode === "proc" ? this.classifier.getDiagnosticInfo() : null;

    const snapshot: DaemonStatusSnapshot = {
      pid: process.pid,
      startedAt: this.startedAt,
      socketPath: this.socketPath,
      proxyPort: this.actualProxyPort,
      tunnelPort: this.actualTunnelPort,
      tunnelState: this.tunnelState,
      tunnelRttMs: this.tunnelRttMs,
      lastTunnelConnectedAt: this.lastTunnelConnectedAt,
      lastTunnelError: this.lastTunnelError,
      leaderWindowId: this.leaderWindowId,
      connectedWindows: this.windows.size,
      classifierMode,
      routingMode,
      logLevel,
      logFilePath: this.logger.getLogFilePath(),
      logFileSizeBytes: this.logger.getFileSizeBytes(),
      trackedCorePidsCount: diagInfo ? diagInfo.trackedCorePids.length : 0,
      trackedAgyDetected: diagInfo ? diagInfo.trackedAgyDetected : false,
      proxyAgentTerminal: this.config.proxyAgentTerminal,
      queuedBootRequests: this.bootQueue.size,
      traffic: {
        ideAgyProxy: { ...this.traffic.ideAgyProxy },
        terminalDirect: { ...this.traffic.terminalDirect },
        terminalProxy: { ...this.traffic.terminalProxy },
      },
      config: {
        ...this.config,
        remoteProxyPort: this.actualProxyPort,
        tunnelPort: this.actualTunnelPort,
        routingMode,
        logLevel,
        directDomains: [...this.config.directDomains],
        proxyDomains: [...this.config.proxyDomains],
        noProxy: this.config.noProxy ? [...this.config.noProxy] : [...DEFAULT_NO_PROXY],
      },
    };

    if (options?.includeRecentLogs) {
      snapshot.recentLogs = this.logger.getRecentLogs(100);
    }

    return snapshot;
  }

  /**
   * Builds a remote diagnostics report.
   */
  runDiagnostics(): RemoteDiagnosticsResult {
    const proxyListening = Boolean(this.proxyServer?.listening);
    const tunnelListening = Boolean(this.tunnelServer?.listening);
    const classifierDiag = this.classifier.getDiagnosticInfo();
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
      procCheckDetail = `mode=domain (manual) · proxyDomains=${this.config.proxyDomains.length}, directDomains=${this.config.directDomains.length}`;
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
      const dirStat = fs.lstatSync(path.dirname(this.socketPath));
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
      const udsStat = fs.lstatSync(this.socketPath);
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
    const logHealth = this.logger.getHealthInfo();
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
      logHealthNotes.push(
        `unsafeMode=0${(logHealth.mode ?? 0).toString(8)} (expected 0600)`,
      );
    }
    const logModeNote =
      logHealth.mode !== null ? `, mode=0${logHealth.mode.toString(8)}` : "";
    const logNotesSuffix = logHealthNotes.length > 0 ? ` — ${logHealthNotes.join("; ")}` : "";

    const checks: DiagnosticCheckItem[] = [
      {
        id: "remoteDaemon",
        label: "Remote Tether Daemon (UDS)",
        status: udsModeStatus,
        detail: `PID ${process.pid} · ${this.socketPath} (${udsModeStr}${udsDirNote}, ${this.windows.size} window(s))`,
      },
      {
        id: "remoteProxy",
        label: "Remote Proxy Listener",
        status: proxyListening ? "pass" : "fail",
        detail: proxyListening
          ? `Listening on ${this.bindHost}:${this.actualProxyPort}`
          : `Not listening on ${this.bindHost}:${this.actualProxyPort}`,
      },
      {
        id: "tunnelConnection",
        label: "Reverse Binary Tunnel Connection",
        status:
          this.tunnelState === "connected"
            ? "pass"
            : this.tunnelState === "connecting" || this.tunnelState === "reconnecting"
              ? "warn"
              : "fail",
        detail:
          this.tunnelState === "connected"
            ? `Connected on ${this.bindHost}:${this.actualTunnelPort}${this.tunnelRttMs !== null ? ` (RTT ${this.tunnelRttMs}ms)` : ""}`
            : `State: ${this.tunnelState} on ${this.bindHost}:${this.actualTunnelPort}${this.lastTunnelError ? ` — ${this.lastTunnelError}` : ""}`,
        durationMs: this.tunnelRttMs ?? undefined,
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
      tunnelState: this.tunnelState,
      tunnelRttMs: this.tunnelRttMs,
      classifierMode,
      procReadable,
      envProxyConfigured: Boolean(envProxy),
      httpProxySetting: envProxy,
      checks,
    };
  }

  /**
   * Updates runtime configuration live without restarting listeners or tunnel.
   */
  updateConfig(partial: Partial<RemoteRuntimeConfig>): DaemonStatusSnapshot {
    const prevProxyAgent = this.config.proxyAgentTerminal;
    const prevRoutingMode = this.config.routingMode ?? DEFAULT_ROUTING_MODE;
    const prevLogLevel = this.config.logLevel ?? DEFAULT_LOG_LEVEL;

    this.mergeRuntimeConfig(partial);
    this.reconcileIdleTimer();

    const nextRoutingMode = this.config.routingMode ?? DEFAULT_ROUTING_MODE;
    const nextLogLevel = this.config.logLevel ?? DEFAULT_LOG_LEVEL;
    const changes: string[] = [];
    if (prevProxyAgent !== this.config.proxyAgentTerminal) {
      changes.push(`proxyAgentTerminal=${this.config.proxyAgentTerminal}`);
    }
    if (prevRoutingMode !== nextRoutingMode) {
      changes.push(`routingMode=${nextRoutingMode} (classifier=${this.classifier.getMode()})`);
    }
    if (prevLogLevel !== nextLogLevel) {
      changes.push(`logLevel=${nextLogLevel}`);
    }
    if (changes.length > 0) {
      this.logger.info(`Runtime config hot-updated: ${changes.join(", ")}`);
    }

    const snapshot = this.getStatusSnapshot();
    this.broadcast({ type: "STATUS_UPDATE", status: snapshot });
    return snapshot;
  }

  /**
   * Gracefully shuts down all servers, rejects queued waiters, unlinks UDS socket, and invokes `onExit`.
   */
  async shutdown(reason = "shutdown", exitCode = 0): Promise<void> {
    if (this.stopping) {
      return;
    }
    this.logger.info(`Daemon shutting down (reason=${reason}, exitCode=${exitCode})`);
    this.stopping = true;

    this.clearTimers();

    // Notify connected windows before closing UDS
    this.broadcast({ type: "SHUTTING_DOWN", reason });

    // Reject any pending boot hold queue waiters
    this.rejectBootQueue(new TunnelUnavailableError(`Remote daemon shutting down: ${reason}`, 503));

    if (this.tunnelSession) {
      const s = this.tunnelSession;
      this.tunnelSession = null;
      // Force-destroy active tunnel session; `allTunnelSockets` below catches all pending/replaced ones too
      s.destroy();
    }

    this.pendingUnauthTunnelSockets.clear();
    for (const tunnelSock of this.allTunnelSockets) {
      if (!tunnelSock.destroyed) {
        tunnelSock.destroy();
      }
    }
    this.allTunnelSockets.clear();

    // H3: Destroy EVERY accepted UDS socket (including pre-HELLO and upgrade sockets)
    for (const sock of this.acceptedUdsSockets) {
      sock.end();
      sock.destroy();
    }
    this.acceptedUdsSockets.clear();
    for (const win of this.windows.values()) {
      win.socket.end();
      win.socket.destroy();
    }
    this.windows.clear();
    this.leaderWindowId = null;

    // M11: Stop accepting new connections first, drain active proxy sockets with bounded deadline.
    // Guard against Node's net.Server.close() unconditionally calling unlink(socketPath) on UDS:
    // if another daemon already replaced socketPath with a different inode, do NOT call udsServer.close().
    let socketReplacedByAnotherDaemon = false;
    try {
      if (this.ownedSocketIno !== null) {
        const currentIno = fs.lstatSync(this.socketPath).ino;
        if (currentIno !== this.ownedSocketIno) {
          socketReplacedByAnotherDaemon = true;
        }
      }
    } catch {
      // Ignore stat race / ENOENT
    }

    this.httpProxy.close();
    const proxyClosePromise = this.closeServer(this.proxyServer);
    const tunnelClosePromise = this.closeServer(this.tunnelServer);
    let udsClosePromise: Promise<void>;
    if (socketReplacedByAnotherDaemon && this.udsServer) {
      this.udsServer.removeAllListeners();
      this.udsServer.on("error", () => {
        // Ignore transient errors on retired UDS server
      });
      this.udsServer.unref();
      udsClosePromise = Promise.resolve();
    } else {
      udsClosePromise = this.closeServer(this.udsServer);
    }

    if (this.activeProxySockets.size > 0) {
      await this.waitForSocketsDrain(this.shutdownDrainTimeoutMs);
      for (const sock of this.activeProxySockets) {
        if (!sock.destroyed) {
          sock.destroy();
        }
      }
      this.activeProxySockets.clear();
    }

    await Promise.all([proxyClosePromise, tunnelClosePromise, udsClosePromise]);

    this.proxyServer = null;
    this.tunnelServer = null;
    this.udsServer = null;

    // M11: Unlink UDS socket ONLY if its inode still matches the socket THIS daemon created
    if (!socketReplacedByAnotherDaemon) {
      try {
        if (this.ownedSocketIno !== null) {
          const stat = fs.lstatSync(this.socketPath);
          if (!stat.isSymbolicLink() && stat.ino === this.ownedSocketIno) {
            fs.unlinkSync(this.socketPath);
          }
        }
      } catch {
        // Ignore unlink race / ENOENT
      }
    }
    this.ownedSocketIno = null;

    // M7(b): Gracefully await full FIFO log flush & close persistent async log FD before exit
    await this.logger.close();

    this.emit("shutdown", reason, exitCode);
    this.onExit?.(exitCode, reason);
  }

  private mergeRuntimeConfig(partial: Partial<RemoteRuntimeConfig>): void {
    if (partial.proxyAgentTerminal !== undefined) {
      this.config.proxyAgentTerminal = partial.proxyAgentTerminal;
    }
    if (partial.routingMode !== undefined) {
      const mode = normalizeRoutingMode(partial.routingMode);
      this.config.routingMode = mode;
      this.classifier.setRoutingMode(mode);
    }
    if (partial.logLevel !== undefined) {
      const level = normalizeLogLevel(partial.logLevel);
      this.config.logLevel = level;
      this.logger.setLevel(level);
    }
    if (
      partial.remoteIdleTimeoutMinutes !== undefined &&
      partial.remoteIdleTimeoutMinutes > 0
    ) {
      this.config.remoteIdleTimeoutMinutes = partial.remoteIdleTimeoutMinutes;
    }
    if (partial.bootQueueTimeoutMs !== undefined && partial.bootQueueTimeoutMs > 0) {
      this.config.bootQueueTimeoutMs = partial.bootQueueTimeoutMs;
    }
    if (partial.autoConfigureHttpProxy !== undefined) {
      this.config.autoConfigureHttpProxy = partial.autoConfigureHttpProxy;
    }
    if (partial.directDomains !== undefined) {
      this.config.directDomains = [...partial.directDomains];
    }
    if (partial.proxyDomains !== undefined) {
      this.config.proxyDomains = [...partial.proxyDomains];
    }
    if (partial.noProxy !== undefined) {
      this.config.noProxy = [...partial.noProxy];
    }
  }

  private startProxyServer(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const server = net.createServer({ allowHalfOpen: true });
      this.proxyServer = server;

      server.on("connection", (socket) => {
        this.handleProxyConnection(socket);
      });

      const onStartupError = (err: Error): void => {
        reject(err);
      };

      server.once("error", onStartupError);
      server.listen(this.actualProxyPort, this.bindHost, () => {
        server.off("error", onStartupError);
        const addr = server.address();
        if (typeof addr === "object" && addr !== null) {
          const prevPort = this.actualProxyPort;
          this.actualProxyPort = addr.port;
          this.config.remoteProxyPort = addr.port;
          if (!this.explicitSocketPath) {
            this.socketPath = getDaemonSocketPath(getEffectiveUid(), this.actualProxyPort);
          }
          if (!this.explicitLogFilePath && prevPort !== this.actualProxyPort) {
            this.logger.closeSync();
            this.logger = this.createLogger(
              getDaemonLogPath(getEffectiveUid(), this.actualProxyPort),
              this.config.logLevel ?? DEFAULT_LOG_LEVEL,
            );
          }
        }
        server.on("error", (err) => {
          this.logger.warn(`Proxy server transient error: ${err.message}`);
        });
        resolve();
      });
    });
  }

  private startTunnelServer(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const server = net.createServer({ allowHalfOpen: true });
      this.tunnelServer = server;

      server.on("connection", (socket) => {
        this.handleTunnelIncomingConnection(socket);
      });

      const onStartupError = (err: Error): void => {
        reject(err);
      };

      server.once("error", onStartupError);
      server.listen(this.actualTunnelPort, this.bindHost, () => {
        server.off("error", onStartupError);
        const addr = server.address();
        if (typeof addr === "object" && addr !== null) {
          this.actualTunnelPort = addr.port;
          this.config.tunnelPort = addr.port;
        }
        server.on("error", (err) => {
          this.logger.warn(`Tunnel server transient error: ${err.message}`);
        });
        resolve();
      });
    });
  }

  private startUdsServer(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const uid = getEffectiveUid();
      try {
        if (!this.explicitSocketPath) {
          ensurePrivateRuntimeDir(path.dirname(this.socketPath), uid);
        }
        const socketState = validateSecureSocketPath(this.socketPath, uid, { allowMissing: true });
        if (socketState === "valid-socket") {
          try {
            fs.unlinkSync(this.socketPath);
          } catch {
            // Ignore stale unlink race
          }
        }
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }

      const server = net.createServer();
      this.udsServer = server;

      server.on("connection", (socket) => {
        this.handleUdsClient(socket);
      });

      const onStartupError = (err: Error): void => {
        reject(err);
      };

      server.once("error", onStartupError);
      server.listen(this.socketPath, () => {
        server.off("error", onStartupError);
        try {
          fs.chmodSync(this.socketPath, 0o600);
        } catch {
          // Best-effort on non-POSIX filesystems
        }
        try {
          this.ownedSocketIno = fs.lstatSync(this.socketPath).ino;
        } catch {
          this.ownedSocketIno = null;
        }
        server.on("error", (err) => {
          this.logger.warn(`UDS server transient error: ${err.message}`);
        });
        resolve();
      });
    });
  }

  private formatRouteDecisionLog(detail: RouteDecisionDetail): string {
    let context: string;
    if (detail.classifierMode === "proc" && detail.pid !== undefined) {
      const exeName = detail.exe ? path.basename(detail.exe) : "?";
      context = `proc: pid=${detail.pid}, exe=${exeName}`;
    } else {
      context = `${detail.classifierMode}: ${detail.reason}`;
    }
    return `${detail.method} ${detail.host}:${detail.port} -> ${detail.route} (${context})`;
  }

  private handleProxyConnection(clientSocket: net.Socket, resumeAfterEmit = false): void {
    if (this.stopping) {
      clientSocket.destroy();
      return;
    }

    clientSocket.allowHalfOpen = true;
    this.activeProxySockets.add(clientSocket);
    clientSocket.once("close", () => {
      this.activeProxySockets.delete(clientSocket);
      this.notifyDrainResolversIfEmpty();
    });

    // Boundary 1: acceptSocket performs synchronous /proc classification BEFORE llhttp parses!
    this.httpProxy.acceptSocket(clientSocket, { resumeAfterEmit });
  }

  private acquireTunnel(isCoreIde: boolean, clientSocket: net.Socket): Promise<MuxSession> {
    if (
      this.tunnelSession !== null &&
      !this.tunnelSession.isClosed &&
      this.tunnelSession.isAuthenticated
    ) {
      return Promise.resolve(this.tunnelSession);
    }

    if (this.stopping) {
      return Promise.reject(new TunnelUnavailableError("Remote daemon is shutting down", 503));
    }

    // Standby 30s Grace Rule:
    // If all extension windows have been disconnected for > standbyGraceMs,
    // only hold IDE / agy core requests; non-IDE terminal requests fail fast with 503.
    if (
      this.windows.size === 0 &&
      this.allWindowsDisconnectedAt !== null &&
      Date.now() - this.allWindowsDisconnectedAt > this.standbyGraceMs &&
      !isCoreIde
    ) {
      this.logger.warn("Standby grace elapsed; rejecting non-IDE tunnel request fast (503)");
      return Promise.reject(
        new TunnelUnavailableError(
          "Reverse tunnel disconnected (standby grace elapsed); non-IDE request rejected",
          503,
        ),
      );
    }

    // H7: Bounded Boot Hold Queue with reserved slots for core IDE/agy requests
    const nonIdeCap = Math.max(0, this.maxBootQueueSize - this.coreIdeReservedSlots);
    if (!isCoreIde && this.bootQueue.size >= nonIdeCap) {
      this.logger.warn(
        `Boot Hold Queue non-IDE cap reached (queued=${this.bootQueue.size}, cap=${nonIdeCap}); rejecting non-IDE request (503)`,
      );
      return Promise.reject(
        new TunnelUnavailableError("Boot Hold Queue capacity reached for non-IDE requests", 503),
      );
    }
    if (this.bootQueue.size >= this.maxBootQueueSize) {
      this.logger.warn(
        `Boot Hold Queue full (queued=${this.bootQueue.size}, max=${this.maxBootQueueSize}); rejecting request (503)`,
      );
      return Promise.reject(new TunnelUnavailableError("Boot Hold Queue is full", 503));
    }

    // Boot Hold Queue: hold socket in memory up to bootQueueTimeoutMs (O(1) Set tracking)
    const timeoutMs = this.config.bootQueueTimeoutMs;
    return new Promise<MuxSession>((resolve, reject) => {
      const entry: BootQueueEntry = {
        resolve,
        reject,
        clientSocket,
        timer: setTimeout(() => {
          this.removeBootQueueEntry(entry);
          this.logger.warn(
            `Boot Hold Queue timed out after ${timeoutMs}ms (remaining=${this.bootQueue.size})`,
          );
          reject(
            new TunnelUnavailableError(
              `Timed out after ${timeoutMs}ms waiting for reverse tunnel in Boot Hold Queue`,
              503,
            ),
          );
          this.scheduleStatusBroadcast();
        }, timeoutMs),
        onClientClose: () => {
          this.removeBootQueueEntry(entry);
          reject(new TunnelUnavailableError("Client disconnected while waiting in Boot Hold Queue", 503));
          this.scheduleStatusBroadcast();
        },
      };

      entry.timer.unref?.();
      clientSocket.once("close", entry.onClientClose);
      this.bootQueue.add(entry);
      this.logger.info(
        `Enqueued request in Boot Hold Queue (queued=${this.bootQueue.size}, isCoreIde=${isCoreIde})`,
      );
      this.scheduleStatusBroadcast();
    });
  }

  private removeBootQueueEntry(entry: BootQueueEntry): void {
    clearTimeout(entry.timer);
    entry.clientSocket.off("close", entry.onClientClose);
    this.bootQueue.delete(entry);
  }

  private flushBootQueue(session: MuxSession): void {
    if (this.bootQueue.size === 0) {
      return;
    }
    const entries = [...this.bootQueue];
    this.bootQueue.clear();
    this.logger.info(
      `Flushing ${entries.length} request(s) from Boot Hold Queue in batches of ${this.bootQueueFlushBatchSize}`,
    );

    // Clear timers/listeners immediately while releasing connections in bounded setImmediate waves (H7)
    for (const entry of entries) {
      clearTimeout(entry.timer);
      entry.clientSocket.off("close", entry.onClientClose);
    }

    let offset = 0;
    const releaseBatch = (): void => {
      const end = Math.min(offset + this.bootQueueFlushBatchSize, entries.length);
      for (; offset < end; offset += 1) {
        const entry = entries[offset];
        if (!entry) continue;
        if (this.stopping || session.isClosed) {
          entry.reject(new TunnelUnavailableError("Reverse tunnel closed while flushing queue", 503));
        } else if (entry.clientSocket.destroyed) {
          entry.reject(new TunnelUnavailableError("Client closed before tunnel became ready", 503));
        } else {
          entry.resolve(session);
        }
      }
      if (offset < entries.length) {
        setImmediate(releaseBatch);
      }
    };

    releaseBatch();
  }

  private rejectBootQueue(err: Error): void {
    if (this.bootQueue.size === 0) {
      return;
    }
    const entries = [...this.bootQueue];
    this.bootQueue.clear();
    for (const entry of entries) {
      clearTimeout(entry.timer);
      entry.clientSocket.off("close", entry.onClientClose);
      entry.reject(err);
    }
  }

  private handleTunnelIncomingConnection(socket: net.Socket): void {
    if (this.stopping) {
      socket.destroy();
      return;
    }

    // Practical Tip #3: Multi-tenant host protection — cap concurrent unauthenticated tunnel sockets
    if (this.pendingUnauthTunnelSockets.size >= this.maxPendingUnauthTunnelConnections) {
      const now = Date.now();
      if (now - this.lastUnauthCapWarnAt >= 5_000) {
        this.lastUnauthCapWarnAt = now;
        this.logger.warn(
          `Rejected incoming tunnel connection: unauthenticated connection cap (${this.maxPendingUnauthTunnelConnections}) reached`,
        );
      }
      socket.destroy();
      return;
    }

    this.allTunnelSockets.add(socket);
    this.pendingUnauthTunnelSockets.add(socket);
    const removePendingUnauth = (): void => {
      this.pendingUnauthTunnelSockets.delete(socket);
    };
    socket.once("close", () => {
      removePendingUnauth();
      this.allTunnelSockets.delete(socket);
      this.notifyDrainResolversIfEmpty();
    });

    const session = new MuxSession(socket, {
      role: "server",
      pingIntervalMs: this.pingIntervalMs,
      pingTimeoutMs: this.pingTimeoutMs,
    });

    // Attach error listener so failed auth/socket errors never throw uncaught
    session.on("error", (err) => {
      if (this.tunnelSession === session) {
        this.logger.warn(`Active tunnel session error: ${err.message}`);
      }
    });

    void session
      .authenticateServer((token) => {
        return this.activeToken !== null && verifyAuthToken(this.activeToken, token);
      }, this.authTimeoutMs)
      .then(
        () => {
          removePendingUnauth();
          if (this.stopping || session.isClosed) {
            session.close();
            return;
          }

          // Replace any older tunnel session cleanly without triggering failover
          const previous = this.tunnelSession;
          this.tunnelSession = session;
          if (previous && previous !== session) {
            previous.close();
          }

          this.tunnelState = "connected";
          this.lastTunnelConnectedAt = Date.now();
          this.lastTunnelError = null;
          this.cancelIdleTimer();

          this.logger.info(
            `Reverse tunnel authenticated and connected (leader=${this.leaderWindowId ?? "none"}, remote=${socket.remoteAddress ?? "?"}:${socket.remotePort ?? "?"})`,
          );

          session.on("rtt", (rttMs) => {
            if (this.tunnelSession === session) {
              this.tunnelRttMs = rttMs;
              this.scheduleStatusBroadcast();
            }
          });

          session.once("close", () => {
            this.handleActiveTunnelDrop(session, "Tunnel connection closed");
          });

          this.flushBootQueue(session);
          this.emit("tunnelConnected", session);
          this.broadcastStatusNow();
        },
        (err: unknown) => {
          removePendingUnauth();
          const message = err instanceof Error ? err.message : String(err);
          this.logger.warn(`Rejected incoming tunnel connection: ${message}`);
          if (this.tunnelSession === null) {
            this.lastTunnelError = message;
          }
          session.destroy();
        },
      );
  }

  private handleActiveTunnelDrop(session: MuxSession, reason: string): void {
    if (this.tunnelSession !== session) {
      return;
    }
    this.tunnelSession = null;
    this.tunnelRttMs = null;
    this.lastTunnelError = reason;

    if (this.stopping) {
      this.tunnelState = "disconnected";
      return;
    }

    this.logger.warn(`Active reverse tunnel dropped: ${reason}`);
    this.emit("tunnelDisconnected", reason);

    if (this.windows.size === 0) {
      this.tunnelState = "disconnected";
      this.reconcileIdleTimer();
      return;
    }

    // Keep proxyServer listening (new tunnel-bound requests enter Boot Hold Queue)
    this.tunnelState = "reconnecting";

    // Broadcast TUNNEL_LOST to all connected windows
    this.broadcast({
      type: "TUNNEL_LOST",
      reason,
      timestamp: Date.now(),
    });

    // If there is a standby window, immediately (<1ms) promote next standby with a fresh token;
    // if only the current leader remains, issue a fresh token so it reconnects immediately.
    const nextStandby = this.findNextStandbyWindow(this.leaderWindowId);
    if (nextStandby) {
      this.electLeader(nextStandby.windowId, "tunnel-lost-failover");
    } else if (this.leaderWindowId !== null && this.windows.has(this.leaderWindowId)) {
      this.electLeader(this.leaderWindowId, "tunnel-lost-reconnect");
    }

    this.broadcastStatusNow();
  }

  private handleUdsClient(socket: net.Socket): void {
    this.acceptedUdsSockets.add(socket);
    let registeredWindowId: string | null = null;

    const framer = new NdjsonFramer({
      onMessage: (raw) => {
        if (!isRecord(raw) || typeof raw["type"] !== "string") {
          sendNdjson(socket, {
            type: "ERROR",
            code: "INVALID_MESSAGE",
            message: "IPC message must be a JSON object with a string type",
          } satisfies DaemonToRemoteExtMessage);
          return;
        }
        const msg = raw as RemoteExtToDaemonMessage;
        if (msg.type === "HELLO") {
          registeredWindowId = msg.windowId;
        }
        this.handleUdsMessage(socket, msg);
      },
      onError: (err) => {
        this.logger.warn(`Malformed UDS NDJSON frame: ${err.message}`);
        sendNdjson(socket, {
          type: "ERROR",
          code: "MALFORMED_NDJSON",
          message: err.message,
        } satisfies DaemonToRemoteExtMessage);
      },
    });

    socket.on("data", (chunk: Buffer) => {
      framer.push(chunk);
    });

    socket.on("error", () => {
      // Handled by close
    });

    socket.on("close", () => {
      this.acceptedUdsSockets.delete(socket);
      if (registeredWindowId !== null) {
        this.handleWindowDisconnected(registeredWindowId, socket);
      }
    });
  }

  private handleUdsMessage(socket: net.Socket, msg: RemoteExtToDaemonMessage): void {
    switch (msg.type) {
      case "HELLO":
        this.handleWindowHello(socket, msg);
        break;

      case "UPDATE_CONFIG": {
        const snapshot = this.updateConfig(msg.config);
        if (msg.requestId) {
          sendNdjson(socket, {
            type: "STATUS_UPDATE",
            requestId: msg.requestId,
            status: snapshot,
          } satisfies DaemonToRemoteExtMessage);
        }
        break;
      }

      case "CLAIM_LEADER": {
        const win = this.windows.get(msg.windowId);
        if (!win) {
          sendNdjson(socket, {
            type: "ERROR",
            requestId: msg.requestId,
            code: "UNKNOWN_WINDOW",
            message: `Window ${msg.windowId} is not registered`,
          } satisfies DaemonToRemoteExtMessage);
          return;
        }
        if (msg.force || this.leaderWindowId === null || this.leaderWindowId === msg.windowId) {
          this.electLeader(msg.windowId, "claimed", msg.requestId);
        } else {
          sendNdjson(socket, {
            type: "ROLE_ASSIGNED",
            requestId: msg.requestId,
            role: "standby",
            leaderWindowId: this.leaderWindowId,
            reason: "already-has-leader",
          } satisfies DaemonToRemoteExtMessage);
        }
        break;
      }

      case "RELEASE_LEADER": {
        if (this.leaderWindowId === msg.windowId) {
          const next = this.findNextStandbyWindow(msg.windowId);
          if (next) {
            this.electLeader(next.windowId, "leader-released", msg.requestId);
          } else {
            this.leaderWindowId = null;
            this.emit("leaderChanged", null);
            sendNdjson(socket, {
              type: "ROLE_ASSIGNED",
              requestId: msg.requestId,
              role: "standby",
              leaderWindowId: null,
              reason: "leader-released",
            } satisfies DaemonToRemoteExtMessage);
          }
          this.broadcastStatusNow();
        }
        break;
      }

      case "GET_STATUS": {
        sendNdjson(socket, {
          type: "STATUS_UPDATE",
          requestId: msg.requestId,
          status: this.getStatusSnapshot({ includeRecentLogs: true }),
        } satisfies DaemonToRemoteExtMessage);
        break;
      }

      case "RUN_DIAGNOSTICS": {
        sendNdjson(socket, {
          type: "DIAGNOSTICS_RESULT",
          requestId: msg.requestId,
          result: this.runDiagnostics(),
        } satisfies DaemonToRemoteExtMessage);
        break;
      }

      case "SUBSCRIBE_STATS": {
        // M4: Track stats subscription per verified registered window (ignore unregistered/mismatched sockets)
        const win = this.windows.get(msg.windowId);
        if (!win || win.socket !== socket) {
          return;
        }
        win.statsSubscribed = msg.enabled;
        if (msg.enabled) {
          sendNdjson(socket, {
            type: "STATUS_UPDATE",
            status: this.getStatusSnapshot(),
          } satisfies DaemonToRemoteExtMessage);
        }
        break;
      }

      case "HEARTBEAT": {
        const win = this.windows.get(msg.windowId);
        if (win) {
          win.lastHeartbeatAt = Date.now();
        }
        break;
      }

      case "SHUTDOWN": {
        // Finding #3: Atomic sole-window shutdown check so one window can never kill a shared daemon
        if (msg.onlyIfSoleWindowId !== undefined) {
          let otherWindowActive = false;
          for (const winId of this.windows.keys()) {
            if (winId !== msg.onlyIfSoleWindowId) {
              otherWindowActive = true;
              break;
            }
          }
          if (otherWindowActive) {
            this.logger.info(
              `Rejected sole-window SHUTDOWN from ${msg.onlyIfSoleWindowId} (${this.windows.size} active windows, reason=${msg.reason ?? "-"})`,
            );
            sendNdjson(socket, {
              type: "SHUTDOWN_RESULT",
              requestId: msg.requestId,
              accepted: false,
              activeWindows: this.windows.size,
              reason: "other-windows-active",
            } satisfies DaemonToRemoteExtMessage);
            return;
          }
          sendNdjson(socket, {
            type: "SHUTDOWN_RESULT",
            requestId: msg.requestId,
            accepted: true,
            activeWindows: this.windows.size,
          } satisfies DaemonToRemoteExtMessage);
        } else if (msg.requestId) {
          sendNdjson(socket, {
            type: "SHUTDOWN_RESULT",
            requestId: msg.requestId,
            accepted: true,
            activeWindows: this.windows.size,
          } satisfies DaemonToRemoteExtMessage);
        }
        void this.shutdown(msg.reason ?? "requested-by-extension", 0);
        break;
      }
    }
  }

  private handleWindowHello(socket: net.Socket, msg: RemoteHelloMessage): void {
    // Upgrade safety (H3 / M5): check protocol/semver upgrade against already-known daemonExtensionVersion;
    // NEVER mutate daemonExtensionVersion before port-mismatch validation!
    if (msg.protocolVersion > PROTOCOL_VERSION) {
      this.logger.info(
        `Newer protocolVersion ${msg.protocolVersion} > ${PROTOCOL_VERSION} detected; stepping aside`,
      );
      sendNdjson(socket, {
        type: "SHUTTING_DOWN",
        reason: "protocol-upgrade",
      } satisfies DaemonToRemoteExtMessage);
      socket.end();
      void this.shutdown("protocol-upgrade", 0);
      return;
    }
    if (msg.extensionVersion && this.daemonExtensionVersion !== null) {
      const currentVer = parseSemver(this.daemonExtensionVersion);
      const incomingVer = parseSemver(msg.extensionVersion);
      if (currentVer && incomingVer && compareSemver(incomingVer, currentVer) > 0) {
        this.logger.info(
          `Newer extensionVersion ${msg.extensionVersion} > ${this.daemonExtensionVersion} detected; stepping aside`,
        );
        sendNdjson(socket, {
          type: "SHUTTING_DOWN",
          reason: "extension-upgrade",
        } satisfies DaemonToRemoteExtMessage);
        socket.end();
        void this.shutdown("extension-upgrade", 0);
        return;
      }
    }

    // H3: Reject port-mismatched HELLO BEFORE mutating windows, anchors, timers, config, version, or Leader!
    if (
      (msg.expectedProxyPort !== undefined && msg.expectedProxyPort !== this.actualProxyPort) ||
      (msg.expectedTunnelPort !== undefined && msg.expectedTunnelPort !== this.actualTunnelPort)
    ) {
      this.logger.warn(
        `Rejected HELLO port mismatch from ${msg.windowId} (expected=${msg.expectedProxyPort ?? "*"}/${msg.expectedTunnelPort ?? "*"}, actual=${this.actualProxyPort}/${this.actualTunnelPort}); zero daemon state mutated`,
      );
      sendNdjson(socket, {
        type: "WELCOME",
        requestId: msg.requestId,
        daemonPid: process.pid,
        protocolVersion: PROTOCOL_VERSION,
        role: "standby",
        tokenHex: "",
        tunnelPort: this.actualTunnelPort,
        proxyPort: this.actualProxyPort,
        status: this.getStatusSnapshot(),
      } satisfies DaemonToRemoteExtMessage);
      return;
    }

    if (this.daemonExtensionVersion === null && msg.extensionVersion) {
      this.daemonExtensionVersion = msg.extensionVersion;
    }

    const now = Date.now();
    const existing = this.windows.get(msg.windowId);
    if (existing && existing.socket !== socket) {
      existing.socket.destroy();
    }

    const client: WindowClient = {
      windowId: msg.windowId,
      socket,
      pid: msg.pid,
      ppid: msg.ppid,
      execPath: msg.execPath,
      extensionPath: msg.extensionPath,
      extensionVersion: msg.extensionVersion,
      protocolVersion: msg.protocolVersion,
      connectedAt: now,
      lastHeartbeatAt: now,
      statsSubscribed: false,
    };
    this.windows.set(msg.windowId, client);

    if (msg.extensionPath) {
      this.knownExtensionPaths.add(msg.extensionPath);
    }

    this.classifier.unregisterAnchor("__early_boot__");
    this.classifier.registerAnchor({
      windowId: msg.windowId,
      pid: msg.pid,
      ppid: msg.ppid,
      execPath: msg.execPath,
    });

    this.allWindowsDisconnectedAt = null;
    this.cancelIdleTimer();

    // Apply initial config from first window (or explicit config payload)
    if (msg.config) {
      this.mergeRuntimeConfig(msg.config);
    }

    // Leader / Standby election
    let role: "leader" | "standby";
    let tokenHex = "";
    if (this.leaderWindowId === null || this.leaderWindowId === msg.windowId) {
      this.leaderWindowId = msg.windowId;
      role = "leader";
      tokenHex = this.issueFreshAuthToken();
      if (this.tunnelState === "disconnected") {
        this.tunnelState = "connecting";
      }
      this.emit("leaderChanged", this.leaderWindowId);
    } else {
      role = "standby";
    }

    this.logger.info(
      `UDS window connected (windowId=${msg.windowId}, pid=${msg.pid}, role=${role}, windows=${this.windows.size})`,
    );

    const status = this.getStatusSnapshot();
    sendNdjson(socket, {
      type: "WELCOME",
      requestId: msg.requestId,
      daemonPid: process.pid,
      protocolVersion: PROTOCOL_VERSION,
      role,
      tokenHex,
      tunnelPort: this.actualTunnelPort,
      proxyPort: this.actualProxyPort,
      status,
    } satisfies DaemonToRemoteExtMessage);

    // Notify other windows of updated window count / status
    for (const [winId, win] of this.windows) {
      if (winId !== msg.windowId) {
        sendNdjson(win.socket, {
          type: "STATUS_UPDATE",
          status,
        } satisfies DaemonToRemoteExtMessage);
      }
    }
  }

  private handleWindowDisconnected(windowId: string, socket: net.Socket): void {
    const current = this.windows.get(windowId);
    if (!current || current.socket !== socket) {
      return;
    }

    this.windows.delete(windowId);
    this.classifier.unregisterAnchor(windowId);

    const wasLeader = this.leaderWindowId === windowId;
    this.logger.info(
      `UDS window disconnected (windowId=${windowId}, wasLeader=${wasLeader}, remaining=${this.windows.size})`,
    );

    if (wasLeader) {
      // Tear down tunnel owned by departed leader; keep proxyServer listening -> Boot Hold Queue!
      if (this.tunnelSession) {
        const oldSession = this.tunnelSession;
        this.tunnelSession = null;
        this.tunnelRttMs = null;
        oldSession.close();
      }

      const nextStandby = this.findNextStandbyWindow(windowId);
      if (nextStandby) {
        // Millisecond failover (<1ms): immediately promote next standby with fresh token
        this.tunnelState = "reconnecting";
        this.electLeader(nextStandby.windowId, "leader-disconnected-failover");
      } else {
        this.leaderWindowId = null;
        this.activeToken = null;
        this.activeTokenHex = "";
        this.tunnelState = "disconnected";
        this.emit("leaderChanged", null);
      }
    }

    if (this.windows.size === 0) {
      this.allWindowsDisconnectedAt = Date.now();
      this.reconcileIdleTimer();
    } else {
      this.broadcastStatusNow();
    }
  }

  private findNextStandbyWindow(excludeWindowId: string | null): WindowClient | null {
    for (const [id, win] of this.windows) {
      if (id !== excludeWindowId && !win.socket.destroyed && win.socket.writable) {
        return win;
      }
    }
    return null;
  }

  private electLeader(newLeaderId: string, reason: string, requestId?: string): void {
    const target = this.windows.get(newLeaderId);
    if (!target) {
      return;
    }

    const previousLeaderId = this.leaderWindowId;
    this.leaderWindowId = newLeaderId;
    const tokenHex = this.issueFreshAuthToken();

    this.logger.info(
      `Leader elected (leader=${newLeaderId}, previous=${previousLeaderId ?? "none"}, reason=${reason})`,
    );

    if (previousLeaderId !== newLeaderId) {
      this.emit("leaderChanged", newLeaderId);
    }

    for (const [id, win] of this.windows) {
      if (id === newLeaderId) {
        sendNdjson(win.socket, {
          type: "ROLE_ASSIGNED",
          requestId,
          role: "leader",
          leaderWindowId: newLeaderId,
          tokenHex,
          reason,
        } satisfies DaemonToRemoteExtMessage);
      } else {
        sendNdjson(win.socket, {
          type: "ROLE_ASSIGNED",
          role: "standby",
          leaderWindowId: newLeaderId,
          reason,
        } satisfies DaemonToRemoteExtMessage);
      }
    }
  }

  private recordConnectionStart(bucket: TrafficBucketKey): void {
    this.traffic[bucket].activeConnections += 1;
    this.traffic[bucket].totalConnections += 1;
    this.scheduleTrafficBroadcast();
  }

  private recordConnectionEnd(bucket: TrafficBucketKey): void {
    if (this.traffic[bucket].activeConnections > 0) {
      this.traffic[bucket].activeConnections -= 1;
    }
    this.scheduleTrafficBroadcast();
  }

  private recordBytesUp(bucket: TrafficBucketKey, bytes: number): void {
    this.traffic[bucket].bytesUp += bytes;
    this.scheduleTrafficBroadcast();
  }

  private recordBytesDown(bucket: TrafficBucketKey, bytes: number): void {
    this.traffic[bucket].bytesDown += bytes;
    this.scheduleTrafficBroadcast();
  }

  private broadcast(msg: DaemonToRemoteExtMessage): void {
    for (const win of this.windows.values()) {
      sendNdjson(win.socket, msg);
    }
  }

  private broadcastStatusNow(): void {
    if (this.statusBroadcastTimer !== null) {
      clearTimeout(this.statusBroadcastTimer);
      this.statusBroadcastTimer = null;
    }
    if (this.trafficBroadcastTimer !== null) {
      clearTimeout(this.trafficBroadcastTimer);
      this.trafficBroadcastTimer = null;
    }
    if (this.windows.size === 0) {
      return;
    }
    this.broadcast({
      type: "STATUS_UPDATE",
      status: this.getStatusSnapshot(),
    });
  }

  private scheduleStatusBroadcast(): void {
    if (this.windows.size === 0 || this.statusBroadcastTimer !== null || this.stopping) {
      return;
    }
    this.statusBroadcastTimer = setTimeout(() => {
      this.statusBroadcastTimer = null;
      if (this.windows.size > 0 && !this.stopping) {
        this.broadcast({
          type: "STATUS_UPDATE",
          status: this.getStatusSnapshot(),
        });
      }
    }, 250);
    this.statusBroadcastTimer.unref?.();
  }

  private hasStatsSubscriber(): boolean {
    for (const win of this.windows.values()) {
      if (win.statsSubscribed) {
        return true;
      }
    }
    return false;
  }

  private scheduleTrafficBroadcast(): void {
    if (
      !this.hasStatsSubscriber() ||
      this.trafficBroadcastTimer !== null ||
      this.stopping
    ) {
      return;
    }
    this.trafficBroadcastTimer = setTimeout(() => {
      this.trafficBroadcastTimer = null;
      if (this.stopping || !this.hasStatsSubscriber()) {
        return;
      }
      const msg: DaemonToRemoteExtMessage = {
        type: "STATUS_UPDATE",
        status: this.getStatusSnapshot(),
      };
      for (const win of this.windows.values()) {
        if (win.statsSubscribed) {
          sendNdjson(win.socket, msg);
        }
      }
    }, 250);
    this.trafficBroadcastTimer.unref?.();
  }

  private getEffectiveIdleTimeoutMs(): number {
    if (this.idleTimeoutMsOverride !== undefined) {
      return this.idleTimeoutMsOverride;
    }
    return this.config.remoteIdleTimeoutMinutes * 60_000;
  }

  private reconcileIdleTimer(): void {
    this.cancelIdleTimer();
    if (this.stopping) {
      return;
    }
    if (this.windows.size === 0 && this.tunnelSession === null) {
      const timeoutMs = this.getEffectiveIdleTimeoutMs();
      if (timeoutMs > 0) {
        this.idleTimer = setTimeout(() => {
          this.idleTimer = null;
          if (this.windows.size === 0 && this.tunnelSession === null && !this.stopping) {
            void this.shutdown("idle-timeout", 0);
          }
        }, timeoutMs);
        this.idleTimer.unref?.();
      }
    }
  }

  private cancelIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private startUninstallMonitor(): void {
    if (this.uninstallCheckIntervalMs <= 0) {
      return;
    }
    this.uninstallTimer = setInterval(() => {
      if (this.stopping || this.knownExtensionPaths.size === 0) {
        return;
      }
      let anyExists = false;
      for (const extPath of this.knownExtensionPaths) {
        try {
          if (fs.existsSync(extPath)) {
            anyExists = true;
            break;
          }
        } catch {
          // Treat unreadable path as missing
        }
      }
      if (!anyExists) {
        void this.shutdown("extension-uninstalled", 0);
      }
    }, this.uninstallCheckIntervalMs);
    this.uninstallTimer.unref?.();
  }

  private clearTimers(): void {
    this.cancelIdleTimer();
    if (this.uninstallTimer !== null) {
      clearInterval(this.uninstallTimer);
      this.uninstallTimer = null;
    }
    if (this.statusBroadcastTimer !== null) {
      clearTimeout(this.statusBroadcastTimer);
      this.statusBroadcastTimer = null;
    }
    if (this.trafficBroadcastTimer !== null) {
      clearTimeout(this.trafficBroadcastTimer);
      this.trafficBroadcastTimer = null;
    }
  }

  private notifyDrainResolversIfEmpty(): void {
    if (
      this.activeProxySockets.size === 0 &&
      this.allTunnelSockets.size === 0 &&
      this.proxyDrainResolvers.length > 0
    ) {
      const resolvers = this.proxyDrainResolvers;
      this.proxyDrainResolvers = [];
      for (const resolve of resolvers) {
        resolve();
      }
    }
  }

  private waitForSocketsDrain(timeoutMs: number): Promise<void> {
    if (
      (this.activeProxySockets.size === 0 && this.allTunnelSockets.size === 0) ||
      timeoutMs <= 0
    ) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      timer.unref?.();
      this.proxyDrainResolvers.push(done);
    });
  }

  private closeServer(server: net.Server | null): Promise<void> {
    if (!server) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      try {
        server.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }
}

// ============================================================================
// Standalone / Forked Detached Daemon CLI Entrypoint
// ============================================================================

interface ParsedDaemonCliArgs {
  daemonMode: boolean;
  takeoverMode: boolean;
  remoteProxyPort?: number;
  tunnelPort?: number;
  bindHost?: string;
  socketPath?: string;
  extensionVersion?: string;
}

function parseDaemonCliArgs(argv: readonly string[]): ParsedDaemonCliArgs {
  const result: ParsedDaemonCliArgs = {
    daemonMode: argv.includes("--daemon") || argv.includes("--takeover"),
    takeoverMode: argv.includes("--takeover"),
  };

  const readOpt = (flag: string): string | undefined => {
    const idx = argv.indexOf(flag);
    if (idx !== -1 && idx + 1 < argv.length) {
      return argv[idx + 1];
    }
    return undefined;
  };

  const proxyPortRaw = readOpt("--proxy-port");
  if (proxyPortRaw !== undefined && /^\d+$/.test(proxyPortRaw)) {
    result.remoteProxyPort = Number(proxyPortRaw);
  }
  const tunnelPortRaw = readOpt("--tunnel-port");
  if (tunnelPortRaw !== undefined && /^\d+$/.test(tunnelPortRaw)) {
    result.tunnelPort = Number(tunnelPortRaw);
  }
  const bindHost = readOpt("--bind-host");
  if (bindHost !== undefined) {
    result.bindHost = bindHost;
  }
  const socketPath = readOpt("--socket-path");
  if (socketPath !== undefined) {
    result.socketPath = socketPath;
  }
  const extensionVersion = readOpt("--extension-version");
  if (extensionVersion !== undefined) {
    result.extensionVersion = extensionVersion;
  }

  return result;
}

function sendParentTakeoverMsg(msg: WorkerToParentTakeoverMessage): void {
  if (typeof process.send === "function") {
    process.send(msg);
  }
}

async function runDaemonCli(cliArgs: ParsedDaemonCliArgs): Promise<void> {
  // L2: Validate production CLI ports (keep programmatic RemoteProxyDaemon({ port: 0 }) valid for tests)
  const effectiveProxyPort = cliArgs.remoteProxyPort ?? DEFAULT_REMOTE_PROXY_PORT;
  const effectiveTunnelPort = cliArgs.tunnelPort ?? DEFAULT_TUNNEL_PORT;
  const portValidationErr = validateRemotePorts(effectiveProxyPort, effectiveTunnelPort);
  if (portValidationErr) {
    throw new Error(portValidationErr);
  }

  const daemon = new RemoteProxyDaemon({
    remoteProxyPort: cliArgs.remoteProxyPort,
    tunnelPort: cliArgs.tunnelPort,
    bindHost: cliArgs.bindHost,
    socketPath: cliArgs.socketPath,
    extensionVersion: cliArgs.extensionVersion,
    onExit: (code) => {
      process.exit(code);
    },
  });

  const handleSignal = (signal: string): void => {
    void daemon.shutdown(`signal:${signal}`, 0);
  };
  process.on("SIGTERM", () => handleSignal("SIGTERM"));
  process.on("SIGINT", () => handleSignal("SIGINT"));
  process.on("uncaughtException", (err: Error) => {
    const message = err.stack ?? err.message;
    sendParentTakeoverMsg({ type: "WORKER_ERROR", message: `uncaughtException: ${message}` });
    void daemon.shutdown(`uncaughtException:${err.message}`, 1).finally(() => {
      daemon.flushLogsSync();
      process.exit(1);
    });
  });
  process.on("unhandledRejection", (reason: unknown) => {
    const message = reason instanceof Error ? (reason.stack ?? reason.message) : String(reason);
    void daemon.flushLogs();
    sendParentTakeoverMsg({ type: "WORKER_ERROR", message: `unhandledRejection: ${message}` });
  });

  if (!cliArgs.takeoverMode || typeof process.send !== "function") {
    await daemon.start();
    return;
  }

  // SCM_RIGHTS Takeover Mode:
  // Wait for TAKEOVER_SERVER + TAKEOVER_SOCKET(s) + TAKEOVER_COMPLETE from parent.
  let adoptedSockets = 0;
  let startedTunnelAndUds = false;
  let startPromise: Promise<void> | null = null;
  const bufferedBeforeServer: net.Socket[] = [];

  const onParentMessage = (rawMsg: unknown, handle?: net.Server | net.Socket): void => {
    if (!isRecord(rawMsg) || typeof rawMsg["type"] !== "string") {
      return;
    }

    const msgType = rawMsg["type"];

    if (msgType === "TAKEOVER_SERVER") {
      const serverMsg = rawMsg as unknown as TakeoverServerIpcMessage;
      daemon.applyTakeoverOptions(serverMsg);

      if (handle && handle instanceof net.Server) {
        daemon.adoptTakeoverServer(handle);
      }

      startPromise = daemon
        .start({ skipProxyListen: true })
        .then(() => {
          startedTunnelAndUds = true;
          for (const sock of bufferedBeforeServer.splice(0, bufferedBeforeServer.length)) {
            daemon.adoptTakeoverSocket(sock);
            adoptedSockets += 1;
          }
        })
        .catch((err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          sendParentTakeoverMsg({ type: "WORKER_ERROR", message });
          process.exit(1);
        });
      return;
    }

    if (msgType === "TAKEOVER_SOCKET") {
      if (handle && handle instanceof net.Socket) {
        if (startedTunnelAndUds) {
          daemon.adoptTakeoverSocket(handle);
          adoptedSockets += 1;
        } else {
          bufferedBeforeServer.push(handle);
        }
      }
      return;
    }

    if (msgType === "TAKEOVER_COMPLETE") {
      const waitReady = startPromise ?? Promise.resolve();
      void waitReady.then(() => {
        process.off("message", onParentMessage);
        sendParentTakeoverMsg({
          type: "TAKEOVER_ACK",
          pid: process.pid,
          adoptedSockets,
        });
      });
    }
  };

  process.on("message", onParentMessage);
  sendParentTakeoverMsg({ type: "WORKER_READY_FOR_TAKEOVER", pid: process.pid });
}

const cliArgs = parseDaemonCliArgs(process.argv);
if (cliArgs.daemonMode) {
  void runDaemonCli(cliArgs).catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    sendParentTakeoverMsg({ type: "WORKER_ERROR", message });
    process.exit(1);
  });
}
