import { fork, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import {
  DEFAULT_BOOT_QUEUE_TIMEOUT_MS,
  DEFAULT_REMOTE_PROXY_PORT,
  DEFAULT_STANDBY_GRACE_MS,
  DEFAULT_TUNNEL_PORT,
  ensurePrivateRuntimeDir,
  getDaemonSocketPath,
  getLegacyDaemonSocketPath,
  PROTOCOL_VERSION,
  validateSecureSocketPath,
  type RemoteRuntimeConfig,
} from "@antigravity-tether/shared";

export interface TakeoverServerIpcMessage {
  type: "TAKEOVER_SERVER";
  remoteProxyPort: number;
  tunnelPort: number;
  bindHost: string;
  socketPath: string;
  idleTimeoutMs?: number;
  standbyGraceMs?: number;
  bootQueueTimeoutMs?: number;
  pingIntervalMs?: number;
  pingTimeoutMs?: number;
  authTimeoutMs?: number;
  bootAnchor?: {
    pid: number;
    ppid?: number;
    execPath?: string;
  };
  config?: Partial<RemoteRuntimeConfig>;
}

export interface TakeoverSocketIpcMessage {
  type: "TAKEOVER_SOCKET";
}

export interface TakeoverCompleteIpcMessage {
  type: "TAKEOVER_COMPLETE";
  count: number;
}

export type ParentToWorkerTakeoverMessage =
  | TakeoverServerIpcMessage
  | TakeoverSocketIpcMessage
  | TakeoverCompleteIpcMessage;

export type WorkerToParentTakeoverMessage =
  | { type: "WORKER_READY_FOR_TAKEOVER"; pid: number }
  | { type: "TAKEOVER_ACK"; pid: number; adoptedSockets: number }
  | { type: "WORKER_ERROR"; message: string };

export const DEFAULT_MAX_EARLY_SOCKETS = 128;

export class LegacyDaemonConflictError extends Error {
  readonly legacySocketPath: string;
  readonly remoteProxyPort: number;

  constructor(legacySocketPath: string, remoteProxyPort: number) {
    super(
      `Port 127.0.0.1:${remoteProxyPort} is still held by a legacy pre-0.2.3 daemon (${legacySocketPath}). Stop the legacy daemon or remove the stale socket and reload the window.`,
    );
    this.name = "LegacyDaemonConflictError";
    this.legacySocketPath = legacySocketPath;
    this.remoteProxyPort = remoteProxyPort;
  }
}

export interface EnsureRemoteDaemonOptions {
  remoteProxyPort?: number;
  tunnelPort?: number;
  bindHost?: string;
  socketPath?: string;
  workerScriptPath?: string;
  extensionVersion?: string;
  /** Override base directory for legacy pre-0.2.3 socket detection (default `"/tmp"`). */
  legacyBaseDir?: string;
  probeTimeoutMs?: number;
  handoverTimeoutMs?: number;
  maxEarlySockets?: number;
  idleTimeoutMs?: number;
  standbyGraceMs?: number;
  bootQueueTimeoutMs?: number;
  pingIntervalMs?: number;
  pingTimeoutMs?: number;
  authTimeoutMs?: number;
  config?: Partial<RemoteRuntimeConfig>;
  workerArgs?: string[];
  workerEnv?: NodeJS.ProcessEnv;
  execArgv?: string[];
}

export interface EnsureRemoteDaemonResult {
  coldStart: boolean;
  socketPath: string;
  daemonPid?: number;
  earlySocketsTransferred: number;
}

function getEffectiveUid(): number {
  return typeof process.getuid === "function" ? process.getuid() : 0;
}

function resolveDefaultWorkerScriptPath(): string {
  // In bundled CJS (dist/extension.js), __dirname is defined and points to dist/
  if (typeof __dirname === "string") {
    return path.join(__dirname, "remote-proxy-worker.js");
  }
  return path.resolve(process.cwd(), "packages/remote/src/worker/remote-proxy-worker.ts");
}

/**
 * Probes whether an existing Unix Domain Socket has a live listening daemon.
 * Validates the socket path and its parent directory trust boundary BEFORE connecting.
 */
export function probeDaemonSocket(socketPath: string, timeoutMs = 150): Promise<boolean> {
  let state: "missing" | "valid-socket";
  try {
    state = validateSecureSocketPath(socketPath, getEffectiveUid(), { allowMissing: true });
  } catch (err) {
    return Promise.reject(err instanceof Error ? err : new Error(String(err)));
  }

  if (state === "missing") {
    return Promise.resolve(false);
  }

  return new Promise<boolean>((resolve) => {
    let settled = false;
    const sock = net.createConnection(socketPath);

    const finish = (alive: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      resolve(alive);
    };

    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();

    sock.once("connect", () => finish(true));
    sock.once("error", () => finish(false));
  });
}

function waitForDaemonSocket(
  socketPath: string,
  totalTimeoutMs: number,
  probeTimeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + totalTimeoutMs;

  const attempt = (): Promise<boolean> => {
    return probeDaemonSocket(socketPath, probeTimeoutMs).then((alive) => {
      if (alive) {
        return true;
      }
      if (Date.now() >= deadline) {
        return false;
      }
      return new Promise<boolean>((resolve) => {
        const t = setTimeout(() => {
          resolve(attempt());
        }, 50);
        t.unref?.();
      });
    });
  };

  return attempt();
}

function sendIpcWithHandle(
  child: ChildProcess,
  message: ParentToWorkerTakeoverMessage,
  handle?: net.Server | net.Socket,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (!child.connected || typeof child.send !== "function") {
      reject(new Error("Worker IPC channel is not connected"));
      return;
    }

    const cb = (err: Error | null): void => {
      if (err) {
        reject(err);
      } else {
        resolve();
      }
    };

    if (handle !== undefined) {
      child.send(message, handle, cb);
    } else {
      child.send(message, cb);
    }
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isOwnedLegacySocket(legacyPath: string, uid: number): boolean {
  try {
    const stat = fs.lstatSync(legacyPath);
    return (
      stat.isSocket() &&
      !stat.isSymbolicLink() &&
      (process.platform === "win32" || stat.uid === uid)
    );
  } catch {
    return false;
  }
}

/**
 * H1 (Option 1B): One-time fire-and-forget one-way `HELLO` nudge to a same-UID legacy pre-0.2.3
 * daemon socket so its existing semver upgrade-step-aside logic shuts it down cleanly.
 * Sends NO token, NO config, and NEVER reads or trusts any response bytes.
 */
function sendOneWayLegacyUpgradeNudge(legacyPath: string, extensionVersion: string): Promise<void> {
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!sock.destroyed) {
        sock.destroy();
      }
      resolve();
    };

    const sock = net.createConnection(legacyPath);
    const timer = setTimeout(finish, 150);
    timer.unref?.();

    sock.once("connect", () => {
      const payload = JSON.stringify({
        type: "HELLO",
        windowId: "upgrade-nudge",
        pid: process.pid,
        ppid: process.ppid,
        execPath: process.execPath,
        extensionVersion,
        protocolVersion: PROTOCOL_VERSION,
      });
      sock.end(`${payload}\n`);
    });
    sock.once("close", finish);
    sock.once("error", finish);
  });
}

