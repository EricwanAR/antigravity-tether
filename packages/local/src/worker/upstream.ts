import http from "node:http";
import net from "node:net";
import { Transform } from "node:stream";
import type { TransformCallback } from "node:stream";
import { SocksClient } from "socks";
import { MAX_HTTP_HEADER_BYTES } from "@antigravity-tether/shared";
import type { LocalProbeResult, LocalProxyConfig, OpenTarget } from "@antigravity-tether/shared";

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_PROBE_TIMEOUT_MS = 3_000;
const MAX_HTTP_CONNECT_HEADER_BYTES = 16 * 1024;
const HEADER_TERMINATOR = Buffer.from("\r\n\r\n", "ascii");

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

interface RewrittenRequestLine {
  line: string;
  targetHostHeader: string | null;
}

function rewriteRequestLineWithHost(requestLine: string): RewrittenRequestLine {
  const firstSpace = requestLine.indexOf(" ");
  if (firstSpace <= 0) {
    return { line: requestLine, targetHostHeader: null };
  }
  const secondSpace = requestLine.indexOf(" ", firstSpace + 1);
  if (secondSpace <= firstSpace + 1) {
    return { line: requestLine, targetHostHeader: null };
  }

  const method = requestLine.slice(0, firstSpace);
  const targetUri = requestLine.slice(firstSpace + 1, secondSpace);
  const httpVersion = requestLine.slice(secondSpace + 1);

  if (/^https:\/\//i.test(targetUri)) {
    throw new UpstreamConnectError(
      "UNSUPPORTED_HTTPS_PROXY_REQUEST",
      `Non-CONNECT https:// proxy requests are not supported: ${method} ${targetUri}`,
      false,
    );
  }

  if (!/^http:\/\//i.test(targetUri)) {
    return { line: requestLine, targetHostHeader: null };
  }

  try {
    const parsed = new URL(targetUri);
    const originPath = `${parsed.pathname || "/"}${parsed.search}`;
    // URL.host preserves IPv6 brackets and omits default port :80 automatically
    return {
      line: `${method} ${originPath} ${httpVersion}`,
      targetHostHeader: parsed.host || null,
    };
  } catch {
    return { line: requestLine, targetHostHeader: null };
  }
}

/**
 * Rewrites a single HTTP request line from absolute-URI to origin-form if applicable.
 * Rejects non-CONNECT `https://` absolute URIs (M9).
 */
export function rewriteRequestLineToOriginForm(requestLine: string): string {
  return rewriteRequestLineWithHost(requestLine).line;
}

/**
 * Rewrites the first HTTP/1.1 request header block from proxy absolute-form
 * (`METHOD http://host[:port]/path HTTP/1.1`) to origin-form (`METHOD /path HTTP/1.1`),
 * sets/replaces the `Host` header from the parsed target URI (M5), strips
 * `Proxy-Connection` / `Proxy-Authorization` headers, enforces a 64 KiB header limit (M4),
 * and rejects non-CONNECT `https://` URIs (M9).
 */
