/**
 * Shared constants for Antigravity Tether (local + remote extensions, daemon, worker).
 */

import { join } from "node:path";
import type { LocalProxyConfig, LocalProxyType, LogLevel, RoutingMode } from "./types.ts";

export const PUBLISHER = "ericwanar" as const;
export const LOCAL_EXTENSION_ID = "ericwanar.antigravity-tether-local" as const;
export const REMOTE_EXTENSION_ID = "ericwanar.antigravity-tether-remote" as const;

// Internal control-plane VS Code command IDs (remote -> local RPC via executeCommand)
export const CMD_LOCAL_CONNECT_TUNNEL = "antigravityTether.internal.local.connectTunnel" as const;
export const CMD_LOCAL_DISCONNECT_TUNNEL = "antigravityTether.internal.local.disconnectTunnel" as const;
export const CMD_LOCAL_GET_STATUS = "antigravityTether.internal.local.getStatus" as const;
export const CMD_LOCAL_PROBE_PROXY = "antigravityTether.internal.local.probeProxy" as const;
export const CMD_LOCAL_NOTIFY_REMOTE_STATE = "antigravityTether.internal.local.notifyRemoteState" as const;
export const CMD_LOCAL_UPDATE_PROXY = "antigravityTether.internal.local.updateLocalProxy" as const;
export const CMD_REMOTE_SHOW_MENU = "antigravityTether.internal.remote.showMenu" as const;

// Status bar item metadata
export const STATUS_BAR_ITEM_ID = "antigravityTether.status" as const;
export const STATUS_BAR_ITEM_NAME = "Antigravity Tether" as const;

// User-facing VS Code command IDs
export const CMD_OPEN_PANEL = "antigravityTether.openPanel" as const;
export const CMD_TOGGLE_PROXY_AGENT_TERMINAL = "antigravityTether.toggleProxyAgentTerminal" as const;
export const CMD_TOGGLE_ROUTING_MODE = "antigravityTether.toggleRoutingMode" as const;
export const CMD_RUN_DIAGNOSTICS = "antigravityTether.runDiagnostics" as const;
export const CMD_RECONNECT = "antigravityTether.reconnect" as const;
export const CMD_DISABLE_AND_CLEANUP = "antigravityTether.disableAndCleanup" as const;
export const CMD_RESOLVE_PROXY_SCOPE_CONFLICT = "antigravityTether.resolveProxyScopeConflict" as const;
export const CMD_CONFIGURE_LOCAL_PROXY = "antigravityTether.configureLocalProxy" as const;
export const CMD_SHOW_REMOTE_LOGS = "antigravityTether.showRemoteLogs" as const;
export const CMD_SHOW_LOCAL_LOGS = "antigravityTether.showLocalLogs" as const;
export const CMD_OPEN_SETTINGS = "antigravityTether.openSettings" as const;
export const CMD_RELOAD_WINDOW = "workbench.action.reloadWindow" as const;

// Configuration namespace and defaults
export const CONFIG_SECTION = "antigravityTether" as const;

export const DEFAULT_LOCAL_PROXY_HOST = "127.0.0.1" as const;
export const DEFAULT_LOCAL_PROXY_PORT = 7890 as const;
export const DEFAULT_LOCAL_PROXY_TYPE: LocalProxyType = "http";

export function isLocalProxyType(value: unknown): value is LocalProxyType {
  return value === "http" || value === "socks5" || value === "direct";
}

export function normalizeLocalProxyType(value: unknown): LocalProxyType {
  return isLocalProxyType(value) ? value : DEFAULT_LOCAL_PROXY_TYPE;
}

export function formatLocalProxyLogLabel(config: LocalProxyConfig): string {
  if (config.type === "direct") {
    return "direct (system network)";
  }
  return `${config.type}://${config.host}:${config.port}`;
}

export const DEFAULT_REMOTE_PROXY_PORT = 17890 as const;
/** Fixed default remote tunnel port (never use random listen(0)). */
export const DEFAULT_TUNNEL_PORT = 17891 as const;
export const DEFAULT_PROXY_AGENT_TERMINAL = false as const;
export const DEFAULT_ROUTING_MODE = "auto" as const;
export const DEFAULT_LOG_LEVEL = "info" as const;

export function normalizeRoutingMode(value: unknown): RoutingMode {
  return value === "domain" ? "domain" : DEFAULT_ROUTING_MODE;
}

export function normalizeLogLevel(value: unknown): LogLevel {
  if (value === "debug" || value === "info" || value === "warn" || value === "error") {
    return value;
  }
  return DEFAULT_LOG_LEVEL;
}
export const DEFAULT_REMOTE_IDLE_TIMEOUT_MINUTES = 15 as const;
export const DEFAULT_BOOT_QUEUE_TIMEOUT_MS = 12_000 as const;
export const DEFAULT_AUTO_CONFIGURE_HTTP_PROXY = true as const;

export const DEFAULT_DIRECT_DOMAINS: readonly string[] = Object.freeze([]);

