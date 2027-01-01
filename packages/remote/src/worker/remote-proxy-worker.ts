import { EventEmitter } from "node:events";
import net from "node:net";
import path from "node:path";
import {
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
  normalizeLogLevel,
  normalizeRoutingMode,
  tokenToHex,
  validateRemotePorts,
  verifyAuthToken,
} from "@antigravity-tether/shared";
import type {
  DaemonStatusSnapshot,
  LogLevel,
  MuxSession,
  RemoteDiagnosticsResult,
  RemoteRuntimeConfig,
} from "@antigravity-tether/shared";
import type {
  TakeoverServerIpcMessage,
  WorkerToParentTakeoverMessage,
} from "../early-bind.ts";
import {
  BootHoldQueue,
  DEFAULT_BOOT_QUEUE_FLUSH_BATCH_SIZE,
  DEFAULT_CORE_IDE_RESERVED_SLOTS,
  DEFAULT_MAX_BOOT_QUEUE_SIZE,
} from "./boot-queue.ts";
import { buildRemoteDiagnostics } from "./daemon-diagnostics.ts";
import {
  closeServerGracefully,
  isUdsSocketReplaced,
  listenTcpServer,
  listenUdsServer,
  unlinkOwnedUdsSocket,
} from "./daemon-listeners.ts";
import {
  createHttpProxyServer,
  TunnelUnavailableError,
} from "./http-proxy.ts";
import type { HttpProxyBridge, RouteDecisionDetail } from "./http-proxy.ts";
import { DaemonLogger, DEFAULT_DAEMON_LOG_MAX_BYTES } from "./logger.ts";
import { ProcClassifier } from "./proc-classifier.ts";
import type { ProcClassifierOptions } from "./proc-classifier.ts";
import { TrafficStatsTracker } from "./traffic-stats.ts";
import {
  DEFAULT_MAX_PENDING_UNAUTH_TUNNEL_CONNECTIONS,
  TunnelManager,
} from "./tunnel-manager.ts";
import { UdsProtocolHandler } from "./uds-protocol-handler.ts";
import { WindowRegistry } from "./window-registry.ts";

export {
  DEFAULT_BOOT_QUEUE_FLUSH_BATCH_SIZE,
  DEFAULT_CORE_IDE_RESERVED_SLOTS,
  DEFAULT_MAX_BOOT_QUEUE_SIZE,
  DEFAULT_MAX_PENDING_UNAUTH_TUNNEL_CONNECTIONS,
};

declare const __ANTIGRAVITY_TETHER_VERSION__: string | undefined;

