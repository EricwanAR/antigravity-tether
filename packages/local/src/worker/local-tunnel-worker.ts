import { EventEmitter } from "node:events";
import net from "node:net";
import {
  DEFAULT_AUTH_TIMEOUT_MS,
  DEFAULT_LOCAL_PROXY_HOST,
  DEFAULT_LOCAL_PROXY_PORT,
  DEFAULT_LOCAL_PROXY_TYPE,
  DEFAULT_PING_INTERVAL_MS,
  DEFAULT_PING_TIMEOUT_MS,
  MuxProtocolError,
  MuxSession,
  PROTOCOL_VERSION,
  parseTunnelUri,
  tokenFromHex,
} from "@antigravity-tether/shared";
import type {
  LocalExtToWorkerMessage,
  LocalProbeResult,
  LocalProxyConfig,
  LocalWorkerStatus,
  LocalWorkerToExtMessage,
  MuxStream,
  OpenTarget,
  ParsedTunnelUri,
  StreamAcceptFn,
  StreamRejectFn,
  TunnelEndpoint,
  TunnelState,
} from "@antigravity-tether/shared";
import {
  UpstreamConnectError,
  connectUpstream,
  isLocalProxyUnreachableError,
  probeLocalProxy as probeLocalProxyImpl,
} from "./upstream.ts";

const DEFAULT_CONNECT_TIMEOUT_MS = 7_000;
const DEFAULT_UPSTREAM_TIMEOUT_MS = 10_000;
const DEFAULT_RECONNECT_BASE_DELAY_MS = 250;
const DEFAULT_RECONNECT_MAX_DELAY_MS = 5_000;
const MAX_SINGLE_CANDIDATE_TIMEOUT_MS = 3_000;

const RETRYABLE_DIAL_CODES = new Set([
  "ECONNREFUSED",
  "ENETUNREACH",
  "EADDRNOTAVAIL",
  "EHOSTUNREACH",
  "ETIMEDOUT",
]);

export interface LocalTunnelWorkerOptions {
  localProxy?: LocalProxyConfig;
  pingIntervalMs?: number;
  pingTimeoutMs?: number;
  authTimeoutMs?: number;
  connectTimeoutMs?: number;
  upstreamTimeoutMs?: number;
  reconnectBaseDelayMs?: number;
  reconnectMaxDelayMs?: number;
}

export interface LocalTunnelWorkerConnectParams {
  tunnelUri: string;
  tokenHex: string;
  localProxy?: LocalProxyConfig;
}

export interface LocalTunnelWorkerEventMap {
  stateChanged: [state: TunnelState, status: LocalWorkerStatus, reason?: string];
  rtt: [rttMs: number];
  log: [level: "debug" | "info" | "warn" | "error", message: string];
}

function getErrorCode(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function dialSingleCandidate(endpoint: TunnelEndpoint, timeoutMs: number): Promise<net.Socket> {
  return new Promise<net.Socket>((resolve, reject) => {
    const socket = net.createConnection({
      host: endpoint.host,
      port: endpoint.port,
    });
    socket.setNoDelay(true);

    let settled = false;
    const cleanup = (): void => {
      if (timer !== null) {
        clearTimeout(timer);
      }
      socket.off("connect", onConnect);
      socket.off("error", onError);
      socket.off("close", onClose);
    };

    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      if (!socket.destroyed) {
        socket.destroy();
      }
      reject(err);
    };

    const onConnect = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(socket);
    };

    const onError = (err: Error): void => {
      fail(err);
    };

    const onClose = (): void => {
      fail(new Error(`Tunnel socket to ${endpoint.host}:${endpoint.port} closed before connect`));
    };

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            const err = new Error(
              `Tunnel TCP connect to ${endpoint.host}:${endpoint.port} timed out after ${timeoutMs}ms`,
            ) as Error & { code?: string };
            err.code = "ETIMEDOUT";
            fail(err);
          }, timeoutMs)
        : null;

    socket.once("connect", onConnect);
    socket.once("error", onError);
    socket.once("close", onClose);
  });
}

