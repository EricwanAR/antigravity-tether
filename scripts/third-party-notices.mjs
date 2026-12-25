import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const LICENSE_FILE_PRIORITY = [
  "license",
  "license.txt",
  "license.md",
  "licence",
  "licence.txt",
  "licence.md",
];

function findLicenseFile(pkgDir) {
  const entries = readdirSync(pkgDir);
  const candidates = entries.filter((name) =>
    /^licen[cs]e(\.(txt|md))?$/i.test(name),
  );
  if (candidates.length === 0) {
    return null;
  }

  candidates.sort((a, b) => {
    const ai = LICENSE_FILE_PRIORITY.indexOf(a.toLowerCase());
    const bi = LICENSE_FILE_PRIORITY.indexOf(b.toLowerCase());
    const rankA = ai === -1 ? 999 : ai;
    const rankB = bi === -1 ? 999 : bi;
    return rankA - rankB || a.localeCompare(b);
  });

  return join(pkgDir, candidates[0]);
}

function findEnclosingPackage(filePath, rootDir) {
  let dir = dirname(resolve(rootDir, filePath));
  while (dir !== dirname(dir)) {
    const pkgJsonPath = join(dir, "package.json");
    if (existsSync(pkgJsonPath)) {
      const meta = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
      if (typeof meta.name === "string" && typeof meta.version === "string") {
        return { dir, meta };
      }
    }
    dir = dirname(dir);
  }
  return null;
}

/**
 * Collects every third-party node_modules package actually bundled into an
 * esbuild metafile, deduplicated by `name@version`.
 */
export function collectThirdPartyPackages(metafile, rootDir, targetMap) {
  const inputs = Object.keys(metafile?.inputs ?? {});
  for (const inputPath of inputs) {
    if (!inputPath.includes("node_modules/") && !inputPath.includes("node_modules\\")) {
      continue;
    }

    const found = findEnclosingPackage(inputPath, rootDir);
    if (!found) {
      continue;
    }

    const { dir, meta } = found;
    if (meta.name.startsWith("@antigravity-tether/")) {
      continue;
    }

    const key = `${meta.name}@${meta.version}`;
    if (targetMap.has(key)) {
      continue;
    }

    const licensePath = findLicenseFile(dir);
    if (!licensePath) {
      throw new Error(
        `Bundled third-party package ${key} at ${dir} is missing a LICENSE file`,
      );
    }

    const licenseText = readFileSync(licensePath, "utf8").trim();
    if (licenseText.length === 0) {
      throw new Error(
        `Bundled third-party package ${key} has an empty LICENSE file at ${licensePath}`,
      );
    }

    const license =
      typeof meta.license === "string" && meta.license.trim().length > 0
        ? meta.license.trim()
        : "UNKNOWN";

    targetMap.set(key, {
      name: meta.name,
      version: meta.version,
      license,
      licenseText,
    });
  }
}

/**
 * Renders deterministic THIRD_PARTY_NOTICES.txt content for bundled packages.
 */
export function renderThirdPartyNotices(packages) {
  const sorted = [...packages].sort(
    (a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version),
  );

  const sections = [
    "THIRD-PARTY SOFTWARE NOTICES AND INFORMATION",
    "",
    "This extension bundles the following third-party open-source packages:",
    ...sorted.map((pkg) => `- ${pkg.name}@${pkg.version} (${pkg.license})`),
  ];

  for (const pkg of sorted) {
    sections.push(
      "",
      "================================================================================",
      `Package: ${pkg.name}@${pkg.version}`,
      `License: ${pkg.license}`,
      "--------------------------------------------------------------------------------",
      pkg.licenseText,
    );
  }

  return `${sections.join("\n")}\n`;
}
