import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ensureRemoteDaemon, probeDaemonSocket } from "../packages/remote/src/early-bind.ts";
import {
  createHttpProxyServer,
  resolveProxyRoute,
} from "../packages/remote/src/worker/http-proxy.ts";
import { DaemonLogger } from "../packages/remote/src/worker/logger.ts";
import { ProcClassifier } from "../packages/remote/src/worker/proc-classifier.ts";
import { RemoteProxyDaemon } from "../packages/remote/src/worker/remote-proxy-worker.ts";
import {
  DEFAULT_CONFIG,
  DEFAULT_PROXY_DOMAINS,
  FrameDecoder,
  FrameType,
  PROTOCOL_VERSION,
  encodeFrame,
  ensurePrivateRuntimeDir,
  getDaemonLogPath,
  getDaemonRuntimeDir,
  getDaemonSocketPath,
  sendNdjson,
  tokenFromHex,
  validateSecureSocketPath,
  type RemoteRuntimeConfig,
} from "../packages/shared/src/index.ts";
import { connectUds } from "./helpers/remote-ext-harness.ts";

function getPort(server: net.Server | http.Server): number {
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  return addr.port;
}

function listen(server: net.Server | http.Server): Promise<number> {
  return new Promise((resolvePort, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolvePort(getPort(server));
    });
  });
}

function closeServer(server: net.Server | http.Server): Promise<void> {
  return new Promise((resolveClose) => {
    try {
      server.close(() => resolveClose());
    } catch {
      resolveClose();
    }
  });
}

function baseConfig(overrides?: Partial<RemoteRuntimeConfig>): RemoteRuntimeConfig {
  return {
    ...DEFAULT_CONFIG,
    directDomains: [],
    proxyDomains: ["*"],
    noProxy: [],
    ...overrides,
  };
}

