import type { Writable } from "node:stream";
import type {
  DaemonRole,
  DaemonStatusSnapshot,
  LocalProbeResult,
  LocalProxyConfig,
  LocalWorkerStatus,
  LogLevel,
  RemoteDiagnosticsResult,
  RemoteRuntimeConfig,
  TunnelState,
} from "../types.ts";

export const DEFAULT_MAX_NDJSON_LINE_BYTES = 1024 * 1024; // 1 MiB

export interface NdjsonFramerOptions {
  maxLineBytes?: number;
  onMessage?: (message: unknown) => void;
  onError?: (error: Error, rawLine?: string) => void;
}

/**
 * Line-delimited JSON (NDJSON) incremental framer for Unix Domain Socket / stdio IPC.
 * Operates on raw bytes so multi-byte UTF-8 characters split across chunks are never corrupted,
 * enforces a max line byte limit, and recovers cleanly from malformed lines.
 */
export class NdjsonFramer {
  private readonly maxLineBytes: number;
  private readonly onMessage?: (message: unknown) => void;
  private readonly onError?: (error: Error, rawLine?: string) => void;

  private chunks: Buffer[] = [];
  private bufferedBytes = 0;
  private discardingOversizedLine = false;

  constructor(options?: NdjsonFramerOptions) {
    this.maxLineBytes = options?.maxLineBytes ?? DEFAULT_MAX_NDJSON_LINE_BYTES;
    this.onMessage = options?.onMessage;
    this.onError = options?.onError;
  }

  reset(): void {
    this.chunks = [];
    this.bufferedBytes = 0;
    this.discardingOversizedLine = false;
  }

  push(input: Buffer | string): unknown[] {
    const chunk = Buffer.isBuffer(input) ? input : Buffer.from(input, "utf8");
    if (chunk.length === 0) {
      return [];
    }

    const messages: unknown[] = [];
    let start = 0;

    while (start < chunk.length) {
      const nlIdx = chunk.indexOf(0x0a, start); // '\n'

      if (this.discardingOversizedLine) {
        if (nlIdx === -1) {
          return messages;
        }
        this.discardingOversizedLine = false;
        start = nlIdx + 1;
        continue;
      }

      if (nlIdx === -1) {
        const tail = chunk.subarray(start);
        if (this.bufferedBytes + tail.length > this.maxLineBytes) {
          this.chunks = [];
          this.bufferedBytes = 0;
          this.discardingOversizedLine = true;
          this.reportError(
            new Error(`NDJSON line exceeded max size of ${this.maxLineBytes} bytes`),
          );
          return messages;
        }
        this.chunks.push(tail);
        this.bufferedBytes += tail.length;
        break;
      }

      const segment = chunk.subarray(start, nlIdx);
      start = nlIdx + 1;

      const totalLen = this.bufferedBytes + segment.length;
      if (totalLen > this.maxLineBytes) {
        this.chunks = [];
        this.bufferedBytes = 0;
        this.reportError(new Error(`NDJSON line exceeded max size of ${this.maxLineBytes} bytes`));
        continue;
      }

      let lineBuf: Buffer;
      if (this.chunks.length === 0) {
        lineBuf = segment;
      } else {
        this.chunks.push(segment);
        lineBuf = Buffer.concat(this.chunks, totalLen);
        this.chunks = [];
        this.bufferedBytes = 0;
      }

      // Strip optional trailing '\r'
      if (lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d) {
        lineBuf = lineBuf.subarray(0, lineBuf.length - 1);
      }

      if (lineBuf.length === 0) {
        continue;
      }

      const rawLine = lineBuf.toString("utf8").trim();
      if (rawLine.length === 0) {
        continue;
      }

      try {
        const parsed: unknown = JSON.parse(rawLine);
        messages.push(parsed);
        this.onMessage?.(parsed);
      } catch (err) {
        this.reportError(
          new Error(`Malformed NDJSON line: ${err instanceof Error ? err.message : String(err)}`),
          rawLine,
        );
      }
    }

    return messages;
  }

  private reportError(err: Error, rawLine?: string): void {
    this.onError?.(err, rawLine);
  }
}

/**
 * Serializes a message as a single NDJSON line and writes it to `socket`.
 * Returns `false` if the socket is closed/destroyed or currently backpressured.
 */
export function sendNdjson(socket: Writable, msg: unknown): boolean {
  if (socket.destroyed || !socket.writable) {
    return false;
  }
  const line = `${JSON.stringify(msg)}\n`;
  return socket.write(line, "utf8");
}

/**
 * Backpressure-aware async variant of `sendNdjson`.
 */
