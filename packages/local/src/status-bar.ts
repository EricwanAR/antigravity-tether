import * as vscode from "vscode";
import {
  CMD_DISABLE_AND_CLEANUP,
  CMD_OPEN_PANEL,
  CMD_RECONNECT,
  CMD_RESOLVE_PROXY_SCOPE_CONFLICT,
  CMD_RUN_DIAGNOSTICS,
  CMD_SHOW_LOCAL_LOGS,
  CMD_SHOW_REMOTE_LOGS,
  CMD_TOGGLE_PROXY_AGENT_TERMINAL,
  CMD_TOGGLE_ROUTING_MODE,
  REMOTE_EXTENSION_ID,
  STATUS_BAR_ITEM_ID,
  STATUS_BAR_ITEM_NAME,
  resolveLocale,
  t,
} from "@antigravity-tether/shared";
import type {
  LocalProxyConfig,
  LocalWorkerStatus,
  RemoteStateNotification,
  TunnelState,
} from "@antigravity-tether/shared";

export const CMD_LOCAL_STATUS = "antigravityTether.localStatus" as const;
export const CMD_LOCAL_STATUS_BAR_CLICK = "antigravityTether.internal.local.statusBarClick" as const;
export const CMD_LOCAL_OPEN_SETTINGS = "antigravityTether.internal.local.openSettings" as const;

export const HOVER_TRUSTED_COMMANDS: readonly string[] = [
  CMD_RESOLVE_PROXY_SCOPE_CONFLICT,
  CMD_OPEN_PANEL,
  CMD_TOGGLE_PROXY_AGENT_TERMINAL,
  CMD_TOGGLE_ROUTING_MODE,
  CMD_RUN_DIAGNOSTICS,
  CMD_RECONNECT,
  CMD_SHOW_REMOTE_LOGS,
  CMD_SHOW_LOCAL_LOGS,
  CMD_LOCAL_OPEN_SETTINGS,
  CMD_DISABLE_AND_CLEANUP,
  CMD_LOCAL_STATUS,
];

export interface StatusBarRenderState {
  visible: boolean;
  text: string;
  tooltipMarkdown: string;
  isWarning: boolean;
}

export interface HoverMarkdownInput {
  lang: string;
  localProxy: LocalProxyConfig;
  localProxyReachable: boolean | null;
  remoteMissing: boolean;
  remoteState: RemoteStateNotification | null;
  effectiveTunnelState: TunnelState;
  effectiveRtt: number | null;
  isDomainMode: boolean;
  isAll: boolean;
  remoteActive: boolean;
}

export interface StatusBarUpdateInput {
  remoteContacted: boolean;
  remoteMissing: boolean;
  remoteState: RemoteStateNotification | null;
  localProxyReachable: boolean | null;
  workerStatus: LocalWorkerStatus | null;
  localProxy: LocalProxyConfig;
}

export function mergeRemoteStateNotification(
  prev: RemoteStateNotification | null,
  rawState: Partial<RemoteStateNotification>,
): RemoteStateNotification {
  return {
    windowId: rawState.windowId ?? prev?.windowId,
    role: rawState.role !== undefined ? rawState.role : (prev?.role ?? null),
    tunnelState: rawState.tunnelState ?? prev?.tunnelState ?? "disconnected",
    tunnelRttMs:
      rawState.tunnelRttMs !== undefined
        ? rawState.tunnelRttMs
        : (prev?.tunnelRttMs ?? null),
    proxyAgentTerminal:
      typeof rawState.proxyAgentTerminal === "boolean"
        ? rawState.proxyAgentTerminal
        : (prev?.proxyAgentTerminal ?? false),
    routingMode: rawState.routingMode ?? prev?.routingMode,
    classifierMode: rawState.classifierMode ?? prev?.classifierMode,
    logLevel: rawState.logLevel ?? prev?.logLevel,
    remoteProxyPort: rawState.remoteProxyPort ?? prev?.remoteProxyPort,
    tunnelPort: rawState.tunnelPort ?? prev?.tunnelPort,
    disabled:
      typeof rawState.disabled === "boolean"
        ? rawState.disabled
        : (prev?.disabled ?? false),
    conflictReason:
      rawState.conflictReason !== undefined
        ? rawState.conflictReason
        : (prev?.conflictReason ?? null),
  };
}

