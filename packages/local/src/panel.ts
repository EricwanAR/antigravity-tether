import { randomBytes } from "node:crypto";
import * as vscode from "vscode";
import { resolveLocale } from "@antigravity-tether/shared";
import type {
  AntigravityVersionResult,
  LocalProbeResult,
  LocalProxyConfig,
  LocalWorkerStatus,
} from "@antigravity-tether/shared";

export interface LocalStatusPanelSnapshot {
  workerStatus: LocalWorkerStatus | null;
  localProxy: LocalProxyConfig;
  lastProbe: LocalProbeResult | null;
  ideVersion: AntigravityVersionResult;
  remoteName: string | null;
  remoteContacted: boolean;
}

export interface LocalStatusPanelCallbacks {
  getSnapshot: () => Promise<LocalStatusPanelSnapshot>;
  onProbeProxy: () => Promise<LocalProbeResult>;
  onConfigureLocalProxy: () => Promise<void>;
}

export interface LocalStatusPanelController {
  update(snapshot: LocalStatusPanelSnapshot): void;
  reveal(): void;
  dispose(): void;
}

type PanelWebviewMessage =
  | { type: "refresh" }
  | { type: "probe" }
  | { type: "configure" };

interface PanelStrings {
  title: string;
  subtitle: string;
  sectionProxy: string;
  sectionTunnel: string;
  sectionEnv: string;
  labelProxyEndpoint: string;
  labelProxyStatus: string;
  labelProxyLatency: string;
  labelTunnelState: string;
  labelTunnelEndpoint: string;
  labelTunnelRtt: string;
  labelStreams: string;
  labelTraffic: string;
  labelLastError: string;
  labelIdeVersion: string;
  labelHostIde: string;
  labelRemoteStatus: string;
  btnRefresh: string;
  btnProbe: string;
  btnConfigure: string;
  reachable: string;
  unreachable: string;
  directEndpoint: string;
  directReady: string;
  notProbed: string;
  none: string;
  remoteActive: string;
  remoteNotDetected: string;
  localWindowOnly: string;
  versionOk: string;
  versionLow: string;
  versionUnknown: string;
}