export const DEFAULT_PROXY_DOMAINS: readonly string[] = Object.freeze([
  "*.googleapis.com",
  "*.google.com",
  "*.googleusercontent.com",
  "*.gstatic.com",
  "antigravity.google",
  "*.antigravity.google",
  "*.gvt1.com",
  "*.gvt2.com",
  "*.pki.goog",
  "googleapis.com",
  "google.com",
  "antigravity-cli-auto-updater-974169037036.us-central1.run.app",
]);

export const DEFAULT_NO_PROXY: readonly string[] = Object.freeze([
  "localhost",
  "127.0.0.1",
  "::1",
  "10.0.0.0/8",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "169.254.0.0/16",
  "*.local",
]);

export const DEFAULT_CONFIG = Object.freeze({
  localProxyHost: DEFAULT_LOCAL_PROXY_HOST,
  localProxyPort: DEFAULT_LOCAL_PROXY_PORT,
  localProxyType: DEFAULT_LOCAL_PROXY_TYPE,
  remoteProxyPort: DEFAULT_REMOTE_PROXY_PORT,
  tunnelPort: DEFAULT_TUNNEL_PORT,
  proxyAgentTerminal: DEFAULT_PROXY_AGENT_TERMINAL,
  routingMode: DEFAULT_ROUTING_MODE,
  logLevel: DEFAULT_LOG_LEVEL,
  remoteIdleTimeoutMinutes: DEFAULT_REMOTE_IDLE_TIMEOUT_MINUTES,
  bootQueueTimeoutMs: DEFAULT_BOOT_QUEUE_TIMEOUT_MS,
  autoConfigureHttpProxy: DEFAULT_AUTO_CONFIGURE_HTTP_PROXY,
  directDomains: [...DEFAULT_DIRECT_DOMAINS],
  proxyDomains: [...DEFAULT_PROXY_DOMAINS],
});

export const TUNNEL_PORT_LABEL = "Antigravity Tether Tunnel" as const;
export const MIN_ANTIGRAVITY_IDE_VERSION = "2.6.0" as const;
export const PROTOCOL_VERSION = 1 as const;
/** Canonical maximum HTTP header size (64 KiB) shared by remote and local proxy parsers. */
export const MAX_HTTP_HEADER_BYTES = 64 * 1024;

// Timing defaults (main tunnel heartbeat only — never set per-stream idle timeouts)
export const DEFAULT_PING_INTERVAL_MS = 25_000 as const;
export const DEFAULT_PING_TIMEOUT_MS = 15_000 as const;
export const DEFAULT_STANDBY_GRACE_MS = 30_000 as const;
export const DEFAULT_AUTH_TIMEOUT_MS = 5_000 as const;

export const REMOTE_PORT_MIN = 1024 as const;
export const REMOTE_PORT_MAX = 65535 as const;

/**
 * Validates that `remoteProxyPort` and `tunnelPort` are distinct integers within
 * `[REMOTE_PORT_MIN, REMOTE_PORT_MAX]` (`1024..65535`).
 * Returns a descriptive error string when invalid, or `null` when valid.
 */
export function validateRemotePorts(remoteProxyPort: number, tunnelPort: number): string | null {
  if (
    !Number.isInteger(remoteProxyPort) ||
    remoteProxyPort < REMOTE_PORT_MIN ||
    remoteProxyPort > REMOTE_PORT_MAX
  ) {
    return `remoteProxyPort must be an integer between ${REMOTE_PORT_MIN} and ${REMOTE_PORT_MAX} (got ${String(remoteProxyPort)})`;
  }
  if (
    !Number.isInteger(tunnelPort) ||
    tunnelPort < REMOTE_PORT_MIN ||
    tunnelPort > REMOTE_PORT_MAX
  ) {
    return `tunnelPort must be an integer between ${REMOTE_PORT_MIN} and ${REMOTE_PORT_MAX} (got ${String(tunnelPort)})`;
  }
  if (remoteProxyPort === tunnelPort) {
    return `remoteProxyPort and tunnelPort must not be equal (both are ${remoteProxyPort})`;
  }
  return null;
}

/**
 * Computes the per-UID private (0700) runtime directory for the remote tether daemon.
 */
export function getDaemonRuntimeDir(uid: number, baseDir = "/tmp"): string {
  return join(baseDir, `antigravity-tether-${uid}`);
}

/**
 * Computes the Unix domain socket path for the remote tether daemon inside its private runtime directory.
 */
export function getDaemonSocketPath(uid: number, proxyPort: number, baseDir = "/tmp"): string {
  return join(getDaemonRuntimeDir(uid, baseDir), `daemon-${proxyPort}.sock`);
}

/**
 * Computes the log file path for the remote tether daemon inside its private runtime directory.
 */
export function getDaemonLogPath(uid: number, proxyPort: number, baseDir = "/tmp"): string {
  return join(getDaemonRuntimeDir(uid, baseDir), `daemon-${proxyPort}.log`);
}
