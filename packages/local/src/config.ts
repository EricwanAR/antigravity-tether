import * as vscode from "vscode";
import {
  CONFIG_SECTION,
  DEFAULT_LOCAL_PROXY_HOST,
  DEFAULT_LOCAL_PROXY_PORT,
  DEFAULT_LOCAL_PROXY_TYPE,
  isLocalProxyType,
  normalizeLocalProxyType,
  resolveLocale,
  t,
} from "@antigravity-tether/shared";
import type {
  ConnectTunnelPayload,
  LocalProxyConfig,
  LocalProxyType,
} from "@antigravity-tether/shared";

export interface ParsedProbeOptions {
  overrideProxy?: LocalProxyConfig;
  timeoutMs?: number;
}

export interface ConfigureLocalProxyDeps {
  bumpRevision: () => number;
  withConfigEventsSuppressed: <T>(fn: () => Promise<T>) => Promise<T>;
  updateWorkerProxy: (config: LocalProxyConfig) => Promise<unknown>;
  runProbe: (
    overrideConfig: LocalProxyConfig,
    timeoutMs: undefined,
    expectedRevision: number,
  ) => Promise<unknown>;
  output: vscode.LogOutputChannel;
}

export function readLocalProxyConfig(): LocalProxyConfig {
  const cfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
  const rawHost = cfg.get<string>("localProxyHost", DEFAULT_LOCAL_PROXY_HOST);
  const rawPort = cfg.get<number>("localProxyPort", DEFAULT_LOCAL_PROXY_PORT);
  const rawType = cfg.get<string>("localProxyType", DEFAULT_LOCAL_PROXY_TYPE);

  const host =
    typeof rawHost === "string" && rawHost.trim().length > 0
      ? rawHost.trim()
      : DEFAULT_LOCAL_PROXY_HOST;
  const port =
    Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535
      ? rawPort
      : DEFAULT_LOCAL_PROXY_PORT;
  const type: LocalProxyType = normalizeLocalProxyType(rawType);

  return { host, port, type };
}

export function validateConnectPayload(raw: unknown): ConnectTunnelPayload {
  if (typeof raw !== "object" || raw === null) {
    throw new Error("Invalid connectTunnel payload: expected object");
  }
  const obj = raw as Record<string, unknown>;
  const tunnelUri = obj["tunnelUri"];
  const tokenHex = obj["tokenHex"] ?? obj["authToken"];
  const remoteWindowId = obj["remoteWindowId"] ?? obj["sessionId"] ?? "remote";
  const tunnelPort = obj["tunnelPort"];

  if (typeof tunnelUri !== "string" || tunnelUri.trim().length === 0) {
    throw new Error("Invalid connectTunnel payload: missing tunnelUri");
  }
  if (typeof tokenHex !== "string" || tokenHex.trim().length === 0) {
    throw new Error("Invalid connectTunnel payload: missing tokenHex");
  }

  const parsedPort =
    typeof tunnelPort === "number" && Number.isInteger(tunnelPort) && tunnelPort > 0
      ? tunnelPort
      : 0;

  let localProxy: LocalProxyConfig | undefined;
  const rawLocalProxy = obj["localProxy"];
  if (typeof rawLocalProxy === "object" && rawLocalProxy !== null) {
    const lp = rawLocalProxy as Record<string, unknown>;
    if (isLocalProxyType(lp["type"])) {
      const hasValidHost = typeof lp["host"] === "string" && lp["host"].trim().length > 0;
      const hasValidPort =
        typeof lp["port"] === "number" &&
        Number.isInteger(lp["port"]) &&
        lp["port"] >= 1 &&
        lp["port"] <= 65535;
      if (lp["type"] === "direct") {
        const fallback = readLocalProxyConfig();
        localProxy = {
          host: hasValidHost ? (lp["host"] as string).trim() : fallback.host,
          port: hasValidPort ? (lp["port"] as number) : fallback.port,
          type: "direct",
        };
      } else if (hasValidHost && hasValidPort) {
        localProxy = {
          host: (lp["host"] as string).trim(),
          port: lp["port"] as number,
          type: lp["type"],
        };
      }
    }
  }

  return {
    tunnelUri: tunnelUri.trim(),
    tokenHex: tokenHex.trim(),
    remoteWindowId: typeof remoteWindowId === "string" ? remoteWindowId : "remote",
    tunnelPort: parsedPort,
    localProxy,
  };
}

export function validateLocalProxyConfig(
  raw: unknown,
  fallback?: LocalProxyConfig,
): LocalProxyConfig {
  if (typeof raw !== "object" || raw === null) {
    throw new Error("Invalid localProxy payload: expected object");
  }
  const obj = raw as Record<string, unknown>;
  const rawHost = obj["host"];
  const rawPort = obj["port"];
  const rawType = obj["type"];

  if (!isLocalProxyType(rawType)) {
    throw new Error('Invalid localProxy payload: type must be "http", "socks5", or "direct"');
  }

  if (rawType === "direct") {
    const base = fallback ?? readLocalProxyConfig();
    const host =
      typeof rawHost === "string" && rawHost.trim().length > 0 ? rawHost.trim() : base.host;
    const port =
      typeof rawPort === "number" && Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535
        ? rawPort
        : base.port;
    return {
      host,
      port,
      type: "direct",
    };
  }

  if (typeof rawHost !== "string" || rawHost.trim().length === 0) {
    throw new Error("Invalid localProxy payload: host must be a non-empty string");
  }
  if (
    typeof rawPort !== "number" ||
    !Number.isInteger(rawPort) ||
    rawPort < 1 ||
    rawPort > 65535
  ) {
    throw new Error("Invalid localProxy payload: port must be an integer between 1 and 65535");
  }

  return {
    host: rawHost.trim(),
    port: rawPort,
    type: rawType,
  };
}

