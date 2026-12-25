import net from "node:net";
import { Transform } from "node:stream";
import type { TransformCallback } from "node:stream";
import type { LocalProbeResult, LocalProxyConfig, OpenTarget } from "@antigravity-tether/shared";

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_PROBE_TIMEOUT_MS = 3_000;
const MAX_HTTP_HEADER_BYTES = 16 * 1024;
const HEADER_TERMINATOR = Buffer.from("\r\n\r\n", "ascii");
const LINE_TERMINATOR = Buffer.from("\r\n", "ascii");

const LOCAL_PROXY_UNREACHABLE_CODES = new Set([
  "PROXY_TCP_CONNECT_FAILED",
  "PROXY_CONNECT_TIMEOUT",
  "SOCKS5_GREETING_FAILED",
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EADDRNOTAVAIL",
]);

export class UpstreamConnectError extends Error {
  readonly code: string;
  readonly isLocalProxyUnreachable: boolean;

  constructor(code: string, message: string, isLocalProxyUnreachable = false) {
    super(message);
    this.name = "UpstreamConnectError";
    this.code = code;
    this.isLocalProxyUnreachable = isLocalProxyUnreachable;
  }
}

/**
 * Returns `true` ONLY when the error indicates the local upstream proxy itself
 * is unreachable (TCP connect failed/timed out or SOCKS5 greeting failed),
 * NOT when the local proxy responded with a per-target error (e.g. HTTP 502/403/504
 * or SOCKS5 target host unreachable).
 */
export function isLocalProxyUnreachableError(err: unknown): boolean {
  if (err instanceof UpstreamConnectError) {
    return err.isLocalProxyUnreachable || LOCAL_PROXY_UNREACHABLE_CODES.has(err.code);
  }
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === "string" && LOCAL_PROXY_UNREACHABLE_CODES.has(code);
  }
  return false;
}

export interface UpstreamConnection {
  socket: net.Socket;
  /** Leftover bytes read past the proxy handshake response, if any. */
  initialData: Buffer;
  /** Optional outbound stream transform (used for SOCKS5 HTTP absolute-URI -> origin-form rewrite). */
  outboundTransform?: Transform;
}

/**
 * Formats `host:port`, bracketing raw IPv6 literals if not already bracketed.
 */
export function formatHostPort(host: string, port: number): string {
  const trimmed = host.trim();
  if (trimmed.includes(":") && !trimmed.startsWith("[") && !trimmed.endsWith("]")) {
    return `[${trimmed}]:${port}`;
  }
  return `${trimmed}:${port}`;
}

function unbracketHost(host: string): string {
  const trimmed = host.trim();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseIpv4Bytes(ip: string): Buffer {
  const parts = ip.split(".");
  if (parts.length !== 4) {
    throw new UpstreamConnectError("INVALID_TARGET", `Invalid IPv4 address: ${ip}`);
  }
  const out = Buffer.allocUnsafe(4);
  for (let i = 0; i < 4; i += 1) {
    const octet = Number(parts[i]);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) {
      throw new UpstreamConnectError("INVALID_TARGET", `Invalid IPv4 octet in: ${ip}`);
    }
    out[i] = octet;
  }
  return out;
}

/**
 * Parses a full, compressed (`::`), or IPv4-mapped IPv6 address into 16 raw bytes.
 */
