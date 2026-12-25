import net from "node:net";
import type { Duplex } from "node:stream";
import {
  DEFAULT_NO_PROXY,
  matchesAnyPattern,
  MuxOpenError,
  shouldBypassProxy,
  type ClassifierMode,
  type MuxSession,
  type RemoteRuntimeConfig,
  type TrafficStats,
} from "@antigravity-tether/shared";
import type { DetailedClassificationResult, TrafficClass } from "./proc-classifier.ts";

export const DEFAULT_MAX_HTTP_HEADER_BYTES = 64 * 1024; // 64 KiB
export const DEFAULT_HEADER_TIMEOUT_MS = 30_000;
export const DEFAULT_DIRECT_CONNECT_TIMEOUT_MS = 15_000;

export type TrafficBucketKey = keyof TrafficStats;

export interface ParsedHttpProxyRequest {
  method: string;
  requestTarget: string;
  httpVersion: string;
  host: string;
  port: number;
  isConnect: boolean;
  /** Origin-form target for direct HTTP requests (e.g. `/path?q=1`). */
  originPath: string;
  /** Absolute-form target for proxied HTTP requests (e.g. `http://example.com/path?q=1`). */
  absoluteUri: string;
  rawHeaders: Array<[string, string]>;
  trailingBytes: Buffer;
}

export interface RouteDecision {
  route: "direct" | "tunnel";
  bucket: TrafficBucketKey;
  isCoreIde: boolean;
  reason?: string;
}

export interface RouteDecisionDetail {
  method: string;
  host: string;
  port: number;
  route: "direct" | "tunnel";
  bucket: TrafficBucketKey;
  classifierMode: ClassifierMode;
  pid?: number;
  exe?: string | null;
  reason: string;
}

export class TunnelUnavailableError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode = 503) {
    super(message);
    this.name = "TunnelUnavailableError";
    this.statusCode = statusCode;
  }
}

export interface HttpProxyHandlerContext {
  config: RemoteRuntimeConfig;
  classifierMode?: ClassifierMode;
  classify: (socket: net.Socket) => TrafficClass | null;
  classifyDetailed?: (socket: net.Socket) => DetailedClassificationResult;
  onRouteDecision?: (detail: RouteDecisionDetail) => void;
  acquireTunnel: (isCoreIde: boolean, clientSocket: net.Socket) => Promise<MuxSession>;
  onConnectionStart: (bucket: TrafficBucketKey) => void;
  onConnectionEnd: (bucket: TrafficBucketKey) => void;
  onBytesUp: (bucket: TrafficBucketKey, bytes: number) => void;
  onBytesDown: (bucket: TrafficBucketKey, bytes: number) => void;
  maxHeaderBytes?: number;
  headerTimeoutMs?: number;
  directConnectTimeoutMs?: number;
}

const HOP_BY_HOP_HEADERS = new Set<string>([
  "proxy-connection",
  "proxy-authorization",
  "connection",
  "keep-alive",
  "te",
  "trailer",
  "upgrade",
]);

function formatHostHeader(host: string, port: number, defaultPort: number): string {
  const needsBrackets = host.includes(":") && !host.startsWith("[");
  const formattedHost = needsBrackets ? `[${host}]` : host;
  return port === defaultPort ? formattedHost : `${formattedHost}:${port}`;
}

function parseAuthority(authority: string, defaultPort: number): { host: string; port: number } | null {
  const trimmed = authority.trim();
  if (trimmed.length === 0) {
    return null;
  }

  let host: string;
  let portStr: string | null = null;

  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    if (closeIdx === -1) {
      return null;
    }
    host = trimmed.slice(1, closeIdx);
    const rest = trimmed.slice(closeIdx + 1);
    if (rest.length > 0) {
      if (!rest.startsWith(":")) {
        return null;
      }
      portStr = rest.slice(1);
    }
  } else {
    const firstColon = trimmed.indexOf(":");
    const lastColon = trimmed.lastIndexOf(":");
    if (firstColon !== -1 && firstColon === lastColon) {
      host = trimmed.slice(0, firstColon);
      portStr = trimmed.slice(firstColon + 1);
    } else if (firstColon === -1) {
      host = trimmed;
    } else {
      // Bare IPv6 without port
      host = trimmed;
    }
  }

  if (host.length === 0) {
    return null;
  }

  let port = defaultPort;
  if (portStr !== null) {
    if (!/^\d+$/.test(portStr)) {
      return null;
    }
    port = Number(portStr);
  }

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return null;
  }

  return { host, port };
}

