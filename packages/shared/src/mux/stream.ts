import { Duplex } from "node:stream";
import { MuxResetError } from "./protocol.ts";

export const DEFAULT_INITIAL_WINDOW_SIZE = 512 * 1024;
export const DEFAULT_WINDOW_UPDATE_THRESHOLD = 256 * 1024;
export const DEFAULT_MAX_DATA_CHUNK_SIZE = 32 * 1024;

export interface MuxStreamController {
  sendData(streamId: number, chunk: Buffer, cb: (err?: Error | null) => void): void;
  sendWindowUpdate(streamId: number, increment: number): void;
  sendFin(streamId: number): void;
  sendRst(streamId: number, reason?: string): void;
  onStreamClosed(streamId: number): void;
}

export interface MuxStreamOptions {
  streamId: number;
  controller: MuxStreamController;
  initialWindowSize?: number;
  windowUpdateThreshold?: number;
  maxDataChunkSize?: number;
}

interface PendingWrite {
  chunk: Buffer;
  offset: number;
  callback: (err?: Error | null) => void;
}

/**
 * Credit-based flow-controlled Duplex stream multiplexed over a single TCP tunnel.
 *
 * Guarantees:
 * - True TCP half-close via FIN (`allowHalfOpen: true`).
 * - Bounded memory on both sender and receiver via per-stream credit windows and Node stream backpressure.
 * - ZERO per-stream idle timeout (long-lived silent SSE / gRPC / HTTP2 / autocomplete streams stay alive indefinitely).
 */
export class MuxStream extends Duplex {
  readonly streamId: number;

  private readonly controller: MuxStreamController;
  private readonly initialWindowSize: number;
  private readonly windowUpdateThreshold: number;
  private readonly maxDataChunkSize: number;

  // Outbound state
  private sendWindow: number;
  private pendingWrite: PendingWrite | null = null;
  private flushingWrite = false;
  private awaitingTransportDrain = false;
  private localFinSent = false;

  // Inbound state
  private recvWindow: number;
  private readonly inboundQueue: Buffer[] = [];
  private inboundQueuedBytes = 0;
  private unackedConsumedBytes = 0;
  private reading = false;
  private remoteFinReceived = false;
  private eofPushed = false;

  // Lifecycle state
  private isReset = false;
  private closedNotified = false;
  private earlyError: Error | null = null;
  private readonly onEarlyError: (err: Error) => void;
  private readonly onNewListener: (
    event: string | symbol,
    listener: (...args: unknown[]) => void,
  ) => void;

  constructor(options: MuxStreamOptions) {
    const initialWindowSize = options.initialWindowSize ?? DEFAULT_INITIAL_WINDOW_SIZE;
    const windowUpdateThreshold = Math.min(
      options.windowUpdateThreshold ?? DEFAULT_WINDOW_UPDATE_THRESHOLD,
      Math.max(1, Math.floor(initialWindowSize / 2)),
    );
    const readableHighWaterMark = Math.min(
      64 * 1024,
      Math.max(4 * 1024, Math.floor(initialWindowSize / 4)),
    );

    super({
      allowHalfOpen: true,
      readableHighWaterMark,
      writableHighWaterMark: readableHighWaterMark,
    });

    this.streamId = options.streamId;
    this.controller = options.controller;
    this.initialWindowSize = initialWindowSize;
    this.windowUpdateThreshold = windowUpdateThreshold;
    this.maxDataChunkSize = options.maxDataChunkSize ?? DEFAULT_MAX_DATA_CHUNK_SIZE;

    this.sendWindow = this.initialWindowSize;
    this.recvWindow = this.initialWindowSize;

    // Early-error guard: prevents uncaught "Unhandled 'error' event" crashes if a stream
    // is reset/destroyed before the caller has had a microtask to attach an 'error' listener.
    // Automatically detaches as soon as the caller registers its own 'error' listener.
    this.onEarlyError = (err: Error) => {
      this.earlyError = err;
    };
    this.onNewListener = (event, listener) => {
      if (event === "error" && listener !== this.onEarlyError) {
        this.off("error", this.onEarlyError);
        this.off("newListener", this.onNewListener);
      }
    };
    this.on("error", this.onEarlyError);
    this.on("newListener", this.onNewListener);
  }

