import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import Module from "node:module";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { ensureRemoteDaemon } from "../packages/remote/src/early-bind.ts";
import { resolveProxyRoute } from "../packages/remote/src/worker/http-proxy.ts";
import {
  CMD_DISABLE_AND_CLEANUP,
  CMD_LOCAL_GET_STATUS,
  CMD_LOCAL_NOTIFY_REMOTE_STATE,
  CMD_OPEN_PANEL,
  CMD_RESOLVE_PROXY_SCOPE_CONFLICT,
  CMD_RUN_DIAGNOSTICS,
  DEFAULT_CONFIG,
  DEFAULT_NO_PROXY,
  getDaemonSocketPath,
  NdjsonFramer,
  sendNdjson,
  type DaemonToRemoteExtMessage,
  type FullDiagnosticsReport,
  type RemoteRuntimeConfig,
} from "../packages/shared/src/index.ts";
import {
  allocFreePort,
  createRemoteExtensionHarness,
  isPortOpen,
  waitUntil,
} from "./helpers/remote-ext-harness.ts";

function connectUds(socketPath: string): Promise<{
  socket: net.Socket;
  waitFor: (
    pred: (m: DaemonToRemoteExtMessage) => boolean,
    ms?: number,
  ) => Promise<DaemonToRemoteExtMessage>;
}> {
  return new Promise((resolveConn, rejectConn) => {
    const socket = net.createConnection(socketPath);
    const messages: DaemonToRemoteExtMessage[] = [];
    const waiters: Array<{
      pred: (m: DaemonToRemoteExtMessage) => boolean;
      resolve: (m: DaemonToRemoteExtMessage) => void;
      timer: ReturnType<typeof setTimeout>;
    }> = [];
    const framer = new NdjsonFramer({
      onMessage: (raw) => {
        const msg = raw as DaemonToRemoteExtMessage;
        messages.push(msg);
        for (let i = waiters.length - 1; i >= 0; i -= 1) {
          const w = waiters[i]!;
          if (w.pred(msg)) {
            waiters.splice(i, 1);
            clearTimeout(w.timer);
            w.resolve(msg);
          }
        }
      },
    });
    socket.on("data", (c: Buffer) => framer.push(c));
    socket.once("error", rejectConn);
    socket.once("connect", () => {
      resolveConn({
        socket,
        waitFor: (pred, ms = 5_000) => {
          const existing = messages.find(pred);
          if (existing) return Promise.resolve(existing);
          return new Promise((res, rej) => {
            const timer = setTimeout(() => rej(new Error("UDS timeout")), ms);
            waiters.push({ pred, resolve: res, timer });
          });
        },
      });
    });
  });
}

async function stopRemoteHarnessDaemon(
  env: ReturnType<typeof createRemoteExtensionHarness>,
  proxyPort: number,
): Promise<void> {
  if (!(await isPortOpen(proxyPort))) {
    return;
  }
  const disable = env.commands.get(CMD_DISABLE_AND_CLEANUP);
  if (disable) {
    await (disable() as Promise<void>);
  }
  if (await waitUntil(async () => !(await isPortOpen(proxyPort)), 3_000)) {
    return;
  }
  // Fallback: directly send SHUTDOWN over the managed UDS socket if disable ran before UDS attached
  const uid = typeof process.getuid === "function" ? process.getuid() : 1000;
  const sockPath = getDaemonSocketPath(uid, proxyPort);
  try {
    const client = await connectUds(sockPath);
    sendNdjson(client.socket, { type: "SHUTDOWN", reason: "test-cleanup" });
    client.socket.end();
    client.socket.destroy();
  } catch {
    // Ignore if socket already gone
  }
  await waitUntil(async () => !(await isPortOpen(proxyPort)), 3_000);
}