export function parseIpv6Bytes(rawIp: string): Buffer {
  // Strip optional zone ID (e.g. fe80::1%eth0)
  const zoneIdx = rawIp.indexOf("%");
  const ip = (zoneIdx === -1 ? rawIp : rawIp.slice(0, zoneIdx)).toLowerCase();

  const doubleColonParts = ip.split("::");
  if (doubleColonParts.length > 2) {
    throw new UpstreamConnectError("INVALID_TARGET", `Invalid IPv6 address: ${rawIp}`);
  }

  const parseSide = (side: string): number[] => {
    if (side.length === 0) {
      return [];
    }
    const groups = side.split(":");
    const words: number[] = [];
    for (let i = 0; i < groups.length; i += 1) {
      const part = groups[i];
      if (part === undefined || part.length === 0) {
        throw new UpstreamConnectError("INVALID_TARGET", `Invalid IPv6 group in: ${rawIp}`);
      }
      if (part.includes(".")) {
        // IPv4-mapped tail must be the last group
        if (i !== groups.length - 1) {
          throw new UpstreamConnectError("INVALID_TARGET", `Invalid IPv4-mapped IPv6: ${rawIp}`);
        }
        const v4 = parseIpv4Bytes(part);
        words.push(v4.readUInt16BE(0), v4.readUInt16BE(2));
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(part)) {
          throw new UpstreamConnectError("INVALID_TARGET", `Invalid IPv6 hex group "${part}" in: ${rawIp}`);
        }
        words.push(parseInt(part, 16));
      }
    }
    return words;
  };

  let allWords: number[];
  if (doubleColonParts.length === 2) {
    const left = parseSide(doubleColonParts[0] ?? "");
    const right = parseSide(doubleColonParts[1] ?? "");
    const missing = 8 - (left.length + right.length);
    if (missing < 1) {
      throw new UpstreamConnectError("INVALID_TARGET", `Invalid compressed IPv6 address: ${rawIp}`);
    }
    allWords = [...left, ...new Array<number>(missing).fill(0), ...right];
  } else {
    allWords = parseSide(doubleColonParts[0] ?? "");
    if (allWords.length !== 8) {
      throw new UpstreamConnectError("INVALID_TARGET", `Invalid IPv6 group count: ${rawIp}`);
    }
  }

  const out = Buffer.allocUnsafe(16);
  for (let i = 0; i < 8; i += 1) {
    out.writeUInt16BE(allWords[i] ?? 0, i * 2);
  }
  return out;
}

function encodeSocks5TargetAddress(host: string): Buffer {
  const cleanHost = unbracketHost(host);
  if (cleanHost.length === 0) {
    throw new UpstreamConnectError("INVALID_TARGET", "Target host must not be empty");
  }

  if (net.isIPv4(cleanHost)) {
    const out = Buffer.allocUnsafe(5);
    out[0] = 0x01;
    parseIpv4Bytes(cleanHost).copy(out, 1);
    return out;
  }

  if (net.isIPv6(cleanHost)) {
    const out = Buffer.allocUnsafe(17);
    out[0] = 0x04;
    parseIpv6Bytes(cleanHost).copy(out, 1);
    return out;
  }

  const domainBuf = Buffer.from(cleanHost, "utf8");
  if (domainBuf.length > 255) {
    throw new UpstreamConnectError(
      "INVALID_TARGET",
      `SOCKS5 hostname exceeds 255 bytes (${domainBuf.length}): ${cleanHost}`,
    );
  }

  const out = Buffer.allocUnsafe(2 + domainBuf.length);
  out[0] = 0x03;
  out[1] = domainBuf.length;
  domainBuf.copy(out, 2);
  return out;
}

function describeSocks5ReplyCode(rep: number): string {
  switch (rep) {
    case 0x01:
      return "general SOCKS server failure";
    case 0x02:
      return "connection not allowed by ruleset";
    case 0x03:
      return "network unreachable";
    case 0x04:
      return "host unreachable";
    case 0x05:
      return "connection refused";
    case 0x06:
      return "TTL expired";
    case 0x07:
      return "command not supported";
    case 0x08:
      return "address type not supported";
    default:
      return `unknown SOCKS5 reply code 0x${rep.toString(16).padStart(2, "0")}`;
  }
}

