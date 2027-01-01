import * as vscode from "vscode";
import {
  CMD_CONFIGURE_LOCAL_PROXY,
  CMD_LOCAL_GET_STATUS,
  CMD_LOCAL_PROBE_PROXY,
  CMD_RELOAD_WINDOW,
  detectAntigravityVersion,
  MIN_ANTIGRAVITY_IDE_VERSION,
  t,
} from "@antigravity-tether/shared";
import type {
  DaemonStatusSnapshot,
  DaemonToRemoteExtMessage,
  DiagnosticCheckItem,
  FullDiagnosticsReport,
  LocalProbeResult,
  LocalWorkerStatus,
  ProxyConflictReason,
  RemoteDiagnosticsResult,
  RemoteExtToDaemonMessage,
  RemoteRuntimeConfig,
} from "@antigravity-tether/shared";
import { detectRunningAgyPids } from "./worker/proc-classifier.ts";
import {
  getProxyConflictReason,
  isUseLocalProxyConfigEnabled,
} from "./remote-config.ts";
import { unwrapLocalStatusResponse } from "./tunnel-connector.ts";

export function checkAntigravityIdeVersion(
  logger: vscode.LogOutputChannel,
  locale: "en" | "zh",
): void {
  const versionResult = detectAntigravityVersion(vscode.env.appRoot, MIN_ANTIGRAVITY_IDE_VERSION);
  if (
    versionResult.isAntigravityIde &&
    versionResult.raw !== null &&
    versionResult.parsed !== null &&
    !versionResult.meetsMinimum
  ) {
    logger.warn(
      `Antigravity IDE version ${versionResult.raw} is below recommended ${versionResult.minRequired}`,
    );
    void vscode.window.showWarningMessage(
      t(locale, "notify.ideVersionTooOld", {
        current: versionResult.raw,
        minRequired: versionResult.minRequired,
      }),
    );
  }
}

export function checkColdStartRunningAgy(
  logger: vscode.LogOutputChannel,
  locale: "en" | "zh",
): void {
  const runningAgy = detectRunningAgyPids();
  if (runningAgy.length === 0) {
    return;
  }
  logger.info(`Detected pre-existing agy PID(s) on cold start: ${runningAgy.join(", ")}`);
  const reloadLabel = t(locale, "notify.action.reloadWindow");
  const dismissLabel = t(locale, "notify.action.dismiss");
  void vscode.window
    .showInformationMessage(t(locale, "notify.coldStartReload"), reloadLabel, dismissLabel)
    .then((choice) => {
      if (choice === reloadLabel) {
        void vscode.commands.executeCommand(CMD_RELOAD_WINDOW);
      }
    });
}

export interface RunDiagnosticsDeps {
  locale: "en" | "zh";
  runtimeConfig: RemoteRuntimeConfig;
  conflictReason: ProxyConflictReason | null;
  remoteStatus: DaemonStatusSnapshot | null;
  socketPath: string | null;
  isDaemonConnected: () => boolean;
  sendDaemonRequest: (
    msg: RemoteExtToDaemonMessage,
    timeoutMs?: number,
  ) => Promise<DaemonToRemoteExtMessage>;
  onRemoteStatusUpdated: (status: DaemonStatusSnapshot) => void;
  onLocalProbeUpdated: (probe: LocalProbeResult) => void;
  onLocalStatusUpdated: (status: LocalWorkerStatus) => void;
  onStart: () => void;
  onFinish: (report: FullDiagnosticsReport) => void;
  showToast: boolean;
}