function waitUntilLegacySocketGone(legacyPath: string, maxWaitMs: number): Promise<void> {
  const deadline = Date.now() + maxWaitMs;
  const poll = (): Promise<void> => {
    try {
      fs.lstatSync(legacyPath);
    } catch {
      return Promise.resolve();
    }
    if (Date.now() >= deadline) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      setTimeout(() => {
        resolve(poll());
      }, 40);
    });
  };
  return poll();
}

/**
 * Synchronous 0-`await` cold bind + `SCM_RIGHTS` FD handover to detached worker process.
 * MUST be invoked synchronously before any `await` on cold start so the OS TCP listening
 * socket is bound on `127.0.0.1:<remoteProxyPort>` immediately.
 */
function startEarlyBindAndFork(
  options: EnsureRemoteDaemonOptions,
  remoteProxyPort: number,
  tunnelPort: number,
  bindHost: string,
  initialSocketPath: string,
  explicitSocketPath: boolean,
  legacyNudgeAttempted = false,
): Promise<EnsureRemoteDaemonResult> {
  const probeTimeoutMs = options.probeTimeoutMs ?? 150;
  const handoverTimeoutMs = options.handoverTimeoutMs ?? 5_000;
  const maxEarlySockets = Math.max(1, options.maxEarlySockets ?? DEFAULT_MAX_EARLY_SOCKETS);
  const workerScriptPath = options.workerScriptPath ?? resolveDefaultWorkerScriptPath();

  // SYNCHRONOUS early bind (0-await): create paused server and call .listen() immediately!
  const earlySockets: Array<{
    socket: net.Socket;
    onError: () => void;
    onClose: () => void;
  }> = [];

  const server = net.createServer({
    pauseOnConnect: true,
    allowHalfOpen: true,
  });

  const onConnection = (socket: net.Socket): void => {
    if (earlySockets.length >= maxEarlySockets) {
      socket.destroy();
      return;
    }
    socket.pause();
    const entry = {
      socket,
      onError: (): void => {
        removeEntry();
      },
      onClose: (): void => {
        removeEntry();
      },
    };
    const removeEntry = (): void => {
      const idx = earlySockets.indexOf(entry);
      if (idx !== -1) {
        earlySockets.splice(idx, 1);
      }
    };
    socket.on("error", entry.onError);
    socket.on("close", entry.onClose);
    earlySockets.push(entry);
  };

  server.on("connection", onConnection);

  // Binds and enters kernel LISTEN state synchronously on numeric IPv4/IPv6 loopback!
  server.listen(remoteProxyPort, bindHost);

  return new Promise<EnsureRemoteDaemonResult>((resolve, reject) => {
    let settled = false;
    let child: ChildProcess | null = null;
    let transferredCount = 0;

    const cleanupSocketsAndServer = (): void => {
      server.off("connection", onConnection);
      try {
        server.close();
      } catch {
        // Ignore if already closed
      }
      for (const entry of earlySockets.splice(0, earlySockets.length)) {
        entry.socket.off("error", entry.onError);
        entry.socket.off("close", entry.onClose);
        entry.socket.destroy();
      }
    };

    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(handoverTimer);
      cleanupSocketsAndServer();
      if (child) {
        try {
          child.disconnect();
        } catch {
          // Ignore
        }
        try {
          child.kill("SIGTERM");
        } catch {
          // Ignore
        }
      }
      reject(err);
    };

    const succeed = (result: EnsureRemoteDaemonResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(handoverTimer);
      resolve(result);
    };

    const handoverTimer = setTimeout(() => {
      fail(new Error(`Timed out after ${handoverTimeoutMs}ms waiting for worker FD handover`));
    }, handoverTimeoutMs);
    handoverTimer.unref?.();

    server.once("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EADDRINUSE") {
        // Race with another window on cold start OR a legacy pre-0.2.3 daemon holding the port
        cleanupSocketsAndServer();
        const uid = getEffectiveUid();
        const briefWaitMs = legacyNudgeAttempted
          ? Math.min(100, handoverTimeoutMs)
          : Math.min(300, Math.max(50, Math.floor(handoverTimeoutMs / 3)));
        const allowLegacyCheck = !explicitSocketPath || options.legacyBaseDir !== undefined;
        const legacyPath = allowLegacyCheck
          ? getLegacyDaemonSocketPath(uid, remoteProxyPort, options.legacyBaseDir)
          : null;

        void (async () => {
          try {
            // 1. Wait briefly for a concurrent 0.2.4 cold-start winner
            const aliveBrief = await waitForDaemonSocket(
              initialSocketPath,
              briefWaitMs,
              probeTimeoutMs,
            );
            if (aliveBrief) {
              succeed({
                coldStart: false,
                socketPath: initialSocketPath,
                earlySocketsTransferred: 0,
              });
              return;
            }

            // 2. H1 (Option 1B): One-time fire-and-forget upgrade nudge to a same-UID legacy socket
            if (legacyPath !== null) {
              if (legacyNudgeAttempted) {
                fail(new LegacyDaemonConflictError(legacyPath, remoteProxyPort));
                return;
              }
              if (isOwnedLegacySocket(legacyPath, uid)) {
                clearTimeout(handoverTimer);
                await sendOneWayLegacyUpgradeNudge(legacyPath, options.extensionVersion ?? "0.2.4");
                const legacyWaitMs = Math.min(
                  1_000,
                  Math.max(100, handoverTimeoutMs - briefWaitMs - 200),
                );
                await waitUntilLegacySocketGone(legacyPath, legacyWaitMs);
                await new Promise<void>((r) => {
                  setTimeout(r, 40);
                });
                const retried = await startEarlyBindAndFork(
                  options,
                  remoteProxyPort,
                  tunnelPort,
                  bindHost,
                  initialSocketPath,
                  explicitSocketPath,
                  true,
                );
                succeed(retried);
                return;
              }
            }

            // 3. No legacy socket: wait remaining handoverTimeoutMs for concurrent cold-start winner
            const remainingWaitMs = Math.max(0, handoverTimeoutMs - briefWaitMs);
            const aliveLate =
              remainingWaitMs > 0
                ? await waitForDaemonSocket(initialSocketPath, remainingWaitMs, probeTimeoutMs)
                : false;
            if (aliveLate) {
              succeed({
                coldStart: false,
                socketPath: initialSocketPath,
                earlySocketsTransferred: 0,
              });
              return;
            }

            fail(
              new Error(
                `Port ${bindHost}:${remoteProxyPort} is already in use and daemon socket ${initialSocketPath} did not become reachable`,
              ),
            );
          } catch (recoveryErr) {
            fail(recoveryErr instanceof Error ? recoveryErr : new Error(String(recoveryErr)));
          }
        })();
        return;
      }
      fail(err);
    });

    server.once("listening", () => {
      const addr = server.address();
      const actualProxyPort =
        typeof addr === "object" && addr !== null ? addr.port : remoteProxyPort;
      const uid = getEffectiveUid();
      const finalSocketPath = explicitSocketPath
        ? initialSocketPath
        : getDaemonSocketPath(uid, actualProxyPort);

      try {
        if (!explicitSocketPath) {
          ensurePrivateRuntimeDir(path.dirname(finalSocketPath), uid);
        }
        validateSecureSocketPath(finalSocketPath, uid, { allowMissing: true });
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
        return;
      }

      const args: string[] = [
        "--daemon",
        "--takeover",
        "--proxy-port",
        String(actualProxyPort),
        "--tunnel-port",
        String(tunnelPort),
        "--bind-host",
        bindHost,
        "--socket-path",
        finalSocketPath,
        ...(options.workerArgs ?? []),
      ];

      try {
        child = fork(workerScriptPath, args, {
          detached: true,
          stdio: ["ignore", "ignore", "ignore", "ipc"],
          execArgv: options.execArgv ?? [],
          env: {
            ...process.env,
            ...(options.workerEnv ?? {}),
            ANTIGRAVITY_TETHER_DAEMON: "1",
            ANTIGRAVITY_TETHER_TAKEOVER: "1",
          },
        });
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
        return;
      }

      const activeChild = child;
      let handoverStarted = false;

      const onChildExit = (code: number | null, signal: NodeJS.Signals | null): void => {
        if (!settled) {
          fail(
            new Error(
              `Remote proxy worker exited before handover completed (code=${String(code)}, signal=${String(signal)})`,
            ),
          );
        }
      };

      const onChildError = (err: Error): void => {
        fail(err);
      };

      const onChildMessage = (rawMsg: unknown): void => {
        if (settled || !isRecord(rawMsg) || typeof rawMsg["type"] !== "string") {
          return;
        }
        const msgType = rawMsg["type"];

        if (msgType === "WORKER_ERROR") {
          const message =
            typeof rawMsg["message"] === "string" ? rawMsg["message"] : "Unknown worker error";
          fail(new Error(`Remote proxy worker failed: ${message}`));
          return;
        }

        if (msgType === "WORKER_READY_FOR_TAKEOVER" && !handoverStarted) {
          handoverStarted = true;
          const serverMsg: TakeoverServerIpcMessage = {
            type: "TAKEOVER_SERVER",
            remoteProxyPort: actualProxyPort,
            tunnelPort,
            bindHost,
            socketPath: finalSocketPath,
            idleTimeoutMs: options.idleTimeoutMs,
            standbyGraceMs: options.standbyGraceMs ?? DEFAULT_STANDBY_GRACE_MS,
            bootQueueTimeoutMs:
              options.bootQueueTimeoutMs ??
              options.config?.bootQueueTimeoutMs ??
              DEFAULT_BOOT_QUEUE_TIMEOUT_MS,
            pingIntervalMs: options.pingIntervalMs,
            pingTimeoutMs: options.pingTimeoutMs,
            authTimeoutMs: options.authTimeoutMs,
            bootAnchor: {
              pid: process.pid,
              ppid: process.ppid,
              execPath: process.execPath,
            },
            config: options.config,
          };

          void (async () => {
            try {
              // 1. Hand over the listening server FD via SCM_RIGHTS
              await sendIpcWithHandle(activeChild, serverMsg, server);

              // 2. Stop accepting new connections in the parent; child now holds the listening FD
              server.off("connection", onConnection);
              server.close();

              // 3. Sequentially hand over all buffered early sockets via SCM_RIGHTS
              while (earlySockets.length > 0) {
                const entry = earlySockets.shift();
                if (!entry) {
                  continue;
                }
                entry.socket.off("error", entry.onError);
                entry.socket.off("close", entry.onClose);
                if (entry.socket.destroyed) {
                  continue;
                }
                await sendIpcWithHandle(activeChild, { type: "TAKEOVER_SOCKET" }, entry.socket);
                transferredCount += 1;
              }

              // 4. Signal takeover completion so worker replies with TAKEOVER_ACK
              await sendIpcWithHandle(activeChild, {
                type: "TAKEOVER_COMPLETE",
                count: transferredCount,
              });
            } catch (err) {
              fail(err instanceof Error ? err : new Error(String(err)));
            }
          })();
          return;
        }

        if (msgType === "TAKEOVER_ACK") {
          const daemonPid =
            typeof rawMsg["pid"] === "number" ? rawMsg["pid"] : activeChild.pid;
          activeChild.off("message", onChildMessage);
          activeChild.off("exit", onChildExit);
          activeChild.off("error", onChildError);
          try {
            activeChild.disconnect();
          } catch {
            // Already disconnected
          }
          activeChild.unref();
          succeed({
            coldStart: true,
            socketPath: finalSocketPath,
            daemonPid,
            earlySocketsTransferred: transferredCount,
          });
        }
      };

      activeChild.on("message", onChildMessage);
      activeChild.once("exit", onChildExit);
      activeChild.once("error", onChildError);
    });
  });
}

