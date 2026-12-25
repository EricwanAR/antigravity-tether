import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ClassifierMode } from "@antigravity-tether/shared";

export type TrafficClass = "ide-agy" | "terminal";

export interface CoreProcessAnchor {
  windowId: string;
  pid: number;
  ppid?: number;
  execPath?: string;
}

export interface ProcClassifierOptions {
  procRoot?: string;
  platform?: NodeJS.Platform;
  forceUnavailable?: boolean;
  homeDir?: string;
  cacheTtlMs?: number;
  extraCorePids?: number[];
}

export interface ConnectionEndpointInfo {
  remoteAddress?: string;
  remotePort?: number;
  localAddress?: string;
  localPort?: number;
}

const SHELL_NAMES = new Set<string>([
  "sh",
  "bash",
  "zsh",
  "dash",
  "fish",
  "csh",
  "tcsh",
  "ksh",
  "mksh",
  "ash",
  "pwsh",
  "screen",
  "tmux",
]);

function stripDeletedSuffix(exePath: string): string {
  const suffix = " (deleted)";
  return exePath.endsWith(suffix) ? exePath.slice(0, -suffix.length) : exePath;
}

function isLittleEndian(): boolean {
  return os.endianness() === "LE";
}

function formatPortHex(port: number): string {
  return (port & 0xffff).toString(16).toUpperCase().padStart(4, "0");
}

function normalizeIpv4Address(rawAddr: string): string | null {
  const trimmed = rawAddr.trim().toLowerCase();
  if (trimmed.startsWith("::ffff:")) {
    return normalizeIpv4Address(trimmed.slice("::ffff:".length));
  }
  const parts = trimmed.split(".");
  if (parts.length !== 4) {
    return null;
  }
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      return null;
    }
    const n = Number(part);
    if (n < 0 || n > 255) {
      return null;
    }
  }
  return trimmed;
}

/**
 * Formats an IPv4 address + port in Linux `/proc/net/tcp` hex format.
 * On little-endian Linux, `127.0.0.1:17890` -> `0100007F:45E2`.
 */
export function formatIpv4PortHex(
  address: string,
  port: number,
  littleEndian: boolean = isLittleEndian(),
): string | null {
  const ipv4 = normalizeIpv4Address(address);
  if (ipv4 === null) {
    return null;
  }
  const octets = ipv4.split(".").map((n) => Number(n));
  const o0 = octets[0] ?? 0;
  const o1 = octets[1] ?? 0;
  const o2 = octets[2] ?? 0;
  const o3 = octets[3] ?? 0;

  const u32 = littleEndian
    ? ((o3 << 24) | (o2 << 16) | (o1 << 8) | o0) >>> 0
    : ((o0 << 24) | (o1 << 16) | (o2 << 8) | o3) >>> 0;

  return `${u32.toString(16).toUpperCase().padStart(8, "0")}:${formatPortHex(port)}`;
}