export const DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS = 1_500;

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
  private readonly shutdownDrainTimeoutMs: number;
  private idleTimeoutMsOverride: number | undefined;
  private readonly uninstallCheckIntervalMs: number;
  private readonly onExit?: (code: number, reason: string) => void;

  private readonly classifier: ProcClassifier;
  private readonly httpProxy: HttpProxyBridge;
  private readonly trafficStats: TrafficStatsTracker;
  private readonly windowRegistry: WindowRegistry;
  private readonly bootQueue: BootHoldQueue;
  private readonly tunnelManager: TunnelManager;
  private readonly udsHandler: UdsProtocolHandler;
  private logger: DaemonLogger;
  private config: RemoteRuntimeConfig;
  private readonly startedAt = Date.now();

  private proxyServer: net.Server | null = null;
  private tunnelServer: net.Server | null = null;
  private udsServer: net.Server | null = null;
  private ownedSocketIno: number | null = null;

  private actualProxyPort: number;
  private actualTunnelPort: number;

  private readonly activeProxySockets = new Set<net.Socket>();
  private daemonExtensionVersion: string | null;

  private activeToken: Buffer | null = null;
  private activeTokenHex = "";

  private proxyDrainResolvers: Array<() => void> = [];
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private uninstallTimer: ReturnType<typeof setInterval> | null = null;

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
    this.shutdownDrainTimeoutMs = Math.max(
      0,
      options.shutdownDrainTimeoutMs ?? DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS,
    );
    this.idleTimeoutMsOverride = options.idleTimeoutMs;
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

    this.windowRegistry = new WindowRegistry({
      getLogger: () => this.logger,
      getStatusSnapshot: () => this.getStatusSnapshot(),
      isStopping: () => this.stopping,
      issueAuthToken: () => this.issueFreshAuthToken(),
      onLeaderChanged: (leaderWindowId) => {
        this.emit("leaderChanged", leaderWindowId);
      },
    });

    this.trafficStats = new TrafficStatsTracker(() => {
      this.windowRegistry.scheduleTrafficBroadcast();
    });

    this.bootQueue = new BootHoldQueue({
      maxSize: options.maxBootQueueSize,
      coreIdeReservedSlots: options.coreIdeReservedSlots,
      flushBatchSize: options.bootQueueFlushBatchSize,
      standbyGraceMs: options.standbyGraceMs ?? DEFAULT_STANDBY_GRACE_MS,
      getBootQueueTimeoutMs: () => this.config.bootQueueTimeoutMs,
      getWindowCount: () => this.windowRegistry.size,
      getAllWindowsDisconnectedAt: () => this.windowRegistry.getAllWindowsDisconnectedAt(),
      isStopping: () => this.stopping,
      getLogger: () => this.logger,
      onQueueChanged: () => this.windowRegistry.scheduleStatusBroadcast(),
    });

    this.tunnelManager = new TunnelManager({
      maxPendingUnauthTunnelConnections: options.maxPendingUnauthTunnelConnections,
      pingIntervalMs: options.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS,
      pingTimeoutMs: options.pingTimeoutMs ?? DEFAULT_PING_TIMEOUT_MS,
      authTimeoutMs: options.authTimeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS,
      verifyToken: (token) => this.activeToken !== null && verifyAuthToken(this.activeToken, token),
      getLeaderWindowId: () => this.windowRegistry.getLeaderWindowId(),
      isStopping: () => this.stopping,
      getLogger: () => this.logger,
      onConnected: (session) => {
        this.cancelIdleTimer();
        this.bootQueue.flush(session);
        this.emit("tunnelConnected", session);
        this.windowRegistry.broadcastStatusNow();
      },
      onRtt: () => this.windowRegistry.scheduleStatusBroadcast(),
      onDisconnected: (reason) => this.handleTunnelDisconnected(reason),
      onSocketClosed: () => this.notifyDrainResolversIfEmpty(),
    });

    this.udsHandler = new UdsProtocolHandler({
      windowRegistry: this.windowRegistry,
      classifier: this.classifier,
      getLogger: () => this.logger,
      getProxyPort: () => this.actualProxyPort,
      getTunnelPort: () => this.actualTunnelPort,
      getDaemonExtensionVersion: () => this.daemonExtensionVersion,
      setDaemonExtensionVersion: (version) => {
        this.daemonExtensionVersion = version;
      },
      getTunnelState: () => this.tunnelManager.state,
      setTunnelState: (state) => {
        this.tunnelManager.state = state;
      },
      dropTunnelForLeaderDisconnect: () => this.tunnelManager.dropForLeaderDisconnect(),
      issueFreshAuthToken: () => this.issueFreshAuthToken(),
      clearActiveToken: () => {
        this.activeToken = null;
        this.activeTokenHex = "";
      },
      mergeRuntimeConfig: (partial) => this.mergeRuntimeConfig(partial),
      updateConfig: (partial) => this.updateConfig(partial),
      getStatusSnapshot: (opts) => this.getStatusSnapshot(opts),
      runDiagnostics: () => this.runDiagnostics(),
      onLeaderChanged: (leaderWindowId) => {
        this.emit("leaderChanged", leaderWindowId);
      },
      cancelIdleTimer: () => this.cancelIdleTimer(),
      reconcileIdleTimer: () => this.reconcileIdleTimer(),
      shutdown: (reason, exitCode) => this.shutdown(reason, exitCode),
    });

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
      onConnectionStart: (bucket) => this.trafficStats.recordConnectionStart(bucket),
      onConnectionEnd: (bucket) => this.trafficStats.recordConnectionEnd(bucket),
      onBytesUp: (bucket, bytes) => this.trafficStats.recordBytesUp(bucket, bytes),
      onBytesDown: (bucket, bytes) => this.trafficStats.recordBytesDown(bucket, bytes),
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

  /** Active mux tunnel session (read-only accessor for runtime inspection/tests). */
  get tunnelSession(): MuxSession | null {
    return this.tunnelManager.activeSession;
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
        if (this.windowRegistry.size === 0 || this.stopping) {
          return;
        }
        this.windowRegistry.broadcast({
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
    if (msg.idleTimeoutMs !== undefined) {
      this.idleTimeoutMsOverride = msg.idleTimeoutMs;
    }
    if (msg.standbyGraceMs !== undefined) {
      this.bootQueue.setStandbyGraceMs(msg.standbyGraceMs);
    }
    if (msg.bootQueueTimeoutMs !== undefined) {
      this.config.bootQueueTimeoutMs = msg.bootQueueTimeoutMs;
    }
    this.tunnelManager.updateTiming({
      pingIntervalMs: msg.pingIntervalMs,
      pingTimeoutMs: msg.pingTimeoutMs,
      authTimeoutMs: msg.authTimeoutMs,
    });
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
    this.logger.info(
      `Adopted listening proxy server FD via SCM_RIGHTS on ${this.bindHost}:${this.actualProxyPort}`,
    );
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
    const diagInfo = classifierMode === "proc" ? this.classifier.getDiagnosticInfo() : null;

    const snapshot: DaemonStatusSnapshot = {
      pid: process.pid,
      startedAt: this.startedAt,
      socketPath: this.socketPath,
      proxyPort: this.actualProxyPort,
      tunnelPort: this.actualTunnelPort,
      tunnelState: this.tunnelManager.state,
      tunnelRttMs: this.tunnelManager.rttMs,
      lastTunnelConnectedAt: this.tunnelManager.lastConnectedAt,
      lastTunnelError: this.tunnelManager.lastError,
      leaderWindowId: this.windowRegistry.getLeaderWindowId(),
      connectedWindows: this.windowRegistry.size,
      classifierMode,
      routingMode,
      logLevel,
      logFilePath: this.logger.getLogFilePath(),
      logFileSizeBytes: this.logger.getFileSizeBytes(),
      trackedCorePidsCount: diagInfo ? diagInfo.trackedCorePids.length : 0,
      trackedAgyDetected: diagInfo ? diagInfo.trackedAgyDetected : false,
      proxyAgentTerminal: this.config.proxyAgentTerminal,
      queuedBootRequests: this.bootQueue.size,
      traffic: this.trafficStats.getSnapshot(),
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
    return buildRemoteDiagnostics({
      bindHost: this.bindHost,
      socketPath: this.socketPath,
      proxyPort: this.actualProxyPort,
      tunnelPort: this.actualTunnelPort,
      proxyListening: Boolean(this.proxyServer?.listening),
      tunnelListening: Boolean(this.tunnelServer?.listening),
      tunnelState: this.tunnelManager.state,
      tunnelRttMs: this.tunnelManager.rttMs,
      lastTunnelError: this.tunnelManager.lastError,
      connectedWindows: this.windowRegistry.size,
      config: this.config,
      classifier: this.classifier,
      logger: this.logger,
    });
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
    this.windowRegistry.broadcast({ type: "STATUS_UPDATE", status: snapshot });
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
    this.windowRegistry.broadcast({ type: "SHUTTING_DOWN", reason });

    // Reject any pending boot hold queue waiters
    this.bootQueue.rejectAll(
      new TunnelUnavailableError(`Remote daemon shutting down: ${reason}`, 503),
    );

    this.tunnelManager.destroyAll();
    this.windowRegistry.destroyAll();

    // M11: Stop accepting new connections first, drain active proxy sockets with bounded deadline.
    // Guard against Node's net.Server.close() unconditionally calling unlink(socketPath) on UDS:
    // if another daemon already replaced socketPath with a different inode, do NOT call udsServer.close().
    const socketReplacedByAnotherDaemon = isUdsSocketReplaced(this.socketPath, this.ownedSocketIno);

    this.httpProxy.close();
    const proxyClosePromise = closeServerGracefully(this.proxyServer);
    const tunnelClosePromise = closeServerGracefully(this.tunnelServer);
    let udsClosePromise: Promise<void>;
    if (socketReplacedByAnotherDaemon && this.udsServer) {
      this.udsServer.removeAllListeners();
      this.udsServer.on("error", () => {
        // Ignore transient errors on retired UDS server
      });
      this.udsServer.unref();
      udsClosePromise = Promise.resolve();
    } else {
      udsClosePromise = closeServerGracefully(this.udsServer);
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
      unlinkOwnedUdsSocket(this.socketPath, this.ownedSocketIno);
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
    if (partial.remoteIdleTimeoutMinutes !== undefined && partial.remoteIdleTimeoutMinutes > 0) {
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

  private async startProxyServer(): Promise<void> {
    const prevPort = this.actualProxyPort;
    const { server, port } = await listenTcpServer({
      host: this.bindHost,
      port: this.actualProxyPort,
      label: "Proxy server",
      onConnection: (socket) => this.handleProxyConnection(socket),
      getLogger: () => this.logger,
    });
    this.proxyServer = server;
    this.actualProxyPort = port;
    this.config.remoteProxyPort = port;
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

  private async startTunnelServer(): Promise<void> {
    const { server, port } = await listenTcpServer({
      host: this.bindHost,
      port: this.actualTunnelPort,
      label: "Tunnel server",
      onConnection: (socket) => this.tunnelManager.handleIncomingConnection(socket),
      getLogger: () => this.logger,
    });
    this.tunnelServer = server;
    this.actualTunnelPort = port;
    this.config.tunnelPort = port;
  }

  private async startUdsServer(): Promise<void> {
    const { server, ownedSocketIno } = await listenUdsServer({
      socketPath: this.socketPath,
      explicitSocketPath: this.explicitSocketPath,
      uid: getEffectiveUid(),
      onConnection: (socket) => this.udsHandler.handleClient(socket),
      getLogger: () => this.logger,
    });
    this.udsServer = server;
    this.ownedSocketIno = ownedSocketIno;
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
    const readySession = this.tunnelManager.getReadySession();
    if (readySession !== null) {
      return Promise.resolve(readySession);
    }

    if (this.stopping) {
      return Promise.reject(new TunnelUnavailableError("Remote daemon is shutting down", 503));
    }

    return this.bootQueue.enqueue(isCoreIde, clientSocket);
  }

  private handleTunnelDisconnected(reason: string): void {
    this.emit("tunnelDisconnected", reason);

    if (this.windowRegistry.size === 0) {
      this.tunnelManager.state = "disconnected";
      this.reconcileIdleTimer();
      return;
    }

    // Keep proxyServer listening (new tunnel-bound requests enter Boot Hold Queue)
    this.tunnelManager.state = "reconnecting";

    // Broadcast TUNNEL_LOST to all connected windows
    this.windowRegistry.broadcast({
      type: "TUNNEL_LOST",
      reason,
      timestamp: Date.now(),
    });

    // If there is a standby window, immediately (<1ms) promote next standby with a fresh token;
    // if only the current leader remains, issue a fresh token so it reconnects immediately.
    const leaderWindowId = this.windowRegistry.getLeaderWindowId();
    const nextStandby = this.windowRegistry.findNextStandbyWindow(leaderWindowId);
    if (nextStandby) {
      this.windowRegistry.electLeader(nextStandby.windowId, "tunnel-lost-failover");
    } else if (leaderWindowId !== null && this.windowRegistry.getWindow(leaderWindowId)) {
      this.windowRegistry.electLeader(leaderWindowId, "tunnel-lost-reconnect");
    }

    this.windowRegistry.broadcastStatusNow();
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
    if (this.windowRegistry.size === 0 && !this.tunnelManager.hasActiveSession) {
      const timeoutMs = this.getEffectiveIdleTimeoutMs();
      if (timeoutMs > 0) {
        this.idleTimer = setTimeout(() => {
          this.idleTimer = null;
          if (
            this.windowRegistry.size === 0 &&
            !this.tunnelManager.hasActiveSession &&
            !this.stopping
          ) {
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
      if (this.stopping || !this.windowRegistry.hasKnownExtensionPaths()) {
        return;
      }
      if (!this.windowRegistry.hasAnyExistingExtensionPath()) {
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
    this.windowRegistry.clearBroadcastTimers();
  }

  private notifyDrainResolversIfEmpty(): void {
    if (
      this.activeProxySockets.size === 0 &&
      this.tunnelManager.totalSocketCount === 0 &&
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
      (this.activeProxySockets.size === 0 && this.tunnelManager.totalSocketCount === 0) ||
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
