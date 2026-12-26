import { BlockList, isIP } from "node:net";
import { DEFAULT_NO_PROXY } from "./constants.ts";

type IpFamily = "ipv4" | "ipv6";

interface ParsedCidr {
  network: string;
  prefix: number;
  family: IpFamily;
}

interface CompiledPatternSet {
  matchAll: boolean;
  ipBlockList: BlockList | null;
  exactHosts: Set<string>;
  wildcardSuffixes: string[];
  leadingDotSuffixes: string[];
}

const MAX_SINGLE_BLOCKLIST_CACHE = 256;
const MAX_RULESET_CACHE = 64;

const singleBlockListCache = new Map<string, BlockList | null>();
const ruleSetCache = new Map<string, CompiledPatternSet>();

/**
 * Strips brackets, optional :port (without corrupting bare IPv6 addresses),
 * trailing dots, and normalizes to lowercase.
 */
export function normalizeHostname(input: string): string {
  let value = input.trim().toLowerCase();
  if (value.length === 0) {
    return "";
  }

  // Bracketed IPv6, optionally followed by :port, e.g. "[::1]:8080" or "[::1]"
  if (value.startsWith("[")) {
    const closeIdx = value.indexOf("]");
    if (closeIdx !== -1) {
      value = value.slice(1, closeIdx);
    }
  } else {
    // Strip :port only when there is a single colon (IPv4 or hostname, not bare IPv6)
    const firstColon = value.indexOf(":");
    const lastColon = value.lastIndexOf(":");
    if (firstColon !== -1 && firstColon === lastColon) {
      const possiblePort = value.slice(firstColon + 1);
      if (/^\d+$/.test(possiblePort)) {
        value = value.slice(0, firstColon);
      }
    }
  }

  // Strip trailing DNS root dot
  if (value.endsWith(".")) {
    value = value.slice(0, -1);
  }

  return value;
}

function getIpFamily(host: string): IpFamily | null {
  const version = isIP(host);
  if (version === 4) {
    return "ipv4";
  }
  if (version === 6) {
    return "ipv6";
  }
  return null;
}

function parseCidrRule(cidrPattern: string): ParsedCidr | null {
  const slashIdx = cidrPattern.indexOf("/");
  if (slashIdx === -1 || cidrPattern.indexOf("/", slashIdx + 1) !== -1) {
    return null;
  }

  const network = normalizeHostname(cidrPattern.slice(0, slashIdx));
  const prefixStr = cidrPattern.slice(slashIdx + 1).trim();
  if (network.length === 0 || !/^\d{1,3}$/.test(prefixStr)) {
    return null;
  }

  const family = getIpFamily(network);
  if (family === null) {
    return null;
  }

  const prefix = Number(prefixStr);
  const maxPrefix = family === "ipv4" ? 32 : 128;
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > maxPrefix) {
    return null;
  }

  return { network, prefix, family };
}

function addPatternToBlockList(blockList: BlockList, normalizedPattern: string): boolean {
  if (normalizedPattern.includes("/")) {
    const parsed = parseCidrRule(normalizedPattern);
    if (!parsed) {
      return false;
    }
    try {
      blockList.addSubnet(parsed.network, parsed.prefix, parsed.family);
      return true;
    } catch {
      return false;
    }
  }

  const family = getIpFamily(normalizedPattern);
  if (family === null) {
    return false;
  }

  try {
    blockList.addAddress(normalizedPattern, family);
    return true;
  } catch {
    return false;
  }
}

function getSingleBlockList(patternKey: string): BlockList | null {
  const cached = singleBlockListCache.get(patternKey);
  if (cached !== undefined) {
    return cached;
  }

  const blockList = new BlockList();
  const entry = addPatternToBlockList(blockList, patternKey) ? blockList : null;

  if (singleBlockListCache.size >= MAX_SINGLE_BLOCKLIST_CACHE) {
    const oldestKey = singleBlockListCache.keys().next().value;
    if (oldestKey !== undefined) {
      singleBlockListCache.delete(oldestKey);
    }
  }
  singleBlockListCache.set(patternKey, entry);
  return entry;
}