export function createHttpAbsoluteToOriginTransform(): Transform {
  let headerRewritten = false;
  const chunks: Buffer[] = [];
  let totalBuffered = 0;
  let prevTail: Buffer = Buffer.alloc(0);

  return new Transform({
    transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
      if (headerRewritten) {
        callback(null, chunk);
        return;
      }

      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (buf.length === 0) {
        callback();
        return;
      }

      const searchBuf = prevTail.length > 0 ? Buffer.concat([prevTail, buf]) : buf;
      const idxInSearch = searchBuf.indexOf(HEADER_TERMINATOR);

      if (idxInSearch === -1) {
        chunks.push(buf);
        totalBuffered += buf.length;
        if (totalBuffered > MAX_HTTP_HEADER_BYTES) {
          chunks.length = 0;
          totalBuffered = 0;
          prevTail = Buffer.alloc(0);
          callback(
            new UpstreamConnectError(
              "HTTP_PROXY_HEADER_TOO_LARGE",
              `HTTP request headers exceeded ${MAX_HTTP_HEADER_BYTES} bytes`,
              false,
            ),
          );
          return;
        }
        prevTail = searchBuf.length > 3 ? searchBuf.subarray(searchBuf.length - 3) : searchBuf;
        callback();
        return;
      }

      const headerEndIdx = totalBuffered - prevTail.length + idxInSearch;
      const headerTotalBytes = headerEndIdx + HEADER_TERMINATOR.length;
      if (headerTotalBytes > MAX_HTTP_HEADER_BYTES) {
        chunks.length = 0;
        totalBuffered = 0;
        prevTail = Buffer.alloc(0);
        callback(
          new UpstreamConnectError(
            "HTTP_PROXY_HEADER_TOO_LARGE",
            `HTTP request headers exceeded ${MAX_HTTP_HEADER_BYTES} bytes`,
            false,
          ),
        );
        return;
      }

      headerRewritten = true;
      chunks.push(buf);
      const full =
        chunks.length === 1 ? (chunks[0] ?? buf) : Buffer.concat(chunks, totalBuffered + buf.length);
      chunks.length = 0;
      totalBuffered = 0;
      prevTail = Buffer.alloc(0);

      const headerBlock = full.subarray(0, headerEndIdx).toString("latin1");
      const rest = full.subarray(headerTotalBytes);

      const lines = headerBlock.split("\r\n");
      const firstLine = lines[0] ?? "";
      let rewritten: RewrittenRequestLine;
      try {
        rewritten = rewriteRequestLineWithHost(firstLine);
      } catch (err) {
        callback(err instanceof Error ? err : new Error(String(err)));
        return;
      }

      const filteredHeaders = lines.slice(1).filter((line) => {
        const lower = line.toLowerCase();
        if (lower.startsWith("proxy-connection:") || lower.startsWith("proxy-authorization:")) {
          return false;
        }
        if (rewritten.targetHostHeader !== null && lower.startsWith("host:")) {
          return false;
        }
        return true;
      });

      const outLines =
        rewritten.targetHostHeader !== null
          ? [rewritten.line, `Host: ${rewritten.targetHostHeader}`, ...filteredHeaders]
          : [rewritten.line, ...filteredHeaders];

      const rebuiltHeader = `${outLines.join("\r\n")}\r\n\r\n`;
      callback(null, Buffer.concat([Buffer.from(rebuiltHeader, "latin1"), rest]));
    },

    flush(callback: TransformCallback): void {
      if (!headerRewritten && totalBuffered > 0) {
        headerRewritten = true;
        const leftover = chunks.length === 1 ? (chunks[0] ?? Buffer.alloc(0)) : Buffer.concat(chunks, totalBuffered);
        chunks.length = 0;
        totalBuffered = 0;
        prevTail = Buffer.alloc(0);
        callback(null, leftover);
        return;
      }
      callback();
    },
  });
}

/**
 * Connects to `target` through a local HTTP upstream proxy.
 * - For `mode === "connect"`: uses Node built-in `node:http` `CONNECT` with `maxHeaderSize` (M8)
 *   and preserves any leftover `head` bytes.
 * - For `mode === "http"`: connects TCP directly to the local HTTP proxy (remote sends
 *   absolute-form HTTP/1.1 requests; never converted to `CONNECT :80`).
 */
