export function buildPanelClientScript(clientI18nJson: string, defaultsJson: string): string {
  return `    (function () {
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
    })();`;
}
