import { fork } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import type * as vscode from "vscode";
import type {
  ConnectTunnelResult,
  LocalExtToWorkerMessage,
  LocalProbeResult,
  LocalProxyConfig,
  LocalWorkerStatus,
  LocalWorkerToExtMessage,
  TunnelState,
} from "@antigravity-tether/shared";

const WORKER_REQUEST_TIMEOUT_MS = 12_000;

export interface PendingWorkerRequest<T> {
  resolve: (value: T) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface WorkerStatusReply {
  status: LocalWorkerStatus;
  error?: string;
  fatal?: boolean;
}

export class LocalWorkerClient {
  private child: ChildProcess | null = null;
  private readonly workerScriptPath: string;
  private readonly output: vscode.LogOutputChannel;
  private readonly onStateChange: (
    state: TunnelState,
    status: LocalWorkerStatus,
    reason?: string,
  ) => void;

  private readonly pendingStatusRequests = new Map<
    string,
    PendingWorkerRequest<WorkerStatusReply>
  >();
  private readonly pendingProbeRequests = new Map<
    string,
    PendingWorkerRequest<LocalProbeResult>
  >();

  private nextRequestSeq = 0;
  private lastStatus: LocalWorkerStatus | null = null;
  private disposed = false;

  constructor(
    workerScriptPath: string,
    output: vscode.LogOutputChannel,
    onStateChange: (state: TunnelState, status: LocalWorkerStatus, reason?: string) => void,
  ) {
    this.workerScriptPath = workerScriptPath;
    this.output = output;
    this.onStateChange = onStateChange;
  }