function checkBlockList(blockList: BlockList, normHost: string, hostFamily: IpFamily): boolean {
  try {
    return blockList.check(normHost, hostFamily);
  } catch {
    return false;
  }
}

function compilePatternSet(patterns: readonly string[]): CompiledPatternSet {
  const exactHosts = new Set<string>();
  const wildcardSuffixes: string[] = [];
  const leadingDotSuffixes: string[] = [];
  let matchAll = false;
  let ipBlockList: BlockList | null = null;

  for (const rawPattern of patterns) {
    const trimmed = rawPattern.trim().toLowerCase();
    if (trimmed.length === 0) {
      continue;
    }
    if (trimmed === "*") {
      matchAll = true;
      continue;
    }

    if (trimmed.includes("/")) {
      const candidate: BlockList = ipBlockList ?? new BlockList();
      if (addPatternToBlockList(candidate, trimmed)) {
        ipBlockList = candidate;
      }
      continue;
    }

    if (trimmed.startsWith("*.")) {
      const suffix = normalizeHostname(trimmed.slice(2));
      if (suffix.length > 0) {
        wildcardSuffixes.push(suffix);
      }
      continue;
    }

    if (trimmed.startsWith(".")) {
      const suffix = normalizeHostname(trimmed.slice(1));
      if (suffix.length > 0) {
        leadingDotSuffixes.push(suffix);
      }
      continue;
    }

    const normPattern = normalizeHostname(trimmed);
    if (normPattern.length === 0) {
      continue;
    }

    if (getIpFamily(normPattern) !== null) {
      const candidate: BlockList = ipBlockList ?? new BlockList();
      if (addPatternToBlockList(candidate, normPattern)) {
        ipBlockList = candidate;
      }
    } else {
      exactHosts.add(normPattern);
    }
  }

  return {
    matchAll,
    ipBlockList,
    exactHosts,
    wildcardSuffixes,
    leadingDotSuffixes,
  };
}

function getCompiledPatternSet(patterns: readonly string[]): CompiledPatternSet {
  const cacheKey = patterns.join("\0");
  const cached = ruleSetCache.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }

  const compiled = compilePatternSet(patterns);
  if (ruleSetCache.size >= MAX_RULESET_CACHE) {
    const oldestKey = ruleSetCache.keys().next().value;
    if (oldestKey !== undefined) {
      ruleSetCache.delete(oldestKey);
    }
  }
  ruleSetCache.set(cacheKey, compiled);
  return compiled;
}

/**
 * Matches a hostname or IP literal against a pattern:
 * - Case-insensitive, strips brackets and ports safely
 * - Exact match (`google.com`, `localhost`, `127.0.0.1`, `::1`, including IPv4-mapped IPv6)
 * - Wildcard subdomain (`*.google.com` matches `a.google.com`, `a.b.google.com`, not `google.com`)
 * - Leading-dot suffix (`.google.com` matches `google.com` and `*.google.com`, standard NO_PROXY semantics)
 * - IPv4 CIDR (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, including IPv4-mapped IPv6 `::ffff:10.0.0.1`)
 * - IPv6 CIDR (`::1/128`, `fc00::/7`, `fe80::/10`, `2001:db8::/32`) via Node.js built-in `net.BlockList`
 * - Universal wildcard (`*`)
 */