export function buildHoverMarkdown(input: HoverMarkdownInput): string {
  const {
    lang,
    localProxy: proxy,
    localProxyReachable,
    remoteMissing,
    remoteState,
    effectiveTunnelState,
    effectiveRtt,
    isDomainMode,
    isAll,
    remoteActive,
  } = input;

  const isZh = resolveLocale(lang) === "zh";
  const isDirectProxy = proxy.type === "direct";
  const proxyEndpoint = isDirectProxy
    ? t(lang, "localProxy.directLabel")
    : `${proxy.type}://${proxy.host}:${proxy.port}`;

  const hasProxyConflict =
    !remoteState?.disabled && remoteState?.conflictReason === "useLocalProxyConfiguration";

  let stateSummary: string;
  if (remoteState?.disabled) {
    stateSummary = isZh ? "已停用" : "Disabled";
  } else if (hasProxyConflict) {
    stateSummary = isZh ? "代理配置冲突" : "Proxy conflict";
  } else if (!isDirectProxy && localProxyReachable === false) {
    stateSummary = isZh ? "本地代理不可用" : "Local proxy down";
  } else if (remoteMissing) {
    stateSummary = isZh ? "远端未安装" : "Remote missing";
  } else if (remoteState?.role === "standby" && remoteState.tunnelState === "connected") {
    stateSummary = isZh ? "待机" : "Standby";
  } else if (effectiveTunnelState === "connected") {
    const base = isZh ? "已连接" : "Connected";
    stateSummary = effectiveRtt !== null ? `${base} (${effectiveRtt}ms)` : base;
  } else if (effectiveTunnelState === "reconnecting") {
    stateSummary = isZh ? "重连中..." : "Reconnecting...";
  } else if (effectiveTunnelState === "connecting") {
    stateSummary = isZh ? "连接中..." : "Connecting...";
  } else {
    stateSummary = isZh ? "未连接" : "Disconnected";
  }

  let modeLabel: string;
  if (remoteState?.classifierMode === "domain-fallback") {
    modeLabel = isZh ? "域名降级" : "Domain fallback";
  } else if (isDomainMode) {
    modeLabel = t(lang, "panel.routingMode.domain");
  } else {
    modeLabel = "/proc";
  }

  const lines: string[] = [
    `**Antigravity Tether** — ${stateSummary}  `,
    `${proxyEndpoint} · ${modeLabel}`,
    "",
    "---",
    "",
  ];

  if (remoteActive && !remoteMissing) {
    const toggleLabel = isDomainMode
      ? t(lang, isAll ? "hover.disableGlobalProxy" : "hover.enableGlobalProxy")
      : t(lang, isAll ? "hover.disableAgentCmd" : "hover.enableAgentCmd");
    const routingLabel =
      remoteState?.routingMode === "domain"
        ? t(lang, "hover.switchToAuto")
        : t(lang, "hover.switchToDomain");

    if (hasProxyConflict) {
      lines.push(
        `[${t(lang, "hover.resolveProxyConflict")}](command:${CMD_RESOLVE_PROXY_SCOPE_CONFLICT})  `,
      );
    }

    lines.push(
      `[${t(lang, "hover.openPanel")}](command:${CMD_OPEN_PANEL})  `,
      `[${toggleLabel}](command:${CMD_TOGGLE_PROXY_AGENT_TERMINAL})  `,
      `[${routingLabel}](command:${CMD_TOGGLE_ROUTING_MODE})  `,
      `[${t(lang, "hover.runDiagnostics")}](command:${CMD_RUN_DIAGNOSTICS})  `,
      `[${t(lang, "hover.reconnect")}](command:${CMD_RECONNECT})`,
      "",
      "---",
      "",
      `[${t(lang, "hover.showRemoteLogs")}](command:${CMD_SHOW_REMOTE_LOGS})  `,
      `[${t(lang, "hover.openSettings")}](command:${CMD_LOCAL_OPEN_SETTINGS})`,
      "",
      "---",
      "",
      `[${t(lang, "hover.disableAndCleanup")}](command:${CMD_DISABLE_AND_CLEANUP})`,
    );
  } else {
    const localPanelLabel = isZh ? "打开本地状态面板" : "Open Local Status Panel";
    lines.push(
      `[${localPanelLabel}](command:${CMD_LOCAL_STATUS})  `,
      `[${t(lang, "hover.showLocalLogs")}](command:${CMD_SHOW_LOCAL_LOGS})  `,
      `[${t(lang, "hover.openSettings")}](command:${CMD_LOCAL_OPEN_SETTINGS})`,
    );
  }

  return lines.join("\n");
}

export class LocalStatusBarController implements vscode.Disposable {
  private readonly statusBar: vscode.StatusBarItem;
  private lastRender: StatusBarRenderState | null = null;

  constructor() {
    // Single unified bottom-left status bar owned by the Local UI Extension Host
    const statusBar = vscode.window.createStatusBarItem(
      STATUS_BAR_ITEM_ID,
      vscode.StatusBarAlignment.Left,
      100,
    );
    statusBar.name = STATUS_BAR_ITEM_NAME;
    statusBar.command = CMD_LOCAL_STATUS_BAR_CLICK;
    this.statusBar = statusBar;
  }

