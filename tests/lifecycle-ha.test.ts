import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { LocalTunnelWorker } from "../packages/local/src/worker/local-tunnel-worker.ts";
import { ensureRemoteDaemon } from "../packages/remote/src/early-bind.ts";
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

async function startTargetAndLocalHttpProxy() {
  const target = http.createServer((req, res) => {
    const body = `ok:${req.url ?? "/"}`;
    res.writeHead(200, { "Content-Length": Buffer.byteLength(body), Connection: "close" });
    res.end(body);
  });
  const targetPort = await listen(target);

  const localProxy = http.createServer((req, res) => {
    const u = new URL(req.url ?? "");
    const ureq = http.request(
      {
        hostname: u.hostname,
        port: Number(u.port || 80),
        path: `${u.pathname}${u.search}`,
        method: req.method,
        headers: req.headers,
      },
      (ures) => {
        res.writeHead(ures.statusCode ?? 502, ures.headers);
        ures.pipe(res);
      },
    );
    ureq.on("error", (err) => {
      if (!res.headersSent) res.writeHead(502);
      res.end(err.message);
    });
    req.pipe(ureq);
  });
  const localProxyPort = await listen(localProxy);

  return {
    targetPort,
    localProxyPort,
    close: async () => {
      await Promise.all([closeServer(target), closeServer(localProxy)]);
    },
  };
}

function sendProxyGet(proxyPort: number, targetPort: number, path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: proxyPort,
        method: "GET",
        path: `http://127.0.0.1:${targetPort}${path}`,
        headers: { Host: `127.0.0.1:${targetPort}` },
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

function connectUdsClient(socketPath: string): Promise<{
  socket: net.Socket;
  messages: DaemonToRemoteExtMessage[];
  waitFor: (predicate: (m: DaemonToRemoteExtMessage) => boolean, timeoutMs?: number) => Promise<DaemonToRemoteExtMessage>;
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
        messages,
        waitFor: (predicate, timeoutMs = 5_000) => {
          const existing = messages.find(predicate);
          if (existing) {
            return Promise.resolve(existing);
          }
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              const idx = waiters.findIndex((w) => w.resolve === res);
              if (idx !== -1) waiters.splice(idx, 1);
              rej(new Error(`Timed out waiting for daemon IPC message after ${timeoutMs}ms`));
            }, timeoutMs);
            waiters.push({ predicate, resolve: res, timer });
          });
        },
      });
    });
  });
}

async function allocateFreePort(): Promise<number> {
  const srv = net.createServer();
  const port = await listen(srv);
  await closeServer(srv);
  return port;
}

