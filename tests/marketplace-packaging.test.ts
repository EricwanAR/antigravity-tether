import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const ROOT_DIR = resolve(__dirname, "..");

type MarketplaceTarget = "pack" | "local" | "remote";

interface MarketplaceReadmeModule {
  DEFAULT_REPO: string;
  DEFAULT_BRANCH: string;
  getExpectedBannerUrl: (repo?: string, branch?: string) => string;
  renderMarketplaceReadme: (options: {
    sourceMarkdown: string;
    target: MarketplaceTarget | string;
    repo?: string;
    branch?: string;
  }) => string;
  validateMarketplaceReadme: (
    markdown: string,
    options?: {
      target?: MarketplaceTarget | string;
      repo?: string;
      branch?: string;
    },
  ) => string[];
}

interface ReleaseNotesModule {
  verifyPackageVersions: (expectedTag?: string | null, rootDir?: string) => string;
}

const marketplaceReadme = (await import(
  pathToFileURL(join(ROOT_DIR, "scripts", "marketplace-readme.mjs")).href
)) as MarketplaceReadmeModule;

const releaseNotes = (await import(
  pathToFileURL(join(ROOT_DIR, "scripts", "release-notes.mjs")).href
)) as ReleaseNotesModule;

const FIXTURE_README = `<p align="center">
  <img src="./assets/banner.png" alt="Antigravity Tether" width="820" />
</p>

<h1 align="center">Antigravity Tether</h1>

<p align="center">
  <strong>English</strong> · <a href="./README.md">简体中文</a> ·
  <a href="./LICENSE">MIT License</a> ·
  <a href="../../releases">Releases</a>
</p>

---

Intro paragraph describing **Antigravity Tether** for Remote-SSH.

<!-- marketplace:omit-start -->
### Offline Manual Install Notes

This block should be omitted from marketplace README output.
See [Offline Releases](../../releases) and [AGENTS.md](./AGENTS.md).
<!-- marketplace:omit-end -->

## Quick Start

Download from [GitHub Releases](../../releases) or inspect [local guide](../docs/guide.md).

<details>
<summary><strong>Standalone Collapsible</strong></summary>

\`\`\`mermaid
flowchart LR
  A --> B
\`\`\`

</details>

\`\`\`mermaid
graph TD
  Local --> Remote
\`\`\`

---

## Common Settings

| Setting | Default | Description |
| :--- | :--- | :--- |
| \`antigravityTether.localProxyPort\` | \`7890\` | Local proxy port |

<details>
<summary><strong>How It Works</strong></summary>

\`\`\`mermaid
flowchart LR
  IDE --> Worker
\`\`\`

</details>

---

## Acknowledgements, Disclaimer & License

- **Disclaimer**: Independent community project.
- **License**: Released under the [MIT License](./LICENSE).
`;

const ALL_TARGETS: readonly MarketplaceTarget[] = ["pack", "local", "remote"];

