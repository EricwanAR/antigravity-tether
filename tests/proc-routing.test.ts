import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { LocalTunnelWorker } from "../packages/local/src/worker/local-tunnel-worker.ts";
import { DaemonLogger } from "../packages/remote/src/worker/logger.ts";
import {
  detectRunningAgyPids,
  ProcClassifier,
} from "../packages/remote/src/worker/proc-classifier.ts";
import { RemoteProxyDaemon } from "../packages/remote/src/worker/remote-proxy-worker.ts";
import {
  DEFAULT_PROXY_DOMAINS,
  DEFAULT_REMOTE_PROXY_PORT,
  DEFAULT_TUNNEL_PORT,
  NdjsonFramer,
  PROTOCOL_VERSION,
  sendNdjson,
  validateRemotePorts,
  type DaemonToRemoteExtMessage,
} from "../packages/shared/src/index.ts";

function getPort(server: net.Server | http.Server): number {
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  return addr.port;
}

function listen(server: net.Server | http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve(getPort(server));
    });
  });
}

function closeServer(server: net.Server | http.Server): Promise<void> {
  return new Promise((resolve) => {
    try {
      server.close(() => resolve());
    } catch {
      resolve();
    }
  });
}

function sendProxyGet(proxyPort: number, targetUrl: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const u = new URL(targetUrl);
    const req = http.request(
      {
        host: "127.0.0.1",
        port: proxyPort,
        method: "GET",
        path: targetUrl,
        headers: { Host: u.host },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

/**
 * Spawns a separate Node child process (not registered as a core IDE PID) to make
 * a proxy HTTP GET request to `targetUrl`.
 */
function spawnChildProxyGet(proxyPort: number, targetUrl: string): Promise<{ status: number; body: string }> {
  const script = `
    import http from "node:http";
    const u = new URL(${JSON.stringify(targetUrl)});
    const req = http.request({
      host: "127.0.0.1",
      port: ${proxyPort},
      method: "GET",
      path: ${JSON.stringify(targetUrl)},
      headers: { Host: u.host },
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        process.stdout.write(JSON.stringify({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
      });
    });
    req.on("error", (err) => { process.stderr.write(err.message); process.exit(1); });
    req.end();
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (c: Buffer) => {
      out += c.toString("utf8");
    });
    child.stderr.on("data", (c: Buffer) => {
      err += c.toString("utf8");
    });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code !== 0) {
        reject(new Error(`Child exited ${code}: ${err}`));
        return;
      }
      resolve(JSON.parse(out) as { status: number; body: string });
    });
  });
}

function connectUdsClient(socketPath: string): Promise<{
  socket: net.Socket;
  waitFor: (predicate: (m: DaemonToRemoteExtMessage) => boolean) => Promise<DaemonToRemoteExtMessage>;
}> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    const messages: DaemonToRemoteExtMessage[] = [];
    const waiters: Array<{
      predicate: (m: DaemonToRemoteExtMessage) => boolean;
      resolve: (m: DaemonToRemoteExtMessage) => void;
      timer: ReturnType<typeof setTimeout>;
    }> = [];
    const framer = new NdjsonFramer({
      onMessage: (raw) => {
        const msg = raw as DaemonToRemoteExtMessage;
        messages.push(msg);
        for (let i = waiters.length - 1; i >= 0; i -= 1) {
          const w = waiters[i]!;
          if (w.predicate(msg)) {
            waiters.splice(i, 1);
            clearTimeout(w.timer);
            w.resolve(msg);
          }
        }
      },
    });
    socket.on("data", (c: Buffer) => framer.push(c));
    socket.once("error", reject);
    socket.once("connect", () => {
      resolve({
        socket,
        waitFor: (predicate) => {
          const existing = messages.find(predicate);
          if (existing) return Promise.resolve(existing);
          return new Promise((res, rej) => {
            const timer = setTimeout(() => rej(new Error("UDS reply timeout")), 5_000);
            waiters.push({ predicate, resolve: res, timer });
          });
        },
      });
    });
  });
}

describe("Linux /proc classification, hot switching, and domain fallback", () => {
  it("routes registered IDE PID via tunnel, child process direct when OFF, and hot-switches to tunnel with zero restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "at-proc-test-"));
    const socketPath = join(dir, "proc.sock");

    const target = http.createServer((req, res) => {
      const body = `direct-target:${req.url ?? "/"}`;
      res.writeHead(200, { "Content-Length": Buffer.byteLength(body), Connection: "close" });
      res.end(body);
    });
    const targetPort = await listen(target);

    let tunnelHits = 0;
    const localProxy = http.createServer((req, res) => {
      tunnelHits += 1;
      const body = `via-tunnel:${req.url ?? "/"}`;
      res.writeHead(200, { "Content-Length": Buffer.byteLength(body), Connection: "close" });
      res.end(body);
    });
    const localProxyPort = await listen(localProxy);

    const classifier = new ProcClassifier();
    assert.equal(classifier.getMode(), "proc", "Expected Linux /proc classifier to be active");
    // Register current test process PID as IDE core PID
    classifier.registerCorePid(process.pid);

    const daemon = new RemoteProxyDaemon({
      remoteProxyPort: 0,
      tunnelPort: 0,
      socketPath,
      classifier,
      idleTimeoutMs: 60_000,
      bootQueueTimeoutMs: 5_000,
      pingIntervalMs: 0,
      config: {
        proxyAgentTerminal: false,
        noProxy: [],
        directDomains: [],
        proxyDomains: [],
      },
    });
    const worker = new LocalTunnelWorker({
      localProxy: { host: "127.0.0.1", port: localProxyPort, type: "http" },
      pingIntervalMs: 0,
    });

    let udsSock: net.Socket | null = null;
    try {
      await daemon.start();
      const uds = await connectUdsClient(socketPath);
      udsSock = uds.socket;

      sendNdjson(uds.socket, {
        type: "HELLO",
        windowId: "win-proc",
        pid: process.pid,
        protocolVersion: PROTOCOL_VERSION,
        config: {
          proxyAgentTerminal: false,
          noProxy: [],
          directDomains: [],
          proxyDomains: [],
        },
      });
      const welcome = await uds.waitFor((m) => m.type === "WELCOME");
      assert.equal(welcome.type, "WELCOME");

      await worker.connect({
        tunnelUri: `http://127.0.0.1:${daemon.tunnelPort}`,
        tokenHex: welcome.tokenHex,
      });

      const targetUrl = `http://127.0.0.1:${targetPort}/check`;

      // 1. From current process (registered IDE core PID) -> MUST go through tunnel even with proxyAgentTerminal=false!
      const ideRes = await sendProxyGet(daemon.proxyPort, targetUrl);
      assert.equal(ideRes.status, 200);
      assert.ok(ideRes.body.startsWith("via-tunnel:"), `Expected tunnel route for IDE PID, got: ${ideRes.body}`);
      assert.equal(tunnelHits, 1);

      // 2. From spawned child process (terminal) with proxyAgentTerminal=false -> MUST go DIRECT!
      const termDirectRes = await spawnChildProxyGet(daemon.proxyPort, targetUrl);
      assert.equal(termDirectRes.status, 200);
      assert.ok(termDirectRes.body.startsWith("direct-target:"), `Expected direct route for terminal, got: ${termDirectRes.body}`);
      assert.equal(tunnelHits, 1);

      // 3. Hot switch via UDS IPC UPDATE_CONFIG { proxyAgentTerminal: true } (ZERO restart!)
      sendNdjson(uds.socket, {
        type: "UPDATE_CONFIG",
        requestId: "hot-toggle-1",
        config: { proxyAgentTerminal: true },
      });
      const updated = await uds.waitFor((m) => m.type === "STATUS_UPDATE" && m.requestId === "hot-toggle-1");
      assert.equal(updated.type, "STATUS_UPDATE");
      assert.equal(updated.status.proxyAgentTerminal, true);

      // 4. Repeat from spawned child process -> MUST now go THROUGH TUNNEL!
      const termProxyRes = await spawnChildProxyGet(daemon.proxyPort, targetUrl);
      assert.equal(termProxyRes.status, 200);
      assert.ok(termProxyRes.body.startsWith("via-tunnel:"), `Expected tunnel route after hot toggle, got: ${termProxyRes.body}`);
      assert.equal(tunnelHits, 2);

      // Wait briefly for close listeners to settle and verify stats counters
      await new Promise((r) => setTimeout(r, 30));
      const snap = daemon.getStatusSnapshot();
      assert.equal(snap.classifierMode, "proc");
      assert.equal(snap.traffic.ideAgyProxy.totalConnections, 1);
      assert.ok(snap.traffic.ideAgyProxy.bytesUp > 0 && snap.traffic.ideAgyProxy.bytesDown > 0);
      assert.equal(snap.traffic.terminalDirect.totalConnections, 1);
      assert.ok(snap.traffic.terminalDirect.bytesUp > 0 && snap.traffic.terminalDirect.bytesDown > 0);
      assert.equal(snap.traffic.terminalProxy.totalConnections, 1);
      assert.ok(snap.traffic.terminalProxy.bytesUp > 0 && snap.traffic.terminalProxy.bytesDown > 0);
    } finally {
      worker.shutdown();
      udsSock?.destroy();
      await daemon.shutdown("test-done");
      await Promise.all([closeServer(target), closeServer(localProxy)]);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back to domain-whitelist routing when /proc is unavailable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "at-fallback-test-"));
    const socketPath = join(dir, "fallback.sock");

    const localProxy = http.createServer((req, res) => {
      const body = `tunnel-domain:${req.url ?? ""}`;
      res.writeHead(200, { "Content-Length": Buffer.byteLength(body), Connection: "close" });
      res.end(body);
    });
    const localProxyPort = await listen(localProxy);

    const target = http.createServer((req, res) => {
      const body = `direct-domain:${req.url ?? ""}`;
      res.writeHead(200, { "Content-Length": Buffer.byteLength(body), Connection: "close" });
      res.end(body);
    });
    const targetPort = await listen(target);

    const fallbackClassifier = new ProcClassifier({ forceUnavailable: true });
    assert.equal(fallbackClassifier.getMode(), "domain-fallback");

    const daemon = new RemoteProxyDaemon({
      remoteProxyPort: 0,
      tunnelPort: 0,
      socketPath,
      classifier: fallbackClassifier,
      idleTimeoutMs: 60_000,
      bootQueueTimeoutMs: 5_000,
      pingIntervalMs: 0,
      config: {
        proxyAgentTerminal: false,
        noProxy: [],
        directDomains: ["bypass.googleapis.com"],
        proxyDomains: ["*.googleapis.com", "open-vsx.org"],
      },
    });
    const worker = new LocalTunnelWorker({
      localProxy: { host: "127.0.0.1", port: localProxyPort, type: "http" },
      pingIntervalMs: 0,
    });

    try {
      await daemon.start();
      assert.equal(daemon.getStatusSnapshot().classifierMode, "domain-fallback");
      const tokenHex = daemon.issueFreshAuthToken();
      await worker.connect({
        tunnelUri: `http://127.0.0.1:${daemon.tunnelPort}`,
        tokenHex,
      });

      // Googleapis domain -> tunnel
      const r1 = await sendProxyGet(daemon.proxyPort, "http://daily-cloudcode-pa.googleapis.com/v1");
      assert.equal(r1.status, 200);
      assert.ok(r1.body.startsWith("tunnel-domain:"));

      // Open VSX domain -> tunnel
      const r2 = await sendProxyGet(daemon.proxyPort, "http://open-vsx.org/api");
      assert.equal(r2.status, 200);
      assert.ok(r2.body.startsWith("tunnel-domain:"));

      // Non-listed domain (127.0.0.1 target) -> direct
      const r3 = await sendProxyGet(daemon.proxyPort, `http://127.0.0.1:${targetPort}/plain`);
      assert.equal(r3.status, 200);
      assert.ok(r3.body.startsWith("direct-domain:"));

      // directDomains override takes precedence over proxyDomains wildcard
      const { resolveProxyRoute } = await import("../packages/remote/src/worker/http-proxy.ts");
      const decision = resolveProxyRoute("bypass.googleapis.com", null, daemon.getStatusSnapshot().config);
      assert.equal(decision.route, "direct");
    } finally {
      worker.shutdown();
      await daemon.shutdown("test-done");
      await Promise.all([closeServer(localProxy), closeServer(target)]);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles symlinked .gemini/agy/serverRoot, cmdline argv[0] fallback, and anchor-bounded shell-ancestor checks", () => {
    const root = mkdtempSync(join(tmpdir(), "at-proc-symlink-"));
    try {
      const procRoot = join(root, "proc");
      const homeDir = join(root, "home");
      const persistedDir = join(root, "persisted");
      const realGemini = join(persistedDir, ".gemini");
      const realGeminiBin = join(realGemini, "bin");
      const realAgy = join(realGeminiBin, "agy-real");
      const realServerRoot = join(persistedDir, "ide-server");
      const realServerBin = join(realServerRoot, "bin");
      const realServerNode = join(realServerBin, "node");
      const realLangServer = join(realServerBin, "language_server");
      const linkedServerRoot = join(homeDir, ".ide-server");

      mkdirSync(join(procRoot, "net"), { recursive: true });
      mkdirSync(homeDir, { recursive: true });
      mkdirSync(realGeminiBin, { recursive: true });
      mkdirSync(realServerBin, { recursive: true });

      writeFileSync(join(procRoot, "net", "tcp"), "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n");
      writeFileSync(realAgy, "");
      writeFileSync(join(realServerRoot, "product.json"), JSON.stringify({ ideVersion: "2.6.0" }));
      writeFileSync(realServerNode, "");
      writeFileSync(realLangServer, "");

      // Symlinks mimicking Docker /root/.gemini -> /persisted/.gemini & symlinked agy binary & serverRoot
      symlinkSync(realGemini, join(homeDir, ".gemini"));
      symlinkSync(realAgy, join(realGeminiBin, "agy"));
      symlinkSync(realServerRoot, linkedServerRoot);

      const writeMockProc = (pid: number, comm: string, ppid: number, exe: string, cmdline?: string): void => {
        const pidDir = join(procRoot, String(pid));
        mkdirSync(join(pidDir, "fd"), { recursive: true });
        writeFileSync(join(pidDir, "stat"), `${pid} (${comm}) S ${ppid} 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 0 0 0\n`);
        symlinkSync(exe, join(pidDir, "exe"));
        if (cmdline !== undefined) {
          writeFileSync(join(pidDir, "cmdline"), cmdline);
        }
      };

      // Remote-SSH tree: sshd (100) -> sh (101) -> node Remote Server (102, anchor.ppid) -> node ExtHost (103, anchor.pid) -> language_server (104)
      writeMockProc(100, "sshd", 1, "/usr/sbin/sshd");
      writeMockProc(101, "sh", 100, "/bin/sh");
      writeMockProc(102, "node", 101, realServerNode);
      writeMockProc(103, "node", 102, realServerNode);
      writeMockProc(104, "language_server", 103, realLangServer);

      // Terminal tree: Remote Server (102) -> ptyHost (105) -> bash (106) -> curl/node (107 using server binary under shell!)
      writeMockProc(105, "node", 102, realServerNode);
      writeMockProc(106, "bash", 105, "/bin/bash");
      writeMockProc(107, "node", 106, realServerNode);

      // agy via realpath exe (201)
      writeMockProc(201, "agy", 103, realAgy);
      // agy via cmdline argv[0] fallback where exe points to wrapper /usr/bin/env (202)
      writeMockProc(202, "env", 103, "/usr/bin/env", `${join(homeDir, ".gemini", "bin", "agy")}\0--serve\0`);

      // detectRunningAgyPids picks up BOTH realpath-symlinked agy and cmdline argv[0] wrapper
      const agyPids = detectRunningAgyPids({ procRoot, homeDir, platform: "linux" });
      assert.deepEqual(agyPids, [201, 202]);

      const classifier = new ProcClassifier({ procRoot, homeDir, platform: "linux" });
      // Register anchor using symlinked server path
      classifier.registerAnchor({
        windowId: "win-mock",
        pid: 103,
        ppid: 102,
        execPath: join(linkedServerRoot, "bin", "node"),
      });

      const diag = classifier.getDiagnosticInfo();
      const trackedSet = new Set(diag.trackedCorePids.map((p) => p.pid));
      assert.ok(trackedSet.has(102), "Remote Server anchor.ppid should be tracked");
      assert.ok(trackedSet.has(103), "ExtHost anchor.pid should be tracked");
      assert.ok(trackedSet.has(104), "language_server under sshd->sh->RemoteServer->ExtHost MUST be tracked (not excluded by sh above anchor!)");
      assert.ok(trackedSet.has(201), "agy via realpath symlink MUST be tracked");
      assert.ok(trackedSet.has(202), "agy via cmdline argv[0] fallback MUST be tracked");
      assert.equal(trackedSet.has(106), false, "bash shell must NOT be tracked");
      assert.equal(trackedSet.has(107), false, "process under ptyHost->bash MUST be excluded as terminal");

      // Verify diagnostic info exposes canonical .gemini realpath and both serverRoot dirs
      assert.ok(diag.geminiDirs.includes(realGemini), "geminiDirs should include canonical realpath");
      assert.ok(diag.serverRootDirs.includes(realServerRoot), "serverRootDirs should include canonical realpath");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("gates traffic STATUS_UPDATE broadcasts behind SUBSCRIBE_STATS and includes classifier diagnostics", async () => {
    const dir = mkdtempSync(join(tmpdir(), "at-substats-test-"));
    const socketPath = join(dir, "substats.sock");

    const target = http.createServer((req, res) => {
      const body = `stats-ok:${req.url ?? "/"}`;
      res.writeHead(200, { "Content-Length": Buffer.byteLength(body), Connection: "close" });
      res.end(body);
    });
    const targetPort = await listen(target);

    // Isolate homeDir from real host ~/.gemini processes during diagnostics checks
    const classifier = new ProcClassifier({ forceUnavailable: false, homeDir: dir });
    const daemon = new RemoteProxyDaemon({
      remoteProxyPort: 0,
      tunnelPort: 0,
      socketPath,
      classifier,
      idleTimeoutMs: 60_000,
      bootQueueTimeoutMs: 5_000,
      pingIntervalMs: 0,
      config: {
        proxyAgentTerminal: false,
        noProxy: [],
        directDomains: ["127.0.0.1"],
        proxyDomains: [],
      },
    });

    let udsSock: net.Socket | null = null;
    try {
      await daemon.start();

      // Track ALL STATUS_UPDATE messages received on the UDS socket
      const socket = net.createConnection(socketPath);
      udsSock = socket;
      const statusUpdates: DaemonToRemoteExtMessage[] = [];
      const allMessages: DaemonToRemoteExtMessage[] = [];
      const framer = new NdjsonFramer({
        onMessage: (raw) => {
          const msg = raw as DaemonToRemoteExtMessage;
          allMessages.push(msg);
          if (msg.type === "STATUS_UPDATE") {
            statusUpdates.push(msg);
          }
        },
      });
      socket.on("data", (c: Buffer) => framer.push(c));
      await new Promise<void>((resolve, reject) => {
        socket.once("connect", resolve);
        socket.once("error", reject);
      });

      sendNdjson(socket, {
        type: "HELLO",
        windowId: "win-stats",
        pid: process.pid,
        protocolVersion: PROTOCOL_VERSION,
      });
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(statusUpdates.length, 0, "No traffic STATUS_UPDATE before subscribing");

      // 1. Traffic while UNSUBSCRIBED -> ZERO STATUS_UPDATE broadcasts!
      await sendProxyGet(daemon.proxyPort, `http://127.0.0.1:${targetPort}/unsub-1`);
      await new Promise((r) => setTimeout(r, 320));
      assert.equal(statusUpdates.length, 0, "Traffic must NOT emit STATUS_UPDATE when unsubscribed");

      // 2. Subscribe -> immediate STATUS_UPDATE + live update on traffic
      sendNdjson(socket, {
        type: "SUBSCRIBE_STATS",
        windowId: "win-stats",
        enabled: true,
      });
      await new Promise((r) => setTimeout(r, 60));
      const afterSubCount = statusUpdates.length;
      assert.ok(afterSubCount >= 1, "SUBSCRIBE_STATS enabled=true must emit immediate STATUS_UPDATE");

      await sendProxyGet(daemon.proxyPort, `http://127.0.0.1:${targetPort}/sub-1`);
      await new Promise((r) => setTimeout(r, 320));
      assert.ok(statusUpdates.length > afterSubCount, "Traffic must emit STATUS_UPDATE while subscribed");

      // 3. Unsubscribe -> traffic stops emitting STATUS_UPDATE
      sendNdjson(socket, {
        type: "SUBSCRIBE_STATS",
        windowId: "win-stats",
        enabled: false,
      });
      await new Promise((r) => setTimeout(r, 40));
      const afterUnsubCount = statusUpdates.length;
      await sendProxyGet(daemon.proxyPort, `http://127.0.0.1:${targetPort}/unsub-2`);
      await new Promise((r) => setTimeout(r, 320));
      assert.equal(statusUpdates.length, afterUnsubCount, "Traffic must NOT emit STATUS_UPDATE after unsubscribing");

      // 4. RUN_DIAGNOSTICS includes tracked core PIDs and .gemini path details
      sendNdjson(socket, { type: "RUN_DIAGNOSTICS", requestId: "diag-1" });
      await new Promise((r) => setTimeout(r, 60));
      const diagReply = allMessages.find(
        (m) => m.type === "DIAGNOSTICS_RESULT" && m.requestId === "diag-1",
      );
      assert.ok(diagReply && diagReply.type === "DIAGNOSTICS_RESULT");
      const procCheck = diagReply.result.checks.find((c) => c.id === "procClassifier");
      assert.ok(procCheck, "Expected procClassifier check in diagnostics");
      assert.ok(procCheck.detail.includes("gemini=["), `Expected gemini path details, got: ${procCheck.detail}`);
      assert.ok(procCheck.detail.includes("core PID(s):"), `Expected core PID summary, got: ${procCheck.detail}`);
      assert.ok(
        classifier.getDiagnosticInfo().trackedCorePids.some((e) => e.pid === process.pid),
        `Expected registered window PID ${process.pid} to be tracked in classifier diagnostics`,
      );
    } finally {
      udsSock?.destroy();
      await daemon.shutdown("test-done");
      await closeServer(target);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ships exact 12 Google/Antigravity DEFAULT_PROXY_DOMAINS and default ports 17890/17891", () => {
    assert.equal(DEFAULT_REMOTE_PROXY_PORT, 17890);
    assert.equal(DEFAULT_TUNNEL_PORT, 17891);
    assert.equal(DEFAULT_PROXY_DOMAINS.length, 12);
    for (const required of [
      "*.googleapis.com",
      "*.google.com",
      "*.googleusercontent.com",
      "*.gstatic.com",
      "antigravity.google",
      "*.antigravity.google",
      "*.gvt1.com",
      "*.gvt2.com",
      "*.pki.goog",
      "googleapis.com",
      "google.com",
      "antigravity-cli-auto-updater-974169037036.us-central1.run.app",
    ]) {
      assert.ok(DEFAULT_PROXY_DOMAINS.includes(required), `Missing ${required}`);
    }
    assert.equal(DEFAULT_PROXY_DOMAINS.includes("open-vsx.org"), false);
    assert.equal(DEFAULT_PROXY_DOMAINS.includes("*.open-vsx.org"), false);
    assert.equal(DEFAULT_PROXY_DOMAINS.includes("*.run.app"), false);
  });

  it("hot-switches routingMode auto <-> domain (domain-manual) and global proxy without restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "at-domain-mode-"));
    const socketPath = join(dir, "domain.sock");

    const target = http.createServer((req, res) => {
      const body = `direct:${req.url ?? "/"}`;
      res.writeHead(200, { "Content-Length": Buffer.byteLength(body), Connection: "close" });
      res.end(body);
    });
    const targetPort = await listen(target);

    const localProxy = http.createServer((req, res) => {
      const body = `tunnel:${req.url ?? "/"}`;
      res.writeHead(200, { "Content-Length": Buffer.byteLength(body), Connection: "close" });
      res.end(body);
    });
    const localProxyPort = await listen(localProxy);

    const classifier = new ProcClassifier();
    assert.equal(classifier.getMode(), "proc");
    classifier.registerCorePid(process.pid);

    const daemon = new RemoteProxyDaemon({
      remoteProxyPort: 0,
      tunnelPort: 0,
      socketPath,
      classifier,
      idleTimeoutMs: 60_000,
      bootQueueTimeoutMs: 5_000,
      pingIntervalMs: 0,
      config: {
        routingMode: "auto",
        proxyAgentTerminal: false,
        noProxy: [],
        directDomains: ["direct.override.test"],
        proxyDomains: ["proxied.domain.test"],
      },
    });
    const worker = new LocalTunnelWorker({
      localProxy: { host: "127.0.0.1", port: localProxyPort, type: "http" },
      pingIntervalMs: 0,
    });

    let udsSock: net.Socket | null = null;
    try {
      await daemon.start();
      const uds = await connectUdsClient(socketPath);
      udsSock = uds.socket;

      sendNdjson(uds.socket, {
        type: "HELLO",
        windowId: "win-domain",
        pid: process.pid,
        protocolVersion: PROTOCOL_VERSION,
        config: {
          routingMode: "auto",
          proxyAgentTerminal: false,
          noProxy: [],
          directDomains: ["direct.override.test"],
          proxyDomains: ["proxied.domain.test"],
        },
      });
      const welcome = await uds.waitFor((m) => m.type === "WELCOME");
      assert.equal(welcome.type, "WELCOME");
      await worker.connect({
        tunnelUri: `http://127.0.0.1:${daemon.tunnelPort}`,
        tokenHex: welcome.tokenHex,
      });

      const targetUrl = `http://127.0.0.1:${targetPort}/check`;

      // 1. Auto (/proc) mode: registered IDE PID goes through tunnel
      const rAuto = await sendProxyGet(daemon.proxyPort, targetUrl);
      assert.ok(rAuto.body.startsWith("tunnel:"));

      // 2. Switch to manual domain mode -> skips /proc, classifierMode === "domain-manual"
      sendNdjson(uds.socket, {
        type: "UPDATE_CONFIG",
        requestId: "mode-domain",
        config: { routingMode: "domain" },
      });
      const u1 = await uds.waitFor((m) => m.type === "STATUS_UPDATE" && m.requestId === "mode-domain");
      assert.equal(u1.type, "STATUS_UPDATE");
      assert.equal(u1.status.classifierMode, "domain-manual");
      assert.equal(u1.status.routingMode, "domain");

      // Unmatched domain from registered IDE PID now goes DIRECT!
      const rUnmatchedDirect = await sendProxyGet(daemon.proxyPort, targetUrl);
      assert.ok(rUnmatchedDirect.body.startsWith("direct:"), `Expected direct in domain-manual, got ${rUnmatchedDirect.body}`);

      // Matched proxyDomains goes through TUNNEL!
      const rMatchedTunnel = await sendProxyGet(daemon.proxyPort, "http://proxied.domain.test/a");
      assert.ok(rMatchedTunnel.body.startsWith("tunnel:"), `Expected tunnel for proxyDomains, got ${rMatchedTunnel.body}`);

      // 3. Toggle proxyAgentTerminal=true (Global Proxy in domain mode) -> unmatched goes through TUNNEL
      sendNdjson(uds.socket, {
        type: "UPDATE_CONFIG",
        requestId: "mode-global",
        config: { proxyAgentTerminal: true },
      });
      await uds.waitFor((m) => m.type === "STATUS_UPDATE" && m.requestId === "mode-global");

      const rGlobalTunnel = await sendProxyGet(daemon.proxyPort, targetUrl);
      assert.ok(rGlobalTunnel.body.startsWith("tunnel:"), `Expected tunnel with global proxy ON, got ${rGlobalTunnel.body}`);

      // directDomains still wins over Global Proxy
      const { resolveProxyRoute } = await import("../packages/remote/src/worker/http-proxy.ts");
      assert.equal(resolveProxyRoute("direct.override.test", null, daemon.getStatusSnapshot().config).route, "direct");

      // 4. Switch back to auto -> /proc resumes!
      sendNdjson(uds.socket, {
        type: "UPDATE_CONFIG",
        requestId: "mode-auto-back",
        config: { routingMode: "auto", proxyAgentTerminal: false },
      });
      const u3 = await uds.waitFor((m) => m.type === "STATUS_UPDATE" && m.requestId === "mode-auto-back");
      assert.equal(u3.type, "STATUS_UPDATE");
      assert.equal(u3.status.classifierMode, "proc");

      const rAutoBack = await sendProxyGet(daemon.proxyPort, targetUrl);
      assert.ok(rAutoBack.body.startsWith("tunnel:"), `Expected tunnel after returning to auto /proc, got ${rAutoBack.body}`);
    } finally {
      worker.shutdown();
      udsSock?.destroy();
      await daemon.shutdown("test-done");
      await Promise.all([closeServer(target), closeServer(localProxy)]);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("persists 0600 rotating daemon logs, streams LOG over UDS, and hot-toggles debug route logging", async () => {
    const dir = mkdtempSync(join(tmpdir(), "at-log-test-"));
    const socketPath = join(dir, "log.sock");
    const logFilePath = join(dir, "daemon.log");

    // 1. Direct DaemonLogger rotation + 0600 permissions + ring buffer check
    const directLogger = new DaemonLogger({
      logFilePath: join(dir, "rotate.log"),
      level: "info",
      maxBytes: 1024,
      maxRecentEntries: 5,
    });
    for (let i = 0; i < 20; i += 1) {
      directLogger.debug(`ignored-debug-${i}`);
      directLogger.info(`entry-${i}-${"x".repeat(80)}`);
    }
    directLogger.flushSync();
    const rotPath = join(dir, "rotate.log");
    const rotBackupPath = `${rotPath}.1`;
    assert.equal(statSync(rotPath).mode & 0o777, 0o600);
    assert.equal(statSync(rotBackupPath).mode & 0o777, 0o600);
    assert.equal(directLogger.getRecentLogs().length, 5);
    assert.ok(directLogger.getRecentLogs().every((e) => e.level === "info"));
    directLogger.closeSync();

    // 2. Daemon integration: UDS LOG streaming, GET_STATUS recentLogs, RUN_DIAGNOSTICS remoteLogFile, hot debug toggle
    const target = http.createServer((req, res) => {
      const body = `ok:${req.url ?? "/"}`;
      res.writeHead(200, { "Content-Length": Buffer.byteLength(body), Connection: "close" });
      res.end(body);
    });
    const targetPort = await listen(target);

    const daemon = new RemoteProxyDaemon({
      remoteProxyPort: 0,
      tunnelPort: 0,
      socketPath,
      logFilePath,
      logMaxBytes: 16 * 1024,
      idleTimeoutMs: 60_000,
      bootQueueTimeoutMs: 5_000,
      pingIntervalMs: 0,
      config: {
        logLevel: "info",
        proxyAgentTerminal: false,
        noProxy: [],
        directDomains: ["127.0.0.1"],
        proxyDomains: [],
      },
    });

    let udsSock: net.Socket | null = null;
    try {
      await daemon.start();
      const socket = net.createConnection(socketPath);
      udsSock = socket;
      const logEvents: Array<Extract<DaemonToRemoteExtMessage, { type: "LOG" }>> = [];
      const allMsgs: DaemonToRemoteExtMessage[] = [];
      const framer = new NdjsonFramer({
        onMessage: (raw) => {
          const m = raw as DaemonToRemoteExtMessage;
          allMsgs.push(m);
          if (m.type === "LOG") {
            logEvents.push(m);
          }
        },
      });
      socket.on("data", (c: Buffer) => framer.push(c));
      await new Promise<void>((resolve, reject) => {
        socket.once("connect", resolve);
        socket.once("error", reject);
      });

      sendNdjson(socket, {
        type: "HELLO",
        windowId: "win-log",
        pid: process.pid,
        protocolVersion: PROTOCOL_VERSION,
      });
      await new Promise((r) => setTimeout(r, 40));

      assert.equal(statSync(logFilePath).mode & 0o777, 0o600);

      // At info level: per-request debug route decision logs MUST NOT be emitted
      await sendProxyGet(daemon.proxyPort, `http://127.0.0.1:${targetPort}/info-req`);
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(logEvents.some((e) => e.level === "debug"), false);

      // Hot-switch logLevel -> "debug"
      sendNdjson(socket, {
        type: "UPDATE_CONFIG",
        requestId: "log-debug",
        config: { logLevel: "debug" },
      });
      await new Promise((r) => setTimeout(r, 40));

      await sendProxyGet(daemon.proxyPort, `http://127.0.0.1:${targetPort}/debug-req`);
      await new Promise((r) => setTimeout(r, 50));
      assert.ok(
        logEvents.some((e) => e.level === "debug" && e.message.includes("127.0.0.1")),
        "Expected debug route decision LOG event after hot-switching logLevel=debug",
      );

      // GET_STATUS returns recentLogs & logFilePath
      sendNdjson(socket, { type: "GET_STATUS", requestId: "status-logs" });
      await new Promise((r) => setTimeout(r, 40));
      const statusMsg = allMsgs.find((m) => m.type === "STATUS_UPDATE" && m.requestId === "status-logs");
      assert.ok(statusMsg && statusMsg.type === "STATUS_UPDATE");
      assert.equal(statusMsg.status.logFilePath, logFilePath);
      assert.equal(statusMsg.status.logLevel, "debug");
      assert.ok(Array.isArray(statusMsg.status.recentLogs) && statusMsg.status.recentLogs.length > 0);

      // RUN_DIAGNOSTICS includes remoteLogFile check
      sendNdjson(socket, { type: "RUN_DIAGNOSTICS", requestId: "diag-log" });
      await new Promise((r) => setTimeout(r, 40));
      const diagMsg = allMsgs.find((m) => m.type === "DIAGNOSTICS_RESULT" && m.requestId === "diag-log");
      assert.ok(diagMsg && diagMsg.type === "DIAGNOSTICS_RESULT");
      const logCheck = diagMsg.result.checks.find((c) => c.id === "remoteLogFile");
      assert.ok(logCheck, "Expected remoteLogFile check in diagnostics");
      assert.ok(logCheck.detail.includes(logFilePath));
    } finally {
      udsSock?.destroy();
      await daemon.shutdown("test-done");
      await closeServer(target);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("M5, M6, L2 & L3: fast miss refresh, indeterminate /proc fallback, validateRemotePorts, and real log health diagnostics", async () => {
    // L2: validateRemotePorts
    assert.equal(validateRemotePorts(17890, 17891), null);
    assert.ok(validateRemotePorts(17890, 17890) !== null);
    assert.ok(validateRemotePorts(0, 17891) !== null);
    assert.ok(validateRemotePorts(17890, 65536) !== null);
    assert.ok(validateRemotePorts(1023, 17891) !== null);

    // M5: newly added PID appearing immediately (< 200ms) after initial refresh is caught on first miss
    const root = mkdtempSync(join(tmpdir(), "at-m56-"));
    const dir = mkdtempSync(join(tmpdir(), "at-l3-"));
    const socketPath = join(dir, "l3.sock");
    try {
      const procRoot = join(root, "proc");
      const homeDir = join(root, "home");
      const geminiBin = join(homeDir, ".gemini", "bin");
      mkdirSync(join(procRoot, "net"), { recursive: true });
      mkdirSync(geminiBin, { recursive: true });
      const agyBin = join(geminiBin, "agy");
      writeFileSync(agyBin, "");

      // Start with empty /proc/net/tcp
      writeFileSync(
        join(procRoot, "net", "tcp"),
        "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n" +
          "   0: 0100007F:9C40 0100007F:45E2 01 00000000:00000000 00:00000000 00000000     0        0 77777 1 00000000 20 0 0 10 -1\n",
      );

      const classifier = new ProcClassifier({
        procRoot,
        homeDir,
        platform: "linux",
        tableSnapshotTtlMs: 0,
      });
      // Initial refresh (no agy PID yet)
      classifier.refreshCorePids();

      // M6: socket inode 77777 exists in tcp table, but NO process owns fd -> indeterminate lookup returns null
      const unknownClass = classifier.classifyConnection({
        remoteAddress: "127.0.0.1",
        remotePort: 40000,
        localAddress: "127.0.0.1",
        localPort: 17890,
      });
      assert.ok(unknownClass === "terminal" || unknownClass === null);

      // Spawn mock agy process 50ms later (< 200ms blind spot!) holding socket:[77777]
      const pidDir = join(procRoot, "555");
      mkdirSync(join(pidDir, "fd"), { recursive: true });
      writeFileSync(join(pidDir, "stat"), "555 (agy) S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 0 0 0\n");
      symlinkSync(agyBin, join(pidDir, "exe"));
      symlinkSync("socket:[77777]", join(pidDir, "fd", "3"));

      await new Promise((r) => setTimeout(r, 30));
      const detectedClass = classifier.classifyConnection({
        remoteAddress: "127.0.0.1",
        remotePort: 40000,
        localAddress: "127.0.0.1",
        localPort: 17890,
      });
      assert.equal(detectedClass, "ide-agy", "Expected freshly spawned agy PID to be detected immediately on cache miss");

      // M6: vanished inode (not present in tcp table at all) returns null (indeterminate)
      const vanished = classifier.classifyConnection({
        remoteAddress: "127.0.0.1",
        remotePort: 54321,
        localAddress: "127.0.0.1",
        localPort: 17890,
      });
      assert.equal(vanished, null, "Vanished inode must return null so caller falls back to domain rules");

      // L3: DaemonLogger write failure (logFilePath points to a directory!) surfaces non-pass in runDiagnostics()
      const badLogPath = join(dir, "not-a-file");
      mkdirSync(badLogPath, { recursive: true });
      const daemon = new RemoteProxyDaemon({
        remoteProxyPort: 0,
        tunnelPort: 0,
        socketPath,
        logFilePath: badLogPath,
        idleTimeoutMs: 60_000,
        pingIntervalMs: 0,
      });
      try {
        await daemon.start();
        const diag = daemon.runDiagnostics();
        const logCheck = diag.checks.find((c) => c.id === "remoteLogFile");
        assert.ok(logCheck, "Expected remoteLogFile check");
        assert.notEqual(logCheck.status, "pass", `Expected warn/fail on unwritable log file, got: ${logCheck.status}`);
      } finally {
        await daemon.shutdown("l3-done");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("v0.2.0: async DaemonLogger handles burst writes, 0600 rotation, and flushSync durability", async () => {
    const dir = mkdtempSync(join(tmpdir(), "at-async-log-"));
    try {
      const { readFileSync } = await import("node:fs");
      const logPath = join(dir, "burst.log");
      const logger = new DaemonLogger({
        logFilePath: logPath,
        level: "info",
        maxBytes: 2048,
        maxRecentEntries: 20,
      });

      for (let i = 0; i < 60; i += 1) {
        logger.info(`burst-line-${i}-${"y".repeat(60)}`);
      }
      logger.error("final-crash-line");
      logger.flushSync();
      logger.closeSync();

      assert.equal(statSync(logPath).mode & 0o777, 0o600);
      assert.equal(statSync(`${logPath}.1`).mode & 0o777, 0o600);
      const tail = readFileSync(logPath, "utf8");
      assert.ok(tail.includes("final-crash-line"), "flushSync must persist final line immediately");
      assert.ok(logger.getHealthInfo().lastWriteError === null);
      assert.ok(logger.getHealthInfo().lastRotateError === null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
