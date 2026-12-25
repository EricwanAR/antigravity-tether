import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ClassifierMode, RoutingMode } from "@antigravity-tether/shared";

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
  routingMode?: RoutingMode;
  homeDir?: string;
  cacheTtlMs?: number;
  /** Short TTL for `/proc/net/tcp[6]` table snapshots & inode lookup cache (default 25ms; 0 disables). */
  tableSnapshotTtlMs?: number;
  /** Minimum cooldown between cache-miss core-PID refreshes after warm-up (default 20ms). */
  missRefreshCooldownMs?: number;
  /** Injectable clock for deterministic tests (default `Date.now`). */
  nowFn?: () => number;
  extraCorePids?: number[];
}

export interface ConnectionEndpointInfo {
  remoteAddress?: string;
  remotePort?: number;
  localAddress?: string;
  localPort?: number;
}

export interface DetailedClassificationResult {
  trafficClass: TrafficClass | null;
  pid?: number;
  exe?: string | null;
  reason: string;
  /** True when `/proc` missed core PIDs and skipped refresh solely due to cooldown (provisional `"terminal"`, not cached). */
  cooldownUnverified?: boolean;
  /** Remaining cooldown duration in ms before a shared core-PID refresh can verify this socket. */
  retryAfterMs?: number;
}

export interface TrackedCorePidInfo {
  pid: number;
  exe: string | null;
}

export interface ProcClassifierDiagnosticInfo {
  mode: ClassifierMode;
  routingMode: RoutingMode;
  procReadable: boolean;
  geminiDirs: string[];
  serverRootDirs: string[];
  trackedCorePids: TrackedCorePidInfo[];
  trackedAgyDetected: boolean;
  lastFallbackReason: string | null;
}

interface TableSnapshotCacheEntry {
  content: string;
  readAt: number;
}

interface InodeCacheEntry {
  trafficClass: TrafficClass;
  pid?: number;
  expiresAt: number;
}

type InodeLookupResult =
  | { kind: "found"; inode: string }
  | { kind: "indeterminate"; reason: string };

type PidLookupOutcome =
  | { kind: "ide-agy"; pid: number }
  | { kind: "terminal"; cooldownUnverified?: boolean; retryAfterMs?: number }
  | { kind: "indeterminate"; reason: string };

