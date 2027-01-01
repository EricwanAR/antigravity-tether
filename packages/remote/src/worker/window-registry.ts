import fs from "node:fs";
import type net from "node:net";
import { sendNdjson } from "@antigravity-tether/shared";
import type {
  DaemonStatusSnapshot,
  DaemonToRemoteExtMessage,
} from "@antigravity-tether/shared";
import type { DaemonLogger } from "./logger.ts";

export interface WindowClient {
  windowId: string;
  socket: net.Socket;
  pid: number;
  ppid?: number;
  execPath?: string;
  extensionPath?: string;
  extensionVersion?: string;
  protocolVersion: number;
  connectedAt: number;
  lastHeartbeatAt: number;
  statsSubscribed: boolean;
}

export interface WindowRegistryOptions {
  getLogger: () => DaemonLogger;
  getStatusSnapshot: () => DaemonStatusSnapshot;
  isStopping: () => boolean;
  issueAuthToken: () => string;
  onLeaderChanged: (leaderWindowId: string | null) => void;
}

/**
 * Manages connected remote extension windows, accepted UDS sockets,
 * Leader/Standby election & failover notifications, known extension paths,
 * and throttled status/traffic broadcasts.
 */
export class WindowRegistry {
  private readonly acceptedUdsSockets = new Set<net.Socket>();
  private readonly windows = new Map<string, WindowClient>();
  private readonly knownExtensionPaths = new Set<string>();
  private leaderWindowId: string | null = null;
  private allWindowsDisconnectedAt: number | null = null;
  private statusBroadcastTimer: ReturnType<typeof setTimeout> | null = null;
  private trafficBroadcastTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly getLogger: () => DaemonLogger;
  private readonly getStatusSnapshot: () => DaemonStatusSnapshot;
  private readonly isStopping: () => boolean;
  private readonly issueAuthToken: () => string;
  private readonly onLeaderChanged: (leaderWindowId: string | null) => void;

  constructor(options: WindowRegistryOptions) {
    this.getLogger = options.getLogger;
    this.getStatusSnapshot = options.getStatusSnapshot;
    this.isStopping = options.isStopping;
    this.issueAuthToken = options.issueAuthToken;
    this.onLeaderChanged = options.onLeaderChanged;
  }

  get size(): number {
    return this.windows.size;
  }

  getLeaderWindowId(): string | null {
    return this.leaderWindowId;
  }

  setLeaderWindowId(windowId: string | null): void {
    this.leaderWindowId = windowId;
  }

  getAllWindowsDisconnectedAt(): number | null {
    return this.allWindowsDisconnectedAt;
  }

  markAllWindowsDisconnected(timestamp = Date.now()): void {
    this.allWindowsDisconnectedAt = timestamp;
  }

  clearAllWindowsDisconnected(): void {
    this.allWindowsDisconnectedAt = null;
  }

  addAcceptedSocket(socket: net.Socket): void {
    this.acceptedUdsSockets.add(socket);
  }

  deleteAcceptedSocket(socket: net.Socket): void {
    this.acceptedUdsSockets.delete(socket);
  }

  getWindow(windowId: string): WindowClient | undefined {
    return this.windows.get(windowId);
  }

  registerWindow(client: WindowClient): void {
    const existing = this.windows.get(client.windowId);
    if (existing && existing.socket !== client.socket) {
      existing.socket.destroy();
    }
    this.windows.set(client.windowId, client);
    if (client.extensionPath) {
      this.knownExtensionPaths.add(client.extensionPath);
    }
    this.allWindowsDisconnectedAt = null;
  }

  removeWindowIfSocketMatches(windowId: string, socket: net.Socket): boolean {
    const current = this.windows.get(windowId);
    if (!current || current.socket !== socket) {
      return false;
    }
    this.windows.delete(windowId);
    return true;
  }

  hasOtherWindow(excludeWindowId: string): boolean {
    for (const winId of this.windows.keys()) {
      if (winId !== excludeWindowId) {
        return true;
      }
    }
    return false;
  }

  hasKnownExtensionPaths(): boolean {
    return this.knownExtensionPaths.size > 0;
  }

  hasAnyExistingExtensionPath(): boolean {
    for (const extPath of this.knownExtensionPaths) {
      try {
        if (fs.existsSync(extPath)) {
          return true;
        }
      } catch {
        // Treat unreadable path as missing
      }
    }
    return false;
  }