/**
 * Ensures the detached remote proxy daemon is running on `127.0.0.1:<remoteProxyPort>`.
 *
 * - **Cold start** (Unix socket does not exist): performs a **0-`await` synchronous early bind**
 *   on `127.0.0.1:<remoteProxyPort>` with `pauseOnConnect: true`, forks the detached worker,
 *   and transfers both the listening server FD and all buffered early client sockets via
 *   `SCM_RIGHTS` IPC with zero dropped connections.
 * - **Warm start** (Unix socket exists & responds): returns immediately without re-binding.
 * - **Stale socket** (Unix socket exists but connection refused): unlinks stale socket and
 *   performs early bind + handover.
 */
export function ensureRemoteDaemon(
  options: EnsureRemoteDaemonOptions = {},
): Promise<EnsureRemoteDaemonResult> {
  const remoteProxyPort = options.remoteProxyPort ?? DEFAULT_REMOTE_PROXY_PORT;
  const tunnelPort = options.tunnelPort ?? DEFAULT_TUNNEL_PORT;
  const bindHost = options.bindHost ?? "127.0.0.1";
  const uid = getEffectiveUid();
  const explicitSocketPath = options.socketPath !== undefined;
  const socketPath =
    options.socketPath ?? getDaemonSocketPath(uid, remoteProxyPort);
  const probeTimeoutMs = options.probeTimeoutMs ?? 150;

  let socketState: "missing" | "valid-socket";
  try {
    // Finding #1: Ensure per-UID 0700 private runtime dir for managed default paths,
    // and enforce strict lstat parent+socket trust boundary for ALL paths before probing/unlinking.
    if (!explicitSocketPath) {
      ensurePrivateRuntimeDir(path.dirname(socketPath), uid);
    }
    socketState = validateSecureSocketPath(socketPath, uid, { allowMissing: true });
  } catch (err) {
    return Promise.reject(err instanceof Error ? err : new Error(String(err)));
  }

  // Synchronous check: 0-await cold start path!
  if (socketState === "missing") {
    return startEarlyBindAndFork(
      options,
      remoteProxyPort,
      tunnelPort,
      bindHost,
      socketPath,
      explicitSocketPath,
    );
  }

  // Warm / stale socket path — M4: never unlink from parent; winning worker owns UDS cleanup
  return probeDaemonSocket(socketPath, probeTimeoutMs).then((alive) => {
    if (alive) {
      return {
        coldStart: false,
        socketPath,
        earlySocketsTransferred: 0,
      };
    }

    return startEarlyBindAndFork(
      options,
      remoteProxyPort,
      tunnelPort,
      bindHost,
      socketPath,
      explicitSocketPath,
    );
  });
}
