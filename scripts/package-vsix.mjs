import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { inflateRawSync } from "node:zlib";
import { buildAll, ROOT_DIR } from "./build.mjs";
import {
  renderMarketplaceReadme,
  validateMarketplaceReadme,
} from "./marketplace-readme.mjs";
import { renderThirdPartyNotices } from "./third-party-notices.mjs";

const DIST_DIR = join(ROOT_DIR, "dist");
const MAX_VSIX_BYTES = 1024 * 1024; // 1 MB
const EXPECTED_PACK_EXTENSIONS = [
  "ericwanar.antigravity-tether-local",
  "ericwanar.antigravity-tether-remote",
];

const VSIX_TARGETS = [
  {
    name: "local",
    pkgDir: join(ROOT_DIR, "packages", "local"),
    vsixPrefix: "antigravity-tether-local",
    requiredWorker: "extension/dist/local-tunnel-worker.js",
    allowStarActivation: true,
    isPack: false,
  },
  {
    name: "remote",
    pkgDir: join(ROOT_DIR, "packages", "remote"),
    vsixPrefix: "antigravity-tether-remote",
    requiredWorker: "extension/dist/remote-proxy-worker.js",
    allowStarActivation: true,
    isPack: false,
  },
  {
    name: "pack",
    pkgDir: join(ROOT_DIR, "packages", "pack"),
    vsixPrefix: "antigravity-tether",
    requiredWorker: null,
    allowStarActivation: false,
    isPack: true,
  },
];

function formatBytes(bytes) {
  return `${(bytes / 1024).toFixed(2)} KiB (${bytes} B)`;
}

function getVsceBinary() {
  const binName = process.platform === "win32" ? "vsce.cmd" : "vsce";
  const localBin = join(ROOT_DIR, "node_modules", ".bin", binName);
  if (!existsSync(localBin)) {
    throw new Error(
      `Local vsce binary not found at ${relative(ROOT_DIR, localBin)}. Run pnpm install first.`,
    );
  }
  return localBin;
}

/**
 * Pure Node.js ZIP Central Directory parser (zero external binary dependencies).
 */
function parseZipEntries(buffer) {
  const EOCD_SIGNATURE = 0x06054b50;
  const CD_SIGNATURE = 0x02014b50;
  const LOCAL_SIGNATURE = 0x04034b50;

  const minEocdOffset = Math.max(0, buffer.length - 65557);
  let eocdOffset = -1;
  for (let i = buffer.length - 22; i >= minEocdOffset; i -= 1) {
    if (buffer.readUInt32LE(i) === EOCD_SIGNATURE) {
      eocdOffset = i;
      break;
    }
  }

  if (eocdOffset === -1) {
    throw new Error("Invalid ZIP archive: End of Central Directory record not found");
  }

  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);

  const entries = [];
  let offset = cdOffset;

  for (let i = 0; i < totalEntries; i += 1) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== CD_SIGNATURE) {
      throw new Error(`Invalid ZIP Central Directory header at offset ${offset}`);
    }

    const compressionMethod = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const uncompressedSize = buffer.readUInt32LE(offset + 24);
    const fileNameLength = buffer.readUInt16LE(offset + 28);
    const extraFieldLength = buffer.readUInt16LE(offset + 30);
    const fileCommentLength = buffer.readUInt16LE(offset + 32);
    const localHeaderOffset = buffer.readUInt32LE(offset + 42);

    const name = buffer
      .subarray(offset + 46, offset + 46 + fileNameLength)
      .toString("utf8");

    entries.push({
      name,
      compressionMethod,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      readBuffer() {
        if (
          localHeaderOffset + 30 > buffer.length ||
          buffer.readUInt32LE(localHeaderOffset) !== LOCAL_SIGNATURE
        ) {
          throw new Error(`Invalid ZIP Local File Header for ${name}`);
        }
        const localNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
        const localExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
        const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
        const raw = buffer.subarray(dataStart, dataStart + compressedSize);

        if (compressionMethod === 0) {
          return raw;
        }
        if (compressionMethod === 8) {
          return inflateRawSync(raw);
        }
        throw new Error(
          `Unsupported ZIP compression method ${compressionMethod} for ${name}`,
        );
      },
    });

    offset += 46 + fileNameLength + extraFieldLength + fileCommentLength;
  }

  return entries;
}