function connectTcp(host: string, port: number, timeoutMs: number): Promise<net.Socket> {
  return new Promise<net.Socket>((resolve, reject) => {
    const socket = net.createConnection({
      host,
      port,
      allowHalfOpen: true,
    });
    socket.setNoDelay(true);

    let settled = false;
    const cleanup = (): void => {
      if (timer !== null) {
        clearTimeout(timer);
      }
      socket.off("connect", onConnect);
      socket.off("error", onError);
      socket.off("close", onClose);
    };

    const fail = (err: UpstreamConnectError): void => {
      if (settled) return;
      settled = true;
      cleanup();
      if (!socket.destroyed) {
        socket.destroy();
      }
      reject(err);
    };

    const onConnect = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(socket);
    };

    const onError = (err: Error): void => {
      fail(
        new UpstreamConnectError(
          "PROXY_TCP_CONNECT_FAILED",
          `Failed to connect to local proxy ${formatHostPort(host, port)}: ${err.message}`,
          true,
        ),
      );
    };

    const onClose = (): void => {
      fail(
        new UpstreamConnectError(
          "PROXY_TCP_CONNECT_FAILED",
          `Connection to local proxy ${formatHostPort(host, port)} closed before establishing`,
          true,
        ),
      );
    };

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            fail(
              new UpstreamConnectError(
                "PROXY_CONNECT_TIMEOUT",
                `Timed out connecting to local proxy ${formatHostPort(host, port)} after ${timeoutMs}ms`,
                true,
              ),
            );
          }, timeoutMs)
        : null;

    socket.once("connect", onConnect);
    socket.once("error", onError);
    socket.once("close", onClose);
  });
}

/**
 * Buffered exact-byte reader over a `net.Socket` that preserves leftover bytes
 * for seamless handoff to streaming passthrough after handshake completes.
 */
class SocketHandshakeReader {
  private readonly socket: net.Socket;
  private buffer: Buffer = Buffer.alloc(0);
  private closed = false;
  private closeError: Error | null = null;
  private waiter: {
    needBytes: number;
    resolve: () => void;
    reject: (err: Error) => void;
  } | null = null;

  private readonly onDataBound: (chunk: Buffer) => void;
  private readonly onEndBound: () => void;
  private readonly onCloseBound: () => void;
  private readonly onErrorBound: (err: Error) => void;

  constructor(socket: net.Socket) {
    this.socket = socket;
    this.onDataBound = (chunk: Buffer) => this.handleData(chunk);
    this.onEndBound = () => this.handleClose(new Error("Upstream proxy closed connection during handshake"));
    this.onCloseBound = () => this.handleClose(new Error("Upstream proxy socket closed during handshake"));
    this.onErrorBound = (err: Error) => this.handleClose(err);

    this.socket.on("data", this.onDataBound);
    this.socket.on("end", this.onEndBound);
    this.socket.on("close", this.onCloseBound);
    this.socket.on("error", this.onErrorBound);
  }

  private handleData(chunk: Buffer): void {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    if (this.waiter && this.buffer.length >= this.waiter.needBytes) {
      const w = this.waiter;
      this.waiter = null;
      w.resolve();
    }
  }

  private handleClose(err: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.closeError = err;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w.reject(err);
    }
  }

  async readExact(count: number, deadlineMs: number): Promise<Buffer> {
    while (this.buffer.length < count) {
      if (this.closed) {
        throw new UpstreamConnectError(
          "UPSTREAM_HANDSHAKE_EOF",
          this.closeError?.message ?? "Unexpected EOF during proxy handshake",
        );
      }

      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 0) {
        throw new UpstreamConnectError("UPSTREAM_TIMEOUT", "Proxy handshake timed out");
      }

      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          if (this.waiter) {
            this.waiter = null;
          }
          reject(new UpstreamConnectError("UPSTREAM_TIMEOUT", "Proxy handshake timed out"));
        }, remainingMs);

        this.waiter = {
          needBytes: count,
          resolve: () => {
            clearTimeout(timer);
            resolve();
          },
          reject: (err: Error) => {
            clearTimeout(timer);
            reject(
              err instanceof UpstreamConnectError
                ? err
                : new UpstreamConnectError("UPSTREAM_HANDSHAKE_FAILED", err.message),
            );
          },
        };
      });
    }

    const result = this.buffer.subarray(0, count);
    this.buffer = this.buffer.subarray(count);
    return result;
  }

  detach(): Buffer {
    this.socket.pause();
    this.socket.off("data", this.onDataBound);
    this.socket.off("end", this.onEndBound);
    this.socket.off("close", this.onCloseBound);
    this.socket.off("error", this.onErrorBound);
    const leftover = this.buffer;
    this.buffer = Buffer.alloc(0);
    return leftover;
  }
}

