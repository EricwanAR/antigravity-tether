import { EventEmitter } from "node:events";
import type { Duplex } from "node:stream";
import {
  DEFAULT_AUTH_TIMEOUT_MS,
  DEFAULT_PING_INTERVAL_MS,
  DEFAULT_PING_TIMEOUT_MS,
} from "../constants.ts";
import {
  decodeAuthPayload,
  decodeErrorPayload,
  decodeOpenPayload,
  decodePingPayload,
  decodeWindowUpdatePayload,
  encodeAuthPayload,
  encodeErrorPayload,
  encodeFrame,
  encodeOpenPayload,
  encodePingPayload,
  encodeWindowUpdatePayload,
  FrameDecoder,
  FrameType,
  MUX_MAX_PAYLOAD_SIZE,
  MuxOpenError,
  MuxProtocolError,
  MuxResetError,
  type MuxFrame,
  type OpenTarget,
} from "./protocol.ts";
import {
  DEFAULT_INITIAL_WINDOW_SIZE,
  DEFAULT_MAX_DATA_CHUNK_SIZE,
  DEFAULT_WINDOW_UPDATE_THRESHOLD,
  MuxStream,
  type MuxStreamController,
} from "./stream.ts";

export type MuxRole = "client" | "server";

export interface MuxSessionOptions {
  role: MuxRole;
  initialWindowSize?: number;
  windowUpdateThreshold?: number;
  maxDataChunkSize?: number;
  maxPayloadSize?: number;
  /** Interval between main tunnel PING frames in ms (default 25000; 0 disables heartbeat). */
  pingIntervalMs?: number;
  /** Timeout waiting for PONG reply in ms (default 15000). */
  pingTimeoutMs?: number;
  /** Default timeout waiting for OPEN_OK when opening a stream (default 15000). */
  openTimeoutMs?: number;
}

export type StreamAcceptFn = () => boolean;
export type StreamRejectFn = (code: string, message: string) => void;
export type TokenValidator = (token: Buffer) => boolean | Promise<boolean>;

export interface MuxSessionEventMap {
  stream: [
    stream: MuxStream,
    target: OpenTarget,
    accept: StreamAcceptFn,
    reject: StreamRejectFn,
  ];
  rtt: [rttMs: number];
  close: [];
  error: [err: Error];
}

interface PendingOpen {
  resolve: (stream: MuxStream) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

interface DeferredOpenResolution {
  streamId: number;
  stream: MuxStream;
  resolve: (stream: MuxStream) => void;
  reject: (err: Error) => void;
}

interface PendingAccept {
  stream: MuxStream;
  cancel: (err: Error) => void;
}

interface PendingAuth {
  role: MuxRole;
  resolve: () => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
  validateToken?: TokenValidator;
}

interface PendingPing {
  seq: number;
  sentAt: number;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Binary TCP multiplexing session supporting authenticated handshake, concurrent
 * credit-flow-controlled Duplex streams, and lightweight main-tunnel PING/PONG heartbeat.
 *
 * NOTE: Individual MuxStreams NEVER have idle timeouts.
 */
export class MuxSession extends EventEmitter<MuxSessionEventMap> {
  readonly role: MuxRole;

  private readonly socket: Duplex;
  private readonly decoder: FrameDecoder;
  private readonly initialWindowSize: number;
  private readonly windowUpdateThreshold: number;
  private readonly maxDataChunkSize: number;
  private readonly pingIntervalMs: number;
  private readonly pingTimeoutMs: number;
  private readonly openTimeoutMs: number;

  private nextStreamId: number;
  private readonly streams = new Map<number, MuxStream>();
  private readonly pendingOpens = new Map<number, PendingOpen>();
  private readonly pendingAccepts = new Map<number, PendingAccept>();
  private batchOpenResolutions: DeferredOpenResolution[] | null = null;
  private readonly drainWaiters: Array<(err?: Error | null) => void> = [];
  private readonly streamController: MuxStreamController;

  private pendingAuth: PendingAuth | null = null;
  private authenticated = false;
  private closing = false;
  private closed = false;

  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private pendingPing: PendingPing | null = null;
  private closeGraceTimer: ReturnType<typeof setTimeout> | null = null;
  private pingSeq = 0;
  private rttMs: number | null = null;

