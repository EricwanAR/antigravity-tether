import type net from "node:net";
import {
  compareSemver,
  NdjsonFramer,
  parseSemver,
  PROTOCOL_VERSION,
  sendNdjson,
} from "@antigravity-tether/shared";
import type {
  DaemonStatusSnapshot,
  DaemonToRemoteExtMessage,
  RemoteDiagnosticsResult,
  RemoteExtToDaemonMessage,
  RemoteHelloMessage,
  RemoteRuntimeConfig,
  TunnelState,
} from "@antigravity-tether/shared";
import type { DaemonLogger } from "./logger.ts";
import type { ProcClassifier } from "./proc-classifier.ts";
import type { WindowClient, WindowRegistry } from "./window-registry.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export interface UdsProtocolHandlerDeps {
  windowRegistry: WindowRegistry;
  classifier: ProcClassifier;
  getLogger: () => DaemonLogger;
  getProxyPort: () => number;
  getTunnelPort: () => number;
  getDaemonExtensionVersion: () => string | null;
  setDaemonExtensionVersion: (version: string) => void;
  getTunnelState: () => TunnelState;
  setTunnelState: (state: TunnelState) => void;
  dropTunnelForLeaderDisconnect: () => void;
  issueFreshAuthToken: () => string;
  clearActiveToken: () => void;
  mergeRuntimeConfig: (partial: Partial<RemoteRuntimeConfig>) => void;
  updateConfig: (partial: Partial<RemoteRuntimeConfig>) => DaemonStatusSnapshot;
  getStatusSnapshot: (options?: { includeRecentLogs?: boolean }) => DaemonStatusSnapshot;
  runDiagnostics: () => RemoteDiagnosticsResult;
  onLeaderChanged: (leaderWindowId: string | null) => void;
  cancelIdleTimer: () => void;
  reconcileIdleTimer: () => void;
  shutdown: (reason: string, exitCode: number) => Promise<void>;
}

/**
 * Handles UDS NDJSON framing and control-plane messages between remote extension
 * windows and the daemon, preserving zero-mutation HELLO validation, semver upgrade
 * step-aside, atomic sole-window SHUTDOWN, and Leader/Standby failover semantics.
 */
export class UdsProtocolHandler {
  private readonly deps: UdsProtocolHandlerDeps;

  constructor(deps: UdsProtocolHandlerDeps) {
    this.deps = deps;
  }

  handleClient(socket: net.Socket): void {
    this.deps.windowRegistry.addAcceptedSocket(socket);
    let registeredWindowId: string | null = null;

    const framer = new NdjsonFramer({
      onMessage: (raw) => {
        if (!isRecord(raw) || typeof raw["type"] !== "string") {
          sendNdjson(socket, {
            type: "ERROR",
            code: "INVALID_MESSAGE",
            message: "IPC message must be a JSON object with a string type",
          } satisfies DaemonToRemoteExtMessage);
          return;
        }
        const msg = raw as RemoteExtToDaemonMessage;
        if (msg.type === "HELLO") {
          registeredWindowId = msg.windowId;
        }
        this.handleMessage(socket, msg);
      },
      onError: (err) => {
        this.deps.getLogger().warn(`Malformed UDS NDJSON frame: ${err.message}`);
        sendNdjson(socket, {
          type: "ERROR",
          code: "MALFORMED_NDJSON",
          message: err.message,
        } satisfies DaemonToRemoteExtMessage);
      },
    });

    socket.on("data", (chunk: Buffer) => {
      framer.push(chunk);
    });

    socket.on("error", () => {
      // Handled by close
    });

    socket.on("close", () => {
      this.deps.windowRegistry.deleteAcceptedSocket(socket);
      if (registeredWindowId !== null) {
        this.handleWindowDisconnected(registeredWindowId, socket);
      }
    });
  }