/**
 * Rewrites ONLY the first HTTP request line from proxy absolute-form
 * (`METHOD http://host[:port]/path HTTP/1.1`) to origin-form (`METHOD /path HTTP/1.1`)
 * for plain HTTP requests forwarded through a SOCKS5 upstream proxy.
 */
export function createHttpAbsoluteToOriginTransform(): Transform {
  let headerRewritten = false;
  let buffered: Buffer = Buffer.alloc(0);

  return new Transform({
    transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
      if (headerRewritten) {
        callback(null, chunk);
        return;
      }

      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      buffered = buffered.length === 0 ? buf : Buffer.concat([buffered, buf]);

      const lineEnd = buffered.indexOf(LINE_TERMINATOR);
      if (lineEnd === -1) {
        if (buffered.length > MAX_HTTP_HEADER_BYTES) {
          headerRewritten = true;
          const passthrough = buffered;
          buffered = Buffer.alloc(0);
          callback(null, passthrough);
          return;
        }
        callback();
        return;
      }

      headerRewritten = true;
      const firstLine = buffered.subarray(0, lineEnd).toString("latin1");
      const rest = buffered.subarray(lineEnd); // includes leading \r\n
      buffered = Buffer.alloc(0);

      const rewrittenLine = rewriteRequestLineToOriginForm(firstLine);
      callback(null, Buffer.concat([Buffer.from(rewrittenLine, "latin1"), rest]));
    },

    flush(callback: TransformCallback): void {
      if (!headerRewritten && buffered.length > 0) {
        headerRewritten = true;
        const leftover = buffered;
        buffered = Buffer.alloc(0);
        callback(null, leftover);
        return;
      }
      callback();
    },
  });
}

/**
 * Rewrites a single HTTP request line from absolute-URI to origin-form if applicable.
 */
export function rewriteRequestLineToOriginForm(requestLine: string): string {
  const firstSpace = requestLine.indexOf(" ");
  if (firstSpace <= 0) {
    return requestLine;
  }
  const secondSpace = requestLine.indexOf(" ", firstSpace + 1);
  if (secondSpace <= firstSpace + 1) {
    return requestLine;
  }

  const method = requestLine.slice(0, firstSpace);
  const targetUri = requestLine.slice(firstSpace + 1, secondSpace);
  const httpVersion = requestLine.slice(secondSpace + 1);

  if (!/^https?:\/\//i.test(targetUri)) {
    return requestLine;
  }

  try {
    const parsed = new URL(targetUri);
    const originPath = `${parsed.pathname || "/"}${parsed.search}`;
    return `${method} ${originPath} ${httpVersion}`;
  } catch {
    return requestLine;
  }
}

/**
 * Connects to `target` through a local HTTP upstream proxy.
 * - For `mode === "connect"`: performs HTTP `CONNECT` handshake and preserves any leftover bytes past `\r\n\r\n`.
 * - For `mode === "http"`: connects TCP directly to the local HTTP proxy (remote sends absolute-form HTTP requests).
 */
