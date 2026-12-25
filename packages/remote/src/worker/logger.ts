import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_LOG_LEVEL,
  type DaemonLogEntry,
  type LogLevel,
} from "@antigravity-tether/shared";

export const DEFAULT_DAEMON_LOG_MAX_BYTES = 2 * 1024 * 1024; // 2 MiB
export const DEFAULT_DAEMON_LOG_MAX_QUEUE_BYTES = 2 * 1024 * 1024; // 2 MiB
export const DEFAULT_DAEMON_LOG_RECENT_ENTRIES = 200;

export type AsyncFsWriteFn = (
  fd: number,
  buffer: Buffer,
  offset: number,
  length: number,
  position: number | null,
  callback: (err: NodeJS.ErrnoException | null, bytesWritten: number, buffer: Buffer) => void,
) => void;

export interface DaemonLoggerOptions {
  logFilePath: string;
  level?: LogLevel;
  maxBytes?: number;
  maxQueueBytes?: number;
  maxRecentEntries?: number;
  onEmit?: (entry: DaemonLogEntry) => void;
  /** Optional injectable async write function for deterministic unit tests (default `fs.write`). */
  writeAsync?: AsyncFsWriteFn;
}

export interface DaemonLoggerHealthInfo {
  logFilePath: string;
  level: LogLevel;
  exists: boolean;
  sizeBytes: number;
  maxBytes: number;
  mode: number | null;
  modeOk: boolean;
  queuedBytes: number;
  droppedCount: number;
  lastWriteError: string | null;
  lastRotateError: string | null;
}

interface QueuedLogChunk {
  level: LogLevel;
  buf: Buffer;
}

const LOG_LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

/**
 * Dual-track asynchronous logger for the detached remote proxy daemon:
 * 1. Maintains a persistent `0600` regular-file FD (opened with `O_NOFOLLOW`, verified via
 *    `fstatSync` + `fchmodSync`) with a byte-bounded FIFO queue (`maxQueueBytes`), single
 *    in-flight async `fs.write` drain loop (handling short writes cleanly), and serialized
 *    size-based rotation (`logFilePath` -> `${logFilePath}.1`, keeping 1 backup).
 * 2. Exposes awaitable `flush()` / `close()` for graceful shutdown (strict FIFO ordering with
 *    any in-flight async write), plus emergency synchronous `flushSync()` / `closeSync()` for
 *    fatal crash handlers.
 * 3. Retains an in-memory ring buffer of recent entries and invokes `onEmit` so live logs
 *    stream over Unix Domain Socket to VS Code's `LogOutputChannel`.
 *
 * Pure Node.js (zero `vscode` imports) and guaranteed never to throw on filesystem errors.
 */
export class DaemonLogger {
  private readonly logFilePath: string;
  private readonly maxBytes: number;
  private readonly maxQueueBytes: number;
  private readonly maxRecentEntries: number;
  private readonly onEmit?: (entry: DaemonLogEntry) => void;
  private readonly writeAsync: AsyncFsWriteFn;

  private level: LogLevel;
  private readonly recent: DaemonLogEntry[] = [];
  private readonly queue: QueuedLogChunk[] = [];
  private queuedBytes = 0;
  private droppedCount = 0;

  private fd: number | null = null;
  private drainPromise: Promise<void> | null = null;
  private closing = false;
  private closed = false;
  private fileWritesDisabled = false;
  private initializedDir = false;
  private currentFileBytes = 0;
  private lastWriteError: string | null = null;
  private lastRotateError: string | null = null;
  private drainImmediate: ReturnType<typeof setImmediate> | null = null;

  constructor(options: DaemonLoggerOptions) {
    this.logFilePath = options.logFilePath;
    this.level = options.level ?? DEFAULT_LOG_LEVEL;
    this.maxBytes = Math.max(1024, options.maxBytes ?? DEFAULT_DAEMON_LOG_MAX_BYTES);
    this.maxQueueBytes = Math.max(64, options.maxQueueBytes ?? DEFAULT_DAEMON_LOG_MAX_QUEUE_BYTES);
    this.maxRecentEntries = Math.max(1, options.maxRecentEntries ?? DEFAULT_DAEMON_LOG_RECENT_ENTRIES);
    this.onEmit = options.onEmit;
    this.writeAsync = options.writeAsync ?? fs.write;

    try {
      const stat = fs.lstatSync(this.logFilePath);
      if (stat.isFile()) {
        this.currentFileBytes = stat.size;
      }
    } catch {
      this.currentFileBytes = 0;
    }
  }