describe("marketplace-readme rendering & validation", () => {
  it("renders valid, store-neutral marketplace READMEs for pack, local, and remote", () => {
    const expectedBanner = marketplaceReadme.getExpectedBannerUrl();
    assert.equal(
      expectedBanner,
      "https://raw.githubusercontent.com/EricwanAR/antigravity-tether/main/assets/banner.png",
    );

    const renderedByTarget = new Map<MarketplaceTarget, string>();

    for (const target of ALL_TARGETS) {
      const rendered = marketplaceReadme.renderMarketplaceReadme({
        sourceMarkdown: FIXTURE_README,
        target,
      });
      renderedByTarget.set(target, rendered);

      const errors = marketplaceReadme.validateMarketplaceReadme(rendered, { target });
      assert.deepEqual(errors, [], `Expected zero validation errors for target=${target}`);

      // Single external banner image, zero relative links
      assert.ok(rendered.includes(expectedBanner));
      assert.equal(rendered.includes("./assets/banner.png"), false);
      assert.equal(rendered.includes("./README.md"), false);
      assert.equal(rendered.includes("./LICENSE"), false);
      assert.equal(rendered.includes("../../releases"), false);
      assert.equal(rendered.includes("../docs/guide.md"), false);

      // Rewritten absolute GitHub links
      assert.ok(
        rendered.includes(
          "https://github.com/EricwanAR/antigravity-tether/blob/main/README.md",
        ),
      );
      assert.ok(
        rendered.includes(
          "https://github.com/EricwanAR/antigravity-tether/blob/main/LICENSE",
        ),
      );
      assert.ok(
        rendered.includes("https://github.com/EricwanAR/antigravity-tether/releases"),
      );
      assert.ok(
        rendered.includes(
          "https://github.com/EricwanAR/antigravity-tether/blob/main/docs/guide.md",
        ),
      );

      // Stripped blocks
      assert.equal(rendered.includes("marketplace:omit"), false);
      assert.equal(rendered.includes("Offline Manual Install Notes"), false);
      assert.equal(rendered.includes("## Common Settings"), false);
      assert.equal(rendered.includes("antigravityTether.localProxyPort"), false);
      assert.equal(rendered.includes("<details"), false);
      assert.equal(rendered.includes("```mermaid"), false);

      // Store-neutral (no hardcoded marketplace URLs)
      assert.equal(rendered.includes("marketplace.visualstudio.com"), false);
      assert.equal(rendered.includes("open-vsx.org"), false);

      // Required sections preserved / inserted in order
      const fullDocsIdx = rendered.indexOf("## Full Documentation");
      const ackIdx = rendered.indexOf("## Acknowledgements, Disclaimer & License");
      assert.ok(fullDocsIdx !== -1, `Missing ## Full Documentation for ${target}`);
      assert.ok(ackIdx !== -1, `Missing ## Acknowledgements for ${target}`);
      assert.ok(
        fullDocsIdx < ackIdx,
        `## Full Documentation must precede ## Acknowledgements for ${target}`,
      );
      assert.ok(
        rendered.includes(
          "https://github.com/EricwanAR/antigravity-tether/blob/main/README.en.md",
        ),
      );
      assert.ok(
        rendered.includes("https://github.com/EricwanAR/antigravity-tether/issues"),
      );

      // No duplicate dividers or 3+ consecutive newlines, ends with single newline
      assert.equal(/^---\n+---$/m.test(rendered), false);
      assert.equal(/\n{3,}/.test(rendered), false);
      assert.ok(rendered.endsWith("\n"));
    }

    // Per-target distinct role callouts
    const packMd = renderedByTarget.get("pack") ?? "";
    const localMd = renderedByTarget.get("local") ?? "";
    const remoteMd = renderedByTarget.get("remote") ?? "";

    assert.ok(packMd.includes("ericwanar.antigravity-tether-local"));
    assert.ok(packMd.includes("ericwanar.antigravity-tether-remote"));
    assert.ok(packMd.includes("Remote-SSH"));

    assert.ok(localMd.includes('extensionKind: ["ui"]'));
    assert.ok(localMd.includes("ericwanar.antigravity-tether-remote"));
    assert.ok(localMd.includes("ericwanar.antigravity-tether"));

    assert.ok(remoteMd.includes('extensionKind: ["workspace"]'));
    assert.ok(remoteMd.includes("ericwanar.antigravity-tether-local"));
    assert.ok(remoteMd.includes("ericwanar.antigravity-tether"));

    assert.notEqual(packMd, localMd);
    assert.notEqual(packMd, remoteMd);
    assert.notEqual(localMd, remoteMd);
  });

  it("rewrites assets/banner.png without leading ./ and rejects unknown targets", () => {
    const bareBannerSource = FIXTURE_README.replace(
      'src="./assets/banner.png"',
      'src="assets/banner.png"',
    );
    const rendered = marketplaceReadme.renderMarketplaceReadme({
      sourceMarkdown: bareBannerSource,
      target: "pack",
    });
    assert.deepEqual(
      marketplaceReadme.validateMarketplaceReadme(rendered, { target: "pack" }),
      [],
    );

    assert.throws(
      () =>
        marketplaceReadme.renderMarketplaceReadme({
          sourceMarkdown: FIXTURE_README,
          target: "invalid",
        }),
      /Unknown marketplace README target/,
    );
  });

  it("rewrites bare relative inline links, HTML attrs, and reference definitions", () => {
    const withBareLinks = `${FIXTURE_README}\nSee [Guide](docs/guide.md), [More][x], and <a href="docs/faq.md">FAQ</a>.\n\n[x]: guides/setup.md\n`;
    const rendered = marketplaceReadme.renderMarketplaceReadme({
      sourceMarkdown: withBareLinks,
      target: "pack",
    });
    assert.deepEqual(
      marketplaceReadme.validateMarketplaceReadme(rendered, { target: "pack" }),
      [],
    );
    assert.ok(
      rendered.includes(
        "https://github.com/EricwanAR/antigravity-tether/blob/main/docs/guide.md",
      ),
    );
    assert.ok(
      rendered.includes(
        "https://github.com/EricwanAR/antigravity-tether/blob/main/guides/setup.md",
      ),
    );
    assert.ok(
      rendered.includes(
        "https://github.com/EricwanAR/antigravity-tether/blob/main/docs/faq.md",
      ),
    );
  });

  it("renders the repository README.en.md cleanly for all three targets", () => {
    const repoReadme = readFileSync(join(ROOT_DIR, "README.en.md"), "utf8");
    for (const target of ALL_TARGETS) {
      const rendered = marketplaceReadme.renderMarketplaceReadme({
        sourceMarkdown: repoReadme,
        target,
      });
      const errors = marketplaceReadme.validateMarketplaceReadme(rendered, { target });
      assert.deepEqual(
        errors,
        [],
        `Repo README.en.md failed marketplace validation for ${target}: ${errors.join("; ")}`,
      );
    }
  });

  it("validateMarketplaceReadme catches relative links, extra images, <details>, and mermaid", () => {
    const valid = marketplaceReadme.renderMarketplaceReadme({
      sourceMarkdown: FIXTURE_README,
      target: "pack",
    });

    const withRelativeMdLink = `${valid}\nSee [Local](./docs/local.md).\n`;
    assert.ok(
      marketplaceReadme
        .validateMarketplaceReadme(withRelativeMdLink, { target: "pack" })
        .some((e) => e.includes("relative link")),
    );

    const withRelativeHtmlHref = `${valid}\n<a href="../other.md">Other</a>\n`;
    assert.ok(
      marketplaceReadme
        .validateMarketplaceReadme(withRelativeHtmlHref, { target: "pack" })
        .some((e) => e.includes("relative link")),
    );

    const withBareRelativeMdLink = `${valid}\nSee [Guide](docs/guide.md).\n`;
    assert.ok(
      marketplaceReadme
        .validateMarketplaceReadme(withBareRelativeMdLink, { target: "pack" })
        .some((e) => e.includes("relative link")),
    );

    const withBareRefLink = `${valid}\nSee [More][x].\n\n[x]: guides/setup.md\n`;
    assert.ok(
      marketplaceReadme
        .validateMarketplaceReadme(withBareRefLink, { target: "pack" })
        .some((e) => e.includes("relative link")),
    );

    const withExtraImage = `${valid}\n![extra](https://example.com/extra.png)\n`;
    assert.ok(
      marketplaceReadme
        .validateMarketplaceReadme(withExtraImage, { target: "pack" })
        .some((e) => e.includes("exactly 1 image")),
    );

    const withDetails = `${valid}\n<details><summary>More</summary>Hidden</details>\n`;
    assert.ok(
      marketplaceReadme
        .validateMarketplaceReadme(withDetails, { target: "pack" })
        .some((e) => e.includes("<details>")),
    );

    const withMermaid = `${valid}\n\`\`\`mermaid\ngraph LR\n  A --> B\n\`\`\`\n`;
    assert.ok(
      marketplaceReadme
        .validateMarketplaceReadme(withMermaid, { target: "pack" })
        .some((e) => e.includes("```mermaid")),
    );

    const withOmitComment = `${valid}\n<!-- marketplace:omit-start -->\n`;
    assert.ok(
      marketplaceReadme
        .validateMarketplaceReadme(withOmitComment, { target: "pack" })
        .some((e) => e.includes("marketplace:omit")),
    );

    const emptyErrors = marketplaceReadme.validateMarketplaceReadme("   ");
    assert.ok(emptyErrors.some((e) => e.includes("empty")));
  });
});