describe("VS Code (google.google-antigravity) compatibility — Host version detection", () => {
  it("produces no ideVersionTooOld warning on VS Code product.json, and warns on old Antigravity IDE product.json", async () => {
    // 1a. VS Code host product.json (1.151.1) -> NO ideVersionTooOld warning
    const vscodeAppRoot = mkdtempSync(join(tmpdir(), "at-vscode-host-"));
    const p1 = await allocFreePort();
    const t1 = await allocFreePort();
    writeFileSync(
      join(vscodeAppRoot, "product.json"),
      JSON.stringify({
        nameShort: "Code",
        nameLong: "Visual Studio Code",
        applicationName: "code",
        version: "1.151.1",
      }),
      "utf8",
    );
    const vscodeEnv = createRemoteExtensionHarness(
      {
        "antigravityTether.remoteProxyPort": p1,
        "antigravityTether.tunnelPort": t1,
        "antigravityTether.autoConfigureHttpProxy": false,
      },
      { tmpDir: vscodeAppRoot },
    );
    try {
      vscodeEnv.activate();
      assert.equal(
        await waitUntil(
          async () => (await isPortOpen(p1)) && vscodeEnv.connectTunnelCalls.length >= 1,
          5_000,
        ),
        true,
      );
      assert.equal(
        vscodeEnv.warnings.some((w) => /older than|recommended minimum|低于推荐/i.test(w)),
        false,
        `Expected zero ideVersionTooOld warnings for VS Code host, got: ${JSON.stringify(vscodeEnv.warnings)}`,
      );
      await stopRemoteHarnessDaemon(vscodeEnv, p1);
      assert.equal(await isPortOpen(p1), false);
    } finally {
      await stopRemoteHarnessDaemon(vscodeEnv, p1);
      vscodeEnv.cleanup();
      rmSync(vscodeAppRoot, { recursive: true, force: true });
    }

    // 1b. Antigravity IDE product.json (2.4.0 < 2.6.0) -> DOES produce ideVersionTooOld warning
    const agyAppRoot = mkdtempSync(join(tmpdir(), "at-agy-old-host-"));
    const p2 = await allocFreePort();
    const t2 = await allocFreePort();
    writeFileSync(
      join(agyAppRoot, "product.json"),
      JSON.stringify({ ideVersion: "2.4.0" }),
      "utf8",
    );
    const agyEnv = createRemoteExtensionHarness(
      {
        "antigravityTether.remoteProxyPort": p2,
        "antigravityTether.tunnelPort": t2,
        "antigravityTether.autoConfigureHttpProxy": false,
      },
      { tmpDir: agyAppRoot },
    );
    try {
      agyEnv.activate();
      assert.equal(
        await waitUntil(
          async () =>
            (await isPortOpen(p2)) &&
            agyEnv.connectTunnelCalls.length >= 1 &&
            agyEnv.warnings.some((w) => /2\.4\.0.*2\.6\.0/i.test(w)),
          5_000,
        ),
        true,
        `Expected ideVersionTooOld warning for Antigravity IDE 2.4.0, got: ${JSON.stringify(agyEnv.warnings)}`,
      );
      await stopRemoteHarnessDaemon(agyEnv, p2);
      assert.equal(await isPortOpen(p2), false);
    } finally {
      await stopRemoteHarnessDaemon(agyEnv, p2);
      agyEnv.cleanup();
      rmSync(agyAppRoot, { recursive: true, force: true });
    }
  });
});

