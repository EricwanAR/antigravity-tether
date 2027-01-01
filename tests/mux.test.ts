import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { describe, it } from "node:test";
import {
  DEFAULT_NO_PROXY,
  FrameDecoder,
  FrameType,
  MUX_AUTH_TOKEN_LENGTH,
  MUX_HEADER_SIZE,
  MUX_MAX_PAYLOAD_SIZE,
  MuxOpenError,
  MuxProtocolError,
  MuxResetError,
  MuxSession,
  NdjsonFramer,
  PROTOCOL_VERSION,
  compareSemver,
  decodeAuthPayload,
  decodeErrorPayload,
  decodeOpenPayload,
  decodePingPayload,
  decodeWindowUpdatePayload,
  detectAntigravityVersion,
  encodeAuthPayload,
  encodeErrorPayload,
  encodeFrame,
  encodeOpenPayload,
  encodePingPayload,
  encodeWindowUpdatePayload,
  generateAuthToken,
  isVersionAtLeast,
  matchDomainPattern,
  matchesAnyPattern,
  mergeNoProxyEntries,
  normalizeHostname,
  parseSemver,
  parseTunnelUri,
  sendNdjson,
  sendNdjsonAsync,
  shouldBypassProxy,
  tokenFromHex,
  tokenToHex,
  verifyAuthToken,
} from "../packages/shared/src/index.ts";
import type { MuxSessionOptions } from "../packages/shared/src/index.ts";

interface TcpSessionPair {
  server: net.Server;
  clientSocket: net.Socket;
  serverSocket: net.Socket;
  client: MuxSession;
  serverSession: MuxSession;
  close: () => Promise<void>;
}

async function createTcpSessionPair(
  clientOpts?: Partial<MuxSessionOptions>,
  serverOpts?: Partial<MuxSessionOptions>,
): Promise<TcpSessionPair> {
  const server = net.createServer();
  const serverSocketPromise = new Promise<net.Socket>((resolve) => {
    server.once("connection", resolve);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");

  const clientSocket = net.createConnection({ host: "127.0.0.1", port: addr.port });
  await new Promise<void>((resolve, reject) => {
    clientSocket.once("connect", () => {
      clientSocket.off("error", reject);
      resolve();
    });
    clientSocket.once("error", reject);
  });

  const serverSocket = await serverSocketPromise;

  const client = new MuxSession(clientSocket, {
    role: "client",
    pingIntervalMs: 0,
    ...clientOpts,
  });
  const serverSession = new MuxSession(serverSocket, {
    role: "server",
    pingIntervalMs: 0,
    ...serverOpts,
  });

  const close = async (): Promise<void> => {
    client.destroy();
    serverSession.destroy();
    if (!clientSocket.destroyed) clientSocket.destroy();
    if (!serverSocket.destroyed) serverSocket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };

  return { server, clientSocket, serverSocket, client, serverSession, close };
}

function readAll(stream: NodeJS.ReadableStream): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    const onData = (chunk: Buffer | string): void => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    };
    const onEnd = (): void => {
      cleanup();
      resolve(Buffer.concat(chunks));
    };
    const onError = (err: Error): void => {
      cleanup();
      reject(err);
    };
    const cleanup = (): void => {
      stream.off("data", onData);
      stream.off("end", onEnd);
      stream.off("error", onError);
    };
    stream.on("data", onData);
    stream.once("end", onEnd);
    stream.once("error", onError);
  });
}

