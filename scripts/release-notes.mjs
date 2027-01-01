import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
export const ROOT_DIR = resolve(__dirname, "..");

const VERSIONED_PACKAGES = [
  "package.json",
  "packages/shared/package.json",
  "packages/local/package.json",
  "packages/remote/package.json",
];

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Verify that all workspace package.json versions match each other and (if given) the git tag.
 */
export function verifyPackageVersions(expectedTag = null, rootDir = ROOT_DIR) {
  const entries = VERSIONED_PACKAGES.map((relPath) => {
    const absPath = join(rootDir, relPath);
    const pkg = JSON.parse(readFileSync(absPath, "utf8"));
    return { relPath, version: pkg.version };
  });

  const uniqueVersions = new Set(entries.map((entry) => entry.version));
  if (uniqueVersions.size !== 1) {
    const details = entries.map((e) => `  - ${e.relPath}: ${e.version}`).join("\n");
    throw new Error(`Package version mismatch across workspace:\n${details}`);
  }

  const version = entries[0].version;
  if (expectedTag) {
    const normalizedTag = expectedTag.startsWith("v") ? expectedTag : `v${expectedTag}`;
    if (normalizedTag !== `v${version}`) {
      throw new Error(
        `Release tag ${expectedTag} does not match package.json version v${version}`,
      );
    }
  }

  return version;
}

/**
 * Extract the section body for a given version (e.g. "0.4.0" or "v0.4.0") from CHANGELOG.md.
 * Returns null if no matching non-empty section exists.
 */
export function extractChangelogSection(markdown, versionOrTag) {
  const bareVersion = versionOrTag.replace(/^v/, "");
  const headerPattern = new RegExp(
    `^##\\s+\\[?v?${escapeRegExp(bareVersion)}\\]?(?:\\s|$)`,
    "i",
  );
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");

  let startIndex = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (headerPattern.test(lines[i])) {
      startIndex = i + 1;
      break;
    }
  }

  if (startIndex === -1) {
    return null;
  }

  const collected = [];
  for (let i = startIndex; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^##\s+/.test(line)) {
      break;
    }
    if (/^\[[^\]]+\]:\s+https?:\/\//.test(line)) {
      break;
    }
    collected.push(line);
  }

  const body = collected.join("\n").trim();
  return body.length > 0 ? body : null;
}

function runGit(args, cwd = ROOT_DIR) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function gitRefExists(ref, cwd = ROOT_DIR) {
  try {
    runGit(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], cwd);
    return true;
  } catch {
    return false;
  }
}

export function findPreviousTag(tag, cwd = ROOT_DIR) {
  const baseRef = gitRefExists(tag, cwd) ? `${tag}^` : "HEAD";
  try {
    const prev = runGit(["describe", "--tags", "--abbrev=0", "--match", "v*", baseRef], cwd);
    return prev && prev !== tag ? prev : null;
  } catch {
    return null;
  }
}

/**
 * Fallback release notes generator from Conventional Commits between prevTag and targetRef.
 */
export function buildFallbackNotes(tag, prevTag, cwd = ROOT_DIR) {
  const targetRef = gitRefExists(tag, cwd) ? tag : "HEAD";
  const range = prevTag ? `${prevTag}..${targetRef}` : targetRef;

  let raw = "";
  try {
    raw = runGit(["log", "--no-merges", "--pretty=format:%h\t%s", range], cwd);
  } catch {
    raw = "";
  }

  const groups = {
    feat: { title: "Features", items: [] },
    fix: { title: "Bug Fixes", items: [] },
    improve: { title: "Improvements", items: [] },
    docs: { title: "Documentation", items: [] },
    other: { title: "Maintenance", items: [] },
  };

  const lines = raw
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

  for (const line of lines) {
    const tabIdx = line.indexOf("\t");
    if (tabIdx === -1) {
      continue;
    }
    const sha = line.slice(0, tabIdx);
    const subject = line.slice(tabIdx + 1).trim();

    if (/^chore\(release\):/i.test(subject)) {
      continue;
    }

    const match = subject.match(/^([a-z]+)(?:\(([^)]+)\))?(!)?:\s*(.+)$/i);
    if (match) {
      const type = match[1].toLowerCase();
      const scope = match[2];
      const summary = match[4];
      const formatted = scope ? `- **${scope}**: ${summary} (\`${sha}\`)` : `- ${summary} (\`${sha}\`)`;

      if (type === "feat") {
        groups.feat.items.push(formatted);
      } else if (type === "fix") {
        groups.fix.items.push(formatted);
      } else if (type === "perf" || type === "refactor") {
        groups.improve.items.push(formatted);
      } else if (type === "docs") {
        groups.docs.items.push(formatted);
      } else {
        groups.other.items.push(formatted);
      }
    } else {
      groups.other.items.push(`- ${subject} (\`${sha}\`)`);
    }
  }

  const sections = [];
  for (const group of Object.values(groups)) {
    if (group.items.length > 0) {
      sections.push(`### ${group.title}\n\n${group.items.join("\n")}`);
    }
  }

  if (sections.length === 0) {
    return `Release ${tag}.`;
  }

  return sections.join("\n\n");
}

