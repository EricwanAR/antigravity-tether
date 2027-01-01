import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { existsSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import {
  connectViaHttpProxy,
  createHttpAbsoluteToOriginTransform,
  isLocalProxyUnreachableError,
  UpstreamConnectError,
} from "../packages/local/src/worker/upstream.ts";
import { createHttpProxyServer } from "../packages/remote/src/worker/http-proxy.ts";
import {
  DEFAULT_CONFIG,
  MAX_HTTP_HEADER_BYTES,
  MuxSession,
  generateAuthToken,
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

describe("Bundled local-tunnel-worker CONNECT failure matrix", () => {
  it("survives CONNECT stall, EOF, and non-200 while keeping allowHalfOpen and concurrent streams healthy", async () => {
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

describe("HTTP takeover timeouts and header chunking boundaries", () => {
  it("returns 408 on incomplete initial and 2nd Keep-Alive headers while keeping silent CONNECT open", async () => {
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
        s.write(
          `GET http://127.0.0.1:${targetPort}/first HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\nConnection: keep-alive\r\n\r\n`,
        );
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

  it("SOCKS5 transform accepts 23/64 KiB headers identically in 1 or 2 chunks, rejects >64 KiB, and rebuilds Host", async () => {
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
        s.write(
          `GET http://127.0.0.1:${targetPort}/m5 HTTP/1.1\r\nHost: stale.invalid\r\nConnection: close\r\n\r\n`,
        );
      });
      assert.equal(seenHost, `127.0.0.1:${targetPort}`, "Remote http-proxy must rebuild Host from target URI");
    } finally {
      bridge.close();
      await closeServer(netSrv);
      await closeServer(target);
    }
  });
});
