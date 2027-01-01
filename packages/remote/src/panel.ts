import { randomBytes } from "node:crypto";
import * as vscode from "vscode";
import {
  DEFAULT_CONFIG,
  resolveLocale,
  t,
  type DaemonRole,
  type DaemonStatusSnapshot,
  type FullDiagnosticsReport,
  type LocalProbeResult,
  type LocalProxyConfig,
  type LocalWorkerStatus,
  type LogLevel,
  type ProxyConflictReason,
  type RemoteRuntimeConfig,
  type RoutingMode,
} from "@antigravity-tether/shared";
import { buildPanelClientScript } from "./panel/client-script.ts";
import { buildPanelBodyMarkup, buildPanelLabels, escapeHtml } from "./panel/markup.ts";
import { parseWebviewMessage, type RemoteSettingsUpdate } from "./panel/messages.ts";
import { buildPanelStyles } from "./panel/styles.ts";

export type { RemoteSettingsUpdate };

export interface PanelStatePayload {
  locale: "en" | "zh";
  disabled: boolean;
  conflictReason: ProxyConflictReason | null;
  role: DaemonRole | null;
  windowId: string;
  remoteStatus: DaemonStatusSnapshot | null;
  runtimeConfig: RemoteRuntimeConfig;
  localStatus: LocalWorkerStatus | null;
  localProbe: LocalProbeResult | null;
  diagnostics: FullDiagnosticsReport | null;
  runningDiagnostics: boolean;
}

export interface PanelHostBridge {
  getState: () => PanelStatePayload;
  onRefresh: () => Promise<void>;
  onToggleTerminalProxy: (next?: boolean) => Promise<void>;
  onSetRoutingMode: (mode: RoutingMode) => Promise<void>;
  onSetLogLevel: (level: LogLevel) => Promise<void>;
  onSaveLocalProxy: (config: LocalProxyConfig) => Promise<LocalProbeResult | null>;
  onProbeLocalProxy: () => Promise<LocalProbeResult | null>;
  onSaveRemoteSettings: (
    settings: RemoteSettingsUpdate,
  ) => Promise<{ restarted: boolean; pendingEnable?: boolean }>;
  onReconnect: () => Promise<void>;
  onRunDiagnostics: () => Promise<FullDiagnosticsReport>;
  onCopyDiagnosticsReport: () => Promise<void>;
  onShowRemoteLogs: () => Promise<void>;
  onShowLocalLogs: () => Promise<void>;
  onOpenSettings: (query?: string) => Promise<void>;
  onResolveProxyScopeConflict: () => Promise<void>;
  onDisableAndCleanup: () => Promise<void>;
  onDispose?: () => void;
}

export interface TetherPanelController extends vscode.Disposable {
  reveal: () => void;
  postState: (state: PanelStatePayload) => void;
  postToast: (message: string) => void;
}

function buildPanelHtml(locale: "en" | "zh", nonce: string): string {
  const isZh = locale === "zh";
  const labels = buildPanelLabels(locale);

  const clientI18nJson = JSON.stringify(labels).replace(/</g, "\\u003c");
  const defaultsJson = JSON.stringify({
    localProxyHost: DEFAULT_CONFIG.localProxyHost,
    localProxyPort: DEFAULT_CONFIG.localProxyPort,
    localProxyType: DEFAULT_CONFIG.localProxyType,
    remoteProxyPort: DEFAULT_CONFIG.remoteProxyPort,
    tunnelPort: DEFAULT_CONFIG.tunnelPort,
    remoteIdleTimeoutMinutes: DEFAULT_CONFIG.remoteIdleTimeoutMinutes,
    bootQueueTimeoutMs: DEFAULT_CONFIG.bootQueueTimeoutMs,
  }).replace(/</g, "\\u003c");

  return `<!DOCTYPE html>
<html lang="${isZh ? "zh-CN" : "en"}">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';" />
  <title>${escapeHtml(labels.title)}</title>
  <style nonce="${nonce}">
${buildPanelStyles()}
  </style>
</head>
<body>
${buildPanelBodyMarkup(labels)}

  <script nonce="${nonce}">
${buildPanelClientScript(clientI18nJson, defaultsJson)}
  </script>
</body>
</html>`;
}