/**
 * Parses an HTTP proxy request header block (bytes before `\r\n\r\n`) and retains
 * any trailing body / tunneled bytes received in the same TCP segment.
 */
export function parseHttpProxyRequest(
  headerBlock: Buffer,
  trailingBytes: Buffer,
): ParsedHttpProxyRequest | null {
  const text = headerBlock.toString("latin1");
  const lines = text.split("\r\n");
  const requestLine = lines[0];
  if (!requestLine) {
    return null;
  }

  const firstSpace = requestLine.indexOf(" ");
  const secondSpace = requestLine.indexOf(" ", firstSpace + 1);
  if (firstSpace <= 0 || secondSpace <= firstSpace + 1) {
    return null;
  }

  const method = requestLine.slice(0, firstSpace).trim();
  const requestTarget = requestLine.slice(firstSpace + 1, secondSpace).trim();
  const httpVersion = requestLine.slice(secondSpace + 1).trim();

  if (!method || !requestTarget || !httpVersion.startsWith("HTTP/")) {
    return null;
  }

  const rawHeaders: Array<[string, string]> = [];
  let hostHeaderValue: string | null = null;

  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line) {
      continue;
    }
    const colonIdx = line.indexOf(":");
    if (colonIdx <= 0) {
      continue;
    }
    const name = line.slice(0, colonIdx).trim();
    const value = line.slice(colonIdx + 1).trim();
    rawHeaders.push([name, value]);
    if (name.toLowerCase() === "host" && hostHeaderValue === null) {
      hostHeaderValue = value;
    }
  }

  const isConnect = method.toUpperCase() === "CONNECT";

  if (isConnect) {
    const authority = parseAuthority(requestTarget, 443);
    if (!authority) {
      return null;
    }
    return {
      method: "CONNECT",
      requestTarget,
      httpVersion,
      host: authority.host,
      port: authority.port,
      isConnect: true,
      originPath: "",
      absoluteUri: requestTarget,
      rawHeaders,
      trailingBytes,
    };
  }

  // Plain HTTP request (absolute-form expected from HTTP proxy clients; also tolerate origin-form with Host header)
  if (/^https?:\/\//i.test(requestTarget)) {
    let url: URL;
    try {
      url = new URL(requestTarget);
    } catch {
      return null;
    }
    const defaultPort = url.protocol === "https:" ? 443 : 80;
    const port = url.port.length > 0 ? Number(url.port) : defaultPort;
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return null;
    }
    const rawHost = url.hostname.startsWith("[") && url.hostname.endsWith("]")
      ? url.hostname.slice(1, -1)
      : url.hostname;
    if (!rawHost) {
      return null;
    }
    const originPath = `${url.pathname || "/"}${url.search}`;
    return {
      method,
      requestTarget,
      httpVersion,
      host: rawHost,
      port,
      isConnect: false,
      originPath,
      absoluteUri: requestTarget,
      rawHeaders,
      trailingBytes,
    };
  }

  // Fallback for origin-form HTTP request with Host header
  if (!hostHeaderValue) {
    return null;
  }
  const authority = parseAuthority(hostHeaderValue, 80);
  if (!authority) {
    return null;
  }
  const originPath = requestTarget.startsWith("/") ? requestTarget : `/${requestTarget}`;
  const hostFormatted = formatHostHeader(authority.host, authority.port, 80);
  const absoluteUri = `http://${hostFormatted}${originPath}`;

  return {
    method,
    requestTarget,
    httpVersion,
    host: authority.host,
    port: authority.port,
    isConnect: false,
    originPath,
    absoluteUri,
    rawHeaders,
    trailingBytes,
  };
}

/**
 * Serializes a plain HTTP request for forwarding, stripping proxy hop-by-hop headers,
 * ensuring `Host` is present, and forcing `Connection: close`.
 */
export function buildForwardedHttpHeader(
  req: ParsedHttpProxyRequest,
  form: "origin" | "absolute",
): Buffer {
  const target = form === "origin" ? req.originPath : req.absoluteUri;
  const lines: string[] = [`${req.method} ${target} ${req.httpVersion}`];
  let hasHost = false;

  for (const [name, value] of req.rawHeaders) {
    const lower = name.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower)) {
      continue;
    }
    if (lower === "host") {
      hasHost = true;
    }
    lines.push(`${name}: ${value}`);
  }

  if (!hasHost) {
    lines.push(`Host: ${formatHostHeader(req.host, req.port, 80)}`);
  }
  lines.push("Connection: close");

  return Buffer.from(`${lines.join("\r\n")}\r\n\r\n`, "latin1");
}

