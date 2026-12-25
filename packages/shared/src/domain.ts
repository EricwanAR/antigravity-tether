import { DEFAULT_NO_PROXY } from "./constants.ts";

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

function parseIpv4(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) {
    return null;
  }

  let result = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      return null;
    }
    const octet = Number(part);
    if (octet < 0 || octet > 255) {
      return null;
    }
    result = ((result << 8) | octet) >>> 0;
  }

  return result;
}

function matchIpv4Cidr(hostname: string, cidrPattern: string): boolean {
  const slashIdx = cidrPattern.indexOf("/");
  if (slashIdx === -1) {
    return false;
  }

  const networkStr = cidrPattern.slice(0, slashIdx);
  const prefixStr = cidrPattern.slice(slashIdx + 1);
  if (!/^\d{1,2}$/.test(prefixStr)) {
    return false;
  }

  const prefix = Number(prefixStr);
  if (prefix < 0 || prefix > 32) {
    return false;
  }

  const hostIp = parseIpv4(hostname);
  const netIp = parseIpv4(networkStr);
  if (hostIp === null || netIp === null) {
    return false;
  }

  if (prefix === 0) {
    return true;
  }

  const mask = prefix === 32 ? 0xffffffff : (~0 << (32 - prefix)) >>> 0;
  return ((hostIp & mask) >>> 0) === ((netIp & mask) >>> 0);
}

/**
 * Matches a hostname against a pattern:
 * - Case-insensitive, strips brackets and ports safely
 * - Exact match (`google.com`, `localhost`, `127.0.0.1`, `::1`)
 * - Wildcard subdomain (`*.google.com` matches `a.google.com`, `a.b.google.com`, not `google.com`)
 * - Leading-dot suffix (`.google.com` matches `google.com` and `*.google.com`, standard NO_PROXY semantics)
 * - IPv4 CIDR (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`)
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

  // IPv4 CIDR notation
  if (trimmedPattern.includes("/")) {
    return matchIpv4Cidr(normHost, trimmedPattern);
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

  return normHost === normPattern;
}

export function matchesAnyPattern(hostname: string, patterns: readonly string[]): boolean {
  for (const pattern of patterns) {
    if (matchDomainPattern(hostname, pattern)) {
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

/**
 * Merges an existing NO_PROXY string with required entries, preserving existing user
 * entries and avoiding case-insensitive duplicates.
 */
export function mergeNoProxy(
  existing: string | undefined,
  required: readonly string[] = DEFAULT_NO_PROXY,
): string {
  const seen = new Set<string>();
  const merged: string[] = [];

  const addEntry = (raw: string): void => {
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

  if (existing) {
    for (const part of existing.split(",")) {
      addEntry(part);
    }
  }

  for (const req of required) {
    addEntry(req);
  }

  return merged.join(",");
}