describe("VS Code compatibility — http.useLocalProxyConfiguration conflict fuse & resolution", () => {
  it("cold-start conflict fuse pauses safely without starting daemon or writing http.proxy and reports diagnostics", async () => {
    const proxyPort = await allocFreePort();
    const tunnelPort = await allocFreePort();
    const env = createRemoteExtensionHarness({
      "antigravityTether.remoteProxyPort": proxyPort,
      "antigravityTether.tunnelPort": tunnelPort,
      "antigravityTether.autoConfigureHttpProxy": true,
      "http.useLocalProxyConfiguration": true,
    });

    try {
      env.activate();
      assert.equal(
        await waitUntil(
          () =>
            env.warnings.some((w) => w.includes("http.useLocalProxyConfiguration")) &&
            env.notifyRemoteStateCalls.some(
              (c) =>
                c["conflictReason"] === "useLocalProxyConfiguration" &&
                c["tunnelState"] === "disconnected",
            ),
        ),
        true,
        "Expected conflict warning toast and notifyRemoteState conflict payload",
      );

      assert.equal(await isPortOpen(proxyPort), false, "Daemon proxy port must not bind under conflict");
      assert.equal(env.globalCfg["http.proxy"], undefined, "http.proxy must stay untouched");
      assert.equal(env.globalCfg["http.noProxy"], undefined, "http.noProxy must stay untouched");
      assert.equal(env.connectTunnelCalls.length, 0, "Tunnel must not connect under conflict");

      const diagCmd = env.commands.get(CMD_RUN_DIAGNOSTICS);
      assert.ok(diagCmd, "Expected runDiagnostics command");
      const report = (await diagCmd()) as FullDiagnosticsReport;
      const checks = report.remoteDiagnostics?.checks ?? [];
      const scopeCheck = checks.find((c) => c.id === "proxyScopeConflict");
      const daemonCheck = checks.find((c) => c.id === "remoteDaemon");
      const httpProxyCheck = checks.find((c) => c.id === "httpProxySetting");

      assert.equal(scopeCheck?.status, "fail");
      assert.equal(daemonCheck?.status, "skip");
      assert.equal(httpProxyCheck?.status, "skip");
    } finally {
      await stopRemoteHarnessDaemon(env, proxyPort);
      env.cleanup();
    }
  });

  it("one-click resolveProxyScopeConflict disables useLocalProxyConfiguration, starts daemon, configures http.proxy, and connects tunnel", async () => {
    const proxyPort = await allocFreePort();
    const tunnelPort = await allocFreePort();
    const env = createRemoteExtensionHarness({
      "antigravityTether.remoteProxyPort": proxyPort,
      "antigravityTether.tunnelPort": tunnelPort,
      "antigravityTether.autoConfigureHttpProxy": true,
      "http.useLocalProxyConfiguration": true,
    });

    try {
      env.activate();
      assert.equal(
        await waitUntil(() =>
          env.notifyRemoteStateCalls.some(
            (c) => c["conflictReason"] === "useLocalProxyConfiguration",
          ),
        ),
        true,
      );

      // Verify panel bridge exposes onResolveProxyScopeConflict and conflictReason state
      env.commands.get(CMD_OPEN_PANEL)?.();
      const bridge = env.getPanelBridge();
      assert.ok(bridge, "Expected panel bridge to be created");
      assert.equal(
        typeof bridge.onResolveProxyScopeConflict,
        "function",
        "Panel bridge must expose onResolveProxyScopeConflict",
      );
      const preState = bridge.getState?.() as { conflictReason?: unknown } | undefined;
      assert.equal(preState?.conflictReason, "useLocalProxyConfiguration");

      const resolveCmd = env.commands.get(CMD_RESOLVE_PROXY_SCOPE_CONFLICT);
      assert.ok(resolveCmd, "Expected resolveProxyScopeConflict command");
      await (resolveCmd() as Promise<void>);

      assert.equal(env.globalCfg["http.useLocalProxyConfiguration"], false);
      assert.equal(
        await waitUntil(async () => {
          const latestNotify = env.notifyRemoteStateCalls[env.notifyRemoteStateCalls.length - 1];
          return (
            (await isPortOpen(proxyPort)) &&
            env.globalCfg["http.proxy"] === `http://127.0.0.1:${proxyPort}` &&
            env.connectTunnelCalls.length >= 1 &&
            latestNotify?.["conflictReason"] === null
          );
        }, 5_000),
        true,
        "Expected daemon started, http.proxy configured, tunnel connected, and conflictReason cleared",
      );

      await stopRemoteHarnessDaemon(env, proxyPort);
    } finally {
      await stopRemoteHarnessDaemon(env, proxyPort);
      env.cleanup();
    }
  });

  it("runtime transition false -> true stops daemon without touching http.proxy, and disableAndCleanup skips http.proxy write when globalRemoteValue is undefined", async () => {
    const proxyPort = await allocFreePort();
    const tunnelPort = await allocFreePort();
    let trackWrites = false;
    const httpUpdatesAfterConflict: Array<{ key: string; val: unknown }> = [];

    const env = createRemoteExtensionHarness(
      {
        "antigravityTether.remoteProxyPort": proxyPort,
        "antigravityTether.tunnelPort": tunnelPort,
        "antigravityTether.autoConfigureHttpProxy": true,
        "http.useLocalProxyConfiguration": false,
      },
      {
        hooks: {
          onConfigUpdate: (fullKey, val) => {
            if (trackWrites && (fullKey === "http.proxy" || fullKey === "http.noProxy")) {
              httpUpdatesAfterConflict.push({ key: fullKey, val });
            }
          },
        },
      },
    );

    try {
      env.activate();
      assert.equal(
        await waitUntil(
          async () =>
            (await isPortOpen(proxyPort)) &&
            env.globalCfg["http.proxy"] === `http://127.0.0.1:${proxyPort}` &&
            Array.isArray(env.globalCfg["http.noProxy"]) &&
            env.connectTunnelCalls.length >= 1,
          5_000,
        ),
        true,
        "Expected active daemon and configured Machine http.proxy/http.noProxy",
      );

      trackWrites = true;
      env.globalCfg["http.useLocalProxyConfiguration"] = true;
      env.fireConfigChange("http.useLocalProxyConfiguration");

      assert.equal(
        await waitUntil(async () => {
          const latest = env.notifyRemoteStateCalls[env.notifyRemoteStateCalls.length - 1];
          return (
            !(await isPortOpen(proxyPort)) &&
            latest?.["conflictReason"] === "useLocalProxyConfiguration" &&
            latest?.["tunnelState"] === "disconnected"
          );
        }, 5_000),
        true,
        "Expected daemon to stop and conflictReason to activate on false -> true transition",
      );

      assert.equal(
        httpUpdatesAfterConflict.length,
        0,
        "Conflict pause must not write http.proxy or http.noProxy",
      );
      assert.equal(env.globalCfg["http.proxy"], `http://127.0.0.1:${proxyPort}`);

      // Trigger disableAndCleanup while useLocalProxyConfiguration === true and globalRemoteValue === undefined
      const disableCmd = env.commands.get(CMD_DISABLE_AND_CLEANUP);
      assert.ok(disableCmd);
      await (disableCmd() as Promise<void>);

      assert.equal(
        httpUpdatesAfterConflict.filter((u) => u.key === "http.proxy").length,
        0,
        "disableAndCleanup must NOT call httpCfg.update('proxy', ...) while useLocalProxyConfiguration is true and globalRemoteValue is undefined",
      );
      assert.equal(
        httpUpdatesAfterConflict.filter((u) => u.key === "http.noProxy").length,
        0,
        "disableAndCleanup must NOT call httpCfg.update('noProxy', ...) while useLocalProxyConfiguration is true and globalRemoteValue is undefined",
      );
      assert.ok(
        env.globalStateMap.get("antigravityTether.savedMachineSettings.v2"),
        "Saved Machine settings backup must be retained when http restore is skipped",
      );
    } finally {
      await stopRemoteHarnessDaemon(env, proxyPort);
      env.cleanup();
    }
  });

  it("manual mode bypass (autoConfigureHttpProxy: false + useLocalProxyConfiguration: true) runs normally and reports warn in diagnostics", async () => {
    const proxyPort = await allocFreePort();
    const tunnelPort = await allocFreePort();
    const env = createRemoteExtensionHarness({
      "antigravityTether.remoteProxyPort": proxyPort,
      "antigravityTether.tunnelPort": tunnelPort,
      "antigravityTether.autoConfigureHttpProxy": false,
      "http.useLocalProxyConfiguration": true,
    });

    try {
      env.activate();
      assert.equal(
        await waitUntil(
          async () => (await isPortOpen(proxyPort)) && env.connectTunnelCalls.length >= 1,
          5_000,
        ),
        true,
        "Expected daemon to start and tunnel to connect in manual mode",
      );

      assert.equal(env.globalCfg["http.proxy"], undefined, "http.proxy must remain untouched");
      assert.equal(env.globalCfg["http.noProxy"], undefined, "http.noProxy must remain untouched");
      assert.equal(
        env.notifyRemoteStateCalls.every((c) => c["conflictReason"] === null),
        true,
        "conflictReason must remain null in manual mode",
      );

      const diagCmd = env.commands.get(CMD_RUN_DIAGNOSTICS);
      assert.ok(diagCmd);
      const report = (await diagCmd()) as FullDiagnosticsReport;
      const scopeCheck = report.remoteDiagnostics?.checks.find(
        (c) => c.id === "proxyScopeConflict",
      );
      assert.equal(scopeCheck?.status, "warn");

      await stopRemoteHarnessDaemon(env, proxyPort);
    } finally {
      await stopRemoteHarnessDaemon(env, proxyPort);
      env.cleanup();
    }
  });

  it("unblocks conflicted state when switching autoConfigureHttpProxy from true to false", async () => {
    const proxyPort = await allocFreePort();
    const tunnelPort = await allocFreePort();
    const env = createRemoteExtensionHarness({
      "antigravityTether.remoteProxyPort": proxyPort,
      "antigravityTether.tunnelPort": tunnelPort,
      "antigravityTether.autoConfigureHttpProxy": true,
      "http.useLocalProxyConfiguration": true,
    });

    try {
      env.activate();
      assert.equal(
        await waitUntil(() =>
          env.notifyRemoteStateCalls.some(
            (c) => c["conflictReason"] === "useLocalProxyConfiguration",
          ),
        ),
        true,
      );
      assert.equal(await isPortOpen(proxyPort), false);

      env.globalCfg["antigravityTether.autoConfigureHttpProxy"] = false;
      env.fireConfigChange("antigravityTether.autoConfigureHttpProxy");

      assert.equal(
        await waitUntil(async () => {
          const latest = env.notifyRemoteStateCalls[env.notifyRemoteStateCalls.length - 1];
          return (
            (await isPortOpen(proxyPort)) &&
            env.connectTunnelCalls.length >= 1 &&
            latest?.["conflictReason"] === null
          );
        }, 5_000),
        true,
        "Expected daemon to start and conflictReason to clear when switching to manual mode",
      );
      assert.equal(env.globalCfg["http.proxy"], undefined, "http.proxy must stay undefined");

      await stopRemoteHarnessDaemon(env, proxyPort);
    } finally {
      await stopRemoteHarnessDaemon(env, proxyPort);
      env.cleanup();
    }
  });

  it('reports httpProxySupport check with status "warn" when http.proxySupport is "off"', async () => {
    const proxyPort = await allocFreePort();
    const tunnelPort = await allocFreePort();
    const env = createRemoteExtensionHarness({
      "antigravityTether.remoteProxyPort": proxyPort,
      "antigravityTether.tunnelPort": tunnelPort,
      "antigravityTether.autoConfigureHttpProxy": false,
      "http.proxySupport": "off",
    });

    try {
      env.activate();
      assert.equal(
        await waitUntil(
          async () => (await isPortOpen(proxyPort)) && env.connectTunnelCalls.length >= 1,
          5_000,
        ),
        true,
      );

      const diagCmd = env.commands.get(CMD_RUN_DIAGNOSTICS);
      assert.ok(diagCmd);
      const report = (await diagCmd()) as FullDiagnosticsReport;
      const supportCheck = report.remoteDiagnostics?.checks.find(
        (c) => c.id === "httpProxySupport",
      );
      assert.ok(supportCheck, "Expected httpProxySupport diagnostic check");
      assert.equal(supportCheck.status, "warn");

      await stopRemoteHarnessDaemon(env, proxyPort);
      assert.equal(await isPortOpen(proxyPort), false);
    } finally {
      await stopRemoteHarnessDaemon(env, proxyPort);
      env.cleanup();
    }
  });
});

