import * as vscode from "vscode";
import {
  CMD_LOCAL_CONNECT_TUNNEL,
  CMD_LOCAL_GET_STATUS,
  CMD_LOCAL_PROBE_PROXY,
  CMD_LOCAL_UPDATE_PROXY,
  formatLocalProxyLogLabel,
  t,
} from "@antigravity-tether/shared";
import type {
  ConnectTunnelPayload,
  ConnectTunnelResult,
  DaemonRole,
  DaemonToRemoteExtMessage,
  LocalProbeResult,
  LocalProxyConfig,
  LocalWorkerStatus,
} from "@antigravity-tether/shared";
import { delay, isRecord } from "./remote-config.ts";

interface LocalGetStatusEnvelope {
  ok?: boolean;
  status?: LocalWorkerStatus;
  lastProbe?: LocalProbeResult | null;
  probe?: LocalProbeResult | null;
  error?: string;
}

export function unwrapLocalStatusResponse(raw: unknown): {
  ok: boolean;
  status: LocalWorkerStatus | null;
  lastProbe: LocalProbeResult | null;
  error?: string;
} {
  if (!isRecord(raw)) {
    return { ok: false, status: null, lastProbe: null };
  }
  const envelope = raw as LocalGetStatusEnvelope;
  const rawProbe = envelope.lastProbe ?? envelope.probe;
  const probe =
    isRecord(rawProbe) && typeof rawProbe["ok"] === "boolean"
      ? (rawProbe as unknown as LocalProbeResult)
      : null;

  if (isRecord(envelope.status) && typeof envelope.status["state"] === "string") {
    return {
      ok: envelope.ok !== false,
      status: envelope.status,
      lastProbe: probe,
      error: typeof envelope.error === "string" ? envelope.error : undefined,
    };
  }
  if (typeof raw["state"] === "string" && isRecord(raw["localProxy"])) {
    return { ok: true, status: raw as unknown as LocalWorkerStatus, lastProbe: null };
  }
  return {
    ok: envelope.ok === true,
    status: null,
    lastProbe: probe,
    error: typeof envelope.error === "string" ? envelope.error : undefined,
  };
}

function parseConnectTunnelResult(raw: unknown): ConnectTunnelResult | null {
  if (!isRecord(raw) || typeof raw["ok"] !== "boolean") {
    return null;
  }
  if (raw["ok"] === true) {
    return {
      ok: true,
      status: raw["status"] as LocalWorkerStatus,
    };
  }
  return {
    ok: false,
    status: raw["status"] as LocalWorkerStatus,
    error: typeof raw["error"] === "string" ? raw["error"] : "Local tunnel connect failed",
    fatal: typeof raw["fatal"] === "boolean" ? raw["fatal"] : undefined,
  };
}

export interface TunnelConnectorDeps {
  locale: "en" | "zh";
  windowId: string;
  logger: vscode.LogOutputChannel;
  isInactive: () => boolean;
  getRole: () => DaemonRole | null;
  getRemoteTunnelState: () => string | undefined;
  getRemoteProxyPort: () => number;
  isDaemonConnected: () => boolean;
  claimLeaderForAuthRefresh: () => Promise<DaemonToRemoteExtMessage>;
  onTokenRefreshed: (tokenHex: string) => void;
  onLocalStatusUpdated: (status: LocalWorkerStatus) => void;
  onLocalProbeUpdated: (probe: LocalProbeResult) => void;
  onSyncState: (resetLocalNotifyKey?: boolean) => void;
  onPostPanelState: () => void;
  onRequestReconnect: () => void;
}

export class TunnelConnector {
  private readonly deps: TunnelConnectorDeps;
  private connectSequence = 0;
  private missingLocalNotified = false;
  private staleTunnelNotified = false;

  constructor(deps: TunnelConnectorDeps) {
    this.deps = deps;
  }

  resetStaleTunnelNotified(): void {
    this.staleTunnelNotified = false;
  }