  /**
   * Immediately forks the local tunnel worker process so it is pre-warmed
   * before the remote extension requests a tunnel connection.
   */
  start(): void {
    if (this.disposed || (this.child && this.child.connected)) {
      return;
    }

    const child = fork(this.workerScriptPath, [], {
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    this.child = child;

    child.on("message", (raw: unknown) => {
      if (typeof raw !== "object" || raw === null || !("type" in raw)) {
        return;
      }
      this.handleWorkerMessage(raw as LocalWorkerToExtMessage);
    });

    child.on("error", (err: Error) => {
      this.output.error(`[worker] ${err.message}`);
    });

    child.on("exit", (code, signal) => {
      if (this.child === child) {
        this.child = null;
      }
      const reason = `Local tunnel worker exited (code=${String(code)}, signal=${String(signal)})`;
      this.rejectAllPending(new Error(reason));
      if (!this.disposed) {
        this.output.warn(`[worker] ${reason}`);
      }
    });
  }

  getCachedStatus(): LocalWorkerStatus | null {
    return this.lastStatus;
  }

  async connect(payload: {
    tunnelUri: string;
    tokenHex: string;
    localProxy: LocalProxyConfig;
    tunnelPort?: number;
  }): Promise<ConnectTunnelResult> {
    this.ensureRunning();
    const reply = await this.sendStatusRequest({
      type: "CONNECT",
      tunnelUri: payload.tunnelUri,
      tokenHex: payload.tokenHex,
      localProxy: payload.localProxy,
      tunnelPort: payload.tunnelPort,
    });
    if (reply.fatal === true) {
      return {
        ok: false,
        status: reply.status,
        error: reply.error ?? reply.status.lastError ?? "Tunnel connection failed",
        fatal: true,
      };
    }
    if (reply.error || reply.status.state !== "connected") {
      return {
        ok: false,
        status: reply.status,
        error:
          reply.error ??
          reply.status.lastError ??
          `Tunnel not connected (state=${reply.status.state})`,
        fatal: false,
      };
    }
    return { ok: true, status: reply.status };
  }

  async disconnect(reason?: string): Promise<LocalWorkerStatus> {
    this.ensureRunning();
    const reply = await this.sendStatusRequest({
      type: "DISCONNECT",
      reason,
    });
    return reply.status;
  }

  async updateLocalProxy(localProxy: LocalProxyConfig): Promise<LocalWorkerStatus> {
    this.ensureRunning();
    const reply = await this.sendStatusRequest({
      type: "UPDATE_LOCAL_PROXY",
      localProxy,
    });
    return reply.status;
  }

  async getStatus(): Promise<LocalWorkerStatus> {
    this.ensureRunning();
    const reply = await this.sendStatusRequest({
      type: "GET_STATUS",
    });
    return reply.status;
  }

  async probeLocalProxy(
    localProxy?: LocalProxyConfig,
    timeoutMs?: number,
  ): Promise<LocalProbeResult> {
    this.ensureRunning();
    const requestId = this.allocateRequestId();
    return new Promise<LocalProbeResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingProbeRequests.delete(requestId);
        reject(new Error("Local proxy probe request timed out"));
      }, (timeoutMs ?? 3_000) + 2_000);

      this.pendingProbeRequests.set(requestId, { resolve, reject, timer });
      this.sendMessage({
        type: "PROBE_LOCAL_PROXY",
        requestId,
        localProxy,
        timeoutMs,
      });
    });
  }

  shutdown(): void {
    this.disposed = true;
    this.rejectAllPending(new Error("Local extension deactivated"));
    const child = this.child;
    this.child = null;
    if (!child) {
      return;
    }

    try {
      if (child.connected) {
        child.send({
          type: "SHUTDOWN",
          reason: "extension_deactivate",
        } satisfies LocalExtToWorkerMessage);
      }
    } catch {
      // Ignore IPC errors on shutdown
    }

    const killTimer = setTimeout(() => {
      if (!child.killed) {
        child.kill();
      }
    }, 500);
    killTimer.unref?.();
  }

  private ensureRunning(): void {
    if (this.disposed) {
      throw new Error("Local worker client has been shut down");
    }
    if (!this.child || !this.child.connected) {
      this.start();
    }
  }

  private allocateRequestId(): string {
    this.nextRequestSeq += 1;
    return `req-${this.nextRequestSeq}`;
  }

  private sendMessage(msg: LocalExtToWorkerMessage): void {
    if (!this.child || !this.child.connected) {
      throw new Error("Local tunnel worker IPC channel is not connected");
    }
    this.child.send(msg);
  }

  private sendStatusRequest(
    msg:
      | Omit<Extract<LocalExtToWorkerMessage, { type: "CONNECT" }>, "requestId">
      | Omit<Extract<LocalExtToWorkerMessage, { type: "DISCONNECT" }>, "requestId">
      | Omit<Extract<LocalExtToWorkerMessage, { type: "UPDATE_LOCAL_PROXY" }>, "requestId">
      | Omit<Extract<LocalExtToWorkerMessage, { type: "GET_STATUS" }>, "requestId">,
  ): Promise<WorkerStatusReply> {
    const requestId = this.allocateRequestId();
    return new Promise<WorkerStatusReply>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingStatusRequests.delete(requestId);
        reject(new Error(`Worker request ${msg.type} timed out`));
      }, WORKER_REQUEST_TIMEOUT_MS);

      this.pendingStatusRequests.set(requestId, { resolve, reject, timer });
      this.sendMessage({ ...msg, requestId } as LocalExtToWorkerMessage);
    });
  }

  private handleWorkerMessage(msg: LocalWorkerToExtMessage): void {
    switch (msg.type) {
      case "READY": {
        this.output.info(
          `[worker] ready (pid=${msg.pid}, protocol=v${msg.protocolVersion})`,
        );
        break;
      }
      case "STATE_CHANGED": {
        this.lastStatus = msg.status;
        this.onStateChange(msg.state, msg.status, msg.reason);
        break;
      }
      case "STATUS_RESULT": {
        this.lastStatus = msg.status;
        if (msg.requestId) {
          const pending = this.pendingStatusRequests.get(msg.requestId);
          if (pending) {
            this.pendingStatusRequests.delete(msg.requestId);
            clearTimeout(pending.timer);
            pending.resolve({
              status: msg.status,
              error: msg.error,
              fatal: msg.fatal,
            });
          }
        }
        break;
      }
      case "PROBE_RESULT": {
        if (msg.requestId) {
          const pending = this.pendingProbeRequests.get(msg.requestId);
          if (pending) {
            this.pendingProbeRequests.delete(msg.requestId);
            clearTimeout(pending.timer);
            pending.resolve(msg.result);
          }
        }
        break;
      }
      case "LOG": {
        const line = `[worker] ${msg.message}`;
        if (msg.level === "error") {
          this.output.error(line);
        } else if (msg.level === "warn") {
          this.output.warn(line);
        } else if (msg.level === "debug") {
          this.output.debug(line);
        } else {
          this.output.info(line);
        }
        break;
      }
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [, pending] of this.pendingStatusRequests) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    this.pendingStatusRequests.clear();

    for (const [, pending] of this.pendingProbeRequests) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    this.pendingProbeRequests.clear();
  }
}

export function createFallbackWorkerStatus(
  cached: LocalWorkerStatus | null,
  getLocalProxy: () => LocalProxyConfig,
  error: string,
): LocalWorkerStatus {
  if (cached) {
    return { ...cached, lastError: error };
  }
  return {
    state: "disconnected",
    localProxy: getLocalProxy(),
    tunnelEndpoint: null,
    rttMs: null,
    activeStreams: 0,
    totalStreams: 0,
    bytesUp: 0,
    bytesDown: 0,
    connectedAt: null,
    reconnectAttempt: 0,
    lastError: error,
    pid: null,
  };
}