  private readonly onSocketDataBound: (chunk: Buffer) => void;
  private readonly onSocketDrainBound: () => void;
  private readonly onSocketEndBound: () => void;
  private readonly onSocketCloseBound: () => void;
  private readonly onSocketErrorBound: (err: Error) => void;

  constructor(socket: Duplex, options: MuxSessionOptions) {
    super();

    this.role = options.role;
    this.socket = socket;
    this.initialWindowSize = options.initialWindowSize ?? DEFAULT_INITIAL_WINDOW_SIZE;
    this.windowUpdateThreshold = options.windowUpdateThreshold ?? DEFAULT_WINDOW_UPDATE_THRESHOLD;
    this.maxDataChunkSize = options.maxDataChunkSize ?? DEFAULT_MAX_DATA_CHUNK_SIZE;
    this.pingIntervalMs = options.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS;
    this.pingTimeoutMs = options.pingTimeoutMs ?? DEFAULT_PING_TIMEOUT_MS;
    this.openTimeoutMs = options.openTimeoutMs ?? 15_000;
    this.decoder = new FrameDecoder({
      maxPayloadSize: options.maxPayloadSize ?? MUX_MAX_PAYLOAD_SIZE,
    });

    // Client allocates odd streamIds (1, 3, 5...); server allocates even streamIds (2, 4, 6...)
    this.nextStreamId = this.role === "client" ? 1 : 2;

    // Disable Nagle's algorithm when backed by net.Socket for low-latency control frames
    const maybeTcp = socket as Duplex & { setNoDelay?: (noDelay?: boolean) => void };
    if (typeof maybeTcp.setNoDelay === "function") {
      maybeTcp.setNoDelay(true);
    }

    this.streamController = {
      sendData: (streamId, chunk, cb) => {
        this.writeFrame(encodeFrame(FrameType.DATA, streamId, chunk), cb);
      },
      sendWindowUpdate: (streamId, increment) => {
        this.writeFrame(encodeFrame(FrameType.WINDOW_UPDATE, streamId, encodeWindowUpdatePayload(increment)));
      },
      sendFin: (streamId) => {
        this.writeFrame(encodeFrame(FrameType.FIN, streamId));
      },
      sendRst: (streamId, reason) => {
        const payload = reason ? encodeErrorPayload("RST", reason) : undefined;
        this.writeFrame(encodeFrame(FrameType.RST, streamId, payload));
      },
      onStreamClosed: (streamId) => {
        this.streams.delete(streamId);
      },
    };

    this.onSocketDataBound = (chunk: Buffer) => this.handleSocketData(chunk);
    this.onSocketDrainBound = () => this.flushDrainWaiters(null);
    this.onSocketEndBound = () =>
      this.destroy(new Error("Underlying tunnel socket ended (EOF)"));
    this.onSocketCloseBound = () => this.teardown(new Error("Underlying tunnel socket closed"));
    this.onSocketErrorBound = (err: Error) => {
      this.emitErrorIfObserved(err);
      this.teardown(err);
    };

    this.socket.on("data", this.onSocketDataBound);
    this.socket.on("drain", this.onSocketDrainBound);
    this.socket.on("end", this.onSocketEndBound);
    this.socket.on("close", this.onSocketCloseBound);
    this.socket.on("error", this.onSocketErrorBound);
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get isAuthenticated(): boolean {
    return this.authenticated;
  }

  get activeStreamCount(): number {
    return this.streams.size;
  }

  get lastRttMs(): number | null {
    return this.rttMs;
  }

  /**
   * Client-side authentication handshake. Sends AUTH(32-byte token) and waits for AUTH_OK.
   */
  authenticateClient(token: Buffer, timeoutMs: number = DEFAULT_AUTH_TIMEOUT_MS): Promise<void> {
    if (this.closed) {
      return Promise.reject(new MuxProtocolError("SESSION_CLOSED", "Session is already closed"));
    }
    if (this.authenticated) {
      return Promise.resolve();
    }
    if (this.pendingAuth) {
      return Promise.reject(new MuxProtocolError("AUTH_IN_PROGRESS", "Authentication already in progress"));
    }

    const authPayload = encodeAuthPayload(token);

    return new Promise<void>((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              const err = new MuxProtocolError(
                "AUTH_TIMEOUT",
                `Client authentication timed out after ${timeoutMs}ms`,
              );
              this.failPendingAuth(err);
              this.destroy(err);
            }, timeoutMs)
          : null;
      timer?.unref?.();

      this.pendingAuth = {
        role: "client",
        resolve,
        reject,
        timer,
      };

      this.writeFrame(encodeFrame(FrameType.AUTH, 0, authPayload));
    });
  }