  /**
   * Plan A: Releases this window's IDE forwarded tunnel reference for the exact configured
   * `tunnelPort` (`127.0.0.1` and `localhost`) via the workbench `remote.tunnel.closeInline`
   * explicit-payload branch (`Ype(r)`).
   *
   * Note: Clearing `tunnelViewMultiSelection` before each call is a best-effort safeguard for
   * current Antigravity/VS Code workbench internals (the two commands execute across an async
   * boundary, and internal command behavior may change in future IDE releases).
   */
  async releaseIdeTunnelForward(tunnelPort: number, reason: string): Promise<void> {
    if (this.deps.isInactive()) {
      return;
    }
    this.deps.logger.info(
      `Releasing IDE forwarded tunnel for port ${tunnelPort} (reason=${reason})`,
    );
    try {
      for (const remoteHost of ["127.0.0.1", "localhost"] as const) {
        await vscode.commands.executeCommand("setContext", "tunnelViewMultiSelection", undefined);
        await vscode.commands.executeCommand("remote.tunnel.closeInline", {
          tunnelType: "Forwarded",
          remoteHost,
          remotePort: tunnelPort,
          source: { source: 0, description: "" },
        });
      }
    } catch (err) {
      this.deps.logger.warn(
        `Failed to release IDE forwarded tunnel for port ${tunnelPort}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  notifyStaleTunnelFallback(tunnelPort: number): void {
    if (this.staleTunnelNotified || this.deps.isInactive()) {
      return;
    }
    this.staleTunnelNotified = true;
    const openPortsLabel = t(this.deps.locale, "notify.action.openPortsView");
    const reconnectLabel = t(this.deps.locale, "notify.action.reconnect");
    void vscode.window
      .showWarningMessage(
        t(this.deps.locale, "notify.staleTunnelFallback", { port: tunnelPort }),
        openPortsLabel,
        reconnectLabel,
      )
      .then((choice) => {
        if (choice === openPortsLabel) {
          void vscode.commands.executeCommand("~remote.forwardedPorts.focus");
        } else if (choice === reconnectLabel) {
          this.deps.onRequestReconnect();
        }
      });
  }

  /**
   * M2 & M3: Resolves `asExternalUri` + invokes `CMD_LOCAL_CONNECT_TUNNEL` inside a bounded
   * exponential backoff loop, honoring `ConnectTunnelResult` (`{ ok, status, error?, fatal? }`).
   */
  async establishReverseTunnel(
    tunnelPort: number,
    tokenHex: string,
    options?: { allowAuthTokenRefresh?: boolean; releaseStaleForwardFirst?: boolean },
  ): Promise<void> {
    if (this.deps.isInactive() || this.deps.getRole() !== "leader" || !tokenHex) {
      return;
    }

    const allowAuthTokenRefresh = options?.allowAuthTokenRefresh ?? true;
    const seq = ++this.connectSequence;
    const localUri = vscode.Uri.parse(`http://127.0.0.1:${tunnelPort}`);
    const retryDelaysMs = [500, 1_500, 3_000];
    let commandMissing = false;

    if (options?.releaseStaleForwardFirst) {
      await this.releaseIdeTunnelForward(tunnelPort, "leader-failover");
      if (this.deps.isInactive() || this.deps.getRole() !== "leader" || seq !== this.connectSequence) {
        return;
      }
    }

    for (let attempt = 0; attempt <= retryDelaysMs.length; attempt += 1) {
      if (this.deps.isInactive() || this.deps.getRole() !== "leader" || seq !== this.connectSequence) {
        return;
      }
      if (attempt > 0 && this.deps.getRemoteTunnelState() === "connected") {
        return;
      }

      let externalUri: vscode.Uri;
      try {
        externalUri = await vscode.env.asExternalUri(localUri);
        this.deps.logger.info(
          `Resolved asExternalUri for tunnel port ${tunnelPort}: ${externalUri.toString(true)} (attempt=${attempt + 1})`,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.deps.logger.warn(
          `asExternalUri failed for port ${tunnelPort} (attempt=${attempt + 1}): ${msg}`,
        );
        const waitMs = retryDelaysMs[attempt];
        if (waitMs === undefined) {
          this.deps.logger.error(`asExternalUri exhausted retries for port ${tunnelPort}: ${msg}`);
          return;
        }
        await delay(waitMs);
        continue;
      }

      if (this.deps.isInactive() || this.deps.getRole() !== "leader" || seq !== this.connectSequence) {
        return;
      }

      const payload: ConnectTunnelPayload = {
        tunnelUri: externalUri.toString(true),
        tokenHex,
        remoteWindowId: this.deps.windowId,
        tunnelPort,
        remoteProxyPort: this.deps.getRemoteProxyPort(),
      };

      try {
        const rawResult = await vscode.commands.executeCommand<unknown>(
          CMD_LOCAL_CONNECT_TUNNEL,
          payload,
        );
        const result = parseConnectTunnelResult(rawResult);

        if (result && !result.ok) {
          this.deps.logger.warn(
            `${CMD_LOCAL_CONNECT_TUNNEL} returned error (fatal=${Boolean(result.fatal)}, attempt=${attempt + 1}): ${result.error}`,
          );
          if (result.status) {
            this.deps.onLocalStatusUpdated(result.status);
          }
          if (result.fatal) {
            const errUpper = result.error.toUpperCase();
            const isAuthErr = errUpper.includes("AUTH") || errUpper.includes("TOKEN");
            if (isAuthErr && allowAuthTokenRefresh && this.deps.isDaemonConnected()) {
              this.deps.logger.info("Requesting fresh leader token after fatal tunnel auth rejection");
              try {
                const reply = await this.deps.claimLeaderForAuthRefresh();
                if (
                  reply.type === "ROLE_ASSIGNED" &&
                  reply.role === "leader" &&
                  reply.tokenHex &&
                  reply.tokenHex !== tokenHex
                ) {
                  this.deps.onTokenRefreshed(reply.tokenHex);
                  await this.establishReverseTunnel(tunnelPort, reply.tokenHex, {
                    allowAuthTokenRefresh: false,
                  });
                }
              } catch (claimErr) {
                this.deps.logger.error(
                  `Failed to refresh leader token: ${claimErr instanceof Error ? claimErr.message : String(claimErr)}`,
                );
              }
            }
            this.deps.onSyncState();
            return;
          }
          // Non-fatal error: release stale IDE forwarded tunnel reference, then re-resolve asExternalUri
          const waitMs = retryDelaysMs[attempt];
          if (waitMs === undefined) {
            this.deps.logger.warn(
              `${CMD_LOCAL_CONNECT_TUNNEL} did not reach connected state after ${attempt + 1} attempt(s); local worker continues background reconnect`,
            );
            this.deps.onSyncState();
            this.notifyStaleTunnelFallback(tunnelPort);
            return;
          }
          await delay(waitMs);
          if (
            this.deps.isInactive() ||
            this.deps.getRole() !== "leader" ||
            seq !== this.connectSequence ||
            this.deps.getRemoteTunnelState() === "connected"
          ) {
            return;
          }
          await this.releaseIdeTunnelForward(tunnelPort, `retry-attempt-${attempt + 2}`);
          continue;
        }

        if (result?.status) {
          this.deps.onLocalStatusUpdated(result.status);
        }
        this.missingLocalNotified = false;
        this.staleTunnelNotified = false;
        this.deps.logger.info(`Invoked ${CMD_LOCAL_CONNECT_TUNNEL} successfully (attempt=${attempt + 1})`);
        this.deps.onSyncState(true);
        void this.refreshLocalStatus();
        return;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        commandMissing = msg.includes("not found") || msg.includes("command");
        const waitMs = retryDelaysMs[attempt];
        if (waitMs === undefined) {
          this.deps.logger.warn(`Failed to invoke ${CMD_LOCAL_CONNECT_TUNNEL}: ${msg}`);
          break;
        }
        await delay(waitMs);
      }
    }

    if (commandMissing && !this.missingLocalNotified && !this.deps.isInactive()) {
      this.missingLocalNotified = true;
      void vscode.window.showWarningMessage(t(this.deps.locale, "notify.missingLocalExt"));
    }
  }

  async refreshLocalStatus(): Promise<void> {
    try {
      const raw = await vscode.commands.executeCommand<unknown>(CMD_LOCAL_GET_STATUS);
      const { status, lastProbe } = unwrapLocalStatusResponse(raw);
      if (status) {
        this.deps.onLocalStatusUpdated(status);
      }
      if (lastProbe) {
        this.deps.onLocalProbeUpdated(lastProbe);
      }
    } catch {
      // Local extension may not be installed or active yet
    }

    try {
      const probe = await vscode.commands.executeCommand<LocalProbeResult | undefined>(
        CMD_LOCAL_PROBE_PROXY,
      );
      if (probe && typeof probe === "object") {
        this.deps.onLocalProbeUpdated(probe);
      }
    } catch {
      // Best-effort probe
    }

    this.deps.onPostPanelState();
  }

  async probeLocalProxyNow(): Promise<LocalProbeResult | null> {
    try {
      const probe = await vscode.commands.executeCommand<LocalProbeResult | undefined>(
        CMD_LOCAL_PROBE_PROXY,
      );
      if (probe && typeof probe === "object") {
        this.deps.onLocalProbeUpdated(probe);
        this.deps.onPostPanelState();
        return probe;
      }
    } catch (err) {
      this.deps.logger.warn(
        `Local proxy probe command failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return null;
  }

  async saveLocalProxyFromPanel(config: LocalProxyConfig): Promise<LocalProbeResult | null> {
    try {
      const raw = await vscode.commands.executeCommand<unknown>(CMD_LOCAL_UPDATE_PROXY, config);
      const unwrapped = unwrapLocalStatusResponse(raw);
      if (!unwrapped.ok) {
        throw new Error(unwrapped.error ?? "Local extension rejected proxy configuration");
      }
      if (unwrapped.status) {
        this.deps.onLocalStatusUpdated(unwrapped.status);
      }
      if (unwrapped.lastProbe) {
        this.deps.onLocalProbeUpdated(unwrapped.lastProbe);
      }
      this.deps.logger.info(
        `Updated local upstream via panel to ${formatLocalProxyLogLabel(config)} (ok=${String(unwrapped.lastProbe?.ok ?? "unknown")})`,
      );
      this.deps.onPostPanelState();
      return unwrapped.lastProbe;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.deps.logger.warn(`Failed to update local proxy via ${CMD_LOCAL_UPDATE_PROXY}: ${msg}`);
      throw err instanceof Error ? err : new Error(msg);
    }
  }
}