export function matchDomainPattern(hostname: string, pattern: string): boolean {
  const normHost = normalizeHostname(hostname);
  if (normHost.length === 0) {
    return false;
  }

  const trimmedPattern = pattern.trim().toLowerCase();
  if (trimmedPattern.length === 0) {
    return false;
  }

  if (trimmedPattern === "*") {
    return true;
  }

  // IPv4 / IPv6 CIDR notation via node:net BlockList
  if (trimmedPattern.includes("/")) {
    const hostFamily = getIpFamily(normHost);
    if (hostFamily === null) {
      return false;
    }
    const blockList = getSingleBlockList(trimmedPattern);
    return blockList !== null && checkBlockList(blockList, normHost, hostFamily);
  }

  // Wildcard subdomain: *.domain.tld
  if (trimmedPattern.startsWith("*.")) {
    const suffix = normalizeHostname(trimmedPattern.slice(2));
    if (suffix.length === 0) {
      return false;
    }
    return normHost.length > suffix.length + 1 && normHost.endsWith(`.${suffix}`);
  }

  // Leading-dot domain suffix: .domain.tld (matches domain.tld and *.domain.tld)
  if (trimmedPattern.startsWith(".")) {
    const suffix = normalizeHostname(trimmedPattern.slice(1));
    if (suffix.length === 0) {
      return false;
    }
    return normHost === suffix || normHost.endsWith(`.${suffix}`);
  }

  const normPattern = normalizeHostname(trimmedPattern);
  if (normPattern.length === 0) {
    return false;
  }

  // Exact IP address match via BlockList (handles canonical IPv6 & IPv4-mapped IPv6)
  if (getIpFamily(normPattern) !== null) {
    const hostFamily = getIpFamily(normHost);
    if (hostFamily === null) {
      return false;
    }
    const blockList = getSingleBlockList(normPattern);
    return blockList !== null && checkBlockList(blockList, normHost, hostFamily);
  }

  return normHost === normPattern;
}

export function matchesAnyPattern(hostname: string, patterns: readonly string[]): boolean {
  if (patterns.length === 0) {
    return false;
  }

  const normHost = normalizeHostname(hostname);
  if (normHost.length === 0) {
    return false;
  }

  const compiled = getCompiledPatternSet(patterns);
  if (compiled.matchAll) {
    return true;
  }

  const hostFamily = getIpFamily(normHost);
  if (hostFamily !== null) {
    return (
      compiled.ipBlockList !== null &&
      checkBlockList(compiled.ipBlockList, normHost, hostFamily)
    );
  }

  if (compiled.exactHosts.has(normHost)) {
    return true;
  }

  for (const suffix of compiled.wildcardSuffixes) {
    if (normHost.length > suffix.length + 1 && normHost.endsWith(`.${suffix}`)) {
      return true;
    }
  }

  for (const suffix of compiled.leadingDotSuffixes) {
    if (normHost === suffix || normHost.endsWith(`.${suffix}`)) {
      return true;
    }
  }

  return false;
}

export function shouldBypassProxy(
  hostname: string,
  noProxyList: readonly string[] = DEFAULT_NO_PROXY,
): boolean {
  return matchesAnyPattern(hostname, noProxyList);
}

export interface MergedNoProxyEntries {
  merged: string[];
  added: string[];
}

/**
 * Merges an existing NO_PROXY array or comma-separated string with required entries,
 * trimming entries, deduplicating case-insensitively while preserving existing entries'
 * order and casing, and returning both the merged list and only the newly appended entries.
 */
export function mergeNoProxyEntries(
  existing: readonly string[] | string | undefined,
  required: readonly string[] = DEFAULT_NO_PROXY,
): MergedNoProxyEntries {
  const seen = new Set<string>();
  const merged: string[] = [];
  const added: string[] = [];

  const addExisting = (raw: string): void => {
    const entry = raw.trim();
    if (entry.length === 0) {
      return;
    }
    const key = entry.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(entry);
    }
  };

  if (typeof existing === "string") {
    for (const part of existing.split(",")) {
      addExisting(part);
    }
  } else if (existing !== undefined) {
    for (const part of existing) {
      addExisting(part);
    }
  }

  for (const req of required) {
    const entry = req.trim();
    if (entry.length === 0) {
      continue;
    }
    const key = entry.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(entry);
      added.push(entry);
    }
  }

  return { merged, added };
}

/**
 * Merges an existing NO_PROXY string with required entries, preserving existing user
 * entries and avoiding case-insensitive duplicates.
 */
export function mergeNoProxy(
  existing: string | undefined,
  required: readonly string[] = DEFAULT_NO_PROXY,
): string {
  return mergeNoProxyEntries(existing, required).merged.join(",");
}