function validateVsix(
  vsixPath,
  target,
  thirdPartyPackages,
  expectedNoticesText,
  expectedReadmeText,
  expectedChangelogBuffer,
) {
  const { pkgDir, requiredWorker, isPack, name: targetName } = target;
  const relPath = relative(ROOT_DIR, vsixPath);
  const archive = readFileSync(vsixPath);
  const entries = parseZipEntries(archive);
  const byName = new Map(entries.map((entry) => [entry.name, entry]));

  console.log(`\n[verify] ${relPath} — ${formatBytes(archive.length)} (${entries.length} entries):`);
  for (const entry of entries) {
    console.log(
      `  - ${entry.name} (${formatBytes(entry.uncompressedSize)}, compressed ${entry.compressedSize} B)`,
    );
  }

  const errors = [];

  // 1. extension/LICENSE (or vsce-normalized extension/LICENSE.txt) exists and contains EricwanAR
  const licenseEntry =
    byName.get("extension/LICENSE") ?? byName.get("extension/LICENSE.txt");
  if (!licenseEntry) {
    errors.push("Missing required file: extension/LICENSE (or extension/LICENSE.txt)");
  } else {
    const licenseText = licenseEntry.readBuffer().toString("utf8");
    if (!licenseText.includes("EricwanAR")) {
      errors.push(`${licenseEntry.name} does not contain 'EricwanAR'`);
    }
  }

  // 2. extension/package.json exists, inflates cleanly, and matches disk name/version
  const pkgJsonEntry = byName.get("extension/package.json");
  if (!pkgJsonEntry) {
    errors.push("Missing required file: extension/package.json");
  } else {
    const inflatedPkgJson = pkgJsonEntry.readBuffer();
    if (
      inflatedPkgJson.length !== pkgJsonEntry.uncompressedSize ||
      inflatedPkgJson.length === 0
    ) {
      errors.push(
        `extension/package.json inflated size mismatch: got ${inflatedPkgJson.length} B, expected ${pkgJsonEntry.uncompressedSize} B`,
      );
    } else {
      try {
        const parsed = JSON.parse(inflatedPkgJson.toString("utf8"));
        const diskPkgJson = JSON.parse(
          readFileSync(join(pkgDir, "package.json"), "utf8"),
        );
        if (parsed.name !== diskPkgJson.name) {
          errors.push(
            `extension/package.json name mismatch: VSIX has '${parsed.name}', disk has '${diskPkgJson.name}'`,
          );
        }
        if (parsed.version !== diskPkgJson.version) {
          errors.push(
            `extension/package.json version mismatch: VSIX has '${parsed.version}', disk has '${diskPkgJson.version}'`,
          );
        }
        if (isPack) {
          if (
            !Array.isArray(parsed.categories) ||
            !parsed.categories.includes("Extension Packs")
          ) {
            errors.push(
              "extension/package.json categories must include 'Extension Packs' for pack target",
            );
          }
          const packList = parsed.extensionPack;
          const packMatches =
            Array.isArray(packList) &&
            packList.length === EXPECTED_PACK_EXTENSIONS.length &&
            EXPECTED_PACK_EXTENSIONS.every((id, idx) => packList[idx] === id);
          if (!packMatches) {
            errors.push(
              `extension/package.json extensionPack mismatch: got ${JSON.stringify(packList)}, expected ${JSON.stringify(EXPECTED_PACK_EXTENSIONS)}`,
            );
          }
        }
      } catch (err) {
        errors.push(
          `Failed to parse extension/package.json: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  // 3. Required compiled bundles & extension icon exist, inflate cleanly, and match disk bytes
  const requiredDiskFiles = isPack
    ? ["extension/assets/icon.png"]
    : [
        "extension/dist/extension.js",
        "extension/dist/panel.js",
        requiredWorker,
        "extension/assets/icon.png",
      ];

  for (const requiredFile of requiredDiskFiles) {
    const bundleEntry = byName.get(requiredFile);
    if (!bundleEntry) {
      errors.push(`Missing required bundle: ${requiredFile}`);
      continue;
    }

    const inflated = bundleEntry.readBuffer();
    if (
      inflated.length !== bundleEntry.uncompressedSize ||
      inflated.length === 0
    ) {
      errors.push(
        `Bundle ${requiredFile} inflated size mismatch: got ${inflated.length} B, expected ${bundleEntry.uncompressedSize} B`,
      );
      continue;
    }

    const diskPath = join(pkgDir, requiredFile.replace(/^extension\//, ""));
    if (!existsSync(diskPath)) {
      errors.push(
        `Built bundle missing on disk for comparison: ${relative(ROOT_DIR, diskPath)}`,
      );
      continue;
    }

    const diskBuffer = readFileSync(diskPath);
    if (!inflated.equals(diskBuffer)) {
      errors.push(
        `Bundle ${requiredFile} bytes do not match ${relative(ROOT_DIR, diskPath)} (VSIX ${inflated.length} B vs disk ${diskBuffer.length} B)`,
      );
    }
  }

  // 4. extension/README.md (or vsce-normalized extension/readme.md) matches rendered marketplace README and passes validation
  const readmeEntry =
    byName.get("extension/README.md") ?? byName.get("extension/readme.md");
  if (!readmeEntry) {
    errors.push("Missing required file: extension/README.md (or extension/readme.md)");
  } else {
    const inflatedReadme = readmeEntry.readBuffer();
    const expectedReadmeBuf = Buffer.from(expectedReadmeText, "utf8");
    if (
      inflatedReadme.length !== readmeEntry.uncompressedSize ||
      inflatedReadme.length === 0
    ) {
      errors.push(
        `${readmeEntry.name} inflated size mismatch: got ${inflatedReadme.length} B, expected ${readmeEntry.uncompressedSize} B`,
      );
    } else if (!inflatedReadme.equals(expectedReadmeBuf)) {
      errors.push(
        `${readmeEntry.name} bytes do not match rendered marketplace README (VSIX ${inflatedReadme.length} B vs expected ${expectedReadmeBuf.length} B)`,
      );
    } else {
      const readmeValidationErrors = validateMarketplaceReadme(
        inflatedReadme.toString("utf8"),
        { target: targetName },
      );
      for (const validationError of readmeValidationErrors) {
        errors.push(`${readmeEntry.name} validation failed: ${validationError}`);
      }
    }
  }

  // 5. extension/CHANGELOG.md (or vsce-normalized extension/changelog.md) exists and matches root CHANGELOG.md bytes
  const changelogEntry =
    byName.get("extension/CHANGELOG.md") ?? byName.get("extension/changelog.md");
  if (!changelogEntry) {
    errors.push("Missing required file: extension/CHANGELOG.md (or extension/changelog.md)");
  } else {
    const inflatedChangelog = changelogEntry.readBuffer();
    if (
      inflatedChangelog.length !== changelogEntry.uncompressedSize ||
      inflatedChangelog.length === 0
    ) {
      errors.push(
        `${changelogEntry.name} inflated size mismatch: got ${inflatedChangelog.length} B, expected ${changelogEntry.uncompressedSize} B`,
      );
    } else if (!inflatedChangelog.equals(expectedChangelogBuffer)) {
      errors.push(
        `${changelogEntry.name} bytes do not match root CHANGELOG.md (VSIX ${inflatedChangelog.length} B vs root ${expectedChangelogBuffer.length} B)`,
      );
    }
  }

  // 6. Zero extension/node_modules/ entries
  const nodeModulesEntries = entries
    .map((e) => e.name)
    .filter(
      (name) =>
        name.startsWith("extension/node_modules/") ||
        name.includes("/node_modules/"),
    );
  if (nodeModulesEntries.length > 0) {
    errors.push(
      `Unexpected node_modules entries in VSIX (${nodeModulesEntries.length}): ${nodeModulesEntries.slice(0, 5).join(", ")}`,
    );
  }

  // 7. Zero .node / native binaries
  const nativeEntries = entries
    .map((e) => e.name)
    .filter((name) => name.toLowerCase().endsWith(".node"));
  if (nativeEntries.length > 0) {
    errors.push(`Native .node binary found in VSIX: ${nativeEntries.join(", ")}`);
  }

  // 8. Archive size < 1 MB
  if (archive.length >= MAX_VSIX_BYTES) {
    errors.push(
      `VSIX archive exceeds 1 MB limit: ${formatBytes(archive.length)} >= ${formatBytes(MAX_VSIX_BYTES)}`,
    );
  }

  // 9. Third-party notices present and byte-exact when third-party packages are bundled
  if (thirdPartyPackages.length > 0) {
    const noticesEntry = byName.get("extension/THIRD_PARTY_NOTICES.txt");
    if (!noticesEntry) {
      errors.push("Missing required file: extension/THIRD_PARTY_NOTICES.txt");
    } else {
      const inflatedNotices = noticesEntry.readBuffer();
      const expectedBuf = Buffer.from(expectedNoticesText, "utf8");
      if (
        inflatedNotices.length !== noticesEntry.uncompressedSize ||
        inflatedNotices.length === 0
      ) {
        errors.push(
          `extension/THIRD_PARTY_NOTICES.txt inflated size mismatch: got ${inflatedNotices.length} B, expected ${noticesEntry.uncompressedSize} B`,
        );
      } else if (!inflatedNotices.equals(expectedBuf)) {
        errors.push(
          `extension/THIRD_PARTY_NOTICES.txt bytes do not match generated notices (VSIX ${inflatedNotices.length} B vs expected ${expectedBuf.length} B)`,
        );
      } else {
        const text = inflatedNotices.toString("utf8");
        for (const pkg of thirdPartyPackages) {
          const id = `${pkg.name}@${pkg.version}`;
          if (!text.includes(id)) {
            errors.push(
              `extension/THIRD_PARTY_NOTICES.txt is missing bundled package notice for ${id}`,
            );
          }
        }
      }
    }
  }

  if (errors.length > 0) {
    throw new Error(
      `VSIX structural validation failed for ${relPath}:\n  - ${errors.join("\n  - ")}`,
    );
  }

  console.log(`[verify] PASS: ${relPath}`);
}

function packageOne(target, vsceBin, thirdPartyPackages) {
  const pkgJsonPath = join(target.pkgDir, "package.json");
  if (!existsSync(pkgJsonPath)) {
    throw new Error(`Missing package.json at ${relative(ROOT_DIR, pkgJsonPath)}`);
  }

  const pkgJson = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
  const version = pkgJson.version;
  if (!version || typeof version !== "string") {
    throw new Error(`Invalid or missing version in ${relative(ROOT_DIR, pkgJsonPath)}`);
  }

  const outputPath = join(DIST_DIR, `${target.vsixPrefix}-${version}.vsix`);
  const rootLicensePath = join(ROOT_DIR, "LICENSE");
  const rootReadmeEnPath = join(ROOT_DIR, "README.en.md");
  const rootChangelogPath = join(ROOT_DIR, "CHANGELOG.md");
  const pkgLicensePath = join(target.pkgDir, "LICENSE");
  const pkgReadmePath = join(target.pkgDir, "README.md");
  const pkgChangelogPath = join(target.pkgDir, "CHANGELOG.md");
  const pkgNoticesPath = join(target.pkgDir, "THIRD_PARTY_NOTICES.txt");

  if (!existsSync(rootLicensePath)) {
    throw new Error("Root LICENSE file is missing");
  }
  if (!existsSync(rootReadmeEnPath)) {
    throw new Error("Root README.en.md file is missing");
  }
  if (!existsSync(rootChangelogPath)) {
    throw new Error("Root CHANGELOG.md file is missing");
  }

  const expectedReadmeText = renderMarketplaceReadme({
    sourceMarkdown: readFileSync(rootReadmeEnPath, "utf8"),
    target: target.name,
  });
  const expectedChangelogBuffer = readFileSync(rootChangelogPath);
  const expectedNoticesText =
    thirdPartyPackages.length > 0
      ? renderThirdPartyNotices(thirdPartyPackages)
      : "";

  const tempFiles = [];

  try {
    if (!existsSync(pkgLicensePath)) {
      copyFileSync(rootLicensePath, pkgLicensePath);
      tempFiles.push(pkgLicensePath);
    }

    if (!existsSync(pkgChangelogPath)) {
      copyFileSync(rootChangelogPath, pkgChangelogPath);
      tempFiles.push(pkgChangelogPath);
    }

    if (!existsSync(pkgReadmePath)) {
      writeFileSync(pkgReadmePath, expectedReadmeText, "utf8");
      tempFiles.push(pkgReadmePath);
    }

    if (thirdPartyPackages.length > 0 && !existsSync(pkgNoticesPath)) {
      writeFileSync(pkgNoticesPath, expectedNoticesText, "utf8");
      tempFiles.push(pkgNoticesPath);
    }

    console.log(
      `\n[package] Packaging packages/${target.name} -> ${relative(ROOT_DIR, outputPath)}`,
    );

    const vsceArgs = ["package", "--no-dependencies"];
    if (target.allowStarActivation) {
      vsceArgs.push("--allow-star-activation");
    }
    vsceArgs.push("--out", outputPath);

    const res = spawnSync(vsceBin, vsceArgs, {
      cwd: target.pkgDir,
      stdio: ["ignore", "inherit", "inherit"],
      env: {
        ...process.env,
        CI: "true",
        VSCE_NO_COLOR: "1",
      },
      shell: process.platform === "win32",
    });

    if (res.error) {
      throw res.error;
    }
    if (res.status !== 0) {
      throw new Error(`vsce package exited with code ${res.status} for packages/${target.name}`);
    }
  } finally {
    for (const tempPath of tempFiles) {
      rmSync(tempPath, { force: true });
    }
  }

  validateVsix(
    outputPath,
    target,
    thirdPartyPackages,
    expectedNoticesText,
    expectedReadmeText,
    expectedChangelogBuffer,
  );
  return outputPath;
}

export async function packageAll() {
  const { thirdPartyByPackage } = await buildAll({ sourcemap: false });

  mkdirSync(DIST_DIR, { recursive: true });
  const vsceBin = getVsceBinary();
  const outputs = [];

  for (const target of VSIX_TARGETS) {
    const thirdPartyPackages = thirdPartyByPackage[target.name] ?? [];
    outputs.push(packageOne(target, vsceBin, thirdPartyPackages));
  }

  console.log("\n[package] Successfully packaged and validated:");
  for (const out of outputs) {
    console.log(`  - ${relative(ROOT_DIR, out)}`);
  }
  return outputs;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  packageAll().catch((err) => {
    console.error("[package] Failed:", err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
