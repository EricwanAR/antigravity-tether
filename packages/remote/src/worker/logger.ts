import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_LOG_LEVEL,
  type DaemonLogEntry,
  type LogLevel,
} from "@antigravity-tether/shared";

export const DEFAULT_DAEMON_LOG_MAX_BYTES = 2 * 1024 * 1024; // 2 MiB
export const DEFAULT_DAEMON_LOG_RECENT_ENTRIES = 200;

export interface DaemonLoggerOptions {
  logFilePath: string;
  level?: LogLevel;
  maxBytes?: number;
  maxRecentEntries?: number;
  onEmit?: (entry: DaemonLogEntry) => void;
}

export interface DaemonLoggerHealthInfo {
  logFilePath: string;
  level: LogLevel;
  exists: boolean;
  sizeBytes: number;
  maxBytes: number;
  mode: number | null;
  modeOk: boolean;
  lastWriteError: string | null;
  lastRotateError: string | null;
}

const LOG_LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

/**
 * Dual-track asynchronous logger for the detached remote proxy daemon:
 * 1. Maintains a persistent `0600` file descriptor with a single in-flight async `fs.write`
 *    drain loop and automatic size-based rotation (`logFilePath` -> `${logFilePath}.1`, keeping 1 backup),
 *    so high-volume logging never blocks the data-plane event loop.
 * 2. Exposes `flushSync()` / `closeSync()` so graceful shutdown and fatal crash handlers
 *    (`SIGTERM`, `SIGINT`, `uncaughtException`, `unhandledRejection`) never lose final log lines.
 * 3. Retains an in-memory ring buffer of recent entries and invokes `onEmit` so live logs
 *    stream over Unix Domain Socket to VS Code's `LogOutputChannel`.
 *
 * Pure Node.js (zero `vscode` imports) and guaranteed never to throw on filesystem errors.
 */
export class DaemonLogger {
  private readonly logFilePath: string;
  private readonly maxBytes: number;
  private readonly maxRecentEntries: number;
  private readonly onEmit?: (entry: DaemonLogEntry) => void;

  private level: LogLevel;
  private readonly recent: DaemonLogEntry[] = [];
  private readonly queue: Buffer[] = [];
  private fd: number | null = null;
  private writing = false;
  private closed = false;
  private closePending = false;
  private initializedDir = false;
  private currentFileBytes = 0;
  private lastWriteError: string | null = null;
  private lastRotateError: string | null = null;

