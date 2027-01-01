import { DEFAULT_CONFIG, t } from "@antigravity-tether/shared";

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function buildPanelLabels(locale: "en" | "zh") {
  const isZh = locale === "zh";

  return {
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
}

export type PanelLabels = ReturnType<typeof buildPanelLabels>;

export function buildPanelBodyMarkup(labels: PanelLabels): string {
  return `  <div id="toast" class="toast" role="status" aria-live="polite"></div>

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
  </main>`;
}