interface ResolvedGeminiPaths {
  geminiDirs: string[];
  geminiBinDirs: string[];
  agyExePaths: string[];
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

function safeRealpath(targetPath: string): string | null {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return null;
  }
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

function readProcExe(procRoot: string, pid: number): string | null {
  try {
    return stripDeletedSuffix(fs.readlinkSync(path.join(procRoot, String(pid), "exe")));
  } catch {
    return null;
  }
}

function readProcCmdlineArgv0(procRoot: string, pid: number): string | null {
  try {
    const raw = fs.readFileSync(path.join(procRoot, String(pid), "cmdline"));
    if (raw.length === 0) {
      return null;
    }
    const nulIdx = raw.indexOf(0);
    const slice = nulIdx === -1 ? raw : raw.subarray(0, nulIdx);
    const argv0 = slice.toString("utf8").trim();
    return argv0.length > 0 ? argv0 : null;
  } catch {
    return null;
  }
}

function isPathInsideDir(targetPath: string, dirPath: string): boolean {
  const normTarget = path.resolve(targetPath);
  const normDir = path.resolve(dirPath);
  return normTarget === normDir || normTarget.startsWith(`${normDir}${path.sep}`);
}

/**
 * Resolves BOTH logical and canonical `realpathSync` paths for `~/.gemini`, `~/.gemini/bin`,
 * and `~/.gemini/bin/agy` so symlinked home/dev directories (e.g. Docker `/root/.gemini -> ...`)
 * match kernel `/proc/<pid>/exe` realpaths reliably.
 */
function resolveGeminiPaths(homeDir: string): ResolvedGeminiPaths {
  const geminiSet = new Set<string>();
  const binSet = new Set<string>();
  const agySet = new Set<string>();

  const logicalGemini = path.resolve(homeDir, ".gemini");
  const logicalBin = path.resolve(homeDir, ".gemini", "bin");
  const logicalAgy = path.resolve(homeDir, ".gemini", "bin", "agy");

  geminiSet.add(logicalGemini);
  binSet.add(logicalBin);
  agySet.add(logicalAgy);

  const realGemini = safeRealpath(logicalGemini);
  if (realGemini) {
    geminiSet.add(realGemini);
    binSet.add(path.resolve(realGemini, "bin"));
    agySet.add(path.resolve(realGemini, "bin", "agy"));
  }

  const realBin = safeRealpath(logicalBin);
  if (realBin) {
    binSet.add(realBin);
    agySet.add(path.resolve(realBin, "agy"));
  }

  const realAgy = safeRealpath(logicalAgy);
  if (realAgy) {
    agySet.add(realAgy);
  }

  return {
    geminiDirs: [...geminiSet],
    geminiBinDirs: [...binSet],
    agyExePaths: [...agySet],
  };
}

function isAgyExecutable(exePath: string, geminiPaths: ResolvedGeminiPaths): boolean {
  const normExe = path.resolve(exePath);

  if (geminiPaths.agyExePaths.includes(normExe)) {
    return true;
  }

  for (const binDir of geminiPaths.geminiBinDirs) {
    if (isPathInsideDir(normExe, binDir)) {
      return true;
    }
  }

  const base = path.basename(normExe).toLowerCase();
  if (base.startsWith("agy") || base.startsWith("language_server")) {
    for (const geminiDir of geminiPaths.geminiDirs) {
      if (isPathInsideDir(normExe, geminiDir)) {
        return true;
      }
    }
  }

  return false;
}

function isAgyProcessByExeOrCmdline(
  procRoot: string,
  pid: number,
  exe: string | null,
  geminiPaths: ResolvedGeminiPaths,
): boolean {
  if (exe && isAgyExecutable(exe, geminiPaths)) {
    return true;
  }

  // Secondary fallback on /proc/<pid>/cmdline argv[0] for wrappers or bind mounts
  const argv0 = readProcCmdlineArgv0(procRoot, pid);
  if (!argv0) {
    return false;
  }
  if (path.isAbsolute(argv0)) {
    if (isAgyExecutable(argv0, geminiPaths)) {
      return true;
    }
    const realArgv0 = safeRealpath(argv0);
    if (realArgv0 && isAgyExecutable(realArgv0, geminiPaths)) {
      return true;
    }
  }
  return false;
}

/**
 * Dynamically detects server root directories (both logical and canonical realpath) from an
 * extension host's `execPath` without hardcoding any server folder name (e.g. `.antigravity-server`).
 * A valid IDE remote server installation contains `product.json` alongside `node` or one level up.
 */
function detectServerRootsFromExecPath(execPath: string): string[] {
  const execCandidates = new Set<string>([path.resolve(execPath)]);
  const realExec = safeRealpath(execPath);
  if (realExec) {
    execCandidates.add(realExec);
  }

  const roots = new Set<string>();
  for (const candidateExec of execCandidates) {
    const binDir = path.dirname(candidateExec);
    const parentDir = path.dirname(binDir);
    for (const dir of [binDir, parentDir]) {
      try {
        if (fs.existsSync(path.join(dir, "product.json"))) {
          const resolvedDir = path.resolve(dir);
          roots.add(resolvedDir);
          const realDir = safeRealpath(resolvedDir);
          if (realDir) {
            roots.add(realDir);
          }
        }
      } catch {
        // Ignore permission errors
      }
    }
  }

  return [...roots];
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
  const geminiPaths = resolveGeminiPaths(homeDir);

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
    const exe = readProcExe(procRoot, pid);
    if (isAgyProcessByExeOrCmdline(procRoot, pid, exe, geminiPaths)) {
      pids.push(pid);
    }
  }

