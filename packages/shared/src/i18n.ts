export type Locale = "en" | "zh";

const EN_MESSAGES = {
  // Status bar
  "statusBar.connected": "Agy Tether: Connected ({rtt}ms)",
  "statusBar.connectedNoRtt": "Agy Tether: Connected",
  "statusBar.connecting": "Agy Tether: Connecting...",
  "statusBar.reconnecting": "Agy Tether: Reconnecting...",
  "statusBar.disconnected": "Agy Tether: Disconnected",
  "statusBar.standby": "Agy Tether: Standby",
  "statusBar.disabled": "Agy Tether: Disabled",
  "statusBar.proxyConflict": "Agy Tether: proxy conflict",
  "statusBar.localProxyDown": "Agy Tether: local proxy down",
  "statusBar.remoteMissing": "Agy Tether: remote missing",
  "statusBar.modeAgy": "Agy Tether: agy",
  "statusBar.modeAll": "Agy Tether: all",
  "statusBar.modeDomain": "Agy Tether: domain",
  "statusBar.modeAgyRtt": "Agy Tether: agy ({rtt}ms)",
  "statusBar.modeAllRtt": "Agy Tether: all ({rtt}ms)",
  "statusBar.modeDomainRtt": "Agy Tether: domain ({rtt}ms)",
  "statusBar.tooltip":
    "Antigravity Tether — Tunnel: {state}, Proxy Agent Commands: {terminalProxy}. Click for actions.",
  "statusBar.terminalProxyOn": "ON",
  "statusBar.terminalProxyOff": "OFF",

  // Hover menu (icon-less bottom-left hover tooltip actions)
  "hover.openPanel": "Open Control Panel",
  "hover.resolveProxyConflict": "Disable Local Proxy Config & Enable",
  "hover.enableAgentCmd": "Enable Proxy Agent Commands",
  "hover.disableAgentCmd": "Disable Proxy Agent Commands",
  "hover.enableGlobalProxy": "Enable Global Proxy",
  "hover.disableGlobalProxy": "Disable Global Proxy",
  "hover.switchToDomain": "Switch to Domain Mode",
  "hover.switchToAuto": "Switch to Auto Routing (/proc)",
  "hover.runDiagnostics": "Run Full Diagnostics",
  "hover.reconnect": "Reconnect Tunnel",
  "hover.showRemoteLogs": "View Remote Logs",
  "hover.showLocalLogs": "View Local Logs",
  "hover.openSettings": "Open IDE Settings",
  "hover.disableAndCleanup": "Disable & Clean Up",

  // Quick-pick actions
  "quickPick.title": "Antigravity Tether",
  "quickPick.placeholder": "Select an Antigravity Tether action",
  "quickPick.openPanel": "Open Control Panel",
  "quickPick.openPanelDesc": "Inspect tunnel status, live traffic stats, and diagnostics",
  "quickPick.toggleTerminalProxy": "Toggle Proxy Agent Commands",
  "quickPick.toggleTerminalProxyDesc": "Currently {state} (other commands stay direct when OFF)",
  "quickPick.runDiagnostics": "Run Full Diagnostics",
  "quickPick.runDiagnosticsDesc": "Check local proxy, tunnel handshake, remote daemon, and routing",
  "quickPick.reconnect": "Reconnect Tunnel",
  "quickPick.reconnectDesc": "Re-establish reverse binary tunnel and port forwarding",
  "quickPick.configureLocalProxy": "Configure Local Proxy",
  "quickPick.configureLocalProxyDesc": "Set local outbound mode (HTTP / SOCKS5 / Direct) and proxy address",
  "quickPick.disableAndCleanup": "Disable & Clean Up",
  "quickPick.disableAndCleanupDesc": "Stop daemon, clear managed proxy settings, and disconnect tunnel",

  // Panel labels
  "panel.title": "Antigravity Tether",
  "panel.section.overview": "Tunnel Overview",
  "panel.section.traffic": "Traffic Breakdown",
  "panel.section.controls": "Quick Controls",
  "panel.section.diagnostics": "Diagnostics",
  "panel.section.moreSettings": "More Settings",
  "panel.section.advancedDomains": "Advanced Domain Rules",
  "panel.label.tunnelState": "Tunnel State",
  "panel.label.rtt": "Tunnel RTT",
  "panel.label.role": "Window Role",
  "panel.label.classifierMode": "Traffic Classifier",
  "panel.label.routingMode": "Routing Mode",
  "panel.label.localProxy": "Local Proxy",
  "panel.label.remoteProxy": "Remote Proxy Endpoint",
  "panel.label.tunnelPort": "Tunnel Port",
  "panel.label.terminalProxy": "Proxy Agent Commands",
  "panel.label.globalProxy": "Global Proxy",
  "panel.label.proxyDomains": "Proxy Domains",
  "panel.label.directDomains": "Direct Domains",
  "panel.label.logLevel": "Log Level",
  "panel.label.logFile": "Log File",
  "panel.label.ideAgyProxy": "IDE / Agy (Proxied)",
  "panel.label.terminalDirect": "Other Commands (Direct)",
  "panel.label.terminalProxyBucket": "Agent Commands (Proxied)",
  "panel.label.domainMatchedProxy": "Matched Domains (Proxied)",
  "panel.label.domainUnmatchedDirect": "Unmatched Domains (Direct)",
  "panel.label.domainGlobalProxy": "All Traffic (Global Proxy)",
  "panel.label.activeConns": "Active",
  "panel.label.totalConns": "Total",
  "panel.label.bytesUp": "Upload",
  "panel.label.bytesDown": "Download",
  "panel.action.refresh": "Refresh",
  "panel.action.reconnect": "Reconnect",
  "panel.action.runDiagnostics": "Run Diagnostics",
  "panel.action.toggleTerminalProxy": "Toggle Proxy Agent Commands",
  "panel.action.configureLocalProxy": "Configure Local Proxy",
  "panel.action.showRemoteLogs": "View Remote Logs",
  "panel.action.showLocalLogs": "View Local Logs",
  "panel.action.openSettings": "Open IDE Settings",
  "panel.action.disableAndCleanup": "Disable & Clean Up",
  "panel.action.copyReport": "Copy Diagnostics Report",
  "panel.role.leader": "Leader",
  "panel.role.standby": "Standby",
  "panel.routingMode.auto": "Auto (/proc preferred)",
  "panel.routingMode.domain": "Domain Mode",
  "panel.classifier.proc": "Linux /proc PID-Tree",
  "panel.classifier.domainManual": "Domain Mode (Manual)",
  "panel.classifier.domainFallback": "Domain Fallback",

  // Diagnostics labels
  "diag.check.localProxyTcp": "Local Proxy TCP Reachability",
  "diag.check.localProxyHandshake": "Local Proxy Protocol Handshake",
  "diag.check.tunnelConnection": "Reverse Binary Tunnel Connection",
  "diag.check.remoteDaemon": "Remote Tether Daemon (UDS)",
  "diag.check.remoteProxy": "Remote Proxy Listener",
  "diag.check.procClassifier": "Linux /proc Process Classifier",
  "diag.check.proxyScopeConflict": "Remote Proxy Scope (http.useLocalProxyConfiguration)",
  "diag.check.httpProxySetting": "IDE http.proxy Setting",
  "diag.check.httpProxySupport": "IDE http.proxySupport Setting",
  "diag.check.terminalEnv": "Integrated Terminal Proxy Environment",
  "diag.summary": "Diagnostics complete: {passed} passed, {warnings} warnings, {failed} failed.",

  // Notifications & prompts
  "notify.coldStartReload":
    "Antigravity Tether configured the remote proxy for the first time. Reload the window so the Agy language server picks up the new proxy.",
  "notify.action.reloadWindow": "Reload Window",
  "notify.action.dismiss": "Dismiss",
  "notify.missingRemoteExt":
    "Antigravity Tether (Remote) is not active on the SSH host. Install ericwanar.antigravity-tether-remote on the remote host to enable tunneling.",
  "notify.missingLocalExt":
    "Antigravity Tether (Local) is not responding on your local machine. Ensure ericwanar.antigravity-tether-local is installed locally.",
  "notify.staleTunnelFallback":
    "Antigravity Tether failed to re-establish the reverse tunnel on port {port}. Stop forwarding port {port} in the Ports view, then click Reconnect.",
  "notify.action.openPortsView": "Open Ports View",
  "notify.action.reconnect": "Reconnect",
  "notify.proxyScopeConflict":
    "Antigravity Tether paused because \"http.useLocalProxyConfiguration\" is enabled in this remote window (writing http.proxy would overwrite your local IDE settings). Disable it for this remote host to enable Tether.",
  "notify.action.disableLocalProxyConfig": "Disable Local Proxy Config & Enable",
  "notify.ideVersionTooOld":
    "Antigravity IDE {current} is older than the recommended minimum {minRequired}. Some Tether features may not work as expected.",
  "notify.localProxyUnreachable":
    "Local proxy {endpoint} is unreachable ({error}). Check that your local proxy is running.",
  "notify.tunnelConnected": "Antigravity Tether tunnel connected (RTT: {rtt}ms).",
  "notify.tunnelDisconnected": "Antigravity Tether tunnel disconnected: {reason}",
  "notify.confirmCleanup":
    "Disable Antigravity Tether, stop the remote daemon, and remove managed proxy settings?",
  "notify.action.confirmCleanup": "Disable & Clean Up",
  "notify.cleanupComplete":
    "Antigravity Tether has been disabled and all managed proxy settings were cleaned up.",
  "localProxy.directLabel": "Direct (System Network)",
  "notify.configUpdated": "Local proxy updated to {endpoint}.",
  "notify.configUpdatedDirect": "Local outbound mode updated to Direct (system network stack).",
  "notify.reportCopied": "Diagnostics report copied to clipboard.",
} as const;

