import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const ROOT_DIR = resolve(__dirname, "..");

export const DEFAULT_REPO = "EricwanAR/antigravity-tether";
export const DEFAULT_BRANCH = "main";

const VALID_TARGETS = new Set(["pack", "local", "remote"]);

const ROLE_CALLOUTS = {
  pack:
    "> **Extension Pack (Recommended)**: Installs both **Antigravity Tether (Local)** (`ericwanar.antigravity-tether-local`) and **Antigravity Tether (Remote)** (`ericwanar.antigravity-tether-remote`) together. Install this pack directly inside a **Remote-SSH** window for one-click setup across both your local IDE and the remote host.",
  local:
    "> **Local UI Component (`extensionKind: [\"ui\"]`)**: Runs on your local IDE to provide the status bar and local reverse-tunnel worker. Requires **Antigravity Tether (Remote)** (`ericwanar.antigravity-tether-remote`) on the SSH host. Install the **Antigravity Tether** Extension Pack (`ericwanar.antigravity-tether`) to install both components automatically.",
  remote:
    "> **Remote Workspace Component (`extensionKind: [\"workspace\"]`)**: Runs on the remote SSH host to manage the process-aware HTTP proxy daemon, Control Panel, and IDE proxy configuration. Requires **Antigravity Tether (Local)** (`ericwanar.antigravity-tether-local`) on your local IDE. Install the **Antigravity Tether** Extension Pack (`ericwanar.antigravity-tether`) to install both components automatically.",
};

export function getExpectedBannerUrl(
  repo = DEFAULT_REPO,
  branch = DEFAULT_BRANCH,
) {
  return `https://raw.githubusercontent.com/${repo}/${branch}/assets/banner.png`;
}

function isRelativeUrl(rawUrl) {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return false;
  }
  if (trimmed.startsWith("#") || trimmed.startsWith("//")) {
    return false;
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    return false;
  }
  return true;
}

