import { randomUUID } from "node:crypto";
import net from "node:net";
import type * as vscode from "vscode";
import {
  NdjsonFramer,
  PROTOCOL_VERSION,
  sendNdjson,
  validateSecureSocketPath,
} from "@antigravity-tether/shared";
import type {
  DaemonToRemoteExtMessage,
  RemoteExtToDaemonMessage,
  RemoteRuntimeConfig,
} from "@antigravity-tether/shared";
import { probeDaemonSocket } from "./early-bind.ts";
import {
  DaemonPortMismatchError,
  delay,
  isRecord,
} from "./remote-config.ts";

const UDS_WELCOME_TIMEOUT_MS = 5_000;

export type WelcomeMessage = Extract<DaemonToRemoteExtMessage, { type: "WELCOME" }>;

interface PendingIpcRequest {
  resolve: (msg: DaemonToRemoteExtMessage) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

function waitSocketClose(sock: net.Socket, timeoutMs = 500): Promise<void> {
  if (sock.destroyed) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let settled = false;
    const done = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.off("close", done);
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    timer.unref?.();
    sock.once("close", done);
  });
}

export interface DaemonUdsClientDeps {
  windowId: string;
  extensionPath: string;
  extensionVersion: string;
  logger: vscode.LogOutputChannel;
  getRuntimeConfig: () => RemoteRuntimeConfig;
  getLifecycleGeneration: () => number;
  shouldReconnect: () => boolean;
  onMessage: (msg: DaemonToRemoteExtMessage, matchedPending: boolean) => void;
  onUserDisabledShutdown: () => void;
  onUnexpectedClose: () => void;
  onReconnectTick: (gen: number) => void;
}

export class DaemonUdsClient {
  private readonly deps: DaemonUdsClientDeps;
  private udsSocket: net.Socket | null = null;
  private socketPath: string | null = null;
  private lastShutdownReason: string | null = null;
  private readonly pendingRequests = new Map<string, PendingIpcRequest>();
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(deps: DaemonUdsClientDeps) {
    this.deps = deps;
  }

  isConnected(): boolean {
    return this.udsSocket !== null && !this.udsSocket.destroyed;
  }

  hasSocket(): boolean {
    return this.udsSocket !== null;
  }

  getSocketPath(): string | null {
    return this.socketPath;
  }

  setSocketPath(path: string | null): void {
    this.socketPath = path;
  }

  setLastShutdownReason(reason: string | null): void {
    this.lastShutdownReason = reason;
  }

  sendNotification(msg: RemoteExtToDaemonMessage): void {
    if (this.udsSocket && !this.udsSocket.destroyed) {
      sendNdjson(this.udsSocket, msg);
    }
  }

  sendStatsSubscription(enabled: boolean): void {
    if (this.udsSocket && !this.udsSocket.destroyed) {
      sendNdjson(this.udsSocket, {
        type: "SUBSCRIBE_STATS",
        windowId: this.deps.windowId,
        enabled,
      } satisfies RemoteExtToDaemonMessage);
    }
  }