export async function connectViaHttpProxy(
  localProxy: LocalProxyConfig,
  target: OpenTarget,
  timeoutMs: number = DEFAULT_CONNECT_TIMEOUT_MS,
): Promise<UpstreamConnection> {
  const deadlineMs = Date.now() + timeoutMs;
  const socket = await connectTcp(localProxy.host, localProxy.port, timeoutMs);

  if (target.mode === "http") {
    return {
      socket,
      initialData: Buffer.alloc(0),
    };
  }

  const authority = formatHostPort(target.host, target.port);
  const connectRequest =
    `CONNECT ${authority} HTTP/1.1\r\n` +
    `Host: ${authority}\r\n` +
    `Proxy-Connection: keep-alive\r\n\r\n`;

  return new Promise<UpstreamConnection>((resolve, reject) => {
    let buffered: Buffer = Buffer.alloc(0);
    let settled = false;

    const remainingMs = Math.max(1, deadlineMs - Date.now());
    const timer = setTimeout(() => {
      fail(
        new UpstreamConnectError(
          "UPSTREAM_TIMEOUT",
          `HTTP CONNECT to ${authority} via ${formatHostPort(localProxy.host, localProxy.port)} timed out`,
        ),
      );
    }, remainingMs);

    const cleanupListeners = (): void => {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("end", onEnd);
      socket.off("close", onClose);
    };

    const fail = (err: UpstreamConnectError): void => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      if (!socket.destroyed) {
        socket.destroy();
      }
      reject(err);
    };

    const onData = (chunk: Buffer): void => {
      if (settled) return;
      buffered = buffered.length === 0 ? chunk : Buffer.concat([buffered, chunk]);

      const headerEndIdx = buffered.indexOf(HEADER_TERMINATOR);
      if (headerEndIdx === -1) {
        if (buffered.length > MAX_HTTP_HEADER_BYTES) {
          fail(
            new UpstreamConnectError(
              "HTTP_PROXY_HEADER_TOO_LARGE",
              `HTTP CONNECT response headers exceeded ${MAX_HTTP_HEADER_BYTES} bytes`,
            ),
          );
        }
        return;
      }

      const headerBlock = buffered.subarray(0, headerEndIdx).toString("latin1");
      const initialData = buffered.subarray(headerEndIdx + HEADER_TERMINATOR.length);

      const firstLineEnd = headerBlock.indexOf("\r\n");
      const statusLine = firstLineEnd === -1 ? headerBlock : headerBlock.slice(0, firstLineEnd);
      const match = /^HTTP\/\d\.\d\s+(\d{3})\b(.*)$/.exec(statusLine);
      if (!match) {
        fail(
          new UpstreamConnectError(
            "HTTP_PROXY_BAD_RESPONSE",
            `Malformed HTTP CONNECT status line: "${statusLine}"`,
          ),
        );
        return;
      }

      const statusCode = Number(match[1]);
      if (statusCode < 200 || statusCode >= 300) {
        fail(
          new UpstreamConnectError(
            "HTTP_PROXY_CONNECT_FAILED",
            `HTTP proxy rejected CONNECT ${authority}: ${statusLine}`,
          ),
        );
        return;
      }

      settled = true;
      socket.pause();
      cleanupListeners();
      resolve({
        socket,
        initialData,
      });
    };

    const onError = (err: Error): void => {
      fail(new UpstreamConnectError("HTTP_PROXY_ERROR", `HTTP proxy error: ${err.message}`));
    };

    const onEnd = (): void => {
      fail(
        new UpstreamConnectError(
          "HTTP_PROXY_EOF",
          `HTTP proxy closed connection before CONNECT ${authority} completed`,
        ),
      );
    };

    const onClose = (): void => {
      fail(
        new UpstreamConnectError(
          "HTTP_PROXY_CLOSED",
          `HTTP proxy socket closed before CONNECT ${authority} completed`,
        ),
      );
    };

    socket.on("data", onData);
    socket.on("error", onError);
    socket.on("end", onEnd);
    socket.on("close", onClose);

    socket.write(connectRequest, "latin1");
  });
}

