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

  it("H4: preserves TCP FIN half-close semantics on both early-buffered and post-handover SCM_RIGHTS sockets", async () => {
    const dir = mkdtempSync(join(tmpdir(), "at-h4-test-"));
    const socketPath = join(dir, "h4.sock");
    const responseBody = "Z".repeat(24 * 1024);

    // Delayed direct target that responds AFTER client sends TCP FIN
    const target = net.createServer({ allowHalfOpen: true }, (sock) => {
      sock.on("error", () => {});
      let reqBuf = "";
      sock.on("data", (c: Buffer) => {
        reqBuf += c.toString("latin1");
      });
      sock.on("end", () => {
        assert.ok(reqBuf.includes("GET /half-open"));
        setTimeout(() => {
          sock.end(
            `HTTP/1.1 200 OK\r\nContent-Length: ${responseBody.length}\r\nConnection: close\r\n\r\n${responseBody}`,
          );
        }, 50);
      });
    });
    const targetPort = await listen(target);
    const proxyPort = await allocateFreePort();
    const tunnelPort = await allocateFreePort();

    const sendHalfOpenRequest = (): Promise<string> => {
      return new Promise((resolve, reject) => {
        const sock = net.connect(proxyPort, "127.0.0.1");
        const chunks: Buffer[] = [];
        sock.once("error", reject);
        sock.once("connect", () => {
          sock.write(
            `GET http://127.0.0.1:${targetPort}/half-open HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\n\r\n`,
          );
          sock.end(); // Client sends TCP FIN immediately!
        });
        sock.on("data", (c: Buffer) => chunks.push(c));
        sock.once("end", () => resolve(Buffer.concat(chunks).toString("latin1")));
      });
    };

    let udsSock: net.Socket | null = null;
    try {
      const workerScriptPath = new URL(
        "../packages/remote/src/worker/remote-proxy-worker.ts",
        import.meta.url,
      ).pathname;

      const bootPromise = ensureRemoteDaemon({
        remoteProxyPort: proxyPort,
        tunnelPort,
        socketPath,
        workerScriptPath,
        idleTimeoutMs: 60_000,
        pingIntervalMs: 0,
        config: {
          proxyAgentTerminal: false,
          noProxy: [],
          directDomains: ["127.0.0.1"],
          proxyDomains: [],
        },
      });

      // Early-buffered request with immediate FIN
      const earlyPromise = sendHalfOpenRequest();
      await bootPromise;

      // Post-handover request with immediate FIN
      const postPromise = sendHalfOpenRequest();

      const [earlyResp, postResp] = await Promise.all([earlyPromise, postPromise]);
      assert.ok(earlyResp.endsWith(responseBody), `Early half-open response truncated: len=${earlyResp.length}`);
      assert.ok(postResp.endsWith(responseBody), `Post-handover half-open response truncated: len=${postResp.length}`);

      const uds = await connectUdsClient(socketPath);
      udsSock = uds.socket;
      sendNdjson(uds.socket, { type: "SHUTDOWN", reason: "h4-done" });
      await new Promise((r) => setTimeout(r, 150));
    } finally {
      udsSock?.destroy();
      await closeServer(target);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("H3: extension-upgrade sends SHUTTING_DOWN, closes triggering socket, and shuts down without deadlock", async () => {
    const dir = mkdtempSync(join(tmpdir(), "at-h3-test-"));
    const socketPath = join(dir, "h3.sock");
    const daemon = new RemoteProxyDaemon({
      remoteProxyPort: 0,
      tunnelPort: 0,
      socketPath,
      idleTimeoutMs: 60_000,
      pingIntervalMs: 0,
    });

    let winOldSock: net.Socket | null = null;
    let winNewSock: net.Socket | null = null;
    try {
      await daemon.start();
      const winOld = await connectUdsClient(socketPath);
      winOldSock = winOld.socket;
      sendNdjson(winOld.socket, {
        type: "HELLO",
        windowId: "win-012",
        pid: process.pid,
        protocolVersion: PROTOCOL_VERSION,
        extensionVersion: "0.1.2",
      });
      await winOld.waitFor((m) => m.type === "WELCOME");

      const shutdownPromise = new Promise<void>((resolve) => {
        daemon.once("shutdown", () => resolve());
      });

      const winNew = await connectUdsClient(socketPath);
      winNewSock = winNew.socket;
      const winNewClose = new Promise<void>((resolve) => winNew.socket.once("close", resolve));
      sendNdjson(winNew.socket, {
        type: "HELLO",
        windowId: "win-013",
        pid: process.pid,
        protocolVersion: PROTOCOL_VERSION,
        extensionVersion: "0.1.3",
      });

      const shutMsg = await winNew.waitFor((m) => m.type === "SHUTTING_DOWN");
      assert.equal(shutMsg.type, "SHUTTING_DOWN");
      assert.equal(shutMsg.reason, "extension-upgrade");
      await Promise.all([shutdownPromise, winNewClose]);
    } finally {
      winOldSock?.destroy();
      winNewSock?.destroy();
      await daemon.shutdown("cleanup");
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("H6, M8 & M9: rejects non-CONNECT https:// with 501, single-chunk oversize header with 431, and passes large body", async () => {
    const dir = mkdtempSync(join(tmpdir(), "at-m89-test-"));
    const socketPath = join(dir, "m89.sock");
    const target = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = `len:${Buffer.concat(chunks).length}`;
        res.writeHead(200, { "Content-Length": Buffer.byteLength(body), Connection: "close" });
        res.end(body);
      });
    });
    const targetPort = await listen(target);

    const daemon = new RemoteProxyDaemon({
      remoteProxyPort: 0,
      tunnelPort: 0,
      socketPath,
      idleTimeoutMs: 60_000,
      pingIntervalMs: 0,
      config: {
        proxyAgentTerminal: false,
        noProxy: [],
        directDomains: ["127.0.0.1"],
        proxyDomains: [],
      },
    });

    const sendRaw = (raw: Buffer): Promise<string> => {
      return new Promise((resolve, reject) => {
        const s = net.connect(daemon.proxyPort, "127.0.0.1");
        const chunks: Buffer[] = [];
        s.once("error", reject);
        s.once("connect", () => s.write(raw));
        s.on("data", (c: Buffer) => chunks.push(c));
        s.once("end", () => resolve(Buffer.concat(chunks).toString("latin1")));
      });
    };

    try {
      await daemon.start();

      // M9: non-CONNECT https:// -> 501 Not Implemented
      const res501 = await sendRaw(
        Buffer.from("GET https://example.com/secret HTTP/1.1\r\nHost: example.com\r\n\r\n", "latin1"),
      );
      assert.ok(res501.startsWith("HTTP/1.1 501 "), `Expected 501, got: ${res501.slice(0, 40)}`);

      // M8: single-chunk oversize header (> 64 KiB) -> 431
      const res431 = await sendRaw(
        Buffer.from(`GET http://127.0.0.1:${targetPort}/ HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Big: ${"A".repeat(70 * 1024)}\r\n\r\n`, "latin1"),
      );
      assert.ok(res431.startsWith("HTTP/1.1 431 "), `Expected 431, got: ${res431.slice(0, 40)}`);

      // M8: valid small header + large 100 KiB body in SAME chunk -> 200 OK
      const body100k = "B".repeat(100 * 1024);
      const validReq =
        `POST http://127.0.0.1:${targetPort}/upload HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${targetPort}\r\n` +
        `Connection: close\r\n` +
        `Content-Length: ${body100k.length}\r\n\r\n` +
        body100k;
      const res200 = await sendRaw(Buffer.from(validReq, "latin1"));
      assert.ok(res200.startsWith("HTTP/1.1 200 "), `Expected 200, got: ${res200.slice(0, 40)}`);
      assert.ok(res200.endsWith(`len:${body100k.length}`));
    } finally {
      await daemon.shutdown("test-done");
      await closeServer(target);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("H7: reserves Boot Hold Queue slots for core IDE requests and rejects non-IDE overflow with 503", async () => {
    const dir = mkdtempSync(join(tmpdir(), "at-h7-test-"));
    const socketPath = join(dir, "h7.sock");
    const infra = await startTargetAndLocalHttpProxy();
    const classifier = new ProcClassifier({ forceUnavailable: true });
    const daemon = new RemoteProxyDaemon({
      remoteProxyPort: 0,
      tunnelPort: 0,
      socketPath,
      classifier,
      maxBootQueueSize: 4,
      coreIdeReservedSlots: 2,
      idleTimeoutMs: 60_000,
      bootQueueTimeoutMs: 3_000,
      pingIntervalMs: 0,
      config: {
        proxyAgentTerminal: true,
        noProxy: [],
        directDomains: [],
        proxyDomains: ["core.ide.test"],
      },
    });
    const worker = new LocalTunnelWorker({
      localProxy: { host: "127.0.0.1", port: infra.localProxyPort, type: "http" },
      pingIntervalMs: 0,
    });

    const getHost = (host: string, path: string): Promise<number> => {
      return new Promise((resolve, reject) => {
        const req = http.request(
          { host: "127.0.0.1", port: daemon.proxyPort, method: "GET", path: `http://${host}${path}`, headers: { Host: host } },
          (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode ?? 0));
          },
        );
        req.on("error", reject);
        req.end();
      });
    };

    try {
      await daemon.start();
      // nonIdeCap = 4 - 2 = 2
      const n1 = getHost("term.test", "/1");
      const n2 = getHost("term.test", "/2");
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(daemon.getStatusSnapshot().queuedBootRequests, 2);

      // 3rd non-IDE request must fail FAST with 503
      const n3Status = await getHost("term.test", "/3");
      assert.equal(n3Status, 503);

      // Core IDE requests can still use the 2 reserved slots (total 4)!
      const c1 = getHost("core.ide.test", "/c1");
      const c2 = getHost("core.ide.test", "/c2");
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(daemon.getStatusSnapshot().queuedBootRequests, 4);

      // 5th request exceeds total maxBootQueueSize=4 -> 503
      const c3Status = await getHost("core.ide.test", "/c3");
      assert.equal(c3Status, 503);

      // Clean shutdown unblocks remaining 4 queued requests
      await daemon.shutdown("h7-done");
      assert.deepEqual(await Promise.all([n1, n2, c1, c2]), [503, 503, 503, 503]);
    } finally {
      worker.shutdown();
      await daemon.shutdown("cleanup");
      await infra.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("M11: bounds shutdown drain time with active sockets and does not unlink another daemon's UDS inode", async () => {
    const dir = mkdtempSync(join(tmpdir(), "at-m11-test-"));
    const socketPath = join(dir, "m11.sock");
    const daemonA = new RemoteProxyDaemon({
      remoteProxyPort: 0,
      tunnelPort: 0,
      socketPath,
      shutdownDrainTimeoutMs: 120,
      idleTimeoutMs: 60_000,
      pingIntervalMs: 0,
    });
    const daemonB = new RemoteProxyDaemon({
      remoteProxyPort: 0,
      tunnelPort: 0,
      socketPath,
      shutdownDrainTimeoutMs: 120,
      idleTimeoutMs: 60_000,
      pingIntervalMs: 0,
    });

    let idleProxySock: net.Socket | null = null;
    try {
      await daemonA.start();
      // Hold open an active proxy socket
      idleProxySock = net.connect(daemonA.proxyPort, "127.0.0.1");
      await new Promise<void>((resolve) => idleProxySock!.once("connect", resolve));

      // Start daemonB on the SAME socketPath (replaces file with a new inode)
      await daemonB.start();
      assert.equal(existsSync(socketPath), true);

      // Shutting down daemonA MUST finish promptly (~120ms) AND NOT unlink daemonB's socket!
      const startMs = Date.now();
      await daemonA.shutdown("m11-test");
      const elapsedMs = Date.now() - startMs;
      assert.ok(elapsedMs < 1_000, `Expected bounded shutdown drain, took ${elapsedMs}ms`);
      assert.equal(existsSync(socketPath), true, "daemonA must NOT unlink daemonB's UDS socket");
    } finally {
      idleProxySock?.destroy();
      await daemonA.shutdown("cleanup");
      await daemonB.shutdown("cleanup");
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("v0.2.0: HTTP/1.1 Keep-Alive, plaintext mode='http' (never CONNECT :80), custom Connection hop-by-hop stripping", async () => {
    const dir = mkdtempSync(join(tmpdir(), "at-ka-test-"));
    const socketPath = join(dir, "ka.sock");
    const { MuxSession, verifyAuthToken, tokenFromHex } = await import("../packages/shared/src/index.ts");

    const daemon = new RemoteProxyDaemon({
      remoteProxyPort: 0,
      tunnelPort: 0,
      socketPath,
      classifier: new ProcClassifier({ forceUnavailable: true }),
      idleTimeoutMs: 60_000,
      pingIntervalMs: 0,
      config: {
        proxyAgentTerminal: true,
        noProxy: [],
        directDomains: [],
        proxyDomains: ["*"],
      },
    });

    const seenTargets: Array<{ mode: string; host: string; port: number; rawReq: string }> = [];
    let clientSock: net.Socket | null = null;
    let muxClient: InstanceType<typeof MuxSession> | null = null;

    try {
      await daemon.start();
      const tokenHex = daemon.issueFreshAuthToken();
      const tokenBuf = tokenFromHex(tokenHex);
      assert.ok(verifyAuthToken(tokenBuf, tokenBuf));

      const s = net.connect(daemon.tunnelPort, "127.0.0.1");
      clientSock = s;
      await new Promise<void>((resolve, reject) => {
        s.once("connect", resolve);
        s.once("error", reject);
      });
      const mux = new MuxSession(s, { role: "client", pingIntervalMs: 0 });
      muxClient = mux;
      mux.on("stream", (stream, target, accept) => {
        accept();
        let rawReq = "";
        stream.on("data", (c: Buffer) => {
          rawReq += c.toString("latin1");
          if (rawReq.includes("\r\n\r\n")) {
            seenTargets.push({ mode: target.mode, host: target.host, port: target.port, rawReq });
            const body = `reply-${seenTargets.length}`;
            stream.end(
              `HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`,
            );
          }
        });
      });
      await mux.authenticateClient(tokenBuf, 2_000);

      // Send TWO sequential Keep-Alive HTTP/1.1 requests over ONE single TCP socket
      const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
      const doReq = (path: string, headers: Record<string, string>): Promise<string> =>
        new Promise((resolve, reject) => {
          const req = http.request(
            {
              host: "127.0.0.1",
              port: daemon.proxyPort,
              agent,
              method: "GET",
              path: `http://plain.example.test${path}`,
              headers: { Host: "plain.example.test", ...headers },
            },
            (res) => {
              const chunks: Buffer[] = [];
              res.on("data", (c: Buffer) => chunks.push(c));
              res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
            },
          );
          req.on("error", reject);
          req.end();
        });

      const r1 = await doReq("/first", {
        Connection: "keep-alive, X-Custom-Hop",
        "X-Custom-Hop": "must-strip",
        "X-End-To-End": "must-keep",
        "Proxy-Connection": "keep-alive",
      });
      const r2 = await doReq("/second", { "X-Seq": "2" });
      agent.destroy();

      assert.equal(r1, "reply-1");
      assert.equal(r2, "reply-2");
      assert.equal(seenTargets.length, 2);
      // MUST use mode: "http" (NEVER CONNECT :80!)
      assert.equal(seenTargets[0]?.mode, "http");
      assert.equal(seenTargets[0]?.port, 80);
      assert.ok(seenTargets[0]?.rawReq.startsWith("GET http://plain.example.test/first HTTP/1.1\r\n"));
      // RFC 9110 hop-by-hop + custom Connection token stripped; end-to-end kept
      const lower0 = (seenTargets[0]?.rawReq ?? "").toLowerCase();
      assert.equal(lower0.includes("x-custom-hop:"), false, "Custom Connection hop-by-hop header must be stripped");
      assert.equal(lower0.includes("proxy-connection:"), false, "Proxy-Connection must be stripped");
      assert.ok(lower0.includes("x-end-to-end: must-keep"), "End-to-end header must be preserved");
      assert.equal(seenTargets[1]?.mode, "http");
    } finally {
      muxClient?.destroy();
      clientSock?.destroy();
      await daemon.shutdown("ka-done");
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("v0.2.0: enforces maxPendingUnauthTunnelConnections without blocking valid authenticated tunnel", async () => {
    const dir = mkdtempSync(join(tmpdir(), "at-unauth-cap-"));
    const socketPath = join(dir, "cap.sock");
    const infra = await startTargetAndLocalHttpProxy();
    const daemon = new RemoteProxyDaemon({
      remoteProxyPort: 0,
      tunnelPort: 0,
      socketPath,
      classifier: new ProcClassifier({ forceUnavailable: true }),
      maxPendingUnauthTunnelConnections: 2,
      authTimeoutMs: 5_000,
      idleTimeoutMs: 60_000,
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

    const unauthSockets: net.Socket[] = [];
    try {
      await daemon.start();
      const tokenHex = daemon.issueFreshAuthToken();

      // Open 2 silent unauthenticated sockets (fills cap = 2)
      for (let i = 0; i < 2; i += 1) {
        const s = net.connect(daemon.tunnelPort, "127.0.0.1");
        s.on("error", () => {});
        unauthSockets.push(s);
        await new Promise<void>((resolve) => s.once("connect", resolve));
      }

      // 3rd unauthenticated socket MUST be closed immediately!
      const s3 = net.connect(daemon.tunnelPort, "127.0.0.1");
      s3.on("error", () => {});
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Excess unauth socket was not rejected")), 1_000);
        s3.once("close", () => {
          clearTimeout(timer);
          resolve();
        });
      });

      // Closing one unauth slot frees room for a valid authenticated tunnel
      unauthSockets[0]!.destroy();
      await new Promise((r) => setTimeout(r, 30));

      await worker.connect({
        tunnelUri: `http://127.0.0.1:${daemon.tunnelPort}`,
        tokenHex,
      });
      assert.equal(worker.getStatus().state, "connected");
      const ok = await sendProxyGet(daemon.proxyPort, infra.targetPort, "/after-cap");
      assert.equal(ok.status, 200);
      assert.equal(ok.body, "ok:/after-cap");
    } finally {
      for (const s of unauthSockets) s.destroy();
      worker.shutdown();
      await daemon.shutdown("cap-done");
      await infra.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