  constructor(options: DaemonLoggerOptions) {
    this.logFilePath = options.logFilePath;
    this.level = options.level ?? DEFAULT_LOG_LEVEL;
    this.maxBytes = Math.max(1024, options.maxBytes ?? DEFAULT_DAEMON_LOG_MAX_BYTES);
    this.maxRecentEntries = Math.max(1, options.maxRecentEntries ?? DEFAULT_DAEMON_LOG_RECENT_ENTRIES);
    this.onEmit = options.onEmit;

    try {
      const stat = fs.statSync(this.logFilePath);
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
      const stat = fs.statSync(this.logFilePath);
      if (stat.isFile()) {
        this.currentFileBytes = stat.size;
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
      const stat = fs.statSync(this.logFilePath);
      if (stat.isFile()) {
        exists = true;
        sizeBytes = stat.size;
        this.currentFileBytes = stat.size;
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
    if (!this.closed) {
      this.queue.push(buf);
      this.drainAsync();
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
   * Synchronously flushes all queued log lines directly to disk (rotating safely if needed).
   * Intended for graceful shutdown, `SIGTERM`/`SIGINT`, `uncaughtException`, `unhandledRejection`,
   * and deterministic test assertions. Never throws.
   */
  flushSync(): void {
    while (this.queue.length > 0) {
      const batch = this.takeNextBatch();
      if (batch === null) {
        break;
      }

      if (this.currentFileBytes > 0 && this.currentFileBytes + batch.length > this.maxBytes) {
        this.rotateFileSync();
      }

      const fd = this.ensureFdSync();
      if (fd === null) {
        // Cannot open file (error already recorded); drop remaining queue to avoid spin
        this.queue.length = 0;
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
        this.closeFdSync();
        this.queue.length = 0;
        return;
      }
    }
  }

  /**
   * Synchronously flushes pending entries and closes the persistent log file descriptor.
   */
  closeSync(): void {
    this.flushSync();
    this.closed = true;
    if (this.writing) {
      this.closePending = true;
    } else {
      this.closeFdSync();
    }
  }

  private takeNextBatch(): Buffer | null {
    const first = this.queue.shift();
    if (!first) {
      return null;
    }

    // Coalesce consecutive queued lines while respecting rotation boundary (maxBytes)
    const maxBatchBytes = Math.min(64 * 1024, this.maxBytes);
    let total = first.length;
    const chunks: Buffer[] = [first];

    while (this.queue.length > 0) {
      const peek = this.queue[0];
      if (!peek) {
        break;
      }
      if (total + peek.length > maxBatchBytes) {
        break;
      }
      if (this.currentFileBytes > 0 && this.currentFileBytes + total + peek.length > this.maxBytes) {
        break;
      }
      this.queue.shift();
      chunks.push(peek);
      total += peek.length;
    }

    return chunks.length === 1 ? first : Buffer.concat(chunks, total);
  }

  private drainAsync(): void {
    if (this.writing || this.closed || this.queue.length === 0) {
      return;
    }

    const batch = this.takeNextBatch();
    if (batch === null) {
      return;
    }

    if (this.currentFileBytes > 0 && this.currentFileBytes + batch.length > this.maxBytes) {
      this.rotateFileSync();
    }

    const fd = this.ensureFdSync();
    if (fd === null) {
      // Open failed (lastWriteError already recorded synchronously); discard pending lines
      this.queue.length = 0;
      return;
    }

    this.writing = true;
    fs.write(fd, batch, 0, batch.length, null, (err, bytesWritten) => {
      this.writing = false;

      if (err) {
        this.lastWriteError = err.message;
        this.closeFdSync();
      } else {
        this.lastWriteError = null;
        this.currentFileBytes += bytesWritten;
        if (bytesWritten < batch.length) {
          this.queue.unshift(batch.subarray(bytesWritten));
        }
      }

      if (this.closePending || this.closed) {
        this.closePending = false;
        this.closeFdSync();
        return;
      }

      if (this.queue.length > 0) {
        this.drainAsync();
      }
    });
  }

  private ensureFdSync(): number | null {
    if (this.fd !== null) {
      return this.fd;
    }

    try {
      if (!this.initializedDir) {
        const dir = path.dirname(this.logFilePath);
        if (dir && dir !== ".") {
          fs.mkdirSync(dir, { recursive: true });
        }
        this.initializedDir = true;
      }

      const existed = fs.existsSync(this.logFilePath);
      const fd = fs.openSync(this.logFilePath, "a", 0o600);
      if (!existed) {
        try {
          fs.chmodSync(this.logFilePath, 0o600);
        } catch {
          // Best-effort on non-POSIX filesystems
        }
      }
      try {
        const stat = fs.fstatSync(fd);
        this.currentFileBytes = stat.size;
      } catch {
        // Keep tracked count
      }
      this.fd = fd;
      this.lastWriteError = null;
      return fd;
    } catch (err) {
      this.lastWriteError = err instanceof Error ? err.message : String(err);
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
      if (fs.existsSync(backupPath)) {
        fs.unlinkSync(backupPath);
      }
    } catch (err) {
      this.lastRotateError = err instanceof Error ? err.message : String(err);
    }

    try {
      if (fs.existsSync(this.logFilePath)) {
        fs.renameSync(this.logFilePath, backupPath);
        try {
          fs.chmodSync(backupPath, 0o600);
        } catch {
          // Best-effort
        }
      }
      this.lastRotateError = null;
    } catch (err) {
      this.lastRotateError = err instanceof Error ? err.message : String(err);
    }

    this.currentFileBytes = 0;
  }
}