  update(input: StatusBarUpdateInput): void {
    const {
      remoteContacted,
      remoteMissing,
      remoteState,
      localProxyReachable,
      workerStatus,
      localProxy,
    } = input;

    const visible = Boolean(vscode.env.remoteName) || remoteContacted;
    const lang = vscode.env.language;
    const effectiveTunnelState: TunnelState =
      remoteState?.tunnelState ?? workerStatus?.state ?? "disconnected";
    const effectiveRtt: number | null =
      remoteState?.tunnelRttMs ?? workerStatus?.rttMs ?? null;
    const isAll = Boolean(remoteState?.proxyAgentTerminal);
    const isDomainMode =
      remoteState?.classifierMode === "domain-manual" ||
      remoteState?.classifierMode === "domain-fallback" ||
      remoteState?.routingMode === "domain";
    const remoteActive =
      remoteContacted || vscode.extensions.getExtension(REMOTE_EXTENSION_ID) !== undefined;
    const isDirectProxy = localProxy.type === "direct";
    const hasProxyConflict =
      !remoteState?.disabled && remoteState?.conflictReason === "useLocalProxyConfiguration";

    let text: string;
    let isWarning = false;

    if (remoteState?.disabled) {
      text = `$(circle-slash) ${t(lang, "statusBar.disabled")}`;
    } else if (hasProxyConflict) {
      text = `$(warning) ${t(lang, "statusBar.proxyConflict")}`;
      isWarning = true;
    } else if (!isDirectProxy && localProxyReachable === false) {
      text = `$(warning) ${t(lang, "statusBar.localProxyDown")}`;
      isWarning = true;
    } else if (remoteMissing) {
      text = `$(warning) ${t(lang, "statusBar.remoteMissing")}`;
      isWarning = true;
    } else if (remoteState?.role === "standby" && remoteState.tunnelState === "connected") {
      text = `$(eye) ${t(lang, "statusBar.standby")}`;
    } else if (effectiveTunnelState === "connected") {
      if (isAll) {
        text =
          effectiveRtt !== null
            ? `$(plug) ${t(lang, "statusBar.modeAllRtt", { rtt: effectiveRtt })}`
            : `$(plug) ${t(lang, "statusBar.modeAll")}`;
      } else if (isDomainMode) {
        text =
          effectiveRtt !== null
            ? `$(plug) ${t(lang, "statusBar.modeDomainRtt", { rtt: effectiveRtt })}`
            : `$(plug) ${t(lang, "statusBar.modeDomain")}`;
      } else {
        text =
          effectiveRtt !== null
            ? `$(plug) ${t(lang, "statusBar.modeAgyRtt", { rtt: effectiveRtt })}`
            : `$(plug) ${t(lang, "statusBar.modeAgy")}`;
      }
    } else if (effectiveTunnelState === "reconnecting") {
      text = `$(sync~spin) ${t(lang, "statusBar.reconnecting")}`;
    } else if (effectiveTunnelState === "connecting") {
      text = `$(sync~spin) ${t(lang, "statusBar.connecting")}`;
    } else {
      text = `$(debug-disconnect) ${t(lang, "statusBar.disconnected")}`;
    }

    const tooltipMarkdown = buildHoverMarkdown({
      lang,
      localProxy,
      localProxyReachable,
      remoteMissing,
      remoteState,
      effectiveTunnelState,
      effectiveRtt,
      isDomainMode,
      isAll,
      remoteActive,
    });

    const prev = this.lastRender;
    if (
      prev !== null &&
      prev.visible === visible &&
      prev.text === text &&
      prev.tooltipMarkdown === tooltipMarkdown &&
      prev.isWarning === isWarning
    ) {
      return;
    }

    if (prev === null || prev.text !== text) {
      this.statusBar.text = text;
    }
    if (prev === null || prev.tooltipMarkdown !== tooltipMarkdown) {
      const md = new vscode.MarkdownString(tooltipMarkdown, false);
      md.isTrusted = { enabledCommands: [...HOVER_TRUSTED_COMMANDS] };
      this.statusBar.tooltip = md;
    }
    if (prev === null || prev.isWarning !== isWarning) {
      this.statusBar.backgroundColor = isWarning
        ? new vscode.ThemeColor("statusBarItem.warningBackground")
        : undefined;
    }
    if (prev === null || prev.visible !== visible) {
      if (visible) {
        this.statusBar.show();
      } else {
        this.statusBar.hide();
      }
    }

    this.lastRender = { visible, text, tooltipMarkdown, isWarning };
  }

  dispose(): void {
    this.statusBar.dispose();
  }
}