/**
 * Connects to `target` through a local SOCKS5 upstream proxy (RFC 1928, NO AUTH).
 * Supports both `mode === "connect"` (L4 passthrough) and `mode === "http"`
 * (rewrites the first request line from absolute-URI to origin-form).
 */
export async function connectViaSocks5Proxy(
  localProxy: LocalProxyConfig,
  target: OpenTarget,
  timeoutMs: number = DEFAULT_CONNECT_TIMEOUT_MS,
): Promise<UpstreamConnection> {
  const deadlineMs = Date.now() + timeoutMs;
  const socket = await connectTcp(localProxy.host, localProxy.port, timeoutMs);
  const reader = new SocketHandshakeReader(socket);

  try {
    // 1. Greeting: VER=0x05, NMETHODS=0x01, METHODS=[0x00 (NO AUTH)]
    socket.write(Buffer.from([0x05, 0x01, 0x00]));
    let methodReply: Buffer;
    try {
      methodReply = await reader.readExact(2, deadlineMs);
    } catch (err) {
      throw new UpstreamConnectError(
        "SOCKS5_GREETING_FAILED",
        `SOCKS5 greeting with local proxy failed: ${err instanceof Error ? err.message : String(err)}`,
        true,
      );
    }
    const replyVer = methodReply[0];
    const replyMethod = methodReply[1];
    if (replyVer !== 0x05) {
      throw new UpstreamConnectError(
        "SOCKS5_GREETING_FAILED",
        `Unexpected SOCKS5 version in greeting reply: 0x${(replyVer ?? 0).toString(16)}`,
        true,
      );
    }
    if (replyMethod !== 0x00) {
      throw new UpstreamConnectError(
        "SOCKS5_GREETING_FAILED",
        `SOCKS5 proxy rejected NO AUTH (selected method 0x${(replyMethod ?? 0).toString(16)})`,
        true,
      );
    }

    // 2. CONNECT Request: [0x05, 0x01 (CONNECT), 0x00 (RSV), ATYP, DST.ADDR..., DST.PORT(2)]
    const addrBuf = encodeSocks5TargetAddress(target.host);
    const req = Buffer.allocUnsafe(3 + addrBuf.length + 2);
    req[0] = 0x05;
    req[1] = 0x01;
    req[2] = 0x00;
    addrBuf.copy(req, 3);
    req.writeUInt16BE(target.port, 3 + addrBuf.length);
    socket.write(req);

    // 3. Reply header: [VER, REP, RSV, ATYP]
    const replyHeader = await reader.readExact(4, deadlineMs);
    const ver = replyHeader[0];
    const rep = replyHeader[1] ?? 0xff;
    const atyp = replyHeader[3];
    if (ver !== 0x05) {
      throw new UpstreamConnectError(
        "SOCKS5_PROTOCOL_ERROR",
        `Unexpected SOCKS5 version in CONNECT reply: 0x${(ver ?? 0).toString(16)}`,
      );
    }
    if (rep !== 0x00) {
      throw new UpstreamConnectError(
        "SOCKS5_CONNECT_FAILED",
        `SOCKS5 proxy failed to connect to ${formatHostPort(target.host, target.port)}: ${describeSocks5ReplyCode(rep)}`,
      );
    }

    // 4. Consume variable-length BND.ADDR + 2-byte BND.PORT
    if (atyp === 0x01) {
      await reader.readExact(4 + 2, deadlineMs);
    } else if (atyp === 0x04) {
      await reader.readExact(16 + 2, deadlineMs);
    } else if (atyp === 0x03) {
      const lenBuf = await reader.readExact(1, deadlineMs);
      const domainLen = lenBuf[0] ?? 0;
      await reader.readExact(domainLen + 2, deadlineMs);
    } else {
      throw new UpstreamConnectError(
        "SOCKS5_PROTOCOL_ERROR",
        `Unsupported SOCKS5 reply ATYP: 0x${(atyp ?? 0).toString(16)}`,
      );
    }

    // 5. Detach reader while preserving any leftover bytes
    const initialData = reader.detach();

    if (target.mode === "http") {
      return {
        socket,
        initialData,
        outboundTransform: createHttpAbsoluteToOriginTransform(),
      };
    }

    return {
      socket,
      initialData,
    };
  } catch (err) {
    reader.detach();
    if (!socket.destroyed) {
      socket.destroy();
    }
    if (err instanceof UpstreamConnectError) {
      throw err;
    }
    throw new UpstreamConnectError(
      "SOCKS5_ERROR",
      err instanceof Error ? err.message : String(err),
    );
  }
}