  findNextStandbyWindow(excludeWindowId: string | null): WindowClient | null {
    for (const [id, win] of this.windows) {
      if (id !== excludeWindowId && !win.socket.destroyed && win.socket.writable) {
        return win;
      }
    }
    return null;
  }

  electLeader(newLeaderId: string, reason: string, requestId?: string): void {
    const target = this.windows.get(newLeaderId);
    if (!target) {
      return;
    }

    const previousLeaderId = this.leaderWindowId;
    this.leaderWindowId = newLeaderId;
    const tokenHex = this.issueAuthToken();

    this.getLogger().info(
      `Leader elected (leader=${newLeaderId}, previous=${previousLeaderId ?? "none"}, reason=${reason})`,
    );

    if (previousLeaderId !== newLeaderId) {
      this.onLeaderChanged(newLeaderId);
    }

    for (const [id, win] of this.windows) {
      if (id === newLeaderId) {
        sendNdjson(win.socket, {
          type: "ROLE_ASSIGNED",
          requestId,
          role: "leader",
          leaderWindowId: newLeaderId,
          tokenHex,
          reason,
        } satisfies DaemonToRemoteExtMessage);
      } else {
        sendNdjson(win.socket, {
          type: "ROLE_ASSIGNED",
          role: "standby",
          leaderWindowId: newLeaderId,
          reason,
        } satisfies DaemonToRemoteExtMessage);
      }
    }
  }

  broadcast(msg: DaemonToRemoteExtMessage): void {
    for (const win of this.windows.values()) {
      sendNdjson(win.socket, msg);
    }
  }

  broadcastExcept(excludeWindowId: string, msg: DaemonToRemoteExtMessage): void {
    for (const [winId, win] of this.windows) {
      if (winId !== excludeWindowId) {
        sendNdjson(win.socket, msg);
      }
    }
  }

  broadcastStatusNow(): void {
    this.clearBroadcastTimers();
    if (this.windows.size === 0) {
      return;
    }
    this.broadcast({
      type: "STATUS_UPDATE",
      status: this.getStatusSnapshot(),
    });
  }

  scheduleStatusBroadcast(): void {
    if (this.windows.size === 0 || this.statusBroadcastTimer !== null || this.isStopping()) {
      return;
    }
    this.statusBroadcastTimer = setTimeout(() => {
      this.statusBroadcastTimer = null;
      if (this.windows.size > 0 && !this.isStopping()) {
        this.broadcast({
          type: "STATUS_UPDATE",
          status: this.getStatusSnapshot(),
        });
      }
    }, 250);
    this.statusBroadcastTimer.unref?.();
  }

  hasStatsSubscriber(): boolean {
    for (const win of this.windows.values()) {
      if (win.statsSubscribed) {
        return true;
      }
    }
    return false;
  }

  scheduleTrafficBroadcast(): void {
    if (!this.hasStatsSubscriber() || this.trafficBroadcastTimer !== null || this.isStopping()) {
      return;
    }
    this.trafficBroadcastTimer = setTimeout(() => {
      this.trafficBroadcastTimer = null;
      if (this.isStopping() || !this.hasStatsSubscriber()) {
        return;
      }
      const msg: DaemonToRemoteExtMessage = {
        type: "STATUS_UPDATE",
        status: this.getStatusSnapshot(),
      };
      for (const win of this.windows.values()) {
        if (win.statsSubscribed) {
          sendNdjson(win.socket, msg);
        }
      }
    }, 250);
    this.trafficBroadcastTimer.unref?.();
  }

  clearBroadcastTimers(): void {
    if (this.statusBroadcastTimer !== null) {
      clearTimeout(this.statusBroadcastTimer);
      this.statusBroadcastTimer = null;
    }
    if (this.trafficBroadcastTimer !== null) {
      clearTimeout(this.trafficBroadcastTimer);
      this.trafficBroadcastTimer = null;
    }
  }

  destroyAll(): void {
    // H3: Destroy EVERY accepted UDS socket (including pre-HELLO and upgrade sockets)
    for (const sock of this.acceptedUdsSockets) {
      sock.end();
      sock.destroy();
    }
    this.acceptedUdsSockets.clear();
    for (const win of this.windows.values()) {
      win.socket.end();
      win.socket.destroy();
    }
    this.windows.clear();
    this.leaderWindowId = null;
  }
}