describe("lifecycle, FD handover, boot queue, HA failover, and idle auto-exit", () => {
  it("transfers listening FD and early buffered connections via SCM_RIGHTS with zero drops", async () => {
    const dir = mkdtempSync(join(tmpdir(), "at-scm-test-"));
    const socketPath = join(dir, "daemon.sock");
    const infra = await startTargetAndLocalHttpProxy();
    const proxyPort = await allocateFreePort();
    const tunnelPort = await allocateFreePort();

    let udsClientSocket: net.Socket | null = null;
    const worker = new LocalTunnelWorker({
      localProxy: { host: "127.0.0.1", port: infra.localProxyPort, type: "http" },
      pingIntervalMs: 0,
    });

    try {
      const workerScriptPath = new URL(
        "../packages/remote/src/worker/remote-proxy-worker.ts",
        import.meta.url,
      ).pathname;

      // Kick off 0-await synchronous early bind + fork (do NOT await yet!)
      const bootPromise = ensureRemoteDaemon({
        remoteProxyPort: proxyPort,
        tunnelPort,
        socketPath,
        workerScriptPath,
        idleTimeoutMs: 60_000,
        bootQueueTimeoutMs: 8_000,
        pingIntervalMs: 0,
        config: {
          proxyAgentTerminal: true,
          noProxy: [],
          directDomains: [],
          proxyDomains: ["*"],
        },
      });

      // Immediately blast 10 concurrent proxy requests BEFORE handover completes!
      const earlyRequests = Array.from({ length: 10 }, (_, idx) =>
        sendProxyGet(proxyPort, infra.targetPort, `/early-${idx}`),
      );

      const bootResult = await bootPromise;
      assert.equal(bootResult.coldStart, true);
      assert.ok(existsSync(socketPath));
      // Verify 0600 permissions on Unix socket
      const mode = statSync(socketPath).mode & 0o777;
      assert.equal(mode, 0o600);

      // Connect window over UDS, obtain token, bring tunnel up so held early requests flush
      const client = await connectUdsClient(socketPath);
      udsClientSocket = client.socket;
      sendNdjson(client.socket, {
        type: "HELLO",
        windowId: "win-scm",
        pid: process.pid,
        protocolVersion: PROTOCOL_VERSION,
        config: {
          proxyAgentTerminal: true,
          noProxy: [],
          directDomains: [],
          proxyDomains: ["*"],
        },
      });
      const welcome = await client.waitFor((m) => m.type === "WELCOME");
      assert.equal(welcome.type, "WELCOME");
      assert.equal(welcome.role, "leader");

      await worker.connect({
        tunnelUri: `http://127.0.0.1:${tunnelPort}`,
        tokenHex: welcome.tokenHex,
      });

      const results = await Promise.all(earlyRequests);
      for (let i = 0; i < results.length; i += 1) {
        assert.equal(results[i]?.status, 200, `Early request ${i} failed`);
        assert.equal(results[i]?.body, `ok:/early-${i}`);
      }

      // Cleanly shut down forked daemon
      sendNdjson(client.socket, { type: "SHUTDOWN", reason: "test-complete" });
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(existsSync(socketPath), false);
    } finally {
      worker.shutdown();
      udsClientSocket?.destroy();
      await infra.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("holds requests in Boot Hold Queue until tunnel connects and returns 503 on timeout", async () => {
    const dir = mkdtempSync(join(tmpdir(), "at-bootq-test-"));
    const socketPath = join(dir, "daemon.sock");
    const infra = await startTargetAndLocalHttpProxy();
    const classifier = new ProcClassifier({ forceUnavailable: true });
    const daemon = new RemoteProxyDaemon({
      remoteProxyPort: 0,
      tunnelPort: 0,
      socketPath,
      classifier,
      idleTimeoutMs: 60_000,
      bootQueueTimeoutMs: 180,
      pingIntervalMs: 0,
      config: {
        proxyAgentTerminal: true,
        noProxy: [],
        directDomains: [],
        proxyDomains: ["*"],
      },
    });
    const worker = new LocalTunnelWorker({
      localProxy: { host: "127.0.0.1", port: infra.localProxyPort, type: "http" },
      pingIntervalMs: 0,
    });

    try {
      await daemon.start();

      // 1. Timeout case: tunnel never connects -> clean 503
      const timeoutRes = await sendProxyGet(daemon.proxyPort, infra.targetPort, "/will-timeout");
      assert.equal(timeoutRes.status, 503);

      // 2. Hold-and-flush case: increase timeout, send 3 requests, bring tunnel up after 60ms
      daemon.updateConfig({ bootQueueTimeoutMs: 3_000 });
      const held = [
        sendProxyGet(daemon.proxyPort, infra.targetPort, "/held-1"),
        sendProxyGet(daemon.proxyPort, infra.targetPort, "/held-2"),
        sendProxyGet(daemon.proxyPort, infra.targetPort, "/held-3"),
      ];

      await new Promise((r) => setTimeout(r, 60));
      assert.equal(daemon.getStatusSnapshot().queuedBootRequests, 3);

      const tokenHex = daemon.issueFreshAuthToken();
      await worker.connect({
        tunnelUri: `http://127.0.0.1:${daemon.tunnelPort}`,
        tokenHex,
      });

      const heldResults = await Promise.all(held);
      assert.deepEqual(
        heldResults.map((r) => [r.status, r.body]),
        [
          [200, "ok:/held-1"],
          [200, "ok:/held-2"],
          [200, "ok:/held-3"],
        ],
      );
      assert.equal(daemon.getStatusSnapshot().queuedBootRequests, 0);
    } finally {
      worker.shutdown();
      await daemon.shutdown("test-done");
      await infra.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("performs millisecond Leader -> Standby failover with fresh token and zero request drops", async () => {
    const dir = mkdtempSync(join(tmpdir(), "at-failover-test-"));
    const socketPath = join(dir, "daemon.sock");
    const infra = await startTargetAndLocalHttpProxy();
    const classifier = new ProcClassifier({ forceUnavailable: true });
    const daemon = new RemoteProxyDaemon({
      remoteProxyPort: 0,
      tunnelPort: 0,
      socketPath,
      classifier,
      idleTimeoutMs: 60_000,
      bootQueueTimeoutMs: 5_000,
      pingIntervalMs: 0,
      config: {
        proxyAgentTerminal: true,
        noProxy: [],
        directDomains: [],
        proxyDomains: ["*"],
      },
    });
    const workerA = new LocalTunnelWorker({
      localProxy: { host: "127.0.0.1", port: infra.localProxyPort, type: "http" },
      pingIntervalMs: 0,
    });
    const workerB = new LocalTunnelWorker({
      localProxy: { host: "127.0.0.1", port: infra.localProxyPort, type: "http" },
      pingIntervalMs: 0,
    });

    try {
      await daemon.start();

      // Window A connects as Leader
      const winA = await connectUdsClient(socketPath);
      sendNdjson(winA.socket, {
        type: "HELLO",
        windowId: "win-A",
        pid: process.pid,
        protocolVersion: PROTOCOL_VERSION,
      });
      const welcomeA = await winA.waitFor((m) => m.type === "WELCOME");
      assert.equal(welcomeA.type, "WELCOME");
      assert.equal(welcomeA.role, "leader");

      await workerA.connect({
        tunnelUri: `http://127.0.0.1:${daemon.tunnelPort}`,
        tokenHex: welcomeA.tokenHex,
      });

      const resA = await sendProxyGet(daemon.proxyPort, infra.targetPort, "/from-A");
      assert.equal(resA.status, 200);
      assert.equal(resA.body, "ok:/from-A");

      // Window B connects as Standby
      const winB = await connectUdsClient(socketPath);
      sendNdjson(winB.socket, {
        type: "HELLO",
        windowId: "win-B",
        pid: process.pid,
        protocolVersion: PROTOCOL_VERSION,
      });
      const welcomeB = await winB.waitFor((m) => m.type === "WELCOME");
      assert.equal(welcomeB.type, "WELCOME");
      assert.equal(welcomeB.role, "standby");

      // Abruptly disconnect Window A + drop its tunnel while firing new requests!
      const failoverStart = Date.now();
      const promoPromise = winB.waitFor(
        (m) => m.type === "ROLE_ASSIGNED" && m.role === "leader" && typeof m.tokenHex === "string",
      );
      workerA.shutdown();
      winA.socket.destroy();

      const inFlight = [
        sendProxyGet(daemon.proxyPort, infra.targetPort, "/during-failover-1"),
        sendProxyGet(daemon.proxyPort, infra.targetPort, "/during-failover-2"),
      ];

      const promo = await promoPromise;
      const failoverMs = Date.now() - failoverStart;
      assert.equal(promo.type, "ROLE_ASSIGNED");
      assert.ok(promo.tokenHex && promo.tokenHex !== welcomeA.tokenHex, "Expected fresh token on promotion");
      assert.ok(failoverMs < 500, `Expected fast failover, took ${failoverMs}ms`);

      await workerB.connect({
        tunnelUri: `http://127.0.0.1:${daemon.tunnelPort}`,
        tokenHex: promo.tokenHex,
      });

      const results = await Promise.all(inFlight);
      assert.deepEqual(
        results.map((r) => [r.status, r.body]),
        [
          [200, "ok:/during-failover-1"],
          [200, "ok:/during-failover-2"],
        ],
      );

      winB.socket.destroy();
    } finally {
      workerA.shutdown();
      workerB.shutdown();
      await daemon.shutdown("test-done");
      await infra.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("auto-exits on idle timeout and removes Unix socket file cleanly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "at-idle-test-"));
    const socketPath = join(dir, "idle.sock");
    let exitCode: number | null = null;
    let exitReason = "";

    const daemon = new RemoteProxyDaemon({
      remoteProxyPort: 0,
      tunnelPort: 0,
      socketPath,
      idleTimeoutMs: 250,
      pingIntervalMs: 0,
      onExit: (code, reason) => {
        exitCode = code;
        exitReason = reason;
      },
    });

    try {
      await daemon.start();
      assert.equal(existsSync(socketPath), true);

      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Daemon did not idle-exit")), 2_000);
        daemon.once("shutdown", () => {
          clearTimeout(timer);
          resolve();
        });
      });

      assert.equal(exitCode, 0);
      assert.equal(exitReason, "idle-timeout");
      assert.equal(existsSync(socketPath), false);
    } finally {
      await daemon.shutdown("cleanup");
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces standby grace rule: holds IDE/agy requests and fails fast on non-IDE requests", async () => {
    const dir = mkdtempSync(join(tmpdir(), "at-grace-test-"));
    const socketPath = join(dir, "grace.sock");
    const infra = await startTargetAndLocalHttpProxy();
    const classifier = new ProcClassifier({ forceUnavailable: true });
    const daemon = new RemoteProxyDaemon({
      remoteProxyPort: 0,
      tunnelPort: 0,
      socketPath,
      classifier,
      idleTimeoutMs: 60_000,
      standbyGraceMs: 80,
      bootQueueTimeoutMs: 2_000,
      pingIntervalMs: 0,
      config: {
        proxyAgentTerminal: true,
        noProxy: [],
        directDomains: [],
        proxyDomains: ["ide-only.example.com"],
      },
    });

    try {
      await daemon.start();

      // Connect and disconnect a window so `allWindowsDisconnectedAt` is recorded
      const win = await connectUdsClient(socketPath);
      sendNdjson(win.socket, {
        type: "HELLO",
        windowId: "win-grace",
        pid: process.pid,
        protocolVersion: PROTOCOL_VERSION,
      });
      await win.waitFor((m) => m.type === "WELCOME");
      win.socket.destroy();

      // Wait past standbyGraceMs
      await new Promise((r) => setTimeout(r, 140));

      // Non-IDE request should fail FAST with 503 (well under bootQueueTimeoutMs=2000)
      const nonIdeStart = Date.now();
      const nonIdeRes = await new Promise<{ status: number }>((resolve, reject) => {
        const req = http.request(
          {
            host: "127.0.0.1",
            port: daemon.proxyPort,
            method: "GET",
            path: "http://terminal-only.example.com/file",
            headers: { Host: "terminal-only.example.com" },
          },
          (res) => {
            res.resume();
            res.on("end", () => resolve({ status: res.statusCode ?? 0 }));
          },
        );
        req.on("error", reject);
        req.end();
      });
      const nonIdeElapsed = Date.now() - nonIdeStart;
      assert.equal(nonIdeRes.status, 503);
      assert.ok(nonIdeElapsed < 500, `Non-IDE request should fail fast, took ${nonIdeElapsed}ms`);

      // IDE-classified request (matching proxyDomains) should be held in Boot Hold Queue
      const ideReq = new Promise<{ status: number }>((resolve, reject) => {
        const req = http.request(
          {
            host: "127.0.0.1",
            port: daemon.proxyPort,
            method: "GET",
            path: "http://ide-only.example.com/rpc",
            headers: { Host: "ide-only.example.com" },
          },
          (res) => {
            res.resume();
            res.on("end", () => resolve({ status: res.statusCode ?? 0 }));
          },
        );
        req.on("error", reject);
        req.end();
      });

      await new Promise((r) => setTimeout(r, 80));
      assert.equal(daemon.getStatusSnapshot().queuedBootRequests, 1);

      // Clean shutdown resolves the held IDE request with 503 immediately
      await daemon.shutdown("test-done");
      const ideRes = await ideReq;
      assert.equal(ideRes.status, 503);
    } finally {
      await daemon.shutdown("cleanup");
      await infra.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
