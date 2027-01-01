import { randomBytes } from "node:crypto";
import * as vscode from "vscode";
import {
  DEFAULT_CONFIG,
  isLocalProxyType,
  resolveLocale,
  t,
  validateRemotePorts,
  type DaemonRole,
  type DaemonStatusSnapshot,
  type FullDiagnosticsReport,
  type LocalProbeResult,
  type LocalProxyConfig,
  type LocalProxyType,
  type LocalWorkerStatus,
  type LogLevel,
  type ProxyConflictReason,
  type RemoteRuntimeConfig,
  type RoutingMode,
} from "@antigravity-tether/shared";

export interface RemoteSettingsUpdate {
  remoteProxyPort: number;
  tunnelPort: number;
  remoteIdleTimeoutMinutes: number;
  bootQueueTimeoutMs: number;
  autoConfigureHttpProxy: boolean;
}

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

type WebviewInboundMessage =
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

function parseWebviewMessage(raw: unknown): WebviewInboundMessage | null {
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

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function buildPanelHtml(locale: "en" | "zh", nonce: string): string {
  const isZh = locale === "zh";

  const labels = {
    title: t(locale, "panel.title"),
    btnRefresh: `↻ ${t(locale, "panel.action.refresh")}`,
    btnReconnect: t(locale, "panel.action.reconnect"),
    btnLogs: isZh ? "查看日志" : "View Logs",
    btnIdeSettings: isZh ? "IDE 设置 ↗" : "IDE Settings ↗",
    btnCleanup: t(locale, "panel.action.disableAndCleanup"),

    // Overview cards
    ovTunnelTitle: isZh ? "反向隧道" : "Reverse Tunnel",
    ovLocalTitle: isZh ? "本地上游代理" : "Local Upstream Proxy",
    ovRemoteTitle: isZh ? "远端代理与识别" : "Remote Proxy & Classifier",
    ovBootQueuePrefix: isZh ? "挂起队列" : "Boot Queue",
    ovWorkerRunning: isZh ? "本地 UI Worker 运行中" : "Local UI worker running",
    ovWorkerUnknown: isZh ? "等待本地扩展响应" : "Waiting for local extension",
    btnProbe: isZh ? "测试连通" : "Test",

    // Settings card
    settingsCardTitle: isZh ? "代理与隧道设置" : "Proxy & Tunnel Settings",
    openAllSettingsLink: isZh ? "在 IDE 设置中打开全部项 ↗" : "Open All in IDE Settings ↗",
    lblRoutingMode: t(locale, "panel.label.routingMode"),
    btnModeAuto: t(locale, "panel.routingMode.auto"),
    btnModeDomain: t(locale, "panel.routingMode.domain"),
    hintModeAuto: isZh
      ? "按进程精准区分 IDE / agy 与终端子命令"
      : "Accurately separates IDE / agy from agent shell commands via /proc",
    hintModeDomain: isZh
      ? "跳过 /proc，仅按 proxyDomains / directDomains 白名单分流"
      : "Skips /proc and routes purely via proxyDomains / directDomains",
    hintModeFallback: isZh
      ? "当前环境 /proc 不可读，已自动降级为域名白名单"
      : "/proc is unreadable here; automatically fell back to domain whitelist",

    lblAgentToggle: t(locale, "panel.label.terminalProxy"),
    lblGlobalToggle: t(locale, "panel.label.globalProxy"),
    badgeAgentOn: isZh ? "含 Agent 命令" : "Incl. Agent Cmds",
    badgeAgentOff: isZh ? "仅 IDE & agy" : "IDE & agy Only",
    descAgentOn: isZh
      ? "IDE、agy 与 Agent 执行的 shell 命令均走隧道"
      : "IDE, agy, and agent-executed shell commands all route via tunnel",
    descAgentOff: isZh
      ? "关闭时 Agent 执行的 shell 命令（curl / pip / git 等）远端直连"
      : "When OFF, agent shell commands (curl / pip / git) connect directly from server",
    badgeGlobalOn: isZh ? "全部流量" : "All Traffic",
    badgeGlobalOff: isZh ? "仅白名单域名" : "Whitelist Only",
    descGlobalOn: isZh
      ? "除 directDomains / noProxy 外，所有经代理端口的流量均走隧道"
      : "All proxy-port traffic routes via tunnel except directDomains / noProxy",
    descGlobalOff: isZh
      ? "仅命中 proxyDomains 的目标走隧道，其余域名远端直连"
      : "Only proxyDomains targets route via tunnel; other hosts go direct",

    lblLocalProxy: isZh ? "本地上游代理" : "Local Upstream Proxy",
    optDirect: isZh ? "直连 / TUN" : "Direct / TUN",
    hintDirectProxy: isZh
      ? "直接走本机系统网络栈（适用于 TUN / VPN / 本机可直连）"
      : "Uses local OS network stack directly (for TUN / VPN / direct access)",
    btnSaveLocal: isZh ? "保存并探测" : "Save & Probe",
    btnSaveLocalDirect: isZh ? "保存" : "Save",
    directEndpoint: t(locale, "localProxy.directLabel"),
    directReady: isZh ? "直连就绪" : "Direct",
    diagLocalDirect: isZh
      ? "直连（系统网络栈）— 已跳过本地代理端口检测"
      : "Direct (system network stack) — local proxy port check skipped",
    lblLogLevel: isZh ? "远端日志级别" : "Remote Log Level",
    logOptInfo: isZh ? "info — 标准状态与异常（默认）" : "info — Standard status & errors (default)",
    logOptDebug: isZh ? "debug — 含逐条分流判定明细" : "debug — Includes per-request routing logs",
    logOptWarn: isZh ? "warn — 仅警告与错误" : "warn — Warnings & errors only",
    logOptError: isZh ? "error — 仅错误" : "error — Errors only",
    btnOpenRemoteLog: isZh ? "打开远端日志" : "Open Remote Logs",
    btnOpenLocalLog: isZh ? "打开本地日志" : "Open Local Logs",

    // Collapsible More Settings
    lblRemotePorts: isZh ? "远端监听 / 隧道端口" : "Remote Proxy / Tunnel Ports",
    subRemotePorts: isZh
      ? "仅绑定 127.0.0.1，修改后自动重连"
      : "Loopback 127.0.0.1 only; restarts daemon on port change",
    lblPortProxy: isZh ? "代理" : "Proxy",
    lblPortTunnel: isZh ? "隧道" : "Tunnel",
    lblIdleBoot: isZh ? "空闲退出 / 挂起超时" : "Idle Exit / Boot Queue",
    subIdleBoot: isZh
      ? "无窗口后自动清理守护进程"
      : "Auto-exits background daemon after all windows close",
    unitMinutes: isZh ? "分钟" : "min",
    unitBootMs: isZh ? "ms 挂起队列" : "ms boot queue",
    lblAutoHttpProxy: isZh ? "自动配置远端 http.proxy" : "Auto-configure http.proxy",
    subAutoHttpProxy: isZh
      ? "写入 Machine 级 http.proxy 与 noProxy"
      : "Manages Machine-level http.proxy and http.noProxy",
    btnSaveRemote: isZh ? "保存远端参数" : "Save Remote Settings",
    lblAdvancedDomains: t(locale, "panel.section.advancedDomains"),
    subAdvancedDomains: "directDomains / proxyDomains",
    btnEditDomains: isZh ? "在 IDE 设置中编辑 ↗" : "Edit in IDE Settings ↗",
    moreSettingsTpl: isZh
      ? "更多设置（端口 {proxy} / {tunnel} · 空闲退出 {idle}m · 高级域名规则）"
      : "More Settings (Ports {proxy} / {tunnel} · Idle {idle}m · Advanced Domains)",
    domainsCountTpl: isZh
      ? "当前 {proxyCount} 条代理域名规则，{directCount} 条直连覆盖"
      : "{proxyCount} proxy domain rules, {directCount} direct domain overrides",

    // Traffic table
    trafficCardTitle: isZh ? "实时流量分流统计" : "Live Traffic Breakdown",
    trafficLiveHint: isZh ? "仅面板打开时实时刷新" : "Live updates while panel is open",
    colBucket: isZh ? "流量类别" : "Traffic Category",
    colActive: t(locale, "panel.label.activeConns"),
    colTotal: t(locale, "panel.label.totalConns"),
    colUp: t(locale, "panel.label.bytesUp"),
    colDown: t(locale, "panel.label.bytesDown"),
    bucketProcIde: isZh ? "IDE / agy 核心（走隧道）" : "IDE / agy Core (Tunnel)",
    bucketProcDirect: isZh ? "Agent 命令 / 其他（远端直连）" : "Agent Commands / Other (Direct)",
    bucketProcProxy: isZh ? "Agent 命令 / 其他（走隧道）" : "Agent Commands / Other (Tunnel)",
    bucketDomainMatched: isZh ? "白名单域名（走隧道）" : "Whitelist Domains (Tunnel)",
    bucketDomainDirect: isZh ? "非白名单域名（远端直连）" : "Non-Whitelist Domains (Direct)",
    bucketDomainGlobal: isZh ? "全局代理（走隧道）" : "Global Proxy (Tunnel)",

    // Diagnostics card
    diagCardTitle: isZh ? "健康诊断" : "Health Diagnostics",
    btnRunDiag: t(locale, "panel.action.runDiagnostics"),
    btnCopyDiag: isZh ? "复制报告（含最近日志）" : "Copy Report (with Logs)",
    colDiagCheck: isZh ? "检测项" : "Check",
    colDiagStatus: isZh ? "状态" : "Status",
    colDiagDetail: isZh ? "详情" : "Detail",
    noDiagnostics: isZh
      ? "尚未运行诊断。点击「运行诊断」检查本地代理、反向隧道、/proc 进程追踪与日志文件。"
      : 'No diagnostics run yet. Click "Run Diagnostics" to inspect local proxy, tunnel, classifier, and logs.',
    runningDiag: isZh ? "正在运行诊断..." : "Running diagnostics...",
    diagSummaryTpl: isZh
      ? "{passed} 通过 · {warnings} 警告 · {failed} 失败"
      : "{passed} Passed · {warnings} Warn · {failed} Fail",

    // Dynamic status strings
    stateConnected: isZh ? "已连接" : "Connected",
    stateConnecting: isZh ? "连接中" : "Connecting",
    stateReconnecting: isZh ? "重连中" : "Reconnecting",
    stateDisconnected: isZh ? "未连接" : "Disconnected",
    stateDisabled: isZh ? "已停用" : "Disabled",
    stateProxyConflict: isZh ? "代理配置冲突" : "Proxy Conflict",
    conflictBannerText: t(locale, "notify.proxyScopeConflict"),
    btnResolveConflict: t(locale, "notify.action.disableLocalProxyConfig"),
    stateNormal: isZh ? "正常" : "Healthy",
    stateLocalDown: isZh ? "本地代理不可用" : "Local Proxy Down",
    reachable: isZh ? "可达" : "Reachable",
    unreachable: isZh ? "不可达" : "Unreachable",
    unknown: isZh ? "未知" : "Unknown",
    pillProcActive: isZh ? "/proc 生效" : "/proc Active",
    pillDomainManual: isZh ? "域名模式（手动）" : "Domain (Manual)",
    pillDomainFallback: isZh ? "域名降级" : "Domain Fallback",
    metaProc: isZh ? "Linux /proc 进程识别" : "Linux /proc Classifier",
    metaDomainManual: isZh ? "域名模式（手动）" : "Domain Mode (Manual)",
    metaDomainFallback: isZh ? "域名白名单降级" : "Domain Whitelist Fallback",
    multiWinTpl: isZh
      ? "多窗口共享：{role}（共 {count} 窗口）"
      : "Shared Daemon: {role} ({count} windows)",
    multiWinTooltip: isZh
      ? "同一台远端主机多开窗口时共享一个代理进程；主控窗口负责维护隧道，关闭后其他窗口毫秒级自动接管。"
      : "Multiple SSH windows on the same host share one daemon; standby windows fail over in milliseconds if the leader closes.",
    roleLeader: isZh ? "主控" : "Leader",
    roleStandby: isZh ? "待机" : "Standby",
    windowsCountTpl: isZh ? "{count} 个活跃窗口" : "{count} active window(s)",
    procSubTrackedWithAgy: isZh
      ? "已追踪 {count} 个核心进程（含 agy）"
      : "Tracking {count} core PID(s) (incl. agy)",
    procSubTrackedNoAgy: isZh
      ? "已追踪 {count} 个核心进程"
      : "Tracking {count} core PID(s)",
    procSubDomainManual: isZh
      ? "已跳过 /proc，按 proxyDomains 白名单分流"
      : "Skipping /proc; routing via proxyDomains whitelist",
    procSubDomainFallback: isZh
      ? "/proc 不可读，自动降级为域名白名单"
      : "/proc unreadable; fell back to domain whitelist",
    toastRefreshed: isZh ? "状态已刷新" : "Status refreshed",
    toastReconnecting: isZh ? "正在重新建立反向隧道..." : "Reconnecting reverse tunnel...",
    toastInvalidLocal: isZh
      ? "本地代理地址或端口无效（端口范围 1–65535）"
      : "Invalid local proxy host or port (1–65535)",
    toastInvalidRemote: isZh
      ? "远端参数无效（端口 1024–65535，空闲 1–1440 分钟，挂起 1000–60000 ms）"
      : "Invalid remote settings (ports 1024–65535, idle 1–1440 min, queue 1000–60000 ms)",
    toastSamePorts: isZh
      ? "远端代理端口与隧道端口不能相同"
      : "Remote proxy port and tunnel port must be different",
  };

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
    :root {
      color-scheme: light dark;
      --t-bg-editor: var(--vscode-editor-background, #1e1e1e);
      --t-bg-surface: var(--vscode-editorWidget-background, rgba(128, 128, 128, 0.08));
      --t-bg-elevated: var(--vscode-sideBar-background, var(--vscode-editor-background, #252526));
      --t-bg-input: var(--vscode-input-background, rgba(128, 128, 128, 0.14));
      --t-border: var(--vscode-panel-border, rgba(128, 128, 128, 0.22));
      --t-border-strong: var(--vscode-input-border, rgba(128, 128, 128, 0.32));
      --t-fg: var(--vscode-foreground, #e2e4e8);
      --t-fg-muted: var(--vscode-descriptionForeground, #9da1a8);
      --t-accent: var(--vscode-textLink-foreground, #3794ff);
      --t-btn-primary: var(--vscode-button-background, #0e639c);
      --t-btn-primary-fg: var(--vscode-button-foreground, #ffffff);
      --t-btn-primary-hover: var(--vscode-button-hoverBackground, #1177bb);
      --t-btn-sec: var(--vscode-button-secondaryBackground, rgba(128, 128, 128, 0.2));
      --t-btn-sec-fg: var(--vscode-button-secondaryForeground, var(--vscode-foreground, #e2e4e8));
      --t-btn-sec-hover: var(--vscode-button-secondaryHoverBackground, rgba(128, 128, 128, 0.3));
      --t-pass-bg: rgba(46, 160, 67, 0.16);
      --t-pass-fg: var(--vscode-testing-iconPassed, #3fb950);
      --t-warn-bg: rgba(210, 153, 34, 0.18);
      --t-warn-fg: var(--vscode-editorWarning-foreground, #e3b341);
      --t-fail-bg: rgba(248, 81, 73, 0.16);
      --t-fail-fg: var(--vscode-testing-iconFailed, #f85149);
      --t-neutral-bg: rgba(128, 128, 128, 0.16);
      --t-toggle-off: rgba(128, 128, 128, 0.42);
      --t-toggle-on: #2ea043;
      --t-seg-bg: rgba(128, 128, 128, 0.14);
      --t-seg-active: var(--vscode-editor-background, #36363c);
      --t-shadow: 0 8px 24px rgba(0, 0, 0, 0.35);
    }

    * {
      box-sizing: border-box;
    }

    body {
      margin: 0;
      padding: 0;
      font-family: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
      font-size: var(--vscode-font-size, 13px);
      color: var(--t-fg);
      background: var(--t-bg-editor);
      line-height: 1.5;
    }

    .panel-root {
      max-width: 920px;
      margin: 0 auto;
      padding: 22px 24px 36px;
      display: flex;
      flex-direction: column;
      gap: 16px;
    }

    .hidden {
      display: none !important;
    }

    /* Top-Center Toast */
    .toast {
      position: fixed;
      top: 14px;
      left: 50%;
      z-index: 80;
      padding: 8px 16px;
      border-radius: 6px;
      background: var(--t-bg-elevated);
      border: 1px solid var(--t-accent);
      color: var(--t-fg);
      font-size: 12px;
      font-weight: 500;
      box-shadow: var(--t-shadow);
      opacity: 0;
      transform: translate(-50%, -6px);
      pointer-events: none;
      transition: opacity 0.18s ease, transform 0.18s ease;
      max-width: calc(100vw - 32px);
      text-align: center;
    }
    .toast.show {
      opacity: 1;
      transform: translate(-50%, 0);
    }

    /* Header */
    .panel-header {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 14px;
      padding-bottom: 14px;
      border-bottom: 1px solid var(--t-border);
    }
    .header-left {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .title-row {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 10px;
    }
    .title-row h1 {
      margin: 0;
      font-size: 18px;
      font-weight: 650;
      letter-spacing: -0.01em;
    }
    .meta-row {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 8px;
      font-size: 12px;
      color: var(--t-fg-muted);
    }
    .meta-sep {
      opacity: 0.45;
    }

    /* Pills */
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 2px 9px;
      border-radius: 999px;
      font-size: 11.5px;
      font-weight: 600;
      line-height: 1.45;
      white-space: nowrap;
    }
    .pill-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: currentColor;
    }
    .pill-pass { background: var(--t-pass-bg); color: var(--t-pass-fg); }
    .pill-warn { background: var(--t-warn-bg); color: var(--t-warn-fg); }
    .pill-fail { background: var(--t-fail-bg); color: var(--t-fail-fg); }
    .pill-neutral { background: var(--t-neutral-bg); color: var(--t-fg-muted); }

    .multi-win-badge {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 1px 8px;
      border-radius: 4px;
      background: var(--t-neutral-bg);
      border: 1px solid var(--t-border);
      color: var(--t-fg-muted);
      font-size: 11.5px;
      cursor: help;
    }

    /* Buttons */
    .header-actions {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 6px;
    }
    button {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      cursor: pointer;
      border: 1px solid transparent;
      border-radius: 5px;
      padding: 5px 11px;
      font-family: inherit;
      font-size: 12px;
      font-weight: 500;
      transition: background 0.12s ease, border-color 0.12s ease, opacity 0.12s ease;
    }
    button:disabled {
      opacity: 0.55;
      cursor: not-allowed;
    }
    .btn-primary {
      background: var(--t-btn-primary);
      color: var(--t-btn-primary-fg);
    }
    .btn-primary:hover {
      background: var(--t-btn-primary-hover);
    }
    .btn-secondary {
      background: var(--t-btn-sec);
      color: var(--t-btn-sec-fg);
      border-color: var(--t-border);
    }
    .btn-secondary:hover {
      background: var(--t-btn-sec-hover);
    }
    .btn-danger-ghost {
      background: transparent;
      color: var(--t-fail-fg);
      border-color: rgba(248, 81, 73, 0.35);
    }
    .btn-danger-ghost:hover {
      background: var(--t-fail-bg);
    }
    .btn-sm {
      padding: 3px 8px;
      font-size: 11.5px;
    }
    .link-btn {
      background: none;
      border: none;
      color: var(--t-accent);
      padding: 0;
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
    }
    .link-btn:hover {
      text-decoration: underline;
    }

    /* Conflict Warning Banner */
    .conflict-banner {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 12px;
      padding: 11px 14px;
      border-radius: 7px;
      background: var(--t-warn-bg);
      border: 1px solid rgba(210, 153, 34, 0.45);
      color: var(--t-fg);
      font-size: 12.5px;
    }
    .conflict-banner-text {
      flex: 1 1 320px;
      line-height: 1.45;
    }

    /* Overview 3-column strip */
    .overview-grid {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 12px;
    }
    @media (max-width: 720px) {
      .overview-grid {
        grid-template-columns: 1fr;
      }
    }
    .stat-tile {
      background: var(--t-bg-surface);
      border: 1px solid var(--t-border);
      border-radius: 7px;
      padding: 12px 14px;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .stat-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .stat-label {
      font-size: 11.5px;
      color: var(--t-fg-muted);
      font-weight: 500;
    }
    .stat-main {
      font-size: 14px;
      font-weight: 650;
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
      word-break: break-all;
    }
    .stat-sub {
      font-size: 11.5px;
      color: var(--t-fg-muted);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
    }
    .mono {
      font-family: var(--vscode-editor-font-family, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
    }

    /* Cards */
    .card {
      background: var(--t-bg-surface);
      border: 1px solid var(--t-border);
      border-radius: 8px;
      padding: 16px 18px;
    }
    .card-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 12px;
      margin-bottom: 14px;
    }
    .card-title {
      margin: 0;
      font-size: 12px;
      font-weight: 650;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--t-fg-muted);
    }
    .card-sub-hint {
      font-size: 11.5px;
      color: var(--t-fg-muted);
    }

    /* Toggle switch */
    .switch {
      position: relative;
      display: inline-flex;
      align-items: center;
      flex-shrink: 0;
      cursor: pointer;
    }
    .switch input {
      position: absolute;
      opacity: 0;
      width: 0;
      height: 0;
    }
    .switch-track {
      width: 38px;
      height: 20px;
      border-radius: 999px;
      background: var(--t-toggle-off);
      transition: background 0.16s ease;
      position: relative;
    }
    .switch-thumb {
      position: absolute;
      top: 2px;
      left: 2px;
      width: 16px;
      height: 16px;
      border-radius: 50%;
      background: #ffffff;
      box-shadow: 0 1px 3px rgba(0, 0, 0, 0.35);
      transition: transform 0.16s ease;
    }
    .switch input:checked + .switch-track {
      background: var(--t-toggle-on);
    }
    .switch input:checked + .switch-track .switch-thumb {
      transform: translateX(18px);
    }
    .switch input:focus-visible + .switch-track {
      outline: 2px solid var(--t-accent);
      outline-offset: 2px;
    }

    /* Segmented control */
    .segmented {
      display: inline-flex;
      align-items: center;
      padding: 2px;
      border-radius: 6px;
      background: var(--t-seg-bg);
      border: 1px solid var(--t-border);
      gap: 2px;
    }
    .seg-btn {
      padding: 4px 11px;
      border-radius: 4px;
      border: none;
      background: transparent;
      color: var(--t-fg-muted);
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
    }
    .seg-btn:hover {
      color: var(--t-fg);
    }
    .seg-btn.active {
      background: var(--t-seg-active);
      color: var(--t-fg);
      box-shadow: 0 1px 2px rgba(0, 0, 0, 0.22);
    }

    /* Unified Flat Settings Rows */
    .settings-rows {
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    .setting-row {
      display: grid;
      grid-template-columns: 176px 1fr;
      align-items: center;
      gap: 12px;
    }
    @media (max-width: 680px) {
      .setting-row {
        grid-template-columns: 1fr;
        gap: 6px;
      }
    }
    .setting-row-label {
      font-size: 12.5px;
      font-weight: 500;
      color: var(--t-fg);
    }
    .setting-row-sub {
      font-size: 11px;
      color: var(--t-fg-muted);
      display: block;
      font-weight: 400;
    }
    .inline-group {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 8px;
    }
    .inline-group-between {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 8px;
      width: 100%;
    }
    .inline-hint {
      font-size: 11.5px;
      color: var(--t-fg-muted);
    }
    .field-unit {
      font-size: 12px;
      color: var(--t-fg-muted);
    }
    .ml-gap {
      margin-left: 6px;
    }

    input[type="text"],
    input[type="number"],
    select {
      background: var(--t-bg-input);
      color: var(--t-fg);
      border: 1px solid var(--t-border-strong);
      border-radius: 5px;
      padding: 5px 9px;
      font-family: inherit;
      font-size: 12.5px;
      height: 30px;
    }
    input[type="text"]:focus,
    input[type="number"]:focus,
    select:focus {
      outline: none;
      border-color: var(--t-accent);
    }
    .w-proto { min-width: 112px; }
    .w-host { width: 155px; }
    .w-port { width: 88px; }
    .w-log { width: 240px; }

    /* Collapsible More Settings */
    details.advanced-block {
      margin-top: 16px;
      border-top: 1px solid var(--t-border);
      padding-top: 12px;
    }
    details.advanced-block summary {
      cursor: pointer;
      list-style: none;
      display: flex;
      align-items: center;
      font-size: 12.5px;
      font-weight: 550;
      color: var(--t-fg-muted);
      user-select: none;
    }
    details.advanced-block summary:hover {
      color: var(--t-fg);
    }
    details.advanced-block summary::-webkit-details-marker {
      display: none;
    }
    details.advanced-block summary .chev {
      display: inline-block;
      transition: transform 0.15s ease;
      margin-right: 6px;
    }
    details.advanced-block[open] summary .chev {
      transform: rotate(90deg);
    }
    .advanced-body {
      margin-top: 12px;
      padding: 12px 14px;
      border-radius: 7px;
      background: var(--t-bg-elevated);
      border: 1px solid var(--t-border);
      display: flex;
      flex-direction: column;
      gap: 11px;
    }
    .advanced-divider {
      height: 1px;
      background: var(--t-border);
      margin: 2px 0;
    }

    /* Tables */
    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 12.5px;
    }
    th, td {
      text-align: left;
      padding: 9px 10px;
      border-bottom: 1px solid var(--t-border);
      vertical-align: middle;
    }
    th {
      font-size: 11.5px;
      color: var(--t-fg-muted);
      font-weight: 600;
    }
    tr:last-child td {
      border-bottom: none;
    }
    .num {
      text-align: right;
      font-variant-numeric: tabular-nums;
    }
    .bucket-cell {
      display: flex;
      align-items: center;
      gap: 8px;
      font-weight: 500;
    }
    .bucket-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      flex-shrink: 0;
    }
    .dot-ide { background: #3794ff; }
    .dot-direct { background: #3fb950; }
    .dot-agent-proxy { background: #d29922; }
    .diag-col-check { width: 210px; }
    .diag-col-status { width: 82px; }
    .diag-detail {
      font-size: 12px;
      color: var(--t-fg-muted);
      word-break: break-word;
    }
    .diag-empty {
      font-size: 12px;
      color: var(--t-fg-muted);
      padding: 4px 0;
    }
  </style>
</head>
<body>
  <div id="toast" class="toast" role="status" aria-live="polite"></div>

  <main class="panel-root">
    <!-- Top Header -->
    <header class="panel-header">
      <div class="header-left">
        <div class="title-row">
          <h1>${escapeHtml(labels.title)}</h1>
          <span id="header-pill" class="pill pill-neutral">
            <span class="pill-dot"></span>
            <span id="header-pill-text">${escapeHtml(labels.stateDisconnected)}</span>
          </span>
          <span id="multi-win-badge" class="multi-win-badge hidden" title="${escapeHtml(labels.multiWinTooltip)}">
            <span id="multi-win-text"></span>
          </span>
        </div>
        <div class="meta-row">
          <span id="meta-pid" class="mono">Daemon PID -</span>
          <span class="meta-sep">·</span>
          <span id="meta-classifier">-</span>
          <span class="meta-sep">·</span>
          <span id="meta-windows">-</span>
        </div>
      </div>

      <div class="header-actions">
        <button class="btn-secondary" id="btn-refresh" type="button">${escapeHtml(labels.btnRefresh)}</button>
        <button class="btn-secondary" id="btn-reconnect" type="button">${escapeHtml(labels.btnReconnect)}</button>
        <button class="btn-secondary" id="btn-logs" type="button">${escapeHtml(labels.btnLogs)}</button>
        <button class="btn-secondary" id="btn-ide-settings" type="button">${escapeHtml(labels.btnIdeSettings)}</button>
        <button class="btn-danger-ghost" id="btn-cleanup" type="button">${escapeHtml(labels.btnCleanup)}</button>
      </div>
    </header>

    <!-- Conflict Warning Banner -->
    <section id="conflict-banner" class="conflict-banner hidden" role="alert">
      <div class="conflict-banner-text">${escapeHtml(labels.conflictBannerText)}</div>
      <button class="btn-primary" id="btn-resolve-conflict" type="button">${escapeHtml(labels.btnResolveConflict)}</button>
    </section>

    <!-- 3-Column Compact Overview -->
    <section class="overview-grid">
      <div class="stat-tile">
        <div class="stat-top">
          <span class="stat-label">${escapeHtml(labels.ovTunnelTitle)}</span>
          <span id="ov-tunnel-pill" class="pill pill-neutral">-</span>
        </div>
        <div class="stat-main">
          <span id="ov-tunnel-rtt" class="mono">-</span>
        </div>
        <div class="stat-sub">
          <span id="ov-tunnel-addr" class="mono">127.0.0.1:${DEFAULT_CONFIG.tunnelPort}</span>
          <span id="ov-boot-queue">${escapeHtml(labels.ovBootQueuePrefix)}: 0</span>
        </div>
      </div>

      <div class="stat-tile">
        <div class="stat-top">
          <span class="stat-label">${escapeHtml(labels.ovLocalTitle)}</span>
          <span id="ov-local-pill" class="pill pill-neutral">${escapeHtml(labels.unknown)}</span>
        </div>
        <div class="stat-main">
          <span id="ov-local-val" class="mono">-</span>
        </div>
        <div class="stat-sub">
          <span id="ov-local-sub">${escapeHtml(labels.ovWorkerUnknown)}</span>
          <button class="btn-secondary btn-sm" id="btn-probe" type="button">${escapeHtml(labels.btnProbe)}</button>
        </div>
      </div>

      <div class="stat-tile">
        <div class="stat-top">
          <span class="stat-label">${escapeHtml(labels.ovRemoteTitle)}</span>
          <span id="ov-proc-pill" class="pill pill-neutral">-</span>
        </div>
        <div class="stat-main">
          <span id="ov-remote-addr" class="mono">127.0.0.1:${DEFAULT_CONFIG.remoteProxyPort}</span>
        </div>
        <div class="stat-sub">
          <span id="ov-proc-sub">-</span>
        </div>
      </div>
    </section>

    <!-- Unified Flat Settings Card -->
    <section class="card">
      <div class="card-header">
        <h2 class="card-title">${escapeHtml(labels.settingsCardTitle)}</h2>
        <button class="link-btn" id="btn-open-all-settings" type="button">${escapeHtml(labels.openAllSettingsLink)}</button>
      </div>

      <div class="settings-rows">
        <!-- Row 1: Routing / Classifier Mode -->
        <div class="setting-row">
          <div class="setting-row-label">${escapeHtml(labels.lblRoutingMode)}</div>
          <div class="inline-group">
            <div class="segmented" role="radiogroup" aria-label="${escapeHtml(labels.lblRoutingMode)}">
              <button class="seg-btn active" id="mode-auto" type="button">${escapeHtml(labels.btnModeAuto)}</button>
              <button class="seg-btn" id="mode-domain" type="button">${escapeHtml(labels.btnModeDomain)}</button>
            </div>
            <span class="inline-hint" id="routing-mode-hint">${escapeHtml(labels.hintModeAuto)}</span>
          </div>
        </div>

        <!-- Row 2: Dynamic Toggle Row -->
        <div class="setting-row">
          <div class="setting-row-label" id="lbl-agent-toggle">${escapeHtml(labels.lblAgentToggle)}</div>
          <div class="inline-group">
            <label class="switch" aria-label="${escapeHtml(labels.lblAgentToggle)}">
              <input type="checkbox" id="toggle-agent-cmd" />
              <span class="switch-track"><span class="switch-thumb"></span></span>
            </label>
            <span id="agent-cmd-badge" class="pill pill-neutral">${escapeHtml(labels.badgeAgentOff)}</span>
            <span class="inline-hint" id="desc-agent-cmd">${escapeHtml(labels.descAgentOff)}</span>
          </div>
        </div>

        <!-- Row 3: Local Upstream Proxy -->
        <div class="setting-row">
          <div class="setting-row-label">${escapeHtml(labels.lblLocalProxy)}</div>
          <div class="inline-group">
            <select id="in-proxy-type" class="w-proto">
              <option value="http">HTTP</option>
              <option value="socks5">SOCKS5</option>
              <option value="direct">${escapeHtml(labels.optDirect)}</option>
            </select>
            <input id="in-proxy-host" class="w-host mono" type="text" value="${DEFAULT_CONFIG.localProxyHost}" placeholder="127.0.0.1" />
            <input id="in-proxy-port" class="w-port mono" type="number" min="1" max="65535" value="${DEFAULT_CONFIG.localProxyPort}" />
            <span id="direct-proxy-hint" class="inline-hint hidden">${escapeHtml(labels.hintDirectProxy)}</span>
            <button class="btn-primary" id="btn-save-local" type="button">${escapeHtml(labels.btnSaveLocal)}</button>
          </div>
        </div>

        <!-- Row 4: Remote Log Level -->
        <div class="setting-row">
          <div class="setting-row-label">${escapeHtml(labels.lblLogLevel)}</div>
          <div class="inline-group">
            <select id="in-log-level" class="w-log">
              <option value="info">${escapeHtml(labels.logOptInfo)}</option>
              <option value="debug">${escapeHtml(labels.logOptDebug)}</option>
              <option value="warn">${escapeHtml(labels.logOptWarn)}</option>
              <option value="error">${escapeHtml(labels.logOptError)}</option>
            </select>
            <button class="btn-secondary" id="btn-open-remote-log" type="button">${escapeHtml(labels.btnOpenRemoteLog)}</button>
            <button class="btn-secondary" id="btn-open-local-log" type="button">${escapeHtml(labels.btnOpenLocalLog)}</button>
          </div>
        </div>
      </div>

      <!-- Collapsible More Settings -->
      <details class="advanced-block" id="details-remote">
        <summary>
          <span class="chev">▸</span>
          <span id="more-settings-summary"></span>
        </summary>
        <div class="advanced-body">
          <div class="setting-row">
            <div class="setting-row-label">
              ${escapeHtml(labels.lblRemotePorts)}
              <span class="setting-row-sub">${escapeHtml(labels.subRemotePorts)}</span>
            </div>
            <div class="inline-group">
              <span class="field-unit">${escapeHtml(labels.lblPortProxy)}</span>
              <input id="in-remote-port" class="w-port mono" type="number" min="1024" max="65535" value="${DEFAULT_CONFIG.remoteProxyPort}" />
              <span class="field-unit ml-gap">${escapeHtml(labels.lblPortTunnel)}</span>
              <input id="in-tunnel-port" class="w-port mono" type="number" min="1024" max="65535" value="${DEFAULT_CONFIG.tunnelPort}" />
            </div>
          </div>

          <div class="setting-row">
            <div class="setting-row-label">
              ${escapeHtml(labels.lblIdleBoot)}
              <span class="setting-row-sub">${escapeHtml(labels.subIdleBoot)}</span>
            </div>
            <div class="inline-group">
              <input id="in-idle-min" class="w-port mono" type="number" min="1" max="1440" value="${DEFAULT_CONFIG.remoteIdleTimeoutMinutes}" />
              <span class="field-unit">${escapeHtml(labels.unitMinutes)}</span>
              <input id="in-boot-ms" class="w-port mono ml-gap" type="number" min="1000" max="60000" value="${DEFAULT_CONFIG.bootQueueTimeoutMs}" />
              <span class="field-unit">${escapeHtml(labels.unitBootMs)}</span>
            </div>
          </div>

          <div class="setting-row">
            <div class="setting-row-label">
              ${escapeHtml(labels.lblAutoHttpProxy)}
              <span class="setting-row-sub">${escapeHtml(labels.subAutoHttpProxy)}</span>
            </div>
            <div class="inline-group-between">
              <label class="switch">
                <input type="checkbox" id="toggle-auto-proxy" checked />
                <span class="switch-track"><span class="switch-thumb"></span></span>
              </label>
              <button class="btn-primary" id="btn-save-remote" type="button">${escapeHtml(labels.btnSaveRemote)}</button>
            </div>
          </div>

          <div class="advanced-divider"></div>

          <div class="setting-row">
            <div class="setting-row-label">
              ${escapeHtml(labels.lblAdvancedDomains)}
              <span class="setting-row-sub">${escapeHtml(labels.subAdvancedDomains)}</span>
            </div>
            <div class="inline-group-between">
              <span class="inline-hint" id="domains-summary-hint"></span>
              <button class="link-btn" id="btn-open-domains-settings" type="button">${escapeHtml(labels.btnEditDomains)}</button>
            </div>
          </div>
        </div>
      </details>
    </section>

    <!-- Live Traffic Breakdown -->
    <section class="card">
      <div class="card-header">
        <h2 class="card-title">${escapeHtml(labels.trafficCardTitle)}</h2>
        <span class="card-sub-hint">${escapeHtml(labels.trafficLiveHint)}</span>
      </div>
      <table>
        <thead>
          <tr>
            <th>${escapeHtml(labels.colBucket)}</th>
            <th class="num">${escapeHtml(labels.colActive)}</th>
            <th class="num">${escapeHtml(labels.colTotal)}</th>
            <th class="num">${escapeHtml(labels.colUp)}</th>
            <th class="num">${escapeHtml(labels.colDown)}</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td><span class="bucket-cell"><span class="bucket-dot dot-ide"></span><span id="lbl-bucket-ide">${escapeHtml(labels.bucketProcIde)}</span></span></td>
            <td id="t-ide-active" class="num mono">0</td>
            <td id="t-ide-total" class="num mono">0</td>
            <td id="t-ide-up" class="num mono">0 B</td>
            <td id="t-ide-down" class="num mono">0 B</td>
          </tr>
          <tr>
            <td><span class="bucket-cell"><span class="bucket-dot dot-direct"></span><span id="lbl-bucket-direct">${escapeHtml(labels.bucketProcDirect)}</span></span></td>
            <td id="t-td-active" class="num mono">0</td>
            <td id="t-td-total" class="num mono">0</td>
            <td id="t-td-up" class="num mono">0 B</td>
            <td id="t-td-down" class="num mono">0 B</td>
          </tr>
          <tr>
            <td><span class="bucket-cell"><span class="bucket-dot dot-agent-proxy"></span><span id="lbl-bucket-proxy">${escapeHtml(labels.bucketProcProxy)}</span></span></td>
            <td id="t-tp-active" class="num mono">0</td>
            <td id="t-tp-total" class="num mono">0</td>
            <td id="t-tp-up" class="num mono">0 B</td>
            <td id="t-tp-down" class="num mono">0 B</td>
          </tr>
        </tbody>
      </table>
    </section>

    <!-- Health Diagnostics -->
    <section class="card">
      <div class="card-header">
        <h2 class="card-title">${escapeHtml(labels.diagCardTitle)}</h2>
        <div class="inline-group">
          <span id="diag-summary-pill" class="pill pill-neutral hidden"></span>
          <button class="btn-secondary btn-sm" id="btn-run-diag" type="button">${escapeHtml(labels.btnRunDiag)}</button>
          <button class="btn-secondary btn-sm" id="btn-copy-diag" type="button">${escapeHtml(labels.btnCopyDiag)}</button>
        </div>
      </div>
      <div id="diag-empty" class="diag-empty">${escapeHtml(labels.noDiagnostics)}</div>
      <table id="diag-table" class="hidden">
        <thead>
          <tr>
            <th class="diag-col-check">${escapeHtml(labels.colDiagCheck)}</th>
            <th class="diag-col-status">${escapeHtml(labels.colDiagStatus)}</th>
            <th>${escapeHtml(labels.colDiagDetail)}</th>
          </tr>
        </thead>
        <tbody id="diag-body"></tbody>
      </table>
    </section>
  </main>

  <script nonce="${nonce}">
    (function () {
      const vscode = acquireVsCodeApi();
      const I18N = ${clientI18nJson};
      const DEFAULTS = ${defaultsJson};

      let localFormDirty = false;
      let remoteFormDirty = false;
      let localEditRevision = 0;
      let remoteEditRevision = 0;
      let pendingLocalSaveId = null;
      let pendingLocalSaveRevision = null;
      let pendingRemoteSaveId = null;
      let pendingRemoteSaveRevision = null;
      let saveSeq = 0;
      let toastTimer = null;

      function $(id) {
        return document.getElementById(id);
      }

      function fmt(tpl, params) {
        return tpl.replace(/\\{([a-zA-Z0-9_]+)\\}/g, (_, k) =>
          params[k] !== undefined ? String(params[k]) : ""
        );
      }

      function formatBytes(bytes) {
        if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
        const units = ["B", "KB", "MB", "GB", "TB"];
        let value = bytes;
        let idx = 0;
        while (value >= 1024 && idx < units.length - 1) {
          value /= 1024;
          idx += 1;
        }
        return idx === 0 ? value + " B" : value.toFixed(value >= 100 ? 0 : 1) + " " + units[idx];
      }

      function showToast(msg) {
        if (!msg) return;
        const el = $("toast");
        el.textContent = msg;
        el.classList.add("show");
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => el.classList.remove("show"), 2400);
      }

      function isEditingIds(ids) {
        const active = document.activeElement;
        return Boolean(active && ids.includes(active.id));
      }

      function setBucket(prefix, bucket) {
        const b = bucket || { activeConnections: 0, totalConnections: 0, bytesUp: 0, bytesDown: 0 };
        $(prefix + "-active").textContent = String(b.activeConnections || 0);
        $(prefix + "-total").textContent = String(b.totalConnections || 0);
        $(prefix + "-up").textContent = formatBytes(b.bytesUp || 0);
        $(prefix + "-down").textContent = formatBytes(b.bytesDown || 0);
      }

      function syncLocalProxyInputVisibility() {
        const isDirect = $("in-proxy-type").value === "direct";
        $("in-proxy-host").classList.toggle("hidden", isDirect);
        $("in-proxy-port").classList.toggle("hidden", isDirect);
        $("direct-proxy-hint").classList.toggle("hidden", !isDirect);
        $("btn-save-local").textContent = isDirect ? I18N.btnSaveLocalDirect : I18N.btnSaveLocal;
      }

      function renderDiagnostics(report, running) {
        const emptyEl = $("diag-empty");
        const tableEl = $("diag-table");
        const bodyEl = $("diag-body");
        const pillEl = $("diag-summary-pill");

        if (running) {
          emptyEl.textContent = I18N.runningDiag;
          emptyEl.classList.remove("hidden");
          tableEl.classList.add("hidden");
          pillEl.classList.add("hidden");
          return;
        }

        if (!report) {
          emptyEl.textContent = I18N.noDiagnostics;
          emptyEl.classList.remove("hidden");
          tableEl.classList.add("hidden");
          pillEl.classList.add("hidden");
          return;
        }

        const checks = [];
        if (report.localProbe) {
          const lp = report.localProbe;
          const isDirect = Boolean(lp.localProxy && lp.localProxy.type === "direct");
          const ep = isDirect
            ? I18N.directEndpoint
            : lp.localProxy
              ? lp.localProxy.type + "://" + lp.localProxy.host + ":" + lp.localProxy.port
              : "-";
          checks.push({
            label: I18N.ovLocalTitle,
            status: lp.ok ? "pass" : "fail",
            detail: isDirect
              ? I18N.diagLocalDirect
              : lp.ok
                ? ep + " (" + I18N.reachable + (lp.latencyMs !== null ? ", " + lp.latencyMs + "ms" : "") + ")"
                : ep + " (" + I18N.unreachable + (lp.error ? ": " + lp.error : "") + ")",
          });
        }
        if (report.remoteDiagnostics && Array.isArray(report.remoteDiagnostics.checks)) {
          for (const item of report.remoteDiagnostics.checks) {
            checks.push(item);
          }
        }

        const s = report.summary || { passed: 0, warnings: 0, failed: 0 };
        pillEl.textContent = fmt(I18N.diagSummaryTpl, s);
        pillEl.className =
          "pill " + (s.failed > 0 ? "pill-fail" : s.warnings > 0 ? "pill-warn" : "pill-pass");

        while (bodyEl.firstChild) {
          bodyEl.removeChild(bodyEl.firstChild);
        }

        for (const item of checks) {
          const tr = document.createElement("tr");

          const tdLabel = document.createElement("td");
          tdLabel.textContent = item.label || item.id || "-";
          tr.appendChild(tdLabel);

          const tdStatus = document.createElement("td");
          const badge = document.createElement("span");
          const st = item.status || "skip";
          badge.className =
            "pill " +
            (st === "pass"
              ? "pill-pass"
              : st === "warn"
                ? "pill-warn"
                : st === "fail"
                  ? "pill-fail"
                  : "pill-neutral");
          badge.textContent = st.toUpperCase();
          tdStatus.appendChild(badge);
          tr.appendChild(tdStatus);

          const tdDetail = document.createElement("td");
          tdDetail.className = "diag-detail mono";
          tdDetail.textContent = item.detail || "-";
          tr.appendChild(tdDetail);

          bodyEl.appendChild(tr);
        }

        if (checks.length > 0) {
          emptyEl.classList.add("hidden");
          tableEl.classList.remove("hidden");
        } else {
          emptyEl.textContent = I18N.noDiagnostics;
          emptyEl.classList.remove("hidden");
          tableEl.classList.add("hidden");
        }
      }

      function render(state) {
        const rs = state.remoteStatus;
        const cfg = state.runtimeConfig || {};
        const ls = state.localStatus;
        const lp = state.localProbe;

        const tunnelState = state.disabled ? "disconnected" : (rs ? rs.tunnelState : "disconnected");
        const rtt = rs && rs.tunnelRttMs !== null && rs.tunnelRttMs !== undefined ? rs.tunnelRttMs : null;
        const routingMode = (rs && rs.routingMode) || cfg.routingMode || "auto";
        const classifierMode = (rs && rs.classifierMode) || (routingMode === "domain" ? "domain-manual" : "proc");
        const isDomainManual = classifierMode === "domain-manual" || routingMode === "domain";
        const isDomainFallback = classifierMode === "domain-fallback" && !isDomainManual;
        const effectiveDomain = isDomainManual || isDomainFallback;
        const proxyAgentCmd = rs ? Boolean(rs.proxyAgentTerminal) : Boolean(cfg.proxyAgentTerminal);
        const connectedWindows = rs ? rs.connectedWindows : 0;
        const activeLocalProxy = (ls && ls.localProxy) || (lp && lp.localProxy) || null;
        const isDirectLocal = Boolean(activeLocalProxy && activeLocalProxy.type === "direct");
        const localDown = Boolean(!isDirectLocal && lp && !lp.ok);

        const isProxyConflict = state.conflictReason === "useLocalProxyConfiguration";
        $("conflict-banner").classList.toggle("hidden", state.disabled || !isProxyConflict);

        // Header status pill
        const headerPill = $("header-pill");
        const headerPillText = $("header-pill-text");
        if (state.disabled) {
          headerPill.className = "pill pill-neutral";
          headerPillText.textContent = I18N.stateDisabled;
        } else if (isProxyConflict) {
          headerPill.className = "pill pill-warn";
          headerPillText.textContent = I18N.stateProxyConflict;
        } else if (localDown) {
          headerPill.className = "pill pill-fail";
          headerPillText.textContent = I18N.stateLocalDown;
        } else if (tunnelState === "connected") {
          headerPill.className = "pill pill-pass";
          headerPillText.textContent = rtt !== null ? I18N.stateConnected + " · " + rtt + " ms" : I18N.stateConnected;
        } else if (tunnelState === "connecting") {
          headerPill.className = "pill pill-warn";
          headerPillText.textContent = I18N.stateConnecting;
        } else if (tunnelState === "reconnecting") {
          headerPill.className = "pill pill-warn";
          headerPillText.textContent = I18N.stateReconnecting;
        } else {
          headerPill.className = "pill pill-fail";
          headerPillText.textContent = I18N.stateDisconnected;
        }

        // Multi-window badge ONLY when connectedWindows > 1
        const multiBadge = $("multi-win-badge");
        if (connectedWindows > 1) {
          multiBadge.classList.remove("hidden");
          const roleText = state.role === "standby" ? I18N.roleStandby : I18N.roleLeader;
          $("multi-win-text").textContent = fmt(I18N.multiWinTpl, {
            role: roleText,
            count: connectedWindows,
          });
        } else {
          multiBadge.classList.add("hidden");
        }

        // Header meta row (NO log file path here!)
        $("meta-pid").textContent = rs ? "Daemon PID " + rs.pid : "Daemon PID -";
        $("meta-classifier").textContent = isDomainManual
          ? I18N.metaDomainManual
          : isDomainFallback
            ? I18N.metaDomainFallback
            : I18N.metaProc;
        $("meta-windows").textContent = fmt(I18N.windowsCountTpl, {
          count: Math.max(connectedWindows, rs ? 1 : 0),
        });

        // Overview tile 1: Reverse Tunnel
        const ovTunnelPill = $("ov-tunnel-pill");
        if (state.disabled) {
          ovTunnelPill.className = "pill pill-neutral";
          ovTunnelPill.textContent = I18N.stateDisabled;
        } else if (tunnelState === "connected") {
          ovTunnelPill.className = "pill pill-pass";
          ovTunnelPill.textContent = I18N.stateNormal;
        } else if (tunnelState === "connecting" || tunnelState === "reconnecting") {
          ovTunnelPill.className = "pill pill-warn";
          ovTunnelPill.textContent = tunnelState === "connecting" ? I18N.stateConnecting : I18N.stateReconnecting;
        } else {
          ovTunnelPill.className = "pill pill-fail";
          ovTunnelPill.textContent = I18N.stateDisconnected;
        }
        $("ov-tunnel-rtt").textContent = rtt !== null ? rtt + " ms RTT" : "-";
        const tunnelPort = (rs && rs.tunnelPort) || cfg.tunnelPort || DEFAULTS.tunnelPort;
        $("ov-tunnel-addr").textContent = "127.0.0.1:" + tunnelPort;
        $("ov-boot-queue").textContent =
          I18N.ovBootQueuePrefix + ": " + String(rs ? rs.queuedBootRequests : 0);

        // Overview tile 2: Local Upstream Proxy
        const ovLocalPill = $("ov-local-pill");
        if (isDirectLocal) {
          ovLocalPill.className = "pill pill-pass";
          ovLocalPill.textContent = I18N.directReady;
        } else if (lp) {
          if (lp.ok) {
            ovLocalPill.className = "pill pill-pass";
            ovLocalPill.textContent =
              lp.latencyMs !== null ? I18N.reachable + " · " + lp.latencyMs + " ms" : I18N.reachable;
          } else {
            ovLocalPill.className = "pill pill-fail";
            ovLocalPill.textContent = I18N.unreachable;
          }
        } else {
          ovLocalPill.className = "pill pill-neutral";
          ovLocalPill.textContent = I18N.unknown;
        }
        $("ov-local-val").textContent = isDirectLocal
          ? I18N.directEndpoint
          : activeLocalProxy
            ? activeLocalProxy.type + "://" + activeLocalProxy.host + ":" + activeLocalProxy.port
            : I18N.unknown;
        $("ov-local-sub").textContent = ls ? I18N.ovWorkerRunning : I18N.ovWorkerUnknown;
        $("btn-probe").classList.toggle("hidden", isDirectLocal);

        // Overview tile 3: Remote Proxy & Classifier
        const proxyPort = (rs && rs.proxyPort) || cfg.remoteProxyPort || DEFAULTS.remoteProxyPort;
        $("ov-remote-addr").textContent = "127.0.0.1:" + proxyPort;
        const ovProcPill = $("ov-proc-pill");
        const ovProcSub = $("ov-proc-sub");
        if (isDomainManual) {
          ovProcPill.className = "pill pill-neutral";
          ovProcPill.textContent = I18N.pillDomainManual;
          ovProcSub.textContent = I18N.procSubDomainManual;
        } else if (isDomainFallback) {
          ovProcPill.className = "pill pill-warn";
          ovProcPill.textContent = I18N.pillDomainFallback;
          ovProcSub.textContent = I18N.procSubDomainFallback;
        } else {
          ovProcPill.className = "pill pill-pass";
          ovProcPill.textContent = I18N.pillProcActive;
          const coreCount = rs && typeof rs.trackedCorePidsCount === "number" ? rs.trackedCorePidsCount : 0;
          const hasAgy = Boolean(rs && rs.trackedAgyDetected);
          ovProcSub.textContent = fmt(
            hasAgy ? I18N.procSubTrackedWithAgy : I18N.procSubTrackedNoAgy,
            { count: coreCount },
          );
        }

        // Settings Row 1: Routing Mode
        $("mode-auto").classList.toggle("active", routingMode === "auto");
        $("mode-domain").classList.toggle("active", routingMode === "domain");
        $("routing-mode-hint").textContent = isDomainManual
          ? I18N.hintModeDomain
          : isDomainFallback
            ? I18N.hintModeFallback
            : I18N.hintModeAuto;

        // Settings Row 2: Dynamic Toggle Row
        $("toggle-agent-cmd").checked = proxyAgentCmd;
        const badge = $("agent-cmd-badge");
        if (effectiveDomain) {
          $("lbl-agent-toggle").textContent = I18N.lblGlobalToggle;
          if (proxyAgentCmd) {
            badge.className = "pill pill-pass";
            badge.textContent = I18N.badgeGlobalOn;
            $("desc-agent-cmd").textContent = I18N.descGlobalOn;
          } else {
            badge.className = "pill pill-neutral";
            badge.textContent = I18N.badgeGlobalOff;
            $("desc-agent-cmd").textContent = I18N.descGlobalOff;
          }
          $("lbl-bucket-ide").textContent = I18N.bucketDomainMatched;
          $("lbl-bucket-direct").textContent = I18N.bucketDomainDirect;
          $("lbl-bucket-proxy").textContent = I18N.bucketDomainGlobal;
        } else {
          $("lbl-agent-toggle").textContent = I18N.lblAgentToggle;
          if (proxyAgentCmd) {
            badge.className = "pill pill-pass";
            badge.textContent = I18N.badgeAgentOn;
            $("desc-agent-cmd").textContent = I18N.descAgentOn;
          } else {
            badge.className = "pill pill-neutral";
            badge.textContent = I18N.badgeAgentOff;
            $("desc-agent-cmd").textContent = I18N.descAgentOff;
          }
          $("lbl-bucket-ide").textContent = I18N.bucketProcIde;
          $("lbl-bucket-direct").textContent = I18N.bucketProcDirect;
          $("lbl-bucket-proxy").textContent = I18N.bucketProcProxy;
        }

        // Settings Row 3: Local Upstream Proxy inputs (guarded against clobbering while focused/dirty)
        const localInputIds = ["in-proxy-type", "in-proxy-host", "in-proxy-port"];
        if (activeLocalProxy && !localFormDirty && !isEditingIds(localInputIds)) {
          $("in-proxy-type").value = activeLocalProxy.type || DEFAULTS.localProxyType;
          $("in-proxy-host").value = activeLocalProxy.host || DEFAULTS.localProxyHost;
          $("in-proxy-port").value = String(activeLocalProxy.port || DEFAULTS.localProxyPort);
          syncLocalProxyInputVisibility();
        }

        // Settings Row 4: Remote Log Level
        const logLevel = (rs && rs.logLevel) || cfg.logLevel || "info";
        if (!isEditingIds(["in-log-level"])) {
          $("in-log-level").value = logLevel;
        }

        // Collapsible More Settings summary & inputs (guarded against clobbering)
        const idleMin =
          (rs && rs.config && rs.config.remoteIdleTimeoutMinutes) ||
          cfg.remoteIdleTimeoutMinutes ||
          DEFAULTS.remoteIdleTimeoutMinutes;
        const bootMs =
          (rs && rs.config && rs.config.bootQueueTimeoutMs) ||
          cfg.bootQueueTimeoutMs ||
          DEFAULTS.bootQueueTimeoutMs;
        const autoHttpProxy =
          rs && rs.config && typeof rs.config.autoConfigureHttpProxy === "boolean"
            ? rs.config.autoConfigureHttpProxy
            : cfg.autoConfigureHttpProxy !== false;

        $("more-settings-summary").textContent = fmt(I18N.moreSettingsTpl, {
          proxy: proxyPort,
          tunnel: tunnelPort,
          idle: idleMin,
        });

        const remoteInputIds = ["in-remote-port", "in-tunnel-port", "in-idle-min", "in-boot-ms", "toggle-auto-proxy"];
        if (!remoteFormDirty && !isEditingIds(remoteInputIds)) {
          $("in-remote-port").value = String(proxyPort);
          $("in-tunnel-port").value = String(tunnelPort);
          $("in-idle-min").value = String(idleMin);
          $("in-boot-ms").value = String(bootMs);
          $("toggle-auto-proxy").checked = autoHttpProxy;
        }

        const proxyDomainsCount = Array.isArray(cfg.proxyDomains) ? cfg.proxyDomains.length : 11;
        const directDomainsCount = Array.isArray(cfg.directDomains) ? cfg.directDomains.length : 0;
        $("domains-summary-hint").textContent = fmt(I18N.domainsCountTpl, {
          proxyCount: proxyDomainsCount,
          directCount: directDomainsCount,
        });

        // Traffic table
        setBucket("t-ide", rs && rs.traffic ? rs.traffic.ideAgyProxy : null);
        setBucket("t-td", rs && rs.traffic ? rs.traffic.terminalDirect : null);
        setBucket("t-tp", rs && rs.traffic ? rs.traffic.terminalProxy : null);

        // Diagnostics
        renderDiagnostics(state.diagnostics, Boolean(state.runningDiagnostics));
      }

      // Mark forms dirty and bump monotonic edit revisions when user edits them (L2)
      ["in-proxy-type", "in-proxy-host", "in-proxy-port"].forEach((id) => {
        const markLocalEdited = () => {
          localFormDirty = true;
          localEditRevision += 1;
        };
        $(id).addEventListener("input", markLocalEdited);
        $(id).addEventListener("change", markLocalEdited);
      });
      ["in-remote-port", "in-tunnel-port", "in-idle-min", "in-boot-ms", "toggle-auto-proxy"].forEach((id) => {
        const markRemoteEdited = () => {
          remoteFormDirty = true;
          remoteEditRevision += 1;
        };
        $(id).addEventListener("input", markRemoteEdited);
        $(id).addEventListener("change", markRemoteEdited);
      });

      // Header buttons
      $("btn-refresh").addEventListener("click", () => {
        vscode.postMessage({ type: "refresh" });
        showToast(I18N.toastRefreshed);
      });
      $("btn-reconnect").addEventListener("click", () => {
        vscode.postMessage({ type: "reconnect" });
        showToast(I18N.toastReconnecting);
      });
      $("btn-logs").addEventListener("click", () => vscode.postMessage({ type: "showRemoteLogs" }));
      $("btn-ide-settings").addEventListener("click", () => vscode.postMessage({ type: "openSettings" }));
      $("btn-cleanup").addEventListener("click", () => vscode.postMessage({ type: "disableAndCleanup" }));
      $("btn-resolve-conflict").addEventListener("click", () =>
        vscode.postMessage({ type: "resolveProxyScopeConflict" }),
      );

      // Overview inline probe
      $("btn-probe").addEventListener("click", () => vscode.postMessage({ type: "probeLocalProxy" }));

      // Settings actions
      $("btn-open-all-settings").addEventListener("click", () => vscode.postMessage({ type: "openSettings" }));
      $("mode-auto").addEventListener("click", () => vscode.postMessage({ type: "setRoutingMode", mode: "auto" }));
      $("mode-domain").addEventListener("click", () => vscode.postMessage({ type: "setRoutingMode", mode: "domain" }));
      $("toggle-agent-cmd").addEventListener("change", (e) => {
        vscode.postMessage({ type: "toggleTerminalProxy", enabled: Boolean(e.target.checked) });
      });
      $("in-proxy-type").addEventListener("change", syncLocalProxyInputVisibility);

      $("btn-save-local").addEventListener("click", () => {
        if (pendingLocalSaveId !== null) return;
        const type = $("in-proxy-type").value;
        const rawHost = $("in-proxy-host").value.trim();
        const rawPort = Number($("in-proxy-port").value);
        if (type !== "direct" && (!rawHost || !Number.isInteger(rawPort) || rawPort < 1 || rawPort > 65535)) {
          showToast(I18N.toastInvalidLocal);
          return;
        }
        const host = rawHost || DEFAULTS.localProxyHost;
        const port =
          Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535
            ? rawPort
            : DEFAULTS.localProxyPort;
        // L1 / L2: Capture edit revision and keep localFormDirty intact until host confirms matching saveResult
        const requestId = "local-" + (++saveSeq);
        pendingLocalSaveId = requestId;
        pendingLocalSaveRevision = localEditRevision;
        $("btn-save-local").disabled = true;
        vscode.postMessage({ type: "saveLocalProxy", requestId, config: { type, host, port } });
      });
      $("in-log-level").addEventListener("change", (e) => {
        vscode.postMessage({ type: "setLogLevel", level: e.target.value });
      });
      $("btn-open-remote-log").addEventListener("click", () => vscode.postMessage({ type: "showRemoteLogs" }));
      $("btn-open-local-log").addEventListener("click", () => vscode.postMessage({ type: "showLocalLogs" }));

      $("btn-save-remote").addEventListener("click", () => {
        if (pendingRemoteSaveId !== null) return;
        const remoteProxyPort = Number($("in-remote-port").value);
        const tunnelPort = Number($("in-tunnel-port").value);
        const remoteIdleTimeoutMinutes = Number($("in-idle-min").value);
        const bootQueueTimeoutMs = Number($("in-boot-ms").value);
        const autoConfigureHttpProxy = Boolean($("toggle-auto-proxy").checked);
        if (
          !Number.isInteger(remoteProxyPort) || remoteProxyPort < 1024 || remoteProxyPort > 65535 ||
          !Number.isInteger(tunnelPort) || tunnelPort < 1024 || tunnelPort > 65535 ||
          !Number.isInteger(remoteIdleTimeoutMinutes) || remoteIdleTimeoutMinutes < 1 || remoteIdleTimeoutMinutes > 1440 ||
          !Number.isInteger(bootQueueTimeoutMs) || bootQueueTimeoutMs < 1000 || bootQueueTimeoutMs > 60000
        ) {
          showToast(I18N.toastInvalidRemote);
          return;
        }
        // L2: Reject identical proxy and tunnel ports before saving
        if (remoteProxyPort === tunnelPort) {
          showToast(I18N.toastSamePorts);
          return;
        }
        // L1 / L2: Capture edit revision and keep remoteFormDirty intact until host confirms matching saveResult
        const requestId = "remote-" + (++saveSeq);
        pendingRemoteSaveId = requestId;
        pendingRemoteSaveRevision = remoteEditRevision;
        $("btn-save-remote").disabled = true;
        vscode.postMessage({
          type: "saveRemoteSettings",
          requestId,
          settings: {
            remoteProxyPort,
            tunnelPort,
            remoteIdleTimeoutMinutes,
            bootQueueTimeoutMs,
            autoConfigureHttpProxy,
          },
        });
      });

      $("btn-open-domains-settings").addEventListener("click", () => {
        vscode.postMessage({ type: "openSettings", query: "antigravityTether.Domains" });
      });

      // Diagnostics actions
      $("btn-run-diag").addEventListener("click", () => vscode.postMessage({ type: "runDiagnostics" }));
      $("btn-copy-diag").addEventListener("click", () => vscode.postMessage({ type: "copyReport" }));

      window.addEventListener("message", (event) => {
        const msg = event.data;
        if (!msg) return;
        if (msg.type === "state" && msg.payload) {
          render(msg.payload);
        } else if (msg.type === "toast" && typeof msg.message === "string") {
          showToast(msg.message);
        } else if (msg.type === "saveResult") {
          if (
            msg.target === "local" &&
            pendingLocalSaveId !== null &&
            msg.requestId === pendingLocalSaveId
          ) {
            const submittedRevision = pendingLocalSaveRevision;
            pendingLocalSaveId = null;
            pendingLocalSaveRevision = null;
            $("btn-save-local").disabled = false;
            if (msg.ok && localEditRevision === submittedRevision) {
              localFormDirty = false;
            }
            if (typeof msg.message === "string" && msg.message.length > 0) {
              showToast(msg.message);
            }
          } else if (
            msg.target === "remote" &&
            pendingRemoteSaveId !== null &&
            msg.requestId === pendingRemoteSaveId
          ) {
            const submittedRevision = pendingRemoteSaveRevision;
            pendingRemoteSaveId = null;
            pendingRemoteSaveRevision = null;
            $("btn-save-remote").disabled = false;
            if (msg.ok && remoteEditRevision === submittedRevision) {
              remoteFormDirty = false;
            }
            if (typeof msg.message === "string" && msg.message.length > 0) {
              showToast(msg.message);
            }
          }
        }
      });

      vscode.postMessage({ type: "ready" });
    })();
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
