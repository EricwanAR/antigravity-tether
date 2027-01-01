import * as vscode from "vscode";
import {
  CONFIG_SECTION,
  DEFAULT_NO_PROXY,
  mergeNoProxyEntries,
  TUNNEL_PORT_LABEL,
} from "@antigravity-tether/shared";
import type { RemoteRuntimeConfig } from "@antigravity-tether/shared";
import type { RemoteSettingsUpdate } from "./panel.ts";
import {
  buildFieldLevelPortAttrRecord,
  isRecord,
  isUseLocalProxyConfigEnabled,
  reconcilePendingNoProxyWrite,
  restoreFieldLevelPortAttr,
  SettingsRollbackError,
  stringArraysEqual,
} from "./remote-config.ts";
import type {
  SavedMachineSettingsV2,
  SavedPortAttributeRecord,
  WrittenSettingSnapshot,
} from "./remote-config.ts";

const STATE_KEY_SAVED_MACHINE_SETTINGS_V2 = "antigravityTether.savedMachineSettings.v2";
const REMOTE_SETTINGS_KEYS: ReadonlyArray<keyof RemoteSettingsUpdate> = [
  "remoteProxyPort",
  "tunnelPort",
  "remoteIdleTimeoutMinutes",
  "bootQueueTimeoutMs",
  "autoConfigureHttpProxy",
];

export interface MachineSettingsManagerDeps {
  context: vscode.ExtensionContext;
  logger: vscode.LogOutputChannel;
  getRuntimeConfig: () => RemoteRuntimeConfig;
  runWithSuppressedConfigEvents: <T>(fn: () => Promise<T>) => Promise<T>;
  onConvergenceError: () => void;
}

export class MachineSettingsManager {
  private readonly context: vscode.ExtensionContext;
  private readonly logger: vscode.LogOutputChannel;
  private readonly getRuntimeConfig: () => RemoteRuntimeConfig;
  private readonly runWithSuppressedConfigEvents: <T>(fn: () => Promise<T>) => Promise<T>;
  private readonly onConvergenceError: () => void;
  private machineSettingsConverged = false;

  constructor(deps: MachineSettingsManagerDeps) {
    this.context = deps.context;
    this.logger = deps.logger;
    this.getRuntimeConfig = deps.getRuntimeConfig;
    this.runWithSuppressedConfigEvents = deps.runWithSuppressedConfigEvents;
    this.onConvergenceError = deps.onConvergenceError;
  }

  resetConverged(): void {
    this.machineSettingsConverged = false;
  }

  hasManagedMachineSettings(): boolean {
    return (
      this.context.globalState.get<SavedMachineSettingsV2>(STATE_KEY_SAVED_MACHINE_SETTINGS_V2) !==
      undefined
    );
  }

  /**
   * Loads persisted Machine settings ownership record, returning `null` when Tether never wrote settings.
   */
  readExistingSavedMachineSettings(): SavedMachineSettingsV2 | null {
    const existingV2 = this.context.globalState.get<SavedMachineSettingsV2>(
      STATE_KEY_SAVED_MACHINE_SETTINGS_V2,
    );
    if (!existingV2) {
      return null;
    }
    const clonedAttrs: Record<string, SavedPortAttributeRecord> = {};
    for (const [key, rec] of Object.entries(existingV2.portAttributes)) {
      clonedAttrs[key] = { ...rec };
    }
    return {
      proxy: { ...existingV2.proxy },
      noProxy: {
        ...existingV2.noProxy,
        addedEntries: [...existingV2.noProxy.addedEntries],
        ...(existingV2.noProxy.pendingWrite
          ? {
              pendingWrite: {
                before: [...existingV2.noProxy.pendingWrite.before],
                target: [...existingV2.noProxy.pendingWrite.target],
                added: [...existingV2.noProxy.pendingWrite.added],
              },
            }
          : {}),
      },
      portAttributes: clonedAttrs,
    };
  }

  async persistSavedMachineSettings(
    saved: SavedMachineSettingsV2 | undefined,
    bestEffort = false,
  ): Promise<void> {
    try {
      await this.context.globalState.update(STATE_KEY_SAVED_MACHINE_SETTINGS_V2, saved);
    } catch (err) {
      if (!bestEffort) {
        throw err;
      }
    }
  }