function rewriteRelativeUrl(rawUrl, repo, branch) {
  const trimmed = rawUrl.trim();
  if (!isRelativeUrl(trimmed)) {
    return rawUrl;
  }

  const bannerUrl = getExpectedBannerUrl(repo, branch);

  if (trimmed === "./assets/banner.png" || trimmed === "assets/banner.png") {
    return bannerUrl;
  }

  if (/^(?:\.\.\/)+releases(?:\/.*|#.*|\?.*)?$/.test(trimmed)) {
    return trimmed.replace(
      /^(?:\.\.\/)+releases/,
      `https://github.com/${repo}/releases`,
    );
  }

  if (trimmed.startsWith("./")) {
    return `https://github.com/${repo}/blob/${branch}/${trimmed.slice(2)}`;
  }

  if (trimmed.startsWith("../")) {
    const cleaned = trimmed.replace(/^(?:\.\.\/)+/, "");
    return `https://github.com/${repo}/blob/${branch}/${cleaned}`;
  }

  const cleaned = trimmed.replace(/^\/+/, "");
  return `https://github.com/${repo}/blob/${branch}/${cleaned}`;
}

function stripCommonSettingsSection(markdown) {
  const lines = markdown.split("\n");
  const kept = [];
  let skipping = false;

  for (const line of lines) {
    if (!skipping && /^## Common Settings\b/.test(line)) {
      skipping = true;
      continue;
    }
    if (skipping && (/^---[ \t]*$/.test(line) || /^## /.test(line))) {
      skipping = false;
    }
    if (!skipping) {
      kept.push(line);
    }
  }

  return kept.join("\n");
}

function normalizeDividersAndBlankLines(markdown) {
  let text = markdown.replace(/\r\n/g, "\n");
  let prev;
  do {
    prev = text;
    text = text.replace(/^---[ \t]*\n(?:[ \t]*\n)*---[ \t]*$/gm, "---");
  } while (text !== prev);

  text = text.replace(/\n{3,}/g, "\n\n");
  return `${text.trim()}\n`;
}

function buildFullDocumentationSection(repo, branch) {
  return [
    "## Full Documentation",
    "",
    `- [Full Settings, Commands, Architecture & Troubleshooting](https://github.com/${repo}/blob/${branch}/README.en.md)`,
    `- [简体中文文档](https://github.com/${repo}/blob/${branch}/README.md)`,
    `- [Offline VSIX Releases](https://github.com/${repo}/releases)`,
    `- [Issues & Feedback](https://github.com/${repo}/issues)`,
  ].join("\n");
}

export function renderMarketplaceReadme({
  sourceMarkdown,
  target,
  repo = DEFAULT_REPO,
  branch = DEFAULT_BRANCH,
}) {
  if (!VALID_TARGETS.has(target)) {
    throw new Error(
      `Unknown marketplace README target "${String(target)}". Expected one of: pack, local, remote.`,
    );
  }
  if (typeof sourceMarkdown !== "string") {
    throw new Error("sourceMarkdown must be a string");
  }

  const bannerUrl = getExpectedBannerUrl(repo, branch);
  let output = sourceMarkdown.replace(/\r\n/g, "\n");

  // 1. Strip explicitly omitted marketplace blocks
  output = output.replace(
    /<!--\s*marketplace:omit-start\s*-->[\s\S]*?<!--\s*marketplace:omit-end\s*-->/g,
    "",
  );

  // 2. Strip ## Common Settings section up to the next --- or ## heading
  output = stripCommonSettingsSection(output);

  // 3. Defense-in-depth: strip any remaining <details> blocks and ```mermaid fences
  output = output.replace(/<details\b[^>]*>[\s\S]*?<\/details>/gi, "");
  output = output.replace(/```mermaid\b[\s\S]*?```/gi, "");

  // 4. Rewrite HTML href/src attributes (including assets/banner.png without ./)
  output = output.replace(
    /\b(href|src)=(["'])([^"']+)\2/gi,
    (match, attr, quote, url) => {
      const trimmed = url.trim();
      if (
        attr.toLowerCase() === "src" &&
        (trimmed === "./assets/banner.png" || trimmed === "assets/banner.png")
      ) {
        return `${attr}=${quote}${bannerUrl}${quote}`;
      }
      const rewritten = rewriteRelativeUrl(trimmed, repo, branch);
      return rewritten === trimmed
        ? match
        : `${attr}=${quote}${rewritten}${quote}`;
    },
  );

  // 5. Rewrite Markdown inline links and images
  output = output.replace(
    /\]\(([^)\s]+)([^)]*)\)/g,
    (match, url, rest) => {
      const rewritten = rewriteRelativeUrl(url, repo, branch);
      return rewritten === url ? match : `](${rewritten}${rest})`;
    },
  );

  // 6. Rewrite Markdown reference-style link definitions if any
  output = output.replace(
    /^(\[[^\]]+\]:[ \t]+)(\S+)/gm,
    (match, prefix, url) => {
      const rewritten = rewriteRelativeUrl(url, repo, branch);
      return rewritten === url ? match : `${prefix}${rewritten}`;
    },
  );

  // 7. Normalize dividers before injecting sections
  output = normalizeDividersAndBlankLines(output);

  // 8. Inject store-neutral role callout right after the first --- divider
  const callout = ROLE_CALLOUTS[target];
  if (/^---[ \t]*$/m.test(output)) {
    output = output.replace(/^---[ \t]*$/m, `---\n\n${callout}`);
  } else {
    output = `${callout}\n\n${output}`;
  }

  // 9. Insert ## Full Documentation before the --- preceding ## Acknowledgements, Disclaimer & License
  const fullDocsSection = buildFullDocumentationSection(repo, branch);
  const ackWithDivider =
    /(^---[ \t]*\n+(?=## Acknowledgements, Disclaimer & License\b))/m;
  const ackHeadingOnly = /^(## Acknowledgements, Disclaimer & License\b)/m;

  if (ackWithDivider.test(output)) {
    output = output.replace(
      ackWithDivider,
      `---\n\n${fullDocsSection}\n\n$1`,
    );
  } else if (ackHeadingOnly.test(output)) {
    output = output.replace(ackHeadingOnly, `${fullDocsSection}\n\n$1`);
  } else {
    output = `${output}\n---\n\n${fullDocsSection}\n`;
  }

  // 10. Final cleanup of duplicate dividers, excessive blank lines, and trailing newline
  return normalizeDividersAndBlankLines(output);
}

export function validateMarketplaceReadme(
  markdown,
  { target, repo = DEFAULT_REPO, branch = DEFAULT_BRANCH } = {},
) {
  const errors = [];

  if (target !== undefined && !VALID_TARGETS.has(target)) {
    errors.push(
      `Unknown marketplace README target "${String(target)}". Expected one of: pack, local, remote.`,
    );
  }

  if (typeof markdown !== "string" || markdown.trim().length === 0) {
    errors.push("Marketplace README is empty");
    return errors;
  }

  const expectedBannerUrl = getExpectedBannerUrl(repo, branch);
  if (!markdown.includes(expectedBannerUrl)) {
    errors.push(
      `Marketplace README is missing expected banner URL: ${expectedBannerUrl}`,
    );
  }

  const htmlImageMatches = markdown.match(/<img\b/gi) ?? [];
  const mdImageMatches = markdown.match(/!\[[^\]]*\]\(/g) ?? [];
  const totalImages = htmlImageMatches.length + mdImageMatches.length;
  if (totalImages !== 1) {
    errors.push(
      `Marketplace README must contain exactly 1 image, found ${totalImages}`,
    );
  }

  const sanitizedForLinkScan = markdown
    .replace(/```[\s\S]*?```/g, "")
    .replace(/`[^`\n]*`/g, "");

  let totalRelative = 0;
  for (const match of sanitizedForLinkScan.matchAll(/\]\(\s*<?([^>\s)]+)>?/g)) {
    if (isRelativeUrl(match[1])) {
      totalRelative += 1;
    }
  }
  for (const match of sanitizedForLinkScan.matchAll(
    /^\[[^\]]+\]:[ \t]+<?([^>\s]+)>?/gm,
  )) {
    if (isRelativeUrl(match[1])) {
      totalRelative += 1;
    }
  }
  for (const match of sanitizedForLinkScan.matchAll(
    /\b(?:href|src)\s*=\s*(["'])([^"']+)\1/gi,
  )) {
    if (isRelativeUrl(match[2])) {
      totalRelative += 1;
    }
  }
  if (totalRelative > 0) {
    errors.push(
      `Marketplace README contains ${totalRelative} relative link(s) or asset reference(s)`,
    );
  }

  if (/<details\b/i.test(markdown)) {
    errors.push("Marketplace README must not contain <details> tags");
  }

  if (/```mermaid\b/i.test(markdown)) {
    errors.push("Marketplace README must not contain ```mermaid fences");
  }

  if (/marketplace:omit/i.test(markdown)) {
    errors.push("Marketplace README must not contain marketplace:omit comments");
  }

  if (!/^## Full Documentation\b/m.test(markdown)) {
    errors.push("Marketplace README is missing '## Full Documentation' section");
  }

  if (!/^## Acknowledgements, Disclaimer & License\b/m.test(markdown)) {
    errors.push(
      "Marketplace README is missing '## Acknowledgements, Disclaimer & License' section",
    );
  }

  return errors;
}

function parseCliArgs(argv) {
  let target = null;
  let repo = DEFAULT_REPO;
  let branch = DEFAULT_BRANCH;
  let sourcePath = join(ROOT_DIR, "README.en.md");

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--preview") {
      target = argv[++i] ?? "";
    } else if (arg === "--repo") {
      repo = argv[++i] ?? "";
    } else if (arg === "--branch") {
      branch = argv[++i] ?? "";
    } else if (arg === "--source") {
      sourcePath = resolve(argv[++i] ?? "");
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!target) {
    throw new Error(
      "Usage: node scripts/marketplace-readme.mjs --preview <pack|local|remote>",
    );
  }

  return { target, repo, branch, sourcePath };
}

function main() {
  const { target, repo, branch, sourcePath } = parseCliArgs(
    process.argv.slice(2),
  );
  const sourceMarkdown = readFileSync(sourcePath, "utf8");
  const rendered = renderMarketplaceReadme({
    sourceMarkdown,
    target,
    repo,
    branch,
  });
  process.stdout.write(rendered);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  try {
    main();
  } catch (err) {
    console.error(
      `[marketplace-readme] Error: ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exit(1);
  }
}