/**
 * Dispatches upstream connection to HTTP or SOCKS5 connector based on `localProxy.type`.
 */
export function connectUpstream(
  localProxy: LocalProxyConfig,
  target: OpenTarget,
  timeoutMs: number = DEFAULT_CONNECT_TIMEOUT_MS,
): Promise<UpstreamConnection> {
  if (localProxy.type === "socks5") {
    return connectViaSocks5Proxy(localProxy, target, timeoutMs);
  }
  return connectViaHttpProxy(localProxy, target, timeoutMs);
}

/**
 * Probes local proxy TCP reachability (and RFC 1928 NO-AUTH greeting for SOCKS5).
 */
export async function probeLocalProxy(
  config: LocalProxyConfig,
  timeoutMs: number = DEFAULT_PROBE_TIMEOUT_MS,
): Promise<LocalProbeResult> {
  const startedAt = Date.now();
  const deadlineMs = startedAt + timeoutMs;
  const snapshot: LocalProxyConfig = {
    host: config.host,
    port: config.port,
    type: config.type,
  };

  let socket: net.Socket;
  try {
    socket = await connectTcp(snapshot.host, snapshot.port, timeoutMs);
  } catch (err) {
    return {
      timestamp: Date.now(),
      ok: false,
      localProxy: snapshot,
      tcpReachable: false,
      proxyHandshakeOk: false,
      latencyMs: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  if (snapshot.type === "http") {
    const latencyMs = Math.max(0, Date.now() - startedAt);
    socket.destroy();
    return {
      timestamp: Date.now(),
      ok: true,
      localProxy: snapshot,
      tcpReachable: true,
      proxyHandshakeOk: true,
      latencyMs,
      error: null,
    };
  }

  // SOCKS5: verify RFC 1928 NO-AUTH greeting
  const reader = new SocketHandshakeReader(socket);
  try {
    socket.write(Buffer.from([0x05, 0x01, 0x00]));
    const reply = await reader.readExact(2, deadlineMs);
    const ver = reply[0];
    const method = reply[1];
    reader.detach();
    socket.destroy();

    if (ver !== 0x05 || method !== 0x00) {
      return {
        timestamp: Date.now(),
        ok: false,
        localProxy: snapshot,
        tcpReachable: true,
        proxyHandshakeOk: false,
        latencyMs: Math.max(0, Date.now() - startedAt),
        error: `SOCKS5 greeting rejected: version=0x${(ver ?? 0).toString(16)}, method=0x${(method ?? 0).toString(16)}`,
      };
    }

    return {
      timestamp: Date.now(),
      ok: true,
      localProxy: snapshot,
      tcpReachable: true,
      proxyHandshakeOk: true,
      latencyMs: Math.max(0, Date.now() - startedAt),
      error: null,
    };
  } catch (err) {
    reader.detach();
    socket.destroy();
    return {
      timestamp: Date.now(),
      ok: false,
      localProxy: snapshot,
      tcpReachable: true,
      proxyHandshakeOk: false,
      latencyMs: Math.max(0, Date.now() - startedAt),
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