export async function runFullDiagnostics(deps: RunDiagnosticsDeps): Promise<FullDiagnosticsReport> {
  deps.onStart();

  let remoteDiagnostics: RemoteDiagnosticsResult | null = null;
  let remoteStatus: DaemonStatusSnapshot | null = deps.remoteStatus;
  let localProbe: LocalProbeResult | null = null;
  let localWorkerStatus: LocalWorkerStatus | null = null;

  // 1. Remote daemon diagnostics + live status (including recentLogs tail)
  if (deps.isDaemonConnected()) {
    try {
      const diagMsg = await deps.sendDaemonRequest({ type: "RUN_DIAGNOSTICS" }, 5_000);
      if (diagMsg.type === "DIAGNOSTICS_RESULT") {
        remoteDiagnostics = diagMsg.result;
      }
    } catch {
      // Handled below
    }
    try {
      const statusMsg = await deps.sendDaemonRequest({ type: "GET_STATUS" }, 5_000);
      if (statusMsg.type === "STATUS_UPDATE") {
        remoteStatus = statusMsg.status;
        deps.onRemoteStatusUpdated(statusMsg.status);
      }
    } catch {
      // Ignore
    }
  }

  // Augment remote checks with VS Code http.proxy / scope / proxySupport settings
  const httpCfg = vscode.workspace.getConfiguration("http");
  const httpProxyVal = httpCfg.get<string>("proxy") ?? null;
  const httpProxySupportVal = httpCfg.get<string>("proxySupport");
  const useLocalProxyCfg = isUseLocalProxyConfigEnabled();
  const activeConflict = getProxyConflictReason(deps.runtimeConfig);
  const expectedProxy = `http://127.0.0.1:${deps.runtimeConfig.remoteProxyPort}`;
  const envProxy =
    process.env["HTTP_PROXY"] ??
    process.env["http_proxy"] ??
    process.env["HTTPS_PROXY"] ??
    process.env["https_proxy"] ??
    null;

  const proxyScopeConflictCheck: DiagnosticCheckItem =
    activeConflict !== null
      ? {
          id: "proxyScopeConflict",
          label: t(deps.locale, "diag.check.proxyScopeConflict"),
          status: "fail",
          detail:
            "http.useLocalProxyConfiguration is true while autoConfigureHttpProxy is true; Antigravity Tether is paused safely to avoid overwriting local IDE settings.",
        }
      : useLocalProxyCfg
        ? {
            id: "proxyScopeConflict",
            label: t(deps.locale, "diag.check.proxyScopeConflict"),
            status: "warn",
            detail:
              "http.useLocalProxyConfiguration is true (manual mode active because autoConfigureHttpProxy is false).",
          }
        : {
            id: "proxyScopeConflict",
            label: t(deps.locale, "diag.check.proxyScopeConflict"),
            status: "pass",
            detail: "http.useLocalProxyConfiguration = false",
          };

  const httpProxySupportCheck: DiagnosticCheckItem | null =
    typeof httpProxySupportVal === "string" && httpProxySupportVal.toLowerCase() === "off"
      ? {
          id: "httpProxySupport",
          label: t(deps.locale, "diag.check.httpProxySupport"),
          status: "warn",
          detail:
            'http.proxySupport = "off" disables proxy propagation for VS Code / google.google-antigravity.',
        }
      : null;

  const isPausedForConflict = deps.conflictReason !== null;
  const httpProxyCheck: DiagnosticCheckItem =
    isPausedForConflict && !remoteDiagnostics
      ? {
          id: "httpProxySetting",
          label: t(deps.locale, "diag.check.httpProxySetting"),
          status: "skip",
          detail: "Not modified while paused due to http.useLocalProxyConfiguration conflict.",
        }
      : {
          id: "httpProxySetting",
          label: t(deps.locale, "diag.check.httpProxySetting"),
          status: httpProxyVal === expectedProxy ? "pass" : "warn",
          detail:
            httpProxyVal === expectedProxy
              ? `http.proxy = ${httpProxyVal}`
              : `http.proxy is "${httpProxyVal ?? "(unset)"}" (expected ${expectedProxy})`,
        };

  const extraChecks: DiagnosticCheckItem[] = [
    proxyScopeConflictCheck,
    httpProxyCheck,
    ...(httpProxySupportCheck ? [httpProxySupportCheck] : []),
  ];

  if (remoteDiagnostics) {
    remoteDiagnostics = {
      ...remoteDiagnostics,
      httpProxySetting: httpProxyVal,
      envProxyConfigured: Boolean(envProxy),
      checks: [...remoteDiagnostics.checks, ...extraChecks],
    };
  } else {
    remoteDiagnostics = {
      timestamp: Date.now(),
      daemonReachable: false,
      daemonPid: null,
      proxyListening: false,
      tunnelListening: false,
      tunnelState: "disconnected",
      tunnelRttMs: null,
      classifierMode: "domain-fallback",
      procReadable: false,
      envProxyConfigured: Boolean(envProxy),
      httpProxySetting: httpProxyVal,
      checks: [
        isPausedForConflict
          ? {
              id: "remoteDaemon",
              label: t(deps.locale, "diag.check.remoteDaemon"),
              status: "skip",
              detail: "Daemon paused due to http.useLocalProxyConfiguration conflict.",
            }
          : {
              id: "remoteDaemon",
              label: t(deps.locale, "diag.check.remoteDaemon"),
              status: "fail",
              detail: `Daemon UDS unreachable (${deps.socketPath ?? "not initialized"})`,
            },
        ...extraChecks,
      ],
    };
  }

  // 2. Local extension status & probe
  try {
    const probe = await vscode.commands.executeCommand<LocalProbeResult | undefined>(
      CMD_LOCAL_PROBE_PROXY,
    );
    if (probe && typeof probe === "object") {
      localProbe = probe;
      deps.onLocalProbeUpdated(probe);
    }
  } catch {
    // Local extension missing or busy
  }

  try {
    const raw = await vscode.commands.executeCommand<unknown>(CMD_LOCAL_GET_STATUS);
    const { status } = unwrapLocalStatusResponse(raw);
    if (status) {
      localWorkerStatus = status;
      deps.onLocalStatusUpdated(status);
    }
  } catch {
    // Local extension missing or busy
  }

  let passed = 0;
  let warnings = 0;
  let failed = 0;

  if (localProbe) {
    if (localProbe.ok) passed += 1;
    else failed += 1;
  } else {
    warnings += 1;
  }

  for (const check of remoteDiagnostics.checks) {
    if (check.status === "pass") passed += 1;
    else if (check.status === "warn") warnings += 1;
    else if (check.status === "fail") failed += 1;
  }

  const report: FullDiagnosticsReport = {
    timestamp: Date.now(),
    localProbe,
    localWorkerStatus,
    remoteDiagnostics,
    remoteStatus,
    summary: { passed, warnings, failed },
  };

  deps.onFinish(report);

  if (deps.showToast) {
    void vscode.window.showInformationMessage(t(deps.locale, "diag.summary", report.summary));
  }

  return report;
}