export async function connectViaHttpProxy(
  localProxy: LocalProxyConfig,
  target: OpenTarget,
  timeoutMs: number = DEFAULT_CONNECT_TIMEOUT_MS,
): Promise<UpstreamConnection> {
  if (target.mode === "http") {
    const socket = await connectTcp(localProxy.host, localProxy.port, timeoutMs);
    return {
      socket,
      initialData: Buffer.alloc(0),
    };
  }

  const authority = formatHostPort(target.host, target.port);

  return new Promise<UpstreamConnection>((resolve, reject) => {
    let settled = false;
    let tcpConnected = false;
    let rawSocket: net.Socket | null = null;

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            if (!tcpConnected) {
              fail(
                new UpstreamConnectError(
                  "PROXY_CONNECT_TIMEOUT",
                  `Timed out connecting to local proxy ${formatHostPort(localProxy.host, localProxy.port)} after ${timeoutMs}ms`,
                  true,
                ),
              );
            } else {
              fail(
                new UpstreamConnectError(
                  "UPSTREAM_TIMEOUT",
                  `HTTP CONNECT to ${authority} via ${formatHostPort(localProxy.host, localProxy.port)} timed out`,
                  false,
                ),
              );
            }
          }, timeoutMs)
        : null;

    const req = http.request({
      host: localProxy.host,
      port: localProxy.port,
      method: "CONNECT",
      path: authority,
      headers: {
        Host: authority,
        "Proxy-Connection": "keep-alive",
      },
      maxHeaderSize: MAX_HTTP_CONNECT_HEADER_BYTES,
      createConnection: () => {
        const s = net.createConnection({
          host: localProxy.host,
          port: localProxy.port,
          allowHalfOpen: true,
        });
        s.setNoDelay(true);
        s.once("connect", () => {
          tcpConnected = true;
        });
        rawSocket = s;
        return s;
      },
    });

    const cleanup = (): void => {
      if (timer !== null) {
        clearTimeout(timer);
      }
      req.off("connect", onConnect);
      req.off("response", onResponse);
      // C1: Keep req's 'error' listener attached so async ECONNRESET after
      // timeout/req.destroy() is absorbed instead of crashing the worker.
    };

    const fail = (err: UpstreamConnectError): void => {
      if (settled) return;
      settled = true;
      cleanup();
      req.destroy();
      if (rawSocket && !rawSocket.destroyed) {
        rawSocket.destroy();
      }
      reject(err);
    };

    const onConnect = (res: http.IncomingMessage, socket: net.Socket, head: Buffer): void => {
      if (settled) {
        if (!socket.destroyed) socket.destroy();
        return;
      }

      const statusCode = res.statusCode ?? 0;
      if (statusCode < 200 || statusCode >= 300) {
        fail(
          new UpstreamConnectError(
            "HTTP_PROXY_CONNECT_FAILED",
            `HTTP proxy rejected CONNECT ${authority}: HTTP ${statusCode} ${res.statusMessage ?? ""}`.trim(),
            false,
          ),
        );
        return;
      }

      settled = true;
      cleanup();
      socket.pause();
      resolve({
        socket,
        initialData: head,
      });
    };

    const onResponse = (res: http.IncomingMessage): void => {
      const statusCode = res.statusCode ?? 0;
      res.resume();
      fail(
        new UpstreamConnectError(
          "HTTP_PROXY_CONNECT_FAILED",
          `HTTP proxy rejected CONNECT ${authority}: HTTP ${statusCode} ${res.statusMessage ?? ""}`.trim(),
          false,
        ),
      );
    };

    const onError = (err: NodeJS.ErrnoException): void => {
      if (settled) {
        return;
      }
      if (err.code === "HPE_HEADER_OVERFLOW") {
        fail(
          new UpstreamConnectError(
            "HTTP_PROXY_HEADER_TOO_LARGE",
            `HTTP CONNECT response headers exceeded ${MAX_HTTP_CONNECT_HEADER_BYTES} bytes`,
            false,
          ),
        );
        return;
      }
      if (!tcpConnected) {
        fail(
          new UpstreamConnectError(
            "PROXY_TCP_CONNECT_FAILED",
            `Failed to connect to local proxy ${formatHostPort(localProxy.host, localProxy.port)}: ${err.message}`,
            true,
          ),
        );
        return;
      }
      fail(
        new UpstreamConnectError(
          "HTTP_PROXY_ERROR",
          `HTTP proxy error during CONNECT ${authority}: ${err.message}`,
          false,
        ),
      );
    };

    req.once("connect", onConnect);
    req.once("response", onResponse);
    req.on("error", onError);
    req.end();
  });
}

