import type net from "node:net";
import type { MuxSession } from "@antigravity-tether/shared";
import { TunnelUnavailableError } from "./http-proxy.ts";
import type { DaemonLogger } from "./logger.ts";

export const DEFAULT_MAX_BOOT_QUEUE_SIZE = 256;
export const DEFAULT_CORE_IDE_RESERVED_SLOTS = 64;
export const DEFAULT_BOOT_QUEUE_FLUSH_BATCH_SIZE = 16;

interface BootQueueEntry {
  resolve: (session: MuxSession) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  clientSocket: net.Socket;
  onClientClose: () => void;
}

export interface BootHoldQueueOptions {
  maxSize?: number;
  coreIdeReservedSlots?: number;
  flushBatchSize?: number;
  standbyGraceMs: number;
  getBootQueueTimeoutMs: () => number;
  getWindowCount: () => number;
  getAllWindowsDisconnectedAt: () => number | null;
  isStopping: () => boolean;
  getLogger: () => DaemonLogger;
  onQueueChanged: () => void;
}

/**
 * Bounded in-memory queue holding tunnel-bound client sockets while the reverse
 * Mux tunnel connects or reconnects, with reserved slots for core IDE/agy traffic
 * and a standby grace fast-fail rule for non-IDE requests.
 */
export class BootHoldQueue {
  private readonly entries = new Set<BootQueueEntry>();
  private readonly maxSize: number;
  private readonly coreIdeReservedSlots: number;
  private readonly flushBatchSize: number;
  private standbyGraceMs: number;
  private readonly getBootQueueTimeoutMs: () => number;
  private readonly getWindowCount: () => number;
  private readonly getAllWindowsDisconnectedAt: () => number | null;
  private readonly isStopping: () => boolean;
  private readonly getLogger: () => DaemonLogger;
  private readonly onQueueChanged: () => void;

  constructor(options: BootHoldQueueOptions) {
    this.maxSize = Math.max(1, options.maxSize ?? DEFAULT_MAX_BOOT_QUEUE_SIZE);
    this.coreIdeReservedSlots = Math.min(
      this.maxSize,
      Math.max(0, options.coreIdeReservedSlots ?? DEFAULT_CORE_IDE_RESERVED_SLOTS),
    );
    this.flushBatchSize = Math.max(
      1,
      options.flushBatchSize ?? DEFAULT_BOOT_QUEUE_FLUSH_BATCH_SIZE,
    );
    this.standbyGraceMs = options.standbyGraceMs;
    this.getBootQueueTimeoutMs = options.getBootQueueTimeoutMs;
    this.getWindowCount = options.getWindowCount;
    this.getAllWindowsDisconnectedAt = options.getAllWindowsDisconnectedAt;
    this.isStopping = options.isStopping;
    this.getLogger = options.getLogger;
    this.onQueueChanged = options.onQueueChanged;
  }

  get size(): number {
    return this.entries.size;
  }

  setStandbyGraceMs(ms: number): void {
    this.standbyGraceMs = ms;
  }

  enqueue(isCoreIde: boolean, clientSocket: net.Socket): Promise<MuxSession> {
    const logger = this.getLogger();

    // Standby 30s Grace Rule:
    // If all extension windows have been disconnected for > standbyGraceMs,
    // only hold IDE / agy core requests; non-IDE terminal requests fail fast with 503.
    const allDisconnectedAt = this.getAllWindowsDisconnectedAt();
    if (
      this.getWindowCount() === 0 &&
      allDisconnectedAt !== null &&
      Date.now() - allDisconnectedAt > this.standbyGraceMs &&
      !isCoreIde
    ) {
      logger.warn("Standby grace elapsed; rejecting non-IDE tunnel request fast (503)");
      return Promise.reject(
        new TunnelUnavailableError(
          "Reverse tunnel disconnected (standby grace elapsed); non-IDE request rejected",
          503,
        ),
      );
    }

    // H7: Bounded Boot Hold Queue with reserved slots for core IDE/agy requests
    const nonIdeCap = Math.max(0, this.maxSize - this.coreIdeReservedSlots);
    if (!isCoreIde && this.entries.size >= nonIdeCap) {
      logger.warn(
        `Boot Hold Queue non-IDE cap reached (queued=${this.entries.size}, cap=${nonIdeCap}); rejecting non-IDE request (503)`,
      );
      return Promise.reject(
        new TunnelUnavailableError("Boot Hold Queue capacity reached for non-IDE requests", 503),
      );
    }
    if (this.entries.size >= this.maxSize) {
      logger.warn(
        `Boot Hold Queue full (queued=${this.entries.size}, max=${this.maxSize}); rejecting request (503)`,
      );
      return Promise.reject(new TunnelUnavailableError("Boot Hold Queue is full", 503));
    }

    // Boot Hold Queue: hold socket in memory up to bootQueueTimeoutMs (O(1) Set tracking)
    const timeoutMs = this.getBootQueueTimeoutMs();
    return new Promise<MuxSession>((resolve, reject) => {
      const entry: BootQueueEntry = {
        resolve,
        reject,
        clientSocket,
        timer: setTimeout(() => {
          this.removeEntry(entry);
          this.getLogger().warn(
            `Boot Hold Queue timed out after ${timeoutMs}ms (remaining=${this.entries.size})`,
          );
          reject(
            new TunnelUnavailableError(
              `Timed out after ${timeoutMs}ms waiting for reverse tunnel in Boot Hold Queue`,
              503,
            ),
          );
          this.onQueueChanged();
        }, timeoutMs),
        onClientClose: () => {
          this.removeEntry(entry);
          reject(
            new TunnelUnavailableError(
              "Client disconnected while waiting in Boot Hold Queue",
              503,
            ),
          );
          this.onQueueChanged();
        },
      };

      entry.timer.unref?.();
      clientSocket.once("close", entry.onClientClose);
      this.entries.add(entry);
      logger.info(
        `Enqueued request in Boot Hold Queue (queued=${this.entries.size}, isCoreIde=${isCoreIde})`,
      );
      this.onQueueChanged();
    });
  }

  flush(session: MuxSession): void {
    if (this.entries.size === 0) {
      return;
    }
    const entries = [...this.entries];
    this.entries.clear();
    this.getLogger().info(
      `Flushing ${entries.length} request(s) from Boot Hold Queue in batches of ${this.flushBatchSize}`,
    );

    // Clear timers/listeners immediately while releasing connections in bounded setImmediate waves (H7)
    for (const entry of entries) {
      clearTimeout(entry.timer);
      entry.clientSocket.off("close", entry.onClientClose);
    }

    let offset = 0;
    const releaseBatch = (): void => {
      const end = Math.min(offset + this.flushBatchSize, entries.length);
      for (; offset < end; offset += 1) {
        const entry = entries[offset];
        if (!entry) continue;
        if (this.isStopping() || session.isClosed) {
          entry.reject(
            new TunnelUnavailableError("Reverse tunnel closed while flushing queue", 503),
          );
        } else if (entry.clientSocket.destroyed) {
          entry.reject(
            new TunnelUnavailableError("Client closed before tunnel became ready", 503),
          );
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

  rejectAll(err: Error): void {
    if (this.entries.size === 0) {
      return;
    }
    const entries = [...this.entries];
    this.entries.clear();
    for (const entry of entries) {
      clearTimeout(entry.timer);
      entry.clientSocket.off("close", entry.onClientClose);
      entry.reject(err);
    }
  }

  private removeEntry(entry: BootQueueEntry): void {
    clearTimeout(entry.timer);
    entry.clientSocket.off("close", entry.onClientClose);
    this.entries.delete(entry);
  }
}