export interface QuickPickMenuDeps {
  locale: "en" | "zh";
  runtimeConfig: RemoteRuntimeConfig;
  openPanel: () => void;
  toggleProxyAgentTerminal: () => Promise<void>;
  toggleRoutingMode: () => Promise<void>;
  runFullDiagnostics: (showToast: boolean) => Promise<FullDiagnosticsReport>;
  reconnectTunnel: () => Promise<void>;
  showRemoteLogs: () => void;
  openIdeSettings: () => Promise<void>;
  disableAndCleanup: () => Promise<void>;
}

export async function showQuickPickMenu(deps: QuickPickMenuDeps): Promise<void> {
  const termState = deps.runtimeConfig.proxyAgentTerminal
    ? t(deps.locale, "statusBar.terminalProxyOn")
    : t(deps.locale, "statusBar.terminalProxyOff");

  interface ActionItem extends vscode.QuickPickItem {
    action: () => Promise<void> | void;
  }

  const items: ActionItem[] = [
    {
      label: `$(dashboard) ${t(deps.locale, "quickPick.openPanel")}`,
      description: t(deps.locale, "quickPick.openPanelDesc"),
      action: () => deps.openPanel(),
    },
    {
      label: `$(terminal) ${t(deps.locale, "quickPick.toggleTerminalProxy")}`,
      description: t(deps.locale, "quickPick.toggleTerminalProxyDesc", { state: termState }),
      action: () => deps.toggleProxyAgentTerminal(),
    },
    {
      label: `$(git-branch) ${
        deps.runtimeConfig.routingMode === "domain"
          ? t(deps.locale, "hover.switchToAuto")
          : t(deps.locale, "hover.switchToDomain")
      }`,
      action: () => deps.toggleRoutingMode(),
    },
    {
      label: `$(pulse) ${t(deps.locale, "quickPick.runDiagnostics")}`,
      description: t(deps.locale, "quickPick.runDiagnosticsDesc"),
      action: async () => {
        deps.openPanel();
        await deps.runFullDiagnostics(true);
      },
    },
    {
      label: `$(sync) ${t(deps.locale, "quickPick.reconnect")}`,
      description: t(deps.locale, "quickPick.reconnectDesc"),
      action: () => deps.reconnectTunnel(),
    },
    {
      label: `$(output) ${t(deps.locale, "hover.showRemoteLogs")}`,
      action: () => {
        deps.showRemoteLogs();
      },
    },
    {
      label: `$(settings-gear) ${t(deps.locale, "quickPick.configureLocalProxy")}`,
      description: t(deps.locale, "quickPick.configureLocalProxyDesc"),
      action: async () => {
        try {
          await vscode.commands.executeCommand(CMD_CONFIGURE_LOCAL_PROXY);
        } catch {
          void vscode.window.showWarningMessage(t(deps.locale, "notify.missingLocalExt"));
        }
      },
    },
    {
      label: `$(gear) ${t(deps.locale, "hover.openSettings")}`,
      action: () => deps.openIdeSettings(),
    },
    {
      label: `$(trash) ${t(deps.locale, "quickPick.disableAndCleanup")}`,
      description: t(deps.locale, "quickPick.disableAndCleanupDesc"),
      action: () => deps.disableAndCleanup(),
    },
  ];

  const picked = await vscode.window.showQuickPick(items, {
    title: t(deps.locale, "quickPick.title"),
    placeHolder: t(deps.locale, "quickPick.placeholder"),
  });
  if (picked) {
    await picked.action();
  }
}