  get currentSendWindow(): number {
    return this.sendWindow;
  }

  get currentRecvWindow(): number {
    return this.recvWindow;
  }

  /**
   * Error captured before any user `'error'` listener was attached (if any).
   */
  get capturedEarlyError(): Error | null {
    return this.earlyError;
  }

  /**
   * Preserves TCP half-open semantics for `for await (const chunk of stream)`:
   * Node's default `Readable[Symbol.asyncIterator]` destroys the Duplex with `ABORT_ERR`
   * on readable EOF even when `allowHalfOpen: true` and the writable side is still open.
   */
  override [Symbol.asyncIterator](): ReturnType<Duplex[typeof Symbol.asyncIterator]> {
    return this.iterator({ destroyOnReturn: false });
  }

  /**
   * Abruptly aborts this stream, sending RST to peer and destroying both sides.
   */
  reset(reason = "Stream reset"): void {
    if (this.isReset) {
      return;
    }
    this.isReset = true;
    this.controller.sendRst(this.streamId, reason);
    const err = new MuxResetError(reason);
    this.failPendingWrite(err);
    this.inboundQueue.length = 0;
    this.inboundQueuedBytes = 0;
    this.notifyClosedOnce();
    if (!this.destroyed) {
      this.destroy(err);
    }
  }

  /** @internal Invoked by MuxSession when a DATA frame arrives for this stream. */
  handleInboundData(payload: Buffer): void {
    if (this.isReset || this.destroyed) {
      return;
    }
    if (this.remoteFinReceived) {
      this.reset("Received DATA after remote FIN");
      return;
    }
    if (payload.length === 0) {
      return;
    }
    if (payload.length > this.recvWindow) {
      this.reset(
        `Flow control violation: received ${payload.length} bytes with recvWindow ${this.recvWindow}`,
      );
      return;
    }

    this.recvWindow -= payload.length;
    this.inboundQueue.push(payload);
    this.inboundQueuedBytes += payload.length;
    this.drainInbound();
  }

  /** @internal Invoked by MuxSession when a WINDOW_UPDATE frame arrives for this stream. */
  handleWindowUpdate(increment: number): void {
    if (this.isReset || this.destroyed || this.localFinSent) {
      return;
    }
    this.sendWindow += increment;
    this.flushPendingWrite();
  }

  /** @internal Invoked by MuxSession when a FIN frame arrives for this stream. */
  handleRemoteFin(): void {
    if (this.isReset || this.remoteFinReceived) {
      return;
    }
    this.remoteFinReceived = true;
    this.drainInbound();
    this.checkGracefulClose();
  }

  /** @internal Invoked by MuxSession when an RST frame arrives from peer. */
  handleRemoteRst(reason?: string): void {
    if (this.isReset) {
      return;
    }
    this.isReset = true;
    const err = new MuxResetError(reason && reason.length > 0 ? reason : "Stream reset by peer");
    this.failPendingWrite(err);
    this.inboundQueue.length = 0;
    this.inboundQueuedBytes = 0;
    this.notifyClosedOnce();
    if (!this.destroyed) {
      this.destroy(err);
    }
  }

  /** @internal Invoked by MuxSession when the underlying tunnel closes unexpectedly. */
  handleSessionClosed(err?: Error): void {
    if (this.isReset) {
      return;
    }
    this.isReset = true;
    const closeErr = err ?? new MuxResetError("Tunnel session closed");
    this.failPendingWrite(closeErr);
    this.inboundQueue.length = 0;
    this.inboundQueuedBytes = 0;
    this.notifyClosedOnce();
    if (!this.destroyed) {
      this.destroy(closeErr);
    }
  }

  override _read(_size: number): void {
    this.reading = true;
    this.drainInbound();
  }

  override _write(
    chunk: Buffer | string,
    encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    if (this.isReset || this.destroyed) {
      callback(new MuxResetError("Cannot write to reset/destroyed stream"));
      return;
    }
    if (this.localFinSent) {
      callback(new Error("Cannot write after FIN"));
      return;
    }

    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
    if (buf.length === 0) {
      callback();
      return;
    }

    this.pendingWrite = {
      chunk: buf,
      offset: 0,
      callback,
    };
    this.flushPendingWrite();
  }