  pids.sort((a, b) => a - b);
  return pids;
}

/**
 * Linux `/proc`-based process classifier with zero hardcoded server directory names,
 * symlink realpath resolution, anchor-bounded shell-ancestor checks, and automatic
 * fallback to `"domain-fallback"` mode when `/proc` is unavailable.
 */
export class ProcClassifier {
  private readonly procRoot: string;
  private readonly platform: NodeJS.Platform;
  private readonly homeDir: string;
  private readonly cacheTtlMs: number;
  private readonly tableSnapshotTtlMs: number;
  private readonly missRefreshCooldownMs: number;
  private readonly nowFn: () => number;
  private readonly forceUnavailable: boolean;
  private readonly createdAt: number;

  private readonly anchors = new Map<string, CoreProcessAnchor>();
  private readonly extraCorePids = new Set<number>();
  private readonly knownServerRootDirs = new Set<string>();

  private cachedCorePids = new Set<number>();
  private cacheUpdatedAt = 0;
  private lastMissRefreshAt = 0;
  private routingMode: RoutingMode;
  private procReadable: boolean;
  private lastFallbackReason: string | null = null;

  private tcpTableCache: TableSnapshotCacheEntry | null = null;
  private tcp6TableCache: TableSnapshotCacheEntry | null = null;
  private readonly inodeCache = new Map<string, InodeCacheEntry>();

  constructor(options?: ProcClassifierOptions) {
    this.procRoot = options?.procRoot ?? "/proc";
    this.platform = options?.platform ?? process.platform;
    this.homeDir = options?.homeDir ?? os.homedir();
    this.cacheTtlMs = options?.cacheTtlMs ?? 2_000;
    this.tableSnapshotTtlMs = Math.max(0, options?.tableSnapshotTtlMs ?? 25);
    this.missRefreshCooldownMs = Math.max(0, options?.missRefreshCooldownMs ?? 20);
    this.nowFn = options?.nowFn ?? (() => Date.now());
    this.createdAt = this.nowFn();
    this.forceUnavailable = options?.forceUnavailable ?? false;
    this.routingMode = options?.routingMode ?? "auto";

    if (options?.extraCorePids) {
      for (const pid of options.extraCorePids) {
        if (Number.isInteger(pid) && pid > 0) {
          this.extraCorePids.add(pid);
        }
      }
    }

    this.procReadable = this.probeProcReadable();
    if (!this.procReadable) {
      this.lastFallbackReason = this.forceUnavailable
        ? "forced-unavailable"
        : this.platform !== "linux"
          ? `non-linux:${this.platform}`
          : "proc-net-tcp-unreadable";
    }
  }

  getRoutingMode(): RoutingMode {
    return this.routingMode;
  }

  setRoutingMode(mode: RoutingMode): void {
    this.routingMode = mode;
  }

  getMode(): ClassifierMode {
    if (this.routingMode === "domain") {
      return "domain-manual";
    }
    return this.procReadable ? "proc" : "domain-fallback";
  }

  isProcReadable(): boolean {
    return this.procReadable;
  }

  getCachedCorePids(): ReadonlySet<number> {
    if (this.routingMode === "domain") {
      return this.cachedCorePids;
    }
    if (Date.now() - this.cacheUpdatedAt > this.cacheTtlMs || this.cacheUpdatedAt === 0) {
      this.refreshCorePids();
    }
    return this.cachedCorePids;
  }