describe("release-notes verifyPackageVersions (5 workspace packages)", () => {
  const PACKAGE_PATHS = [
    "package.json",
    "packages/shared/package.json",
    "packages/local/package.json",
    "packages/remote/package.json",
    "packages/pack/package.json",
  ] as const;

  function createTempWorkspace(versionOverrides: Partial<Record<string, string>> = {}): string {
    const dir = mkdtempSync(join(tmpdir(), "antigravity-tether-ver-"));
    for (const relPath of PACKAGE_PATHS) {
      const fullPath = join(dir, relPath);
      mkdirSync(dirname(fullPath), { recursive: true });
      const version = versionOverrides[relPath] ?? "0.4.1";
      writeFileSync(fullPath, JSON.stringify({ name: relPath, version }, null, 2), "utf8");
    }
    return dir;
  }

  it("passes when all 5 package.json files share the same version and match the tag", () => {
    const dir = createTempWorkspace();
    try {
      assert.equal(releaseNotes.verifyPackageVersions("v0.4.1", dir), "0.4.1");
      assert.equal(releaseNotes.verifyPackageVersions(null, dir), "0.4.1");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("throws when any of the 5 package.json files (including packages/pack/package.json) diverges", () => {
    for (const relPath of PACKAGE_PATHS) {
      const dir = createTempWorkspace({ [relPath]: "0.4.2" });
      try {
        assert.throws(
          () => releaseNotes.verifyPackageVersions("v0.4.1", dir),
          /Package version mismatch across workspace/,
          `Expected mismatch detection when ${relPath} diverges`,
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });
});