async function dialTunnelCandidates(
  parsed: ParsedTunnelUri,
  deadlineMs: number,
): Promise<{ socket: net.Socket; endpoint: TunnelEndpoint }> {
  let lastErr: Error | null = null;

  for (let i = 0; i < parsed.candidates.length; i += 1) {
    const candidate = parsed.candidates[i];
    if (!candidate) continue;

    const remainingMs = deadlineMs - Date.now();
    if (remainingMs <= 0) {
      const timeoutErr = new Error(
        `Tunnel connect budget exhausted before dialing ${candidate.host}:${candidate.port}`,
      ) as Error & { code?: string };
      timeoutErr.code = "ETIMEDOUT";
      throw lastErr ?? timeoutErr;
    }

    const hasMore = i < parsed.candidates.length - 1;
    const candidateTimeoutMs = hasMore
      ? Math.min(remainingMs, Math.max(500, Math.min(MAX_SINGLE_CANDIDATE_TIMEOUT_MS, remainingMs)))
      : remainingMs;

    try {
      const socket = await dialSingleCandidate(candidate, candidateTimeoutMs);
      return { socket, endpoint: candidate };
    } catch (err) {
      lastErr = err instanceof Error ? err : new Error(String(err));
      const code = getErrorCode(err);
      if (!hasMore || (code !== undefined && !RETRYABLE_DIAL_CODES.has(code))) {
        throw lastErr;
      }
    }
  }

  throw lastErr ?? new Error(`Failed to dial any candidate for tunnel URI: ${parsed.raw}`);
}

/**
 * Local reverse-tunnel worker:
 * - Connects to the forwarded remote tunnel port (`parseTunnelUri` with IPv4/IPv6 loopback fallback)
 * - Authenticates via `MuxSession.authenticateClient`
 * - Bridges incoming `MuxStream`s to the user's local HTTP or SOCKS5 proxy
 * - Maintains main-tunnel PING/PONG heartbeat and exponential-backoff auto-reconnect
 */
export class LocalTunnelWorker extends EventEmitter<LocalTunnelWorkerEventMap> {
  private readonly pingIntervalMs: number;
  private readonly pingTimeoutMs: number;
  private readonly authTimeoutMs: number;
  private readonly connectTimeoutMs: number;
  private readonly upstreamTimeoutMs: number;
  private readonly reconnectBaseDelayMs: number;
  private readonly reconnectMaxDelayMs: number;

  private localProxy: LocalProxyConfig;
  private state: TunnelState = "disconnected";
  private tunnelEndpoint: { host: string; port: number; rawUri?: string } | null = null;
  private rttMs: number | null = null;
  private activeStreams = 0;
  private totalStreams = 0;
  private bytesUp = 0;
  private bytesDown = 0;
  private connectedAt: number | null = null;
  private reconnectAttempt = 0;
  private lastError: string | null = null;

  private session: MuxSession | null = null;
  private readonly activeUpstreamSockets = new Set<net.Socket>();
  private currentTarget: { parsed: ParsedTunnelUri; token: Buffer } | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private connectionGeneration = 0;
  private manualDisconnect = false;
  private shuttingDown = false;
  private proxyMarkedUnreachable = false;
  private proxyConfigRevision = 0;

  constructor(options?: LocalTunnelWorkerOptions) {
    super();
    this.localProxy = options?.localProxy
      ? { ...options.localProxy }
      : {
          host: DEFAULT_LOCAL_PROXY_HOST,
          port: DEFAULT_LOCAL_PROXY_PORT,
          type: DEFAULT_LOCAL_PROXY_TYPE,
        };
    this.pingIntervalMs = options?.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS;
    this.pingTimeoutMs = options?.pingTimeoutMs ?? DEFAULT_PING_TIMEOUT_MS;
    this.authTimeoutMs = options?.authTimeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS;
    this.connectTimeoutMs = options?.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.upstreamTimeoutMs = options?.upstreamTimeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS;
    this.reconnectBaseDelayMs = options?.reconnectBaseDelayMs ?? DEFAULT_RECONNECT_BASE_DELAY_MS;
    this.reconnectMaxDelayMs = options?.reconnectMaxDelayMs ?? DEFAULT_RECONNECT_MAX_DELAY_MS;
  }