export function parseProbeProxyOptions(rawOptions?: unknown): ParsedProbeOptions {
  let overrideProxy: LocalProxyConfig | undefined;
  let timeoutMs: number | undefined;
  if (typeof rawOptions === "object" && rawOptions !== null) {
    const obj = rawOptions as Record<string, unknown>;
    if (typeof obj["timeoutMs"] === "number" && obj["timeoutMs"] > 0) {
      timeoutMs = obj["timeoutMs"];
    }
    const lp = obj["localProxy"];
    if (typeof lp === "object" && lp !== null) {
      const lpo = lp as Record<string, unknown>;
      if (isLocalProxyType(lpo["type"])) {
        const hasValidHost = typeof lpo["host"] === "string" && lpo["host"].trim().length > 0;
        const hasValidPort =
          typeof lpo["port"] === "number" &&
          Number.isInteger(lpo["port"]) &&
          lpo["port"] >= 1 &&
          lpo["port"] <= 65535;
        if (lpo["type"] === "direct") {
          const fallback = readLocalProxyConfig();
          overrideProxy = {
            host: hasValidHost ? (lpo["host"] as string).trim() : fallback.host,
            port: hasValidPort ? (lpo["port"] as number) : fallback.port,
            type: "direct",
          };
        } else if (hasValidHost && hasValidPort) {
          overrideProxy = {
            host: (lpo["host"] as string).trim(),
            port: lpo["port"] as number,
            type: lpo["type"],
          };
        }
      }
    }
  }
  return { overrideProxy, timeoutMs };
}

export async function persistLocalProxyConfig(
  nextConfig: LocalProxyConfig,
  withConfigEventsSuppressed: <T>(fn: () => Promise<T>) => Promise<T>,
): Promise<void> {
  const cfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
  await withConfigEventsSuppressed(async () => {
    await cfg.update("localProxyType", nextConfig.type, vscode.ConfigurationTarget.Global);
    if (nextConfig.type !== "direct") {
      await cfg.update("localProxyHost", nextConfig.host, vscode.ConfigurationTarget.Global);
      await cfg.update("localProxyPort", nextConfig.port, vscode.ConfigurationTarget.Global);
    }
  });
}

export async function configureLocalProxyInteractive(deps: ConfigureLocalProxyDeps): Promise<void> {
  const current = readLocalProxyConfig();
  const isZh = resolveLocale(vscode.env.language) === "zh";

  const pickedType = await vscode.window.showQuickPick(
    [
      {
        label: "http",
        description: isZh ? "HTTP / HTTPS CONNECT 代理" : "HTTP / HTTPS CONNECT proxy",
        picked: current.type === "http",
      },
      {
        label: "socks5",
        description: isZh ? "SOCKS5 (RFC 1928) 代理" : "SOCKS5 (RFC 1928) proxy",
        picked: current.type === "socks5",
      },
      {
        label: "direct",
        description: isZh
          ? "直连本机网络栈（适用于 TUN / VPN / 本机可直连）"
          : "Direct via local OS network stack (for TUN / VPN / direct access)",
        picked: current.type === "direct",
      },
    ],
    {
      title: t(vscode.env.language, "quickPick.configureLocalProxy"),
      placeHolder: isZh
        ? "选择本地上游代理或直连模式"
        : "Select local outbound proxy or direct mode",
    },
  );
  if (!pickedType) {
    return;
  }

  const nextType: LocalProxyType = normalizeLocalProxyType(pickedType.label);
  let nextHost = current.host;
  let nextPort = current.port;

  if (nextType !== "direct") {
    const hostInput = await vscode.window.showInputBox({
      title: t(vscode.env.language, "quickPick.configureLocalProxy"),
      prompt: isZh ? "输入本地代理主机名或 IP" : "Enter local proxy host or IP address",
      value: current.host,
      validateInput: (val) => {
        if (val.trim().length === 0) {
          return isZh ? "主机名不能为空" : "Host cannot be empty";
        }
        return undefined;
      },
    });
    if (hostInput === undefined) {
      return;
    }

    const portInput = await vscode.window.showInputBox({
      title: t(vscode.env.language, "quickPick.configureLocalProxy"),
      prompt: isZh ? "输入本地代理端口 (1-65535)" : "Enter local proxy port (1-65535)",
      value: String(current.port),
      validateInput: (val) => {
        const n = Number(val.trim());
        if (!Number.isInteger(n) || n < 1 || n > 65535) {
          return isZh
            ? "端口必须是 1 到 65535 之间的整数"
            : "Port must be an integer between 1 and 65535";
        }
        return undefined;
      },
    });
    if (portInput === undefined) {
      return;
    }

    nextHost = hostInput.trim();
    nextPort = Number(portInput.trim());
  }

  const nextConfig: LocalProxyConfig = {
    type: nextType,
    host: nextHost,
    port: nextPort,
  };

  const rev = deps.bumpRevision();
  await persistLocalProxyConfig(nextConfig, deps.withConfigEventsSuppressed);

  await deps.updateWorkerProxy(nextConfig);
  void deps.runProbe(nextConfig, undefined, rev).catch((err: unknown) => {
    deps.output.warn(
      `[probe] Local proxy probe after interactive config failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  });

  if (nextType === "direct") {
    void vscode.window.showInformationMessage(
      t(vscode.env.language, "notify.configUpdatedDirect"),
    );
  } else {
    const endpoint = `${nextType}://${nextHost}:${nextPort}`;
    void vscode.window.showInformationMessage(
      t(vscode.env.language, "notify.configUpdated", { endpoint }),
    );
  }
}