/**
 * Determines whether a request goes direct or through the reverse tunnel, and which
 * traffic stats bucket it belongs to.
 */
export function resolveProxyRoute(
  host: string,
  trafficClass: TrafficClass | null,
  config: RemoteRuntimeConfig,
): RouteDecision {
  const noProxyList = config.noProxy ?? DEFAULT_NO_PROXY;
  if (shouldBypassProxy(host, noProxyList)) {
    return {
      route: "direct",
      bucket: "terminalDirect",
      isCoreIde: trafficClass === "ide-agy",
      reason: "no-proxy",
    };
  }
  if (matchesAnyPattern(host, config.directDomains)) {
    return {
      route: "direct",
      bucket: "terminalDirect",
      isCoreIde: trafficClass === "ide-agy",
      reason: "direct-domain",
    };
  }

  if (trafficClass === "ide-agy") {
    return {
      route: "tunnel",
      bucket: "ideAgyProxy",
      isCoreIde: true,
      reason: "proc-core-pid",
    };
  }

  if (trafficClass === "terminal") {
    if (config.proxyAgentTerminal) {
      return {
        route: "tunnel",
        bucket: "terminalProxy",
        isCoreIde: false,
        reason: "agent-cmd-proxy",
      };
    }
    return {
      route: "direct",
      bucket: "terminalDirect",
      isCoreIde: false,
      reason: "non-core-direct",
    };
  }

  // trafficClass === null -> domain-manual or domain-fallback mode
  if (matchesAnyPattern(host, config.proxyDomains)) {
    return {
      route: "tunnel",
      bucket: "ideAgyProxy",
      isCoreIde: true,
      reason: "proxy-domain-matched",
    };
  }

  if (config.proxyAgentTerminal) {
    return {
      route: "tunnel",
      bucket: "terminalProxy",
      isCoreIde: false,
      reason: "global-proxy",
    };
  }

  return {
    route: "direct",
    bucket: "terminalDirect",
    isCoreIde: false,
    reason: "unmatched",
  };
}

function sendHttpError(socket: net.Socket, statusCode: number, reason: string, body?: string): void {
  if (socket.destroyed || !socket.writable) {
    return;
  }
  const message = body ?? `${statusCode} ${reason}`;
  const bodyBuf = Buffer.from(`${message}\n`, "utf8");
  const response =
    `HTTP/1.1 ${statusCode} ${reason}\r\n` +
    `Content-Type: text/plain; charset=utf-8\r\n` +
    `Content-Length: ${bodyBuf.length}\r\n` +
    `Connection: close\r\n\r\n`;
  socket.end(Buffer.concat([Buffer.from(response, "latin1"), bodyBuf]));
}

function readHttpHeader(
  socket: net.Socket,
  maxBytes: number,
  timeoutMs: number,
): Promise<{ headerBlock: Buffer; trailingBytes: Buffer } | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const cleanup = (): void => {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("end", onEnd);
      socket.off("close", onClose);
      socket.off("error", onError);
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new TunnelUnavailableError("Timed out reading HTTP proxy request headers", 408));
    }, timeoutMs);
    timer.unref?.();

    const onData = (chunk: Buffer): void => {
      if (settled) {
        return;
      }
      chunks.push(chunk);
      totalBytes += chunk.length;

      const combined = chunks.length === 1 ? (chunks[0] ?? Buffer.alloc(0)) : Buffer.concat(chunks, totalBytes);
      const delimIdx = combined.indexOf("\r\n\r\n");

      if (delimIdx !== -1) {
        settled = true;
        socket.pause();
        cleanup();
        const headerBlock = combined.subarray(0, delimIdx);
        const trailingBytes = combined.subarray(delimIdx + 4);
        resolve({ headerBlock, trailingBytes });
        return;
      }

      if (totalBytes > maxBytes) {
        settled = true;
        cleanup();
        reject(new TunnelUnavailableError("HTTP request headers too large", 431));
        return;
      }

      // Collapse accumulated chunks to avoid repeated scanning overhead
      chunks.length = 0;
      chunks.push(combined);
    };

    const onEnd = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(null);
    };

    const onClose = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(null);
    };

    const onError = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    socket.on("data", onData);
    socket.on("end", onEnd);
    socket.on("close", onClose);
    socket.on("error", onError);
  });
}

