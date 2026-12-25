import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { LocalTunnelWorker } from "../packages/local/src/worker/local-tunnel-worker.ts";
import { ProcClassifier } from "../packages/remote/src/worker/proc-classifier.ts";
import { RemoteProxyDaemon } from "../packages/remote/src/worker/remote-proxy-worker.ts";
import {
  NdjsonFramer,
  PROTOCOL_VERSION,
  sendNdjson,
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
});