  getStatus(): LocalWorkerStatus {
    return {
      state: this.state,
      localProxy: { ...this.localProxy },
      tunnelEndpoint: this.tunnelEndpoint ? { ...this.tunnelEndpoint } : null,
      rttMs: this.rttMs,
      activeStreams: this.activeStreams,
      totalStreams: this.totalStreams,
      bytesUp: this.bytesUp,
      bytesDown: this.bytesDown,
      connectedAt: this.connectedAt,
      reconnectAttempt: this.reconnectAttempt,
      lastError: this.lastError,
      pid: process.pid,
    };
  }

  /**
   * Live-updates the local upstream proxy configuration without tearing down the tunnel.
   */
  updateLocalProxy(config: LocalProxyConfig): void {
    this.proxyConfigRevision += 1;
    this.proxyMarkedUnreachable = false;
    this.localProxy = {
      host: config.host,
      port: config.port,
      type: config.type,
    };
    this.log(
      "info",
      `Updated local upstream proxy to ${this.localProxy.type}://${this.localProxy.host}:${this.localProxy.port}`,
    );
    this.emitStateChanged("localProxyUpdated");
  }

  async probeLocalProxy(
    config?: LocalProxyConfig,
    timeoutMs?: number,
  ): Promise<LocalProbeResult> {
    const targetConfig = config ?? this.localProxy;
    return probeLocalProxyImpl(targetConfig, timeoutMs);
  }

  /**
   * Connects and authenticates to the remote tunnel endpoint.
   * On transient TCP failure, transitions to `reconnecting` and schedules exponential backoff.
   * On authentication rejection (`INVALID_TOKEN` / `AUTH_ERR`), stops and throws.
   */
  async connect(params: LocalTunnelWorkerConnectParams): Promise<LocalWorkerStatus> {
    if (this.shuttingDown) {
      throw new Error("LocalTunnelWorker is shutting down");
    }

    if (params.localProxy) {
      const changed =
        params.localProxy.host !== this.localProxy.host ||
        params.localProxy.port !== this.localProxy.port ||
        params.localProxy.type !== this.localProxy.type;
      if (changed) {
        this.proxyConfigRevision += 1;
        this.proxyMarkedUnreachable = false;
      }
      this.localProxy = { ...params.localProxy };
    }

    const parsed = parseTunnelUri(params.tunnelUri);
    const token = tokenFromHex(params.tokenHex);

    // Cancel any existing session or pending reconnect cleanly
    this.connectionGeneration += 1;
    const generation = this.connectionGeneration;
    this.manualDisconnect = false;
    this.clearReconnectTimer();
    this.teardownSession();

    this.currentTarget = { parsed, token };
    this.tunnelEndpoint = {
      host: parsed.host,
      port: parsed.port,
      rawUri: parsed.raw,
    };
    this.reconnectAttempt = 0;
    this.rttMs = null;
    this.connectedAt = null;
    this.lastError = null;
    this.setState("connecting", "connect");

    try {
      await this.establishSession(generation, parsed, token);
      return this.getStatus();
    } catch (err) {
      if (generation !== this.connectionGeneration || this.manualDisconnect || this.shuttingDown) {
        return this.getStatus();
      }

      const message = err instanceof Error ? err.message : String(err);
      this.lastError = message;

      // Do not infinite-retry rejected auth tokens
      if (this.isFatalAuthError(err)) {
        this.setState("disconnected", message);
        throw err;
      }

      this.log("warn", `Initial tunnel connect failed (${message}); scheduling reconnect`);
      this.scheduleReconnect(generation, message);
      return this.getStatus();
    }
  }

  disconnect(reason = "manual"): void {
    this.connectionGeneration += 1;
    this.manualDisconnect = true;
    this.clearReconnectTimer();
    this.teardownSession();
    this.destroyActiveUpstreams();
    this.rttMs = null;
    this.connectedAt = null;
    this.reconnectAttempt = 0;
    if (this.state !== "disconnected") {
      this.setState("disconnected", reason);
    }
  }

  shutdown(reason = "shutdown"): void {
    this.shuttingDown = true;
    this.disconnect(reason);
  }

  private isFatalAuthError(err: unknown): boolean {
    if (!(err instanceof MuxProtocolError)) {
      return false;
    }
    return (
      err.code === "INVALID_TOKEN" ||
      err.code === "INVALID_AUTH_TOKEN" ||
      err.code === "UNAUTHENTICATED"
    );
  }