function connectDirectTcp(host: string, port: number, timeoutMs: number): Promise<net.Socket> {
  return new Promise<net.Socket>((resolve, reject) => {
    let settled = false;
    const upstream = net.connect({
      host,
      port,
      allowHalfOpen: true,
    });
    upstream.setNoDelay(true);

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      upstream.destroy();
      reject(new TunnelUnavailableError(`Direct connect to ${host}:${port} timed out`, 504));
    }, timeoutMs);
    timer.unref?.();

    const cleanup = (): void => {
      clearTimeout(timer);
      upstream.off("connect", onConnect);
      upstream.off("error", onError);
    };

    const onConnect = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(upstream);
    };

    const onError = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    upstream.once("connect", onConnect);
    upstream.once("error", onError);
  });
}

/**
 * Bridges a client TCP socket and an upstream Duplex (direct TCP socket or MuxStream)
 * with proper TCP half-close propagation, error teardown, and accurate traffic accounting.
 */
function bridgeDuplex(
  clientSocket: net.Socket,
  upstream: Duplex,
  bucket: TrafficBucketKey,
  ctx: HttpProxyHandlerContext,
  initialUpstreamBytes: Buffer,
): void {
  let finished = false;
  let clientClosed = false;
  let upstreamClosed = false;

  ctx.onConnectionStart(bucket);

  const finishOnce = (): void => {
    if (finished) {
      return;
    }
    finished = true;
    ctx.onConnectionEnd(bucket);
  };

  const abortBoth = (): void => {
    if (!clientSocket.destroyed) {
      clientSocket.destroy();
    }
    if (!upstream.destroyed) {
      upstream.destroy();
    }
    finishOnce();
  };

  clientSocket.on("error", abortBoth);
  upstream.on("error", abortBoth);

  clientSocket.on("close", (hadError: boolean) => {
    clientClosed = true;
    if (hadError && !upstream.destroyed) {
      upstream.destroy();
    } else if (!clientSocket.readableEnded && !upstream.destroyed) {
      upstream.destroy();
    }
    if (clientClosed && upstreamClosed) {
      finishOnce();
    }
  });

  upstream.on("close", () => {
    upstreamClosed = true;
    if (!clientSocket.destroyed && !clientSocket.writableEnded) {
      clientSocket.end();
    }
    if (clientClosed && upstreamClosed) {
      finishOnce();
    }
  });

  if (initialUpstreamBytes.length > 0) {
    ctx.onBytesUp(bucket, initialUpstreamBytes.length);
    upstream.write(initialUpstreamBytes);
  }

  clientSocket.pipe(upstream, { end: true });
  upstream.pipe(clientSocket, { end: true });

  clientSocket.on("data", (chunk: Buffer) => {
    ctx.onBytesUp(bucket, chunk.length);
  });
  upstream.on("data", (chunk: Buffer) => {
    ctx.onBytesDown(bucket, chunk.length);
  });
}

/**
 * Handles a single incoming client connection on the remote HTTP proxy port.
 */
