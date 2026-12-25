import assert from "node:assert/strict";
import { fork } from "node:child_process";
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
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import {
  connectViaHttpProxy,
  createHttpAbsoluteToOriginTransform,
  isLocalProxyUnreachableError,
  UpstreamConnectError,
} from "../packages/local/src/worker/upstream.ts";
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
  MAX_HTTP_HEADER_BYTES,
  MuxSession,
  encodeFrame,
  generateAuthToken,
  tokenFromHex,
  tokenToHex,
  verifyAuthToken,
  type LocalExtToWorkerMessage,
  type LocalWorkerToExtMessage,
  type RemoteRuntimeConfig,
} from "../packages/shared/src/index.ts";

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

describe("Suite 1 — Bundled worker CONNECT failure matrix (C1, H1)", () => {
  it("C1 & H1: bundled local-tunnel-worker.js survives CONNECT stall/EOF/non-200 and keeps allowHalfOpen + concurrent streams", async () => {
    const workerScript = resolve("packages/local/dist/local-tunnel-worker.js");
    assert.ok(existsSync(workerScript), "Build packages/local/dist/local-tunnel-worker.js before running tests");

    const modeByTarget = new Map<string, "stall" | "eof" | "deny" | "halfopen" | "echo">();
    const token = generateAuthToken();

    const proxy2Sockets = new Set<net.Socket>();
    const proxy2 = net.createServer({ allowHalfOpen: true }, (sock) => {
      proxy2Sockets.add(sock);
      sock.once("close", () => proxy2Sockets.delete(sock));
      sock.on("error", () => {});
      let buf = "";
      sock.on("data", (chunk: Buffer) => {
        if (buf.includes("\r\n\r\n")) return;
        buf += chunk.toString("latin1");
        const endIdx = buf.indexOf("\r\n\r\n");
        if (endIdx === -1) return;
        const firstLine = buf.slice(0, buf.indexOf("\r\n"));
        const target = firstLine.split(" ")[1] ?? "";
        const behavior = modeByTarget.get(target) ?? "halfopen";

        if (behavior === "stall") return;
        if (behavior === "eof") {
          sock.destroy();
          return;
        }
        if (behavior === "deny") {
          sock.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
          return;
        }
        if (behavior === "echo") {
          sock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          const leftover = buf.slice(endIdx + 4);
          if (leftover.length > 0) sock.write(leftover);
          sock.on("data", (d: Buffer) => sock.write(d));
          return;
        }
        sock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        let received = buf.slice(endIdx + 4);
        sock.on("data", (d: Buffer) => {
          received += d.toString("latin1");
        });
        sock.once("end", () => {
          setTimeout(() => {
            sock.end(`halfopen-reply:${received}`);
          }, 25);
        });
      });
    });
    const proxy2Port = await listen(proxy2);

    const ts2 = net.createServer({ allowHalfOpen: true });
    const ts2SockP = new Promise<net.Socket>((res) => ts2.once("connection", res));
    const ts2Port = await listen(ts2);

    const c2 = fork(workerScript, [], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
    const c2Msgs: LocalWorkerToExtMessage[] = [];
    let c2Stderr = "";
    c2.stderr?.on("data", (d: Buffer) => {
      c2Stderr += d.toString("utf8");
    });
    let c2Exited = false;
    let c2ExitCode: number | null = null;
    c2.once("exit", (code) => {
      c2Exited = true;
      c2ExitCode = code;
    });
    c2.on("message", (raw: unknown) => c2Msgs.push(raw as LocalWorkerToExtMessage));
    const waitC2 = (pred: (m: LocalWorkerToExtMessage) => boolean, ms = 5_000): Promise<LocalWorkerToExtMessage> => {
      const hit = c2Msgs.find(pred);
      if (hit) return Promise.resolve(hit);
      return new Promise((res, rej) => {
        const timer = setTimeout(() => rej(new Error("Timed out waiting for worker")), ms);
        const onMsg = (raw: unknown): void => {
          const m = raw as LocalWorkerToExtMessage;
          if (pred(m)) {
            clearTimeout(timer);
            c2.off("message", onMsg);
            res(m);
          }
        };
        c2.on("message", onMsg);
      });
    };

    try {
      await waitC2((m) => m.type === "READY");
      c2.send({
        type: "CONNECT",
        requestId: "conn-1",
        tunnelUri: `http://127.0.0.1:${ts2Port}`,
        tokenHex: tokenToHex(token),
        localProxy: { host: "127.0.0.1", port: proxy2Port, type: "http" },
      } satisfies LocalExtToWorkerMessage);

      const serverSock = await ts2SockP;
      const muxServer = new MuxSession(serverSock, { role: "server", pingIntervalMs: 0 });
      muxServer.on("error", () => {});
      await muxServer.authenticateServer((cand) => verifyAuthToken(token, cand), 2_000);
      await waitC2((m) => m.type === "STATUS_RESULT" && m.requestId === "conn-1");

      modeByTarget.set("keep.test:443", "echo");
      modeByTarget.set("stall.test:443", "stall");
      modeByTarget.set("eof.test:443", "eof");
      modeByTarget.set("deny.test:443", "deny");
      modeByTarget.set("ok.test:443", "halfopen");

      // Open a long-lived healthy echo stream BEFORE firing the full bundled worker fault matrix
      const keepStream = await muxServer.openStream({ mode: "connect", host: "keep.test", port: 443 });
      const echoRoundTrip = (payload: string): Promise<string> =>
        new Promise((res, rej) => {
          const onData = (d: Buffer): void => {
            keepStream.off("error", onErr);
            res(d.toString("utf8"));
          };
          const onErr = (err: Error): void => {
            keepStream.off("data", onData);
            rej(err);
          };
          keepStream.once("data", onData);
          keepStream.once("error", onErr);
          keepStream.write(payload);
        });
      assert.equal(await echoRoundTrip("before-faults"), "before-faults");

      // Run real stall (through bundled worker MuxStream, full default 10s upstream timeout),
      // EOF, 403, and half-open CONCURRENTLY while keepStream stays alive!
      const [stallRes, eofRes, denyRes, okReply] = await Promise.all([
        muxServer
          .openStream({ mode: "connect", host: "stall.test", port: 443 }, 15_000)
          .then(
            () => ({ ok: true as const }),
            (err: unknown) => ({ ok: false as const, err }),
          ),
        muxServer
          .openStream({ mode: "connect", host: "eof.test", port: 443 })
          .then(
            () => ({ ok: true as const }),
            (err: unknown) => ({ ok: false as const, err }),
          ),
        muxServer
          .openStream({ mode: "connect", host: "deny.test", port: 443 })
          .then(
            () => ({ ok: true as const }),
            (err: unknown) => ({ ok: false as const, err }),
          ),
        (async () => {
          const okStream = await muxServer.openStream({ mode: "connect", host: "ok.test", port: 443 });
          const p = new Promise<string>((resolveReply, rejectReply) => {
            let out = "";
            okStream.on("data", (d: Buffer) => {
              out += d.toString("latin1");
            });
            okStream.once("end", () => resolveReply(out));
            okStream.once("error", rejectReply);
          });
          okStream.end("ping-halfopen");
          return p;
        })(),
      ]);

      assert.equal(stallRes.ok, false, "Bundled worker stall stream must reject on timeout");
      assert.equal(eofRes.ok, false, "EOF stream must reject");
      assert.equal(denyRes.ok, false, "403 stream must reject");
      assert.equal(okReply, "halfopen-reply:ping-halfopen");

      // Healthy concurrent stream MUST still round-trip cleanly AFTER the bundled worker's 10s stall timeout!
      assert.equal(c2Exited, false, `Bundled worker exited unexpectedly (${String(c2ExitCode)}): ${c2Stderr}`);
      assert.equal(await echoRoundTrip("after-stall-timeout"), "after-stall-timeout");
      keepStream.on("error", () => {});
      keepStream.destroy();

      // Worker MUST NOT have exited or falsely flagged localProxyUnreachable!
      assert.equal(c2Exited, false, "Bundled worker MUST survive full CONNECT timeout + EOF + 403");
      assert.equal(
        c2Msgs.some((m) => m.type === "STATE_CHANGED" && m.reason === "localProxyUnreachable"),
        false,
        "Post-TCP stall/EOF/403 MUST NOT emit localProxyUnreachable",
      );

      // Direct H1 assertions: allowHalfOpen === true and pre-TCP ECONNREFUSED === true
      const okConn = await connectViaHttpProxy(
        { host: "127.0.0.1", port: proxy2Port, type: "http" },
        { mode: "connect", host: "ok.test", port: 443 },
        2_000,
      );
      assert.equal(okConn.socket.allowHalfOpen, true, "H1: createConnection MUST run with allowHalfOpen: true");
      okConn.socket.destroy();

      const unused = net.createServer();
      const closedPort = await listen(unused);
      await closeServer(unused);
      let refErr: unknown;
      try {
        await connectViaHttpProxy(
          { host: "127.0.0.1", port: closedPort, type: "http" },
          { mode: "connect", host: "ok.test", port: 443 },
          1_000,
        );
      } catch (err) {
        refErr = err;
      }
      assert.ok(refErr instanceof UpstreamConnectError);
      assert.equal(isLocalProxyUnreachableError(refErr), true, "Pre-TCP ECONNREFUSED must be true");

      // Clean shutdown yields exit code 0
      const exitP = new Promise<number | null>((res) => c2.once("exit", (code) => res(code)));
      c2.send({ type: "SHUTDOWN", reason: "test-done" } satisfies LocalExtToWorkerMessage);
      assert.equal(await exitP, 0, "Bundled worker should exit cleanly with code 0");
      assert.equal(c2ExitCode, 0);
      muxServer.destroy();
    } finally {
      for (const s of proxy2Sockets) s.destroy();
      if (!c2Exited) {
        c2.kill("SIGKILL");
      }
      await Promise.all([closeServer(proxy2), closeServer(ts2)]);
    }
  });
});

describe("Suite 2 — HTTP takeover & chunking boundaries (H2, M4, M5)", () => {
  it("H2: returns 408 on incomplete initial and 2nd Keep-Alive headers while keeping silent CONNECT open", async () => {
    const target = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Length": 2, Connection: "keep-alive" });
      res.end("ok");
    });
    const targetPort = await listen(target);

    const bridge = createHttpProxyServer({
      getConfig: () => baseConfig({ directDomains: ["127.0.0.1"], proxyDomains: [] }),
      getClassifierMode: () => "proc",
      classify: () => "terminal",
      acquireTunnel: () => Promise.reject(new Error("unused")),
      onConnectionStart: () => {},
      onConnectionEnd: () => {},
      onBytesUp: () => {},
      onBytesDown: () => {},
      headerTimeoutMs: 120,
      keepAliveTimeoutMs: 5_000,
    });

    const netSrv = net.createServer({ allowHalfOpen: true }, (s) => bridge.acceptSocket(s));
    const proxyPort = await listen(netSrv);

    try {
      // 1. Incomplete initial header -> 408 + close
      const r1 = await new Promise<{ data: string; closed: boolean }>((resolveRes) => {
        const s = net.connect(proxyPort, "127.0.0.1");
        let data = "";
        const timer = setTimeout(() => {
          s.destroy();
          resolveRes({ data, closed: false });
        }, 1_000);
        s.on("data", (c: Buffer) => {
          data += c.toString("latin1");
        });
        s.once("close", () => {
          clearTimeout(timer);
          resolveRes({ data, closed: true });
        });
        s.write("GET http://127.0.0.1/ HTTP/1.1\r\nHost: 127.0.0.1");
      });
      assert.equal(r1.closed, true, "Incomplete initial header must close socket");
      assert.ok(r1.data.startsWith("HTTP/1.1 408 "), `Expected 408, got: ${r1.data}`);

      // 2. Valid 1st Keep-Alive request followed by incomplete 2nd request header -> 408 + close
      const r2 = await new Promise<{ data: string; closed: boolean }>((resolveRes) => {
        const s = net.connect(proxyPort, "127.0.0.1");
        let data = "";
        let sentSecond = false;
        const timer = setTimeout(() => {
          s.destroy();
          resolveRes({ data, closed: false });
        }, 1_500);
        s.on("data", (c: Buffer) => {
          data += c.toString("latin1");
          if (!sentSecond && data.includes("\r\n\r\nok")) {
            sentSecond = true;
            s.write("GET http://127.0.0.1/second HTTP/1.1\r\nHost: 127.0.0.1");
          }
        });
        s.once("close", () => {
          clearTimeout(timer);
          resolveRes({ data, closed: true });
        });
        s.write(`GET http://127.0.0.1:${targetPort}/first HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\nConnection: keep-alive\r\n\r\n`);
      });
      assert.equal(r2.closed, true, "Incomplete 2nd Keep-Alive header must close socket");
      assert.ok(r2.data.includes("HTTP/1.1 408 "), `Expected 408 on 2nd header, got: ${r2.data}`);

      // 3. Silent established CONNECT tunnel stays alive well past headerTimeoutMs!
      const echo = net.createServer((s) => s.pipe(s));
      const echoPort = await listen(echo);
      try {
        const connOk = await new Promise<boolean>((resolveOk, rejectOk) => {
          const s = net.connect(proxyPort, "127.0.0.1");
          let resp = "";
          s.once("error", rejectOk);
          s.on("data", (c: Buffer) => {
            resp += c.toString("latin1");
            if (resp === "HTTP/1.1 200 Connection Established\r\n\r\n") {
              setTimeout(() => {
                if (s.destroyed) {
                  resolveOk(false);
                  return;
                }
                s.once("data", (d: Buffer) => {
                  s.destroy();
                  resolveOk(d.toString("utf8") === "still-open");
                });
                s.write("still-open");
              }, 260);
            }
          });
          s.write(`CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\nHost: 127.0.0.1:${echoPort}\r\n\r\n`);
        });
        assert.equal(connOk, true, "Silent CONNECT tunnel must stay open past headerTimeoutMs");
      } finally {
        await closeServer(echo);
      }
    } finally {
      bridge.close();
      await closeServer(netSrv);
      await closeServer(target);
    }
  });

  it("M4 & M5: SOCKS5 transform accepts 23/64 KiB headers identically in 1 or 2 chunks, rejects >64 KiB, and rebuilds Host", async () => {
    const runTransform = (chunks: Buffer[]): Promise<string> =>
      new Promise((resolveOut, rejectOut) => {
        const tr = createHttpAbsoluteToOriginTransform();
        const out: Buffer[] = [];
        tr.on("data", (c: Buffer) => out.push(c));
        tr.once("error", rejectOut);
        tr.once("end", () => resolveOut(Buffer.concat(out).toString("latin1")));
        for (const chunk of chunks) tr.write(chunk);
        tr.end();
      });

    // 23 KiB header in 1 chunk vs 2 chunks (both succeed under 64 KiB canonical limit)
    assert.equal(MAX_HTTP_HEADER_BYTES, 64 * 1024);
    const hdr23 = `GET http://target.test/p HTTP/1.1\r\nHost: old.invalid\r\nX-Pad: ${"A".repeat(23 * 1024)}\r\n\r\n`;
    const buf23 = Buffer.from(hdr23, "latin1");
    const out1 = await runTransform([buf23]);
    const out2 = await runTransform([buf23.subarray(0, 17 * 1024), buf23.subarray(17 * 1024)]);
    assert.equal(out1, out2);
    assert.ok(out1.includes("\r\nHost: target.test\r\n"), "M5: stale Host must be replaced with target.test");
    assert.equal(out1.includes("old.invalid"), false);

    // 70 KiB single-chunk header rejected
    const hdr70 = `GET http://target.test/ HTTP/1.1\r\nHost: target.test\r\nX-Pad: ${"B".repeat(70 * 1024)}\r\n\r\n`;
    await assert.rejects(
      () => runTransform([Buffer.from(hdr70, "latin1")]),
      (err: unknown) => err instanceof UpstreamConnectError && err.code === "HTTP_PROXY_HEADER_TOO_LARGE",
    );

    // Small header + 100 KiB trailing body succeeds
    const body100 = "C".repeat(100 * 1024);
    const withBody = `POST http://[::1]:8080/up HTTP/1.1\r\nHost: stale.invalid\r\nContent-Length: ${body100.length}\r\n\r\n${body100}`;
    const outBody = await runTransform([Buffer.from(withBody, "latin1")]);
    assert.ok(outBody.startsWith("POST /up HTTP/1.1\r\n"));
    assert.ok(outBody.includes("\r\nHost: [::1]:8080\r\n"), "M5: IPv6 brackets and non-80 port must be preserved");
    assert.ok(outBody.endsWith(body100));

    // Remote http-proxy.ts M5: absolute-form Host rebuilt from target URI (port 80 omitted)
    let seenHost = "";
    const target = http.createServer((req, res) => {
      seenHost = req.headers.host ?? "";
      res.writeHead(200, { "Content-Length": 2, Connection: "close" });
      res.end("ok");
    });
    const targetPort = await listen(target);
    const bridge = createHttpProxyServer({
      getConfig: () => baseConfig({ directDomains: ["127.0.0.1"], proxyDomains: [] }),
      getClassifierMode: () => "proc",
      classify: () => "terminal",
      acquireTunnel: () => Promise.reject(new Error("unused")),
      onConnectionStart: () => {},
      onConnectionEnd: () => {},
      onBytesUp: () => {},
      onBytesDown: () => {},
    });
    const netSrv = net.createServer({ allowHalfOpen: true }, (s) => bridge.acceptSocket(s));
    const proxyPort = await listen(netSrv);
    try {
      await new Promise<void>((resolveReq, rejectReq) => {
        const s = net.connect(proxyPort, "127.0.0.1");
        let resp = "";
        s.once("error", rejectReq);
        s.on("data", (c: Buffer) => {
          resp += c.toString("latin1");
        });
        s.once("end", () => {
          assert.ok(resp.startsWith("HTTP/1.1 200 "));
          resolveReq();
        });
        s.write(`GET http://127.0.0.1:${targetPort}/m5 HTTP/1.1\r\nHost: stale.invalid\r\nConnection: close\r\n\r\n`);
      });
      assert.equal(seenHost, `127.0.0.1:${targetPort}`, "Remote http-proxy must rebuild Host from target URI");
    } finally {
      bridge.close();
      await closeServer(netSrv);
      await closeServer(target);
    }
  });
});

