import { randomBytes } from "node:crypto";
import * as vscode from "vscode";
import {
  resolveLocale,
  t,
  type DaemonRole,
  type DaemonStatusSnapshot,
  type FullDiagnosticsReport,
  type LocalProbeResult,
  type LocalWorkerStatus,
} from "@antigravity-tether/shared";

export interface PanelStatePayload {
  locale: "en" | "zh";
  disabled: boolean;
  role: DaemonRole | null;
  windowId: string;
  remoteStatus: DaemonStatusSnapshot | null;
  localStatus: LocalWorkerStatus | null;
  localProbe: LocalProbeResult | null;
  diagnostics: FullDiagnosticsReport | null;
  runningDiagnostics: boolean;
}

export interface PanelHostBridge {
  getState: () => PanelStatePayload;
  onRefresh: () => Promise<void>;
  onToggleTerminalProxy: () => Promise<void>;
  onReconnect: () => Promise<void>;
  onRunDiagnostics: () => Promise<void>;
  onCopyDiagnosticsReport: () => Promise<void>;
  onDisableAndCleanup: () => Promise<void>;
  onDispose?: () => void;
}

export interface TetherPanelController extends vscode.Disposable {
  reveal: () => void;
  postState: (state: PanelStatePayload) => void;
}

interface WebviewActionMessage {
  type:
    | "ready"
    | "refresh"
    | "toggleTerminalProxy"
    | "reconnect"
    | "runDiagnostics"
    | "copyReport"
    | "disableAndCleanup";
}