export async function handleHttpProxySocket(
  clientSocket: net.Socket,
  ctx: HttpProxyHandlerContext,
): Promise<void> {
  clientSocket.setNoDelay(true);
  // Prevent unhandled socket errors before bridging begins
  const noopError = (): void => {};
  clientSocket.on("error", noopError);

  const maxHeaderBytes = ctx.maxHeaderBytes ?? DEFAULT_MAX_HTTP_HEADER_BYTES;
  const headerTimeoutMs = ctx.headerTimeoutMs ?? DEFAULT_HEADER_TIMEOUT_MS;
  const directTimeoutMs = ctx.directConnectTimeoutMs ?? DEFAULT_DIRECT_CONNECT_TIMEOUT_MS;

  // Classify connection immediately while client TCP socket is definitely still alive in /proc/net/tcp.
  // Only invoke detailed classification (which reads exe symlink) when debug logging callback is enabled.
  const detailed =
    ctx.onRouteDecision && ctx.classifyDetailed
      ? ctx.classifyDetailed(clientSocket)
      : null;
  const trafficClass = detailed ? detailed.trafficClass : ctx.classify(clientSocket);

  let headerResult: { headerBlock: Buffer; trailingBytes: Buffer } | null;
  try {
    headerResult = await readHttpHeader(clientSocket, maxHeaderBytes, headerTimeoutMs);
  } catch (err) {
    if (err instanceof TunnelUnavailableError) {
      sendHttpError(clientSocket, err.statusCode, err.statusCode === 431 ? "Request Header Fields Too Large" : "Request Timeout", err.message);
    } else if (!clientSocket.destroyed) {
      clientSocket.destroy();
    }
    return;
  }

  if (!headerResult || clientSocket.destroyed) {
    return;
  }

  const parsed = parseHttpProxyRequest(headerResult.headerBlock, headerResult.trailingBytes);
  if (!parsed) {
    sendHttpError(clientSocket, 400, "Bad Request", "Malformed HTTP proxy request");
    return;
  }

  const decision = resolveProxyRoute(parsed.host, trafficClass, ctx.config);

  if (ctx.onRouteDecision) {
    ctx.onRouteDecision({
      method: parsed.method,
      host: parsed.host,
      port: parsed.port,
      route: decision.route,
      bucket: decision.bucket,
      classifierMode: ctx.classifierMode ?? (trafficClass === null ? "domain-fallback" : "proc"),
      pid: detailed?.pid,
      exe: detailed?.exe,
      reason: decision.reason ?? detailed?.reason ?? "unknown",
    });
  }

  if (decision.route === "direct") {
    let upstream: net.Socket;
    try {
      upstream = await connectDirectTcp(parsed.host, parsed.port, directTimeoutMs);
    } catch (err) {
      if (err instanceof TunnelUnavailableError && err.statusCode === 504) {
        sendHttpError(clientSocket, 504, "Gateway Timeout", err.message);
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        sendHttpError(clientSocket, 502, "Bad Gateway", `Direct connect failed: ${msg}`);
      }
      return;
    }

    if (clientSocket.destroyed) {
      upstream.destroy();
      return;
    }

    clientSocket.off("error", noopError);

    if (parsed.isConnect) {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      bridgeDuplex(clientSocket, upstream, decision.bucket, ctx, parsed.trailingBytes);
    } else {
      const headerBuf = buildForwardedHttpHeader(parsed, "origin");
      const initial =
        parsed.trailingBytes.length > 0
          ? Buffer.concat([headerBuf, parsed.trailingBytes])
          : headerBuf;
      bridgeDuplex(clientSocket, upstream, decision.bucket, ctx, initial);
    }
    return;
  }

  // Tunnel route
  let session: MuxSession;
  try {
    session = await ctx.acquireTunnel(decision.isCoreIde, clientSocket);
  } catch (err) {
    const statusCode = err instanceof TunnelUnavailableError ? err.statusCode : 503;
    const reason = statusCode === 504 ? "Gateway Timeout" : "Service Unavailable";
    const msg = err instanceof Error ? err.message : String(err);
    sendHttpError(clientSocket, statusCode, reason, msg);
    return;
  }

  if (clientSocket.destroyed) {
    return;
  }

  let stream: Duplex;
  try {
    stream = await session.openStream({
      mode: parsed.isConnect ? "connect" : "http",
      host: parsed.host,
      port: parsed.port,
    });
  } catch (err) {
    if (err instanceof MuxOpenError && err.code === "OPEN_TIMEOUT") {
      sendHttpError(clientSocket, 504, "Gateway Timeout", err.message);
    } else {
      const msg = err instanceof Error ? err.message : String(err);
      sendHttpError(clientSocket, 502, "Bad Gateway", `Tunnel upstream failed: ${msg}`);
    }
    return;
  }

  if (clientSocket.destroyed) {
    stream.destroy();
    return;
  }

  clientSocket.off("error", noopError);

  if (parsed.isConnect) {
    clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    bridgeDuplex(clientSocket, stream, decision.bucket, ctx, parsed.trailingBytes);
  } else {
    const headerBuf = buildForwardedHttpHeader(parsed, "absolute");
    const initial =
      parsed.trailingBytes.length > 0
        ? Buffer.concat([headerBuf, parsed.trailingBytes])
        : headerBuf;
    bridgeDuplex(clientSocket, stream, decision.bucket, ctx, initial);
  }
}