describe("Suite 3 & 4 — Shutdown (H3) and bundled RemoteExtensionController (H4, H5, H6, M1, M2, M3)", () => {
  it("H3: daemon shutdown completes within bounded time against raw manual TCP peer that never sends FIN back", async () => {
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

      // Section 7.2: Raw manual AUTH handshake (NO MuxSession!) — deliberately keep write side open on FIN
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

  it("v0.2.2 H1–H4 & M1–M4: full-stage bundled extension.js fault injection, ownership, shared daemon & disabled-save", async () => {
    const harnessScript = `
      const Module = require("node:module");
      const assert = require("node:assert/strict");
      const net = require("node:net");
      const fs = require("node:fs");
      const os = require("node:os");
      const path = require("node:path");

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "at-ext-v022-"));
      const allocPort = async () => {
        const s = net.createServer();
        await new Promise((r) => s.listen(0, "127.0.0.1", r));
        const p = s.address().port;
        await new Promise((r) => s.close(r));
        return p;
      };
      const isPortOpen = (port) => new Promise((res) => {
        const s = net.connect(port, "127.0.0.1");
        s.once("connect", () => { s.destroy(); res(true); });
        s.once("error", () => res(false));
      });
      const waitUntil = async (fn, ms = 3000) => {
        const deadline = Date.now() + ms;
        while (Date.now() < deadline) {
          if (await fn()) return true;
          await new Promise((r) => setTimeout(r, 40));
        }
        return false;
      };

      const makeEnv = (initialCfg, initialState, hooks = {}) => {
        const globalCfg = { ...initialCfg };
        const globalStateMap = new Map(initialState);
        const commands = new Map();
        const cfgListeners = [];
        let panelBridge = null;
        const mockVscode = {
          env: {
            remoteName: "ssh-remote",
            language: "en",
            appRoot: tmpDir,
            asExternalUri: async (u) => u,
          },
          Uri: { parse: (s) => ({ toString: () => s }) },
          ConfigurationTarget: { Global: 1 },
          window: {
            createOutputChannel: () => ({ info() {}, warn() {}, error() {}, debug() {}, show() {}, dispose() {} }),
            showWarningMessage: async () => "Disable & Clean Up",
            showErrorMessage: async () => undefined,
            showInformationMessage: async () => undefined,
            showQuickPick: async () => undefined,
          },
          commands: {
            registerCommand: (id, fn) => { commands.set(id, fn); return { dispose() {} }; },
            executeCommand: async (id, arg) => {
              if (id === "antigravityTether.internal.local.connectTunnel") {
                return { ok: true, status: { state: "connected", localProxy: { host: "127.0.0.1", port: 7890, type: "http" }, tunnelEndpoint: null, rttMs: 1, activeStreams: 0, totalStreams: 0, bytesUp: 0, bytesDown: 0, connectedAt: Date.now(), reconnectAttempt: 0, lastError: null, pid: null } };
              }
              if (commands.has(id)) return commands.get(id)(arg);
              return undefined;
            },
          },
          workspace: {
            getConfiguration: (section) => ({
              get: (k, def) => (section + "." + k) in globalCfg ? globalCfg[section + "." + k] : def,
              inspect: (k) => ({ globalValue: globalCfg[section + "." + k] }),
              update: async (k, val) => {
                const full = section + "." + k;
                if (hooks.onConfigUpdate) await hooks.onConfigUpdate(full, val, globalCfg);
                if (val === undefined) delete globalCfg[full];
                else globalCfg[full] = val;
                for (const cb of cfgListeners) cb({ affectsConfiguration: (s) => full.startsWith(s) });
              },
            }),
            onDidChangeConfiguration: (cb) => { cfgListeners.push(cb); return { dispose() {} }; },
          },
        };
        const ctx = {
          extensionPath: tmpDir,
          extension: { packageJSON: { version: "0.2.2" } },
          subscriptions: [],
          globalState: {
            get: (k) => globalStateMap.get(k),
            update: async (k, v) => {
              if (hooks.onStateUpdate) await hooks.onStateUpdate(k, v);
              if (v === undefined) globalStateMap.delete(k);
              else globalStateMap.set(k, v);
            },
          },
        };
        const fireConfig = () => { for (const cb of cfgListeners) cb({ affectsConfiguration: (s) => s === "antigravityTether" }); };
        const setPanelBridge = (b) => { panelBridge = b; };
        const getPanelBridge = () => panelBridge;
        return { globalCfg, globalStateMap, commands, mockVscode, ctx, fireConfig, setPanelBridge, getPanelBridge };
      };

      const origLoad = Module._load;
      let activeMock = null;
      let activePanelHook = null;
      Module._load = function (request, parent, isMain) {
        if (request === "vscode") return activeMock;
        if (request === "./panel.js" && activePanelHook) {
          return {
            createTetherPanel: (bridge) => {
              activePanelHook(bridge);
              return { reveal() {}, postState() {}, dispose() {} };
            },
          };
        }
        return origLoad.apply(this, arguments);
      };
      const extPath = ${JSON.stringify(resolve("packages/remote/dist/extension.js"))};
      const loadFreshExt = () => {
        delete require.cache[require.resolve(extPath)];
        return require(extPath);
      };

      (async () => {
        const keepAlive = setTimeout(() => {}, 15_000);

        // --- Scenario A: H4 (no ownership record never touches user settings) ---
        {
          const p1 = await allocPort();
          const t1 = await allocPort();
          const env = makeEnv({
            "antigravityTether.remoteProxyPort": p1,
            "antigravityTether.tunnelPort": t1,
            "antigravityTether.autoConfigureHttpProxy": false,
            "http.proxy": "http://127.0.0.1:" + p1,
            "remote.portsAttributes": {
              [String(t1)]: { label: "UserDefined", onAutoForward: "silent", protocol: "https" },
            },
          }, []);
          activeMock = env.mockVscode;
          const ext = loadFreshExt();
          ext.activate(env.ctx);
          assert.equal(await waitUntil(() => isPortOpen(p1)), true, "Scenario A daemon should listen");
          await env.commands.get("antigravityTether.disableAndCleanup")();
          assert.equal(env.globalCfg["http.proxy"], "http://127.0.0.1:" + p1, "H4: unowned http.proxy must stay intact");
          assert.deepEqual(
            env.globalCfg["remote.portsAttributes"][String(t1)],
            { label: "UserDefined", onAutoForward: "silent", protocol: "https" },
            "H4: unowned onAutoForward must stay intact",
          );
          ext.deactivate();
        }

        // --- Scenario B: H2 (persistent portsAttributes failure must NOT loop-reconnect) + M2 (pre-persist) ---
        {
          const p1 = await allocPort();
          const t1 = await allocPort();
          let udsConnectCount = 0;
          const origNetConnect = net.createConnection;
          net.createConnection = function (...args) {
            if (typeof args[0] === "string" && args[0].endsWith(".sock")) udsConnectCount += 1;
            return origNetConnect.apply(this, args);
          };
          const env = makeEnv({
            "antigravityTether.remoteProxyPort": p1,
            "antigravityTether.tunnelPort": t1,
            "antigravityTether.autoConfigureHttpProxy": true,
          }, [], {
            onConfigUpdate: async (full) => {
              if (full === "remote.portsAttributes") throw new Error("readonly-settings");
            },
          });
          activeMock = env.mockVscode;
          const ext = loadFreshExt();
          ext.activate(env.ctx);
          assert.equal(await waitUntil(() => env.globalCfg["http.proxy"] === "http://127.0.0.1:" + p1), true, "http.proxy written");
          const initialConnects = udsConnectCount;
          await new Promise((r) => setTimeout(r, 1_300));
          net.createConnection = origNetConnect;
          assert.equal(udsConnectCount, initialConnects, "H2: persistent Machine config failure must NOT cause 1s reconnect storm");
          // M2: V2 ownership was persisted BEFORE Machine writes, so cleanup still strips http.proxy!
          assert.ok(env.globalStateMap.has("antigravityTether.savedMachineSettings.v2"), "M2: V2 backup must already exist before portsAttributes threw");
          await env.commands.get("antigravityTether.disableAndCleanup")();
          assert.equal(env.globalCfg["http.proxy"], undefined, "M2: pre-persisted backup restored http.proxy cleanly");
          ext.deactivate();
        }

        // --- Scenario C: H3 (rollback cfg.update failure still recovers old daemon), M1 (legacy v0.2.0 V2 snapshot), M3 (save while disabled), M4 (restore fail during disable) ---
        {
          const p1 = await allocPort();
          const t1 = await allocPort();
          const p2 = await allocPort();
          const p3 = await allocPort();
          let failProxyWrite = false;
          let failRollbackPortWrite = false;
          let failRestoreProxy = false;
          let proxyWriteFailed = false;
          let rollbackPortWriteFailed = false;
          const env = makeEnv({
            "antigravityTether.remoteProxyPort": p1,
            "antigravityTether.tunnelPort": t1,
            "antigravityTether.autoConfigureHttpProxy": true,
            "http.proxy": "http://127.0.0.1:" + p1,
            "remote.portsAttributes": {
              [String(t1)]: { label: "Antigravity Tether Tunnel", onAutoForward: "silent" },
            },
          }, [
            // M1: v0.2.0 V2 snapshot (no originalHadLabel) with protocol & requireLocalPort wiped by v0.2.0
            ["antigravityTether.savedMachineSettings.v2", {
              proxy: { existed: false, original: undefined, lastWritten: "http://127.0.0.1:" + p1 },
              noProxy: { existed: true, original: ["corp.internal"], addedEntries: [] },
              portAttributes: {
                [String(t1)]: {
                  existed: true,
                  original: { label: "custom", protocol: "https", requireLocalPort: true, onAutoForward: "notify" },
                  lastWrittenLabel: "Antigravity Tether Tunnel",
                },
              },
            }],
          ], {
            onConfigUpdate: async (full, val) => {
              if (failProxyWrite && full === "http.proxy") {
                failProxyWrite = false;
                proxyWriteFailed = true;
                throw new Error("sim-http-proxy-write-fail");
              }
              if (failRollbackPortWrite && full === "antigravityTether.remoteProxyPort" && val === p1) {
                failRollbackPortWrite = false;
                rollbackPortWriteFailed = true;
                throw new Error("sim-rollback-port-write-fail");
              }
              if (failRestoreProxy && full === "http.proxy" && val === undefined) {
                failRestoreProxy = false;
                throw new Error("sim-restore-fail");
              }
            },
          });
          activeMock = env.mockVscode;
          activePanelHook = env.setPanelBridge;
          const ext = loadFreshExt();
          ext.activate(env.ctx);
          assert.equal(await waitUntil(() => isPortOpen(p1)), true, "Scenario C initial daemon running");

          // H3: Fail new port switch AND fail rollback remoteProxyPort write -> old daemon p1 MUST STILL recover!
          failProxyWrite = true;
          failRollbackPortWrite = true;
          env.globalCfg["antigravityTether.remoteProxyPort"] = p2;
          env.fireConfig();
          assert.equal(
            await waitUntil(() => proxyWriteFailed && rollbackPortWriteFailed, 4_000),
            true,
            "H3: BOTH failProxyWrite and failRollbackPortWrite hooks must actually fire",
          );
          assert.equal(proxyWriteFailed, true, "H3: failProxyWrite hook must actually fire during port switch");
          assert.equal(rollbackPortWriteFailed, true, "H3: failRollbackPortWrite hook must actually fire during rollback");
          assert.equal(await waitUntil(() => isPortOpen(p1), 3_000), true, "H3: old daemon p1 must be recovered even when rollback cfg.update throws");
          assert.equal(await waitUntil(async () => !(await isPortOpen(p2)), 3_000), true, "H3: new port p2 must be stopped after rollback");

          // M1: Turn autoConfigureHttpProxy false -> recovers ALL 4 fields from v0.2.0 V2 snapshot!
          env.globalCfg["antigravityTether.remoteProxyPort"] = p1;
          env.globalCfg["antigravityTether.autoConfigureHttpProxy"] = false;
          env.fireConfig();
          assert.equal(await waitUntil(() => env.globalCfg["http.proxy"] === undefined), true, "M1/H6: http.proxy cleared");
          assert.deepEqual(
            env.globalCfg["remote.portsAttributes"][String(t1)],
            { label: "custom", protocol: "https", requireLocalPort: true, onAutoForward: "notify" },
            "M1: all 4 original fields from legacy v0.2.0 V2 snapshot must be restored",
          );

          // Re-enable autoConfigureHttpProxy so backup exists for M4
          env.globalCfg["antigravityTether.autoConfigureHttpProxy"] = true;
          env.fireConfig();
          assert.equal(await waitUntil(() => env.globalCfg["http.proxy"] === "http://127.0.0.1:" + p1), true);

          // M4: Fail http.proxy restore during disableAndCleanup -> daemon MUST STILL shut down and backup retained!
          failRestoreProxy = true;
          await env.commands.get("antigravityTether.disableAndCleanup")();
          assert.equal(await waitUntil(async () => !(await isPortOpen(p1))), true, "M4: daemon must shut down even when restoreMachineSettings throws");
          assert.ok(env.globalStateMap.has("antigravityTether.savedMachineSettings.v2"), "M4: backup retained after failed restore");

          // M3: Save new port p3 while disabled via panel bridge -> re-enable boots on p3!
          env.commands.get("antigravityTether.openPanel")();
          const bridge = env.getPanelBridge();
          assert.ok(bridge, "Panel bridge captured");
          const saveRes = await bridge.onSaveRemoteSettings({
            remoteProxyPort: p3,
            tunnelPort: t1,
            remoteIdleTimeoutMinutes: 15,
            bootQueueTimeoutMs: 12000,
            autoConfigureHttpProxy: false,
          });
          assert.equal(saveRes.pendingEnable, true, "M3: saving while disabled reports pendingEnable");
          await bridge.onReconnect();
          assert.equal(await waitUntil(() => isPortOpen(p3), 3_000), true, "M3: re-enabling must boot daemon on newly saved port p3");

          await env.commands.get("antigravityTether.disableAndCleanup")();
          ext.deactivate();
          activePanelHook = null;
        }

        // --- Scenario D: H1 (two windows sharing daemon — cancelling Window B must NOT kill Window A's daemon!) ---
        {
          const p1 = await allocPort();
          const t1 = await allocPort();
          const envA = makeEnv({
            "antigravityTether.remoteProxyPort": p1,
            "antigravityTether.tunnelPort": t1,
            "antigravityTether.autoConfigureHttpProxy": false,
          }, []);
          activeMock = envA.mockVscode;
          const extA = loadFreshExt();
          extA.activate(envA.ctx);
          assert.equal(await waitUntil(() => isPortOpen(p1)), true, "H1: Window A daemon listening");

          // Window B attaches to the SAME shared daemon (coldStart: false); wait deterministically for WELCOME before deactivating
          let winBWelcomeResolve;
          const winBWelcomeP = new Promise((res) => {
            winBWelcomeResolve = res;
          });
          const origNetConnect = net.createConnection;
          net.createConnection = function (...args) {
            const sock = origNetConnect.apply(this, args);
            if (typeof args[0] === "string" && args[0].endsWith(".sock")) {
              let buf = "";
              const onData = (c) => {
                buf += c.toString("utf8");
                if (buf.includes('"type":"WELCOME"')) {
                  sock.off("data", onData);
                  winBWelcomeResolve();
                }
              };
              sock.on("data", onData);
            }
            return sock;
          };
          const envB = makeEnv({
            "antigravityTether.remoteProxyPort": p1,
            "antigravityTether.tunnelPort": t1,
            "antigravityTether.autoConfigureHttpProxy": false,
          }, []);
          activeMock = envB.mockVscode;
          const extB = loadFreshExt();
          extB.activate(envB.ctx);
          try {
            await Promise.race([
              winBWelcomeP,
              new Promise((_, rej) => setTimeout(() => rej(new Error("Timed out waiting for Window B WELCOME")), 3_000)),
            ]);
          } finally {
            net.createConnection = origNetConnect;
          }
          extB.deactivate();
          await new Promise((r) => setTimeout(r, 200));
          assert.equal(await isPortOpen(p1), true, "H1: cancelling Window B MUST NOT shut down Window A's shared daemon");

          activeMock = envA.mockVscode;
          await envA.commands.get("antigravityTether.disableAndCleanup")();
          extA.deactivate();
        }

        clearTimeout(keepAlive);
        fs.rmSync(tmpDir, { recursive: true, force: true });
        process.stdout.write("EXT_HARNESS_OK");
      })().catch((err) => {
        console.error(err);
        process.exit(1);
      });
    `;

    const { spawn } = await import("node:child_process");
    const output = await new Promise<string>((resolveOut, rejectOut) => {
      const child = spawn(process.execPath, ["-e", harnessScript], {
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
      child.once("error", rejectOut);
      child.once("close", (code) => {
        if (code !== 0) {
          rejectOut(new Error(`Extension harness failed (${code}): ${err}`));
        } else {
          resolveOut(out);
        }
      });
    });
    assert.ok(output.includes("EXT_HARNESS_OK"), `Unexpected output: ${output}`);
  });
});

describe("Suite 5 — Deterministic /proc routing (H5), slow-IO logger (M7/L1) & real panel VM (L2)", () => {
  it("H5 & M6: terminal traffic stays direct on whitelisted domains during cooldown, while coalesced refresh detects fresh agy", async () => {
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
          s.write(`GET http://127.0.0.1:${targetPort}/agy HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\nConnection: close\r\n\r\n`);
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

  it("M7 & L1: delayed short fs.write preserves FIFO, maxQueueBytes bounds memory, 0644->0600, and getHealthInfo never double-counts bytes", async () => {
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

      // L1(v0.2.2): calling getHealthInfo()/getFileSizeBytes() while disk write completed before callback MUST NOT double-count or trigger premature rotation!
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
      assert.equal(existsSync(`${rotPath}.1`), false, "L1: diagnostic reads must not double-count currentFileBytes and trigger premature rotation");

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

  it("L2 (Section 7.5): real rendered panel.js webview script preserves in-flight edits across saveResult & state refresh", async () => {
    const vm = await import("node:vm");
    const Module = await import("node:module");
    const panelModPath = resolve("packages/remote/dist/panel.js");
    assert.ok(existsSync(panelModPath), "Build packages/remote/dist/panel.js before running tests");

    let renderedHtml = "";
    const mockVscode = {
      env: { language: "en" },
      ViewColumn: { Active: 1 },
      window: {
        createWebviewPanel: () => ({
          webview: {
            set html(v: string) {
              renderedHtml = v;
            },
            get html() {
              return renderedHtml;
            },
            onDidReceiveMessage: () => ({ dispose() {} }),
            postMessage: () => Promise.resolve(true),
          },
          reveal() {},
          onDidDispose: () => ({ dispose() {} }),
          dispose() {},
        }),
      },
    };
    const m = Module.default as unknown as {
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = m._load;
    m._load = function (request: string, parent: unknown, isMain: boolean) {
      if (request === "vscode") return mockVscode;
      return origLoad.call(this, request, parent, isMain);
    };
    try {
      const req = Module.createRequire(import.meta.url);
      delete req.cache[req.resolve(panelModPath)];
      const panelMod = req(panelModPath) as { createTetherPanel: (bridge: Record<string, unknown>) => { dispose(): void } };
      const ctrl = panelMod.createTetherPanel({
        getState: () => ({
          locale: "en",
          disabled: false,
          role: "leader",
          windowId: "w1",
          remoteStatus: null,
          runtimeConfig: baseConfig(),
          localStatus: null,
          localProbe: null,
          diagnostics: null,
          runningDiagnostics: false,
        }),
        onRefresh: async () => {},
        onToggleTerminalProxy: async () => {},
        onSetRoutingMode: async () => {},
        onSetLogLevel: async () => {},
        onSaveLocalProxy: async () => null,
        onProbeLocalProxy: async () => null,
        onSaveRemoteSettings: async () => ({ restarted: false }),
        onReconnect: async () => {},
        onRunDiagnostics: async () => ({}),
        onCopyDiagnosticsReport: async () => {},
        onShowRemoteLogs: async () => {},
        onShowLocalLogs: async () => {},
        onOpenSettings: async () => {},
        onDisableAndCleanup: async () => {},
      });
      ctrl.dispose();
    } finally {
      m._load = origLoad;
    }

    const scriptMatch = renderedHtml.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch?.[1], "Expected rendered inline webview script");

    // Minimal fake DOM to execute the real rendered panel script end-to-end
    interface FakeEl {
      id: string;
      value: string;
      checked: boolean;
      disabled: boolean;
      textContent: string;
      innerHTML: string;
      className: string;
      style: Record<string, string>;
      classList: { toggle(c: string, force?: boolean): void; add(c: string): void; remove(c: string): void };
      listeners: Map<string, Array<(ev?: unknown) => void>>;
      addEventListener(type: string, cb: (ev?: unknown) => void): void;
      dispatch(type: string, ev?: unknown): void;
      setAttribute(): void;
      querySelectorAll(): FakeEl[];
    }
    const elements = new Map<string, FakeEl>();
    const getEl = (id: string): FakeEl => {
      let el = elements.get(id);
      if (!el) {
        const classes = new Set<string>();
        el = {
          id,
          value: "",
          checked: false,
          disabled: false,
          textContent: "",
          innerHTML: "",
          className: "",
          style: {},
          classList: {
            toggle(c, force) {
              if (force === undefined) {
                if (classes.has(c)) classes.delete(c);
                else classes.add(c);
              } else if (force) classes.add(c);
              else classes.delete(c);
            },
            add(c) { classes.add(c); },
            remove(c) { classes.delete(c); },
          },
          listeners: new Map(),
          addEventListener(type, cb) {
            const list = this.listeners.get(type) ?? [];
            list.push(cb);
            this.listeners.set(type, list);
          },
          dispatch(type, ev) {
            for (const cb of this.listeners.get(type) ?? []) cb(ev ?? { target: this });
          },
          setAttribute() {},
          querySelectorAll() { return []; },
        };
        elements.set(id, el);
      }
      return el;
    };

    const posted: Array<Record<string, unknown>> = [];
    const windowListeners = new Map<string, Array<(ev: unknown) => void>>();
    const sandbox = {
      document: {
        getElementById: (id: string) => getEl(id),
        activeElement: null,
        querySelectorAll: () => [],
      },
      window: {
        addEventListener: (type: string, cb: (ev: unknown) => void) => {
          const list = windowListeners.get(type) ?? [];
          list.push(cb);
          windowListeners.set(type, list);
        },
      },
      acquireVsCodeApi: () => ({
        postMessage: (m: Record<string, unknown>) => posted.push(m),
      }),
      setTimeout,
      clearTimeout,
      console,
    };
    const sendToWebview = (data: unknown): void => {
      for (const cb of windowListeners.get("message") ?? []) cb({ data });
    };

    vm.runInNewContext(scriptMatch[1], sandbox);

    const mkState = (localPort: number) => ({
      locale: "en",
      disabled: false,
      role: "leader",
      windowId: "w1",
      remoteStatus: null,
      runtimeConfig: baseConfig(),
      localStatus: {
        state: "connected",
        localProxy: { host: "127.0.0.1", port: localPort, type: "http" },
        tunnelEndpoint: null,
        rttMs: 1,
        activeStreams: 0,
        totalStreams: 0,
        bytesUp: 0,
        bytesDown: 0,
        connectedAt: Date.now(),
        reconnectAttempt: 0,
        lastError: null,
        pid: 1,
      },
      localProbe: null,
      diagnostics: null,
      runningDiagnostics: false,
    });

    // 1. Initial state fills local proxy inputs
    sendToWebview({ type: "state", payload: mkState(7890) });
    assert.equal(getEl("in-proxy-port").value, "7890");

    // 2. User edits to 7891 and clicks Save
    getEl("in-proxy-port").value = "7891";
    getEl("in-proxy-port").dispatch("input");
    getEl("btn-save-local").dispatch("click");
    const saveMsg = posted.find((m) => m["type"] === "saveLocalProxy");
    assert.ok(saveMsg && typeof saveMsg["requestId"] === "string");
    assert.equal(getEl("btn-save-local").disabled, true);

    // 3. While save is in-flight, user edits to 7892!
    getEl("in-proxy-port").value = "7892";
    getEl("in-proxy-port").dispatch("input");

    // 4. First save succeeds -> button re-enables, BUT dirty stays true so incoming 7891 state MUST NOT overwrite 7892!
    sendToWebview({ type: "saveResult", target: "local", requestId: saveMsg["requestId"], ok: true, message: "Saved" });
    assert.equal(getEl("btn-save-local").disabled, false);
    sendToWebview({ type: "state", payload: mkState(7891) });
    assert.equal(getEl("in-proxy-port").value, "7892", "L2: in-flight user edit 7892 must NOT be overwritten by saveResult + state refresh");

    // 5. Spurious saveResult when pendingLocalSaveId === null MUST be ignored!
    sendToWebview({ type: "saveResult", target: "local", requestId: 999, ok: true, message: "Spurious" });
    sendToWebview({ type: "state", payload: mkState(7891) });
    assert.equal(getEl("in-proxy-port").value, "7892", "L2: null pendingLocalSaveId saveResult must not clear dirty");
  });
});
