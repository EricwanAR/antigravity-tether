import type net from "node:net";
import { MuxSession } from "@antigravity-tether/shared";
import type { TunnelState } from "@antigravity-tether/shared";
import type { DaemonLogger } from "./logger.ts";

export const DEFAULT_MAX_PENDING_UNAUTH_TUNNEL_CONNECTIONS = 8;

export interface TunnelManagerOptions {
  maxPendingUnauthTunnelConnections?: number;
  pingIntervalMs: number;
  pingTimeoutMs: number;
  authTimeoutMs: number;
  verifyToken: (token: Buffer) => boolean;
  getLeaderWindowId: () => string | null;
  isStopping: () => boolean;
  getLogger: () => DaemonLogger;
  onConnected: (session: MuxSession) => void;
  onRtt: () => void;
  onDisconnected: (reason: string) => void;
  onSocketClosed: () => void;
}

/**
 * Manages incoming reverse binary Mux tunnel connections, authentication gating,
 * pending-unauthenticated connection capping, active session replacement, and RTT state.
 */
export class TunnelManager {
  private readonly maxPendingUnauthTunnelConnections: number;
  private pingIntervalMs: number;
  private pingTimeoutMs: number;
  private authTimeoutMs: number;

  private readonly pendingUnauthTunnelSockets = new Set<net.Socket>();
  private readonly allTunnelSockets = new Set<net.Socket>();
  private lastUnauthCapWarnAt = 0;

  private tunnelSession: MuxSession | null = null;
  private tunnelState: TunnelState = "disconnected";
  private tunnelRttMs: number | null = null;
  private lastTunnelConnectedAt: number | null = null;
  private lastTunnelError: string | null = null;

  private readonly verifyToken: (token: Buffer) => boolean;
  private readonly getLeaderWindowId: () => string | null;
  private readonly isStopping: () => boolean;
  private readonly getLogger: () => DaemonLogger;
  private readonly onConnected: (session: MuxSession) => void;
  private readonly onRtt: () => void;
  private readonly onDisconnected: (reason: string) => void;
  private readonly onSocketClosed: () => void;

  constructor(options: TunnelManagerOptions) {
    this.maxPendingUnauthTunnelConnections = Math.max(
      1,
      options.maxPendingUnauthTunnelConnections ?? DEFAULT_MAX_PENDING_UNAUTH_TUNNEL_CONNECTIONS,
    );
    this.pingIntervalMs = options.pingIntervalMs;
    this.pingTimeoutMs = options.pingTimeoutMs;
    this.authTimeoutMs = options.authTimeoutMs;
    this.verifyToken = options.verifyToken;
    this.getLeaderWindowId = options.getLeaderWindowId;
    this.isStopping = options.isStopping;
    this.getLogger = options.getLogger;
    this.onConnected = options.onConnected;
    this.onRtt = options.onRtt;
    this.onDisconnected = options.onDisconnected;
    this.onSocketClosed = options.onSocketClosed;
  }

  get state(): TunnelState {
    return this.tunnelState;
  }

  set state(value: TunnelState) {
    this.tunnelState = value;
  }

  get rttMs(): number | null {
    return this.tunnelRttMs;
  }

  get lastConnectedAt(): number | null {
    return this.lastTunnelConnectedAt;
  }

  get lastError(): string | null {
    return this.lastTunnelError;
  }

  get hasActiveSession(): boolean {
    return this.tunnelSession !== null;
  }

  get activeSession(): MuxSession | null {
    return this.tunnelSession;
  }

  get totalSocketCount(): number {
    return this.allTunnelSockets.size;
  }

  getReadySession(): MuxSession | null {
    if (
      this.tunnelSession !== null &&
      !this.tunnelSession.isClosed &&
      this.tunnelSession.isAuthenticated
    ) {
      return this.tunnelSession;
    }
    return null;
  }

  updateTiming(opts: {
    pingIntervalMs?: number;
    pingTimeoutMs?: number;
    authTimeoutMs?: number;
  }): void {
    if (opts.pingIntervalMs !== undefined) {
      this.pingIntervalMs = opts.pingIntervalMs;
    }
    if (opts.pingTimeoutMs !== undefined) {
      this.pingTimeoutMs = opts.pingTimeoutMs;
    }
    if (opts.authTimeoutMs !== undefined) {
      this.authTimeoutMs = opts.authTimeoutMs;
    }
  }

