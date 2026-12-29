import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { LocalTunnelWorker } from "../packages/local/src/worker/local-tunnel-worker.ts";
import {
  connectDirect,
  connectUpstream,
  connectViaHttpProxy,
  connectViaSocks5Proxy,
  createHttpAbsoluteToOriginTransform,
  isLocalProxyUnreachableError,
  probeLocalProxy,
  UpstreamConnectError,
} from "../packages/local/src/worker/upstream.ts";
import { RemoteProxyDaemon } from "../packages/remote/src/worker/remote-proxy-worker.ts";
import { ProcClassifier } from "../packages/remote/src/worker/proc-classifier.ts";

function getPort(server: net.Server | http.Server): number {
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  return addr.port;
}

function listen(server: net.Server | http.Server, host = "127.0.0.1"): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => {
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

/**
 * Starts a raw binary TCP echo server (simulates TLS ClientHello / arbitrary L4 traffic).
 */
async function startBinaryEchoServer(): Promise<{ server: net.Server; port: number }> {
  const server = net.createServer((sock) => {
    sock.on("error", () => {});
    sock.pipe(sock);
  });
  const port = await listen(server);
  return { server, port };
}

/**
 * Starts a plain HTTP target echo server returning method, url, headers, and body as JSON.
 */
async function startHttpTargetServer(): Promise<{ server: http.Server; port: number }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const payload = JSON.stringify({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      });
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(payload),
        Connection: "close",
      });
      res.end(payload);
    });
  });
  const port = await listen(server);
  return { server, port };
}

/**
 * Starts a mock local HTTP proxy supporting both `CONNECT` and plain absolute-form HTTP forwarding.
 */
async function startMockHttpProxy(): Promise<{ server: http.Server; port: number }> {
  const server = http.createServer((req, res) => {
    // Plain HTTP absolute-form proxy request
    const urlStr = req.url ?? "";
    let parsed: URL;
    try {
      parsed = new URL(urlStr);
    } catch {
      res.writeHead(400);
      res.end("Bad absolute URI");
      return;
    }

    const upstreamReq = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port ? Number(parsed.port) : 80,
        path: `${parsed.pathname}${parsed.search}`,
        method: req.method,
        headers: {
          ...req.headers,
          host: parsed.host,
        },
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      },
    );
    upstreamReq.on("error", (err) => {
      if (!res.headersSent) {
        res.writeHead(502);
      }
      res.end(err.message);
    });
    req.pipe(upstreamReq);
  });

  server.on("connect", (req, clientSocket, head) => {
    clientSocket.on("error", () => {});
    const target = req.url ?? "";
    const lastColon = target.lastIndexOf(":");
    const rawHost = target.slice(0, lastColon);
    const host = rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
    const port = Number(target.slice(lastColon + 1));

    const upstream = net.connect(port, host, () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) {
        upstream.write(head);
      }
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on("error", () => {
      if (!clientSocket.destroyed) {
        clientSocket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
        clientSocket.destroy();
      }
    });
  });

  const port = await listen(server);
  return { server, port };
}

function formatIpv6(bytes: Buffer): string {
  const parts: string[] = [];
  for (let i = 0; i < 16; i += 2) {
    parts.push(bytes.readUInt16BE(i).toString(16));
  }
  return parts.join(":");
}

/**
 * Starts a mock RFC 1928 SOCKS5 server (NO AUTH) supporting IPv4, IPv6, and DOMAINNAME.
 * Records every requested `(atyp, host, port)` tuple for assertions.
 */