  /**
   * Returns diagnostic visibility into resolved `.gemini` paths, server roots, and tracked core PIDs.
   */
  getDiagnosticInfo(): ProcClassifierDiagnosticInfo {
    const corePids = this.getCachedCorePids();
    const geminiPaths = resolveGeminiPaths(this.homeDir);
    const geminiDirSet = new Set<string>([
      ...geminiPaths.geminiDirs,
      ...geminiPaths.geminiBinDirs,
    ]);

    let trackedAgyDetected = false;
    const trackedCorePids: TrackedCorePidInfo[] = [...corePids]
      .sort((a, b) => a - b)
      .map((pid) => {
        const exe = this.procReadable ? readProcExe(this.procRoot, pid) : null;
        if (
          !trackedAgyDetected &&
          this.procReadable &&
          isAgyProcessByExeOrCmdline(this.procRoot, pid, exe, geminiPaths)
        ) {
          trackedAgyDetected = true;
        }
        return { pid, exe };
      });

    return {
      mode: this.getMode(),
      routingMode: this.routingMode,
      procReadable: this.procReadable,
      geminiDirs: [...geminiDirSet],
      serverRootDirs: [...this.knownServerRootDirs],
      trackedCorePids,
      trackedAgyDetected,
      lastFallbackReason: this.lastFallbackReason,
    };
  }