  private async establishSession(
    generation: number,
    parsed: ParsedTunnelUri,
    token: Buffer,
  ): Promise<void> {
    const deadlineMs = Date.now() + this.connectTimeoutMs;
    const { socket, endpoint } = await dialTunnelCandidates(parsed, deadlineMs);

    if (generation !== this.connectionGeneration || this.manualDisconnect || this.shuttingDown) {
      socket.destroy();
      return;
    }

    const session = new MuxSession(socket, {
      role: "client",
      pingIntervalMs: this.pingIntervalMs,
      pingTimeoutMs: this.pingTimeoutMs,
    });

    session.on("stream", (stream, target, accept, reject) => {
      this.handleIncomingStream(
        session,
        generation,
        this.proxyConfigRevision,
        stream,
        target,
        accept,
        reject,
      );
    });

    session.on("rtt", (rttMs) => {
      if (generation !== this.connectionGeneration) return;
      this.rttMs = rttMs;
      this.emit("rtt", rttMs);
    });

    session.on("error", (err) => {
      if (generation !== this.connectionGeneration) return;
      this.lastError = err.message;
      this.log("warn", `Tunnel session error: ${err.message}`);
    });

    this.session = session;

    const remainingAuthMs = deadlineMs - Date.now();
    if (remainingAuthMs <= 0) {
      const timeoutErr = new MuxProtocolError(
        "AUTH_TIMEOUT",
        `Connect budget (${this.connectTimeoutMs}ms) exhausted before authentication`,
      );
      if (this.session === session) {
        this.session = null;
      }
      session.destroy(timeoutErr);
      throw timeoutErr;
    }

    try {
      await session.authenticateClient(token, Math.min(this.authTimeoutMs, remainingAuthMs));
    } catch (err) {
      if (this.session === session) {
        this.session = null;
      }
      session.destroy(err instanceof Error ? err : new Error(String(err)));
      throw err;
    }

    if (generation !== this.connectionGeneration || this.manualDisconnect || this.shuttingDown) {
      session.close();
      return;
    }

    this.tunnelEndpoint = {
      host: endpoint.host,
      port: endpoint.port,
      rawUri: parsed.raw,
    };
    this.connectedAt = Date.now();
    this.reconnectAttempt = 0;
    this.lastError = null;
    this.setState("connected", "authenticated");

    session.once("close", () => {
      if (this.session === session) {
        this.session = null;
      }
      if (generation !== this.connectionGeneration || this.manualDisconnect || this.shuttingDown) {
        return;
      }
      const reason = this.lastError ?? "Tunnel connection closed unexpectedly";
      this.rttMs = null;
      this.connectedAt = null;
      this.log("warn", `Tunnel dropped (${reason}); scheduling reconnect`);
      this.scheduleReconnect(generation, reason);
    });
  }