  getLogFilePath(): string {
    return this.logFilePath;
  }

  getLevel(): LogLevel {
    return this.level;
  }

  setLevel(level: LogLevel): void {
    this.level = level;
  }

  isLevelEnabled(level: LogLevel): boolean {
    return LOG_LEVEL_WEIGHT[level] >= LOG_LEVEL_WEIGHT[this.level];
  }

  getFileSizeBytes(): number {
    try {
      const stat = fs.lstatSync(this.logFilePath);
      if (stat.isFile()) {
        return stat.size;
      }
    } catch {
      // Fall back to tracked count
    }
    return this.currentFileBytes;
  }

  getHealthInfo(): DaemonLoggerHealthInfo {
    let exists = false;
    let sizeBytes = this.currentFileBytes;
    let mode: number | null = null;
    let modeOk = true;

    try {
      const stat = fs.lstatSync(this.logFilePath);
      if (stat.isFile()) {
        exists = true;
        sizeBytes = stat.size;
        mode = stat.mode & 0o777;
        modeOk = process.platform === "win32" ? true : mode === 0o600;
      } else {
        exists = true;
        mode = stat.mode & 0o777;
        modeOk = false;
      }
    } catch {
      exists = false;
      mode = null;
      modeOk = true;
    }

    return {
      logFilePath: this.logFilePath,
      level: this.level,
      exists,
      sizeBytes,
      maxBytes: this.maxBytes,
      mode,
      modeOk,
      queuedBytes: this.queuedBytes,
      droppedCount: this.droppedCount,
      lastWriteError: this.lastWriteError,
      lastRotateError: this.lastRotateError,
    };
  }

  getRecentLogs(limit?: number): DaemonLogEntry[] {
    if (limit === undefined || limit >= this.recent.length) {
      return this.recent.map((e) => ({ ...e }));
    }
    if (limit <= 0) {
      return [];
    }
    return this.recent.slice(this.recent.length - limit).map((e) => ({ ...e }));
  }

  log(level: LogLevel, message: string): void {
    if (!this.isLevelEnabled(level)) {
      return;
    }

    const timestamp = Date.now();
    const entry: DaemonLogEntry = { timestamp, level, message };

    this.recent.push(entry);
    if (this.recent.length > this.maxRecentEntries) {
      this.recent.splice(0, this.recent.length - this.maxRecentEntries);
    }

    const iso = new Date(timestamp).toISOString();
    const buf = Buffer.from(`${iso} [${level.toUpperCase()}] ${message}\n`, "utf8");
    if (!this.closed && !this.closing && !this.fileWritesDisabled) {
      if (this.enqueueBounded(level, buf)) {
        this.scheduleDrain();
      }
    }

    try {
      this.onEmit?.(entry);
    } catch {
      // Never fail caller if emit callback throws
    }
  }

  debug(message: string): void {
    this.log("debug", message);
  }

  info(message: string): void {
    this.log("info", message);
  }

  warn(message: string): void {
    this.log("warn", message);
  }

  error(message: string): void {
    this.log("error", message);
  }

  /**
   * Cleanly awaits completion of any in-flight async `fs.write` and all queued
   * log batches in strict FIFO order without racing synchronous writes on the same FD.
   */
  async flush(): Promise<void> {
    if (this.drainImmediate !== null) {
      clearImmediate(this.drainImmediate);
      this.drainImmediate = null;
    }
    if (!this.drainPromise && this.queue.length > 0 && !this.fileWritesDisabled && !this.closed) {
      this.startDrain();
    }
    if (this.drainPromise) {
      await this.drainPromise;
    }
  }

  /**
   * Gracefully stops accepting new disk writes, awaits full FIFO flush of any
   * in-flight and queued log batches, and closes the persistent log FD.
   */
  async close(): Promise<void> {
    this.closing = true;
    await this.flush();
    this.closed = true;
    this.closeFdSync();
  }

  /**
   * Best-effort synchronous flush for fatal crash handlers (`uncaughtException`) and
   * synchronous assertions. Never throws.
   */
  flushSync(): void {
    if (this.drainImmediate !== null) {
      clearImmediate(this.drainImmediate);
      this.drainImmediate = null;
    }
    if (this.fileWritesDisabled) {
      this.clearQueue();
      return;
    }

    const asyncInFlight = this.drainPromise !== null;
    while (this.queue.length > 0) {
      const batch = this.takeNextBatch();
      if (batch === null) {
        break;
      }
      if (!asyncInFlight && this.currentFileBytes > 0 && this.currentFileBytes + batch.length > this.maxBytes) {
        this.rotateFileSync();
      }
      const fd = this.ensureFdSync();
      if (fd === null) {
        this.clearQueue();
        return;
      }
      try {
        let offset = 0;
        while (offset < batch.length) {
          const written = fs.writeSync(fd, batch, offset, batch.length - offset);
          if (written <= 0) {
            break;
          }
          offset += written;
          this.currentFileBytes += written;
        }
        this.lastWriteError = null;
      } catch (err) {
        this.lastWriteError = err instanceof Error ? err.message : String(err);
        if (!asyncInFlight) {
          this.closeFdSync();
        }
        this.clearQueue();
        return;
      }
    }
  }

