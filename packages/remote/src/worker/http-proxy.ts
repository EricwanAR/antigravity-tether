import http, { type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from "node:http";
import net from "node:net";
import type { Duplex } from "node:stream";
import {
  DEFAULT_NO_PROXY,
  matchesAnyPattern,
  MAX_HTTP_HEADER_BYTES,
  MuxOpenError,
  shouldBypassProxy,
  type ClassifierMode,
  type MuxSession,
  type RemoteRuntimeConfig,
  type TrafficStats,
} from "@antigravity-tether/shared";
import type { DetailedClassificationResult, TrafficClass } from "./proc-classifier.ts";

export const DEFAULT_MAX_HTTP_HEADER_BYTES = MAX_HTTP_HEADER_BYTES;
export const DEFAULT_HEADER_TIMEOUT_MS = 30_000;
export const DEFAULT_KEEP_ALIVE_TIMEOUT_MS = 5_000;
export const DEFAULT_DIRECT_CONNECT_TIMEOUT_MS = 15_000;
const ERROR_SOCKET_CLOSE_GRACE_MS = 2_000;

export type TrafficBucketKey = keyof TrafficStats;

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

export interface PreclassifiedSocketInfo {
  trafficClass: TrafficClass | null;
  detailed: DetailedClassificationResult | null;
  classifierMode: ClassifierMode;
  cooldownUnverified?: boolean;
  retryAfterMs?: number;
}

export interface HttpProxyServerContext {
  getConfig: () => RemoteRuntimeConfig;
  getClassifierMode: () => ClassifierMode;
  classify: (socket: net.Socket) => TrafficClass | null;
  classifyDetailed?: (socket: net.Socket) => DetailedClassificationResult;
  isDebugRouteLogEnabled?: () => boolean;
  onRouteDecision?: (detail: RouteDecisionDetail) => void;
  acquireTunnel: (isCoreIde: boolean, clientSocket: net.Socket) => Promise<MuxSession>;
  onConnectionStart: (bucket: TrafficBucketKey) => void;
  onConnectionEnd: (bucket: TrafficBucketKey) => void;
  onBytesUp: (bucket: TrafficBucketKey, bytes: number) => void;
  onBytesDown: (bucket: TrafficBucketKey, bytes: number) => void;
  maxHeaderBytes?: number;
  headerTimeoutMs?: number;
  keepAliveTimeoutMs?: number;
  directConnectTimeoutMs?: number;
}

export interface HttpProxyBridge {
  readonly server: http.Server;
  /**
   * Synchronously performs `/proc` classification BEFORE handing `socket` to Node's
   * `http.Server` (`llhttp`), preserving `allowHalfOpen` and `pauseOnConnect` buffered bytes.
   */
  acceptSocket: (socket: net.Socket, options?: { resumeAfterEmit?: boolean }) => void;
  close: () => void;
}

interface SocketMetadata {
  classification: PreclassifiedSocketInfo;
  activeRequests: number;
  upgradedToConnect: boolean;
  phaseTimer: ReturnType<typeof setTimeout> | null;
  onKeepAliveData: (() => void) | null;
}

const STANDARD_HOP_BY_HOP_HEADERS = new Set<string>([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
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
 * Strips RFC 9110 hop-by-hop headers (including custom headers listed in `Connection`)
 * from incoming request or response headers.
 */
function stripHopByHopHeaders(
  headers: IncomingHttpHeaders,
  options?: { stripTransferEncoding?: boolean },
): OutgoingHttpHeaders {
  const dynamicHop = new Set<string>(STANDARD_HOP_BY_HOP_HEADERS);
  if (options?.stripTransferEncoding) {
    dynamicHop.add("transfer-encoding");
  }

  const connHeader = headers["connection"];
  const connValues = Array.isArray(connHeader) ? connHeader : connHeader ? [connHeader] : [];
  for (const val of connValues) {
    for (const token of val.split(",")) {
      const name = token.trim().toLowerCase();
      if (name.length > 0) {
        dynamicHop.add(name);
      }
    }
  }

  const out: OutgoingHttpHeaders = {};
  for (const [rawKey, value] of Object.entries(headers)) {
    if (value === undefined) {
      continue;
    }
    const lower = rawKey.toLowerCase();
    if (dynamicHop.has(lower)) {
      continue;
    }
    out[rawKey] = value;
  }
  return out;
}

function estimateHttpHeadersBytes(rawHeaders: readonly string[]): number {
  let total = 32; // request/status line overhead
  for (let i = 0; i < rawHeaders.length; i += 2) {
    total += (rawHeaders[i]?.length ?? 0) + (rawHeaders[i + 1]?.length ?? 0) + 4;
  }
  return total;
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

  // trafficClass === null -> domain-manual, domain-fallback, or indeterminate /proc fallback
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

function finishHttpError(
  socket: Duplex,
  statusCode: number,
  reason: string,
  body?: string,
): void {
  if (socket.destroyed) {
    return;
  }
  if (!socket.writable) {
    socket.destroy();
    return;
  }

  // Drain any unread client payload so half-open sockets terminate cleanly (H6)
  socket.resume();

  const message = body ?? `${statusCode} ${reason}`;
  const bodyBuf = Buffer.from(`${message}\n`, "utf8");
  const response =
    `HTTP/1.1 ${statusCode} ${reason}\r\n` +
    `Content-Type: text/plain; charset=utf-8\r\n` +
    `Content-Length: ${bodyBuf.length}\r\n` +
    `Connection: close\r\n\r\n`;

  const killTimer = setTimeout(() => {
    if (!socket.destroyed) {
      socket.destroy();
    }
  }, ERROR_SOCKET_CLOSE_GRACE_MS);
  killTimer.unref?.();

  socket.once("close", () => {
    clearTimeout(killTimer);
  });

  socket.end(Buffer.concat([Buffer.from(response, "latin1"), bodyBuf]));
}

function sendResponseError(
  res: ServerResponse,
  statusCode: number,
  reason: string,
  body?: string,
): void {
  const socket = res.socket;
  if (res.writableEnded || res.destroyed) {
    return;
  }
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const message = `${body ?? `${statusCode} ${reason}`}\n`;
  const bodyBuf = Buffer.from(message, "utf8");
  res.writeHead(statusCode, reason, {
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": bodyBuf.length,
    Connection: "close",
  });
  res.end(bodyBuf);

  if (socket && !socket.destroyed) {
    const killTimer = setTimeout(() => {
      if (!socket.destroyed) {
        socket.destroy();
      }
    }, ERROR_SOCKET_CLOSE_GRACE_MS);
    killTimer.unref?.();
    socket.once("close", () => clearTimeout(killTimer));
  }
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
  clientSocket: Duplex,
  upstream: Duplex,
  bucket: TrafficBucketKey,
  ctx: HttpProxyServerContext,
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

  clientSocket.on("close", () => {
    clientClosed = true;
    if (!clientSocket.readableEnded && !upstream.destroyed) {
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

interface ParsedPlainHttpTarget {
  host: string;
  port: number;
  originPath: string;
  absoluteUri: string;
  isAbsoluteForm: boolean;
}

function parsePlainHttpTarget(req: IncomingMessage): ParsedPlainHttpTarget | null {
  const rawUrl = (req.url ?? "").trim();
  if (!rawUrl) {
    return null;
  }

  // M9: Reject non-CONNECT absolute https:// requests with 501 Not Implemented
  if (/^https:\/\//i.test(rawUrl)) {
    throw new TunnelUnavailableError("HTTPS requests must use HTTP CONNECT tunneling", 501);
  }

  if (/^http:\/\//i.test(rawUrl)) {
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      return null;
    }
    const port = url.port.length > 0 ? Number(url.port) : 80;
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return null;
    }
    const rawHost =
      url.hostname.startsWith("[") && url.hostname.endsWith("]")
        ? url.hostname.slice(1, -1)
        : url.hostname;
    if (!rawHost) {
      return null;
    }
    const originPath = `${url.pathname || "/"}${url.search}`;
    return {
      host: rawHost,
      port,
      originPath,
      absoluteUri: rawUrl,
      isAbsoluteForm: true,
    };
  }

  const hostHeader = req.headers["host"];
  if (!hostHeader) {
    return null;
  }
  const authority = parseAuthority(hostHeader, 80);
  if (!authority) {
    return null;
  }
  const originPath = rawUrl.startsWith("/") ? rawUrl : `/${rawUrl}`;
  const hostFormatted = formatHostHeader(authority.host, authority.port, 80);
  return {
    host: authority.host,
    port: authority.port,
    originPath,
    absoluteUri: `http://${hostFormatted}${originPath}`,
    isAbsoluteForm: false,
  };
}

/**
 * Creates a `node:http` (`llhttp`) proxy bridge fed by an external `net.Server`
 * (supporting both cold-started and `SCM_RIGHTS`-adopted listeners & early sockets).
 *
 * Guarantees:
 * - Pre-classifies every socket via `/proc` synchronously BEFORE handing it to `llhttp`.
 * - Preserves `allowHalfOpen` half-close semantics (`httpAllowHalfOpen = true`) across `SCM_RIGHTS`
 *   while destroying idle/premature EOF sockets cleanly (H4, H6).
 * - Preserves `mode: "connect"` (L4 passthrough) vs `mode: "http"` (absolute-form HTTP/1.1
 *   streaming over `MuxStream`, NEVER turning plaintext HTTP into `CONNECT :80`).
 * - Enforces `maxHeaderSize` (M8 -> 431), rejects non-CONNECT `https://` with `501` (M9),
 *   strips RFC 9110 hop-by-hop headers, and supports HTTP/1.1 Keep-Alive on client sockets.
 */
export function createHttpProxyServer(ctx: HttpProxyServerContext): HttpProxyBridge {
  const maxHeaderBytes = ctx.maxHeaderBytes ?? DEFAULT_MAX_HTTP_HEADER_BYTES;
  const headerTimeoutMs = ctx.headerTimeoutMs ?? DEFAULT_HEADER_TIMEOUT_MS;
  const keepAliveTimeoutMs = ctx.keepAliveTimeoutMs ?? DEFAULT_KEEP_ALIVE_TIMEOUT_MS;
  const directTimeoutMs = ctx.directConnectTimeoutMs ?? DEFAULT_DIRECT_CONNECT_TIMEOUT_MS;

  const socketMetaMap = new WeakMap<net.Socket, SocketMetadata>();
  const activeSockets = new Set<net.Socket>();

  const httpServer = http.createServer({
    maxHeaderSize: maxHeaderBytes,
    keepAliveTimeout: keepAliveTimeoutMs,
    headersTimeout: headerTimeoutMs,
    requestTimeout: 0, // Never time out long-lived SSE / gRPC / streaming responses
  });
  // H4: Keep writable half open when client sends request + immediate TCP FIN
  (httpServer as http.Server & { httpAllowHalfOpen?: boolean }).httpAllowHalfOpen = true;

  // H2: Single per-socket phase timer covering initial/next-request header deadline and Keep-Alive idle
  // because an unbound `http.createServer()` fed via `emit("connection", socket)` does not run Node's
  // internal `connectionsCheckingInterval` check.
  const clearSocketTimers = (socket: net.Socket, meta: SocketMetadata | undefined): void => {
    if (!meta) {
      return;
    }
    if (meta.phaseTimer !== null) {
      clearTimeout(meta.phaseTimer);
      meta.phaseTimer = null;
    }
    if (meta.onKeepAliveData !== null) {
      socket.off("data", meta.onKeepAliveData);
      meta.onKeepAliveData = null;
    }
  };

  const armHeaderTimer = (socket: net.Socket, meta: SocketMetadata): void => {
    clearSocketTimers(socket, meta);
    if (
      headerTimeoutMs <= 0 ||
      meta.upgradedToConnect ||
      meta.activeRequests > 0 ||
      socket.destroyed
    ) {
      return;
    }
    meta.phaseTimer = setTimeout(() => {
      meta.phaseTimer = null;
      if (!meta.upgradedToConnect && meta.activeRequests === 0 && !socket.destroyed) {
        finishHttpError(
          socket,
          408,
          "Request Timeout",
          "Timed out reading HTTP proxy request headers",
        );
      }
    }, headerTimeoutMs);
    meta.phaseTimer.unref?.();
  };

  const armKeepAliveTimers = (socket: net.Socket, meta: SocketMetadata): void => {
    clearSocketTimers(socket, meta);
    if (
      meta.upgradedToConnect ||
      meta.activeRequests > 0 ||
      socket.destroyed ||
      socket.readableEnded ||
      socket.writableEnded
    ) {
      return;
    }
    if (keepAliveTimeoutMs > 0) {
      meta.phaseTimer = setTimeout(() => {
        clearSocketTimers(socket, meta);
        if (!meta.upgradedToConnect && meta.activeRequests === 0 && !socket.destroyed) {
          socket.destroy();
        }
      }, keepAliveTimeoutMs);
      meta.phaseTimer.unref?.();
    }
    if (headerTimeoutMs > 0) {
      const onFirstByte = (): void => {
        if (meta.onKeepAliveData === onFirstByte) {
          meta.onKeepAliveData = null;
        }
        armHeaderTimer(socket, meta);
      };
      meta.onKeepAliveData = onFirstByte;
      socket.once("data", onFirstByte);
    }
  };

  let cooldownWaitPromise: Promise<void> | null = null;
  const waitCooldownOnce = (delayMs: number): Promise<void> => {
    if (!cooldownWaitPromise) {
      const waitMs = Math.max(1, Math.min(50, delayMs));
      cooldownWaitPromise = new Promise<void>((resolve) => {
        const t = setTimeout(() => {
          cooldownWaitPromise = null;
          resolve();
        }, waitMs);
        t.unref?.();
      });
    }
    return cooldownWaitPromise;
  };

  const classifySocketNow = (
    socket: net.Socket,
    currentMode: ClassifierMode,
  ): PreclassifiedSocketInfo => {
    if (currentMode === "domain-manual") {
      const debugEnabled = Boolean(ctx.isDebugRouteLogEnabled?.() && ctx.onRouteDecision);
      return {
        trafficClass: null,
        detailed: debugEnabled ? { trafficClass: null, reason: "domain-manual" } : null,
        classifierMode: currentMode,
        cooldownUnverified: false,
      };
    }
    if (ctx.classifyDetailed) {
      const detailed = ctx.classifyDetailed(socket);
      return {
        trafficClass: detailed.trafficClass,
        detailed,
        classifierMode: currentMode,
        cooldownUnverified: Boolean(detailed.cooldownUnverified),
        retryAfterMs: detailed.retryAfterMs,
      };
    }
    const trafficClass = ctx.classify(socket);
    return {
      trafficClass,
      detailed: null,
      classifierMode: currentMode,
      cooldownUnverified: false,
    };
  };

  const getOrClassifySocket = (socket: net.Socket): PreclassifiedSocketInfo => {
    const currentMode = ctx.getClassifierMode();
    const existing = socketMetaMap.get(socket);
    if (
      existing &&
      existing.classification.classifierMode === currentMode &&
      !existing.classification.cooldownUnverified
    ) {
      return existing.classification;
    }

    const updated = classifySocketNow(socket, currentMode);
    if (existing) {
      existing.classification = updated;
    }
    return updated;
  };

  /**
   * H5: When `/proc` skipped refresh solely due to its <=20ms cooldown (`cooldownUnverified`),
   * share one brief async wait before committing the route so newly-spawned `agy` gets verified
   * AND normal terminal traffic is NEVER misrouted into domain-whitelist tunnel mode.
   */
  const resolveSocketClassification = async (
    socket: net.Socket,
  ): Promise<PreclassifiedSocketInfo> => {
    const initial = getOrClassifySocket(socket);
    if (!initial.cooldownUnverified || socket.destroyed) {
      return initial;
    }
    await waitCooldownOnce(initial.retryAfterMs ?? 20);
    if (socket.destroyed) {
      return initial;
    }
    return getOrClassifySocket(socket);
  };

  const openTunnelStreamWithFailoverRetry = async (
    isCoreIde: boolean,
    clientSocket: net.Socket,
    target: { mode: "connect" | "http"; host: string; port: number },
  ): Promise<Duplex> => {
    const maxAttempts = target.mode === "http" ? 2 : 1;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const session = await ctx.acquireTunnel(isCoreIde, clientSocket);
      if (clientSocket.destroyed) {
        throw new TunnelUnavailableError("Client disconnected before tunnel stream opened", 503);
      }
      const openStartedAt = Date.now();
      try {
        const stream = await session.openStream(target);
        // Belt-and-suspenders guard for C1
        if (stream.destroyed || stream.errored) {
          if (attempt + 1 < maxAttempts && session.isClosed) {
            continue;
          }
          throw new MuxOpenError("STREAM_CLOSED", "Tunnel stream closed before ready");
        }
        return stream;
      } catch (err) {
        // If a Keep-Alive HTTP request immediately raced a Leader -> Standby tunnel drop,
        // retry once so it seamlessly enters the Boot Hold Queue for the promoted Standby.
        if (
          attempt + 1 < maxAttempts &&
          session.isClosed &&
          Date.now() - openStartedAt < 25 &&
          !clientSocket.destroyed
        ) {
          continue;
        }
        throw err;
      }
    }
    throw new TunnelUnavailableError("Reverse tunnel unavailable during failover", 503);
  };

  // M8 / H6 / H2: Handle llhttp parser errors (431 oversize header, 408 timeout, 400 malformed, premature EOF)
  httpServer.on("clientError", (err: NodeJS.ErrnoException, socket: Duplex) => {
    const netSock = socket as net.Socket;
    clearSocketTimers(netSock, socketMetaMap.get(netSock));
    if (socket.destroyed) {
      return;
    }
    if (err.code === "ECONNRESET" || !socket.writable) {
      socket.destroy();
      return;
    }
    if (err.code === "HPE_HEADER_OVERFLOW") {
      finishHttpError(
        socket,
        431,
        "Request Header Fields Too Large",
        "HTTP request headers too large",
      );
      return;
    }
    if (err.code === "ERR_HTTP_REQUEST_TIMEOUT") {
      finishHttpError(socket, 408, "Request Timeout", "Timed out reading HTTP proxy request headers");
      return;
    }
    finishHttpError(socket, 400, "Bad Request", "Malformed HTTP proxy request");
  });

  // L4 HTTPS / arbitrary TCP CONNECT tunneling (`mode: "connect"`)
  httpServer.on("connect", (req: IncomingMessage, clientSocket: Duplex, head: Buffer) => {
    const netSock = clientSocket as net.Socket;
    netSock.setNoDelay(true);
    netSock.allowHalfOpen = true;

    const meta = socketMetaMap.get(netSock);
    if (meta) {
      meta.upgradedToConnect = true;
      clearSocketTimers(netSock, meta);
    }

    // Pause immediately while routing / awaiting Boot Hold Queue / dialing upstream
    clientSocket.pause();

    const noopError = (): void => {};
    clientSocket.on("error", noopError);

    const authority = parseAuthority(req.url ?? "", 443);
    if (!authority) {
      finishHttpError(clientSocket, 400, "Bad Request", "Malformed CONNECT authority");
      return;
    }

    void (async () => {
      const classification = await resolveSocketClassification(netSock);
      if (clientSocket.destroyed) {
        return;
      }
      const config = ctx.getConfig();
      const decision = resolveProxyRoute(authority.host, classification.trafficClass, config);

      if (ctx.onRouteDecision && (ctx.isDebugRouteLogEnabled?.() ?? true)) {
        ctx.onRouteDecision({
          method: "CONNECT",
          host: authority.host,
          port: authority.port,
          route: decision.route,
          bucket: decision.bucket,
          classifierMode: classification.classifierMode,
          pid: classification.detailed?.pid,
          exe: classification.detailed?.exe,
          reason: decision.reason ?? classification.detailed?.reason ?? "unknown",
        });
      }

      if (decision.route === "direct") {
        try {
          const upstream = await connectDirectTcp(authority.host, authority.port, directTimeoutMs);
          if (clientSocket.destroyed) {
            upstream.destroy();
            return;
          }
          clientSocket.off("error", noopError);
          clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          bridgeDuplex(clientSocket, upstream, decision.bucket, ctx, head);
        } catch (err) {
          if (err instanceof TunnelUnavailableError && err.statusCode === 504) {
            finishHttpError(clientSocket, 504, "Gateway Timeout", err.message);
          } else {
            const msg = err instanceof Error ? err.message : String(err);
            finishHttpError(clientSocket, 502, "Bad Gateway", `Direct connect failed: ${msg}`);
          }
        }
        return;
      }

      // Tunnel CONNECT route (`mode: "connect"`)
      let stream: Duplex;
      try {
        stream = await openTunnelStreamWithFailoverRetry(decision.isCoreIde, netSock, {
          mode: "connect",
          host: authority.host,
          port: authority.port,
        });
      } catch (err) {
        if (err instanceof TunnelUnavailableError) {
          finishHttpError(
            clientSocket,
            err.statusCode,
            err.statusCode === 504 ? "Gateway Timeout" : "Service Unavailable",
            err.message,
          );
        } else if (err instanceof MuxOpenError && err.code === "OPEN_TIMEOUT") {
          finishHttpError(clientSocket, 504, "Gateway Timeout", err.message);
        } else {
          const msg = err instanceof Error ? err.message : String(err);
          finishHttpError(clientSocket, 502, "Bad Gateway", `Tunnel upstream failed: ${msg}`);
        }
        return;
      }

      if (clientSocket.destroyed) {
        stream.destroy();
        return;
      }

      clientSocket.off("error", noopError);
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      bridgeDuplex(clientSocket, stream, decision.bucket, ctx, head);
    })();
  });

  // Plaintext HTTP proxy (`mode: "http"` over MuxStream, or direct `http.request`)
  httpServer.on("request", (req: IncomingMessage, res: ServerResponse) => {
    const clientSocket = req.socket;
    const meta = socketMetaMap.get(clientSocket);
    if (meta) {
      meta.activeRequests += 1;
      clearSocketTimers(clientSocket, meta);
    }

    let requestFinished = false;
    const onRequestDone = (): void => {
      if (requestFinished) {
        return;
      }
      requestFinished = true;
      if (meta) {
        meta.activeRequests = Math.max(0, meta.activeRequests - 1);
        if (meta.activeRequests === 0 && !meta.upgradedToConnect && !clientSocket.destroyed) {
          // H4: Once all active responses finish on a half-closed socket, close our write half cleanly
          if (clientSocket.readableEnded) {
            if (!clientSocket.writableEnded) {
              clientSocket.end();
            }
          } else if (!clientSocket.writableEnded) {
            // H2: Keep-Alive socket returned to idle — enforce keepAliveTimeout & arm header timeout on next request bytes
            armKeepAliveTimers(clientSocket, meta);
          }
        }
      }
    };
    res.once("finish", onRequestDone);
    res.once("close", onRequestDone);

    // Pause request body stream BEFORE any await so zero body bytes are lost in Boot Hold Queue
    req.pause();

    let target: ParsedPlainHttpTarget | null;
    try {
      target = parsePlainHttpTarget(req);
    } catch (err) {
      if (err instanceof TunnelUnavailableError && err.statusCode === 501) {
        sendResponseError(res, 501, "Not Implemented", err.message);
        return;
      }
      sendResponseError(res, 400, "Bad Request", "Malformed HTTP proxy request");
      return;
    }

    if (!target) {
      sendResponseError(res, 400, "Bad Request", "Malformed HTTP proxy request");
      return;
    }

    const handleResolvedRequest = (classification: PreclassifiedSocketInfo): void => {
      if (clientSocket.destroyed || res.destroyed) {
        return;
      }
      const config = ctx.getConfig();
      const decision = resolveProxyRoute(target.host, classification.trafficClass, config);

      if (ctx.onRouteDecision && (ctx.isDebugRouteLogEnabled?.() ?? true)) {
        ctx.onRouteDecision({
          method: req.method ?? "GET",
          host: target.host,
          port: target.port,
          route: decision.route,
          bucket: decision.bucket,
          classifierMode: classification.classifierMode,
          pid: classification.detailed?.pid,
          exe: classification.detailed?.exe,
          reason: decision.reason ?? classification.detailed?.reason ?? "unknown",
        });
      }

      // M5: For absolute-form plaintext HTTP requests (`GET http://target[:port]/path`),
      // unconditionally rebuild `Host` from the parsed target URI so stale/mismatched `Host`
      // headers are never forwarded. Keep `origin-form` using its original `Host` header.
      const forwardedHeaders = stripHopByHopHeaders(req.headers);
      const existingHostKey = Object.keys(forwardedHeaders).find((k) => k.toLowerCase() === "host");
      if (target.isAbsoluteForm) {
        if (existingHostKey && existingHostKey !== "host") {
          delete forwardedHeaders[existingHostKey];
        }
        forwardedHeaders["host"] = formatHostHeader(target.host, target.port, 80);
      } else if (!existingHostKey) {
        forwardedHeaders["host"] = formatHostHeader(target.host, target.port, 80);
      }

      const forwardHttpRequest = (tunnelStream: Duplex | null): void => {
        let statsActive = true;
        ctx.onConnectionStart(decision.bucket);
        const endStatsOnce = (): void => {
          if (!statsActive) {
            return;
          }
          statsActive = false;
          ctx.onConnectionEnd(decision.bucket);
        };

        ctx.onBytesUp(decision.bucket, estimateHttpHeadersBytes(req.rawHeaders));

        let upstreamReq: http.ClientRequest;
        let directUpstreamSocket: net.Socket | null = null;
        if (tunnelStream === null) {
          upstreamReq = http.request({
            host: target.host,
            port: target.port,
            method: req.method ?? "GET",
            path: target.originPath,
            headers: {
              ...forwardedHeaders,
              connection: "close",
            },
            setHost: false,
            timeout: directTimeoutMs,
            createConnection: () => {
              const s = net.connect({
                host: target.host,
                port: target.port,
                allowHalfOpen: true,
              });
              s.setNoDelay(true);
              directUpstreamSocket = s;
              return s;
            },
          });

          const propagateDirectHalfClose = (): void => {
            const sock = directUpstreamSocket ?? upstreamReq.socket;
            if (sock && !sock.destroyed && !sock.writableEnded) {
              sock.end();
            }
          };
          const onClientFin = (): void => {
            if (upstreamReq.writableFinished) {
              propagateDirectHalfClose();
            }
          };
          if (clientSocket.readableEnded) {
            upstreamReq.once("finish", propagateDirectHalfClose);
          } else {
            clientSocket.once("end", onClientFin);
            upstreamReq.once("finish", () => {
              if (clientSocket.readableEnded) {
                propagateDirectHalfClose();
              }
            });
            res.once("close", () => {
              clientSocket.off("end", onClientFin);
            });
          }
        } else {
          upstreamReq = http.request({
            method: req.method ?? "GET",
            path: target.absoluteUri,
            headers: {
              ...forwardedHeaders,
              connection: "close",
            },
            setHost: false,
            createConnection: () => tunnelStream as unknown as net.Socket,
          });
        }

        upstreamReq.on("timeout", () => {
          upstreamReq.destroy(
            new TunnelUnavailableError(`Direct connect to ${target.host}:${target.port} timed out`, 504),
          );
        });

        upstreamReq.on("error", (err: Error) => {
          endStatsOnce();
          if (tunnelStream && !tunnelStream.destroyed) {
            tunnelStream.destroy();
          }
          if (err instanceof TunnelUnavailableError && err.statusCode === 504) {
            sendResponseError(res, 504, "Gateway Timeout", err.message);
          } else {
            sendResponseError(res, 502, "Bad Gateway", `Upstream HTTP request failed: ${err.message}`);
          }
        });

        upstreamReq.on("response", (upstreamRes: IncomingMessage) => {
          ctx.onBytesDown(decision.bucket, estimateHttpHeadersBytes(upstreamRes.rawHeaders));

          const respHeaders = stripHopByHopHeaders(upstreamRes.headers, {
            stripTransferEncoding: true,
          });

          res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.statusMessage, respHeaders);

          upstreamRes.on("data", (chunk: Buffer) => {
            ctx.onBytesDown(decision.bucket, chunk.length);
          });

          upstreamRes.on("error", () => {
            endStatsOnce();
            if (tunnelStream && !tunnelStream.destroyed) {
              tunnelStream.destroy();
            }
            if (!res.destroyed) {
              res.destroy();
            }
          });

          upstreamRes.once("end", () => {
            endStatsOnce();
            if (tunnelStream && !tunnelStream.writableEnded && !tunnelStream.destroyed) {
              tunnelStream.end();
            }
          });

          upstreamRes.pipe(res);
        });

        req.on("data", (chunk: Buffer) => {
          ctx.onBytesUp(decision.bucket, chunk.length);
        });

        req.on("aborted", () => {
          endStatsOnce();
          upstreamReq.destroy();
          if (tunnelStream && !tunnelStream.destroyed) {
            tunnelStream.destroy();
          }
        });

        res.once("close", () => {
          if (!res.writableEnded) {
            endStatsOnce();
            upstreamReq.destroy();
            if (tunnelStream && !tunnelStream.destroyed) {
              tunnelStream.destroy();
            }
          }
        });

        req.pipe(upstreamReq);
        req.resume();
      };

      if (decision.route === "direct") {
        forwardHttpRequest(null);
        return;
      }

      // Tunnel plaintext HTTP route (`mode: "http"`, NEVER `CONNECT :80`!)
      void (async () => {
        let stream: Duplex;
        try {
          stream = await openTunnelStreamWithFailoverRetry(decision.isCoreIde, clientSocket, {
            mode: "http",
            host: target.host,
            port: target.port,
          });
        } catch (err) {
          if (err instanceof TunnelUnavailableError) {
            sendResponseError(
              res,
              err.statusCode,
              err.statusCode === 504 ? "Gateway Timeout" : "Service Unavailable",
              err.message,
            );
          } else if (err instanceof MuxOpenError && err.code === "OPEN_TIMEOUT") {
            sendResponseError(res, 504, "Gateway Timeout", err.message);
          } else {
            const msg = err instanceof Error ? err.message : String(err);
            sendResponseError(res, 502, "Bad Gateway", `Tunnel upstream failed: ${msg}`);
          }
          return;
        }

        if (clientSocket.destroyed || res.destroyed) {
          stream.destroy();
          return;
        }

        forwardHttpRequest(stream);
      })();
    };

    const initialClass = getOrClassifySocket(clientSocket);
    if (!initialClass.cooldownUnverified) {
      handleResolvedRequest(initialClass);
    } else {
      void resolveSocketClassification(clientSocket).then(handleResolvedRequest);
    }
  });

  const acceptSocket = (socket: net.Socket, options?: { resumeAfterEmit?: boolean }): void => {
    socket.setNoDelay(true);
    socket.allowHalfOpen = true;
    activeSockets.add(socket);

    // Boundary 1: Synchronously classify via /proc BEFORE handing socket to llhttp!
    const classifierMode = ctx.getClassifierMode();
    const classification = classifySocketNow(socket, classifierMode);

    const meta: SocketMetadata = {
      classification,
      activeRequests: 0,
      upgradedToConnect: false,
      phaseTimer: null,
      onKeepAliveData: null,
    };
    socketMetaMap.set(socket, meta);

    socket.once("close", () => {
      clearSocketTimers(socket, meta);
      activeSockets.delete(socket);
    });
    socket.once("error", () => {
      clearSocketTimers(socket, meta);
    });

    // H6: Ensure premature EOF or idle Keep-Alive EOF closes half-open sockets cleanly
    socket.on("end", () => {
      if (
        !meta.upgradedToConnect &&
        meta.activeRequests === 0 &&
        !socket.destroyed &&
        !socket.writableEnded
      ) {
        socket.end();
      }
    });

    // H2: Arm explicit per-socket header-read timeout BEFORE emitting connection to llhttp
    armHeaderTimer(socket, meta);

    httpServer.emit("connection", socket);

    if (options?.resumeAfterEmit) {
      socket.resume();
    }
  };

  const close = (): void => {
    // Destroy idle Keep-Alive sockets immediately so daemon shutdown never stalls waiting on idle clients
    for (const sock of activeSockets) {
      const meta = socketMetaMap.get(sock);
      if (!meta || (!meta.upgradedToConnect && meta.activeRequests === 0)) {
        clearSocketTimers(sock, meta);
        if (!sock.destroyed) {
          sock.destroy();
        }
      }
    }
    try {
      httpServer.closeIdleConnections?.();
      httpServer.close();
    } catch {
      // Ignore if unbound
    }
  };

  return {
    server: httpServer,
    acceptSocket,
    close,
  };
}