  private handleMessage(socket: net.Socket, msg: RemoteExtToDaemonMessage): void {
    const { windowRegistry } = this.deps;

    switch (msg.type) {
      case "HELLO":
        this.handleWindowHello(socket, msg);
        break;

      case "UPDATE_CONFIG": {
        const snapshot = this.deps.updateConfig(msg.config);
        if (msg.requestId) {
          sendNdjson(socket, {
            type: "STATUS_UPDATE",
            requestId: msg.requestId,
            status: snapshot,
          } satisfies DaemonToRemoteExtMessage);
        }
        break;
      }

      case "CLAIM_LEADER": {
        const win = windowRegistry.getWindow(msg.windowId);
        if (!win) {
          sendNdjson(socket, {
            type: "ERROR",
            requestId: msg.requestId,
            code: "UNKNOWN_WINDOW",
            message: `Window ${msg.windowId} is not registered`,
          } satisfies DaemonToRemoteExtMessage);
          return;
        }
        const leaderWindowId = windowRegistry.getLeaderWindowId();
        if (msg.force || leaderWindowId === null || leaderWindowId === msg.windowId) {
          windowRegistry.electLeader(msg.windowId, "claimed", msg.requestId);
        } else {
          sendNdjson(socket, {
            type: "ROLE_ASSIGNED",
            requestId: msg.requestId,
            role: "standby",
            leaderWindowId,
            reason: "already-has-leader",
          } satisfies DaemonToRemoteExtMessage);
        }
        break;
      }

      case "RELEASE_LEADER": {
        if (windowRegistry.getLeaderWindowId() === msg.windowId) {
          const next = windowRegistry.findNextStandbyWindow(msg.windowId);
          if (next) {
            windowRegistry.electLeader(next.windowId, "leader-released", msg.requestId);
          } else {
            windowRegistry.setLeaderWindowId(null);
            this.deps.onLeaderChanged(null);
            sendNdjson(socket, {
              type: "ROLE_ASSIGNED",
              requestId: msg.requestId,
              role: "standby",
              leaderWindowId: null,
              reason: "leader-released",
            } satisfies DaemonToRemoteExtMessage);
          }
          windowRegistry.broadcastStatusNow();
        }
        break;
      }

      case "GET_STATUS": {
        sendNdjson(socket, {
          type: "STATUS_UPDATE",
          requestId: msg.requestId,
          status: this.deps.getStatusSnapshot({ includeRecentLogs: true }),
        } satisfies DaemonToRemoteExtMessage);
        break;
      }

      case "RUN_DIAGNOSTICS": {
        sendNdjson(socket, {
          type: "DIAGNOSTICS_RESULT",
          requestId: msg.requestId,
          result: this.deps.runDiagnostics(),
        } satisfies DaemonToRemoteExtMessage);
        break;
      }

      case "SUBSCRIBE_STATS": {
        // M4: Track stats subscription per verified registered window (ignore unregistered/mismatched sockets)
        const win = windowRegistry.getWindow(msg.windowId);
        if (!win || win.socket !== socket) {
          return;
        }
        win.statsSubscribed = msg.enabled;
        if (msg.enabled) {
          sendNdjson(socket, {
            type: "STATUS_UPDATE",
            status: this.deps.getStatusSnapshot(),
          } satisfies DaemonToRemoteExtMessage);
        }
        break;
      }

      case "HEARTBEAT": {
        const win = windowRegistry.getWindow(msg.windowId);
        if (win) {
          win.lastHeartbeatAt = Date.now();
        }
        break;
      }

      case "SHUTDOWN": {
        // Finding #3: Atomic sole-window shutdown check so one window can never kill a shared daemon
        if (msg.onlyIfSoleWindowId !== undefined) {
          if (windowRegistry.hasOtherWindow(msg.onlyIfSoleWindowId)) {
            this.deps
              .getLogger()
              .info(
                `Rejected sole-window SHUTDOWN from ${msg.onlyIfSoleWindowId} (${windowRegistry.size} active windows, reason=${msg.reason ?? "-"})`,
              );
            sendNdjson(socket, {
              type: "SHUTDOWN_RESULT",
              requestId: msg.requestId,
              accepted: false,
              activeWindows: windowRegistry.size,
              reason: "other-windows-active",
            } satisfies DaemonToRemoteExtMessage);
            return;
          }
          sendNdjson(socket, {
            type: "SHUTDOWN_RESULT",
            requestId: msg.requestId,
            accepted: true,
            activeWindows: windowRegistry.size,
          } satisfies DaemonToRemoteExtMessage);
        } else if (msg.requestId) {
          sendNdjson(socket, {
            type: "SHUTDOWN_RESULT",
            requestId: msg.requestId,
            accepted: true,
            activeWindows: windowRegistry.size,
          } satisfies DaemonToRemoteExtMessage);
        }
        void this.deps.shutdown(msg.reason ?? "requested-by-extension", 0);
        break;
      }
    }
  }