function waitForEvent(emitter: NodeJS.EventEmitter, event: string, timeoutMs = 5_000): Promise<unknown[]> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for event "${event}" after ${timeoutMs}ms`));
    }, timeoutMs);

    const onEvent = (...args: unknown[]): void => {
      cleanup();
      resolve(args);
    };
    const cleanup = (): void => {
      clearTimeout(timer);
      emitter.off(event, onEvent);
    };
    emitter.once(event, onEvent);
  });
}

describe("mux/protocol binary framing", () => {
  it("round-trips split byte-by-byte chunks and coalesced frames", () => {
    const f1 = encodeFrame(FrameType.DATA, 1, Buffer.from("hello world", "utf8"));
    const f2 = encodeFrame(FrameType.PING, 0, encodePingPayload(42, 123456789));
    const f3 = encodeFrame(FrameType.FIN, 7);
    const combined = Buffer.concat([f1, f2, f3]);

    // Split byte-by-byte
    const dec1 = new FrameDecoder();
    const out1 = [];
    for (let i = 0; i < combined.length; i += 1) {
      out1.push(...dec1.push(combined.subarray(i, i + 1)));
    }
    assert.equal(out1.length, 3);
    assert.equal(dec1.pendingBytes, 0);
    assert.equal(out1[0]?.type, FrameType.DATA);
    assert.equal(out1[0]?.streamId, 1);
    assert.equal(out1[0]?.payload.toString("utf8"), "hello world");
    assert.equal(out1[1]?.type, FrameType.PING);
    assert.deepEqual(decodePingPayload(out1[1]!.payload), { seq: 42, timestampMs: 123456789 });
    assert.equal(out1[2]?.type, FrameType.FIN);
    assert.equal(out1[2]?.streamId, 7);
    assert.equal(out1[2]?.payload.length, 0);

    // Coalesced single push
    const dec2 = new FrameDecoder();
    const out2 = dec2.push(combined);
    assert.equal(out2.length, 3);
    assert.equal(dec2.pendingBytes, 0);
  });

  it("rejects oversize payload, bad magic, bad version, and invalid frame type", () => {
    assert.throws(
      () => encodeFrame(FrameType.DATA, 1, Buffer.alloc(MUX_MAX_PAYLOAD_SIZE + 1)),
      (err: unknown) => err instanceof MuxProtocolError && err.code === "PAYLOAD_TOO_LARGE",
    );

    // Decoder oversize payload header
    const oversizeHeader = Buffer.alloc(MUX_HEADER_SIZE);
    oversizeHeader.writeUInt32BE(0x41545448, 0);
    oversizeHeader.writeUInt8(PROTOCOL_VERSION, 4);
    oversizeHeader.writeUInt8(FrameType.DATA, 5);
    oversizeHeader.writeUInt16BE(0, 6);
    oversizeHeader.writeUInt32BE(1, 8);
    oversizeHeader.writeUInt32BE(MUX_MAX_PAYLOAD_SIZE + 1, 12);
    const decOver = new FrameDecoder();
    assert.throws(
      () => decOver.push(oversizeHeader),
      (err: unknown) => err instanceof MuxProtocolError && err.code === "PAYLOAD_TOO_LARGE",
    );

    // Bad magic
    const badMagic = encodeFrame(FrameType.PING, 0);
    badMagic.writeUInt32BE(0xdeadbeef, 0);
    assert.throws(
      () => new FrameDecoder().push(badMagic),
      (err: unknown) => err instanceof MuxProtocolError && err.code === "BAD_MAGIC",
    );

    // Bad version
    const badVersion = encodeFrame(FrameType.PING, 0);
    badVersion.writeUInt8(PROTOCOL_VERSION + 1, 4);
    assert.throws(
      () => new FrameDecoder().push(badVersion),
      (err: unknown) => err instanceof MuxProtocolError && err.code === "UNSUPPORTED_VERSION",
    );

    // Unknown frame type
    const badType = encodeFrame(FrameType.PING, 0);
    badType.writeUInt8(0xff, 5);
    assert.throws(
      () => new FrameDecoder().push(badType),
      (err: unknown) => err instanceof MuxProtocolError && err.code === "INVALID_FRAME_TYPE",
    );
  });

  it("encodes and decodes OPEN, WINDOW_UPDATE, AUTH, and ERROR payloads", () => {
    const open = { mode: "connect" as const, host: "example.com", port: 443 };
    assert.deepEqual(decodeOpenPayload(encodeOpenPayload(open)), open);

    const openHttp = { mode: "http" as const, host: "::1", port: 8080 };
    assert.deepEqual(decodeOpenPayload(encodeOpenPayload(openHttp)), openHttp);

    assert.deepEqual(decodeWindowUpdatePayload(encodeWindowUpdatePayload(65536)), 65536);
    assert.throws(() => decodeWindowUpdatePayload(Buffer.alloc(4))); // increment 0

    const tok = generateAuthToken();
    assert.equal(tok.length, MUX_AUTH_TOKEN_LENGTH);
    assert.deepEqual(decodeAuthPayload(encodeAuthPayload(tok)), tok);
    const hex = tokenToHex(tok);
    assert.equal(hex.length, 64);
    assert.equal(verifyAuthToken(tok, tokenFromHex(hex)), true);
    const other = generateAuthToken();
    assert.equal(verifyAuthToken(tok, other), false);
    assert.equal(verifyAuthToken(tok, Buffer.alloc(16)), false);

    const errPayload = decodeErrorPayload(encodeErrorPayload("E_FAIL", "boom"));
    assert.deepEqual(errPayload, { code: "E_FAIL", message: "boom" });
  });
});

describe("MuxSession authentication", () => {
  it("succeeds with valid 256-bit token", async () => {
    const pair = await createTcpSessionPair();
    try {
      const token = generateAuthToken();
      await Promise.all([
        pair.serverSession.authenticateServer((candidate) => verifyAuthToken(token, candidate), 2_000),
        pair.client.authenticateClient(token, 2_000),
      ]);
      assert.equal(pair.client.isAuthenticated, true);
      assert.equal(pair.serverSession.isAuthenticated, true);
    } finally {
      await pair.close();
    }
  });

  it("rejects wrong token with AUTH_ERR and disconnects", async () => {
    const pair = await createTcpSessionPair();
    try {
      const expected = generateAuthToken();
      const wrong = generateAuthToken();

      const serverAuth = pair.serverSession.authenticateServer(
        (candidate) => verifyAuthToken(expected, candidate),
        2_000,
      );
      const clientAuth = pair.client.authenticateClient(wrong, 2_000);

      const [serverResult, clientResult] = await Promise.allSettled([serverAuth, clientAuth]);
      assert.equal(serverResult.status, "rejected");
      assert.ok(serverResult.reason instanceof MuxProtocolError);
      assert.equal(serverResult.reason.code, "INVALID_TOKEN");

      assert.equal(clientResult.status, "rejected");
      assert.ok(clientResult.reason instanceof MuxProtocolError);
      assert.equal(
        clientResult.reason.code,
        "INVALID_TOKEN",
        `Expected client to receive AUTH_ERR(INVALID_TOKEN), got ${clientResult.reason.code}: ${clientResult.reason.message}`,
      );
      assert.equal(pair.client.isClosed, true);
      assert.equal(pair.serverSession.isClosed, true);
    } finally {
      await pair.close();
    }
  });

  it("closes socket when server auth times out", async () => {
    const pair = await createTcpSessionPair();
    try {
      const expected = generateAuthToken();
      const closePromise = waitForEvent(pair.serverSocket, "close", 2_000);

      await assert.rejects(
        () =>
          pair.serverSession.authenticateServer(
            (candidate) => verifyAuthToken(expected, candidate),
            120,
          ),
        (err: unknown) => err instanceof MuxProtocolError && err.code === "AUTH_TIMEOUT",
      );

      await closePromise;
      assert.equal(pair.serverSession.isClosed, true);
      assert.equal(pair.serverSocket.destroyed, true);
    } finally {
      await pair.close();
    }
  });
});

describe("MuxSession concurrency, flow control, throughput, half-close, and keepalive", () => {
  it("handles 48 concurrent streams echoing distinct payloads without corruption", async () => {
    const pair = await createTcpSessionPair();
    try {
      const token = generateAuthToken();
      pair.serverSession.on("stream", (stream, _target, accept) => {
        accept();
        stream.on("error", () => {});
        stream.pipe(stream);
      });

      await Promise.all([
        pair.serverSession.authenticateServer((c) => verifyAuthToken(token, c), 2_000),
        pair.client.authenticateClient(token, 2_000),
      ]);

      const streamCount = 48;
      const tasks = Array.from({ length: streamCount }, async (_, idx) => {
        const payload = Buffer.alloc(16 * 1024 + idx * 137);
        for (let i = 0; i < payload.length; i += 1) {
          payload[i] = (idx * 31 + i * 17) & 0xff;
        }
        const expectedHash = createHash("sha256").update(payload).digest("hex");

        const stream = await pair.client.openStream({
          mode: idx % 2 === 0 ? "connect" : "http",
          host: `svc-${idx}.local`,
          port: 8000 + idx,
        });
        stream.on("error", () => {});

        const recvPromise = readAll(stream);
        stream.end(payload);
        const echoed = await recvPromise;
        const actualHash = createHash("sha256").update(echoed).digest("hex");
        assert.equal(actualHash, expectedHash, `Stream ${idx} payload mismatch`);
      });

      await Promise.all(tasks);
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(pair.client.activeStreamCount, 0);
      assert.equal(pair.serverSession.activeStreamCount, 0);
    } finally {
      await pair.close();
    }
  });

  it("enforces backpressure when consumer is slow and resumes cleanly on WINDOW_UPDATE", async () => {
    const initialWindowSize = 64 * 1024;
    const pair = await createTcpSessionPair(
      { initialWindowSize, windowUpdateThreshold: 32 * 1024, maxDataChunkSize: 8 * 1024 },
      { initialWindowSize, windowUpdateThreshold: 32 * 1024, maxDataChunkSize: 8 * 1024 },
    );
    try {
      const token = generateAuthToken();
      let serverStreamReady!: (stream: Duplex) => void;
      const serverStreamPromise = new Promise<Duplex>((resolve) => {
        serverStreamReady = resolve;
      });

      pair.serverSession.on("stream", (stream, _target, accept) => {
        accept();
        stream.pause();
        serverStreamReady(stream);
      });

      await Promise.all([
        pair.serverSession.authenticateServer((c) => verifyAuthToken(token, c), 2_000),
        pair.client.authenticateClient(token, 2_000),
      ]);

      const clientStream = await pair.client.openStream({
        mode: "connect",
        host: "slow.local",
        port: 443,
      });
      clientStream.on("error", () => {});
      const serverStream = await serverStreamPromise;

      // Write 256 KiB (4x initial window) while server is paused.
      const totalBytes = 256 * 1024;
      const payload = Buffer.alloc(totalBytes);
      for (let i = 0; i < totalBytes; i += 1) payload[i] = i & 0xff;
      const expectedHash = createHash("sha256").update(payload).digest("hex");

      let writeFinished = false;
      const writePromise = new Promise<void>((resolve, reject) => {
        clientStream.write(payload, (err) => {
          if (err) reject(err);
          else {
            writeFinished = true;
            resolve();
          }
        });
      });

      // Allow initial window to drain across TCP loopback.
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(writeFinished, false, "Sender should pause when peer window is exhausted");
      assert.equal(clientStream.currentSendWindow, 0, "Send window should be exhausted to 0");

      // Now slowly consume on server side so WINDOW_UPDATE frames resume sender.
      const receivedChunks: Buffer[] = [];
      const readDone = new Promise<void>((resolve, reject) => {
        serverStream.on("data", (chunk: Buffer) => {
          receivedChunks.push(chunk);
          serverStream.pause();
          setTimeout(() => serverStream.resume(), 5);
        });
        serverStream.once("end", () => resolve());
        serverStream.once("error", reject);
        serverStream.resume();
      });

      await writePromise;
      clientStream.end();
      await readDone;
      serverStream.end();
      await readAll(clientStream);

      const received = Buffer.concat(receivedChunks);
      assert.equal(received.length, totalBytes);
      assert.equal(createHash("sha256").update(received).digest("hex"), expectedHash);
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(pair.client.activeStreamCount, 0);
      assert.equal(pair.serverSession.activeStreamCount, 0);
    } finally {
      await pair.close();
    }
  });

  it("transfers 32 MB each direction (64 MB bidirectional) with matching SHA-256", async () => {
    const pair = await createTcpSessionPair();
    try {
      const token = generateAuthToken();
      const sizeBytes = 32 * 1024 * 1024;

      // Deterministic pseudo-random pattern buffers for fast generation (zero GC churn)
      const c2sPattern = Buffer.alloc(64 * 1024);
      const s2cPattern = Buffer.alloc(64 * 1024);
      for (let i = 0; i < c2sPattern.length; i += 1) {
        c2sPattern[i] = (i * 13 + 7) & 0xff;
        s2cPattern[i] = (i * 29 + 3) & 0xff;
      }

      const sendPattern = async (
        stream: NodeJS.WritableStream,
        pattern: Buffer,
        total: number,
      ): Promise<string> => {
        const hash = createHash("sha256");
        let sent = 0;
        while (sent < total) {
          const remaining = total - sent;
          const chunk = remaining >= pattern.length ? pattern : pattern.subarray(0, remaining);
          hash.update(chunk);
          sent += chunk.length;
          if (!stream.write(chunk)) {
            await waitForEvent(stream as NodeJS.EventEmitter, "drain", 15_000);
          }
        }
        stream.end();
        return hash.digest("hex");
      };

      const recvHash = (stream: NodeJS.ReadableStream): Promise<{ hash: string; bytes: number }> => {
        return new Promise((resolve, reject) => {
          const hash = createHash("sha256");
          let bytes = 0;
          stream.on("data", (chunk: Buffer | string) => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            hash.update(buf);
            bytes += buf.length;
          });
          stream.once("end", () => resolve({ hash: hash.digest("hex"), bytes }));
          stream.once("error", reject);
        });
      };

      let serverTask!: Promise<{ sentHash: string; recv: { hash: string; bytes: number } }>;
      pair.serverSession.on("stream", (stream, _target, accept) => {
        accept();
        serverTask = (async () => {
          const [sentHash, recv] = await Promise.all([
            sendPattern(stream, s2cPattern, sizeBytes),
            recvHash(stream),
          ]);
          return { sentHash, recv };
        })();
      });

      await Promise.all([
        pair.serverSession.authenticateServer((c) => verifyAuthToken(token, c), 2_000),
        pair.client.authenticateClient(token, 2_000),
      ]);

      const startMs = Date.now();
      const clientStream = await pair.client.openStream({
        mode: "connect",
        host: "bulk.local",
        port: 443,
      });

      const [clientSentHash, clientRecv, serverResult] = await Promise.all([
        sendPattern(clientStream, c2sPattern, sizeBytes),
        recvHash(clientStream),
        serverTask,
      ]);
      const elapsedMs = Date.now() - startMs;

      assert.equal(serverResult.recv.bytes, sizeBytes);
      assert.equal(serverResult.recv.hash, clientSentHash);
      assert.equal(clientRecv.bytes, sizeBytes);
      assert.equal(clientRecv.hash, serverResult.sentHash);
      assert.ok(elapsedMs < 30_000, `32MB bidirectional transfer took too long: ${elapsedMs}ms`);
    } finally {
      await pair.close();
    }
  });

  it("supports true FIN half-close in both client-first and server-first directions", async () => {
    const pair = await createTcpSessionPair();
    try {
      const token = generateAuthToken();
      await Promise.all([
        pair.serverSession.authenticateServer((c) => verifyAuthToken(token, c), 2_000),
        pair.client.authenticateClient(token, 2_000),
      ]);

      // Case 1: Client-first FIN
      pair.serverSession.once("stream", (stream, _target, accept) => {
        accept();
        void (async () => {
          const req = await readAll(stream);
          assert.equal(req.toString("utf8"), "client-half-close");
          await new Promise((r) => setTimeout(r, 40));
          stream.end("server-reply-after-client-fin");
        })();
      });

      const s1 = await pair.client.openStream({ mode: "connect", host: "hc1.local", port: 80 });
      s1.end("client-half-close");
      const r1 = await readAll(s1);
      assert.equal(r1.toString("utf8"), "server-reply-after-client-fin");

      // Case 2: Server-first FIN
      const serverDonePromise = new Promise<string>((resolve) => {
        pair.serverSession.once("stream", (stream, _target, accept) => {
          accept();
          stream.end("server-half-close");
          void readAll(stream).then((buf) => resolve(buf.toString("utf8")));
        });
      });

      const s2 = await pair.client.openStream({ mode: "connect", host: "hc2.local", port: 80 });
      const r2 = await readAll(s2);
      assert.equal(r2.toString("utf8"), "server-half-close");
      await new Promise((r) => setTimeout(r, 40));
      s2.end("client-reply-after-server-fin");
      assert.equal(await serverDonePromise, "client-reply-after-server-fin");

      // Case 3: for-await consumption preserves half-open writable side
      pair.serverSession.once("stream", (stream, _target, accept) => {
        accept();
        void (async () => {
          const parts: Buffer[] = [];
          for await (const chunk of stream) {
            parts.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          }
          assert.equal(Buffer.concat(parts).toString("utf8"), "for-await-req");
          assert.equal(stream.destroyed, false);
          stream.end("for-await-reply");
        })();
      });
      const s3 = await pair.client.openStream({ mode: "connect", host: "hc3.local", port: 80 });
      s3.end("for-await-req");
      const r3 = await readAll(s3);
      assert.equal(r3.toString("utf8"), "for-await-reply");

      await new Promise((r) => setTimeout(r, 20));
      assert.equal(pair.client.activeStreamCount, 0);
      assert.equal(pair.serverSession.activeStreamCount, 0);
    } finally {
      await pair.close();
    }
  });

  it("cleans up stream maps on abrupt RST and OPEN_ERR rejection", async () => {
    const pair = await createTcpSessionPair();
    try {
      const token = generateAuthToken();
      await Promise.all([
        pair.serverSession.authenticateServer((c) => verifyAuthToken(token, c), 2_000),
        pair.client.authenticateClient(token, 2_000),
      ]);

      // OPEN_ERR rejection
      pair.serverSession.once("stream", (_stream, _target, _accept, reject) => {
        reject("ECONNREFUSED", "target refused");
      });
      await assert.rejects(
        () => pair.client.openStream({ mode: "connect", host: "refused.local", port: 9999 }),
        (err: unknown) => err instanceof MuxOpenError && err.code === "ECONNREFUSED",
      );
      assert.equal(pair.client.activeStreamCount, 0);
      assert.equal(pair.serverSession.activeStreamCount, 0);

      // RST abort from server
      let serverStreamErr: unknown = null;
      const serverStreamRef = new Promise<void>((resolve) => {
        pair.serverSession.once("stream", (stream, _target, accept) => {
          accept();
          stream.on("error", (err: Error) => {
            serverStreamErr = err;
          });
          setTimeout(() => {
            stream.reset("aborted-by-server");
            resolve();
          }, 30);
        });
      });

      const s = await pair.client.openStream({ mode: "connect", host: "rst.local", port: 443 });
      const clientErrPromise = waitForEvent(s, "error", 2_000).then(([err]) => err);
      await serverStreamRef;
      const clientErr = await clientErrPromise;
      assert.ok(clientErr instanceof MuxResetError);
      assert.equal(clientErr.reason, "aborted-by-server");
      assert.ok(serverStreamErr === null || serverStreamErr instanceof MuxResetError);

      await new Promise((r) => setTimeout(r, 20));
      assert.equal(pair.client.activeStreamCount, 0);
      assert.equal(pair.serverSession.activeStreamCount, 0);
    } finally {
      await pair.close();
    }
  });

  it("measures PING/PONG RTT, detects dead peer timeout, and keeps silent streams alive", async () => {
    const pair = await createTcpSessionPair(
      { pingIntervalMs: 50, pingTimeoutMs: 500 },
      { pingIntervalMs: 50, pingTimeoutMs: 500 },
    );
    try {
      const token = generateAuthToken();
      let serverStream!: NodeJS.ReadWriteStream;
      const serverReady = new Promise<void>((resolve) => {
        pair.serverSession.once("stream", (stream, _target, accept) => {
          accept();
          serverStream = stream;
          resolve();
        });
      });

      await Promise.all([
        pair.serverSession.authenticateServer((c) => verifyAuthToken(token, c), 2_000),
        pair.client.authenticateClient(token, 2_000),
      ]);

      const rtts: number[] = [];
      pair.client.on("rtt", (rtt) => rtts.push(rtt));

      const clientStream = await pair.client.openStream({
        mode: "connect",
        host: "sse.local",
        port: 443,
      });
      await serverReady;

      // Keep stream completely silent across 6+ heartbeat intervals.
      await new Promise((r) => setTimeout(r, 320));
      assert.ok(rtts.length >= 3, `Expected at least 3 RTT samples, got ${rtts.length}`);
      assert.ok(pair.client.lastRttMs !== null && pair.client.lastRttMs >= 0);
      assert.equal(clientStream.destroyed, false);
      assert.equal(pair.client.activeStreamCount, 1);

      // Verify stream still carries bidirectional data after silent period.
      const replyPromise = readAll(clientStream);
      serverStream.once("data", (d: Buffer) => {
        assert.equal(d.toString("utf8"), "still-alive");
        serverStream.end("ack-alive");
      });
      clientStream.end("still-alive");
      assert.equal((await replyPromise).toString("utf8"), "ack-alive");
    } finally {
      await pair.close();
    }

    // Dead peer detection using a black-hole Duplex where PONG is never sent back.
    const blackHole = new Duplex({
      read() {},
      write(_chunk, _enc, cb) {
        cb();
      },
    });
    const deadSession = new MuxSession(blackHole, {
      role: "client",
      pingIntervalMs: 0,
      pingTimeoutMs: 120,
    });
    try {
      const errPromise = waitForEvent(deadSession, "error", 2_000).then(([err]) => err);
      deadSession.sendPing();
      const err = await errPromise;
      assert.ok(err instanceof MuxProtocolError);
      assert.equal(err.code, "PING_TIMEOUT");
      assert.equal(deadSession.isClosed, true);
    } finally {
      deadSession.destroy();
    }
  });
});

describe("shared utilities: version, domain, uri, and ipc/protocol", () => {
  it("evaluates ideVersion || antigravityVersion || version against 2.6.0", () => {
    const dir = mkdtempSync(join(tmpdir(), "at-version-test-"));
    try {
      assert.deepEqual(parseSemver("v2.6.1-rc.1"), {
        major: 2,
        minor: 6,
        patch: 1,
        prerelease: "rc.1",
      });
      assert.equal(compareSemver(parseSemver("2.6.0")!, parseSemver("2.6.0-beta.1")!), 1);
      assert.equal(isVersionAtLeast("2.6.0", "2.6.0"), true);
      assert.equal(isVersionAtLeast("2.5.9", "2.6.0"), false);

      // Precedence: ideVersion > antigravityVersion > version
      writeFileSync(
        join(dir, "product.json"),
        JSON.stringify({ ideVersion: "2.6.3", antigravityVersion: "2.4.0", version: "1.99.0" }),
      );
      const r1 = detectAntigravityVersion(dir);
      assert.equal(r1.sourceField, "ideVersion");
      assert.equal(r1.raw, "2.6.3");
      assert.equal(r1.meetsMinimum, true);
      assert.equal(r1.isAntigravityIde, true);
      assert.equal(r1.hostName, null);

      writeFileSync(
        join(dir, "product.json"),
        JSON.stringify({ antigravityVersion: "2.5.2", version: "2.7.0", nameLong: "Antigravity" }),
      );
      const r2 = detectAntigravityVersion(dir);
      assert.equal(r2.sourceField, "antigravityVersion");
      assert.equal(r2.raw, "2.5.2");
      assert.equal(r2.meetsMinimum, false);
      assert.equal(r2.isAntigravityIde, true);
      assert.equal(r2.hostName, "Antigravity");

      writeFileSync(join(dir, "product.json"), JSON.stringify({ version: "2.6.0" }));
      const r3 = detectAntigravityVersion(dir);
      assert.equal(r3.sourceField, "version");
      assert.equal(r3.meetsMinimum, true);
      assert.equal(r3.isAntigravityIde, true);
      assert.equal(r3.hostName, null);

      // Non-Antigravity host (VS Code): skips >= 2.6.0 minimum version gate
      writeFileSync(
        join(dir, "product.json"),
        JSON.stringify({
          applicationName: "code",
          nameShort: "Code",
          nameLong: "Visual Studio Code",
          version: "1.151.1",
        }),
      );
      const r4 = detectAntigravityVersion(dir);
      assert.equal(r4.sourceField, "version");
      assert.equal(r4.raw, "1.151.1");
      assert.equal(r4.isAntigravityIde, false);
      assert.equal(r4.hostName, "Visual Studio Code");
      assert.equal(r4.meetsMinimum, true);

      // Antigravity IDE identified via identity fields even without ideVersion/antigravityVersion
      writeFileSync(
        join(dir, "product.json"),
        JSON.stringify({
          applicationName: "antigravity",
          nameShort: "Antigravity",
          version: "2.5.0",
        }),
      );
      const r5 = detectAntigravityVersion(dir);
      assert.equal(r5.isAntigravityIde, true);
      assert.equal(r5.hostName, "Antigravity");
      assert.equal(r5.meetsMinimum, false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("matches domain wildcards, leading dots, IPv4 CIDR, and merges NO_PROXY", () => {
    assert.equal(normalizeHostname("[::1]:8080"), "::1");
    assert.equal(normalizeHostname("Example.COM.:443"), "example.com");
    assert.equal(normalizeHostname("2001:db8::1"), "2001:db8::1");

    assert.equal(matchDomainPattern("a.b.google.com", "*.google.com"), true);
    assert.equal(matchDomainPattern("google.com", "*.google.com"), false);
    assert.equal(matchDomainPattern("google.com", ".google.com"), true);
    assert.equal(matchDomainPattern("api.google.com", ".google.com"), true);
    assert.equal(matchDomainPattern("10.23.45.67", "10.0.0.0/8"), true);
    assert.equal(matchDomainPattern("172.16.0.1", "172.16.0.0/12"), true);
    assert.equal(matchDomainPattern("172.32.0.1", "172.16.0.0/12"), false);
    assert.equal(matchDomainPattern("192.168.1.99:8443", "192.168.0.0/16"), true);

    // v0.2.0 node:net BlockList: IPv6 CIDRs, bracketed IPv6, canonical equivalence, IPv4-mapped IPv6, invalid CIDRs
    assert.equal(matchDomainPattern("[::1]:8080", "::1/128"), true);
    assert.equal(matchDomainPattern("0:0:0:0:0:0:0:1", "::1"), true);
    assert.equal(matchDomainPattern("fd12:3456:789a::1", "fc00::/7"), true);
    assert.equal(matchDomainPattern("fe80::1", "fe80::/10"), true);
    assert.equal(matchDomainPattern("2001:db8::42", "[2001:db8::]/32"), true);
    assert.equal(matchDomainPattern("2001:db9::1", "2001:db8::/32"), false);
    assert.equal(matchDomainPattern("::ffff:10.1.2.3", "10.0.0.0/8"), true);
    assert.equal(matchDomainPattern("[::ffff:192.168.1.5]:443", "192.168.0.0/16"), true);
    assert.equal(matchDomainPattern("10.0.0.1", "10.0.0.0/33"), false);
    assert.equal(matchDomainPattern("2001:db8::1", "2001:db8::/129"), false);
    assert.equal(matchDomainPattern("not-an-ip", "10.0.0.0/8"), false);
    assert.equal(matchDomainPattern("10.0.0.1", "10.0.0.0/8/16"), false);

    assert.equal(shouldBypassProxy("localhost"), true);
    assert.equal(shouldBypassProxy("127.0.0.1"), true);
    assert.equal(shouldBypassProxy("[::1]"), true);
    assert.equal(shouldBypassProxy("fd00::1", ["fc00::/7"]), true);
    assert.equal(shouldBypassProxy("::ffff:10.2.3.4"), true);
    assert.equal(shouldBypassProxy("internal.local"), true);
    assert.equal(shouldBypassProxy("api.openai.com"), false);
    assert.equal(matchesAnyPattern("foo.googleapis.com", ["*.googleapis.com"]), true);

    const { merged: parts, added } = mergeNoProxyEntries("corp.example.com, LOCALHOST, 10.0.0.0/8", DEFAULT_NO_PROXY);
    assert.equal(parts[0], "corp.example.com");
    assert.equal(parts.filter((p) => p.toLowerCase() === "localhost").length, 1);
    assert.ok(parts.includes("::1"));
    assert.ok(parts.includes("192.168.0.0/16"));
    assert.ok(added.includes("::1"));
    assert.equal(added.some((p) => p.toLowerCase() === "localhost"), false);
  });

  it("parses mapped tunnel URIs and produces IPv4/IPv6 loopback candidates", () => {
    const p1 = parseTunnelUri("http://127.0.0.1:54321/");
    assert.equal(p1.host, "127.0.0.1");
    assert.equal(p1.port, 54321);
    assert.deepEqual(p1.candidates, [
      { host: "127.0.0.1", port: 54321 },
      { host: "::1", port: 54321 },
    ]);

    const p2 = parseTunnelUri("http://[::1]:17891");
    assert.equal(p2.host, "::1");
    assert.equal(p2.port, 17891);
    assert.deepEqual(p2.candidates, [
      { host: "::1", port: 17891 },
      { host: "127.0.0.1", port: 17891 },
    ]);

    const p3 = parseTunnelUri("http://localhost:29999");
    assert.deepEqual(p3.candidates, [
      { host: "127.0.0.1", port: 29999 },
      { host: "::1", port: 29999 },
      { host: "localhost", port: 29999 },
    ]);

    assert.throws(() => parseTunnelUri(""));
    assert.throws(() => parseTunnelUri("not-a-uri"));
  });

  it("handles NdjsonFramer split multi-byte UTF-8 chunks, malformed lines, and size limit", async () => {
    const messages: unknown[] = [];
    const errors: Error[] = [];
    const framer = new NdjsonFramer({
      maxLineBytes: 256,
      onMessage: (m) => messages.push(m),
      onError: (e) => errors.push(e),
    });

    const msg1 = { type: "LOG", message: "隧道已连接 🚀 测试 UTF-8" };
    const msg2 = { type: "PING", seq: 2 };
    const raw = Buffer.from(`${JSON.stringify(msg1)}\nnot-json\r\n${JSON.stringify(msg2)}\n`, "utf8");

    // Push 1 byte at a time to split every multi-byte UTF-8 character across chunk boundaries
    for (let i = 0; i < raw.length; i += 1) {
      framer.push(raw.subarray(i, i + 1));
    }

    assert.deepEqual(messages, [msg1, msg2]);
    assert.equal(errors.length, 1);

    // Oversized line recovery
    framer.push(Buffer.from(`${"x".repeat(300)}\n{"ok":true}\n`, "utf8"));
    assert.equal(errors.length, 2);
    assert.deepEqual(messages[2], { ok: true });

    // sendNdjson / sendNdjsonAsync round-trip
    const pt = new Duplex({
      read() {},
      write(chunk, _enc, cb) {
        this.push(chunk);
        cb();
      },
    });
    const collected: unknown[] = [];
    const rx = new NdjsonFramer({ onMessage: (m) => collected.push(m) });
    pt.on("data", (c: Buffer) => rx.push(c));
    assert.equal(sendNdjson(pt, { a: 1 }), true);
    await sendNdjsonAsync(pt, { b: "你好" });
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(collected, [{ a: 1 }, { b: "你好" }]);
  });
});

describe("v0.1.3 mux hardening (C1, H5, M1)", () => {
  it("C1: rejects openStream cleanly on coalesced OPEN_OK + RST without uncaught error and preserves OPEN_OK + DATA", async () => {
    const server = net.createServer();
    const serverSocketPromise = new Promise<net.Socket>((resolve) => {
      server.once("connection", resolve);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string");

    const clientSocket = net.createConnection({ host: "127.0.0.1", port: addr.port });
    await new Promise<void>((resolve, reject) => {
      clientSocket.once("connect", () => resolve());
      clientSocket.once("error", reject);
    });
    const serverSocket = await serverSocketPromise;

    const client = new MuxSession(clientSocket, { role: "client", pingIntervalMs: 0 });
    const serverDecoder = new FrameDecoder();

    try {
      serverSocket.on("data", (chunk: Buffer) => {
        for (const frame of serverDecoder.push(chunk)) {
          if (frame.type === FrameType.OPEN && frame.streamId === 1) {
            // Coalesced OPEN_OK + RST in ONE single TCP write!
            const coalesced = Buffer.concat([
              encodeFrame(FrameType.OPEN_OK, frame.streamId),
              encodeFrame(FrameType.RST, frame.streamId, encodeErrorPayload("RST", "instant-abort")),
            ]);
            serverSocket.write(coalesced);
          } else if (frame.type === FrameType.OPEN && frame.streamId === 3) {
            // Coalesced OPEN_OK + DATA + FIN in ONE single TCP write!
            const coalesced = Buffer.concat([
              encodeFrame(FrameType.OPEN_OK, frame.streamId),
              encodeFrame(FrameType.DATA, frame.streamId, Buffer.from("coalesced-ok")),
              encodeFrame(FrameType.FIN, frame.streamId),
            ]);
            serverSocket.write(coalesced);
          }
        }
      });

      await assert.rejects(
        () => client.openStream({ mode: "connect", host: "rst.test", port: 443 }),
        (err: unknown) => err instanceof MuxResetError && err.reason === "instant-abort",
      );
      assert.equal(client.activeStreamCount, 0);
      assert.equal(client.isClosed, false);

      // Session stays completely healthy: next coalesced OPEN_OK + DATA + FIN succeeds!
      const s2 = await client.openStream({ mode: "connect", host: "ok.test", port: 443 });
      const data = await readAll(s2);
      assert.equal(data.toString("utf8"), "coalesced-ok");
      s2.end();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(client.activeStreamCount, 0);
    } finally {
      client.destroy();
      serverSocket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("H5: tracks pendingAccepts, rejects duplicate streamIds, cancels on RST, and returns false from stale accept()", async () => {
    const pair = await createTcpSessionPair();
    try {
      const token = generateAuthToken();
      await Promise.all([
        pair.serverSession.authenticateServer((c) => verifyAuthToken(token, c), 2_000),
        pair.client.authenticateClient(token, 2_000),
      ]);

      let savedAccept!: () => boolean;
      let streamArrived!: () => void;
      const arrivedPromise = new Promise<void>((resolve) => {
        streamArrived = resolve;
      });
      pair.serverSession.once("stream", (_stream, _target, accept) => {
        savedAccept = accept;
        streamArrived();
      });

      // Open streamId 1 manually without accepting yet
      pair.clientSocket.write(
        encodeFrame(FrameType.OPEN, 1, encodeOpenPayload({ mode: "connect", host: "dup.local", port: 80 })),
      );
      await arrivedPromise;

      // Duplicate OPEN on same streamId while still in pendingAccepts must be rejected with OPEN_ERR
      const dupErrPromise = new Promise<boolean>((resolve) => {
        const origData = (chunk: Buffer): void => {
          // Wait for OPEN_ERR frame on raw socket
          if (chunk.includes(Buffer.from("INVALID_STREAM_ID"))) {
            pair.clientSocket.off("data", origData);
            resolve(true);
          }
        };
        pair.clientSocket.on("data", origData);
        setTimeout(() => resolve(false), 1_000);
      });
      pair.clientSocket.write(
        encodeFrame(FrameType.OPEN, 1, encodeOpenPayload({ mode: "connect", host: "dup.local", port: 80 })),
      );
      assert.equal(await dupErrPromise, true, "Duplicate pendingAccept streamId must return OPEN_ERR");

      // Send RST while unaccepted -> delayed accept() MUST return false!
      pair.clientSocket.write(encodeFrame(FrameType.RST, 1, encodeErrorPayload("RST", "client-cancelled")));
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(savedAccept(), false, "accept() after RST cancellation must return false");
      assert.equal(pair.serverSession.activeStreamCount, 0);
    } finally {
      await pair.close();
    }
  });

  it("M1: closes MuxSession immediately when allowHalfOpen main TCP socket receives FIN ('end')", async () => {
    const server = net.createServer({ allowHalfOpen: true });
    const serverSocketPromise = new Promise<net.Socket>((resolve) => {
      server.once("connection", resolve);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string");

    const clientSocket = net.createConnection({ host: "127.0.0.1", port: addr.port, allowHalfOpen: true });
    await new Promise<void>((resolve) => clientSocket.once("connect", resolve));
    const serverSocket = await serverSocketPromise;

    const serverSession = new MuxSession(serverSocket, {
      role: "server",
      pingIntervalMs: 60_000,
      pingTimeoutMs: 60_000,
    });
    serverSession.on("error", () => {});

    try {
      const closedPromise = waitForEvent(serverSession, "close", 1_000);
      // Client sends TCP FIN (half-close) on the main tunnel socket
      clientSocket.end();
      await closedPromise;
      assert.equal(serverSession.isClosed, true);
    } finally {
      serverSession.destroy();
      clientSocket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
