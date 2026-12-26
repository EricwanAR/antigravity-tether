import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as esbuild from "esbuild";
import { collectThirdPartyPackages } from "./third-party-notices.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = resolve(__dirname, "..");

const PACKAGES = [
  {
    name: "local",
    dir: join(ROOT_DIR, "packages", "local"),
    distDir: join(ROOT_DIR, "packages", "local", "dist"),
    entries: [
      {
        entryPoint: "src/extension.ts",
        outfile: "dist/extension.js",
        external: ["vscode", "./panel.js"],
        allowVscode: true,
      },
      {
        entryPoint: "src/panel.ts",
        outfile: "dist/panel.js",
        external: ["vscode"],
        allowVscode: true,
      },
      {
        entryPoint: "src/worker/local-tunnel-worker.ts",
        outfile: "dist/local-tunnel-worker.js",
        external: [],
        allowVscode: false,
      },
    ],
  },
  {
    name: "remote",
    dir: join(ROOT_DIR, "packages", "remote"),
    distDir: join(ROOT_DIR, "packages", "remote", "dist"),
    entries: [
      {
        entryPoint: "src/extension.ts",
        outfile: "dist/extension.js",
        external: ["vscode", "./panel.js"],
        allowVscode: true,
      },
      {
        entryPoint: "src/panel.ts",
        outfile: "dist/panel.js",
        external: ["vscode"],
        allowVscode: true,
      },
      {
        entryPoint: "src/worker/remote-proxy-worker.ts",
        outfile: "dist/remote-proxy-worker.js",
        external: [],
        allowVscode: false,
      },
    ],
  },
];

function formatBytes(bytes) {
  const kib = (bytes / 1024).toFixed(2);
  return `${kib} KiB (${bytes} B)`;
}

function assertNoNativeAddons(metafile, distDir, label) {
  const nativeInputs = Object.keys(metafile.inputs ?? {}).filter((p) =>
    p.toLowerCase().endsWith(".node"),
  );
  if (nativeInputs.length > 0) {
    throw new Error(
      `Native .node addon(s) detected in ${label} inputs: ${nativeInputs.join(", ")}`,
    );
  }

  for (const [outPath, info] of Object.entries(metafile.outputs ?? {})) {
    if (outPath.toLowerCase().endsWith(".node")) {
      throw new Error(`Native .node addon emitted for ${label}: ${outPath}`);
    }
    const nativeImports = (info.imports ?? []).filter((imp) =>
      imp.path.toLowerCase().endsWith(".node"),
    );
    if (nativeImports.length > 0) {
      throw new Error(
        `Native .node import(s) detected in ${label}: ${nativeImports.map((i) => i.path).join(", ")}`,
      );
    }
  }

  if (existsSync(distDir)) {
    const nativeFiles = readdirSync(distDir).filter((f) =>
      f.toLowerCase().endsWith(".node"),
    );
    if (nativeFiles.length > 0) {
      throw new Error(
        `Native .node file(s) found in ${distDir}: ${nativeFiles.join(", ")}`,
      );
    }
  }
}

function assertNoVscodeImport(metafile, label) {
  for (const info of Object.values(metafile.outputs ?? {})) {
    const vscodeImports = (info.imports ?? []).filter(
      (imp) => imp.path === "vscode" || imp.path.startsWith("vscode/"),
    );
    if (vscodeImports.length > 0) {
      throw new Error(
        `Forbidden "vscode" import detected in standalone worker ${label}`,
      );
    }
  }
  const vscodeInputs = Object.keys(metafile.inputs ?? {}).filter(
    (p) => p.includes("/node_modules/vscode/") || p.includes("\\node_modules\\vscode\\"),
  );
  if (vscodeInputs.length > 0) {
    throw new Error(
      `Forbidden "vscode" module bundled into standalone worker ${label}: ${vscodeInputs.join(", ")}`,
    );
  }
}

export async function buildAll({ sourcemap = false } = {}) {
  const results = [];
  const thirdPartyByPackage = {};

  for (const pkg of PACKAGES) {
    rmSync(pkg.distDir, { recursive: true, force: true });
    mkdirSync(pkg.distDir, { recursive: true });

    const pkgJsonPath = join(pkg.dir, "package.json");
    const pkgVersion = JSON.parse(readFileSync(pkgJsonPath, "utf8")).version;
    if (typeof pkgVersion !== "string" || pkgVersion.length === 0) {
      throw new Error(`Invalid or missing version in ${relative(ROOT_DIR, pkgJsonPath)}`);
    }

    console.log(`\n[build] Building packages/${pkg.name} (v${pkgVersion})...`);
    let pkgTotalBytes = 0;
    const pkgThirdParty = new Map();

    for (const entry of pkg.entries) {
      const absEntry = join(pkg.dir, entry.entryPoint);
      const absOut = join(pkg.dir, entry.outfile);
      const relLabel = relative(ROOT_DIR, absOut);

      if (!existsSync(absEntry)) {
        throw new Error(`Entry point not found: ${relative(ROOT_DIR, absEntry)}`);
      }

      const result = await esbuild.build({
        entryPoints: [absEntry],
        outfile: absOut,
        bundle: true,
        platform: "node",
        target: "node20",
        format: "cjs",
        minify: true,
        sourcemap,
        define: {
          __ANTIGRAVITY_TETHER_VERSION__: JSON.stringify(pkgVersion),
        },
        external: entry.external,
        metafile: true,
        logLevel: "warning",
      });

      assertNoNativeAddons(result.metafile, pkg.distDir, relLabel);
      if (!entry.allowVscode) {
        assertNoVscodeImport(result.metafile, relLabel);
      }
      collectThirdPartyPackages(result.metafile, ROOT_DIR, pkgThirdParty);

      const size = statSync(absOut).size;
      pkgTotalBytes += size;
      results.push({ package: pkg.name, file: relLabel, bytes: size });
      console.log(`  - ${relLabel}: ${formatBytes(size)}`);
    }

    const thirdPartyList = [...pkgThirdParty.values()].sort(
      (a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version),
    );
    thirdPartyByPackage[pkg.name] = thirdPartyList;
    if (thirdPartyList.length > 0) {
      console.log(
        `  Bundled third-party packages: ${thirdPartyList.map((p) => `${p.name}@${p.version} (${p.license})`).join(", ")}`,
      );
    }

    console.log(`  Total (packages/${pkg.name}): ${formatBytes(pkgTotalBytes)}`);
  }

  console.log("\n[build] All bundles built cleanly with zero native addons.");
  return { bundles: results, thirdPartyByPackage };
}

async function main() {
  const sourcemap = process.argv.includes("--sourcemap");
  await buildAll({ sourcemap });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  main().catch((err) => {
    console.error("[build] Failed:", err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