  private handleWindowHello(socket: net.Socket, msg: RemoteHelloMessage): void {
    const logger = this.deps.getLogger();
    const { windowRegistry } = this.deps;
    const daemonExtensionVersion = this.deps.getDaemonExtensionVersion();

    // Upgrade safety (H3 / M5): check protocol/semver upgrade against already-known daemonExtensionVersion;
    // NEVER mutate daemonExtensionVersion before port-mismatch validation!
    if (msg.protocolVersion > PROTOCOL_VERSION) {
      logger.info(
        `Newer protocolVersion ${msg.protocolVersion} > ${PROTOCOL_VERSION} detected; stepping aside`,
      );
      sendNdjson(socket, {
        type: "SHUTTING_DOWN",
        reason: "protocol-upgrade",
      } satisfies DaemonToRemoteExtMessage);
      socket.end();
      void this.deps.shutdown("protocol-upgrade", 0);
      return;
    }
    if (msg.extensionVersion && daemonExtensionVersion !== null) {
      const currentVer = parseSemver(daemonExtensionVersion);
      const incomingVer = parseSemver(msg.extensionVersion);
      if (currentVer && incomingVer && compareSemver(incomingVer, currentVer) > 0) {
        logger.info(
          `Newer extensionVersion ${msg.extensionVersion} > ${daemonExtensionVersion} detected; stepping aside`,
        );
        sendNdjson(socket, {
          type: "SHUTTING_DOWN",
          reason: "extension-upgrade",
        } satisfies DaemonToRemoteExtMessage);
        socket.end();
        void this.deps.shutdown("extension-upgrade", 0);
        return;
      }
    }

    const actualProxyPort = this.deps.getProxyPort();
    const actualTunnelPort = this.deps.getTunnelPort();

    // H3: Reject port-mismatched HELLO BEFORE mutating windows, anchors, timers, config, version, or Leader!
    if (
      (msg.expectedProxyPort !== undefined && msg.expectedProxyPort !== actualProxyPort) ||
      (msg.expectedTunnelPort !== undefined && msg.expectedTunnelPort !== actualTunnelPort)
    ) {
      logger.warn(
        `Rejected HELLO port mismatch from ${msg.windowId} (expected=${msg.expectedProxyPort ?? "*"}/${msg.expectedTunnelPort ?? "*"}, actual=${actualProxyPort}/${actualTunnelPort}); zero daemon state mutated`,
      );
      sendNdjson(socket, {
        type: "WELCOME",
        requestId: msg.requestId,
        daemonPid: process.pid,
        protocolVersion: PROTOCOL_VERSION,
        role: "standby",
        tokenHex: "",
        tunnelPort: actualTunnelPort,
        proxyPort: actualProxyPort,
        status: this.deps.getStatusSnapshot(),
      } satisfies DaemonToRemoteExtMessage);
      return;
    }

    if (daemonExtensionVersion === null && msg.extensionVersion) {
      this.deps.setDaemonExtensionVersion(msg.extensionVersion);
    }

    const now = Date.now();
    const client: WindowClient = {
      windowId: msg.windowId,
      socket,
      pid: msg.pid,
      ppid: msg.ppid,
      execPath: msg.execPath,
      extensionPath: msg.extensionPath,
      extensionVersion: msg.extensionVersion,
      protocolVersion: msg.protocolVersion,
      connectedAt: now,
      lastHeartbeatAt: now,
      statsSubscribed: false,
    };
    windowRegistry.registerWindow(client);

    this.deps.classifier.unregisterAnchor("__early_boot__");
    this.deps.classifier.registerAnchor({
      windowId: msg.windowId,
      pid: msg.pid,
      ppid: msg.ppid,
      execPath: msg.execPath,
    });

    this.deps.cancelIdleTimer();

    // Apply initial config from first window (or explicit config payload)
    if (msg.config) {
      this.deps.mergeRuntimeConfig(msg.config);
    }

    // Leader / Standby election
    let role: "leader" | "standby";
    let tokenHex = "";
    const currentLeader = windowRegistry.getLeaderWindowId();
    if (currentLeader === null || currentLeader === msg.windowId) {
      windowRegistry.setLeaderWindowId(msg.windowId);
      role = "leader";
      tokenHex = this.deps.issueFreshAuthToken();
      if (this.deps.getTunnelState() === "disconnected") {
        this.deps.setTunnelState("connecting");
      }
      this.deps.onLeaderChanged(msg.windowId);
    } else {
      role = "standby";
    }

    logger.info(
      `UDS window connected (windowId=${msg.windowId}, pid=${msg.pid}, role=${role}, windows=${windowRegistry.size})`,
    );

    const status = this.deps.getStatusSnapshot();
    sendNdjson(socket, {
      type: "WELCOME",
      requestId: msg.requestId,
      daemonPid: process.pid,
      protocolVersion: PROTOCOL_VERSION,
      role,
      tokenHex,
      tunnelPort: actualTunnelPort,
      proxyPort: actualProxyPort,
      status,
    } satisfies DaemonToRemoteExtMessage);

    // Notify other windows of updated window count / status
    windowRegistry.broadcastExcept(msg.windowId, {
      type: "STATUS_UPDATE",
      status,
    });
  }