export function sendNdjsonAsync(socket: Writable, msg: unknown): Promise<void> {
  if (socket.destroyed || !socket.writable) {
    return Promise.reject(new Error("IPC socket is not writable"));
  }
  const line = `${JSON.stringify(msg)}\n`;
  const ok = socket.write(line, "utf8");
  if (ok) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const onDrain = (): void => {
      cleanup();
      resolve();
    };
    const onClose = (): void => {
      cleanup();
      reject(new Error("IPC socket closed while draining"));
    };
    const onError = (err: Error): void => {
      cleanup();
      reject(err);
    };
    const cleanup = (): void => {
      socket.off("drain", onDrain);
      socket.off("close", onClose);
      socket.off("error", onError);
    };
    socket.once("drain", onDrain);
    socket.once("close", onClose);
    socket.once("error", onError);
  });
}

// ============================================================================
// Remote Extension <-> Remote Tether Daemon (Unix Domain Socket NDJSON)
// ============================================================================

export interface RemoteHelloMessage {
  type: "HELLO";
  requestId?: string;
  windowId: string;
  pid: number;
  ppid?: number;
  execPath?: string;
  extensionPath?: string;
  extensionVersion?: string;
  protocolVersion: number;
  config?: Partial<RemoteRuntimeConfig>;
  expectedProxyPort?: number;
  expectedTunnelPort?: number;
}

export type RemoteExtToDaemonMessage =
  | RemoteHelloMessage
  | {
      type: "UPDATE_CONFIG";
      requestId?: string;
      config: Partial<RemoteRuntimeConfig>;
    }
  | {
      type: "CLAIM_LEADER";
      requestId?: string;
      windowId: string;
      force?: boolean;
    }
  | {
      type: "RELEASE_LEADER";
      requestId?: string;
      windowId: string;
    }
  | {
      type: "GET_STATUS";
      requestId?: string;
    }
  | {
      type: "RUN_DIAGNOSTICS";
      requestId?: string;
    }
  | {
      type: "SHUTDOWN";
      requestId?: string;
      reason?: string;
      onlyIfSoleWindowId?: string;
    }
  | {
      type: "HEARTBEAT";
      windowId: string;
      timestamp: number;
    }
  | {
      type: "SUBSCRIBE_STATS";
      windowId: string;
      enabled: boolean;
    };

export type DaemonToRemoteExtMessage =
  | {
      type: "WELCOME";
      requestId?: string;
      daemonPid: number;
      protocolVersion: number;
      role: DaemonRole;
      tokenHex: string;
      tunnelPort: number;
      proxyPort: number;
      status: DaemonStatusSnapshot;
    }
  | {
      type: "ROLE_ASSIGNED";
      requestId?: string;
      role: DaemonRole;
      leaderWindowId: string | null;
      tokenHex?: string;
      reason?: string;
    }
  | {
      type: "TUNNEL_LOST";
      reason: string;
      timestamp: number;
    }
  | {
      type: "STATUS_UPDATE";
      requestId?: string;
      status: DaemonStatusSnapshot;
    }
  | {
      type: "DIAGNOSTICS_RESULT";
      requestId?: string;
      result: RemoteDiagnosticsResult;
    }
  | {
      type: "SHUTTING_DOWN";
      reason: string;
    }
  | {
      type: "SHUTDOWN_RESULT";
      requestId?: string;
      accepted: boolean;
      activeWindows: number;
      reason?: string;
    }
  | {
      type: "LOG";
      level: LogLevel;
      message: string;
      timestamp: number;
    }
  | {
      type: "ERROR";
      requestId?: string;
      code: string;
      message: string;
    };

// ============================================================================
// Local Extension <-> Local Tunnel Worker (child_process stdio/IPC NDJSON)
// ============================================================================

export type LocalExtToWorkerMessage =
  | {
      type: "CONNECT";
      requestId?: string;
      tunnelUri: string;
      tokenHex: string;
      localProxy: LocalProxyConfig;
      tunnelPort?: number;
    }
  | {
      type: "DISCONNECT";
      requestId?: string;
      reason?: string;
    }
  | {
      type: "UPDATE_LOCAL_PROXY";
      requestId?: string;
      localProxy: LocalProxyConfig;
    }
  | {
      type: "PROBE_LOCAL_PROXY";
      requestId?: string;
      localProxy?: LocalProxyConfig;
      timeoutMs?: number;
    }
  | {
      type: "GET_STATUS";
      requestId?: string;
    }
  | {
      type: "SHUTDOWN";
      requestId?: string;
      reason?: string;
    };

export type LocalWorkerToExtMessage =
  | {
      type: "READY";
      pid: number;
      protocolVersion: number;
    }
  | {
      type: "STATE_CHANGED";
      state: TunnelState;
      status: LocalWorkerStatus;
      reason?: string;
    }
  | {
      type: "PROBE_RESULT";
      requestId?: string;
      result: LocalProbeResult;
    }
  | {
      type: "STATUS_RESULT";
      requestId?: string;
      status: LocalWorkerStatus;
      error?: string;
      fatal?: boolean;
    }
  | {
      type: "LOG";
      level: LogLevel;
      message: string;
      timestamp: number;
    };