describe("VS Code compatibility — Worker env sanitization, updater routing, and local status bar", () => {
  it("early-bind.ts strips inherited proxy env vars from forked daemon", async () => {
    const envKeys = [
      "HTTP_PROXY",
      "http_proxy",
      "HTTPS_PROXY",
      "https_proxy",
      "ALL_PROXY",
      "all_proxy",
      "NO_PROXY",
      "no_proxy",
    ] as const;
    const savedEnv = new Map<string, string | undefined>();
    for (const key of envKeys) {
      savedEnv.set(key, process.env[key]);
    }

    const dir = mkdtempSync(join(tmpdir(), "at-env-strip-"));
    const socketPath = join(dir, "daemon.sock");
    const proxyPort = await allocFreePort();
    const tunnelPort = await allocFreePort();
    let udsClient: Awaited<ReturnType<typeof connectUds>> | null = null;
    let daemonPid: number | undefined;

    try {
      process.env["HTTP_PROXY"] = "http://127.0.0.1:9999";
      process.env["HTTPS_PROXY"] = "http://127.0.0.1:9999";
      process.env["ALL_PROXY"] = "socks5://127.0.0.1:9999";
      process.env["NO_PROXY"] = "localhost,example.com";

      const workerScriptPath = new URL(
        "../packages/remote/src/worker/remote-proxy-worker.ts",
        import.meta.url,
      ).pathname;

      const bootResult = await ensureRemoteDaemon({
        remoteProxyPort: proxyPort,
        tunnelPort,
        socketPath,
        workerScriptPath,
        idleTimeoutMs: 30_000,
        pingIntervalMs: 0,
      });
      daemonPid = bootResult.daemonPid;
      assert.equal(bootResult.coldStart, true);

      udsClient = await connectUds(socketPath);
      sendNdjson(udsClient.socket, {
        type: "RUN_DIAGNOSTICS",
        requestId: "diag-env-strip",
      });
      const reply = await udsClient.waitFor(
        (m) => m.type === "DIAGNOSTICS_RESULT" && m.requestId === "diag-env-strip",
      );
      assert.equal(reply.type, "DIAGNOSTICS_RESULT");
      assert.equal(
        reply.result.envProxyConfigured,
        false,
        "Forked remote daemon must not inherit HTTP_PROXY/HTTPS_PROXY/ALL_PROXY/NO_PROXY",
      );
      assert.equal(reply.result.httpProxySetting, null);

      sendNdjson(udsClient.socket, { type: "SHUTDOWN", reason: "test-cleanup" });
      udsClient.socket.end();
      await waitUntil(async () => !(await isPortOpen(proxyPort)), 4_000);
    } finally {
      udsClient?.socket.destroy();
      if (daemonPid !== undefined && (await isPortOpen(proxyPort))) {
        try {
          process.kill(daemonPid, "SIGTERM");
        } catch {
          // Process already exited
        }
        await waitUntil(async () => !(await isPortOpen(proxyPort)), 3_000);
      }
      for (const [key, prev] of savedEnv) {
        if (prev === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = prev;
        }
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("domain mode routes Antigravity CLI auto-updater host to tunnel while keeping unrelated run.app and open-vsx.org direct", () => {
    const cfg: RemoteRuntimeConfig = {
      remoteProxyPort: DEFAULT_CONFIG.remoteProxyPort,
      tunnelPort: DEFAULT_CONFIG.tunnelPort,
      proxyAgentTerminal: false,
      routingMode: "domain",
      logLevel: "info",
      remoteIdleTimeoutMinutes: DEFAULT_CONFIG.remoteIdleTimeoutMinutes,
      bootQueueTimeoutMs: DEFAULT_CONFIG.bootQueueTimeoutMs,
      autoConfigureHttpProxy: true,
      directDomains: [...DEFAULT_CONFIG.directDomains],
      proxyDomains: [...DEFAULT_CONFIG.proxyDomains],
      noProxy: [...DEFAULT_NO_PROXY],
    };

    const updaterDecision = resolveProxyRoute(
      "antigravity-cli-auto-updater-974169037036.us-central1.run.app",
      null,
      cfg,
    );
    assert.equal(updaterDecision.route, "tunnel");
    assert.equal(updaterDecision.bucket, "ideAgyProxy");
    assert.equal(updaterDecision.isCoreIde, true);

    const unrelatedRunApp = resolveProxyRoute("custom-app.run.app", null, cfg);
    assert.equal(unrelatedRunApp.route, "direct");

    const openVsx = resolveProxyRoute("open-vsx.org", null, cfg);
    assert.equal(openVsx.route, "direct");
  });

  it("local extension skips version warning on VS Code product.json and renders proxy conflict warning status bar + trusted hover command", async () => {
    const appRootDir = mkdtempSync(join(tmpdir(), "at-local-vscode-"));
    writeFileSync(
      join(appRootDir, "product.json"),
      JSON.stringify({
        nameShort: "Code",
        nameLong: "Visual Studio Code",
        applicationName: "code",
        version: "1.151.1",
      }),
      "utf8",
    );

    const req = Module.createRequire(import.meta.url);
    const localExtPath = resolve("packages/local/dist/extension.js");
    delete req.cache[req.resolve(localExtPath)];

    const configStore: Record<string, unknown> = {
      "antigravityTether.localProxyType": "direct",
      "antigravityTether.localProxyHost": "127.0.0.1",
      "antigravityTether.localProxyPort": 7890,
    };
    const commands = new Map<string, (...args: unknown[]) => unknown>();
    const warnings: string[] = [];
    const statusBarState: {
      text: string;
      tooltip: { value: string; isTrusted?: { enabledCommands?: string[] } | boolean } | undefined;
      backgroundColor: { id?: string } | undefined;
      visible: boolean;
    } = {
      text: "",
      tooltip: undefined,
      backgroundColor: undefined,
      visible: false,
    };

    const m = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = m._load;
    m._load = function (request: string, parent: unknown, isMain: boolean): unknown {
      if (request === "vscode") {
        return {
          env: {
            language: "en",
            appRoot: appRootDir,
            remoteName: "ssh-remote",
          },
          StatusBarAlignment: { Left: 1, Right: 2 },
          ConfigurationTarget: { Global: 1 },
          ThemeColor: class ThemeColor {
            id: string;
            constructor(id: string) {
              this.id = id;
            }
          },
          MarkdownString: class MarkdownString {
            value: string;
            isTrusted: unknown;
            constructor(value: string) {
              this.value = value;
            }
          },
          extensions: {
            getExtension: () => ({ id: "ericwanar.antigravity-tether-remote" }),
          },
          window: {
            createOutputChannel: () => ({
              info() {},
              warn() {},
              error() {},
              debug() {},
              show() {},
              dispose() {},
            }),
            createStatusBarItem: () => ({
              name: "",
              command: "",
              get text() {
                return statusBarState.text;
              },
              set text(v: string) {
                statusBarState.text = v;
              },
              get tooltip() {
                return statusBarState.tooltip;
              },
              set tooltip(
                v:
                  | { value: string; isTrusted?: { enabledCommands?: string[] } | boolean }
                  | undefined,
              ) {
                statusBarState.tooltip = v;
              },
              get backgroundColor() {
                return statusBarState.backgroundColor;
              },
              set backgroundColor(v: { id?: string } | undefined) {
                statusBarState.backgroundColor = v;
              },
              show() {
                statusBarState.visible = true;
              },
              hide() {
                statusBarState.visible = false;
              },
              dispose() {},
            }),
            showWarningMessage: async (msg: unknown) => {
              warnings.push(String(msg));
              return undefined;
            },
            showInformationMessage: async () => undefined,
          },
          workspace: {
            getConfiguration: (section?: string) => ({
              get<T>(key: string, def?: T): T {
                const full = section ? `${section}.${key}` : key;
                return (full in configStore ? configStore[full] : def) as T;
              },
              async update(key: string, val: unknown): Promise<void> {
                const full = section ? `${section}.${key}` : key;
                configStore[full] = val;
              },
            }),
            onDidChangeConfiguration: () => ({ dispose() {} }),
          },
          commands: {
            registerCommand: (id: string, cb: (...args: unknown[]) => unknown) => {
              commands.set(id, cb);
              return { dispose() {} };
            },
            executeCommand: async () => undefined,
            getCommands: async () => [CMD_OPEN_PANEL],
          },
        };
      }
      return origLoad.call(this, request, parent, isMain);
    };

    interface LocalLoadedExtension {
      activate(ctx: { subscriptions: Array<{ dispose(): void }> }): void;
      deactivate(): void;
    }
    let loaded: LocalLoadedExtension | null = null;
    const subscriptions: Array<{ dispose(): void }> = [];

    try {
      const modLoaded = req(localExtPath) as LocalLoadedExtension;
      loaded = modLoaded;
      modLoaded.activate({ subscriptions });

      // Ensure worker IPC is initialized before shutdown so deactivate() exits cleanly
      const getStatusCmd = commands.get(CMD_LOCAL_GET_STATUS);
      assert.ok(getStatusCmd, "Expected CMD_LOCAL_GET_STATUS command");
      await getStatusCmd();

      assert.equal(
        warnings.length,
        0,
        `Expected zero version warnings on VS Code 1.151.1 host, got: ${JSON.stringify(warnings)}`,
      );

      const notifyCmd = commands.get(CMD_LOCAL_NOTIFY_REMOTE_STATE);
      assert.ok(notifyCmd, "Expected CMD_LOCAL_NOTIFY_REMOTE_STATE command");
      notifyCmd({
        conflictReason: "useLocalProxyConfiguration",
        disabled: false,
        tunnelState: "disconnected",
        tunnelRttMs: null,
        proxyAgentTerminal: false,
        role: null,
      });

      assert.equal(statusBarState.visible, true);
      assert.match(statusBarState.text, /Agy Tether:.*proxy conflict/i);
      assert.equal(statusBarState.backgroundColor?.id, "statusBarItem.warningBackground");
      assert.ok(
        statusBarState.tooltip?.value.includes(`command:${CMD_RESOLVE_PROXY_SCOPE_CONFLICT}`),
        `Expected tooltip to include command:${CMD_RESOLVE_PROXY_SCOPE_CONFLICT}, got: ${statusBarState.tooltip?.value}`,
      );
      const trusted = statusBarState.tooltip?.isTrusted;
      assert.ok(
        typeof trusted === "object" &&
          trusted !== null &&
          Array.isArray(trusted.enabledCommands) &&
          trusted.enabledCommands.includes(CMD_RESOLVE_PROXY_SCOPE_CONFLICT),
        `Expected tooltip.isTrusted.enabledCommands to include ${CMD_RESOLVE_PROXY_SCOPE_CONFLICT}`,
      );
    } finally {
      for (const sub of subscriptions) {
        sub.dispose();
      }
      loaded?.deactivate();
      m._load = origLoad;
      rmSync(appRootDir, { recursive: true, force: true });
    }
  });
});