async function startMockSocks5Proxy(): Promise<{
  server: net.Server;
  port: number;
  requests: Array<{ atyp: number; host: string; port: number }>;
}> {
  const requests: Array<{ atyp: number; host: string; port: number }> = [];

  const server = net.createServer((clientSocket) => {
    clientSocket.on("error", () => {});
    let stage: "greeting" | "request" | "relay" = "greeting";
    let buf: Buffer = Buffer.alloc(0);

    const onData = (chunk: Buffer): void => {
      if (stage === "relay") return;
      buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);

      if (stage === "greeting") {
        if (buf.length < 2) return;
        const ver = buf[0];
        const nmethods = buf[1] ?? 0;
        if (ver !== 0x05) {
          clientSocket.destroy();
          return;
        }
        if (buf.length < 2 + nmethods) return;
        buf = buf.subarray(2 + nmethods);
        clientSocket.write(Buffer.from([0x05, 0x00]));
        stage = "request";
      }

      if (stage === "request") {
        if (buf.length < 4) return;
        const ver = buf[0];
        const cmd = buf[1];
        const atyp = buf[3] ?? 0;
        if (ver !== 0x05 || cmd !== 0x01) {
          clientSocket.write(Buffer.from([0x05, 0x07, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          clientSocket.destroy();
          return;
        }

        let offset = 4;
        let host = "";
        if (atyp === 0x01) {
          if (buf.length < offset + 4 + 2) return;
          host = `${buf[offset]}.${buf[offset + 1]}.${buf[offset + 2]}.${buf[offset + 3]}`;
          offset += 4;
        } else if (atyp === 0x04) {
          if (buf.length < offset + 16 + 2) return;
          host = formatIpv6(buf.subarray(offset, offset + 16));
          offset += 16;
        } else if (atyp === 0x03) {
          if (buf.length < offset + 1) return;
          const len = buf[offset] ?? 0;
          offset += 1;
          if (buf.length < offset + len + 2) return;
          host = buf.subarray(offset, offset + len).toString("utf8");
          offset += len;
        } else {
          clientSocket.write(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          clientSocket.destroy();
          return;
        }

        const port = buf.readUInt16BE(offset);
        offset += 2;
        const leftover = buf.subarray(offset);
        buf = Buffer.alloc(0);
        stage = "relay";
        clientSocket.off("data", onData);
        clientSocket.pause();

        requests.push({ atyp, host, port });

        const upstream = net.connect(port, host, () => {
          clientSocket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
          if (leftover.length > 0) {
            upstream.write(leftover);
          }
          clientSocket.pipe(upstream);
          upstream.pipe(clientSocket);
          clientSocket.resume();
        });
        upstream.on("error", () => {
          if (!clientSocket.destroyed) {
            clientSocket.write(Buffer.from([0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
            clientSocket.destroy();
          }
        });
      }
    };

    clientSocket.on("data", onData);
  });

  const port = await listen(server);
  return { server, port, requests };
}

function sendProxyConnectAndEcho(
  proxyPort: number,
  targetHost: string,
  targetPort: number,
  payload: Buffer,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(proxyPort, "127.0.0.1");
    let stage: "header" | "data" = "header";
    let headerBuf: Buffer = Buffer.alloc(0);
    const dataChunks: Buffer[] = [];
    let receivedBytes = 0;

    sock.once("error", reject);
    sock.once("connect", () => {
      const authority = targetHost.includes(":") ? `[${targetHost}]:${targetPort}` : `${targetHost}:${targetPort}`;
      sock.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
    });

    sock.on("data", (chunk: Buffer) => {
      if (stage === "header") {
        headerBuf = Buffer.concat([headerBuf, chunk]);
        const idx = headerBuf.indexOf("\r\n\r\n");
        if (idx === -1) return;
        const statusLine = headerBuf.subarray(0, idx).toString("latin1").split("\r\n")[0] ?? "";
        if (!statusLine.includes("200")) {
          sock.destroy();
          reject(new Error(`CONNECT failed: ${statusLine}`));
          return;
        }
        stage = "data";
        const rest = headerBuf.subarray(idx + 4);
        if (rest.length > 0) {
          dataChunks.push(rest);
          receivedBytes += rest.length;
        }
        sock.write(payload);
        if (receivedBytes >= payload.length) {
          sock.end();
          resolve(Buffer.concat(dataChunks));
        }
        return;
      }

      dataChunks.push(chunk);
      receivedBytes += chunk.length;
      if (receivedBytes >= payload.length) {
        sock.end();
        resolve(Buffer.concat(dataChunks));
      }
    });
  });
}

function sendProxyPlainHttp(
  proxyPort: number,
  method: string,
  targetUrl: string,
  body?: string,
  extraHeaders?: Record<string, string>,
): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve, reject) => {
    const u = new URL(targetUrl);
    const req = http.request(
      {
        host: "127.0.0.1",
        port: proxyPort,
        method,
        path: targetUrl,
        headers: {
          Host: u.host,
          ...(body ? { "Content-Length": String(Buffer.byteLength(body)) } : {}),
          ...extraHeaders,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

async function setupDaemonAndWorker(options: {
  localProxy: { host: string; port: number; type: "http" | "socks5" | "direct" };
  tunnelUriHost?: string;
  reconnectBaseDelayMs?: number;
}) {
  const dir = mkdtempSync(join(tmpdir(), "at-proxy-test-"));
  const socketPath = join(dir, "daemon.sock");

  // Use forceUnavailable + empty noProxy (no loopback bypass!) so tests route target loopback via tunnel!
  const classifier = new ProcClassifier({ forceUnavailable: true });
  const daemon = new RemoteProxyDaemon({
    remoteProxyPort: 0,
    tunnelPort: 0,
    socketPath,
    classifier,
    pingIntervalMs: 0,
    idleTimeoutMs: 60_000,
    bootQueueTimeoutMs: 5_000,
    config: {
      proxyAgentTerminal: true,
      noProxy: [],
      directDomains: [],
      proxyDomains: ["*"],
    },
  });

  await daemon.start();
  const tokenHex = daemon.issueFreshAuthToken();
  const worker = new LocalTunnelWorker({
    localProxy: options.localProxy,
    pingIntervalMs: 0,
    reconnectBaseDelayMs: options.reconnectBaseDelayMs ?? 50,
    reconnectMaxDelayMs: 200,
  });

  const uriHost = options.tunnelUriHost ?? "127.0.0.1";
  const tunnelUri = `http://${uriHost.includes(":") ? `[${uriHost}]` : uriHost}:${daemon.tunnelPort}`;
  await worker.connect({ tunnelUri, tokenHex });

  const cleanup = async (): Promise<void> => {
    worker.shutdown();
    await daemon.shutdown("test-done");
    rmSync(dir, { recursive: true, force: true });
  };

  return { daemon, worker, tokenHex, tunnelUri, cleanup };
}

describe("proxy upstream routing (HTTP & SOCKS5)", () => {
  it("forwards L4 CONNECT binary (TLS-like) and plain HTTP GET/POST via local HTTP proxy", async () => {
    const echo = await startBinaryEchoServer();
    const target = await startHttpTargetServer();
    const mockHttp = await startMockHttpProxy();
    const env = await setupDaemonAndWorker({
      localProxy: { host: "127.0.0.1", port: mockHttp.port, type: "http" },
    });

    try {
      // Raw TLS-like ClientHello bytes (zero TLS termination proof!)
      const tlsLike = Buffer.from([
        0x16, 0x03, 0x01, 0x00, 0x20, 0x01, 0x00, 0xde, 0xad, 0xbe, 0xef, 0x00, 0xff, 0x7f, 0x80,
      ]);
      const echoed = await sendProxyConnectAndEcho(env.daemon.proxyPort, "127.0.0.1", echo.port, tlsLike);
      assert.deepEqual(echoed, tlsLike);

      // Plain HTTP GET
      const getRes = await sendProxyPlainHttp(
        env.daemon.proxyPort,
        "GET",
        `http://127.0.0.1:${target.port}/hello?a=1`,
        undefined,
        { "X-Tether-Test": "http-get" },
      );
      assert.equal(getRes.statusCode, 200);
      const getJson = JSON.parse(getRes.body) as { method: string; url: string; headers: Record<string, string> };
      assert.equal(getJson.method, "GET");
      assert.equal(getJson.url, "/hello?a=1");
      assert.equal(getJson.headers["x-tether-test"], "http-get");

      // Plain HTTP POST with body
      const postRes = await sendProxyPlainHttp(
        env.daemon.proxyPort,
        "POST",
        `http://127.0.0.1:${target.port}/submit`,
        '{"msg":"hello-via-http"}',
        { "Content-Type": "application/json" },
      );
      assert.equal(postRes.statusCode, 200);
      const postJson = JSON.parse(postRes.body) as { method: string; body: string };
      assert.equal(postJson.method, "POST");
      assert.equal(postJson.body, '{"msg":"hello-via-http"}');
    } finally {
      await env.cleanup();
      await Promise.all([closeServer(echo.server), closeServer(target.server), closeServer(mockHttp.server)]);
    }
  });

  it("forwards L4 CONNECT binary and plain HTTP GET/POST via local SOCKS5 proxy (IPv4, IPv6, DOMAINNAME)", async () => {
    const echo = await startBinaryEchoServer();
    const target = await startHttpTargetServer();
    const mockSocks5 = await startMockSocks5Proxy();
    const env = await setupDaemonAndWorker({
      localProxy: { host: "127.0.0.1", port: mockSocks5.port, type: "socks5" },
    });

    try {
      // L4 CONNECT binary passthrough via SOCKS5 (IPv4)
      const tlsLike = Buffer.from([0x16, 0x03, 0x03, 0x00, 0x05, 0xca, 0xfe, 0xba, 0xbe, 0x42]);
      const echoed = await sendProxyConnectAndEcho(env.daemon.proxyPort, "127.0.0.1", echo.port, tlsLike);
      assert.deepEqual(echoed, tlsLike);
      assert.equal(mockSocks5.requests[0]?.atyp, 0x01);

      // Plain HTTP GET & POST via SOCKS5 (tests absolute-URI -> origin-form rewrite!)
      const getRes = await sendProxyPlainHttp(
        env.daemon.proxyPort,
        "GET",
        `http://127.0.0.1:${target.port}/socks?k=v`,
        undefined,
        { "X-Socks": "yes" },
      );
      assert.equal(getRes.statusCode, 200);
      const getJson = JSON.parse(getRes.body) as { method: string; url: string; headers: Record<string, string> };
      assert.equal(getJson.method, "GET");
      assert.equal(getJson.url, "/socks?k=v");
      assert.equal(getJson.headers["x-socks"], "yes");

      const postRes = await sendProxyPlainHttp(
        env.daemon.proxyPort,
        "POST",
        `http://127.0.0.1:${target.port}/socks-post`,
        "socks-body-payload",
        { "Content-Type": "text/plain" },
      );
      assert.equal(postRes.statusCode, 200);
      const postJson = JSON.parse(postRes.body) as { method: string; body: string };
      assert.equal(postJson.method, "POST");
      assert.equal(postJson.body, "socks-body-payload");

      // Direct SOCKS5 connector tests for DOMAINNAME (atyp 0x03) and IPv6 (atyp 0x04)
      const domainConn = await connectViaSocks5Proxy(
        { host: "127.0.0.1", port: mockSocks5.port, type: "socks5" },
        { mode: "connect", host: "localhost", port: echo.port },
      );
      domainConn.socket.destroy();
      assert.ok(mockSocks5.requests.some((r) => r.atyp === 0x03 && r.host === "localhost"));

      // Optional IPv6 echo check (handles hosts where ::1 is disabled gracefully)
      const echo6 = net.createServer((s) => s.pipe(s));
      let hasIpv6 = false;
      try {
        const p6 = await listen(echo6, "::1");
        hasIpv6 = true;
        const v6Conn = await connectViaSocks5Proxy(
          { host: "127.0.0.1", port: mockSocks5.port, type: "socks5" },
          { mode: "connect", host: "::1", port: p6 },
        );
        v6Conn.socket.destroy();
        assert.ok(mockSocks5.requests.some((r) => r.atyp === 0x04));
      } catch {
        assert.equal(hasIpv6, false);
      } finally {
        await closeServer(echo6);
      }
    } finally {
      await env.cleanup();
      await Promise.all([closeServer(echo.server), closeServer(target.server), closeServer(mockSocks5.server)]);
    }
  });

  it("supports mapped non-default tunnel port, loopback fallback, backoff reconnect, and probeLocalProxy", async () => {
    const mockHttp = await startMockHttpProxy();
    const mockSocks5 = await startMockSocks5Proxy();
    // Connect using `localhost` URI (tests loopback candidate fallback + non-default mapped port)
    const env = await setupDaemonAndWorker({
      localProxy: { host: "127.0.0.1", port: mockHttp.port, type: "http" },
      tunnelUriHost: "localhost",
      reconnectBaseDelayMs: 60,
    });

    try {
      const status = env.worker.getStatus();
      assert.equal(status.state, "connected");
      assert.equal(status.tunnelEndpoint?.port, env.daemon.tunnelPort);

      // Healthy & down probes for HTTP and SOCKS5
      const okHttp = await probeLocalProxy({ host: "127.0.0.1", port: mockHttp.port, type: "http" });
      assert.equal(okHttp.ok, true);
      assert.equal(okHttp.tcpReachable, true);
      assert.equal(okHttp.proxyHandshakeOk, true);

      const okSocks = await probeLocalProxy({ host: "127.0.0.1", port: mockSocks5.port, type: "socks5" });
      assert.equal(okSocks.ok, true);
      assert.equal(okSocks.proxyHandshakeOk, true);

      const unusedServer = net.createServer();
      const closedPort = await listen(unusedServer);
      await closeServer(unusedServer);
      const downProbe = await probeLocalProxy({ host: "127.0.0.1", port: closedPort, type: "http" }, 500);
      assert.equal(downProbe.ok, false);
      assert.equal(downProbe.tcpReachable, false);

      // Verify automatic backoff reconnect after forced tunnel drop
      const reconnectedPromise = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Worker did not reconnect")), 5_000);
        let sawReconnect = false;
        env.worker.on("stateChanged", (state) => {
          if (state === "reconnecting") sawReconnect = true;
          if (sawReconnect && state === "connected") {
            clearTimeout(timer);
            resolve();
          }
        });
      });

      // Drop server-side tunnel socket by replacing tunnel via daemon event: grab active session
      const rawDaemon = env.daemon as unknown as { tunnelSession?: { destroy: () => void } };
      assert.ok(rawDaemon.tunnelSession, "Expected active tunnelSession on daemon");
      rawDaemon.tunnelSession.destroy();

      await reconnectedPromise;
      assert.equal(env.worker.getStatus().state, "connected");
    } finally {
      await env.cleanup();
      await Promise.all([closeServer(mockHttp.server), closeServer(mockSocks5.server)]);
    }
  });

  it("distinguishes per-target 502/403 errors from genuine localProxyUnreachable and emits localProxyRecovered", async () => {
    const echo = await startBinaryEchoServer();
    // Healthy local HTTP proxy that rejects CONNECT with 502/403 based on target port
    const selectiveProxy = http.createServer();
    let rejectStatus = 502;
    selectiveProxy.on("connect", (req, clientSocket) => {
      clientSocket.on("error", () => {});
      const target = req.url ?? "";
      if (target.endsWith(`:${echo.port}`) && rejectStatus === 200) {
        const upstream = net.connect(echo.port, "127.0.0.1", () => {
          clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          upstream.pipe(clientSocket);
          clientSocket.pipe(upstream);
        });
        upstream.on("error", () => clientSocket.destroy());
      } else {
        clientSocket.write(`HTTP/1.1 ${rejectStatus} Rejected\r\n\r\n`);
        clientSocket.destroy();
      }
    });
    const proxyPort = await listen(selectiveProxy);

    const env = await setupDaemonAndWorker({
      localProxy: { host: "127.0.0.1", port: proxyPort, type: "http" },
    });

    const reasons: Array<string | undefined> = [];
    env.worker.on("stateChanged", (_state, _status, reason) => {
      reasons.push(reason);
    });

    try {
      // 1. Per-target 502 rejection MUST NOT emit localProxyUnreachable
      rejectStatus = 502;
      await assert.rejects(() =>
        sendProxyConnectAndEcho(env.daemon.proxyPort, "127.0.0.1", echo.port, Buffer.from("x")),
      );
      assert.equal(
        reasons.includes("localProxyUnreachable"),
        false,
        `Per-target 502 must not emit localProxyUnreachable, got: ${JSON.stringify(reasons)}`,
      );

      // 2. Per-target 403 rejection MUST NOT emit localProxyUnreachable
      rejectStatus = 403;
      await assert.rejects(() =>
        sendProxyConnectAndEcho(env.daemon.proxyPort, "127.0.0.1", echo.port, Buffer.from("x")),
      );
      assert.equal(
        reasons.includes("localProxyUnreachable"),
        false,
        `Per-target 403 must not emit localProxyUnreachable, got: ${JSON.stringify(reasons)}`,
      );

      // 3. Stop local proxy -> ECONNREFUSED MUST emit localProxyUnreachable
      await closeServer(selectiveProxy);
      await assert.rejects(() =>
        sendProxyConnectAndEcho(env.daemon.proxyPort, "127.0.0.1", echo.port, Buffer.from("x")),
      );
      assert.equal(
        reasons.includes("localProxyUnreachable"),
        true,
        `Expected localProxyUnreachable when local proxy is stopped, got: ${JSON.stringify(reasons)}`,
      );

      // 4. Restart local proxy on same port -> next healthy stream MUST emit localProxyRecovered
      rejectStatus = 200;
      await new Promise<void>((resolve, reject) => {
        selectiveProxy.once("error", reject);
        selectiveProxy.listen(proxyPort, "127.0.0.1", () => {
          selectiveProxy.off("error", reject);
          resolve();
        });
      });

      const echoed = await sendProxyConnectAndEcho(
        env.daemon.proxyPort,
        "127.0.0.1",
        echo.port,
        Buffer.from("recovered-ok"),
      );
      assert.equal(echoed.toString("utf8"), "recovered-ok");
      assert.equal(
        reasons.includes("localProxyRecovered"),
        true,
        `Expected localProxyRecovered after proxy restarted, got: ${JSON.stringify(reasons)}`,
      );
    } finally {
      await env.cleanup();
      await Promise.all([closeServer(echo.server), closeServer(selectiveProxy)]);
    }
  });

  it("M8: rejects single-chunk oversize HTTP CONNECT response headers and preserves 32 KiB trailing payload", async () => {
    const oversizeProxy = net.createServer((sock) => {
      sock.on("error", () => {});
      sock.once("data", () => {
        sock.write(`HTTP/1.1 200 Connection Established\r\nX-Pad: ${"A".repeat(20 * 1024)}\r\n\r\n`);
      });
    });
    const oversizePort = await listen(oversizeProxy);

    const trailingPayload = Buffer.alloc(32 * 1024, 0x5a);
    const trailingProxy = net.createServer((sock) => {
      sock.on("error", () => {});
      sock.once("data", () => {
        const header = Buffer.from("HTTP/1.1 200 Connection Established\r\n\r\n", "latin1");
        sock.write(Buffer.concat([header, trailingPayload]));
      });
    });
    const trailingPort = await listen(trailingProxy);

    try {
      await assert.rejects(
        () =>
          connectViaHttpProxy(
            { host: "127.0.0.1", port: oversizePort, type: "http" },
            { mode: "connect", host: "example.com", port: 443 },
          ),
        (err: unknown) => err instanceof UpstreamConnectError && err.code === "HTTP_PROXY_HEADER_TOO_LARGE",
      );

      const conn = await connectViaHttpProxy(
        { host: "127.0.0.1", port: trailingPort, type: "http" },
        { mode: "connect", host: "example.com", port: 443 },
      );
      assert.deepEqual(conn.initialData, trailingPayload);
      conn.socket.destroy();
    } finally {
      await Promise.all([closeServer(oversizeProxy), closeServer(trailingProxy)]);
    }
  });

  it("H5 & M10: destroys orphan upstream sockets after reconnect and ignores stale proxy revision errors", async () => {
    const echo = await startBinaryEchoServer();
    // Delayed proxy that waits before sending 200 Connection Established
    const pendingSockets: net.Socket[] = [];
    let releaseDelay: (() => void) | null = null;
    const delayedProxy = net.createServer((sock) => {
      sock.on("error", () => {});
      pendingSockets.push(sock);
      sock.once("data", () => {
        if (releaseDelay) {
          sock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          sock.pipe(sock);
        }
      });
    });
    const delayedPort = await listen(delayedProxy);

    const env = await setupDaemonAndWorker({
      localProxy: { host: "127.0.0.1", port: delayedPort, type: "http" },
      reconnectBaseDelayMs: 40,
    });

    const reasons: Array<string | undefined> = [];
    env.worker.on("stateChanged", (_state, _status, reason) => {
      reasons.push(reason);
    });

    try {
      // Fire CONNECT through tunnel -> blocks in connectUpstream on delayedProxy
      const reqPromise = sendProxyConnectAndEcho(
        env.daemon.proxyPort,
        "127.0.0.1",
        echo.port,
        Buffer.from("orphan-test"),
      ).catch(() => null);

      await new Promise((r) => setTimeout(r, 40));

      // Change local proxy config to a closed port (bumps proxyConfigRevision & resets proxyMarkedUnreachable)
      const unused = net.createServer();
      const deadPort = await listen(unused);
      await closeServer(unused);
      env.worker.updateLocalProxy({ host: "127.0.0.1", port: deadPort, type: "http" });

      // Drop old tunnel session so old handleIncomingStream becomes stale
      const rawDaemon = env.daemon as unknown as { tunnelSession?: { destroy: () => void } };
      rawDaemon.tunnelSession?.destroy();

      // Release delayed proxy response -> orphan MUST be destroyed, activeStreams MUST stay 0, no stale unreachable event!
      releaseDelay = () => {};
      for (const s of pendingSockets) {
        if (!s.destroyed) {
          s.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        }
      }

      await reqPromise;
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(env.worker.getStatus().activeStreams, 0);
      assert.equal(reasons.includes("localProxyUnreachable"), false);
    } finally {
      for (const s of pendingSockets) s.destroy();
      await env.cleanup();
      await Promise.all([closeServer(echo.server), closeServer(delayedProxy)]);
    }
  });

  it("v0.2.0: distinguishes SOCKS5 per-target rejection from proxy unreachable and rewrites HTTP/1.1 requests", async () => {
    // 1. Mock SOCKS5 server rejecting CONNECT target with 0x05 (connection refused)
    const rejectTargetSocks = net.createServer((sock) => {
      sock.on("error", () => {});
      sock.once("data", () => {
        sock.write(Buffer.from([0x05, 0x00])); // NO AUTH accepted
        sock.once("data", () => {
          sock.write(Buffer.from([0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
        });
      });
    });
    const rejectPort = await listen(rejectTargetSocks);

    // 2. Non-SOCKS5 / bad greeting server -> MUST be classified as localProxyUnreachable = true
    const badGreetingSocks = net.createServer((sock) => {
      sock.on("error", () => {});
      sock.once("data", () => {
        sock.write(Buffer.from([0x04, 0x00])); // wrong version
      });
    });
    const badPort = await listen(badGreetingSocks);

    try {
      let targetErr: unknown;
      try {
        await connectViaSocks5Proxy(
          { host: "127.0.0.1", port: rejectPort, type: "socks5" },
          { mode: "connect", host: "refused.example.test", port: 443 },
        );
      } catch (err) {
        targetErr = err;
      }
      assert.ok(targetErr instanceof UpstreamConnectError);
      assert.equal(isLocalProxyUnreachableError(targetErr), false, "Per-target SOCKS5 rejection must NOT mark local proxy unreachable");

      let greetingErr: unknown;
      try {
        await connectViaSocks5Proxy(
          { host: "127.0.0.1", port: badPort, type: "socks5" },
          { mode: "connect", host: "example.test", port: 443 },
        );
      } catch (err) {
        greetingErr = err;
      }
      assert.ok(greetingErr instanceof UpstreamConnectError);
      assert.equal(isLocalProxyUnreachableError(greetingErr), true, "Bad SOCKS5 greeting MUST mark local proxy unreachable");

      // 3. Transform rewrites absolute-form to origin-form and strips Proxy-Connection
      const transform = createHttpAbsoluteToOriginTransform();
      const rewrittenPromise = new Promise<string>((resolve, reject) => {
        const chunks: Buffer[] = [];
        transform.on("data", (c: Buffer) => chunks.push(c));
        transform.once("end", () => resolve(Buffer.concat(chunks).toString("latin1")));
        transform.once("error", reject);
      });
      transform.end(
        "GET http://example.com/path?x=1 HTTP/1.1\r\nHost: example.com\r\nProxy-Connection: keep-alive\r\nX-Keep: yes\r\n\r\n",
      );
      const rewritten = await rewrittenPromise;
      assert.ok(rewritten.startsWith("GET /path?x=1 HTTP/1.1\r\n"));
      assert.equal(rewritten.toLowerCase().includes("proxy-connection:"), false);
      assert.ok(rewritten.includes("X-Keep: yes"));

      // 4. Rejects non-CONNECT https:// URI (M9)
      const httpsTransform = createHttpAbsoluteToOriginTransform();
      const httpsErrPromise = new Promise<Error>((resolve) => {
        httpsTransform.once("error", resolve);
      });
      httpsTransform.write("GET https://example.com/secret HTTP/1.1\r\nHost: example.com\r\n\r\n");
      const httpsErr = await httpsErrPromise;
      assert.ok(httpsErr instanceof UpstreamConnectError);
      assert.equal(httpsErr.code, "UNSUPPORTED_HTTPS_PROXY_REQUEST");
    } finally {
      await Promise.all([closeServer(rejectTargetSocks), closeServer(badGreetingSocks)]);
    }
  });

  it("direct mode forwards L4 CONNECT binary and plain HTTP GET/POST via local OS stack without any local proxy", async () => {
    const echo = await startBinaryEchoServer();
    const target = await startHttpTargetServer();

    // Closed port proves direct mode never dials localProxyHost:localProxyPort
    const unused = net.createServer();
    const deadPort = await listen(unused);
    await closeServer(unused);

    const env = await setupDaemonAndWorker({
      localProxy: { host: "127.0.0.1", port: deadPort, type: "direct" },
    });

    try {
      // Raw TLS-like ClientHello bytes via CONNECT
      const tlsLike = Buffer.from([
        0x16, 0x03, 0x03, 0x00, 0x10, 0xde, 0xad, 0xbe, 0xef, 0x01, 0x02, 0x03, 0x04,
      ]);
      const echoed = await sendProxyConnectAndEcho(env.daemon.proxyPort, "127.0.0.1", echo.port, tlsLike);
      assert.deepEqual(echoed, tlsLike);

      // Plain HTTP GET (absolute-form rewritten to origin-form, Proxy-Connection stripped)
      const getRes = await sendProxyPlainHttp(
        env.daemon.proxyPort,
        "GET",
        `http://127.0.0.1:${target.port}/direct-get?ok=1`,
        undefined,
        { "X-Direct": "yes", "Proxy-Connection": "keep-alive" },
      );
      assert.equal(getRes.statusCode, 200);
      const getJson = JSON.parse(getRes.body) as { method: string; url: string; headers: Record<string, string> };
      assert.equal(getJson.method, "GET");
      assert.equal(getJson.url, "/direct-get?ok=1");
      assert.equal(getJson.headers["x-direct"], "yes");
      assert.equal(getJson.headers["proxy-connection"], undefined);

      // Plain HTTP POST with body
      const postRes = await sendProxyPlainHttp(
        env.daemon.proxyPort,
        "POST",
        `http://127.0.0.1:${target.port}/direct-post`,
        '{"mode":"direct"}',
        { "Content-Type": "application/json" },
      );
      assert.equal(postRes.statusCode, 200);
      const postJson = JSON.parse(postRes.body) as { method: string; body: string };
      assert.equal(postJson.method, "POST");
      assert.equal(postJson.body, '{"mode":"direct"}');

      // Optional IPv6 bracketed literal check via connectDirect
      const echo6 = net.createServer((s) => s.pipe(s));
      let hasIpv6 = false;
      try {
        const p6 = await listen(echo6, "::1");
        hasIpv6 = true;
        const v6Conn = await connectDirect({ mode: "connect", host: "[::1]", port: p6 });
        v6Conn.socket.destroy();
      } catch {
        assert.equal(hasIpv6, false);
      } finally {
        await closeServer(echo6);
      }
    } finally {
      await env.cleanup();
      await Promise.all([closeServer(echo.server), closeServer(target.server)]);
    }
  });

  it("direct mode probe succeeds without dialing local proxy and per-target failure never marks localProxyUnreachable", async () => {
    const unusedProxy = net.createServer();
    const deadProxyPort = await listen(unusedProxy);
    await closeServer(unusedProxy);

    const unusedTarget = net.createServer();
    const deadTargetPort = await listen(unusedTarget);
    await closeServer(unusedTarget);

    // 1. probeLocalProxy in direct mode succeeds immediately with latencyMs = null
    const probe = await probeLocalProxy({ host: "127.0.0.1", port: deadProxyPort, type: "direct" });
    assert.equal(probe.ok, true);
    assert.equal(probe.tcpReachable, true);
    assert.equal(probe.proxyHandshakeOk, true);
    assert.equal(probe.latencyMs, null);
    assert.equal(probe.error, null);
    assert.equal(probe.localProxy.type, "direct");

    // 2. connectUpstream in direct mode classifies closed target as non-localProxyUnreachable
    let directErr: unknown;
    try {
      await connectUpstream(
        { host: "127.0.0.1", port: deadProxyPort, type: "direct" },
        { mode: "connect", host: "127.0.0.1", port: deadTargetPort },
      );
    } catch (err) {
      directErr = err;
    }
    assert.ok(directErr instanceof UpstreamConnectError);
    assert.equal(directErr.code, "DIRECT_CONNECT_FAILED");
    assert.equal(isLocalProxyUnreachableError(directErr), false);

    // 3. End-to-end through LocalTunnelWorker: target ECONNREFUSED must NOT emit localProxyUnreachable
    const env = await setupDaemonAndWorker({
      localProxy: { host: "127.0.0.1", port: deadProxyPort, type: "direct" },
    });
    const reasons: Array<string | undefined> = [];
    env.worker.on("stateChanged", (_state, _status, reason) => {
      reasons.push(reason);
    });

    try {
      await assert.rejects(
        () => sendProxyConnectAndEcho(env.daemon.proxyPort, "127.0.0.1", deadTargetPort, Buffer.from("fail")),
        /CONNECT failed: HTTP\/1\.1 502/,
      );
      assert.equal(
        reasons.includes("localProxyUnreachable"),
        false,
        `Direct per-target failure MUST NOT emit localProxyUnreachable, got: ${JSON.stringify(reasons)}`,
      );
    } finally {
      await env.cleanup();
    }
  });

  it("hot-switches an active tunnel from unreachable HTTP proxy to direct mode and back without reconnecting", async () => {
    const echo = await startBinaryEchoServer();
    const mockHttp = await startMockHttpProxy();

    const unused = net.createServer();
    const deadPort = await listen(unused);
    await closeServer(unused);

    const env = await setupDaemonAndWorker({
      localProxy: { host: "127.0.0.1", port: deadPort, type: "http" },
    });
    const reasons: Array<string | undefined> = [];
    env.worker.on("stateChanged", (_state, _status, reason) => {
      reasons.push(reason);
    });

    try {
      // Initial broken HTTP proxy triggers localProxyUnreachable
      await assert.rejects(
        () => sendProxyConnectAndEcho(env.daemon.proxyPort, "127.0.0.1", echo.port, Buffer.from("down")),
        /CONNECT failed: HTTP\/1\.1 502/,
      );
      assert.equal(reasons.includes("localProxyUnreachable"), true);

      // Hot-switch to direct without dropping tunnel
      env.worker.updateLocalProxy({ host: "127.0.0.1", port: deadPort, type: "direct" });
      assert.equal(env.worker.getStatus().state, "connected");
      assert.equal(env.worker.getStatus().localProxy.type, "direct");

      const directEchoed = await sendProxyConnectAndEcho(
        env.daemon.proxyPort,
        "127.0.0.1",
        echo.port,
        Buffer.from("via-direct-hot-switch"),
      );
      assert.equal(directEchoed.toString("utf8"), "via-direct-hot-switch");

      // Hot-switch back to working HTTP proxy
      env.worker.updateLocalProxy({ host: "127.0.0.1", port: mockHttp.port, type: "http" });
      const httpEchoed = await sendProxyConnectAndEcho(
        env.daemon.proxyPort,
        "127.0.0.1",
        echo.port,
        Buffer.from("via-http-hot-switch"),
      );
      assert.equal(httpEchoed.toString("utf8"), "via-http-hot-switch");
    } finally {
      await env.cleanup();
      await Promise.all([closeServer(echo.server), closeServer(mockHttp.server)]);
    }
  });
});