function getPanelStrings(language: string): PanelStrings {
  if (resolveLocale(language) === "zh") {
    return {
      title: "Antigravity Tether（本地状态）",
      subtitle: "本地反向隧道工作进程与上游代理状态",
      sectionProxy: "本地上游代理",
      sectionTunnel: "反向二进制隧道",
      sectionEnv: "运行环境",
      labelProxyEndpoint: "代理地址",
      labelProxyStatus: "连通状态",
      labelProxyLatency: "探测延迟",
      labelTunnelState: "隧道状态",
      labelTunnelEndpoint: "隧道端点",
      labelTunnelRtt: "隧道延迟 (RTT)",
      labelStreams: "活跃 / 累计流",
      labelTraffic: "上行 / 下行流量",
      labelLastError: "最近错误",
      labelIdeVersion: "Antigravity IDE 版本",
      labelHostIde: "宿主 IDE",
      labelRemoteStatus: "远端扩展状态",
      btnRefresh: "刷新状态",
      btnProbe: "探测本地代理",
      btnConfigure: "配置本地代理",
      reachable: "可达",
      unreachable: "不可达",
      directEndpoint: "直连（系统网络栈）",
      directReady: "直连就绪（跳过本地代理检测）",
      notProbed: "尚未探测",
      none: "无",
      remoteActive: "已连接远端扩展",
      remoteNotDetected: "未检测到远端扩展",
      localWindowOnly: "本地窗口（非 SSH 远端）",
      versionOk: "满足最低要求",
      versionLow: "低于推荐版本",
      versionUnknown: "未检测到版本",
    };
  }

  return {
    title: "Antigravity Tether (Local Status)",
    subtitle: "Local reverse-tunnel worker and upstream proxy status",
    sectionProxy: "Local Upstream Proxy",
    sectionTunnel: "Reverse Binary Tunnel",
    sectionEnv: "Environment",
    labelProxyEndpoint: "Proxy Endpoint",
    labelProxyStatus: "Reachability",
    labelProxyLatency: "Probe Latency",
    labelTunnelState: "Tunnel State",
    labelTunnelEndpoint: "Tunnel Endpoint",
    labelTunnelRtt: "Tunnel RTT",
    labelStreams: "Active / Total Streams",
    labelTraffic: "Upload / Download",
    labelLastError: "Last Error",
    labelIdeVersion: "Antigravity IDE Version",
    labelHostIde: "Host IDE",
    labelRemoteStatus: "Remote Extension",
    btnRefresh: "Refresh",
    btnProbe: "Probe Local Proxy",
    btnConfigure: "Configure Local Proxy",
    reachable: "Reachable",
    unreachable: "Unreachable",
    directEndpoint: "Direct (System Network)",
    directReady: "Direct Ready (proxy check skipped)",
    notProbed: "Not probed yet",
    none: "None",
    remoteActive: "Connected",
    remoteNotDetected: "Not detected",
    localWindowOnly: "Local window (no SSH remote)",
    versionOk: "OK",
    versionLow: "Below minimum",
    versionUnknown: "Unknown",
  };
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

function renderHtml(
  snapshot: LocalStatusPanelSnapshot,
  strings: PanelStrings,
  nonce: string,
): string {
  const { localProxy, lastProbe, workerStatus, ideVersion, remoteName, remoteContacted } = snapshot;

  const isDirect = localProxy.type === "direct";
  const proxyEndpoint = isDirect
    ? strings.directEndpoint
    : `${localProxy.type}://${localProxy.host}:${localProxy.port}`;
  let proxyBadgeClass = "badge-muted";
  let proxyStatusText = strings.notProbed;
  if (isDirect) {
    proxyBadgeClass = "badge-ok";
    proxyStatusText = strings.directReady;
  } else if (lastProbe) {
    if (lastProbe.ok) {
      proxyBadgeClass = "badge-ok";
      proxyStatusText = strings.reachable;
    } else {
      proxyBadgeClass = "badge-err";
      proxyStatusText = lastProbe.error
        ? `${strings.unreachable} (${lastProbe.error})`
        : strings.unreachable;
    }
  }
  const proxyLatency =
    !isDirect && lastProbe && lastProbe.latencyMs !== null ? `${lastProbe.latencyMs} ms` : "—";

  const tunnelState = workerStatus?.state ?? "disconnected";
  let tunnelBadgeClass = "badge-muted";
  if (tunnelState === "connected") {
    tunnelBadgeClass = "badge-ok";
  } else if (tunnelState === "connecting" || tunnelState === "reconnecting") {
    tunnelBadgeClass = "badge-warn";
  }

  const tunnelEndpoint = workerStatus?.tunnelEndpoint
    ? `${workerStatus.tunnelEndpoint.host}:${workerStatus.tunnelEndpoint.port}`
    : "—";
  const tunnelRtt =
    workerStatus && workerStatus.rttMs !== null ? `${workerStatus.rttMs} ms` : "—";
  const streamsText = workerStatus
    ? `${workerStatus.activeStreams} / ${workerStatus.totalStreams}`
    : "0 / 0";
  const trafficText = workerStatus
    ? `${formatBytes(workerStatus.bytesUp)} / ${formatBytes(workerStatus.bytesDown)}`
    : "0 B / 0 B";
  const lastError = workerStatus?.lastError ?? strings.none;

  const ideVersionLabel = ideVersion.isAntigravityIde
    ? strings.labelIdeVersion
    : strings.labelHostIde;
  let ideVersionText: string;
  if (ideVersion.isAntigravityIde) {
    if (ideVersion.raw) {
      const statusLabel = ideVersion.meetsMinimum
        ? strings.versionOk
        : `${strings.versionLow} (>= ${ideVersion.minRequired})`;
      ideVersionText = `${ideVersion.raw} (${statusLabel})`;
    } else {
      ideVersionText = strings.versionUnknown;
    }
  } else if (ideVersion.hostName && ideVersion.raw) {
    ideVersionText = `${ideVersion.hostName} ${ideVersion.raw}`;
  } else {
    ideVersionText = ideVersion.hostName ?? ideVersion.raw ?? strings.versionUnknown;
  }

  let remoteStatusText: string;
  if (!remoteName) {
    remoteStatusText = strings.localWindowOnly;
  } else if (remoteContacted) {
    remoteStatusText = `${strings.remoteActive} (${remoteName})`;
  } else {
    remoteStatusText = `${strings.remoteNotDetected} (${remoteName})`;
  }

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';" />
  <title>${escapeHtml(strings.title)}</title>
  <style nonce="${nonce}">
    body {
      font-family: var(--vscode-font-family);
      font-size: var(--vscode-font-size);
      color: var(--vscode-foreground);
      background-color: var(--vscode-editor-background);
      margin: 0;
      padding: 20px;
      line-height: 1.5;
    }
    h1 {
      font-size: 1.35em;
      margin: 0 0 4px 0;
    }
    .subtitle {
      color: var(--vscode-descriptionForeground);
      margin: 0 0 18px 0;
    }
    .actions {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      margin-bottom: 18px;
    }
    button {
      background: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
      border: none;
      padding: 6px 12px;
      border-radius: 3px;
      cursor: pointer;
      font-family: inherit;
      font-size: inherit;
    }
    button:hover {
      background: var(--vscode-button-hoverBackground);
    }
    button.secondary {
      background: var(--vscode-button-secondaryBackground);
      color: var(--vscode-button-secondaryForeground);
    }
    button.secondary:hover {
      background: var(--vscode-button-secondaryHoverBackground);
    }
    .card {
      border: 1px solid var(--vscode-panel-border);
      background: var(--vscode-sideBar-background);
      border-radius: 4px;
      padding: 14px 16px;
      margin-bottom: 14px;
    }
    .card h2 {
      font-size: 1.05em;
      margin: 0 0 10px 0;
      border-bottom: 1px solid var(--vscode-panel-border);
      padding-bottom: 6px;
    }
    .grid {
      display: grid;
      grid-template-columns: 180px 1fr;
      row-gap: 6px;
      column-gap: 12px;
      align-items: baseline;
    }
    .label {
      color: var(--vscode-descriptionForeground);
    }
    .value {
      word-break: break-word;
    }
    .mono {
      font-family: var(--vscode-editor-font-family);
    }
    .badge {
      display: inline-block;
      padding: 1px 8px;
      border-radius: 10px;
      font-size: 0.9em;
      font-weight: 600;
    }
    .badge-ok {
      background: var(--vscode-testing-iconPassed, #2e7d32);
      color: #ffffff;
    }
    .badge-warn {
      background: var(--vscode-editorWarning-foreground, #b26a00);
      color: #ffffff;
    }
    .badge-err {
      background: var(--vscode-errorForeground, #c62828);
      color: #ffffff;
    }
    .badge-muted {
      background: var(--vscode-badge-background);
      color: var(--vscode-badge-foreground);
    }
  </style>
</head>
<body>
  <h1>${escapeHtml(strings.title)}</h1>
  <p class="subtitle">${escapeHtml(strings.subtitle)}</p>

  <div class="actions">
    <button id="btn-refresh" type="button">${escapeHtml(strings.btnRefresh)}</button>
    ${isDirect ? "" : `<button id="btn-probe" type="button" class="secondary">${escapeHtml(strings.btnProbe)}</button>`}
    <button id="btn-configure" type="button" class="secondary">${escapeHtml(strings.btnConfigure)}</button>
  </div>

  <div class="card">
    <h2>${escapeHtml(strings.sectionProxy)}</h2>
    <div class="grid">
      <div class="label">${escapeHtml(strings.labelProxyEndpoint)}</div>
      <div class="value mono">${escapeHtml(proxyEndpoint)}</div>
      <div class="label">${escapeHtml(strings.labelProxyStatus)}</div>
      <div class="value"><span class="badge ${proxyBadgeClass}">${escapeHtml(proxyStatusText)}</span></div>
      <div class="label">${escapeHtml(strings.labelProxyLatency)}</div>
      <div class="value mono">${escapeHtml(proxyLatency)}</div>
    </div>
  </div>

  <div class="card">
    <h2>${escapeHtml(strings.sectionTunnel)}</h2>
    <div class="grid">
      <div class="label">${escapeHtml(strings.labelTunnelState)}</div>
      <div class="value"><span class="badge ${tunnelBadgeClass}">${escapeHtml(tunnelState)}</span></div>
      <div class="label">${escapeHtml(strings.labelTunnelEndpoint)}</div>
      <div class="value mono">${escapeHtml(tunnelEndpoint)}</div>
      <div class="label">${escapeHtml(strings.labelTunnelRtt)}</div>
      <div class="value mono">${escapeHtml(tunnelRtt)}</div>
      <div class="label">${escapeHtml(strings.labelStreams)}</div>
      <div class="value mono">${escapeHtml(streamsText)}</div>
      <div class="label">${escapeHtml(strings.labelTraffic)}</div>
      <div class="value mono">${escapeHtml(trafficText)}</div>
      <div class="label">${escapeHtml(strings.labelLastError)}</div>
      <div class="value">${escapeHtml(lastError)}</div>
    </div>
  </div>

  <div class="card">
    <h2>${escapeHtml(strings.sectionEnv)}</h2>
    <div class="grid">
      <div class="label">${escapeHtml(ideVersionLabel)}</div>
      <div class="value mono">${escapeHtml(ideVersionText)}</div>
      <div class="label">${escapeHtml(strings.labelRemoteStatus)}</div>
      <div class="value">${escapeHtml(remoteStatusText)}</div>
    </div>
  </div>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    document.getElementById("btn-refresh")?.addEventListener("click", () => {
      vscode.postMessage({ type: "refresh" });
    });
    document.getElementById("btn-probe")?.addEventListener("click", () => {
      vscode.postMessage({ type: "probe" });
    });
    document.getElementById("btn-configure")?.addEventListener("click", () => {
      vscode.postMessage({ type: "configure" });
    });
  </script>
</body>
</html>`;
}

let activePanel: vscode.WebviewPanel | null = null;
let activeController: LocalStatusPanelController | null = null;

export function showLocalStatusPanel(
  initialSnapshot: LocalStatusPanelSnapshot,
  callbacks: LocalStatusPanelCallbacks,
): LocalStatusPanelController {
  const strings = getPanelStrings(vscode.env.language);

  if (activePanel && activeController) {
    activeController.update(initialSnapshot);
    activeController.reveal();
    return activeController;
  }

  const panel = vscode.window.createWebviewPanel(
    "antigravityTether.localStatus",
    strings.title,
    vscode.ViewColumn.Active,
    {
      enableScripts: true,
      retainContextWhenHidden: false,
    },
  );

  const render = (snapshot: LocalStatusPanelSnapshot): void => {
    const nonce = randomBytes(16).toString("base64");
    panel.webview.html = renderHtml(snapshot, getPanelStrings(vscode.env.language), nonce);
  };

  panel.webview.onDidReceiveMessage((raw: unknown) => {
    if (typeof raw !== "object" || raw === null || !("type" in raw)) {
      return;
    }
    const msg = raw as PanelWebviewMessage;
    if (msg.type === "refresh") {
      void callbacks.getSnapshot().then((snap) => render(snap));
    } else if (msg.type === "probe") {
      void callbacks.onProbeProxy().then(() => callbacks.getSnapshot()).then((snap) => render(snap));
    } else if (msg.type === "configure") {
      void callbacks
        .onConfigureLocalProxy()
        .then(() => callbacks.getSnapshot())
        .then((snap) => render(snap));
    }
  });

  panel.onDidDispose(() => {
    if (activePanel === panel) {
      activePanel = null;
      activeController = null;
    }
  });

  const controller: LocalStatusPanelController = {
    update: (snapshot) => {
      if (activePanel === panel) {
        render(snapshot);
      }
    },
    reveal: () => {
      panel.reveal(vscode.ViewColumn.Active);
    },
    dispose: () => {
      panel.dispose();
    },
  };

  activePanel = panel;
  activeController = controller;
  render(initialSnapshot);
  return controller;
}
