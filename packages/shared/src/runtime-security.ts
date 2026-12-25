import { chmodSync, lstatSync, mkdirSync, type Stats } from "node:fs";
import { dirname } from "node:path";

export interface ValidateSecureSocketPathOptions {
  allowMissing?: boolean;
}

export type SocketPathValidationResult = "missing" | "valid-socket";

function resolveExpectedUid(expectedUid?: number): number | undefined {
  if (typeof expectedUid === "number") {
    return expectedUid;
  }
  return typeof process.getuid === "function" ? process.getuid() : undefined;
}

function getErrnoCode(err: unknown): string | undefined {
  return typeof err === "object" && err !== null && "code" in err
    ? String((err as NodeJS.ErrnoException).code)
    : undefined;
}

/**
 * Ensures `dirPath` exists as a non-symlink directory owned by `expectedUid`
 * with strict `0700` permissions (no group/other access) on POSIX platforms.
 *
 * Refuses symlinks (including dangling symlinks), non-directories, foreign-UID
 * ownership, and directories whose mode cannot be tightened to `0700`.
 */
export function ensurePrivateRuntimeDir(dirPath: string, expectedUid?: number): void {
  if (!dirPath || dirPath.trim().length === 0) {
    throw new Error("Runtime directory path must not be empty");
  }

  const uid = resolveExpectedUid(expectedUid);
  let stat: Stats | null = null;

  try {
    stat = lstatSync(dirPath);
  } catch (err) {
    if (getErrnoCode(err) !== "ENOENT") {
      throw new Error(
        `Failed to inspect runtime directory "${dirPath}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  if (stat === null) {
    try {
      mkdirSync(dirPath, { mode: 0o700 });
    } catch (err) {
      if (getErrnoCode(err) !== "EEXIST") {
        throw new Error(
          `Failed to create private runtime directory "${dirPath}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    stat = lstatSync(dirPath);
  }

  if (stat.isSymbolicLink()) {
    throw new Error(`Refusing symlink at runtime directory: ${dirPath}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`Refusing non-directory at runtime directory: ${dirPath}`);
  }

  if (process.platform !== "win32") {
    if (typeof uid === "number" && stat.uid !== uid) {
      throw new Error(
        `Refusing runtime directory owned by foreign uid ${stat.uid} (expected ${uid}): ${dirPath}`,
      );
    }

    const currentMode = stat.mode & 0o777;
    if (currentMode !== 0o700) {
      chmodSync(dirPath, 0o700);
      const verified = lstatSync(dirPath);
      if (verified.isSymbolicLink()) {
        throw new Error(`Refusing symlink at runtime directory: ${dirPath}`);
      }
      if (!verified.isDirectory()) {
        throw new Error(`Refusing non-directory at runtime directory: ${dirPath}`);
      }
      if (typeof uid === "number" && verified.uid !== uid) {
        throw new Error(
          `Refusing runtime directory owned by foreign uid ${verified.uid} (expected ${uid}): ${dirPath}`,
        );
      }
      const verifiedMode = verified.mode & 0o777;
      if (verifiedMode !== 0o700) {
        throw new Error(
          `Failed to enforce 0700 permissions on runtime directory "${dirPath}" (mode is 0${verifiedMode.toString(8)})`,
        );
      }
    }
  }
}

/**
 * Validates that a daemon Unix domain socket path lives inside a private, non-symlink,
 * same-UID parent directory (no group/other permission bits, i.e. `(mode & 0o077) === 0`),
 * and that the socket path itself is either missing (when `allowMissing` is true) or a
 * non-symlink Unix domain socket owned by `expectedUid`.
 */
export function validateSecureSocketPath(
  socketPath: string,
  expectedUid?: number,
  options?: ValidateSecureSocketPathOptions,
): SocketPathValidationResult {
  if (!socketPath || socketPath.trim().length === 0) {
    throw new Error("Daemon socket path must not be empty");
  }

  const uid = resolveExpectedUid(expectedUid);
  const allowMissing = options?.allowMissing ?? true;
  const parentDir = dirname(socketPath);

  let parentStat: Stats;
  try {
    parentStat = lstatSync(parentDir);
  } catch (err) {
    throw new Error(
      `Daemon socket parent directory "${parentDir}" is inaccessible: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (parentStat.isSymbolicLink()) {
    throw new Error(`Refusing symlink parent directory for daemon socket: ${parentDir}`);
  }
  if (!parentStat.isDirectory()) {
    throw new Error(`Refusing non-directory parent for daemon socket: ${parentDir}`);
  }

  if (process.platform !== "win32") {
    if (typeof uid === "number" && parentStat.uid !== uid) {
      throw new Error(
        `Refusing daemon socket parent directory owned by foreign uid ${parentStat.uid} (expected ${uid}): ${parentDir}`,
      );
    }
    if ((parentStat.mode & 0o077) !== 0) {
      const oct = (parentStat.mode & 0o777).toString(8).padStart(3, "0");
      throw new Error(
        `Refusing insecure daemon socket parent directory mode 0${oct} (must not grant group/other access): ${parentDir}`,
      );
    }
  }

  let socketStat: Stats;
  try {
    socketStat = lstatSync(socketPath);
  } catch (err) {
    if (getErrnoCode(err) === "ENOENT") {
      if (allowMissing) {
        return "missing";
      }
      throw new Error(`Daemon socket does not exist: ${socketPath}`);
    }
    throw new Error(
      `Failed to inspect daemon socket "${socketPath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (socketStat.isSymbolicLink()) {
    throw new Error(`Refusing symlink at daemon socket path: ${socketPath}`);
  }
  if (!socketStat.isSocket()) {
    throw new Error(`Refusing non-socket at daemon socket path: ${socketPath}`);
  }
  if (process.platform !== "win32" && typeof uid === "number" && socketStat.uid !== uid) {
    throw new Error(
      `Refusing daemon socket owned by foreign uid ${socketStat.uid} (expected ${uid}): ${socketPath}`,
    );
  }

  return "valid-socket";
}