export type I18nKey = keyof typeof EN_MESSAGES;

const ZH_MESSAGES: Record<I18nKey, string> = {
  // Status bar
  "statusBar.connected": "Agy Tether: 已连接 ({rtt}ms)",
  "statusBar.connectedNoRtt": "Agy Tether: 已连接",
  "statusBar.connecting": "Agy Tether: 连接中...",
  "statusBar.reconnecting": "Agy Tether: 重连中...",
  "statusBar.disconnected": "Agy Tether: 未连接",
  "statusBar.standby": "Agy Tether: 待机",
  "statusBar.disabled": "Agy Tether: 已停用",
  "statusBar.proxyConflict": "Agy Tether: 代理配置冲突",
  "statusBar.localProxyDown": "Agy Tether: 本地代理不可用",
  "statusBar.remoteMissing": "Agy Tether: 远端未安装",
  "statusBar.modeAgy": "Agy Tether: agy",
  "statusBar.modeAll": "Agy Tether: all",
  "statusBar.modeDomain": "Agy Tether: domain",
  "statusBar.modeAgyRtt": "Agy Tether: agy ({rtt}ms)",
  "statusBar.modeAllRtt": "Agy Tether: all ({rtt}ms)",
  "statusBar.modeDomainRtt": "Agy Tether: domain ({rtt}ms)",
  "statusBar.tooltip": "Antigravity Tether — 隧道：{state}，代理 Agent 执行的命令：{terminalProxy}。点击打开操作菜单。",
  "statusBar.terminalProxyOn": "开启",
  "statusBar.terminalProxyOff": "关闭",

  // Hover menu (icon-less bottom-left hover tooltip actions)
  "hover.openPanel": "打开控制面板",
  "hover.resolveProxyConflict": "关闭本地代理配置并启用",
  "hover.enableAgentCmd": "开启代理 Agent 执行的命令",
  "hover.disableAgentCmd": "关闭代理 Agent 执行的命令",
  "hover.enableGlobalProxy": "开启全局代理",
  "hover.disableGlobalProxy": "关闭全局代理",
  "hover.switchToDomain": "切换到域名模式",
  "hover.switchToAuto": "切回自动分流（优先 /proc）",
  "hover.runDiagnostics": "运行完整诊断",
  "hover.reconnect": "重连隧道",
  "hover.showRemoteLogs": "查看远端日志",
  "hover.showLocalLogs": "查看本地日志",
  "hover.openSettings": "打开 IDE 设置",
  "hover.disableAndCleanup": "停用并清理",

  // Quick-pick actions
  "quickPick.title": "Antigravity Tether",
  "quickPick.placeholder": "选择 Antigravity Tether 操作",
  "quickPick.openPanel": "打开控制面板",
  "quickPick.openPanelDesc": "查看隧道状态、实时流量统计与诊断结果",
  "quickPick.toggleTerminalProxy": "切换代理 Agent 执行的命令",
  "quickPick.toggleTerminalProxyDesc": "当前状态：{state}（关闭时其他命令保持直连）",
  "quickPick.runDiagnostics": "运行完整诊断",
  "quickPick.runDiagnosticsDesc": "检测本地代理、隧道握手、远端守护进程与分流策略",
  "quickPick.reconnect": "重连隧道",
  "quickPick.reconnectDesc": "重新建立反向二进制隧道与端口转发",
  "quickPick.configureLocalProxy": "配置本地代理",
  "quickPick.configureLocalProxyDesc": "设置本地出口模式（HTTP / SOCKS5 / 直连）与代理地址",
  "quickPick.disableAndCleanup": "停用并清理",
  "quickPick.disableAndCleanupDesc": "停止守护进程、清除托管代理配置并断开隧道",

  // Panel labels
  "panel.title": "Antigravity Tether",
  "panel.section.overview": "隧道概览",
  "panel.section.traffic": "流量分流统计",
  "panel.section.controls": "快捷控制",
  "panel.section.diagnostics": "诊断结果",
  "panel.section.moreSettings": "更多设置",
  "panel.section.advancedDomains": "高级域名规则",
  "panel.label.tunnelState": "隧道状态",
  "panel.label.rtt": "隧道延迟 (RTT)",
  "panel.label.role": "窗口角色",
  "panel.label.classifierMode": "流量识别模式",
  "panel.label.routingMode": "分流识别模式",
  "panel.label.localProxy": "本地代理",
  "panel.label.remoteProxy": "远端代理监听地址",
  "panel.label.tunnelPort": "隧道端口",
  "panel.label.terminalProxy": "代理 Agent 执行的命令",
  "panel.label.globalProxy": "全局代理",
  "panel.label.proxyDomains": "代理域名",
  "panel.label.directDomains": "直连域名",
  "panel.label.logLevel": "日志级别",
  "panel.label.logFile": "日志文件",
  "panel.label.ideAgyProxy": "IDE / Agy（走代理）",
  "panel.label.terminalDirect": "其他命令（直连）",
  "panel.label.terminalProxyBucket": "Agent 执行的命令（走代理）",
  "panel.label.domainMatchedProxy": "命中域名（走代理）",
  "panel.label.domainUnmatchedDirect": "未命中域名（直连）",
  "panel.label.domainGlobalProxy": "全部流量（全局代理）",
  "panel.label.activeConns": "活跃连接",
  "panel.label.totalConns": "累计连接",
  "panel.label.bytesUp": "上行",
  "panel.label.bytesDown": "下行",
  "panel.action.refresh": "刷新",
  "panel.action.reconnect": "重连",
  "panel.action.runDiagnostics": "运行诊断",
  "panel.action.toggleTerminalProxy": "切换代理 Agent 执行的命令",
  "panel.action.configureLocalProxy": "配置本地代理",
  "panel.action.showRemoteLogs": "查看远端日志",
  "panel.action.showLocalLogs": "查看本地日志",
  "panel.action.openSettings": "打开 IDE 设置",
  "panel.action.disableAndCleanup": "停用并清理",
  "panel.action.copyReport": "复制诊断报告",
  "panel.role.leader": "主控 (Leader)",
  "panel.role.standby": "待机 (Standby)",
  "panel.routingMode.auto": "自动（优先 /proc）",
  "panel.routingMode.domain": "域名模式",
  "panel.classifier.proc": "Linux /proc 进程树",
  "panel.classifier.domainManual": "域名模式（手动）",
  "panel.classifier.domainFallback": "域名回退模式",

  // Diagnostics labels
  "diag.check.localProxyTcp": "本地代理 TCP 连通性",
  "diag.check.localProxyHandshake": "本地代理协议握手",
  "diag.check.tunnelConnection": "反向二进制隧道连接",
  "diag.check.remoteDaemon": "远端 Tether 守护进程 (UDS)",
  "diag.check.remoteProxy": "远端代理监听端口",
  "diag.check.procClassifier": "Linux /proc 进程分类器",
  "diag.check.proxyScopeConflict": "远端代理作用域 (http.useLocalProxyConfiguration)",
  "diag.check.httpProxySetting": "IDE http.proxy 配置",
  "diag.check.httpProxySupport": "IDE http.proxySupport 配置",
  "diag.check.terminalEnv": "集成终端代理环境变量",
  "diag.summary": "诊断完成：{passed} 项通过，{warnings} 项警告，{failed} 项失败。",

  // Notifications & prompts
  "notify.coldStartReload":
    "Antigravity Tether 已首次配置远端代理。请重新加载窗口以使 Agy 语言服务器应用新代理。",
  "notify.action.reloadWindow": "重新加载窗口",
  "notify.action.dismiss": "忽略",
  "notify.missingRemoteExt":
    "SSH 远端主机未启用 Antigravity Tether (Remote)。请在远端安装 ericwanar.antigravity-tether-remote 以启用隧道。",
  "notify.missingLocalExt":
    "本机 Antigravity Tether (Local) 未响应。请确认本机已安装 ericwanar.antigravity-tether-local。",
  "notify.staleTunnelFallback":
    "Antigravity Tether 未能恢复端口 {port} 的反向隧道。请在「端口」视图中停止转发端口 {port}，然后点击重连。",
  "notify.action.openPortsView": "打开端口视图",
  "notify.action.reconnect": "重连",
  "notify.proxyScopeConflict":
    "检测到当前远端窗口启用了「http.useLocalProxyConfiguration」（写入 http.proxy 会覆盖本机 IDE 设置），Antigravity Tether 已安全暂停。关闭该选项即可启用。",
  "notify.action.disableLocalProxyConfig": "关闭本地代理配置并启用",
  "notify.ideVersionTooOld":
    "当前 Antigravity IDE 版本 {current} 低于推荐最低版本 {minRequired}，部分功能可能受限。",
  "notify.localProxyUnreachable":
    "无法连接本地代理 {endpoint}（{error}）。请确认本地代理已启动。",
  "notify.tunnelConnected": "Antigravity Tether 隧道已连接（延迟：{rtt}ms）。",
  "notify.tunnelDisconnected": "Antigravity Tether 隧道已断开：{reason}",
  "notify.confirmCleanup": "确认停用 Antigravity Tether、停止远端守护进程并清除托管的代理配置吗？",
  "notify.action.confirmCleanup": "停用并清理",
  "notify.cleanupComplete": "已停用 Antigravity Tether 并清理所有托管代理配置。",
  "localProxy.directLabel": "直连（系统网络栈）",
  "notify.configUpdated": "本地代理已更新为 {endpoint}。",
  "notify.configUpdatedDirect": "本地出口已切换为直连（系统网络栈）。",
  "notify.reportCopied": "诊断报告已复制到剪贴板。",
};

export const MESSAGES: Record<Locale, Record<I18nKey, string>> = {
  en: EN_MESSAGES,
  zh: ZH_MESSAGES,
};

export function resolveLocale(language?: string): Locale {
  if (language && language.trim().toLowerCase().startsWith("zh")) {
    return "zh";
  }
  return "en";
}

export function t(
  locale: string | undefined,
  key: I18nKey,
  params?: Record<string, string | number>,
): string {
  const resolved = resolveLocale(locale);
  const template = MESSAGES[resolved][key] ?? MESSAGES.en[key];
  if (!params) {
    return template;
  }
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, name: string) => {
    const val = params[name];
    return val !== undefined ? String(val) : match;
  });
}