  /**
   * Single unified ownership-aware Machine convergence used across startup, reconnect,
   * Settings edits, Panel save, and port reconfiguration.
   */
  async convergeMachineSettings(options?: {
    force?: boolean;
    isolateErrors?: boolean;
  }): Promise<void> {
    const runtimeConfig = this.getRuntimeConfig();
    const needed =
      Boolean(options?.force) ||
      !this.machineSettingsConverged ||
      (!runtimeConfig.autoConfigureHttpProxy && this.hasManagedMachineSettings());
    if (!needed) {
      return;
    }

    try {
      if (!runtimeConfig.autoConfigureHttpProxy) {
        if (this.hasManagedMachineSettings()) {
          await this.restoreMachineSettings();
        }
        this.machineSettingsConverged = true;
        return;
      }

      await this.configureMachineSettings();
      this.machineSettingsConverged = true;
    } catch (err) {
      this.machineSettingsConverged = false;
      this.onConvergenceError();
      if (!options?.isolateErrors) {
        throw err;
      }
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`Failed to converge Machine proxy settings (keeping active daemon): ${msg}`);
    }
  }

  async configureMachineSettings(): Promise<void> {
    const runtimeConfig = this.getRuntimeConfig();
    if (!runtimeConfig.autoConfigureHttpProxy || isUseLocalProxyConfigEnabled()) {
      return;
    }

    const httpCfg = vscode.workspace.getConfiguration("http");
    const proxyInspect = httpCfg.inspect<string>("proxy");
    const noProxyInspect = httpCfg.inspect<string[] | string>("noProxy");
    const remoteCfg = vscode.workspace.getConfiguration("remote");
    const desiredProxy = `http://127.0.0.1:${runtimeConfig.remoteProxyPort}`;
    const portKey = String(runtimeConfig.tunnelPort);

    const existing = this.readExistingSavedMachineSettings();
    const saved: SavedMachineSettingsV2 =
      existing ??
      (() => {
        const origProxy =
          typeof proxyInspect?.globalValue === "string" ? proxyInspect.globalValue : undefined;
        const rawOrigNoProxy = noProxyInspect?.globalValue as string[] | string | undefined;
        const origNoProxy = Array.isArray(rawOrigNoProxy) ? [...rawOrigNoProxy] : rawOrigNoProxy;
        return {
          proxy: {
            existed: origProxy !== undefined,
            original: origProxy,
            lastWritten: undefined,
          },
          noProxy: {
            existed: origNoProxy !== undefined,
            original: origNoProxy,
            addedEntries: [],
          },
          portAttributes: {},
        };
      })();

    // Finding #2: Keep `proxy.lastWritten` as the last CONFIRMED written value; persist `pendingWritten`
    // BEFORE mutating `http.proxy`, then converge `lastWritten` ONLY after `httpCfg.update` succeeds.
    const needsProxyWrite = proxyInspect?.globalValue !== desiredProxy;
    if (needsProxyWrite) {
      saved.proxy.pendingWritten = desiredProxy;
    } else {
      saved.proxy.lastWritten = desiredProxy;
      delete saved.proxy.pendingWritten;
    }

    await this.persistSavedMachineSettings(saved);

    if (needsProxyWrite) {
      try {
        await httpCfg.update("proxy", desiredProxy, vscode.ConfigurationTarget.Global);
        this.logger.info(`Configured Machine http.proxy = ${desiredProxy}`);
      } catch (err) {
        delete saved.proxy.pendingWritten;
        await this.persistSavedMachineSettings(saved, true);
        throw err;
      }
      saved.proxy.lastWritten = desiredProxy;
      delete saved.proxy.pendingWritten;
      await this.persistSavedMachineSettings(saved);
    }

    // M1: Use `before` as a precondition so `pendingWrite` ALWAYS matches the exact write.
    // Reconcile any prior interrupted write first; if concurrent edits change `before` while
    // staging `pendingWrite`, recompute once from fresh disk state instead of diverging.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const preNoProxyRaw = httpCfg.inspect<string[] | string>("noProxy")?.globalValue;
      const reconciled = attempt === 0 && reconcilePendingNoProxyWrite(saved, preNoProxyRaw);
      const beforeEntries = mergeNoProxyEntries(preNoProxyRaw, []).merged;
      const { merged: targetMerged, added: targetAdded } = mergeNoProxyEntries(
        preNoProxyRaw,
        DEFAULT_NO_PROXY,
      );
      const currentNoProxyArray = Array.isArray(preNoProxyRaw) ? preNoProxyRaw : undefined;
      if (stringArraysEqual(currentNoProxyArray, targetMerged)) {
        if (reconciled) {
          await this.persistSavedMachineSettings(saved);
        }
        break;
      }

      saved.noProxy.pendingWrite = {
        before: beforeEntries,
        target: targetMerged,
        added: targetAdded,
      };
      await this.persistSavedMachineSettings(saved);

      const latestNoProxyRaw = httpCfg.inspect<string[] | string>("noProxy")?.globalValue;
      const latestEntries = mergeNoProxyEntries(latestNoProxyRaw, []).merged;
      if (!stringArraysEqual(latestEntries, beforeEntries)) {
        delete saved.noProxy.pendingWrite;
        if (attempt === 0) {
          continue;
        }
        await this.persistSavedMachineSettings(saved, true);
        throw new Error(
          "http.noProxy changed concurrently during configuration; deferring to next convergence",
        );
      }

      try {
        await httpCfg.update("noProxy", targetMerged, vscode.ConfigurationTarget.Global);
        this.logger.info(`Updated Machine http.noProxy (${targetMerged.length} entries)`);
      } catch (err) {
        delete saved.noProxy.pendingWrite;
        await this.persistSavedMachineSettings(saved, true);
        throw err;
      }

      const addedSet = new Set(saved.noProxy.addedEntries.map((e) => e.toLowerCase()));
      for (const reqEntry of targetAdded) {
        const lower = reqEntry.toLowerCase();
        if (!addedSet.has(lower)) {
          saved.noProxy.addedEntries.push(reqEntry);
          addedSet.add(lower);
        }
      }
      delete saved.noProxy.pendingWrite;
      await this.persistSavedMachineSettings(saved);
      break;
    }

    // Cleanliness #2: Single-pass remote.portsAttributes write — record current portKey before write
    // (keeping stale keys tracked until write succeeds), then re-inspect with ZERO awaits before update,
    // retire stale keys + merge current portKey in ONE update, and drop retired keys after success.
    const freshGlobalAttrsRaw = remoteCfg.inspect<Record<string, unknown>>("portsAttributes")?.globalValue;
    const freshGlobalAttrs = isRecord(freshGlobalAttrsRaw) ? freshGlobalAttrsRaw : undefined;
    if (!saved.portAttributes[portKey]) {
      const existed = Boolean(
        freshGlobalAttrs && Object.prototype.hasOwnProperty.call(freshGlobalAttrs, portKey),
      );
      saved.portAttributes[portKey] = buildFieldLevelPortAttrRecord(
        existed,
        existed ? freshGlobalAttrs?.[portKey] : undefined,
      );
    } else {
      saved.portAttributes[portKey].lastWrittenLabel = TUNNEL_PORT_LABEL;
      saved.portAttributes[portKey].lastWrittenOnAutoForward = "silent";
    }
    await this.persistSavedMachineSettings(saved);

    const latestGlobalAttrsRaw =
      remoteCfg.inspect<Record<string, unknown>>("portsAttributes")?.globalValue;
    const latestGlobalAttrs = isRecord(latestGlobalAttrsRaw) ? latestGlobalAttrsRaw : undefined;
    const nextAttrs: Record<string, unknown> = { ...(latestGlobalAttrs ?? {}) };
    let attrsMutated = false;

    const staleKeys: string[] = [];
    for (const [trackedKey, trackedRec] of Object.entries(saved.portAttributes)) {
      if (trackedKey === portKey) {
        continue;
      }
      staleKeys.push(trackedKey);
      const retired = restoreFieldLevelPortAttr(nextAttrs[trackedKey], trackedRec);
      if (retired.mutated) {
        if (retired.nextValue === undefined) {
          delete nextAttrs[trackedKey];
        } else {
          nextAttrs[trackedKey] = retired.nextValue;
        }
        attrsMutated = true;
      }
    }

    const latestPortAttr = isRecord(nextAttrs[portKey]) ? nextAttrs[portKey] : null;
    if (
      latestPortAttr?.["label"] !== TUNNEL_PORT_LABEL ||
      latestPortAttr?.["onAutoForward"] !== "silent"
    ) {
      nextAttrs[portKey] = {
        ...(latestPortAttr ?? {}),
        label: TUNNEL_PORT_LABEL,
        onAutoForward: "silent",
      };
      attrsMutated = true;
    }

    if (attrsMutated) {
      await remoteCfg.update(
        "portsAttributes",
        Object.keys(nextAttrs).length > 0 ? nextAttrs : undefined,
        vscode.ConfigurationTarget.Global,
      );
      this.logger.info(
        `Configured Machine remote.portsAttributes[${portKey}] = silent (${TUNNEL_PORT_LABEL})`,
      );
    }

    if (staleKeys.length > 0) {
      for (const staleKey of staleKeys) {
        delete saved.portAttributes[staleKey];
      }
      await this.persistSavedMachineSettings(saved);
    }
  }

  /**
   * Non-destructive restoration strictly from persisted ownership records.
   * Skips entirely when Tether never wrote Machine settings.
   */
  async restoreMachineSettings(): Promise<void> {
    const httpCfg = vscode.workspace.getConfiguration("http");
    const remoteCfg = vscode.workspace.getConfiguration("remote");
    const saved = this.readExistingSavedMachineSettings();
    if (!saved) {
      return;
    }

    const useLocalProxyCfg = isUseLocalProxyConfigEnabled();
    let skippedHttpRestore = false;

    // 1. Finding #2: Match `currentProxy` against BOTH `lastWritten` and `pendingWritten` (ignoring undefined)
    const proxyInspect = httpCfg.inspect<string>("proxy") as
      | (ReturnType<typeof httpCfg.inspect<string>> & { globalRemoteValue?: unknown })
      | undefined;
    const currentProxy = proxyInspect?.globalValue;
    const proxyMatchesManaged =
      currentProxy !== undefined &&
      ((saved.proxy.lastWritten !== undefined && currentProxy === saved.proxy.lastWritten) ||
        (saved.proxy.pendingWritten !== undefined && currentProxy === saved.proxy.pendingWritten));
    if (proxyMatchesManaged) {
      if (useLocalProxyCfg && proxyInspect?.globalRemoteValue === undefined) {
        skippedHttpRestore = true;
        this.logger.warn(
          "Skipping http.proxy restore while http.useLocalProxyConfiguration is true (globalRemoteValue is undefined; keeping backup to avoid overwriting local settings)",
        );
      } else {
        await httpCfg.update(
          "proxy",
          saved.proxy.existed ? saved.proxy.original : undefined,
          vscode.ConfigurationTarget.Global,
        );
      }
    }

    // 2. M1: Reconcile any interrupted pending write using current disk value before removing owned entries
    const noProxyInspect = httpCfg.inspect<string[] | string>("noProxy") as
      | (ReturnType<typeof httpCfg.inspect<string[] | string>> & { globalRemoteValue?: unknown })
      | undefined;
    const currentNoProxy = noProxyInspect?.globalValue;
    reconcilePendingNoProxyWrite(saved, currentNoProxy);
    if (saved.noProxy.addedEntries.length > 0 && currentNoProxy !== undefined) {
      if (useLocalProxyCfg && noProxyInspect?.globalRemoteValue === undefined) {
        skippedHttpRestore = true;
        this.logger.warn(
          "Skipping http.noProxy restore while http.useLocalProxyConfiguration is true (globalRemoteValue is undefined; keeping backup to avoid overwriting local settings)",
        );
      } else {
        const addedLower = new Set(saved.noProxy.addedEntries.map((e) => e.toLowerCase()));
        const remaining = mergeNoProxyEntries(currentNoProxy, []).merged.filter(
          (e) => !addedLower.has(e.toLowerCase()),
        );
        const origEntries = mergeNoProxyEntries(saved.noProxy.original, []).merged;
        if (stringArraysEqual(remaining, origEntries)) {
          await httpCfg.update(
            "noProxy",
            saved.noProxy.existed ? saved.noProxy.original : undefined,
            vscode.ConfigurationTarget.Global,
          );
        } else {
          await httpCfg.update(
            "noProxy",
            remaining.length > 0 ? remaining : undefined,
            vscode.ConfigurationTarget.Global,
          );
        }
      }
    }

    // 3. Field-level restoration of tracked remote.portsAttributes entries from globalValue ONLY
    const globalAttrs = remoteCfg.inspect<Record<string, unknown>>("portsAttributes")?.globalValue;
    if (isRecord(globalAttrs)) {
      const nextAttrs: Record<string, unknown> = { ...globalAttrs };
      let mutated = false;
      for (const [portKey, rec] of Object.entries(saved.portAttributes)) {
        const result = restoreFieldLevelPortAttr(nextAttrs[portKey], rec);
        if (result.mutated) {
          if (result.nextValue === undefined) {
            delete nextAttrs[portKey];
          } else {
            nextAttrs[portKey] = result.nextValue;
          }
          mutated = true;
        }
      }
      if (mutated) {
        await remoteCfg.update(
          "portsAttributes",
          Object.keys(nextAttrs).length > 0 ? nextAttrs : undefined,
          vscode.ConfigurationTarget.Global,
        );
      }
    }

    if (skippedHttpRestore) {
      this.logger.warn(
        "Retained saved Machine proxy backup because http.useLocalProxyConfiguration is enabled",
      );
      return;
    }

    await this.context.globalState.update(STATE_KEY_SAVED_MACHINE_SETTINGS_V2, undefined);
    this.logger.info("Restored Machine http.proxy, http.noProxy, and remote.portsAttributes safely");
  }

  async writeChangedRemoteSettings(to: RemoteSettingsUpdate): Promise<WrittenSettingSnapshot[]> {
    const written: WrittenSettingSnapshot[] = [];
    try {
      await this.runWithSuppressedConfigEvents(async () => {
        const cfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
        for (const key of REMOTE_SETTINGS_KEYS) {
          const inspected = cfg.inspect<unknown>(key);
          const existed = inspected?.globalValue !== undefined;
          const currentEffective = existed ? inspected.globalValue : cfg.get<unknown>(key);
          if (currentEffective === to[key]) {
            continue;
          }
          await cfg.update(key, to[key], vscode.ConfigurationTarget.Global);
          written.push({
            key,
            existed,
            globalValue: inspected?.globalValue,
            writtenGlobalValue: to[key],
          });
        }
      });
    } catch (err) {
      const { failedKeys } = await this.rollbackWrittenRemoteSettings(written);
      if (failedKeys.length > 0) {
        const baseMsg = err instanceof Error ? err.message : String(err);
        throw new SettingsRollbackError(
          `${baseMsg} (partial settings rollback failed for: ${failedKeys.join(", ")})`,
          failedKeys,
        );
      }
      throw err;
    }
    return written;
  }

  /**
   * M3: Best-effort reverse per-key rollback over recorded `written` snapshots.
   * Compares strictly within Global scope (`inspect().globalValue`) so user deletions/resets are preserved.
   */
  async rollbackWrittenRemoteSettings(
    written: readonly WrittenSettingSnapshot[],
  ): Promise<{ failedKeys: string[] }> {
    const failedKeys: string[] = [];
    if (written.length === 0) {
      return { failedKeys };
    }
    await this.runWithSuppressedConfigEvents(async () => {
      const cfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
      for (let i = written.length - 1; i >= 0; i -= 1) {
        const item = written[i]!;
        if (cfg.inspect<unknown>(item.key)?.globalValue !== item.writtenGlobalValue) {
          continue;
        }
        try {
          await cfg.update(
            item.key,
            item.existed ? item.globalValue : undefined,
            vscode.ConfigurationTarget.Global,
          );
        } catch (err) {
          failedKeys.push(item.key);
          this.logger.error(
            `Failed to roll back setting ${item.key}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    });
    return { failedKeys };
  }
}