function classifySocks5Error(err: unknown, target: OpenTarget): UpstreamConnectError {
  if (err instanceof UpstreamConnectError) {
    return err;
  }
  const message = err instanceof Error ? err.message : String(err);
  const lower = message.toLowerCase();

  // Initial greeting / auth negotiation failures indicate the local SOCKS5 proxy itself
  // is misconfigured, non-SOCKS5, or rejecting NO AUTH.
  if (
    lower.includes("initial handshake") ||
    lower.includes("authentication failed") ||
    lower.includes("no accepted authentication")
  ) {
    return new UpstreamConnectError(
      "SOCKS5_GREETING_FAILED",
      `SOCKS5 greeting with local proxy failed: ${message}`,
      true,
    );
  }

  // Per-target rejection (host unreachable, connection refused, TTL expired, etc.)
  // proves the local SOCKS5 proxy IS reachable and answered normally.
  if (lower.includes("rejected connection")) {
    return new UpstreamConnectError(
      "SOCKS5_CONNECT_FAILED",
      `SOCKS5 proxy failed to connect to ${formatHostPort(target.host, target.port)}: ${message}`,
      false,
    );
  }

  if (lower.includes("timed out")) {
    return new UpstreamConnectError(
      "UPSTREAM_TIMEOUT",
      `SOCKS5 connect to ${formatHostPort(target.host, target.port)} timed out: ${message}`,
      false,
    );
  }

  return new UpstreamConnectError("SOCKS5_ERROR", message, false);
}

/**
 * Connects to `target` through a local SOCKS5 upstream proxy using the pure-JS `socks` library.
 * - Pre-connects TCP with `allowHalfOpen: true` so local proxy TCP errors are accurately
 *   classified as `isLocalProxyUnreachable: true` and half-close semantics are preserved.
 * - Supports both `mode === "connect"` (L4 passthrough) and `mode === "http"`
 *   (rewrites absolute-form request line to origin-form, strips `Proxy-Connection`, rejects `https://`).
 */
export async function connectViaSocks5Proxy(
  localProxy: LocalProxyConfig,
  target: OpenTarget,
  timeoutMs: number = DEFAULT_CONNECT_TIMEOUT_MS,
): Promise<UpstreamConnection> {
  const deadlineMs = Date.now() + timeoutMs;
  const cleanHost = unbracketHost(target.host);
  if (cleanHost.length === 0) {
    throw new UpstreamConnectError("INVALID_TARGET", "Target host must not be empty", false);
  }

  const existingSocket = await connectTcp(localProxy.host, localProxy.port, timeoutMs);
  const remainingMs = Math.max(1, deadlineMs - Date.now());

  try {
    const info = await SocksClient.createConnection({
      proxy: {
        host: localProxy.host,
        port: localProxy.port,
        type: 5,
      },
      command: "connect",
      destination: {
        host: cleanHost,
        port: target.port,
      },
      timeout: remainingMs,
      existing_socket: existingSocket,
    });

    const socket = info.socket;
    socket.pause();

    if (target.mode === "http") {
      return {
        socket,
        initialData: Buffer.alloc(0),
        outboundTransform: createHttpAbsoluteToOriginTransform(),
      };
    }

    return {
      socket,
      initialData: Buffer.alloc(0),
    };
  } catch (err) {
    if (!existingSocket.destroyed) {
      existingSocket.destroy();
    }
    throw classifySocks5Error(err, target);
  }
}

/**
 * Connects directly to `target` using the local OS network stack (DNS + routing table,
 * transparently traversing TUN interfaces, system VPNs, or direct local egress).
 * - Preserves half-close (`allowHalfOpen: true`) and pauses the socket until bridged.
 * - Reuses `createHttpAbsoluteToOriginTransform()` for plaintext `mode === "http"`.
 * - Per-target dial failures NEVER mark the local upstream as unreachable
 *   (`isLocalProxyUnreachable: false`).
 */