/**
 * Lazy-loaded Antigravity Tether remote Control Panel (Mockup v5).
 */
export function createTetherPanel(bridge: PanelHostBridge): TetherPanelController {
  const locale = resolveLocale(vscode.env.language);
  const isZh = locale === "zh";
  const nonce = randomBytes(16).toString("base64");

  const panel = vscode.window.createWebviewPanel(
    "antigravityTether.dashboard",
    t(locale, "panel.title"),
    vscode.ViewColumn.One,
    {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [],
    },
  );

  let disposed = false;
  let disposeNotified = false;
  const notifyDisposeOnce = (): void => {
    if (!disposeNotified) {
      disposeNotified = true;
      bridge.onDispose?.();
    }
  };
  const postToast = (message: string): void => {
    if (!disposed) {
      void panel.webview.postMessage({ type: "toast", message });
    }
  };
  const postSaveResult = (
    target: "local" | "remote",
    requestId: string,
    ok: boolean,
    message: string,
  ): void => {
    if (!disposed) {
      void panel.webview.postMessage({ type: "saveResult", target, requestId, ok, message });
    }
  };

  panel.webview.html = buildPanelHtml(locale, nonce);

  const messageSub = panel.webview.onDidReceiveMessage((raw: unknown) => {
    const msg = parseWebviewMessage(raw);
    if (!msg) {
      return;
    }

    switch (msg.type) {
      case "ready":
        void panel.webview.postMessage({ type: "state", payload: bridge.getState() });
        break;
      case "refresh":
        void bridge.onRefresh();
        break;
      case "reconnect":
        void bridge.onReconnect();
        break;
      case "toggleTerminalProxy":
        void bridge.onToggleTerminalProxy(msg.enabled).then(() => {
          const st = bridge.getState();
          const rs = st.remoteStatus;
          const isDomain =
            rs?.classifierMode === "domain-manual" ||
            rs?.classifierMode === "domain-fallback" ||
            st.runtimeConfig.routingMode === "domain";
          const on = st.runtimeConfig.proxyAgentTerminal;
          if (isDomain) {
            postToast(
              isZh
                ? on
                  ? "已开启全局代理"
                  : "已关闭全局代理"
                : on
                  ? "Global Proxy enabled"
                  : "Global Proxy disabled",
            );
          } else {
            postToast(
              isZh
                ? on
                  ? "已开启代理 Agent 执行的命令"
                  : "已关闭代理 Agent 执行的命令"
                : on
                  ? "Proxy Agent Commands enabled"
                  : "Proxy Agent Commands disabled",
            );
          }
        });
        break;
      case "setRoutingMode":
        void bridge.onSetRoutingMode(msg.mode).then(() => {
          postToast(
            isZh
              ? msg.mode === "domain"
                ? "分流模式已切换为：域名模式"
                : "分流模式已切换为：自动（优先 /proc）"
              : msg.mode === "domain"
                ? "Routing mode switched to Domain Mode"
                : "Routing mode switched to Auto (/proc preferred)",
          );
        });
        break;
      case "setLogLevel":
        void bridge.onSetLogLevel(msg.level).then(() => {
          postToast(
            isZh
              ? `远端日志级别已切换为 ${msg.level}`
              : `Remote log level set to ${msg.level}`,
          );
        });
        break;
      case "saveLocalProxy":
        void bridge
          .onSaveLocalProxy(msg.config)
          .then(
            (probe) => {
              let text: string;
              if (msg.config.type === "direct") {
                text = isZh
                  ? "已切换为本地直连模式（走系统网络栈）"
                  : "Switched to local Direct mode (system network stack)";
              } else {
                const ep = `${msg.config.type}://${msg.config.host}:${msg.config.port}`;
                text = probe?.ok
                  ? isZh
                    ? `已保存本地代理 ${ep} 并探测可达${probe.latencyMs !== null ? `（${probe.latencyMs} ms）` : ""}`
                    : `Saved local proxy ${ep} (reachable${probe.latencyMs !== null ? `, ${probe.latencyMs} ms` : ""})`
                  : probe
                    ? isZh
                      ? `已保存本地代理 ${ep}，但探测不可达${probe.error ? `：${probe.error}` : ""}`
                      : `Saved local proxy ${ep}, but probe failed${probe.error ? `: ${probe.error}` : ""}`
                    : isZh
                      ? `已保存本地代理 ${ep}`
                      : `Saved local proxy ${ep}`;
              }
              postSaveResult("local", msg.requestId, true, text);
            },
            (err: unknown) => {
              const errMsg = err instanceof Error ? err.message : String(err);
              postSaveResult(
                "local",
                msg.requestId,
                false,
                isZh ? `保存本地代理失败：${errMsg}` : `Failed to save local proxy: ${errMsg}`,
              );
            },
          );
        break;
      case "probeLocalProxy":
        void bridge.onProbeLocalProxy().then((probe) => {
          if (probe?.localProxy.type === "direct") {
            postToast(
              isZh
                ? "当前为直连模式（系统网络栈），无需探测本地代理端口"
                : "Direct mode active (system network stack); no local proxy port to probe",
            );
          } else if (probe?.ok) {
            postToast(
              isZh
                ? `本地代理探测完成：可达${probe.latencyMs !== null ? `（${probe.latencyMs} ms）` : ""}`
                : `Local proxy reachable${probe.latencyMs !== null ? ` (${probe.latencyMs} ms)` : ""}`,
            );
          } else {
            postToast(
              isZh
                ? `本地代理不可达${probe?.error ? `：${probe.error}` : ""}`
                : `Local proxy unreachable${probe?.error ? `: ${probe.error}` : ""}`,
            );
          }
        });
        break;
      case "saveRemoteSettings":
        void bridge
          .onSaveRemoteSettings(msg.settings)
          .then(
            (res) => {
              const text = isZh
                ? res.pendingEnable
                  ? "已保存远端参数，将在下次启用时生效"
                  : res.restarted
                    ? "已保存远端参数并重启守护进程重连"
                    : "已保存远端参数并同步至守护进程"
                : res.pendingEnable
                  ? "Remote settings saved; will take effect on next enable"
                  : res.restarted
                    ? "Remote settings saved; daemon restarted"
                    : "Remote settings saved and synced";
              postSaveResult("remote", msg.requestId, true, text);
            },
            (err: unknown) => {
              const errMsg = err instanceof Error ? err.message : String(err);
              postSaveResult(
                "remote",
                msg.requestId,
                false,
                isZh ? `保存远端参数失败：${errMsg}` : `Failed to save remote settings: ${errMsg}`,
              );
            },
          );
        break;
      case "runDiagnostics":
        void bridge.onRunDiagnostics().then((report) => {
          postToast(t(locale, "diag.summary", report.summary));
        });
        break;
      case "copyReport":
        void bridge.onCopyDiagnosticsReport().then(() => {
          postToast(
            isZh
              ? "已复制诊断报告与最近日志到剪贴板"
              : "Diagnostics report & recent logs copied to clipboard",
          );
        });
        break;
      case "showRemoteLogs":
        void bridge.onShowRemoteLogs();
        break;
      case "showLocalLogs":
        void bridge.onShowLocalLogs();
        break;
      case "openSettings":
        void bridge.onOpenSettings(msg.query);
        break;
      case "resolveProxyScopeConflict":
        void bridge.onResolveProxyScopeConflict();
        break;
      case "disableAndCleanup":
        void bridge.onDisableAndCleanup();
        break;
    }
  });

  const disposeSub = panel.onDidDispose(() => {
    disposed = true;
    messageSub.dispose();
    notifyDisposeOnce();
  });

  return {
    reveal: () => {
      if (!disposed) {
        panel.reveal(vscode.ViewColumn.One);
      }
    },
    postState: (state: PanelStatePayload) => {
      if (!disposed) {
        void panel.webview.postMessage({ type: "state", payload: state });
      }
    },
    postToast,
    dispose: () => {
      if (!disposed) {
        disposed = true;
        messageSub.dispose();
        disposeSub.dispose();
        panel.dispose();
        notifyDisposeOnce();
      }
    },
  };
}