  /**
   * Emergency synchronous close for fatal crash handlers.
   */
  closeSync(): void {
    this.closing = true;
    this.flushSync();
    this.closed = true;
    if (!this.drainPromise) {
      this.closeFdSync();
    }
  }

  private enqueueBounded(level: LogLevel, buf: Buffer): boolean {
    // Finding #8: Never evict lower-priority queued entries for a single oversized log entry
    if (buf.length > this.maxQueueBytes) {
      this.droppedCount += 1;
      return false;
    }

    if (this.queuedBytes + buf.length <= this.maxQueueBytes) {
      this.queue.push({ level, buf });
      this.queuedBytes += buf.length;
      return true;
    }

    // M7(a): Queue budget exceeded — drop debug entries immediately without evicting higher levels
    if (level === "debug") {
      this.droppedCount += 1;
      return false;
    }

    // Evict lower-priority queued entries (oldest debug first, then other strictly lower levels)
    const incomingWeight = LOG_LEVEL_WEIGHT[level];
    for (let targetWeight = 0; targetWeight < incomingWeight; targetWeight += 1) {
      let i = 0;
      while (i < this.queue.length && this.queuedBytes + buf.length > this.maxQueueBytes) {
        const item = this.queue[i];
        if (item && LOG_LEVEL_WEIGHT[item.level] === targetWeight) {
          this.queue.splice(i, 1);
          this.queuedBytes = Math.max(0, this.queuedBytes - item.buf.length);
          this.droppedCount += 1;
        } else {
          i += 1;
        }
      }
      if (this.queuedBytes + buf.length <= this.maxQueueBytes) {
        break;
      }
    }

    if (this.queuedBytes + buf.length > this.maxQueueBytes) {
      this.droppedCount += 1;
      return false;
    }

    this.queue.push({ level, buf });
    this.queuedBytes += buf.length;
    return true;
  }

  private clearQueue(): void {
    this.queue.length = 0;
    this.queuedBytes = 0;
  }

  private scheduleDrain(): void {
    if (this.drainPromise || this.drainImmediate !== null || this.fileWritesDisabled || this.closed) {
      return;
    }
    this.drainImmediate = setImmediate(() => {
      this.drainImmediate = null;
      this.startDrain();
    });
    this.drainImmediate.unref?.();
  }

  private takeNextBatch(): Buffer | null {
    const first = this.queue.shift();
    if (!first) {
      return null;
    }
    this.queuedBytes = Math.max(0, this.queuedBytes - first.buf.length);

    // Coalesce consecutive queued lines while respecting rotation boundary (maxBytes)
    const maxBatchBytes = Math.min(64 * 1024, this.maxBytes);
    let total = first.buf.length;
    const chunks: Buffer[] = [first.buf];

    while (this.queue.length > 0) {
      const peek = this.queue[0];
      if (!peek) {
        break;
      }
      if (total + peek.buf.length > maxBatchBytes) {
        break;
      }
      if (
        this.currentFileBytes > 0 &&
        this.currentFileBytes + total + peek.buf.length > this.maxBytes
      ) {
        break;
      }
      this.queue.shift();
      this.queuedBytes = Math.max(0, this.queuedBytes - peek.buf.length);
      chunks.push(peek.buf);
      total += peek.buf.length;
    }

    return chunks.length === 1 ? first.buf : Buffer.concat(chunks, total);
  }