  stopTimers(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  /**
   * Safely detaches `this.udsSocket` BEFORE closing/destroying it so any stale `close`
   * event from the old socket is ignored and never clobbers a newer connection.
   */
  detachUdsSocket(destroy: boolean): void {
    this.stopTimers();
    const old = this.udsSocket;
    this.udsSocket = null;
    if (destroy && old) {
      try {
        old.destroy();
      } catch {
        // Ignore already-destroyed socket
      }
    }
  }

  rejectAllPending(err: Error): void {
    for (const [id, pending] of this.pendingRequests) {
      clearTimeout(pending.timer);
      pending.reject(err);
      this.pendingRequests.delete(id);
    }
  }

  sendDaemonRequest(
    msg: RemoteExtToDaemonMessage,
    timeoutMs = 5_000,
  ): Promise<DaemonToRemoteExtMessage> {
    if (!this.udsSocket || this.udsSocket.destroyed) {
      return Promise.reject(new Error("Remote tether daemon is not connected"));
    }
    const requestId = randomUUID();
    const withId = { ...msg, requestId };

    return new Promise<DaemonToRemoteExtMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(requestId);
        reject(new Error(`Daemon IPC request ${msg.type} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();

      this.pendingRequests.set(requestId, { resolve, reject, timer });
      const ok = sendNdjson(this.udsSocket!, withId);
      if (!ok && (!this.udsSocket || this.udsSocket.destroyed)) {
        clearTimeout(timer);
        this.pendingRequests.delete(requestId);
        reject(new Error("Failed to write IPC request to daemon"));
      }
    });
  }

  /**
   * H2 & M1: Requests daemon shutdown over UDS with tri-state result (`"accepted" | "rejected" | "uncertain"`).
   * - Registers a scoped `close` listener removed in `finally` so rejected/uncertain paths leak ZERO listeners/timers.
   * - When `onlyIfSoleWindow: true` and rejected/uncertain, NEVER detaches or destroys `this.udsSocket`.
   */
  async requestDaemonShutdown(
    reason: string,
    options?: { onlyIfSoleWindow?: boolean },
  ): Promise<"accepted" | "rejected" | "uncertain"> {
    const sock = this.udsSocket;
    if (!sock || sock.destroyed) {
      if (!options?.onlyIfSoleWindow) {
        this.detachUdsSocket(true);
        return "accepted";
      }
      return "uncertain";
    }

    const finalizeAcceptedClose = async (): Promise<"accepted"> => {
      this.detachUdsSocket(false);
      await waitSocketClose(sock, 500);
      if (!sock.destroyed) {
        sock.destroy();
      }
      await delay(50);
      return "accepted";
    };

    if (options?.onlyIfSoleWindow) {
      let socketClosed = false;
      const onClose = (): void => {
        socketClosed = true;
      };
      sock.once("close", onClose);
      try {
        const reply = await this.sendDaemonRequest(
          { type: "SHUTDOWN", reason, onlyIfSoleWindowId: this.deps.windowId },
          1_500,
        );
        if (reply.type === "SHUTDOWN_RESULT") {
          if (!reply.accepted) {
            this.deps.logger.warn(
              `Daemon refused sole-window shutdown (reason=${reason}): another window is active; preserving connection`,
            );
            return "rejected";
          }
          return await finalizeAcceptedClose();
        }
        this.deps.logger.warn(
          `Unexpected reply to sole-window SHUTDOWN (type=${reply.type}, reason=${reason}); treating as uncertain`,
        );
        return "uncertain";
      } catch {
        if (!socketClosed && !sock.destroyed) {
          this.deps.logger.warn(
            `Timed out waiting for sole-window SHUTDOWN_RESULT (reason=${reason}); preserving connection`,
          );
          return "uncertain";
        }
        await waitSocketClose(sock, 500);
        await delay(50);
        if (this.socketPath) {
          try {
            if (!(await probeDaemonSocket(this.socketPath, 150))) {
              this.detachUdsSocket(true);
              return "accepted";
            }
          } catch {
            // Probe error cannot confirm shutdown
          }
        }
        return "uncertain";
      } finally {
        sock.off("close", onClose);
      }
    }

    sendNdjson(sock, { type: "SHUTDOWN", reason } satisfies RemoteExtToDaemonMessage);
    sock.end();
    return finalizeAcceptedClose();
  }

  /**
   * Finding #1 & #7 (Convergence #3): Validates the UDS trust boundary BEFORE connecting,
   * sends `HELLO`, and verifies `WELCOME` ports against `expectedPorts` BEFORE invoking
   * `onMessage(msg)` or triggering any tunnel/state side effects.
   */
  connectToDaemon(
    socketPath: string,
    expectedPorts: { proxyPort: number; tunnelPort: number },
  ): Promise<WelcomeMessage> {
    return new Promise<WelcomeMessage>((resolve, reject) => {
      this.detachUdsSocket(true);

      const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
      try {
        validateSecureSocketPath(socketPath, uid, { allowMissing: false });
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }

      const socket = net.createConnection(socketPath);
      this.udsSocket = socket;
      this.lastShutdownReason = null;
      let handshakeSettled = false;
      let mismatchRejected = false;

      const finishHandshakeError = (err: Error): void => {
        if (handshakeSettled) return;
        handshakeSettled = true;
        clearTimeout(welcomeTimer);
        if (this.udsSocket === socket) {
          this.udsSocket = null;
        }
        if (!socket.destroyed) {
          socket.destroy();
        }
        reject(err);
      };

      const welcomeTimer = setTimeout(() => {
        finishHandshakeError(
          new Error(`Timed out waiting for daemon WELCOME after ${UDS_WELCOME_TIMEOUT_MS}ms`),
        );
      }, UDS_WELCOME_TIMEOUT_MS);
      welcomeTimer.unref?.();

      const framer = new NdjsonFramer({
        onMessage: (raw) => {
          if (!isRecord(raw) || typeof raw["type"] !== "string") {
            return;
          }
          const msg = raw as DaemonToRemoteExtMessage;
          if (!handshakeSettled) {
            if (msg.type === "WELCOME") {
              handshakeSettled = true;
              clearTimeout(welcomeTimer);
              // Finding #7: Verify ports BEFORE onMessage() so zero side effects occur on mismatch
              if (
                msg.proxyPort !== expectedPorts.proxyPort ||
                msg.tunnelPort !== expectedPorts.tunnelPort
              ) {
                mismatchRejected = true;
                if (this.heartbeatTimer !== null) {
                  clearInterval(this.heartbeatTimer);
                  this.heartbeatTimer = null;
                }
                reject(
                  new DaemonPortMismatchError(
                    expectedPorts.proxyPort,
                    expectedPorts.tunnelPort,
                    msg.proxyPort,
                    msg.tunnelPort,
                    msg.status.connectedWindows,
                  ),
                );
                return;
              }
              this.dispatchMessage(msg);
              resolve(msg);
              return;
            }
            if (msg.type === "SHUTTING_DOWN") {
              this.lastShutdownReason = msg.reason;
              finishHandshakeError(new Error(`Daemon shutting down during handshake: ${msg.reason}`));
              return;
            }
          }
          this.dispatchMessage(msg);
        },
      });

      socket.on("data", (chunk: Buffer) => {
        framer.push(chunk);
      });

      socket.once("connect", () => {
        if (this.udsSocket !== socket || handshakeSettled) {
          return;
        }
        const helloMsg = {
          type: "HELLO" as const,
          windowId: this.deps.windowId,
          pid: process.pid,
          ppid: process.ppid,
          execPath: process.execPath,
          extensionPath: this.deps.extensionPath,
          extensionVersion: this.deps.extensionVersion,
          protocolVersion: PROTOCOL_VERSION,
          expectedProxyPort: expectedPorts.proxyPort,
          expectedTunnelPort: expectedPorts.tunnelPort,
          config: this.deps.getRuntimeConfig(),
        };
        sendNdjson(socket, helloMsg);
        this.deps.logger.info(`Sent HELLO to remote daemon (${socketPath})`);
        this.startHeartbeatLoop();
      });

      socket.once("error", (err: Error) => {
        if (!handshakeSettled) {
          finishHandshakeError(err);
        }
      });

      // H1: Guard the ENTIRE close handler against stale sockets!
      socket.on("close", () => {
        if (!handshakeSettled) {
          finishHandshakeError(new Error("Daemon Unix socket closed before WELCOME"));
          return;
        }
        if (this.udsSocket !== socket) {
          return;
        }
        this.udsSocket = null;
        this.rejectAllPending(new Error("Daemon Unix socket closed"));
        if (this.heartbeatTimer !== null) {
          clearInterval(this.heartbeatTimer);
          this.heartbeatTimer = null;
        }
        if (mismatchRejected) {
          return;
        }
        // H9 & M3: Never reconnect if sibling window disabled Tether or user intentionally disabled
        if (this.lastShutdownReason === "user-disabled") {
          this.deps.onUserDisabledShutdown();
          return;
        }
        if (this.deps.shouldReconnect()) {
          this.deps.logger.warn("Daemon Unix socket closed; scheduling reconnect");
          this.deps.onUnexpectedClose();
          this.scheduleDaemonReconnect();
        }
      });
    });
  }

  startHeartbeatLoop(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
    }
    this.heartbeatTimer = setInterval(() => {
      if (this.udsSocket && !this.udsSocket.destroyed) {
        sendNdjson(this.udsSocket, {
          type: "HEARTBEAT",
          windowId: this.deps.windowId,
          timestamp: Date.now(),
        } satisfies RemoteExtToDaemonMessage);
      }
    }, 15_000);
    this.heartbeatTimer.unref?.();
  }

  scheduleDaemonReconnect(): void {
    if (!this.deps.shouldReconnect() || this.reconnectTimer !== null) {
      return;
    }
    const gen = this.deps.getLifecycleGeneration();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.deps.onReconnectTick(gen);
    }, 1_000);
    this.reconnectTimer.unref?.();
  }

  private dispatchMessage(msg: DaemonToRemoteExtMessage): void {
    let matchedPending = false;
    if ("requestId" in msg && typeof msg.requestId === "string") {
      const pending = this.pendingRequests.get(msg.requestId);
      if (pending) {
        matchedPending = true;
        this.pendingRequests.delete(msg.requestId);
        clearTimeout(pending.timer);
        pending.resolve(msg);
      }
    }
    this.deps.onMessage(msg, matchedPending);
  }
}
