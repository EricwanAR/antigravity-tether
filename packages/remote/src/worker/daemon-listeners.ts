import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { ensurePrivateRuntimeDir, validateSecureSocketPath } from "@antigravity-tether/shared";
import type { DaemonLogger } from "./logger.ts";

export interface ListenTcpOptions {
  host: string;
  port: number;
  label: string;
  onConnection: (socket: net.Socket) => void;
  getLogger: () => DaemonLogger;
}

export function listenTcpServer(
  options: ListenTcpOptions,
): Promise<{ server: net.Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = net.createServer({ allowHalfOpen: true });

    server.on("connection", options.onConnection);

    const onStartupError = (err: Error): void => {
      reject(err);
    };

    server.once("error", onStartupError);
    server.listen(options.port, options.host, () => {
      server.off("error", onStartupError);
      const addr = server.address();
      const boundPort = typeof addr === "object" && addr !== null ? addr.port : options.port;
      server.on("error", (err) => {
        options.getLogger().warn(`${options.label} transient error: ${err.message}`);
      });
      resolve({ server, port: boundPort });
    });
  });
}

export interface ListenUdsOptions {
  socketPath: string;
  explicitSocketPath: boolean;
  uid: number;
  onConnection: (socket: net.Socket) => void;
  getLogger: () => DaemonLogger;
}

export function listenUdsServer(
  options: ListenUdsOptions,
): Promise<{ server: net.Server; ownedSocketIno: number | null }> {
  return new Promise((resolve, reject) => {
    try {
      if (!options.explicitSocketPath) {
        ensurePrivateRuntimeDir(path.dirname(options.socketPath), options.uid);
      }
      const socketState = validateSecureSocketPath(options.socketPath, options.uid, {
        allowMissing: true,
      });
      if (socketState === "valid-socket") {
        try {
          fs.unlinkSync(options.socketPath);
        } catch {
          // Ignore stale unlink race
        }
      }
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }

    const server = net.createServer();
    server.on("connection", options.onConnection);

    const onStartupError = (err: Error): void => {
      reject(err);
    };

    server.once("error", onStartupError);
    server.listen(options.socketPath, () => {
      server.off("error", onStartupError);
      try {
        fs.chmodSync(options.socketPath, 0o600);
      } catch {
        // Best-effort on non-POSIX filesystems
      }
      let ownedSocketIno: number | null = null;
      try {
        ownedSocketIno = fs.lstatSync(options.socketPath).ino;
      } catch {
        ownedSocketIno = null;
      }
      server.on("error", (err) => {
        options.getLogger().warn(`UDS server transient error: ${err.message}`);
      });
      resolve({ server, ownedSocketIno });
    });
  });
}

export function closeServerGracefully(server: net.Server | null): Promise<void> {
  if (!server) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    try {
      server.close(() => resolve());
    } catch {
      resolve();
    }
  });
}

/**
 * Checks whether `socketPath` has been replaced by another daemon (different inode).
 */
export function isUdsSocketReplaced(socketPath: string, ownedSocketIno: number | null): boolean {
  if (ownedSocketIno === null) {
    return false;
  }
  try {
    return fs.lstatSync(socketPath).ino !== ownedSocketIno;
  } catch {
    // Ignore stat race / ENOENT
    return false;
  }
}

/**
 * Unlinks `socketPath` ONLY if it is not a symlink and its inode still matches `ownedSocketIno`.
 */
export function unlinkOwnedUdsSocket(socketPath: string, ownedSocketIno: number | null): void {
  if (ownedSocketIno === null) {
    return;
  }
  try {
    const stat = fs.lstatSync(socketPath);
    if (!stat.isSymbolicLink() && stat.ino === ownedSocketIno) {
      fs.unlinkSync(socketPath);
    }
  } catch {
    // Ignore unlink race / ENOENT
  }
}