  /**
   * Server-side authentication handshake. Awaits an initial AUTH frame within `timeoutMs`,
   * validates the 32-byte token via `validateToken`, and responds with AUTH_OK or AUTH_ERR.
   */
  authenticateServer(
    validateToken: TokenValidator,
    timeoutMs: number = DEFAULT_AUTH_TIMEOUT_MS,
  ): Promise<void> {
    if (this.closed) {
      return Promise.reject(new MuxProtocolError("SESSION_CLOSED", "Session is already closed"));
    }
    if (this.authenticated) {
      return Promise.resolve();
    }
    if (this.pendingAuth) {
      return Promise.reject(new MuxProtocolError("AUTH_IN_PROGRESS", "Authentication already in progress"));
    }

    return new Promise<void>((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              const err = new MuxProtocolError(
                "AUTH_TIMEOUT",
                `Server authentication timed out after ${timeoutMs}ms`,
              );
              this.failPendingAuth(err);
              this.flushAndDestroy(
                encodeFrame(FrameType.AUTH_ERR, 0, encodeErrorPayload("AUTH_TIMEOUT", err.message)),
                err,
              );
            }, timeoutMs)
          : null;
      timer?.unref?.();

      this.pendingAuth = {
        role: "server",
        resolve,
        reject,
        timer,
        validateToken,
      };
    });
  }

  /**
   * Opens a new multiplexed stream to the peer.
   */
  openStream(target: OpenTarget, timeoutMs: number = this.openTimeoutMs): Promise<MuxStream> {
    if (this.closed) {
      return Promise.reject(new MuxOpenError("SESSION_CLOSED", "Cannot open stream on closed session"));
    }

    const streamId = this.allocateStreamId();
    const payload = encodeOpenPayload(target);

    return new Promise<MuxStream>((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pendingOpens.delete(streamId);
              this.writeFrame(
                encodeFrame(
                  FrameType.RST,
                  streamId,
                  encodeErrorPayload("OPEN_TIMEOUT", `OPEN timed out after ${timeoutMs}ms`),
                ),
              );
              reject(new MuxOpenError("OPEN_TIMEOUT", `Stream open timed out after ${timeoutMs}ms`));
            }, timeoutMs)
          : null;
      timer?.unref?.();

      this.pendingOpens.set(streamId, { resolve, reject, timer });
      this.writeFrame(encodeFrame(FrameType.OPEN, streamId, payload));
    });
  }

  /**
   * Starts periodic PING/PONG heartbeat on the main tunnel socket.
   * Automatically started after authenticateClient / authenticateServer succeeds.
   */
  startHeartbeat(): void {
    if (this.closed || this.pingIntervalMs <= 0 || this.pingTimer !== null) {
      return;
    }

    this.pingTimer = setInterval(() => {
      this.sendPing();
    }, this.pingIntervalMs);
    this.pingTimer.unref?.();
  }

  stopHeartbeat(): void {
    if (this.pingTimer !== null) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.pendingPing !== null) {
      clearTimeout(this.pendingPing.timer);
      this.pendingPing = null;
    }
  }

  /**
   * Sends a single PING immediately (useful for on-demand RTT measurement or tests).
   */
  sendPing(): void {
    if (this.closed || this.pendingPing !== null) {
      return;
    }

    this.pingSeq = (this.pingSeq + 1) >>> 0;
    if (this.pingSeq === 0) {
      this.pingSeq = 1;
    }
    const seq = this.pingSeq;
    const sentAt = Date.now();

    const timer = setTimeout(() => {
      const err = new MuxProtocolError(
        "PING_TIMEOUT",
        `Tunnel PONG not received within ${this.pingTimeoutMs}ms`,
      );
      this.emitErrorIfObserved(err);
      this.destroy(err);
    }, this.pingTimeoutMs);
    timer.unref?.();

    this.pendingPing = { seq, sentAt, timer };
    this.writeFrame(encodeFrame(FrameType.PING, 0, encodePingPayload(seq, sentAt)));
  }

  /**
   * Gracefully closes the session and underlying transport.
   * Sends FIN on the underlying socket and guarantees bounded teardown even if
   * the socket has `allowHalfOpen: true` or the peer never sends FIN back.
   * For immediate forced termination during daemon shutdown, prefer `destroy()`.
   */
  close(): void {
    if (this.closed) {
      return;
    }
    this.teardown(new Error("Session closed"));
    if (!this.socket.destroyed) {
      if (this.socket.listenerCount("error") === 0) {
        this.socket.on("error", () => {});
      }
      const forceDestroy = (): void => {
        if (this.closeGraceTimer !== null) {
          clearTimeout(this.closeGraceTimer);
          this.closeGraceTimer = null;
        }
        if (!this.socket.destroyed) {
          this.socket.destroy();
        }
      };
      this.socket.once("end", forceDestroy);
      this.socket.once("close", () => {
        if (this.closeGraceTimer !== null) {
          clearTimeout(this.closeGraceTimer);
          this.closeGraceTimer = null;
        }
      });
      this.closeGraceTimer = setTimeout(forceDestroy, 500);
      this.closeGraceTimer.unref?.();
      this.socket.resume();
      this.socket.end();
    }
  }

  /**
   * Immediately tears down the session, all open/pending streams, and forcefully
   * destroys the underlying transport socket (safe to call even after `close()`
   * to cancel any half-open FIN wait during shutdown).
   */
  destroy(err?: Error): void {
    if (this.closeGraceTimer !== null) {
      clearTimeout(this.closeGraceTimer);
      this.closeGraceTimer = null;
    }
    if (!this.closed) {
      this.teardown(err ?? new Error("Session destroyed"));
    }
    if (!this.socket.destroyed) {
      if (this.socket.listenerCount("error") === 0) {
        this.socket.on("error", () => {});
      }
      this.socket.destroy();
    }
  }

  private allocateStreamId(): number {
    const id = this.nextStreamId;
    this.nextStreamId += 2;
    if (this.nextStreamId > 0xfffffffe) {
      this.nextStreamId = this.role === "client" ? 1 : 2;
    }
    return id;
  }

  private createStream(streamId: number): MuxStream {
    return new MuxStream({
      streamId,
      controller: this.streamController,
      initialWindowSize: this.initialWindowSize,
      windowUpdateThreshold: this.windowUpdateThreshold,
      maxDataChunkSize: this.maxDataChunkSize,
    });
  }

  private writeFrame(frameBuf: Buffer, cb?: (err?: Error | null) => void): void {
    if (this.closed || this.socket.destroyed || !this.socket.writable) {
      cb?.(new Error("Tunnel socket is not writable"));
      return;
    }

    const ok = this.socket.write(frameBuf);
    if (!cb) {
      return;
    }
    if (ok) {
      cb(null);
    } else {
      this.drainWaiters.push(cb);
    }
  }

  private flushDrainWaiters(err: Error | null): void {
    if (this.drainWaiters.length === 0) {
      return;
    }
    const waiters = this.drainWaiters.splice(0, this.drainWaiters.length);
    for (const waiter of waiters) {
      waiter(err);
    }
  }

  private handleSocketData(chunk: Buffer): void {
    if (this.closed || this.closing) {
      return;
    }

    let frames: MuxFrame[];
    try {
      frames = this.decoder.push(chunk);
    } catch (err) {
      const protocolErr =
        err instanceof Error ? err : new MuxProtocolError("DECODE_ERROR", String(err));
      this.emitErrorIfObserved(protocolErr);
      this.destroy(protocolErr);
      return;
    }

    const deferredOpens: DeferredOpenResolution[] = [];
    const previousBatch = this.batchOpenResolutions;
    this.batchOpenResolutions = deferredOpens;
    try {
      for (const frame of frames) {
        if (this.closed) {
          break;
        }
        this.dispatchFrame(frame);
      }
    } finally {
      this.batchOpenResolutions = previousBatch;
      for (const item of deferredOpens) {
        const deadErr =
          item.stream.capturedEarlyError ??
          (item.stream.errored instanceof Error ? item.stream.errored : null);
        if (
          this.closed ||
          item.stream.destroyed ||
          deadErr !== null ||
          !this.streams.has(item.streamId)
        ) {
          this.streams.delete(item.streamId);
          item.reject(deadErr ?? new MuxResetError("Stream reset before open completed"));
        } else {
          item.resolve(item.stream);
        }
      }
    }
  }

  private dispatchFrame(frame: MuxFrame): void {
    // Enforce server auth gate before accepting non-AUTH frames while server auth is pending
    if (this.pendingAuth?.role === "server" && frame.type !== FrameType.AUTH) {
      const err = new MuxProtocolError(
        "UNAUTHENTICATED",
        `Received frame type 0x${frame.type.toString(16)} before AUTH completed`,
      );
      this.failPendingAuth(err);
      this.flushAndDestroy(
        encodeFrame(FrameType.AUTH_ERR, 0, encodeErrorPayload("UNAUTHENTICATED", err.message)),
        err,
      );
      return;
    }

    switch (frame.type) {
      case FrameType.AUTH:
        this.handleAuthFrame(frame);
        break;
      case FrameType.AUTH_OK:
        this.handleAuthOkFrame();
        break;
      case FrameType.AUTH_ERR:
        this.handleAuthErrFrame(frame);
        break;
      case FrameType.OPEN:
        this.handleOpenFrame(frame);
        break;
      case FrameType.OPEN_OK:
        this.handleOpenOkFrame(frame);
        break;
      case FrameType.OPEN_ERR:
        this.handleOpenErrFrame(frame);
        break;
      case FrameType.DATA:
        this.handleDataFrame(frame);
        break;
      case FrameType.WINDOW_UPDATE:
        this.handleWindowUpdateFrame(frame);
        break;
      case FrameType.FIN:
        this.handleFinFrame(frame);
        break;
      case FrameType.RST:
        this.handleRstFrame(frame);
        break;
      case FrameType.PING:
        this.handlePingFrame(frame);
        break;
      case FrameType.PONG:
        this.handlePongFrame(frame);
        break;
    }
  }

  private handleAuthFrame(frame: MuxFrame): void {
    const auth = this.pendingAuth;
    if (!auth || auth.role !== "server" || !auth.validateToken) {
      this.writeFrame(
        encodeFrame(
          FrameType.AUTH_ERR,
          0,
          encodeErrorPayload("UNEXPECTED_AUTH", "Unexpected AUTH frame"),
        ),
      );
      return;
    }

    let token: Buffer;
    try {
      token = decodeAuthPayload(frame.payload);
    } catch (err) {
      const authErr =
        err instanceof Error ? err : new MuxProtocolError("INVALID_AUTH_TOKEN", String(err));
      this.failPendingAuth(authErr);
      this.flushAndDestroy(
        encodeFrame(FrameType.AUTH_ERR, 0, encodeErrorPayload("INVALID_AUTH_TOKEN", authErr.message)),
        authErr,
      );
      return;
    }

    Promise.resolve(auth.validateToken(token)).then(
      (valid) => {
        if (this.closed || this.closing || this.pendingAuth !== auth) {
          return;
        }
        if (valid) {
          this.pendingAuth = null;
          if (auth.timer) clearTimeout(auth.timer);
          this.authenticated = true;
          this.writeFrame(encodeFrame(FrameType.AUTH_OK, 0));
          this.startHeartbeat();
          auth.resolve();
        } else {
          const rejectErr = new MuxProtocolError("INVALID_TOKEN", "Tunnel authentication failed");
          this.failPendingAuth(rejectErr);
          this.flushAndDestroy(
            encodeFrame(
              FrameType.AUTH_ERR,
              0,
              encodeErrorPayload("INVALID_TOKEN", rejectErr.message),
            ),
            rejectErr,
          );
        }
      },
      (err: unknown) => {
        if (this.closed || this.closing || this.pendingAuth !== auth) {
          return;
        }
        const rejectErr =
          err instanceof Error ? err : new MuxProtocolError("AUTH_ERROR", String(err));
        this.failPendingAuth(rejectErr);
        this.flushAndDestroy(
          encodeFrame(FrameType.AUTH_ERR, 0, encodeErrorPayload("AUTH_ERROR", rejectErr.message)),
          rejectErr,
        );
      },
    );
  }

  private handleAuthOkFrame(): void {
    const auth = this.pendingAuth;
    if (!auth || auth.role !== "client") {
      return;
    }
    this.pendingAuth = null;
    if (auth.timer) clearTimeout(auth.timer);
    this.authenticated = true;
    this.startHeartbeat();
    auth.resolve();
  }

  private handleAuthErrFrame(frame: MuxFrame): void {
    const { code, message } = decodeErrorPayload(frame.payload);
    const err = new MuxProtocolError(code, message || "Authentication rejected by server");
    this.failPendingAuth(err);
    this.destroy(err);
  }

  private handleOpenFrame(frame: MuxFrame): void {
    const streamId = frame.streamId;
    if (streamId === 0 || this.streams.has(streamId) || this.pendingAccepts.has(streamId)) {
      this.writeFrame(
        encodeFrame(
          FrameType.OPEN_ERR,
          streamId,
          encodeErrorPayload("INVALID_STREAM_ID", `Invalid or duplicate streamId: ${streamId}`),
        ),
      );
      return;
    }

    let target: OpenTarget;
    try {
      target = decodeOpenPayload(frame.payload);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.writeFrame(
        encodeFrame(FrameType.OPEN_ERR, streamId, encodeErrorPayload("INVALID_OPEN_PAYLOAD", msg)),
      );
      return;
    }

    if (this.listenerCount("stream") === 0) {
      this.writeFrame(
        encodeFrame(
          FrameType.OPEN_ERR,
          streamId,
          encodeErrorPayload("NO_HANDLER", "No stream handler registered"),
        ),
      );
      return;
    }

    const stream = this.createStream(streamId);
    let settled = false;

    const cancel = (err: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      this.pendingAccepts.delete(streamId);
      stream.handleSessionClosed(err);
    };

    this.pendingAccepts.set(streamId, { stream, cancel });

    const accept: StreamAcceptFn = () => {
      if (settled || this.closed || !this.pendingAccepts.has(streamId)) {
        return false;
      }
      settled = true;
      this.pendingAccepts.delete(streamId);
      this.streams.set(streamId, stream);
      this.writeFrame(encodeFrame(FrameType.OPEN_OK, streamId));
      return true;
    };

    const reject: StreamRejectFn = (code: string, message: string) => {
      if (settled || this.closed || !this.pendingAccepts.has(streamId)) {
        return;
      }
      settled = true;
      this.pendingAccepts.delete(streamId);
      this.writeFrame(
        encodeFrame(FrameType.OPEN_ERR, streamId, encodeErrorPayload(code, message)),
      );
      stream.handleSessionClosed(new MuxOpenError(code, message || code));
    };

    this.emit("stream", stream, target, accept, reject);
  }

  private handleOpenOkFrame(frame: MuxFrame): void {
    const pending = this.pendingOpens.get(frame.streamId);
    if (!pending) {
      // Stream open timed out or was cancelled; notify peer to release resources
      this.writeFrame(
        encodeFrame(FrameType.RST, frame.streamId, encodeErrorPayload("UNKNOWN_STREAM", "Late OPEN_OK")),
      );
      return;
    }

    this.pendingOpens.delete(frame.streamId);
    if (pending.timer) {
      clearTimeout(pending.timer);
    }

    const stream = this.createStream(frame.streamId);
    this.streams.set(frame.streamId, stream);
    if (this.batchOpenResolutions !== null) {
      this.batchOpenResolutions.push({
        streamId: frame.streamId,
        stream,
        resolve: pending.resolve,
        reject: pending.reject,
      });
    } else {
      pending.resolve(stream);
    }
  }

  private handleOpenErrFrame(frame: MuxFrame): void {
    const pending = this.pendingOpens.get(frame.streamId);
    if (!pending) {
      return;
    }
    this.pendingOpens.delete(frame.streamId);
    if (pending.timer) {
      clearTimeout(pending.timer);
    }
    const { code, message } = decodeErrorPayload(frame.payload);
    pending.reject(new MuxOpenError(code, message || `Stream open failed: ${code}`));
  }

  private handleDataFrame(frame: MuxFrame): void {
    const stream = this.streams.get(frame.streamId);
    if (!stream) {
      return;
    }
    stream.handleInboundData(frame.payload);
  }

  private handleWindowUpdateFrame(frame: MuxFrame): void {
    const stream = this.streams.get(frame.streamId);
    if (!stream) {
      return;
    }
    let increment: number;
    try {
      increment = decodeWindowUpdatePayload(frame.payload);
    } catch (err) {
      const protocolErr =
        err instanceof Error ? err : new MuxProtocolError("INVALID_WINDOW_UPDATE", String(err));
      this.emitErrorIfObserved(protocolErr);
      this.destroy(protocolErr);
      return;
    }
    stream.handleWindowUpdate(increment);
  }

  private handleFinFrame(frame: MuxFrame): void {
    const stream = this.streams.get(frame.streamId);
    if (!stream) {
      return;
    }
    stream.handleRemoteFin();
  }

  private handleRstFrame(frame: MuxFrame): void {
    const pending = this.pendingOpens.get(frame.streamId);
    if (pending) {
      this.pendingOpens.delete(frame.streamId);
      if (pending.timer) clearTimeout(pending.timer);
      const { code, message } = decodeErrorPayload(frame.payload);
      pending.reject(new MuxOpenError(code, message || "Stream reset before open"));
      return;
    }

    const pendingAccept = this.pendingAccepts.get(frame.streamId);
    if (pendingAccept) {
      const { message } = decodeErrorPayload(frame.payload);
      pendingAccept.cancel(new MuxResetError(message || "Stream reset before accept"));
      return;
    }

    const stream = this.streams.get(frame.streamId);
    if (!stream) {
      return;
    }
    const { message } = decodeErrorPayload(frame.payload);
    stream.handleRemoteRst(message);
  }

  private handlePingFrame(frame: MuxFrame): void {
    this.writeFrame(encodeFrame(FrameType.PONG, 0, frame.payload));
  }

  private handlePongFrame(frame: MuxFrame): void {
    if (!this.pendingPing) {
      return;
    }
    const decoded = decodePingPayload(frame.payload);
    if (decoded.seq !== 0 && decoded.seq !== this.pendingPing.seq) {
      return;
    }
    const elapsed = Math.max(0, Date.now() - this.pendingPing.sentAt);
    clearTimeout(this.pendingPing.timer);
    this.pendingPing = null;
    this.rttMs = elapsed;
    this.emit("rtt", elapsed);
  }

  private flushAndDestroy(frameBuf: Buffer, err: Error): void {
    if (this.closed || this.closing) {
      return;
    }
    this.closing = true;
    if (this.socket.destroyed || !this.socket.writable) {
      this.destroy(err);
      return;
    }
    let finished = false;
    const finish = (): void => {
      if (finished) {
        return;
      }
      finished = true;
      clearTimeout(fallbackTimer);
      this.destroy(err);
    };
    const fallbackTimer = setTimeout(finish, 100);
    fallbackTimer.unref?.();
    this.socket.write(frameBuf, finish);
  }

  private failPendingAuth(err: Error): void {
    const auth = this.pendingAuth;
    if (!auth) {
      return;
    }
    this.pendingAuth = null;
    if (auth.timer) {
      clearTimeout(auth.timer);
    }
    auth.reject(err);
  }

  private emitErrorIfObserved(err: Error): void {
    if (this.listenerCount("error") > 0) {
      this.emit("error", err);
    }
  }

  private teardown(err: Error): void {
    if (this.closed) {
      return;
    }
    this.closed = true;

    this.stopHeartbeat();
    this.failPendingAuth(err);

    this.socket.off("data", this.onSocketDataBound);
    this.socket.off("drain", this.onSocketDrainBound);
    this.socket.off("end", this.onSocketEndBound);
    this.socket.off("close", this.onSocketCloseBound);
    this.socket.off("error", this.onSocketErrorBound);

    this.flushDrainWaiters(err);

    for (const [, pending] of this.pendingOpens) {
      if (pending.timer) {
        clearTimeout(pending.timer);
      }
      pending.reject(new MuxOpenError("SESSION_CLOSED", err.message));
    }
    this.pendingOpens.clear();

    const pendingAcceptList = [...this.pendingAccepts.values()];
    this.pendingAccepts.clear();
    for (const entry of pendingAcceptList) {
      entry.cancel(err);
    }

    const openStreams = [...this.streams.values()];
    this.streams.clear();
    for (const stream of openStreams) {
      stream.handleSessionClosed(err);
    }

    this.decoder.reset();
    this.emit("close");
  }
}