  override _final(callback: (error?: Error | null) => void): void {
    if (this.isReset || this.destroyed) {
      callback();
      return;
    }
    if (!this.localFinSent) {
      this.localFinSent = true;
      this.controller.sendFin(this.streamId);
    }
    callback();
    this.checkGracefulClose();
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    const gracefullyFinished = this.localFinSent && this.remoteFinReceived && this.eofPushed;
    if (!this.isReset && !gracefullyFinished) {
      this.isReset = true;
      this.controller.sendRst(this.streamId, error?.message ?? "Stream destroyed");
    }

    this.failPendingWrite(error ?? new MuxResetError("Stream destroyed"));
    this.inboundQueue.length = 0;
    this.inboundQueuedBytes = 0;
    this.notifyClosedOnce();
    callback(error);
  }

  private flushPendingWrite(): void {
    if (this.flushingWrite || this.awaitingTransportDrain) {
      return;
    }
    this.flushingWrite = true;

    try {
      while (this.pendingWrite !== null && !this.isReset && !this.destroyed) {
        if (this.sendWindow <= 0) {
          // Backpressure: wait for peer WINDOW_UPDATE before completing _write callback.
          break;
        }

        const pw = this.pendingWrite;
        const remaining = pw.chunk.length - pw.offset;
        const toSend = Math.min(remaining, this.sendWindow, this.maxDataChunkSize);
        const slice = pw.chunk.subarray(pw.offset, pw.offset + toSend);

        this.sendWindow -= toSend;
        pw.offset += toSend;

        const isLastSlice = pw.offset >= pw.chunk.length;
        let inSyncCall = true;
        let syncCompleted = false;
        let syncError: Error | null = null;

        this.awaitingTransportDrain = true;
        this.controller.sendData(this.streamId, slice, (err) => {
          this.awaitingTransportDrain = false;
          if (inSyncCall) {
            syncCompleted = true;
            syncError = err ?? null;
            return;
          }
          if (err) {
            this.failPendingWrite(err);
            return;
          }
          if (isLastSlice && this.pendingWrite === pw) {
            this.pendingWrite = null;
            pw.callback(null);
          } else {
            this.flushPendingWrite();
          }
        });
        inSyncCall = false;

        if (!syncCompleted) {
          // Underlying TCP socket is backpressured; callback will resume flushPendingWrite on drain.
          break;
        }

        if (syncError) {
          this.failPendingWrite(syncError);
          break;
        }

        if (isLastSlice && this.pendingWrite === pw) {
          this.pendingWrite = null;
          pw.callback(null);
        }
      }
    } finally {
      this.flushingWrite = false;
    }
  }

  private drainInbound(): void {
    if (this.isReset || this.destroyed) {
      return;
    }

    while (this.reading && this.inboundQueue.length > 0) {
      const next = this.inboundQueue.shift();
      if (!next) {
        break;
      }
      this.inboundQueuedBytes -= next.length;
      this.unackedConsumedBytes += next.length;

      const canPushMore = this.push(next);
      if (!canPushMore) {
        this.reading = false;
      }
    }

    // Replenish peer send window once consumer has drained enough bytes.
    if (
      this.unackedConsumedBytes >= this.windowUpdateThreshold &&
      !this.remoteFinReceived &&
      !this.isReset &&
      !this.destroyed
    ) {
      const increment = this.unackedConsumedBytes;
      this.unackedConsumedBytes = 0;
      this.recvWindow += increment;
      this.controller.sendWindowUpdate(this.streamId, increment);
    }

    // Push EOF once all buffered inbound data has been delivered and remote sent FIN.
    if (this.remoteFinReceived && !this.eofPushed && this.inboundQueue.length === 0) {
      this.eofPushed = true;
      this.push(null);
      this.checkGracefulClose();
    }
  }

  private checkGracefulClose(): void {
    if (this.localFinSent && this.remoteFinReceived && this.eofPushed) {
      this.notifyClosedOnce();
    }
  }

  private failPendingWrite(err: Error): void {
    const pw = this.pendingWrite;
    if (pw) {
      this.pendingWrite = null;
      pw.callback(err);
    }
  }

  private notifyClosedOnce(): void {
    if (!this.closedNotified) {
      this.closedNotified = true;
      this.controller.onStreamClosed(this.streamId);
    }
  }
}