  private writeBatchAsync(fd: number, batch: Buffer): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const writeRemainder = (offset: number): void => {
        this.writeAsync(fd, batch, offset, batch.length - offset, null, (err, bytesWritten) => {
          if (err) {
            reject(err);
            return;
          }
          if (bytesWritten <= 0) {
            reject(new Error("Log write returned 0 bytes"));
            return;
          }
          this.lastWriteError = null;
          this.currentFileBytes += bytesWritten;
          const nextOffset = offset + bytesWritten;
          if (nextOffset < batch.length) {
            writeRemainder(nextOffset);
            return;
          }
          resolve();
        });
      };
      writeRemainder(0);
    });
  }

  private startDrain(): void {
    if (this.drainPromise || this.closed || this.fileWritesDisabled) {
      return;
    }
    const run = (async (): Promise<void> => {
      try {
        while (!this.closed && !this.fileWritesDisabled && this.queue.length > 0) {
          const batch = this.takeNextBatch();
          if (batch === null) {
            break;
          }
          if (this.currentFileBytes > 0 && this.currentFileBytes + batch.length > this.maxBytes) {
            this.rotateFileSync();
          }
          const fd = this.ensureFdSync();
          if (fd === null) {
            this.clearQueue();
            return;
          }
          try {
            await this.writeBatchAsync(fd, batch);
          } catch (err) {
            this.lastWriteError = err instanceof Error ? err.message : String(err);
            this.closeFdSync();
            this.clearQueue();
            return;
          }
        }
      } finally {
        this.drainPromise = null;
        if (this.closing || this.closed) {
          this.closed = true;
          this.closeFdSync();
        }
      }
    })();
    this.drainPromise = run;
  }

  private ensureFdSync(): number | null {
    if (this.fileWritesDisabled) {
      return null;
    }
    if (this.fd !== null) {
      return this.fd;
    }

    let openedFd: number | null = null;
    try {
      if (!this.initializedDir) {
        const dir = path.dirname(this.logFilePath);
        if (dir && dir !== ".") {
          let dirStat: fs.Stats | null = null;
          try {
            dirStat = fs.lstatSync(dir);
          } catch (err) {
            if ((err as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
              throw err;
            }
          }
          if (dirStat === null) {
            fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
            dirStat = fs.lstatSync(dir);
          }
          if (dirStat.isSymbolicLink()) {
            throw new Error(`Refusing symlink log parent directory: ${dir}`);
          }
          if (!dirStat.isDirectory()) {
            throw new Error(`Refusing non-directory log parent: ${dir}`);
          }
        }
        this.initializedDir = true;
      }

      // L1: Open with O_NOFOLLOW (when available) + O_WRONLY | O_CREAT | O_APPEND,
      // verify regular file + ownership via fstatSync, and unconditionally tighten mode to 0600 via fchmodSync.
      const openFlags =
        fs.constants.O_WRONLY |
        fs.constants.O_CREAT |
        fs.constants.O_APPEND |
        (typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0);
      openedFd = fs.openSync(this.logFilePath, openFlags, 0o600);

      const stat = fs.fstatSync(openedFd);
      if (!stat.isFile()) {
        throw new Error(`Refusing to write log to non-regular file: ${this.logFilePath}`);
      }

      if (
        process.platform !== "win32" &&
        typeof process.getuid === "function" &&
        stat.uid !== process.getuid()
      ) {
        throw new Error(
          `Refusing to write log owned by uid ${stat.uid} (expected ${process.getuid()}): ${this.logFilePath}`,
        );
      }

      if (process.platform !== "win32" && (stat.mode & 0o777) !== 0o600) {
        fs.fchmodSync(openedFd, 0o600);
      }

      this.currentFileBytes = stat.size;
      this.fd = openedFd;
      this.lastWriteError = null;
      return openedFd;
    } catch (err) {
      if (openedFd !== null) {
        try {
          fs.closeSync(openedFd);
        } catch {
          // Ignore close errors
        }
      }
      this.lastWriteError = err instanceof Error ? err.message : String(err);
      this.fileWritesDisabled = true;
      return null;
    }
  }

  private closeFdSync(): void {
    if (this.fd !== null) {
      const fd = this.fd;
      this.fd = null;
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors
      }
    }
  }

  private rotateFileSync(): void {
    this.closeFdSync();

    const backupPath = `${this.logFilePath}.1`;
    try {
      fs.lstatSync(backupPath);
      fs.unlinkSync(backupPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "ENOENT") {
        this.lastRotateError = err instanceof Error ? err.message : String(err);
      }
    }

    try {
      const stat = fs.lstatSync(this.logFilePath);
      if (stat.isFile()) {
        fs.renameSync(this.logFilePath, backupPath);
        try {
          if (process.platform !== "win32") {
            fs.chmodSync(backupPath, 0o600);
          }
        } catch {
          // Best-effort
        }
      }
      this.lastRotateError = null;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "ENOENT") {
        this.lastRotateError = err instanceof Error ? err.message : String(err);
      }
    }

    this.currentFileBytes = 0;
  }
}
