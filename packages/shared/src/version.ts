import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MIN_ANTIGRAVITY_IDE_VERSION } from "./constants.ts";

export interface SemverVersion {
  major: number;
  minor: number;
  patch: number;
  prerelease?: string;
}

export type VersionSourceField = "ideVersion" | "antigravityVersion" | "version";

export interface AntigravityVersionResult {
  raw: string | null;
  parsed: SemverVersion | null;
  meetsMinimum: boolean;
  minRequired: string;
  sourceField: VersionSourceField | null;
  isAntigravityIde: boolean;
  hostName: string | null;
  error?: string;
}

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export function parseSemver(input: string): SemverVersion | null {
  const trimmed = input.trim();
  const match = SEMVER_RE.exec(trimmed);
  if (!match) {
    return null;
  }

  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }

  const prerelease = match[4];
  return prerelease !== undefined ? { major, minor, patch, prerelease } : { major, minor, patch };
}

function comparePrerelease(a: string | undefined, b: string | undefined): -1 | 0 | 1 {
  if (a === b) return 0;
  if (a === undefined) return 1; // release > prerelease
  if (b === undefined) return -1;

  const aParts = a.split(".");
  const bParts = b.split(".");
  const len = Math.max(aParts.length, bParts.length);

  for (let i = 0; i < len; i += 1) {
    const aPart = aParts[i];
    const bPart = bParts[i];
    if (aPart === undefined) return -1;
    if (bPart === undefined) return 1;
    if (aPart === bPart) continue;

    const aNum = /^\d+$/.test(aPart);
    const bNum = /^\d+$/.test(bPart);
    if (aNum && bNum) {
      const diff = Number(aPart) - Number(bPart);
      return diff < 0 ? -1 : 1;
    }
    if (aNum) return -1;
    if (bNum) return 1;
    return aPart < bPart ? -1 : 1;
  }

  return 0;
}

export function compareSemver(a: SemverVersion, b: SemverVersion): -1 | 0 | 1 {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
  return comparePrerelease(a.prerelease, b.prerelease);
}

export function isVersionAtLeast(current: string, minimum: string): boolean {
  const parsedCurrent = parseSemver(current);
  const parsedMinimum = parseSemver(minimum);
  if (!parsedCurrent || !parsedMinimum) {
    return false;
  }
  return compareSemver(parsedCurrent, parsedMinimum) >= 0;
}

/**
 * Reads `<appRoot>/product.json` and evaluates `ideVersion || antigravityVersion || version`
 * against the minimum required Antigravity IDE version (`>= 2.6.0`).
 * For non-Antigravity hosts (e.g. VS Code), the Antigravity minimum version gate is skipped.
 */
export function detectAntigravityVersion(
  appRoot: string,
  minRequired: string = MIN_ANTIGRAVITY_IDE_VERSION,
): AntigravityVersionResult {
  const productJsonPath = join(appRoot, "product.json");

  let rawJson: string;
  try {
    rawJson = readFileSync(productJsonPath, "utf8");
  } catch (err) {
    return {
      raw: null,
      parsed: null,
      meetsMinimum: false,
      minRequired,
      sourceField: null,
      isAntigravityIde: true,
      hostName: null,
      error: `Failed to read ${productJsonPath}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  let data: unknown;
  try {
    data = JSON.parse(rawJson);
  } catch (err) {
    return {
      raw: null,
      parsed: null,
      meetsMinimum: false,
      minRequired,
      sourceField: null,
      isAntigravityIde: true,
      hostName: null,
      error: `Failed to parse ${productJsonPath}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (typeof data !== "object" || data === null) {
    return {
      raw: null,
      parsed: null,
      meetsMinimum: false,
      minRequired,
      sourceField: null,
      isAntigravityIde: true,
      hostName: null,
      error: "product.json does not contain a JSON object",
    };
  }

  const record = data as Record<string, unknown>;
  const nonEmptyTrimmed = (value: unknown): string | null =>
    typeof value === "string" && value.trim().length > 0 ? value.trim() : null;

  const hostName =
    nonEmptyTrimmed(record["nameLong"]) ??
    nonEmptyTrimmed(record["nameShort"]) ??
    nonEmptyTrimmed(record["applicationName"]) ??
    null;

  let isAntigravityIde: boolean;
  if (
    nonEmptyTrimmed(record["ideVersion"]) !== null ||
    nonEmptyTrimmed(record["antigravityVersion"]) !== null
  ) {
    isAntigravityIde = true;
  } else {
    const identityKeys = [
      "applicationName",
      "nameShort",
      "nameLong",
      "urlProtocol",
      "dataFolderName",
      "serverDataFolderName",
    ] as const;
    const identityValues: string[] = [];
    for (const key of identityKeys) {
      const val = nonEmptyTrimmed(record[key]);
      if (val !== null) {
        identityValues.push(val);
      }
    }
    isAntigravityIde =
      identityValues.length === 0
        ? true
        : identityValues.some((v) => v.toLowerCase().includes("antigravity"));
  }

  const fields: readonly VersionSourceField[] = ["ideVersion", "antigravityVersion", "version"];
  let raw: string | null = null;
  let sourceField: VersionSourceField | null = null;

  for (const field of fields) {
    const value = nonEmptyTrimmed(record[field]);
    if (value !== null) {
      raw = value;
      sourceField = field;
      break;
    }
  }

  if (raw === null) {
    return {
      raw: null,
      parsed: null,
      meetsMinimum: false,
      minRequired,
      sourceField: null,
      isAntigravityIde,
      hostName,
      error: "No version field (ideVersion, antigravityVersion, version) found in product.json",
    };
  }

  const parsed = parseSemver(raw);
  if (!parsed) {
    return {
      raw,
      parsed: null,
      meetsMinimum: false,
      minRequired,
      sourceField,
      isAntigravityIde,
      hostName,
      error: `Unable to parse semver from "${raw}"`,
    };
  }

  const minParsed = parseSemver(minRequired);
  const meetsMinimum = !isAntigravityIde || (minParsed !== null && compareSemver(parsed, minParsed) >= 0);

  return {
    raw,
    parsed,
    meetsMinimum,
    minRequired,
    sourceField,
    isAntigravityIde,
    hostName,
  };
}