  registerAnchor(anchor: CoreProcessAnchor): void {
    const resolved: CoreProcessAnchor = { ...anchor };
    let procExe: string | null = null;

    if (this.procReadable) {
      if (resolved.ppid === undefined) {
        const stat = readProcStatPpidAndComm(this.procRoot, anchor.pid);
        if (stat && stat.ppid > 1) {
          resolved.ppid = stat.ppid;
        }
      }
      // Always inspect /proc/<pid>/exe when readable so canonical realpaths are discovered
      // even when anchor.execPath was supplied through a symlinked path.
      procExe = readProcExe(this.procRoot, anchor.pid);
      if (resolved.execPath === undefined && procExe !== null) {
        resolved.execPath = procExe;
      }
    }

    if (resolved.execPath) {
      for (const root of detectServerRootsFromExecPath(resolved.execPath)) {
        this.knownServerRootDirs.add(root);
      }
    }
    if (procExe && procExe !== resolved.execPath) {
      for (const root of detectServerRootsFromExecPath(procExe)) {
        this.knownServerRootDirs.add(root);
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
    const anchorPids = new Set<number>();
    const nextPids = new Set<number>();

    for (const pid of this.extraCorePids) {
      anchorPids.add(pid);
      nextPids.add(pid);
    }

    for (const anchor of this.anchors.values()) {
      if (anchor.pid > 0) {
        anchorPids.add(anchor.pid);
        nextPids.add(anchor.pid);
      }
      if (anchor.ppid !== undefined && anchor.ppid > 1) {
        anchorPids.add(anchor.ppid);
        nextPids.add(anchor.ppid);
      }
    }

    if (this.procReadable) {
      // Refresh dynamically so symlinks created/updated after daemon boot are always picked up
      const geminiPaths = resolveGeminiPaths(this.homeDir);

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

        const exe = readProcExe(this.procRoot, pid);
        if (isAgyProcessByExeOrCmdline(this.procRoot, pid, exe, geminiPaths)) {
          nextPids.add(pid);
          continue;
        }

        if (exe && this.knownServerRootDirs.size > 0 && this.matchesKnownServerDir(exe)) {
          if (!this.hasShellAncestor(pid, anchorPids)) {
            nextPids.add(pid);
          }
        }
      }
    }

    this.cachedCorePids = nextPids;
    this.cacheUpdatedAt = this.nowFn();
  }

  /**
   * Classifies an incoming TCP connection to the local proxy listener.
   * Returns `"ide-agy"`, confirmed `"terminal"`, or `null` when operating in
   * `"domain-manual"` / `"domain-fallback"` mode or when classification is indeterminate
   * (e.g. `EACCES`/`EPERM` on `/proc/<pid>/fd`, unreadable `tcp6`, or vanished socket inode).
   */
  classifyConnection(info: ConnectionEndpointInfo): TrafficClass | null {
    // Fast-path: manual domain mode skips ALL /proc I/O immediately!
    if (this.routingMode === "domain") {
      return null;
    }
    if (!this.procReadable) {
      return null;
    }

    const outcome = this.classifyConnectionInternal(info);
    if (outcome.kind === "ide-agy") {
      return "ide-agy";
    }
    if (outcome.kind === "terminal") {
      return "terminal";
    }
    return null;
  }

  /**
   * Detailed variant returning matched PID, resolved executable path, and reason for debug logging.
   */
  classifyConnectionDetailed(info: ConnectionEndpointInfo): DetailedClassificationResult {
    if (this.routingMode === "domain") {
      return { trafficClass: null, reason: "domain-manual" };
    }
    if (!this.procReadable) {
      return {
        trafficClass: null,
        reason: this.lastFallbackReason ?? "domain-fallback",
      };
    }

    const outcome = this.classifyConnectionInternal(info);
    if (outcome.kind === "ide-agy") {
      return {
        trafficClass: "ide-agy",
        pid: outcome.pid,
        exe: readProcExe(this.procRoot, outcome.pid),
        reason: "proc-core-pid",
      };
    }
    if (outcome.kind === "terminal") {
      return {
        trafficClass: "terminal",
        reason: outcome.cooldownUnverified ? "proc-cooldown-unverified" : "proc-non-core",
        ...(outcome.cooldownUnverified
          ? { cooldownUnverified: true, retryAfterMs: outcome.retryAfterMs }
          : {}),
      };
    }
    return {
      trafficClass: null,
      reason: outcome.reason,
    };
  }

  private classifyConnectionInternal(info: ConnectionEndpointInfo): PidLookupOutcome {
    const { remoteAddress, remotePort, localAddress, localPort } = info;
    if (
      !remoteAddress ||
      !localAddress ||
      remotePort === undefined ||
      localPort === undefined
    ) {
      return { kind: "indeterminate", reason: "missing-socket-endpoint" };
    }

    const inodeResult = this.lookupClientSocketInode(
      remoteAddress,
      remotePort,
      localAddress,
      localPort,
    );
    if (inodeResult.kind === "indeterminate") {
      this.lastFallbackReason = inodeResult.reason;
      return inodeResult;
    }

    const inode = inodeResult.inode;
    const now = this.nowFn();

    // M7: Short-TTL inode lookup cache
    if (this.tableSnapshotTtlMs > 0) {
      const cached = this.inodeCache.get(inode);
      if (cached && cached.expiresAt > now) {
        return cached.trafficClass === "ide-agy" && cached.pid !== undefined
          ? { kind: "ide-agy", pid: cached.pid }
          : { kind: "terminal" };
      }
      if (cached) {
        this.inodeCache.delete(inode);
      }
    }

    if (this.cacheUpdatedAt === 0 || now - this.cacheUpdatedAt > this.cacheTtlMs) {
      this.refreshCorePids();
    }

    const firstScan = this.findPidOwningInode(inode, this.cachedCorePids);
    if (firstScan.matchedPid !== null) {
      this.putInodeCache(inode, { trafficClass: "ide-agy", pid: firstScan.matchedPid }, now);
      return { kind: "ide-agy", pid: firstScan.matchedPid };
    }

    // M5 / M6: Allow immediate core-PID refresh on cache miss during first 10s after start,
    // or after anti-DoS cooldown (default 20ms) to catch freshly spawned agy.
    // If skipped purely due to cooldown, DO NOT falsely lock in "terminal" — return
    // indeterminate (`proc-cooldown-unverified`) without caching so domain rules apply safely
    // and Keep-Alive sockets can re-verify once the cooldown elapses!
    let permissionDenied = firstScan.permissionDenied;
    let skippedRefreshDueToCooldown = false;
    const inWarmup = now - this.createdAt < 10_000;
    if (inWarmup || now - this.lastMissRefreshAt >= this.missRefreshCooldownMs) {
      this.lastMissRefreshAt = now;
      const previous = this.cachedCorePids;
      this.refreshCorePids();
      const newlyAdded = new Set<number>();
      for (const pid of this.cachedCorePids) {
        if (!previous.has(pid)) {
          newlyAdded.add(pid);
        }
      }
      if (newlyAdded.size > 0) {
        const retryScan = this.findPidOwningInode(inode, newlyAdded);
        if (retryScan.matchedPid !== null) {
          this.putInodeCache(inode, { trafficClass: "ide-agy", pid: retryScan.matchedPid }, now);
          return { kind: "ide-agy", pid: retryScan.matchedPid };
        }
        if (retryScan.permissionDenied) {
          permissionDenied = true;
        }
      }
    } else {
      skippedRefreshDueToCooldown = true;
    }

    // M6: If EACCES/EPERM prevented scanning core PID fds, return indeterminate (null) so
    // routing falls back to proxyDomains instead of silently bypassing as "terminal"!
    if (permissionDenied) {
      this.lastFallbackReason = "proc-fd-permission-denied";
      return { kind: "indeterminate", reason: "proc-fd-permission-denied" };
    }

    if (skippedRefreshDueToCooldown) {
      // H5: Never return `null` (which triggers domain-whitelist fallback) purely due to
      // internal refresh cooldown! Keep provisional `"terminal"` without caching in inodeCache,
      // and surface `retryAfterMs` so http-proxy can await one coalesced refresh before routing.
      const retryAfterMs = Math.max(1, this.missRefreshCooldownMs - (now - this.lastMissRefreshAt));
      return {
        kind: "terminal",
        cooldownUnverified: true,
        retryAfterMs,
      };
    }

    this.putInodeCache(inode, { trafficClass: "terminal" }, now);
    return { kind: "terminal" };
  }

  private putInodeCache(
    inode: string,
    entry: { trafficClass: TrafficClass; pid?: number },
    now: number,
  ): void {
    if (this.tableSnapshotTtlMs <= 0) {
      return;
    }
    if (this.inodeCache.size >= 256) {
      this.inodeCache.clear();
    }
    this.inodeCache.set(inode, {
      ...entry,
      expiresAt: now + this.tableSnapshotTtlMs,
    });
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

  private switchToFallback(reason = "proc-net-tcp-unreadable"): void {
    this.procReadable = false;
    this.lastFallbackReason = reason;
  }

  private matchesKnownServerDir(exePath: string): boolean {
    for (const dir of this.knownServerRootDirs) {
      if (isPathInsideDir(exePath, dir)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Walks up the parent chain of `pid` to check whether a shell (`bash`/`zsh`/`sh`/etc.) sits
   * *between* `pid` and any registered IDE anchor (`anchor.pid`, `anchor.ppid`, `extraCorePids`).
   *
   * Stops immediately upon reaching an anchor PID so Remote-SSH trees like
   * `sshd -> sh -> node (Remote Server) -> node (ExtHost) -> language_server` do NOT falsely
   * match `sh` above the Remote Server.
   */
  private hasShellAncestor(pid: number, anchorPids: ReadonlySet<number>): boolean {
    let cur = pid;
    for (let depth = 0; depth < 12; depth += 1) {
      if (anchorPids.has(cur)) {
        return false;
      }
      const stat = readProcStatPpidAndComm(this.procRoot, cur);
      if (!stat) {
        return false;
      }
      const comm = stat.comm.toLowerCase();
      if (SHELL_NAMES.has(comm)) {
        return true;
      }
      if (anchorPids.has(stat.ppid)) {
        return false;
      }
      if (stat.ppid <= 1 || stat.ppid === cur) {
        return false;
      }
      cur = stat.ppid;
    }
    return false;
  }

  private readNetTable(
    kind: "tcp" | "tcp6",
    forceFresh: boolean,
  ): { content: string; fromCache: boolean } | null {
    const now = this.nowFn();
    const existing = kind === "tcp" ? this.tcpTableCache : this.tcp6TableCache;
    if (
      !forceFresh &&
      this.tableSnapshotTtlMs > 0 &&
      existing !== null &&
      now - existing.readAt <= this.tableSnapshotTtlMs
    ) {
      return { content: existing.content, fromCache: true };
    }

    let content: string;
    try {
      content = fs.readFileSync(path.join(this.procRoot, "net", kind), "utf8");
    } catch {
      return null;
    }

    if (this.tableSnapshotTtlMs > 0) {
      const entry: TableSnapshotCacheEntry = { content, readAt: now };
      if (kind === "tcp") {
        this.tcpTableCache = entry;
      } else {
        this.tcp6TableCache = entry;
      }
    }
    return { content, fromCache: false };
  }

  private lookupClientSocketInode(
    clientAddress: string,
    clientPort: number,
    serverAddress: string,
    serverPort: number,
  ): InodeLookupResult {
    const localHex4 = formatIpv4PortHex(clientAddress, clientPort);
    const remoteHex4 = formatIpv4PortHex(serverAddress, serverPort);
    const localHex6 = formatIpv6PortHex(clientAddress, clientPort);
    const remoteHex6 = formatIpv6PortHex(serverAddress, serverPort);

    const searchTables = (forceFresh: boolean): {
      found: string | null;
      usedCache: boolean;
      tcpUnreadable: boolean;
      tcp6Unreadable: boolean;
    } => {
      let usedCache = false;
      let tcpUnreadable = false;
      let tcp6Unreadable = false;

      if (localHex4 !== null && remoteHex4 !== null) {
        const snap = this.readNetTable("tcp", forceFresh);
        if (snap === null) {
          tcpUnreadable = true;
        } else {
          usedCache = usedCache || snap.fromCache;
          const found = parseProcNetTcpInode(snap.content, localHex4, remoteHex4);
          if (found !== null) {
            return { found, usedCache, tcpUnreadable, tcp6Unreadable };
          }
        }
      }

      if (localHex6 !== null && remoteHex6 !== null) {
        const snap6 = this.readNetTable("tcp6", forceFresh);
        if (snap6 === null) {
          tcp6Unreadable = true;
        } else {
          usedCache = usedCache || snap6.fromCache;
          const found6 = parseProcNetTcpInode(snap6.content, localHex6, remoteHex6);
          if (found6 !== null) {
            return { found: found6, usedCache, tcpUnreadable, tcp6Unreadable };
          }
        }
      }

      return { found: null, usedCache, tcpUnreadable, tcp6Unreadable };
    };

    let pass = searchTables(false);
    if (pass.found !== null) {
      return { kind: "found", inode: pass.found };
    }

    // If a cached snapshot missed a brand-new socket, re-read fresh once before declaring indeterminate
    if (pass.usedCache) {
      pass = searchTables(true);
      if (pass.found !== null) {
        return { kind: "found", inode: pass.found };
      }
    }

    if (pass.tcpUnreadable) {
      this.switchToFallback("proc-net-tcp-unreadable");
      return { kind: "indeterminate", reason: "proc-net-tcp-unreadable" };
    }
    if (localHex4 === null && pass.tcp6Unreadable) {
      return { kind: "indeterminate", reason: "proc-net-tcp6-unreadable" };
    }
    return { kind: "indeterminate", reason: "socket-inode-not-found" };
  }

  private findPidOwningInode(
    inode: string,
    pids: ReadonlySet<number>,
  ): { matchedPid: number | null; permissionDenied: boolean } {
    const target = `socket:[${inode}]`;
    let permissionDenied = false;

    for (const pid of pids) {
      const fdDir = path.join(this.procRoot, String(pid), "fd");
      let fds: string[];
      try {
        fds = fs.readdirSync(fdDir);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "EACCES" || code === "EPERM") {
          permissionDenied = true;
        }
        continue;
      }
      for (const fd of fds) {
        try {
          const link = fs.readlinkSync(path.join(fdDir, fd));
          if (link === target) {
            return { matchedPid: pid, permissionDenied };
          }
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === "EACCES" || code === "EPERM") {
            permissionDenied = true;
          }
        }
      }
    }
    return { matchedPid: null, permissionDenied };
  }
}