describe("Private 0700 runtime dir and UDS identity boundaries", () => {
  it("computes per-UID 0700 runtime dir paths and enforces symlink/file/mode/foreign-UID checks", async () => {
    const uid = typeof process.getuid === "function" ? process.getuid() : 1000;
    assert.equal(getDaemonRuntimeDir(uid), `/tmp/antigravity-tether-${uid}`);
    assert.equal(getDaemonSocketPath(uid, 17890), `/tmp/antigravity-tether-${uid}/daemon-17890.sock`);
    assert.equal(getDaemonLogPath(uid, 17890), `/tmp/antigravity-tether-${uid}/daemon-17890.log`);

    const root = mkdtempSync(join(tmpdir(), "at-sec-"));
    try {
      const createdDir = join(root, "rt-new");
      ensurePrivateRuntimeDir(createdDir, uid);
      assert.equal(statSync(createdDir).mode & 0o777, 0o700);
      chmodSync(createdDir, 0o755);
      ensurePrivateRuntimeDir(createdDir, uid);
      assert.equal(statSync(createdDir).mode & 0o777, 0o700);

      const realTarget = join(root, "real-dir");
      ensurePrivateRuntimeDir(realTarget, uid);
      const linkDir = join(root, "link-dir");
      symlinkSync(realTarget, linkDir);
      assert.throws(() => ensurePrivateRuntimeDir(linkDir, uid), /symlink/i);

      const dangling = join(root, "dangling-dir");
      symlinkSync(join(root, "does-not-exist"), dangling);
      assert.throws(() => ensurePrivateRuntimeDir(dangling, uid), /symlink/i);

      const fileAtDir = join(root, "file-dir");
      writeFileSync(fileAtDir, "not a dir");
      assert.throws(() => ensurePrivateRuntimeDir(fileAtDir, uid), /non-directory/i);

      assert.throws(() => ensurePrivateRuntimeDir(createdDir, uid + 1), /foreign uid/i);

      assert.throws(() => validateSecureSocketPath("/tmp/shared.sock", uid), /foreign uid|insecure/i);

      const looseDir = join(root, "loose");
      ensurePrivateRuntimeDir(looseDir, uid);
      chmodSync(looseDir, 0o777);
      assert.throws(() => validateSecureSocketPath(join(looseDir, "a.sock"), uid), /insecure/i);

      assert.throws(() => validateSecureSocketPath(join(linkDir, "a.sock"), uid), /symlink/i);

      const symSock = join(createdDir, "sym.sock");
      symlinkSync(join(root, "target.sock"), symSock);
      assert.throws(() => validateSecureSocketPath(symSock, uid), /symlink/i);

      const regSock = join(createdDir, "reg.sock");
      writeFileSync(regSock, "fake");
      assert.throws(() => validateSecureSocketPath(regSock, uid), /non-socket/i);

      await assert.rejects(() => probeDaemonSocket(symSock, 100), /symlink/i);
      assert.equal(existsSync(symSock) || true, true);
      await assert.rejects(() => ensureRemoteDaemon({ socketPath: symSock, remoteProxyPort: 0, tunnelPort: 0 }), /symlink/i);

      const realSockPath = join(createdDir, "real.sock");
      const srv = net.createServer();
      await new Promise<void>((res, rej) => {
        srv.once("error", rej);
        srv.listen(realSockPath, () => res());
      });
      try {
        assert.equal(validateSecureSocketPath(realSockPath, uid), "valid-socket");
        assert.throws(() => validateSecureSocketPath(realSockPath, uid + 1), /foreign uid/i);
      } finally {
        await new Promise<void>((res) => srv.close(() => res()));
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("Daemon shutdown, sole-window barrier, and semver upgrade step-aside", () => {
  it("completes daemon shutdown within bounded time against a raw manual TCP peer that never sends FIN back", async () => {
    const dir = mkdtempSync(join(tmpdir(), "at-h3-peer-"));
    const socketPath = join(dir, "h3.sock");
    const daemon = new RemoteProxyDaemon({
      remoteProxyPort: 0,
      tunnelPort: 0,
      socketPath,
      shutdownDrainTimeoutMs: 120,
      idleTimeoutMs: 60_000,
      pingIntervalMs: 0,
    });

    let peerSock: net.Socket | null = null;
    try {
      await daemon.start();
      const tokenHex = daemon.issueFreshAuthToken();
      const raw = net.connect({ host: "127.0.0.1", port: daemon.tunnelPort, allowHalfOpen: true });
      peerSock = raw;
      raw.on("error", () => {});
      await new Promise<void>((resolveConn) => raw.once("connect", resolveConn));

      // Raw manual AUTH handshake (NO MuxSession!) — deliberately keep write side open on FIN
      const authOkP = new Promise<void>((resolveAuth, rejectAuth) => {
        const decoder = new FrameDecoder();
        raw.on("data", (chunk: Buffer) => {
          try {
            for (const frame of decoder.push(chunk)) {
              if (frame.type === FrameType.AUTH_OK) {
                resolveAuth();
              } else {
                rejectAuth(new Error(`Expected AUTH_OK, got ${frame.type}`));
              }
            }
          } catch (err) {
            rejectAuth(err instanceof Error ? err : new Error(String(err)));
          }
        });
      });
      raw.write(encodeFrame(FrameType.AUTH, 0, tokenFromHex(tokenHex)));
      await authOkP;

      const startMs = Date.now();
      await daemon.shutdown("h3-raw-peer");
      const elapsedMs = Date.now() - startMs;
      assert.ok(elapsedMs < 500, `Expected bounded shutdown with half-open raw TCP peer, took ${elapsedMs}ms`);
    } finally {
      peerSock?.destroy();
      await daemon.shutdown("cleanup");
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects sole-window SHUTDOWN while Window B is active, then accepts once Window B disconnects", async () => {
    const dir = mkdtempSync(join(tmpdir(), "at-sole-"));
    const socketPath = join(dir, "sole.sock");
    const daemon = new RemoteProxyDaemon({
      remoteProxyPort: 0,
      tunnelPort: 0,
      socketPath,
      idleTimeoutMs: 60_000,
      pingIntervalMs: 0,
    });

    let sockA: net.Socket | null = null;
    let sockB: net.Socket | null = null;
    try {
      await daemon.start();
      const winA = await connectUds(socketPath);
      sockA = winA.socket;
      sendNdjson(winA.socket, {
        type: "HELLO",
        windowId: "win-A",
        pid: process.pid,
        protocolVersion: PROTOCOL_VERSION,
      });
      await winA.waitFor((m) => m.type === "WELCOME");

      const winB = await connectUds(socketPath);
      sockB = winB.socket;
      sendNdjson(winB.socket, {
        type: "HELLO",
        windowId: "win-B",
        pid: process.pid,
        protocolVersion: PROTOCOL_VERSION,
      });
      await winB.waitFor((m) => m.type === "WELCOME");

      sendNdjson(winA.socket, {
        type: "SHUTDOWN",
        requestId: "sole-1",
        reason: "port-reconfigure-rollback",
        onlyIfSoleWindowId: "win-A",
      });
      const res1 = await winA.waitFor((m) => m.type === "SHUTDOWN_RESULT" && m.requestId === "sole-1");
      assert.equal(res1.type, "SHUTDOWN_RESULT");
      assert.equal(res1.accepted, false);
      assert.equal(res1.activeWindows, 2);
      assert.equal(res1.reason, "other-windows-active");
      assert.equal(daemon.isStopped, false);

      sendNdjson(winB.socket, { type: "GET_STATUS", requestId: "b-alive" });
      const bStatus = await winB.waitFor((m) => m.type === "STATUS_UPDATE" && m.requestId === "b-alive");
      assert.equal(bStatus.type, "STATUS_UPDATE");
      assert.equal(bStatus.status.connectedWindows, 2);

      winB.socket.destroy();
      for (let i = 0; i < 40 && daemon.getStatusSnapshot().connectedWindows !== 1; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(daemon.getStatusSnapshot().connectedWindows, 1);

      const shutdownDone = new Promise<void>((res) => daemon.once("shutdown", () => res()));
      sendNdjson(winA.socket, {
        type: "SHUTDOWN",
        requestId: "sole-2",
        reason: "port-reconfigure",
        onlyIfSoleWindowId: "win-A",
      });
      const res2 = await winA.waitFor((m) => m.type === "SHUTDOWN_RESULT" && m.requestId === "sole-2");
      assert.equal(res2.type, "SHUTDOWN_RESULT");
      assert.equal(res2.accepted, true);
      assert.equal(res2.activeWindows, 1);
      await shutdownDone;
    } finally {
      sockA?.destroy();
      sockB?.destroy();
      await daemon.shutdown("cleanup");
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fresh daemon initialized with extensionVersion steps aside immediately for newer HELLO without prior HELLO", async () => {
    const dir = mkdtempSync(join(tmpdir(), "at-m5-ver-"));
    try {
      const m5Sock = join(dir, "m5-ver.sock");
      const m5Daemon = new RemoteProxyDaemon({
        remoteProxyPort: 0,
        tunnelPort: 0,
        socketPath: m5Sock,
        extensionVersion: "0.2.4",
        idleTimeoutMs: 60_000,
        pingIntervalMs: 0,
      });
      await m5Daemon.start();
      const shutdownP = new Promise<void>((r) => m5Daemon.once("shutdown", () => r()));
      const upClient = await connectUds(m5Sock);
      sendNdjson(upClient.socket, {
        type: "HELLO",
        windowId: "future-win",
        pid: process.pid,
        extensionVersion: "0.2.5",
        protocolVersion: PROTOCOL_VERSION,
      });
      const sdMsg = await upClient.waitFor((m) => m.type === "SHUTTING_DOWN");
      assert.equal(sdMsg.type, "SHUTTING_DOWN");
      assert.equal(sdMsg.reason, "extension-upgrade");
      await shutdownP;
      upClient.socket.destroy();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Deterministic /proc routing under cooldown", () => {
  it("keeps terminal traffic direct on whitelisted domains during cooldown while coalesced refresh detects fresh agy", async () => {
    const root = mkdtempSync(join(tmpdir(), "at-h5-clock-"));
    try {
      const procRoot = join(root, "proc");
      const homeDir = join(root, "home");
      const geminiBin = join(homeDir, ".gemini", "bin");
      mkdirSync(join(procRoot, "net"), { recursive: true });
      mkdirSync(geminiBin, { recursive: true });
      const agyBin = join(geminiBin, "agy");
      writeFileSync(agyBin, "");

      writeFileSync(
        join(procRoot, "net", "tcp"),
        "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n" +
          "   0: 0100007F:9C40 0100007F:45E2 01 00000000:00000000 00:00000000 00:00000000     0        0 88888 1 00000000 20 0 0 10 -1\n" +
          "   1: 0100007F:9C41 0100007F:45E2 01 00000000:00000000 00:00000000 00:00000000     0        0 88889 1 00000000 20 0 0 10 -1\n",
      );
      const termDir = join(procRoot, "400");
      mkdirSync(join(termDir, "fd"), { recursive: true });
      writeFileSync(join(termDir, "stat"), "400 (curl) S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 0 0 0\n");
      symlinkSync("/usr/bin/curl", join(termDir, "exe"));
      symlinkSync("socket:[88888]", join(termDir, "fd", "3"));
      symlinkSync("socket:[88889]", join(termDir, "fd", "4"));

      let now = 20_000;
      const classifier = new ProcClassifier({
        procRoot,
        homeDir,
        platform: "linux",
        tableSnapshotTtlMs: 0,
        nowFn: () => now,
      });
      now += 15_000; // Past 10s boot warmup

      const cfg = baseConfig({
        proxyAgentTerminal: false,
        proxyDomains: [...DEFAULT_PROXY_DOMAINS],
      });
      const info1 = { remoteAddress: "127.0.0.1", remotePort: 40000, localAddress: "127.0.0.1", localPort: 17890 };
      const info2 = { remoteAddress: "127.0.0.1", remotePort: 40001, localAddress: "127.0.0.1", localPort: 17890 };

      // 0ms: curl conn 1 -> terminal -> direct (even for whitelisted test.googleapis.com!)
      const c0 = classifier.classifyConnectionDetailed(info1);
      assert.equal(c0.trafficClass, "terminal");
      assert.equal(resolveProxyRoute("test.googleapis.com", c0.trafficClass, cfg).route, "direct");

      // 5ms (inside 20ms cooldown): curl conn 2 -> MUST stay provisional "terminal" -> direct (NEVER hijacked to tunnel!)
      now += 5;
      const c5 = classifier.classifyConnectionDetailed(info2);
      assert.equal(c5.cooldownUnverified, true);
      assert.equal(c5.trafficClass, "terminal", "H5: cooldown miss MUST NOT return null / flip to domain fallback");
      assert.equal(resolveProxyRoute("test.googleapis.com", c5.trafficClass, cfg).route, "direct");

      // 36ms: curl conn 2 -> confirmed terminal -> direct
      now += 31;
      const c36 = classifier.classifyConnectionDetailed(info2);
      assert.equal(c36.trafficClass, "terminal");
      assert.equal(resolveProxyRoute("test.googleapis.com", c36.trafficClass, cfg).route, "direct");

      // Now verify live http-proxy coalesced wait catches freshly spawned agy during cooldown!
      let startedAt = 0;
      let chosenRoute = "";
      const target = http.createServer((_req, res) => {
        res.writeHead(200, { "Content-Length": 2, Connection: "close" });
        res.end("ok");
      });
      const targetPort = await listen(target);
      const bridge = createHttpProxyServer({
        getConfig: () => baseConfig({ proxyAgentTerminal: false, directDomains: [], proxyDomains: ["test.googleapis.com"] }),
        getClassifierMode: () => "proc",
        classify: () => "terminal",
        classifyDetailed: () => {
          if (Date.now() - startedAt < 25) {
            return { trafficClass: "terminal", reason: "proc-cooldown-unverified", cooldownUnverified: true, retryAfterMs: 25 };
          }
          return { trafficClass: "ide-agy", pid: 500, reason: "proc-core-pid" };
        },
        acquireTunnel: () => {
          chosenRoute = "tunnel";
          return Promise.reject(new Error("expected-tunnel-called"));
        },
        onConnectionStart: () => {},
        onConnectionEnd: () => {},
        onBytesUp: () => {},
        onBytesDown: () => {},
      });
      const netSrv = net.createServer({ allowHalfOpen: true }, (s) => bridge.acceptSocket(s));
      const proxyPort = await listen(netSrv);
      try {
        startedAt = Date.now();
        await new Promise<void>((resolveReq) => {
          const s = net.connect(proxyPort, "127.0.0.1");
          s.on("data", () => {});
          s.once("close", () => resolveReq());
          s.write(
            `GET http://127.0.0.1:${targetPort}/agy HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\nConnection: close\r\n\r\n`,
          );
        });
        const elapsedMs = Date.now() - startedAt;
        assert.ok(elapsedMs >= 20, `Coalesced cooldown refresh must wait >= 20ms, elapsed=${elapsedMs}ms`);
        assert.equal(chosenRoute, "tunnel", "Coalesced cooldown refresh must catch newly spawned agy on first request");
      } finally {
        bridge.close();
        await closeServer(netSrv);
        await closeServer(target);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("DaemonLogger slow-IO ordering, permissions, and queue bounds", () => {
  it("preserves FIFO across delayed short fs.write, bounds memory with maxQueueBytes, tightens 0644->0600, and avoids getHealthInfo double-counting", async () => {
    const dir = mkdtempSync(join(tmpdir(), "at-m7-l1-"));
    try {
      // L1(perm): pre-existing 0644 log file must be tightened to 0600
      const logPath = join(dir, "tighten.log");
      writeFileSync(logPath, "old-line\n");
      chmodSync(logPath, 0o644);
      assert.equal(statSync(logPath).mode & 0o777, 0o644);

      const { writeSync } = await import("node:fs");
      const logger = new DaemonLogger({
        logFilePath: logPath,
        level: "debug",
        maxBytes: 1024 * 1024,
        maxQueueBytes: 512,
        writeAsync: (fd, buf, offset, length, _position, cb) => {
          const piece = Math.min(10, length);
          setTimeout(() => {
            try {
              const written = writeSync(fd, buf, offset, piece);
              cb(null, written, buf);
            } catch (err) {
              cb(err as NodeJS.ErrnoException, 0, buf);
            }
          }, 2);
        },
      });

      logger.info("SEQ-1");
      logger.info("SEQ-2");
      logger.info("SEQ-3");
      await logger.close();

      assert.equal(statSync(logPath).mode & 0o777, 0o600, "L1: pre-existing 0644 log must be tightened to 0600");
      const content = readFileSync(logPath, "utf8");
      const i1 = content.indexOf("SEQ-1");
      const i2 = content.indexOf("SEQ-2");
      const i3 = content.indexOf("SEQ-3");
      assert.ok(i1 > 0 && i1 < i2 && i2 < i3, "M7(b): delayed short writes must preserve strict FIFO order");

      // Calling getHealthInfo()/getFileSizeBytes() while disk write completed before callback MUST NOT double-count or trigger premature rotation!
      const rotPath = join(dir, "no-double-count.log");
      let finishCallback: (() => void) | null = null;
      const rotLogger = new DaemonLogger({
        logFilePath: rotPath,
        level: "info",
        maxBytes: 1024,
        writeAsync: (fd, buf, offset, length, _position, cb) => {
          const written = writeSync(fd, buf, offset, length);
          if (!finishCallback) {
            finishCallback = () => cb(null, written, buf);
          } else {
            queueMicrotask(() => cb(null, written, buf));
          }
        },
      });
      rotLogger.info("A".repeat(500)); // ~535 bytes
      await new Promise((r) => setImmediate(r));
      // Disk write already flushed (~535 bytes) while callback is still pending:
      const midSize = rotLogger.getFileSizeBytes();
      const midHealth = rotLogger.getHealthInfo();
      assert.ok(midSize >= 500 && midHealth.sizeBytes === midSize);
      assert.ok(finishCallback, "Expected pending write callback");
      (finishCallback as () => void)();
      await rotLogger.flush();

      // Next ~100 byte write brings total to ~635 (< 1024) — MUST NOT prematurely rotate to .1!
      rotLogger.info("B".repeat(60));
      await rotLogger.close();
      assert.equal(
        existsSync(`${rotPath}.1`),
        false,
        "L1: diagnostic reads must not double-count currentFileBytes and trigger premature rotation",
      );

      // M7(a): maxQueueBytes caps memory and drops debug first
      const boundedPath = join(dir, "bounded.log");
      let releaseWrite!: () => void;
      const gatePromise = new Promise<void>((res) => {
        releaseWrite = res;
      });
      const bounded = new DaemonLogger({
        logFilePath: boundedPath,
        level: "debug",
        maxQueueBytes: 200,
        writeAsync: (fd, buf, offset, length, _position, cb) => {
          void gatePromise.then(() => {
            const written = writeSync(fd, buf, offset, length);
            cb(null, written, buf);
          });
        },
      });
      for (let i = 0; i < 30; i += 1) {
        bounded.debug(`dbg-${i}-${"x".repeat(40)}`);
      }
      bounded.error("CRITICAL-KEEP");
      const boundedHealth = bounded.getHealthInfo();
      assert.ok(boundedHealth.droppedCount > 0, "M7(a): expected droppedCount > 0 when over maxQueueBytes");
      assert.ok(boundedHealth.queuedBytes <= 200, `M7(a): queuedBytes ${boundedHealth.queuedBytes} exceeded cap 200`);
      releaseWrite();
      await bounded.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("drops a 250B error entry into a 200B queue while preserving existing debug/info entries", async () => {
    const dir = mkdtempSync(join(tmpdir(), "at-log-oversize-"));
    try {
      const logPath = join(dir, "oversize.log");
      let releaseWrite!: () => void;
      const gate = new Promise<void>((res) => {
        releaseWrite = res;
      });
      const { writeSync } = await import("node:fs");
      const logger = new DaemonLogger({
        logFilePath: logPath,
        level: "debug",
        maxQueueBytes: 200,
        writeAsync: (fd, buf, offset, length, _pos, cb) => {
          void gate.then(() => {
            const written = writeSync(fd, buf, offset, length);
            cb(null, written, buf);
          });
        },
      });

      logger.debug("KEEP-DBG");
      logger.info("KEEP-INFO");
      const beforeDrop = logger.getHealthInfo().droppedCount;
      logger.error("BIG-" + "Z".repeat(250));
      const afterDrop = logger.getHealthInfo().droppedCount;
      assert.equal(afterDrop, beforeDrop + 1, "Oversized entry must increment droppedCount by 1");

      releaseWrite();
      await logger.close();
      const contents = readFileSync(logPath, "utf8");
      assert.ok(contents.includes("KEEP-DBG"), "Existing debug entry must NOT be evicted by oversized entry");
      assert.ok(contents.includes("KEEP-INFO"), "Existing info entry must NOT be evicted by oversized entry");
      assert.equal(contents.includes("BIG-ZZZZ"), false, "Oversized entry must be dropped");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