function isWebviewActionMessage(value: unknown): value is WebviewActionMessage {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const type = (value as Record<string, unknown>)["type"];
  return (
    type === "ready" ||
    type === "refresh" ||
    type === "toggleTerminalProxy" ||
    type === "reconnect" ||
    type === "runDiagnostics" ||
    type === "copyReport" ||
    type === "disableAndCleanup"
  );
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
  const labels = {
    title: t(locale, "panel.title"),
    sectionOverview: t(locale, "panel.section.overview"),
    sectionTraffic: t(locale, "panel.section.traffic"),
    sectionControls: t(locale, "panel.section.controls"),
    sectionDiagnostics: t(locale, "panel.section.diagnostics"),
    tunnelState: t(locale, "panel.label.tunnelState"),
    rtt: t(locale, "panel.label.rtt"),
    role: t(locale, "panel.label.role"),
    classifierMode: t(locale, "panel.label.classifierMode"),
    localProxy: t(locale, "panel.label.localProxy"),
    remoteProxy: t(locale, "panel.label.remoteProxy"),
    tunnelPort: t(locale, "panel.label.tunnelPort"),
    terminalProxy: t(locale, "panel.label.terminalProxy"),
    ideAgyProxy: t(locale, "panel.label.ideAgyProxy"),
    terminalDirect: t(locale, "panel.label.terminalDirect"),
    terminalProxyBucket: t(locale, "panel.label.terminalProxyBucket"),
    activeConns: t(locale, "panel.label.activeConns"),
    totalConns: t(locale, "panel.label.totalConns"),
    bytesUp: t(locale, "panel.label.bytesUp"),
    bytesDown: t(locale, "panel.label.bytesDown"),
    actionRefresh: t(locale, "panel.action.refresh"),
    actionReconnect: t(locale, "panel.action.reconnect"),
    actionRunDiagnostics: t(locale, "panel.action.runDiagnostics"),
    actionToggleTerminalProxy: t(locale, "panel.action.toggleTerminalProxy"),
    actionDisableAndCleanup: t(locale, "panel.action.disableAndCleanup"),
    actionCopyReport: t(locale, "panel.action.copyReport"),
    roleLeader: t(locale, "panel.role.leader"),
    roleStandby: t(locale, "panel.role.standby"),
    classifierProc: t(locale, "panel.classifier.proc"),
    classifierDomainFallback: t(locale, "panel.classifier.domainFallback"),
    on: t(locale, "statusBar.terminalProxyOn"),
    off: t(locale, "statusBar.terminalProxyOff"),
    disabled: locale === "zh" ? "已停用" : "Disabled",
    connected: locale === "zh" ? "已连接" : "Connected",
    connecting: locale === "zh" ? "连接中" : "Connecting",
    reconnecting: locale === "zh" ? "重连中" : "Reconnecting",
    disconnected: locale === "zh" ? "未连接" : "Disconnected",
    unknown: locale === "zh" ? "未知" : "Unknown",
    reachable: locale === "zh" ? "正常" : "Reachable",
    unreachable: locale === "zh" ? "不可达" : "Unreachable",
    windowsLabel: locale === "zh" ? "活跃窗口 / 挂起队列" : "Windows / Boot Queue",
    bucketColumn: locale === "zh" ? "流量类别" : "Traffic Category",
    diagCheckCol: locale === "zh" ? "检测项" : "Check",
    diagStatusCol: locale === "zh" ? "状态" : "Status",
    diagDetailCol: locale === "zh" ? "详情" : "Detail",
    noDiagnostics:
      locale === "zh"
        ? "尚未运行诊断。点击「运行诊断」检查本地代理、反向隧道与进程分流。"
        : 'No diagnostics run yet. Click "Run Diagnostics" to inspect local proxy, tunnel, and routing.',
    runningDiag: locale === "zh" ? "正在运行诊断..." : "Running diagnostics...",
  };

  const clientI18nJson = JSON.stringify(labels).replace(/</g, "\\u003c");

  return `<!DOCTYPE html>
<html lang="${locale === "zh" ? "zh-CN" : "en"}">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';" />
  <title>${escapeHtml(labels.title)}</title>
  <style nonce="${nonce}">
    :root {
      color-scheme: light dark;
    }
    * {
      box-sizing: border-box;
    }
    body {
      margin: 0;
      padding: 20px;
      font-family: var(--vscode-font-family, system-ui, -apple-system, sans-serif);
      font-size: var(--vscode-font-size, 13px);
      color: var(--vscode-foreground);
      background-color: var(--vscode-editor-background);
      line-height: 1.5;
    }
    .container {
      max-width: 960px;
      margin: 0 auto;
      display: flex;
      flex-direction: column;
      gap: 18px;
    }
    header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 12px;
      padding-bottom: 12px;
      border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.25));
    }
    h1 {
      margin: 0;
      font-size: 18px;
      font-weight: 600;
      display: flex;
      align-items: center;
      gap: 10px;
    }
    h2 {
      margin: 0 0 12px 0;
      font-size: 13px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--vscode-descriptionForeground);
    }
    .card {
      background: var(--vscode-editorWidget-background, rgba(128,128,128,0.06));
      border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.2));
      border-radius: 6px;
      padding: 16px;
    }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
      gap: 12px;
    }
    .metric {
      padding: 10px 12px;
      border-radius: 4px;
      background: var(--vscode-editor-background);
      border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.18));
    }
    .metric-label {
      font-size: 11px;
      color: var(--vscode-descriptionForeground);
      margin-bottom: 4px;
    }
    .metric-value {
      font-size: 14px;
      font-weight: 600;
      word-break: break-word;
    }
    .badge {
      display: inline-block;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 600;
      line-height: 1.4;
    }
    .badge-pass {
      background: rgba(46, 160, 67, 0.18);
      color: var(--vscode-testing-iconPassed, #3fb950);
    }
    .badge-warn {
      background: rgba(210, 153, 34, 0.2);
      color: var(--vscode-editorWarning-foreground, #d29922);
    }
    .badge-fail {
      background: rgba(248, 81, 73, 0.18);
      color: var(--vscode-testing-iconFailed, #f85149);
    }
    .badge-neutral {
      background: rgba(128, 128, 128, 0.2);
      color: var(--vscode-descriptionForeground);
    }
    .actions {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
    }
    button {
      cursor: pointer;
      border: 1px solid transparent;
      border-radius: 4px;
      padding: 6px 12px;
      font-family: inherit;
      font-size: 12px;
      font-weight: 500;
      background: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
    }
    button:hover {
      background: var(--vscode-button-hoverBackground);
    }
    button.secondary {
      background: var(--vscode-button-secondaryBackground);
      color: var(--vscode-button-secondaryForeground);
    }
    button.secondary:hover {
      background: var(--vscode-button-secondaryHoverBackground, var(--vscode-button-secondaryBackground));
      opacity: 0.9;
    }
    button.danger {
      background: rgba(248, 81, 73, 0.18);
      color: var(--vscode-testing-iconFailed, #f85149);
      border-color: rgba(248, 81, 73, 0.35);
    }
    button.danger:hover {
      background: rgba(248, 81, 73, 0.28);
    }
    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 12px;
    }
    th, td {
      text-align: left;
      padding: 8px 10px;
      border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.18));
    }
    th {
      color: var(--vscode-descriptionForeground);
      font-weight: 600;
    }
    tr:last-child td {
      border-bottom: none;
    }
    .num {
      text-align: right;
      font-variant-numeric: tabular-nums;
    }
    .muted {
      color: var(--vscode-descriptionForeground);
      font-size: 12px;
    }
    .diag-summary {
      margin-bottom: 10px;
      font-size: 12px;
      color: var(--vscode-descriptionForeground);
    }
  </style>
</head>
<body>
  <div class="container">
    <header>
      <h1>
        <span>${escapeHtml(labels.title)}</span>
        <span id="header-badge" class="badge badge-neutral">${escapeHtml(labels.disconnected)}</span>
      </h1>
      <div class="actions">
        <button id="btn-refresh" class="secondary" type="button">${escapeHtml(labels.actionRefresh)}</button>
        <button id="btn-reconnect" type="button">${escapeHtml(labels.actionReconnect)}</button>
      </div>
    </header>

    <section class="card">
      <h2>${escapeHtml(labels.sectionOverview)}</h2>
      <div class="grid">
        <div class="metric">
          <div class="metric-label">${escapeHtml(labels.tunnelState)}</div>
          <div id="val-tunnel-state" class="metric-value">-</div>
        </div>
        <div class="metric">
          <div class="metric-label">${escapeHtml(labels.rtt)}</div>
          <div id="val-rtt" class="metric-value">-</div>
        </div>
        <div class="metric">
          <div class="metric-label">${escapeHtml(labels.role)}</div>
          <div id="val-role" class="metric-value">-</div>
        </div>
        <div class="metric">
          <div class="metric-label">${escapeHtml(labels.classifierMode)}</div>
          <div id="val-classifier" class="metric-value">-</div>
        </div>
        <div class="metric">
          <div class="metric-label">${escapeHtml(labels.localProxy)}</div>
          <div id="val-local-proxy" class="metric-value">-</div>
        </div>
        <div class="metric">
          <div class="metric-label">${escapeHtml(labels.remoteProxy)}</div>
          <div id="val-remote-proxy" class="metric-value">-</div>
        </div>
        <div class="metric">
          <div class="metric-label">${escapeHtml(labels.terminalProxy)}</div>
          <div id="val-terminal-proxy" class="metric-value">-</div>
        </div>
        <div class="metric">
          <div class="metric-label">${escapeHtml(labels.windowsLabel)}</div>
          <div id="val-windows" class="metric-value">-</div>
        </div>
      </div>
    </section>

    <section class="card">
      <h2>${escapeHtml(labels.sectionControls)}</h2>
      <div class="actions">
        <button id="btn-toggle-terminal" type="button">${escapeHtml(labels.actionToggleTerminalProxy)}</button>
        <button id="btn-run-diag" class="secondary" type="button">${escapeHtml(labels.actionRunDiagnostics)}</button>
        <button id="btn-copy-report" class="secondary" type="button">${escapeHtml(labels.actionCopyReport)}</button>
        <button id="btn-cleanup" class="danger" type="button">${escapeHtml(labels.actionDisableAndCleanup)}</button>
      </div>
    </section>

    <section class="card">
      <h2>${escapeHtml(labels.sectionTraffic)}</h2>
      <table>
        <thead>
          <tr>
            <th>${escapeHtml(labels.bucketColumn)}</th>
            <th class="num">${escapeHtml(labels.activeConns)}</th>
            <th class="num">${escapeHtml(labels.totalConns)}</th>
            <th class="num">${escapeHtml(labels.bytesUp)}</th>
            <th class="num">${escapeHtml(labels.bytesDown)}</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>${escapeHtml(labels.ideAgyProxy)}</td>
            <td id="t-ide-active" class="num">0</td>
            <td id="t-ide-total" class="num">0</td>
            <td id="t-ide-up" class="num">0 B</td>
            <td id="t-ide-down" class="num">0 B</td>
          </tr>
          <tr>
            <td>${escapeHtml(labels.terminalDirect)}</td>
            <td id="t-td-active" class="num">0</td>
            <td id="t-td-total" class="num">0</td>
            <td id="t-td-up" class="num">0 B</td>
            <td id="t-td-down" class="num">0 B</td>
          </tr>
          <tr>
            <td>${escapeHtml(labels.terminalProxyBucket)}</td>
            <td id="t-tp-active" class="num">0</td>
            <td id="t-tp-total" class="num">0</td>
            <td id="t-tp-up" class="num">0 B</td>
            <td id="t-tp-down" class="num">0 B</td>
          </tr>
        </tbody>
      </table>
    </section>

    <section class="card">
      <h2>${escapeHtml(labels.sectionDiagnostics)}</h2>
      <div id="diag-summary" class="diag-summary">${escapeHtml(labels.noDiagnostics)}</div>
      <table id="diag-table" style="display: none;">
        <thead>
          <tr>
            <th>${escapeHtml(labels.diagCheckCol)}</th>
            <th>${escapeHtml(labels.diagStatusCol)}</th>
            <th>${escapeHtml(labels.diagDetailCol)}</th>
          </tr>
        </thead>
        <tbody id="diag-body"></tbody>
      </table>
    </section>
  </div>

  <script nonce="${nonce}">
    (function () {
      const vscode = acquireVsCodeApi();
      const I18N = ${clientI18nJson};

      function byId(id) {
        return document.getElementById(id);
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

      function stateBadgeClass(state, disabled) {
        if (disabled) return "badge badge-neutral";
        if (state === "connected") return "badge badge-pass";
        if (state === "connecting" || state === "reconnecting") return "badge badge-warn";
        return "badge badge-fail";
      }

      function stateText(state, disabled) {
        if (disabled) return I18N.disabled;
        if (state === "connected") return I18N.connected;
        if (state === "connecting") return I18N.connecting;
        if (state === "reconnecting") return I18N.reconnecting;
        return I18N.disconnected;
      }

      function setBucket(prefix, bucket) {
        const b = bucket || { activeConnections: 0, totalConnections: 0, bytesUp: 0, bytesDown: 0 };
        byId(prefix + "-active").textContent = String(b.activeConnections || 0);
        byId(prefix + "-total").textContent = String(b.totalConnections || 0);
        byId(prefix + "-up").textContent = formatBytes(b.bytesUp || 0);
        byId(prefix + "-down").textContent = formatBytes(b.bytesDown || 0);
      }

      function renderDiagnostics(report, running) {
        const summaryEl = byId("diag-summary");
        const tableEl = byId("diag-table");
        const bodyEl = byId("diag-body");

        if (running) {
          summaryEl.textContent = I18N.runningDiag;
          return;
        }

        if (!report) {
          summaryEl.textContent = I18N.noDiagnostics;
          tableEl.style.display = "none";
          return;
        }

        const checks = [];
        if (report.localProbe) {
          const lp = report.localProbe;
          const ep = lp.localProxy ? (lp.localProxy.type + "://" + lp.localProxy.host + ":" + lp.localProxy.port) : "-";
          checks.push({
            label: I18N.localProxy,
            status: lp.ok ? "pass" : "fail",
            detail: lp.ok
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
        summaryEl.textContent =
          "Pass: " + s.passed + " | Warn: " + s.warnings + " | Fail: " + s.failed;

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
            st === "pass"
              ? "badge badge-pass"
              : st === "warn"
                ? "badge badge-warn"
                : st === "fail"
                  ? "badge badge-fail"
                  : "badge badge-neutral";
          badge.textContent = st.toUpperCase();
          tdStatus.appendChild(badge);
          tr.appendChild(tdStatus);

          const tdDetail = document.createElement("td");
          tdDetail.textContent = item.detail || "-";
          tr.appendChild(tdDetail);

          bodyEl.appendChild(tr);
        }

        tableEl.style.display = checks.length > 0 ? "table" : "none";
      }

      function render(state) {
        const rs = state.remoteStatus;
        const ls = state.localStatus;
        const lp = state.localProbe;
        const tunnelState = rs ? rs.tunnelState : "disconnected";

        const headerBadge = byId("header-badge");
        headerBadge.className = stateBadgeClass(tunnelState, state.disabled);
        headerBadge.textContent = stateText(tunnelState, state.disabled);

        byId("val-tunnel-state").textContent = stateText(tunnelState, state.disabled);
        byId("val-rtt").textContent =
          rs && rs.tunnelRttMs !== null ? rs.tunnelRttMs + " ms" : "-";
        byId("val-role").textContent =
          state.role === "leader"
            ? I18N.roleLeader
            : state.role === "standby"
              ? I18N.roleStandby
              : "-";
        byId("val-classifier").textContent = rs
          ? rs.classifierMode === "proc"
            ? I18N.classifierProc
            : I18N.classifierDomainFallback
          : "-";

        if (ls && ls.localProxy) {
          const ep = ls.localProxy.type + "://" + ls.localProxy.host + ":" + ls.localProxy.port;
          const okSuffix = lp ? (lp.ok ? " (" + I18N.reachable + ")" : " (" + I18N.unreachable + ")") : "";
          byId("val-local-proxy").textContent = ep + okSuffix;
        } else if (lp && lp.localProxy) {
          const ep = lp.localProxy.type + "://" + lp.localProxy.host + ":" + lp.localProxy.port;
          byId("val-local-proxy").textContent = ep + " (" + (lp.ok ? I18N.reachable : I18N.unreachable) + ")";
        } else {
          byId("val-local-proxy").textContent = I18N.unknown;
        }

        byId("val-remote-proxy").textContent = rs
          ? "127.0.0.1:" + rs.proxyPort + " (tunnel :" + rs.tunnelPort + ")"
          : "-";

        const termOn = rs ? Boolean(rs.proxyAgentTerminal) : false;
        byId("val-terminal-proxy").textContent = termOn ? I18N.on : I18N.off;

        byId("val-windows").textContent = rs
          ? String(rs.connectedWindows) + " / " + String(rs.queuedBootRequests)
          : "-";

        setBucket("t-ide", rs && rs.traffic ? rs.traffic.ideAgyProxy : null);
        setBucket("t-td", rs && rs.traffic ? rs.traffic.terminalDirect : null);
        setBucket("t-tp", rs && rs.traffic ? rs.traffic.terminalProxy : null);

        renderDiagnostics(state.diagnostics, Boolean(state.runningDiagnostics));
      }

      byId("btn-refresh").addEventListener("click", () => vscode.postMessage({ type: "refresh" }));
      byId("btn-reconnect").addEventListener("click", () => vscode.postMessage({ type: "reconnect" }));
      byId("btn-toggle-terminal").addEventListener("click", () => vscode.postMessage({ type: "toggleTerminalProxy" }));
      byId("btn-run-diag").addEventListener("click", () => vscode.postMessage({ type: "runDiagnostics" }));
      byId("btn-copy-report").addEventListener("click", () => vscode.postMessage({ type: "copyReport" }));
      byId("btn-cleanup").addEventListener("click", () => vscode.postMessage({ type: "disableAndCleanup" }));

      window.addEventListener("message", (event) => {
        const msg = event.data;
        if (msg && msg.type === "state" && msg.payload) {
          render(msg.payload);
        }
      });

      vscode.postMessage({ type: "ready" });
    })();
  </script>
</body>
</html>`;
}

/**
 * Lazy-loaded Antigravity Tether remote status & diagnostics Webview panel.
 */
export function createTetherPanel(bridge: PanelHostBridge): TetherPanelController {
  const locale = resolveLocale(vscode.env.language);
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
  panel.webview.html = buildPanelHtml(locale, nonce);

  const messageSub = panel.webview.onDidReceiveMessage((raw: unknown) => {
    if (!isWebviewActionMessage(raw)) {
      return;
    }
    switch (raw.type) {
      case "ready":
        void panel.webview.postMessage({ type: "state", payload: bridge.getState() });
        break;
      case "refresh":
        void bridge.onRefresh();
        break;
      case "toggleTerminalProxy":
        void bridge.onToggleTerminalProxy();
        break;
      case "reconnect":
        void bridge.onReconnect();
        break;
      case "runDiagnostics":
        void bridge.onRunDiagnostics();
        break;
      case "copyReport":
        void bridge.onCopyDiagnosticsReport();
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