  private scheduleReconnect(generation: number, reason: string): void {
    if (generation !== this.connectionGeneration || this.manualDisconnect || this.shuttingDown) {
      return;
    }
    if (!this.currentTarget) {
      this.setState("disconnected", reason);
      return;
    }

    this.clearReconnectTimer();
    const attempt = this.reconnectAttempt;
    const delayMs = Math.min(
      this.reconnectMaxDelayMs,
      this.reconnectBaseDelayMs * Math.pow(2, attempt),
    );
    this.reconnectAttempt = attempt + 1;
    this.setState("reconnecting", reason);

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.attemptReconnect(generation);
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  private async attemptReconnect(generation: number): Promise<void> {
    if (
      generation !== this.connectionGeneration ||
      this.manualDisconnect ||
      this.shuttingDown ||
      !this.currentTarget
    ) {
      return;
    }

    const { parsed, token } = this.currentTarget;
    try {
      await this.establishSession(generation, parsed, token);
    } catch (err) {
      if (generation !== this.connectionGeneration || this.manualDisconnect || this.shuttingDown) {
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      this.lastError = message;
      if (this.isFatalAuthError(err)) {
        this.setState("disconnected", message);
        return;
      }
      this.scheduleReconnect(generation, message);
    }
  }

  private handleIncomingStream(
    session: MuxSession,
    generation: number,
    proxyRevision: number,
    stream: MuxStream,
    target: OpenTarget,
    accept: StreamAcceptFn,
    reject: StreamRejectFn,
  ): void {
    const proxySnapshot: LocalProxyConfig = { ...this.localProxy };

    void connectUpstream(proxySnapshot, target, this.upstreamTimeoutMs).then(
      (conn) => {
        if (
          this.session !== session ||
          session.isClosed ||
          generation !== this.connectionGeneration ||
          this.shuttingDown
        ) {
          conn.socket.destroy();
          return;
        }

        const accepted = accept();
        if (!accepted) {
          conn.socket.destroy();
          return;
        }

        if (this.proxyMarkedUnreachable && proxyRevision === this.proxyConfigRevision) {
          this.proxyMarkedUnreachable = false;
          this.lastError = null;
          this.emitStateChanged("localProxyRecovered");
        }

        this.bridgeStream(stream, conn.socket, conn.initialData, conn.outboundTransform);
      },
      (err: unknown) => {
        if (
          this.session !== session ||
          generation !== this.connectionGeneration ||
          this.shuttingDown
        ) {
          return;
        }

        const code =
          err instanceof UpstreamConnectError
            ? err.code
            : (getErrorCode(err) ?? "UPSTREAM_CONNECT_FAILED");
        const message = err instanceof Error ? err.message : String(err);
        reject(code, message);

        if (proxyRevision !== this.proxyConfigRevision) {
          return;
        }

        this.lastError = message;
        this.log("warn", `Upstream connect failed for ${target.host}:${target.port}: ${message}`);
        if (isLocalProxyUnreachableError(err)) {
          this.proxyMarkedUnreachable = true;
          this.emitStateChanged("localProxyUnreachable");
        }
      },
    );
  }

  private bridgeStream(
    stream: MuxStream,
    upstreamSocket: net.Socket,
    initialData: Buffer,
    outboundTransform?: NodeJS.ReadWriteStream,
  ): void {
    this.activeStreams += 1;
    this.totalStreams += 1;
    this.activeUpstreamSockets.add(upstreamSocket);

    let cleanedUp = false;
    let streamClosed = false;
    let socketClosed = false;

    const finalize = (): void => {
      if (cleanedUp) return;
      cleanedUp = true;
      this.activeStreams = Math.max(0, this.activeStreams - 1);
      this.activeUpstreamSockets.delete(upstreamSocket);
    };

    const abortBoth = (reason: string): void => {
      if (!upstreamSocket.destroyed) {
        upstreamSocket.destroy();
      }
      if (!stream.destroyed) {
        stream.reset(reason);
      }
      finalize();
    };

    // Byte accounting
    stream.on("data", (chunk: Buffer) => {
      this.bytesUp += chunk.length;
    });
    upstreamSocket.on("data", (chunk: Buffer) => {
      this.bytesDown += chunk.length;
    });

    // Error propagation -> RST
    stream.on("error", (err: Error) => {
      if (!upstreamSocket.destroyed) {
        upstreamSocket.destroy(err);
      }
      finalize();
    });

    upstreamSocket.on("error", (err: Error) => {
      if (!stream.destroyed) {
        stream.reset(err.message);
      }
      finalize();
    });

    if (outboundTransform) {
      outboundTransform.on("error", (err: Error) => {
        abortBoth(err.message);
      });
    }

    // Half-close & full-close tracking
    stream.once("close", () => {
      streamClosed = true;
      if (socketClosed || !upstreamSocket.writable) {
        if (!upstreamSocket.destroyed) {
          upstreamSocket.destroy();
        }
        finalize();
      }
    });

    upstreamSocket.once("close", (hadError: boolean) => {
      socketClosed = true;
      if (hadError && !stream.destroyed) {
        stream.reset("Upstream socket closed with error");
      }
      if (streamClosed || !stream.writable) {
        if (!stream.destroyed) {
          stream.destroy();
        }
        finalize();
      } else {
        // Ensure FIN/EOF is delivered to MuxStream if upstream closed cleanly
        stream.end();
        finalize();
      }
    });

    // Flush any leftover handshake bytes before piping upstream -> stream
    if (initialData.length > 0) {
      this.bytesDown += initialData.length;
      stream.write(initialData);
    }

    // Bidirectional piping with half-close (`end: true`) and full backpressure
    if (outboundTransform) {
      stream.pipe(outboundTransform, { end: true });
      outboundTransform.pipe(upstreamSocket, { end: true });
    } else {
      stream.pipe(upstreamSocket, { end: true });
    }

    upstreamSocket.pipe(stream, { end: true });
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private teardownSession(): void {
    if (this.session) {
      const s = this.session;
      this.session = null;
      s.close();
    }
  }

  private destroyActiveUpstreams(): void {
    for (const socket of this.activeUpstreamSockets) {
      if (!socket.destroyed) {
        socket.destroy();
      }
    }
    this.activeUpstreamSockets.clear();
  }

  private setState(state: TunnelState, reason?: string): void {
    this.state = state;
    this.emitStateChanged(reason);
  }

  private emitStateChanged(reason?: string): void {
    this.emit("stateChanged", this.state, this.getStatus(), reason);
  }

  private log(level: "debug" | "info" | "warn" | "error", message: string): void {
    this.emit("log", level, message);
  }
}

function sendIpcMessage(msg: LocalWorkerToExtMessage): void {
  if (typeof process.send === "function") {
    try {
      process.send(msg);
    } catch {
      // Parent channel may already be closed during shutdown
    }
  }
}

function startForkedWorkerIpc(): void {
  const worker = new LocalTunnelWorker();

  worker.on("stateChanged", (state, status, reason) => {
    sendIpcMessage({
      type: "STATE_CHANGED",
      state,
      status,
      reason,
    });
  });

  worker.on("log", (level, message) => {
    sendIpcMessage({
      type: "LOG",
      level,
      message,
      timestamp: Date.now(),
    });
  });

  process.on("message", (raw: unknown) => {
    if (typeof raw !== "object" || raw === null || !("type" in raw)) {
      return;
    }
    const msg = raw as LocalExtToWorkerMessage;

    switch (msg.type) {
      case "CONNECT": {
        void worker
          .connect({
            tunnelUri: msg.tunnelUri,
            tokenHex: msg.tokenHex,
            localProxy: msg.localProxy,
          })
          .then(
            (status) => {
              if (status.state === "reconnecting" && status.lastError) {
                sendIpcMessage({
                  type: "STATUS_RESULT",
                  requestId: msg.requestId,
                  status,
                  error: status.lastError,
                  fatal: false,
                });
              } else {
                sendIpcMessage({
                  type: "STATUS_RESULT",
                  requestId: msg.requestId,
                  status,
                });
              }
            },
            (err: unknown) => {
              const message = err instanceof Error ? err.message : String(err);
              sendIpcMessage({
                type: "LOG",
                level: "error",
                message,
                timestamp: Date.now(),
              });
              sendIpcMessage({
                type: "STATUS_RESULT",
                requestId: msg.requestId,
                status: worker.getStatus(),
                error: message,
                fatal: true,
              });
            },
          );
        break;
      }

      case "DISCONNECT": {
        worker.disconnect(msg.reason);
        sendIpcMessage({
          type: "STATUS_RESULT",
          requestId: msg.requestId,
          status: worker.getStatus(),
        });
        break;
      }

      case "UPDATE_LOCAL_PROXY": {
        worker.updateLocalProxy(msg.localProxy);
        sendIpcMessage({
          type: "STATUS_RESULT",
          requestId: msg.requestId,
          status: worker.getStatus(),
        });
        break;
      }

      case "PROBE_LOCAL_PROXY": {
        void worker.probeLocalProxy(msg.localProxy, msg.timeoutMs).then((result) => {
          sendIpcMessage({
            type: "PROBE_RESULT",
            requestId: msg.requestId,
            result,
          });
        });
        break;
      }

      case "GET_STATUS": {
        sendIpcMessage({
          type: "STATUS_RESULT",
          requestId: msg.requestId,
          status: worker.getStatus(),
        });
        break;
      }

      case "SHUTDOWN": {
        worker.shutdown(msg.reason);
        process.exit(0);
      }
    }
  });

  process.on("disconnect", () => {
    worker.shutdown("ipc_disconnected");
    process.exit(0);
  });

  sendIpcMessage({
    type: "READY",
    pid: process.pid,
    protocolVersion: PROTOCOL_VERSION,
  });
}

// Auto-start IPC loop ONLY when launched as a forked child process (`process.send` is defined).
// Importing this module directly in `node:test` has zero side effects.
if (typeof process.send === "function") {
  startForkedWorkerIpc();
}
