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

const LOG_LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

/**
 * Dual-track logger for the detached remote proxy daemon:
 * 1. Persists `0600` timestamped lines to `logFilePath` with automatic size-based rotation
 *    (`logFilePath` -> `${logFilePath}.1`, keeping 1 backup).
 * 2. Retains an in-memory ring buffer of recent entries and invokes `onEmit` so live logs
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
  private currentFileBytes = 0;
  private initializedFile = false;

  constructor(options: DaemonLoggerOptions) {
    this.logFilePath = options.logFilePath;
    this.level = options.level ?? DEFAULT_LOG_LEVEL;
    this.maxBytes = Math.max(1024, options.maxBytes ?? DEFAULT_DAEMON_LOG_MAX_BYTES);
    this.maxRecentEntries = Math.max(1, options.maxRecentEntries ?? DEFAULT_DAEMON_LOG_RECENT_ENTRIES);
    this.onEmit = options.onEmit;

    try {
      const stat = fs.statSync(this.logFilePath);
      this.currentFileBytes = stat.size;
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
      this.currentFileBytes = stat.size;
      return stat.size;
    } catch {
      return this.currentFileBytes;
    }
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

    this.writeLineToFile(timestamp, level, message);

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

  private writeLineToFile(timestamp: number, level: LogLevel, message: string): void {
    const iso = new Date(timestamp).toISOString();
    const line = `${iso} [${level.toUpperCase()}] ${message}\n`;
    const buf = Buffer.from(line, "utf8");

    try {
      if (!this.initializedFile) {
        const dir = path.dirname(this.logFilePath);
        if (dir && dir !== ".") {
          fs.mkdirSync(dir, { recursive: true });
        }
        this.initializedFile = true;
      }

      if (this.currentFileBytes > 0 && this.currentFileBytes + buf.length > this.maxBytes) {
        this.rotateFile();
      }

      const existed = fs.existsSync(this.logFilePath);
      const fd = fs.openSync(this.logFilePath, "a", 0o600);
      try {
        fs.writeSync(fd, buf);
      } finally {
        fs.closeSync(fd);
      }
      if (!existed) {
        try {
          fs.chmodSync(this.logFilePath, 0o600);
        } catch {
          // Best-effort on non-POSIX filesystems
        }
      }
      this.currentFileBytes += buf.length;
    } catch {
      // Never throw on filesystem errors
    }
  }

  private rotateFile(): void {
    const backupPath = `${this.logFilePath}.1`;
    try {
      if (fs.existsSync(backupPath)) {
        fs.unlinkSync(backupPath);
      }
    } catch {
      // Ignore cleanup failure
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
    } catch {
      // Ignore rename failure
    }

    this.currentFileBytes = 0;
  }
}
