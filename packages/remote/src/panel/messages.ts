import {
  DEFAULT_CONFIG,
  isLocalProxyType,
  validateRemotePorts,
  type LocalProxyConfig,
  type LocalProxyType,
  type LogLevel,
  type RoutingMode,
} from "@antigravity-tether/shared";

export interface RemoteSettingsUpdate {
  remoteProxyPort: number;
  tunnelPort: number;
  remoteIdleTimeoutMinutes: number;
  bootQueueTimeoutMs: number;
  autoConfigureHttpProxy: boolean;
}

export type WebviewInboundMessage =
  | { type: "ready" }
  | { type: "refresh" }
  | { type: "reconnect" }
  | { type: "toggleTerminalProxy"; enabled?: boolean }
  | { type: "setRoutingMode"; mode: RoutingMode }
  | { type: "setLogLevel"; level: LogLevel }
  | { type: "saveLocalProxy"; requestId: string; config: LocalProxyConfig }
  | { type: "probeLocalProxy" }
  | { type: "saveRemoteSettings"; requestId: string; settings: RemoteSettingsUpdate }
  | { type: "runDiagnostics" }
  | { type: "copyReport" }
  | { type: "showRemoteLogs" }
  | { type: "showLocalLogs" }
  | { type: "openSettings"; query?: string }
  | { type: "resolveProxyScopeConflict" }
  | { type: "disableAndCleanup" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function parseWebviewMessage(raw: unknown): WebviewInboundMessage | null {
  if (!isRecord(raw) || typeof raw["type"] !== "string") {
    return null;
  }
  const type = raw["type"];
  switch (type) {
    case "ready":
    case "refresh":
    case "reconnect":
    case "probeLocalProxy":
    case "runDiagnostics":
    case "copyReport":
    case "showRemoteLogs":
    case "showLocalLogs":
    case "resolveProxyScopeConflict":
    case "disableAndCleanup":
      return { type };
    case "toggleTerminalProxy":
      return {
        type,
        enabled: typeof raw["enabled"] === "boolean" ? raw["enabled"] : undefined,
      };
    case "setRoutingMode":
      if (raw["mode"] === "auto" || raw["mode"] === "domain") {
        return { type, mode: raw["mode"] };
      }
      return null;
    case "setLogLevel":
      if (
        raw["level"] === "debug" ||
        raw["level"] === "info" ||
        raw["level"] === "warn" ||
        raw["level"] === "error"
      ) {
        return { type, level: raw["level"] };
      }
      return null;
    case "openSettings":
      return {
        type,
        query: typeof raw["query"] === "string" ? raw["query"] : undefined,
      };
    case "saveLocalProxy": {
      const requestId =
        typeof raw["requestId"] === "string" && raw["requestId"].length > 0
          ? raw["requestId"]
          : "local-save";
      const cfg = raw["config"];
      if (!isRecord(cfg)) return null;
      const proxyType: LocalProxyType | null = isLocalProxyType(cfg["type"]) ? cfg["type"] : null;
      if (!proxyType) {
        return null;
      }
      const rawHost = typeof cfg["host"] === "string" ? cfg["host"].trim() : "";
      const rawPort = Number(cfg["port"]);
      if (proxyType === "direct") {
        const host = rawHost.length > 0 ? rawHost : DEFAULT_CONFIG.localProxyHost;
        const port =
          Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535
            ? rawPort
            : DEFAULT_CONFIG.localProxyPort;
        return { type, requestId, config: { type: "direct", host, port } };
      }
      if (rawHost.length === 0 || !Number.isInteger(rawPort) || rawPort < 1 || rawPort > 65535) {
        return null;
      }
      return { type, requestId, config: { type: proxyType, host: rawHost, port: rawPort } };
    }
    case "saveRemoteSettings": {
      const requestId =
        typeof raw["requestId"] === "string" && raw["requestId"].length > 0
          ? raw["requestId"]
          : "remote-save";
      const s = raw["settings"];
      if (!isRecord(s)) return null;
      const remoteProxyPort = Number(s["remoteProxyPort"]);
      const tunnelPort = Number(s["tunnelPort"]);
      const remoteIdleTimeoutMinutes = Number(s["remoteIdleTimeoutMinutes"]);
      const bootQueueTimeoutMs = Number(s["bootQueueTimeoutMs"]);
      const autoConfigureHttpProxy = Boolean(s["autoConfigureHttpProxy"]);
      if (
        validateRemotePorts(remoteProxyPort, tunnelPort) !== null ||
        !Number.isInteger(remoteIdleTimeoutMinutes) ||
        remoteIdleTimeoutMinutes < 1 ||
        remoteIdleTimeoutMinutes > 1440 ||
        !Number.isInteger(bootQueueTimeoutMs) ||
        bootQueueTimeoutMs < 1000 ||
        bootQueueTimeoutMs > 60000
      ) {
        return null;
      }
      return {
        type,
        requestId,
        settings: {
          remoteProxyPort,
          tunnelPort,
          remoteIdleTimeoutMinutes,
          bootQueueTimeoutMs,
          autoConfigureHttpProxy,
        },
      };
    }
    default:
      return null;
  }
}