  private handleWindowDisconnected(windowId: string, socket: net.Socket): void {
    const { windowRegistry } = this.deps;
    if (!windowRegistry.removeWindowIfSocketMatches(windowId, socket)) {
      return;
    }

    this.deps.classifier.unregisterAnchor(windowId);

    const wasLeader = windowRegistry.getLeaderWindowId() === windowId;
    this.deps
      .getLogger()
      .info(
        `UDS window disconnected (windowId=${windowId}, wasLeader=${wasLeader}, remaining=${windowRegistry.size})`,
      );

    if (wasLeader) {
      // Tear down tunnel owned by departed leader; keep proxyServer listening -> Boot Hold Queue!
      this.deps.dropTunnelForLeaderDisconnect();

      const nextStandby = windowRegistry.findNextStandbyWindow(windowId);
      if (nextStandby) {
        // Millisecond failover (<1ms): immediately promote next standby with fresh token
        this.deps.setTunnelState("reconnecting");
        windowRegistry.electLeader(nextStandby.windowId, "leader-disconnected-failover");
      } else {
        windowRegistry.setLeaderWindowId(null);
        this.deps.clearActiveToken();
        this.deps.setTunnelState("disconnected");
        this.deps.onLeaderChanged(null);
      }
    }

    if (windowRegistry.size === 0) {
      windowRegistry.markAllWindowsDisconnected();
      this.deps.reconcileIdleTimer();
    } else {
      windowRegistry.broadcastStatusNow();
    }
  }
}