function expandIpv6ToBytes(address: string): Uint8Array | null {
  let addr = address.trim().toLowerCase();
  if (addr.startsWith("[") && addr.endsWith("]")) {
    addr = addr.slice(1, -1);
  }
  const zoneIdx = addr.indexOf("%");
  if (zoneIdx !== -1) {
    addr = addr.slice(0, zoneIdx);
  }

  // Handle IPv4-mapped suffix like ::ffff:127.0.0.1
  const lastColon = addr.lastIndexOf(":");
  if (lastColon !== -1 && addr.slice(lastColon + 1).includes(".")) {
    const ipv4 = normalizeIpv4Address(addr.slice(lastColon + 1));
    if (!ipv4) {
      return null;
    }
    const octets = ipv4.split(".").map((n) => Number(n));
    const hi = (((octets[0] ?? 0) << 8) | (octets[1] ?? 0)).toString(16);
    const lo = (((octets[2] ?? 0) << 8) | (octets[3] ?? 0)).toString(16);
    addr = `${addr.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const doubleColonParts = addr.split("::");
  if (doubleColonParts.length > 2) {
    return null;
  }

  const leftStr = doubleColonParts[0] ?? "";
  const rightStr = doubleColonParts[1];

  const leftGroups = leftStr.length > 0 ? leftStr.split(":") : [];
  const rightGroups = rightStr !== undefined && rightStr.length > 0 ? rightStr.split(":") : [];

  let groups: string[];
  if (doubleColonParts.length === 2) {
    const missing = 8 - (leftGroups.length + rightGroups.length);
    if (missing < 0) {
      return null;
    }
    groups = [...leftGroups, ...new Array<string>(missing).fill("0"), ...rightGroups];
  } else {
    groups = leftGroups;
  }

  if (groups.length !== 8) {
    return null;
  }

  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i += 1) {
    const g = groups[i];
    if (g === undefined || !/^[0-9a-f]{1,4}$/.test(g)) {
      return null;
    }
    const val = parseInt(g, 16);
    bytes[i * 2] = (val >> 8) & 0xff;
    bytes[i * 2 + 1] = val & 0xff;
  }
  return bytes;
}

/**
 * Formats an IPv6 (or IPv4-mapped IPv6) address + port in Linux `/proc/net/tcp6` hex format.
 * Each 32-bit word is printed in host endianness.
 */
export function formatIpv6PortHex(
  address: string,
  port: number,
  littleEndian: boolean = isLittleEndian(),
): string | null {
  let addr = address.trim();
  const ipv4 = normalizeIpv4Address(addr);
  if (ipv4 !== null && !addr.includes(":")) {
    addr = `::ffff:${ipv4}`;
  }

  const bytes = expandIpv6ToBytes(addr);
  if (!bytes) {
    return null;
  }

  let hex = "";
  for (let w = 0; w < 4; w += 1) {
    const b0 = bytes[w * 4] ?? 0;
    const b1 = bytes[w * 4 + 1] ?? 0;
    const b2 = bytes[w * 4 + 2] ?? 0;
    const b3 = bytes[w * 4 + 3] ?? 0;
    const u32 = littleEndian
      ? ((b3 << 24) | (b2 << 16) | (b1 << 8) | b0) >>> 0
      : ((b0 << 24) | (b1 << 16) | (b2 << 8) | b3) >>> 0;
    hex += u32.toString(16).toUpperCase().padStart(8, "0");
  }
  return `${hex}:${formatPortHex(port)}`;
}

/**
 * Parses `/proc/net/tcp` or `/proc/net/tcp6` text and returns the inode of the socket whose
 * `local_address` and `rem_address` match the given hex strings.
 */
export function parseProcNetTcpInode(
  tableContent: string,
  localHex: string,
  remoteHex: string,
): string | null {
  const lines = tableContent.split("\n");
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i]?.trim();
    if (!line) {
      continue;
    }
    const cols = line.split(/\s+/);
    if (cols.length < 10) {
      continue;
    }
    if (cols[1] === localHex && cols[2] === remoteHex) {
      const inode = cols[9];
      if (inode && inode !== "0") {
        return inode;
      }
    }
  }
  return null;
}

function readProcStatPpidAndComm(
  procRoot: string,
  pid: number,
): { comm: string; ppid: number } | null {
  let stat: string;
  try {
    stat = fs.readFileSync(path.join(procRoot, String(pid), "stat"), "utf8");
  } catch {
    return null;
  }
  const openParen = stat.indexOf("(");
  const closeParen = stat.lastIndexOf(")");
  if (openParen === -1 || closeParen === -1 || closeParen <= openParen) {
    return null;
  }
  const comm = stat.slice(openParen + 1, closeParen);
  const rest = stat.slice(closeParen + 2).trim().split(/\s+/);
  // rest[0] = state, rest[1] = ppid
  const ppidNum = Number(rest[1]);
  if (!Number.isInteger(ppidNum) || ppidNum < 0) {
    return null;
  }
  return { comm, ppid: ppidNum };
}

function isPathInsideDir(targetPath: string, dirPath: string): boolean {
  const normTarget = path.resolve(targetPath);
  const normDir = path.resolve(dirPath);
  return normTarget === normDir || normTarget.startsWith(`${normDir}${path.sep}`);
}

function isAgyExecutable(exePath: string, homeDir: string): boolean {
  const geminiBinDir = path.join(homeDir, ".gemini", "bin");
  if (isPathInsideDir(exePath, geminiBinDir)) {
    return true;
  }
  const geminiDir = path.join(homeDir, ".gemini");
  if (isPathInsideDir(exePath, geminiDir)) {
    const base = path.basename(exePath).toLowerCase();
    if (base.startsWith("agy") || base.startsWith("language_server")) {
      return true;
    }
  }
  return false;
}

/**
 * Dynamically detects server root directory from an extension host's `execPath` without
 * hardcoding any server folder name (e.g. `.antigravity-server`).
 * A valid IDE remote server installation contains `product.json` alongside `node` or one level up.
 */
function detectServerRootFromExecPath(execPath: string): string | null {
  const binDir = path.dirname(execPath);
  const parentDir = path.dirname(binDir);
  for (const candidate of [binDir, parentDir]) {
    try {
      if (fs.existsSync(path.join(candidate, "product.json"))) {
        return path.resolve(candidate);
      }
    } catch {
      // Ignore permission errors
    }
  }
  return null;
}

/**
 * Scans `/proc` for already-running `agy` / Antigravity language server processes.
 * Used on cold start so `tether-remote` can prompt the user to reload if `agy` started
 * before the proxy was bound.
 */
export function detectRunningAgyPids(options?: {
  procRoot?: string;
  homeDir?: string;
  platform?: NodeJS.Platform;
}): number[] {
  const platform = options?.platform ?? process.platform;
  if (platform !== "linux") {
    return [];
  }
  const procRoot = options?.procRoot ?? "/proc";
  const homeDir = options?.homeDir ?? os.homedir();

  let entries: string[];
  try {
    entries = fs.readdirSync(procRoot);
  } catch {
    return [];
  }

  const pids: number[] = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) {
      continue;
    }
    const pid = Number(entry);
    try {
      const exe = stripDeletedSuffix(fs.readlinkSync(path.join(procRoot, entry, "exe")));
      if (isAgyExecutable(exe, homeDir)) {
        pids.push(pid);
      }
    } catch {
      // Process exited or owned by another user
    }
  }

  pids.sort((a, b) => a - b);
  return pids;
}

/**
 * Linux `/proc`-based process classifier with zero hardcoded server directory names
 * and automatic fallback to `"domain-fallback"` mode when `/proc` is unavailable.
 */
export class ProcClassifier {
  private readonly procRoot: string;
  private readonly platform: NodeJS.Platform;
  private readonly homeDir: string;
  private readonly cacheTtlMs: number;
  private readonly forceUnavailable: boolean;

  private readonly anchors = new Map<string, CoreProcessAnchor>();
  private readonly extraCorePids = new Set<number>();
  private readonly knownServerRootDirs = new Set<string>();

  private cachedCorePids = new Set<number>();
  private cacheUpdatedAt = 0;
  private mode: ClassifierMode;
  private procReadable: boolean;

  constructor(options?: ProcClassifierOptions) {
    this.procRoot = options?.procRoot ?? "/proc";
    this.platform = options?.platform ?? process.platform;
    this.homeDir = options?.homeDir ?? os.homedir();
    this.cacheTtlMs = options?.cacheTtlMs ?? 2_000;
    this.forceUnavailable = options?.forceUnavailable ?? false;

    if (options?.extraCorePids) {
      for (const pid of options.extraCorePids) {
        if (Number.isInteger(pid) && pid > 0) {
          this.extraCorePids.add(pid);
        }
      }
    }

    this.procReadable = this.probeProcReadable();
    this.mode = this.procReadable ? "proc" : "domain-fallback";
  }

  getMode(): ClassifierMode {
    return this.mode;
  }

  isProcReadable(): boolean {
    return this.procReadable;
  }

  getCachedCorePids(): ReadonlySet<number> {
    if (Date.now() - this.cacheUpdatedAt > this.cacheTtlMs || this.cacheUpdatedAt === 0) {
      this.refreshCorePids();
    }
    return this.cachedCorePids;
  }

  registerAnchor(anchor: CoreProcessAnchor): void {
    const resolved: CoreProcessAnchor = { ...anchor };

    if (this.procReadable) {
      if (resolved.ppid === undefined) {
        const stat = readProcStatPpidAndComm(this.procRoot, anchor.pid);
        if (stat && stat.ppid > 1) {
          resolved.ppid = stat.ppid;
        }
      }
      if (resolved.execPath === undefined) {
        try {
          resolved.execPath = stripDeletedSuffix(
            fs.readlinkSync(path.join(this.procRoot, String(anchor.pid), "exe")),
          );
        } catch {
          // Ignore if unreadable
        }
      }
    }

    if (resolved.execPath) {
      const serverRoot = detectServerRootFromExecPath(resolved.execPath);
      if (serverRoot) {
        this.knownServerRootDirs.add(serverRoot);
      }
    }

    this.anchors.set(anchor.windowId, resolved);
    this.cacheUpdatedAt = 0;
  }

  unregisterAnchor(windowId: string): void {
    if (this.anchors.delete(windowId)) {
      this.cacheUpdatedAt = 0;
    }
  }

  registerCorePid(pid: number): void {
    if (Number.isInteger(pid) && pid > 0) {
      this.extraCorePids.add(pid);
      this.cachedCorePids.add(pid);
    }
  }

  unregisterCorePid(pid: number): void {
    this.extraCorePids.delete(pid);
    this.cacheUpdatedAt = 0;
  }

  /**
   * Refreshes the small set of core IDE / `agy` PIDs.
   */
  refreshCorePids(): void {
    const nextPids = new Set<number>();

    for (const pid of this.extraCorePids) {
      nextPids.add(pid);
    }

    for (const anchor of this.anchors.values()) {
      if (anchor.pid > 0) {
        nextPids.add(anchor.pid);
      }
      if (anchor.ppid !== undefined && anchor.ppid > 1) {
        nextPids.add(anchor.ppid);
      }
    }

    if (this.procReadable) {
      let entries: string[] = [];
      try {
        entries = fs.readdirSync(this.procRoot);
      } catch {
        this.switchToFallback();
      }

      for (const entry of entries) {
        if (!/^\d+$/.test(entry)) {
          continue;
        }
        const pid = Number(entry);
        if (nextPids.has(pid)) {
          continue;
        }
        let exe: string;
        try {
          exe = stripDeletedSuffix(fs.readlinkSync(path.join(this.procRoot, entry, "exe")));
        } catch {
          continue;
        }

        if (isAgyExecutable(exe, this.homeDir)) {
          nextPids.add(pid);
          continue;
        }

        if (this.knownServerRootDirs.size > 0 && this.matchesKnownServerDir(exe)) {
          if (!this.hasShellAncestor(pid)) {
            nextPids.add(pid);
          }
        }
      }
    }

    this.cachedCorePids = nextPids;
    this.cacheUpdatedAt = Date.now();
  }

  /**
   * Classifies an incoming TCP connection to the local proxy listener.
   * Returns `"ide-agy"`, `"terminal"`, or `null` when operating in `"domain-fallback"` mode.
   */
  classifyConnection(info: ConnectionEndpointInfo): TrafficClass | null {
    if (this.mode !== "proc") {
      return null;
    }

    const { remoteAddress, remotePort, localAddress, localPort } = info;
    if (
      !remoteAddress ||
      !localAddress ||
      remotePort === undefined ||
      localPort === undefined
    ) {
      return "terminal";
    }

    const inode = this.lookupClientSocketInode(
      remoteAddress,
      remotePort,
      localAddress,
      localPort,
    );
    if (inode === null) {
      // If lookup switched us to fallback due to unreadable /proc, honor that immediately.
      if (this.mode !== "proc") {
        return null;
      }
      return "terminal";
    }

    const now = Date.now();
    if (this.cacheUpdatedAt === 0 || now - this.cacheUpdatedAt > this.cacheTtlMs) {
      this.refreshCorePids();
    }

    if (this.inodeBelongsToPids(inode, this.cachedCorePids)) {
      return "ide-agy";
    }

    // On cache miss, refresh once if cache is older than 200ms (catches newly spawned agy processes)
    if (now - this.cacheUpdatedAt > 200) {
      const previous = this.cachedCorePids;
      this.refreshCorePids();
      const newlyAdded = new Set<number>();
      for (const pid of this.cachedCorePids) {
        if (!previous.has(pid)) {
          newlyAdded.add(pid);
        }
      }
      if (newlyAdded.size > 0 && this.inodeBelongsToPids(inode, newlyAdded)) {
        return "ide-agy";
      }
    }

    return "terminal";
  }

  private probeProcReadable(): boolean {
    if (this.forceUnavailable || this.platform !== "linux") {
      return false;
    }
    try {
      fs.accessSync(path.join(this.procRoot, "net", "tcp"), fs.constants.R_OK);
      return true;
    } catch {
      return false;
    }
  }

  private switchToFallback(): void {
    this.procReadable = false;
    this.mode = "domain-fallback";
  }

  private matchesKnownServerDir(exePath: string): boolean {
    for (const dir of this.knownServerRootDirs) {
      if (isPathInsideDir(exePath, dir)) {
        return true;
      }
    }
    return false;
  }

  private hasShellAncestor(pid: number): boolean {
    let cur = pid;
    for (let depth = 0; depth < 6; depth += 1) {
      const stat = readProcStatPpidAndComm(this.procRoot, cur);
      if (!stat) {
        return false;
      }
      const comm = stat.comm.toLowerCase();
      if (SHELL_NAMES.has(comm)) {
        return true;
      }
      if (stat.ppid <= 1 || stat.ppid === cur) {
        return false;
      }
      cur = stat.ppid;
    }
    return false;
  }

  private lookupClientSocketInode(
    clientAddress: string,
    clientPort: number,
    serverAddress: string,
    serverPort: number,
  ): string | null {
    // Try IPv4 table first when addresses are IPv4 or IPv4-mapped IPv6
    const localHex4 = formatIpv4PortHex(clientAddress, clientPort);
    const remoteHex4 = formatIpv4PortHex(serverAddress, serverPort);
    if (localHex4 !== null && remoteHex4 !== null) {
      let tcpTable: string;
      try {
        tcpTable = fs.readFileSync(path.join(this.procRoot, "net", "tcp"), "utf8");
      } catch {
        this.switchToFallback();
        return null;
      }
      const found = parseProcNetTcpInode(tcpTable, localHex4, remoteHex4);
      if (found !== null) {
        return found;
      }
    }

    // Try IPv6 table for ::1 or IPv4-mapped IPv6 sockets
    const localHex6 = formatIpv6PortHex(clientAddress, clientPort);
    const remoteHex6 = formatIpv6PortHex(serverAddress, serverPort);
    if (localHex6 !== null && remoteHex6 !== null) {
      try {
        const tcp6Table = fs.readFileSync(path.join(this.procRoot, "net", "tcp6"), "utf8");
        const found6 = parseProcNetTcpInode(tcp6Table, localHex6, remoteHex6);
        if (found6 !== null) {
          return found6;
        }
      } catch {
        // tcp6 may not exist if IPv6 is disabled in kernel
      }
    }

    return null;
  }

  private inodeBelongsToPids(inode: string, pids: ReadonlySet<number>): boolean {
    const target = `socket:[${inode}]`;
    for (const pid of pids) {
      const fdDir = path.join(this.procRoot, String(pid), "fd");
      let fds: string[];
      try {
        fds = fs.readdirSync(fdDir);
      } catch {
        continue;
      }
      for (const fd of fds) {
        try {
          const link = fs.readlinkSync(path.join(fdDir, fd));
          if (link === target) {
            return true;
          }
        } catch {
          // fd closed concurrently
        }
      }
    }
    return false;
  }
}