function detectGitHubRepo(cwd = ROOT_DIR) {
  if (process.env.GITHUB_REPOSITORY) {
    return process.env.GITHUB_REPOSITORY;
  }
  try {
    const remoteUrl = runGit(["remote", "get-url", "origin"], cwd);
    const match = remoteUrl.match(/github\.com[:/]([^/]+\/[^/.]+?)(?:\.git)?$/i);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

export function generateReleaseNotes({
  tag,
  repo = null,
  changelogPath = join(ROOT_DIR, "CHANGELOG.md"),
  cwd = ROOT_DIR,
}) {
  if (!tag) {
    throw new Error("Missing required --tag argument");
  }

  const prevTag = findPreviousTag(tag, cwd);
  const resolvedRepo = repo || detectGitHubRepo(cwd);

  let source = "git-log";
  let body = null;

  if (existsSync(changelogPath)) {
    const changelog = readFileSync(changelogPath, "utf8");
    body = extractChangelogSection(changelog, tag);
    if (body) {
      source = "CHANGELOG.md";
    }
  }

  if (!body) {
    body = buildFallbackNotes(tag, prevTag, cwd);
  }

  const hasFullChangelog = /Full Changelog|\/compare\/[^\s]+/i.test(body);
  if (resolvedRepo && !hasFullChangelog) {
    const compareUrl = prevTag
      ? `https://github.com/${resolvedRepo}/compare/${prevTag}...${tag}`
      : `https://github.com/${resolvedRepo}/commits/${tag}`;
    body = `${body}\n\n---\n\n**Full Changelog**: ${compareUrl}`;
  }

  return { body: `${body.trim()}\n`, source, prevTag };
}

function parseCliArgs(argv) {
  const options = {
    verifyTag: null,
    tag: null,
    repo: null,
    output: null,
    changelog: join(ROOT_DIR, "CHANGELOG.md"),
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--verify-tag") {
      options.verifyTag = argv[++i] ?? "";
    } else if (arg === "--tag") {
      options.tag = argv[++i] ?? "";
    } else if (arg === "--repo") {
      options.repo = argv[++i] ?? "";
    } else if (arg === "--output") {
      options.output = argv[++i] ?? "";
    } else if (arg === "--changelog") {
      options.changelog = resolve(argv[++i] ?? "");
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return options;
}

function main() {
  const options = parseCliArgs(process.argv.slice(2));

  if (options.verifyTag !== null) {
    const version = verifyPackageVersions(options.verifyTag || null);
    console.log(
      options.verifyTag
        ? `[release-notes] Verified tag ${options.verifyTag} matches all 4 package.json files (v${version}).`
        : `[release-notes] Verified all 4 package.json files match (v${version}).`,
    );
    if (!options.tag) {
      return;
    }
  }

  const { body, source, prevTag } = generateReleaseNotes({
    tag: options.tag,
    repo: options.repo,
    changelogPath: options.changelog,
  });

  if (options.output) {
    writeFileSync(options.output, body, "utf8");
    console.log(
      `[release-notes] Wrote release notes for ${options.tag} from ${source} (prevTag=${prevTag ?? "none"}) to ${options.output}.`,
    );
  } else {
    process.stdout.write(body);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (err) {
    console.error(`[release-notes] Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