export async function connectDirect(
  target: OpenTarget,
  timeoutMs: number = DEFAULT_CONNECT_TIMEOUT_MS,
): Promise<UpstreamConnection> {
  const cleanHost = unbracketHost(target.host);
  if (cleanHost.length === 0) {
    throw new UpstreamConnectError("INVALID_TARGET", "Target host must not be empty", false);
  }
  if (!Number.isInteger(target.port) || target.port < 1 || target.port > 65535) {
    throw new UpstreamConnectError(
      "INVALID_TARGET",
      `Target port must be an integer between 1 and 65535 (got ${String(target.port)})`,
      false,
    );
  }

  const authority = formatHostPort(cleanHost, target.port);
  const socket = await new Promise<net.Socket>((resolve, reject) => {
    const s = net.createConnection({
      host: cleanHost,
      port: target.port,
      allowHalfOpen: true,
    });
    s.setNoDelay(true);

    let settled = false;
    const cleanup = (): void => {
      if (timer !== null) {
        clearTimeout(timer);
      }
      s.off("connect", onConnect);
      s.off("error", onError);
      s.off("close", onClose);
    };

    const fail = (err: UpstreamConnectError): void => {
      if (settled) return;
      settled = true;
      cleanup();
      if (!s.destroyed) {
        s.destroy();
      }
      reject(err);
    };

    const onConnect = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      s.pause();
      resolve(s);
    };

    const onError = (err: Error): void => {
      fail(
        new UpstreamConnectError(
          "DIRECT_CONNECT_FAILED",
          `Direct connect to ${authority} failed: ${err.message}`,
          false,
        ),
      );
    };

    const onClose = (): void => {
      fail(
        new UpstreamConnectError(
          "DIRECT_CONNECT_FAILED",
          `Direct connection to ${authority} closed before establishing`,
          false,
        ),
      );
    };

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            fail(
              new UpstreamConnectError(
                "UPSTREAM_TIMEOUT",
                `Direct connect to ${authority} timed out after ${timeoutMs}ms`,
                false,
              ),
            );
          }, timeoutMs)
        : null;

    s.once("connect", onConnect);
    s.once("error", onError);
    s.once("close", onClose);
  });

  if (target.mode === "http") {
    return {
      socket,
      initialData: Buffer.alloc(0),
      outboundTransform: createHttpAbsoluteToOriginTransform(),
    };
  }

  return {
    socket,
    initialData: Buffer.alloc(0),
  };
}

/**
 * Dispatches upstream connection to Direct, SOCKS5, or HTTP connector based on `localProxy.type`.
 */
export function connectUpstream(
  localProxy: LocalProxyConfig,
  target: OpenTarget,
  timeoutMs: number = DEFAULT_CONNECT_TIMEOUT_MS,
): Promise<UpstreamConnection> {
  if (localProxy.type === "direct") {
    return connectDirect(target, timeoutMs);
  }
  if (localProxy.type === "socks5") {
    return connectViaSocks5Proxy(localProxy, target, timeoutMs);
  }
  return connectViaHttpProxy(localProxy, target, timeoutMs);
}

function readSocks5GreetingReply(socket: net.Socket, deadlineMs: number): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    let buffered: Buffer = Buffer.alloc(0);
    let settled = false;

    const remainingMs = Math.max(1, deadlineMs - Date.now());
    const timer = setTimeout(() => {
      fail(new Error("SOCKS5 greeting timed out"));
    }, remainingMs);

    const cleanup = (): void => {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("end", onEnd);
      socket.off("close", onClose);
    };

    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onData = (chunk: Buffer): void => {
      if (settled) return;
      buffered = buffered.length === 0 ? chunk : Buffer.concat([buffered, chunk]);
      if (buffered.length >= 2) {
        settled = true;
        cleanup();
        resolve(buffered.subarray(0, 2));
      }
    };

    const onError = (err: Error): void => fail(err);
    const onEnd = (): void => fail(new Error("SOCKS5 proxy closed connection during greeting"));
    const onClose = (): void => fail(new Error("SOCKS5 proxy socket closed during greeting"));

    socket.on("data", onData);
    socket.on("error", onError);
    socket.on("end", onEnd);
    socket.on("close", onClose);
  });
}

/**
 * Probes local proxy TCP reachability (and RFC 1928 NO-AUTH greeting for SOCKS5).
 * In `direct` mode there is no local proxy listener to probe, so this reports ready immediately
 * without making external network requests (avoiding offline errors and TUN Fake-IP false positives).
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

  if (snapshot.type === "direct") {
    return {
      timestamp: Date.now(),
      ok: true,
      localProxy: snapshot,
      tcpReachable: true,
      proxyHandshakeOk: true,
      latencyMs: null,
      error: null,
    };
  }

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

  // SOCKS5: verify NO-AUTH greeting [0x05, 0x01, 0x00] -> [0x05, 0x00]
  try {
    const replyPromise = readSocks5GreetingReply(socket, deadlineMs);
    socket.write(Buffer.from([0x05, 0x01, 0x00]));
    const reply = await replyPromise;
    const ver = reply[0];
    const method = reply[1];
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
