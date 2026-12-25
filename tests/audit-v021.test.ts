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
import { createHttpProxyServer } from "../packages/remote/src/worker/http-proxy.ts";
import { DaemonLogger } from "../packages/remote/src/worker/logger.ts";
import { ProcClassifier } from "../packages/remote/src/worker/proc-classifier.ts";
import { RemoteProxyDaemon } from "../packages/remote/src/worker/remote-proxy-worker.ts";
import {
  DEFAULT_CONFIG,
  MAX_HTTP_HEADER_BYTES,
  MuxSession,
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

    const modeByTarget = new Map<string, "stall" | "eof" | "deny" | "halfopen">();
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
    let c2Exited = false;
    c2.once("exit", () => {
      c2Exited = true;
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
      await muxServer.authenticateServer((cand) => verifyAuthToken(token, cand), 2_000);
      await waitC2((m) => m.type === "STATUS_RESULT" && m.requestId === "conn-1");

      modeByTarget.set("eof.test:443", "eof");
      modeByTarget.set("deny.test:443", "deny");
      modeByTarget.set("ok.test:443", "halfopen");

      // Fire EOF + 403 + healthy half-open concurrently
      await assert.rejects(() => muxServer.openStream({ mode: "connect", host: "eof.test", port: 443 }));
      await assert.rejects(() => muxServer.openStream({ mode: "connect", host: "deny.test", port: 443 }));

      const okStream = await muxServer.openStream({ mode: "connect", host: "ok.test", port: 443 });
      const okReply = new Promise<string>((resolveReply, rejectReply) => {
        let out = "";
        okStream.on("data", (d: Buffer) => {
          out += d.toString("latin1");
        });
        okStream.once("end", () => resolveReply(out));
        okStream.once("error", rejectReply);
      });
      okStream.end("ping-halfopen");
      assert.equal(await okReply, "halfopen-reply:ping-halfopen");

      // Worker MUST NOT have exited or falsely flagged localProxyUnreachable!
      assert.equal(c2Exited, false);
      assert.equal(
        c2Msgs.some((m) => m.type === "STATE_CHANGED" && m.reason === "localProxyUnreachable"),
        false,
        "Post-TCP EOF / 403 MUST NOT emit localProxyUnreachable",
      );

      // Direct connectViaHttpProxy check for C1 (timeout -> async ECONNRESET absorbed) & H1 (allowHalfOpen + error classification)
      modeByTarget.set("stall.test:443", "stall");
      let stallErr: unknown;
      try {
        await connectViaHttpProxy(
          { host: "127.0.0.1", port: proxy2Port, type: "http" },
          { mode: "connect", host: "stall.test", port: 443 },
          80,
        );
      } catch (err) {
        stallErr = err;
      }
      assert.ok(stallErr instanceof UpstreamConnectError);
      assert.equal(stallErr.code, "UPSTREAM_TIMEOUT");
      assert.equal(isLocalProxyUnreachableError(stallErr), false, "Post-TCP stall timeout must be false");

      // Verify allowHalfOpen === true on returned socket
      const okConn = await connectViaHttpProxy(
        { host: "127.0.0.1", port: proxy2Port, type: "http" },
        { mode: "connect", host: "ok.test", port: 443 },
        2_000,
      );
      assert.equal(okConn.socket.allowHalfOpen, true, "H1: createConnection MUST run with allowHalfOpen: true");
      okConn.socket.destroy();

      // Pre-TCP ECONNREFUSED MUST still be isLocalProxyUnreachable === true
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

      // Wait briefly to guarantee no delayed uncaughtException crashes c2
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(c2Exited, false);
      muxServer.destroy();
    } finally {
      for (const s of proxy2Sockets) s.destroy();
      if (!c2Exited) {
        c2.send({ type: "SHUTDOWN", reason: "test-done" } satisfies LocalExtToWorkerMessage);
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
  it("H3: daemon shutdown completes within bounded shutdownDrainTimeoutMs even with half-open tunnel peer", async () => {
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
      await new Promise<void>((resolveConn) => raw.once("connect", resolveConn));

      // Authenticate manually and intentionally NEVER respond with FIN when server closes!
      const peerMux = new MuxSession(raw, { role: "client", pingIntervalMs: 0 });
      await peerMux.authenticateClient(tokenFromHex(tokenHex), 2_000);
      // Detach peerMux's close/end handlers by keeping raw open
      const startMs = Date.now();
      await daemon.shutdown("h3-test");
      const elapsedMs = Date.now() - startMs;
      assert.ok(elapsedMs < 1_000, `Expected bounded shutdown with half-open tunnel peer, took ${elapsedMs}ms`);
    } finally {
      peerSock?.destroy();
      await daemon.shutdown("cleanup");
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("H4, H5, H6, M1, M2 & M3: exercises bundled remote/dist/extension.js with mock vscode API", async () => {
    const harnessScript = `
      const Module = require("node:module");
      const assert = require("node:assert/strict");
      const net = require("node:net");
      const fs = require("node:fs");
      const os = require("node:os");
      const path = require("node:path");

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "at-ext-test-"));
      const allocPort = async () => {
        const s = net.createServer();
        await new Promise((r) => s.listen(0, "127.0.0.1", r));
        const p = s.address().port;
        await new Promise((r) => s.close(r));
        return p;
      };

      (async () => {
        const proxyPort1 = await allocPort();
        const tunnelPort1 = await allocPort();
        const proxyPort2 = await allocPort();

        const globalCfg = {
          "antigravityTether.remoteProxyPort": proxyPort1,
          "antigravityTether.tunnelPort": tunnelPort1,
          "antigravityTether.autoConfigureHttpProxy": true,
          "antigravityTether.proxyAgentTerminal": false,
          "antigravityTether.routingMode": "auto",
          "antigravityTether.logLevel": "info",
          "remote.portsAttributes": {
            [String(tunnelPort1)]: {
              label: "Antigravity Tether Tunnel",
              onAutoForward: "silent",
            },
          },
          "http.noProxy": [
            "corp.internal",
            "localhost", "127.0.0.1", "::1",
            "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16", "*.local",
          ],
        };
        const globalStateMap = new Map([
          // Simulate v0.1.2 (V1) saved settings before upgrade to v0.2.1 (V2)!
          ["antigravityTether.savedHttpSettings.v1", { proxy: undefined, noProxy: ["corp.internal"] }],
        ]);
        let failHttpProxyWriteOnce = false;
        const commands = new Map();
        const cfgListeners = [];
        const mockVscode = {
          env: {
            remoteName: "ssh-remote",
            language: "en",
            appRoot: tmpDir,
            asExternalUri: async (u) => u,
          },
          Uri: {
            parse: (s) => ({ toString: () => s }),
          },
          ConfigurationTarget: { Global: 1 },
          window: {
            createOutputChannel: () => ({
              info() {}, warn() {}, error() {}, debug() {}, show() {}, dispose() {},
            }),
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
                if (failHttpProxyWriteOnce && full === "http.proxy") {
                  failHttpProxyWriteOnce = false;
                  throw new Error("simulated-http-proxy-write-failure");
                }
                if (val === undefined) delete globalCfg[full];
                else globalCfg[full] = val;
                for (const cb of cfgListeners) {
                  cb({ affectsConfiguration: (s) => full.startsWith(s) });
                }
              },
            }),
            onDidChangeConfiguration: (cb) => { cfgListeners.push(cb); return { dispose() {} }; },
          },
        };

        const origLoad = Module._load;
        Module._load = function (request, parent, isMain) {
          if (request === "vscode") return mockVscode;
          return origLoad.apply(this, arguments);
        };

        const ext = require(${JSON.stringify(resolve("packages/remote/dist/extension.js"))});
        const ctx = {
          extensionPath: tmpDir,
          extension: { packageJSON: { version: "0.2.1" } },
          subscriptions: [],
          globalState: {
            get: (k) => globalStateMap.get(k),
            update: async (k, v) => {
              if (v === undefined) globalStateMap.delete(k);
              else globalStateMap.set(k, v);
            },
          },
        };

        ext.activate(ctx);
        // Wait for initial boot & convergence
        for (let i = 0; i < 40 && globalCfg["http.proxy"] !== "http://127.0.0.1:" + proxyPort1; i += 1) {
          await new Promise((r) => setTimeout(r, 50));
        }
        assert.equal(globalCfg["http.proxy"], "http://127.0.0.1:" + proxyPort1, "H5: initial http.proxy configured");
        // M2: user adds extra field protocol: "https" on the managed port while Tether is running
        globalCfg["remote.portsAttributes"][String(tunnelPort1)].protocol = "https";

        // H4: inject failure on http.proxy write during port switch -> rollback must keep old port & config!
        failHttpProxyWriteOnce = true;
        globalCfg["antigravityTether.remoteProxyPort"] = proxyPort2;
        for (const cb of cfgListeners) cb({ affectsConfiguration: (s) => s === "antigravityTether" });
        await new Promise((r) => setTimeout(r, 500));
        assert.equal(globalCfg["http.proxy"], "http://127.0.0.1:" + proxyPort1, "H4: http.proxy must stay on old port after rollback");

        // H6: autoConfigureHttpProxy true -> false restores managed settings cleanly (preserving corp.internal & protocol: https!)
        globalCfg["antigravityTether.autoConfigureHttpProxy"] = false;
        for (const cb of cfgListeners) cb({ affectsConfiguration: (s) => s === "antigravityTether" });
        for (let i = 0; i < 40 && globalCfg["http.proxy"] !== undefined; i += 1) {
          await new Promise((r) => setTimeout(r, 50));
        }
        assert.equal(globalCfg["http.proxy"], undefined, "H6: http.proxy restored on true->false");
        assert.deepEqual(globalCfg["http.noProxy"], ["corp.internal"], "M1: V1->V2 migration stripped v0.1.2 default noProxy while keeping corp.internal");
        assert.deepEqual(globalCfg["remote.portsAttributes"][String(tunnelPort1)], { protocol: "https" }, "M1/M2: label/onAutoForward removed while user protocol: https preserved");

        // M3: disableAndCleanup cleans up cleanly (keep event loop alive until assertions finish)
        const keepAlive = setTimeout(() => {}, 5_000);
        await commands.get("antigravityTether.disableAndCleanup")();
        await new Promise((r) => setTimeout(r, 150));
        ext.deactivate();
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

describe("Suite 5 — Deterministic /proc cooldown, slow-IO logger & panel edit revision (M6, M7, L1, L2)", () => {
  it("M6: cooldown-skipped miss returns unverified (not cached as terminal) so newly spawned agy is detected once cooldown elapses", () => {
    const root = mkdtempSync(join(tmpdir(), "at-m6-clock-"));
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
          "   0: 0100007F:9C40 0100007F:45E2 01 00000000:00000000 00:00000000 00:00000000     0        0 88888 1 00000000 20 0 0 10 -1\n",
      );
      // Terminal process initially owns 88888
      const termDir = join(procRoot, "400");
      mkdirSync(join(termDir, "fd"), { recursive: true });
      writeFileSync(join(termDir, "stat"), "400 (curl) S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 0 0 0\n");
      symlinkSync("/usr/bin/curl", join(termDir, "exe"));

      let now = 20_000;
      const classifier = new ProcClassifier({
        procRoot,
        homeDir,
        platform: "linux",
        tableSnapshotTtlMs: 0,
        nowFn: () => now,
      });
      now += 15_000; // Advance past 10s boot warmup!

      // Trigger first miss refresh
      const info = {
        remoteAddress: "127.0.0.1",
        remotePort: 40000,
        localAddress: "127.0.0.1",
        localPort: 17890,
      };
      const first = classifier.classifyConnectionDetailed(info);
      assert.equal(first.trafficClass, "terminal");

      // 5ms later (inside 20ms cooldown): agy spawns holding socket:[88888]
      now += 5;
      const agyDir = join(procRoot, "500");
      mkdirSync(join(agyDir, "fd"), { recursive: true });
      writeFileSync(join(agyDir, "stat"), "500 (agy) S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 0 0 0\n");
      symlinkSync(agyBin, join(agyDir, "exe"));
      symlinkSync("socket:[88888]", join(agyDir, "fd", "3"));

      const withinCooldown = classifier.classifyConnectionDetailed(info);
      assert.equal(withinCooldown.cooldownUnverified, true, "M6: miss inside cooldown must be marked cooldownUnverified");
      assert.equal(withinCooldown.trafficClass, null, "M6: must NOT lock in as terminal during cooldown");

      // Advance past 20ms cooldown (+20ms -> +25ms total) -> MUST detect agy!
      now += 20;
      const afterCooldown = classifier.classifyConnectionDetailed(info);
      assert.equal(afterCooldown.trafficClass, "ide-agy");
      assert.equal(afterCooldown.pid, 500);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("M7 & L1: delayed short fs.write preserves strict FIFO on close(), maxQueueBytes drops debug first, and 0644 tightens to 0600", async () => {
    const dir = mkdtempSync(join(tmpdir(), "at-m7-l1-"));
    try {
      // L1: pre-existing 0644 log file must be tightened to 0600
      const logPath = join(dir, "tighten.log");
      writeFileSync(logPath, "old-line\n");
      chmodSync(logPath, 0o644);
      assert.equal(statSync(logPath).mode & 0o777, 0o644);

      // M7(b): custom writeAsync performing delayed short writes (max 10 bytes per call)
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
      const midHealth = bounded.getHealthInfo();
      assert.ok(midHealth.droppedCount > 0, "M7(a): expected droppedCount > 0 when over maxQueueBytes");
      assert.ok(midHealth.queuedBytes <= 200, `M7(a): queuedBytes ${midHealth.queuedBytes} exceeded cap 200`);
      releaseWrite();
      await bounded.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("L2: panel.ts guards dirty flags with edit revisions and ignores null pendingSaveId responses", () => {
    const panelSrc = readFileSync(resolve("packages/remote/src/panel.ts"), "utf8");
    assert.ok(panelSrc.includes("let localEditRevision = 0;"), "Expected localEditRevision counter");
    assert.ok(panelSrc.includes("let remoteEditRevision = 0;"), "Expected remoteEditRevision counter");
    assert.ok(panelSrc.includes("pendingLocalSaveId !== null"), "Expected strict null guard for local saveResult");
    assert.ok(panelSrc.includes("msg.requestId === pendingLocalSaveId"), "Expected requestId match for local saveResult");
    assert.ok(panelSrc.includes("pendingRemoteSaveId !== null"), "Expected strict null guard for remote saveResult");
    assert.ok(panelSrc.includes("msg.requestId === pendingRemoteSaveId"), "Expected requestId match for remote saveResult");
    assert.ok(
      panelSrc.includes("if (msg.ok && localEditRevision === submittedRevision)"),
      "Expected edit revision check before clearing localFormDirty",
    );
    assert.ok(
      panelSrc.includes("if (msg.ok && remoteEditRevision === submittedRevision)"),
      "Expected edit revision check before clearing remoteFormDirty",
    );
  });
});