  handleIncomingConnection(socket: net.Socket): void {
    if (this.isStopping()) {
      socket.destroy();
      return;
    }

    // Practical Tip #3: Multi-tenant host protection — cap concurrent unauthenticated tunnel sockets
    if (this.pendingUnauthTunnelSockets.size >= this.maxPendingUnauthTunnelConnections) {
      const now = Date.now();
      if (now - this.lastUnauthCapWarnAt >= 5_000) {
        this.lastUnauthCapWarnAt = now;
        this.getLogger().warn(
          `Rejected incoming tunnel connection: unauthenticated connection cap (${this.maxPendingUnauthTunnelConnections}) reached`,
        );
      }
      socket.destroy();
      return;
    }

    this.allTunnelSockets.add(socket);
    this.pendingUnauthTunnelSockets.add(socket);
    const removePendingUnauth = (): void => {
      this.pendingUnauthTunnelSockets.delete(socket);
    };
    socket.once("close", () => {
      removePendingUnauth();
      this.allTunnelSockets.delete(socket);
      this.onSocketClosed();
    });

    const session = new MuxSession(socket, {
      role: "server",
      pingIntervalMs: this.pingIntervalMs,
      pingTimeoutMs: this.pingTimeoutMs,
    });

    // Attach error listener so failed auth/socket errors never throw uncaught
    session.on("error", (err) => {
      if (this.tunnelSession === session) {
        this.getLogger().warn(`Active tunnel session error: ${err.message}`);
      }
    });

    void session.authenticateServer(this.verifyToken, this.authTimeoutMs).then(
      () => {
        removePendingUnauth();
        if (this.isStopping() || session.isClosed) {
          session.close();
          return;
        }

        // Replace any older tunnel session cleanly without triggering failover
        const previous = this.tunnelSession;
        this.tunnelSession = session;
        if (previous && previous !== session) {
          previous.close();
        }

        this.tunnelState = "connected";
        this.lastTunnelConnectedAt = Date.now();
        this.lastTunnelError = null;

        this.getLogger().info(
          `Reverse tunnel authenticated and connected (leader=${this.getLeaderWindowId() ?? "none"}, remote=${socket.remoteAddress ?? "?"}:${socket.remotePort ?? "?"})`,
        );

        session.on("rtt", (rttMs) => {
          if (this.tunnelSession === session) {
            this.tunnelRttMs = rttMs;
            this.onRtt();
          }
        });

        session.once("close", () => {
          this.handleActiveTunnelDrop(session, "Tunnel connection closed");
        });

        this.onConnected(session);
      },
      (err: unknown) => {
        removePendingUnauth();
        const message = err instanceof Error ? err.message : String(err);
        this.getLogger().warn(`Rejected incoming tunnel connection: ${message}`);
        if (this.tunnelSession === null) {
          this.lastTunnelError = message;
        }
        session.destroy();
      },
    );
  }

  dropForLeaderDisconnect(): void {
    if (this.tunnelSession) {
      const oldSession = this.tunnelSession;
      this.tunnelSession = null;
      this.tunnelRttMs = null;
      oldSession.close();
    }
  }

  destroyAll(): void {
    if (this.tunnelSession) {
      const s = this.tunnelSession;
      this.tunnelSession = null;
      // Force-destroy active tunnel session; `allTunnelSockets` below catches all pending/replaced ones too
      s.destroy();
    }

    this.pendingUnauthTunnelSockets.clear();
    for (const tunnelSock of this.allTunnelSockets) {
      if (!tunnelSock.destroyed) {
        tunnelSock.destroy();
      }
    }
    this.allTunnelSockets.clear();
  }

  private handleActiveTunnelDrop(session: MuxSession, reason: string): void {
    if (this.tunnelSession !== session) {
      return;
    }
    this.tunnelSession = null;
    this.tunnelRttMs = null;
    this.lastTunnelError = reason;

    if (this.isStopping()) {
      this.tunnelState = "disconnected";
      return;
    }

    this.getLogger().warn(`Active reverse tunnel dropped: ${reason}`);
    this.onDisconnected(reason);
  }
}
