/**
 * Shared domain types for Antigravity Tether control plane, daemon, worker, and diagnostics.
 */

export type LocalProxyType = "http" | "socks5" | "direct";

export type RoutingMode = "auto" | "domain";

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface DaemonLogEntry {
  timestamp: number;
  level: LogLevel;
  message: string;
}

export interface LocalProxyConfig {
  host: string;
  port: number;
  type: LocalProxyType;
}

export interface RemoteRuntimeConfig {
  remoteProxyPort: number;
  tunnelPort: number;
  proxyAgentTerminal: boolean;
  routingMode?: RoutingMode;
  logLevel?: LogLevel;
  remoteIdleTimeoutMinutes: number;
  bootQueueTimeoutMs: number;
  autoConfigureHttpProxy: boolean;
  directDomains: string[];
  proxyDomains: string[];
  noProxy?: string[];
}

export interface TrafficBucketStats {
  activeConnections: number;
  totalConnections: number;
  bytesUp: number;
  bytesDown: number;
}

export interface TrafficStats {
  ideAgyProxy: TrafficBucketStats;
  terminalDirect: TrafficBucketStats;
  terminalProxy: TrafficBucketStats;
}

export type ClassifierMode = "proc" | "domain-manual" | "domain-fallback";

export type DaemonRole = "leader" | "standby";

export type TunnelState = "disconnected" | "connecting" | "connected" | "reconnecting";

export interface DaemonStatusSnapshot {
  pid: number;
  startedAt: number;
  socketPath: string;
  proxyPort: number;
  tunnelPort: number;
  tunnelState: TunnelState;
  tunnelRttMs: number | null;
  lastTunnelConnectedAt: number | null;
  lastTunnelError: string | null;
  leaderWindowId: string | null;
  connectedWindows: number;
  classifierMode: ClassifierMode;
  routingMode: RoutingMode;
  logLevel: LogLevel;
  logFilePath: string;
  logFileSizeBytes?: number;
  trackedCorePidsCount?: number;
  trackedAgyDetected?: boolean;
  recentLogs?: DaemonLogEntry[];
  proxyAgentTerminal: boolean;
  queuedBootRequests: number;
  traffic: TrafficStats;
  config: RemoteRuntimeConfig;
}

export interface LocalWorkerStatus {
  state: TunnelState;
  localProxy: LocalProxyConfig;
  tunnelEndpoint: {
    host: string;
    port: number;
    rawUri?: string;
  } | null;
  rttMs: number | null;
  activeStreams: number;
  totalStreams: number;
  bytesUp: number;
  bytesDown: number;
  connectedAt: number | null;
  reconnectAttempt: number;
  lastError: string | null;
  pid: number | null;
}

export interface ConnectTunnelPayload {
  tunnelUri: string;
  tokenHex: string;
  remoteWindowId: string;
  tunnelPort: number;
  remoteProxyPort?: number;
  localProxy?: LocalProxyConfig;
}

export type ConnectTunnelResult =
  | { ok: true; status: LocalWorkerStatus }
  | { ok: false; status: LocalWorkerStatus; error: string; fatal?: boolean };

export type ProxyConflictReason = "useLocalProxyConfiguration";

export interface RemoteStateNotification {
  windowId?: string;
  role: DaemonRole | null;
  tunnelState: TunnelState;
  tunnelRttMs: number | null;
  proxyAgentTerminal: boolean;
  classifierMode?: ClassifierMode;
  routingMode?: RoutingMode;
  logLevel?: LogLevel;
  remoteProxyPort?: number;
  tunnelPort?: number;
  disabled: boolean;
  conflictReason?: ProxyConflictReason | null;
}

export type DiagnosticCheckStatus = "pass" | "warn" | "fail" | "skip";

export interface DiagnosticCheckItem {
  id: string;
  label: string;
  status: DiagnosticCheckStatus;
  detail: string;
  durationMs?: number;
}

export interface RemoteDiagnosticsResult {
  timestamp: number;
  daemonReachable: boolean;
  daemonPid: number | null;
  proxyListening: boolean;
  tunnelListening: boolean;
  tunnelState: TunnelState;
  tunnelRttMs: number | null;
  classifierMode: ClassifierMode;
  procReadable: boolean;
  envProxyConfigured: boolean;
  httpProxySetting: string | null;
  checks: DiagnosticCheckItem[];
}

export interface LocalProbeResult {
  timestamp: number;
  ok: boolean;
  localProxy: LocalProxyConfig;
  tcpReachable: boolean;
  proxyHandshakeOk: boolean;
  latencyMs: number | null;
  error: string | null;
}

export interface FullDiagnosticsReport {
  timestamp: number;
  localProbe: LocalProbeResult | null;
  localWorkerStatus: LocalWorkerStatus | null;
  remoteDiagnostics: RemoteDiagnosticsResult | null;
  remoteStatus: DaemonStatusSnapshot | null;
  summary: {
    passed: number;
    warnings: number;
    failed: number;
  };
}

export function createEmptyTrafficBucket(): TrafficBucketStats {
  return {
    activeConnections: 0,
    totalConnections: 0,
    bytesUp: 0,
    bytesDown: 0,
  };
}

export function createEmptyTrafficStats(): TrafficStats {
  return {
    ideAgyProxy: createEmptyTrafficBucket(),
    terminalDirect: createEmptyTrafficBucket(),
    terminalProxy: createEmptyTrafficBucket(),
  };
}
