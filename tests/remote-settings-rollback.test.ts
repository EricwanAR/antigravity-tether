import assert from "node:assert/strict";
import type net from "node:net";
import { describe, it } from "node:test";
import {
  DEFAULT_NO_PROXY,
  PROTOCOL_VERSION,
  getDaemonSocketPath,
  mergeNoProxyEntries,
  sendNdjson,
} from "../packages/shared/src/index.ts";
import {
  allocFreePort,
  connectUds,
  createRemoteExtensionHarness,
  isPortOpen,
  waitUntil,
} from "./helpers/remote-ext-harness.ts";

describe("Configuration write ownership and rollback fault matrix", () => {
  it("merges http.noProxy case-insensitively and preserves concurrent or post-failure user entries on cleanup", async () => {
    assert.deepEqual(mergeNoProxyEntries(["Localhost", "corp.internal", "localhost"], ["localhost", "127.0.0.1"]), {
      merged: ["Localhost", "corp.internal", "127.0.0.1"],
      added: ["127.0.0.1"],
    });

    // M3a: concurrent ["LOCALHOST", "corp.internal"] during globalState.update -> cleanup preserves BOTH
    {
      const p1 = await allocFreePort();
      const t1 = await allocFreePort();
      let injected = false;
      const env = createRemoteExtensionHarness(
        {
          "antigravityTether.remoteProxyPort": p1,
          "antigravityTether.tunnelPort": t1,
          "antigravityTether.autoConfigureHttpProxy": true,
        },
        {
          hooks: {
            onStateUpdate: (_k, v) => {
              const rec = v as { noProxy?: { pendingWrite?: { added?: string[] } } } | undefined;
              if (!injected && rec?.noProxy?.pendingWrite?.added && rec.noProxy.pendingWrite.added.length > 0) {
                injected = true;
                env.globalCfg["http.noProxy"] = ["LOCALHOST", "corp.internal"];
              }
            },
          },
        },
      );
      try {
        env.activate();
        assert.equal(await waitUntil(() => Array.isArray(env.globalCfg["http.noProxy"])), true);
        assert.equal(injected, true);
        await (env.commands.get("antigravityTether.disableAndCleanup")?.() as Promise<void>);
        assert.deepEqual(
          env.globalCfg["http.noProxy"],
          ["LOCALHOST", "corp.internal"],
          "M3a: concurrent LOCALHOST and corp.internal must BOTH be preserved on cleanup",
        );
        await waitUntil(async () => !(await isPortOpen(p1)));
      } finally {
        env.cleanup();
      }
    }

    // M3b: http.noProxy write throws -> user later adds ["localhost", "corp.internal"] -> cleanup preserves BOTH
    {
      const p1 = await allocFreePort();
      const t1 = await allocFreePort();
      let failNoProxy = true;
      const env = createRemoteExtensionHarness(
        {
          "antigravityTether.remoteProxyPort": p1,
          "antigravityTether.tunnelPort": t1,
          "antigravityTether.autoConfigureHttpProxy": true,
        },
        {
          hooks: {
            onConfigUpdate: (full) => {
              if (failNoProxy && full === "http.noProxy") {
                failNoProxy = false;
                throw new Error("sim-noproxy-write-fail");
              }
            },
          },
        },
      );
      try {
        env.activate();
        assert.equal(await waitUntil(() => !failNoProxy && isPortOpen(p1)), true);
        await new Promise((r) => setTimeout(r, 80));
        env.globalCfg["http.noProxy"] = ["localhost", "corp.internal"];
        await (env.commands.get("antigravityTether.disableAndCleanup")?.() as Promise<void>);
        assert.deepEqual(
          env.globalCfg["http.noProxy"],
          ["localhost", "corp.internal"],
          "M3b: failed noProxy write must clear pendingAddedEntries so user's localhost & corp.internal survive cleanup",
        );
        await waitUntil(async () => !(await isPortOpen(p1)));
      } finally {
        env.cleanup();
      }
    }
  });

  it("reconciles pendingWrite across post-write and pre-write crash interruptions without clobbering user entries", async () => {
    // M1 (post-write interruption): http.noProxy succeeds, confirm globalState.update fails ->
    // fresh controller restarts, promotes pendingWrite -> cleanup removes all 8 Tether defaults!
    {
      const p1 = await allocFreePort();
      const t1 = await allocFreePort();
      let failConfirmAfterNoProxy = true;
      const env1 = createRemoteExtensionHarness(
        {
          "antigravityTether.remoteProxyPort": p1,
          "antigravityTether.tunnelPort": t1,
          "antigravityTether.autoConfigureHttpProxy": true,
        },
        {
          hooks: {
            onStateUpdate: (_k, v) => {
              const rec = v as { noProxy?: { addedEntries?: string[]; pendingWrite?: unknown } } | undefined;
              if (
                failConfirmAfterNoProxy &&
                rec?.noProxy &&
                rec.noProxy.pendingWrite === undefined &&
                Array.isArray(rec.noProxy.addedEntries) &&
                rec.noProxy.addedEntries.length > 0
              ) {
                failConfirmAfterNoProxy = false;
                throw new Error("sim-confirm-state-crash-after-noproxy");
              }
            },
          },
        },
      );
      try {
        env1.activate();
        assert.equal(await waitUntil(() => !failConfirmAfterNoProxy && Array.isArray(env1.globalCfg["http.noProxy"])), true);
        // L1: Verify by-value persistence — pendingWrite MUST still be present with addedEntries empty!
        const interruptedSaved = env1.globalStateMap.get("antigravityTether.savedMachineSettings.v2") as
          | { noProxy?: { addedEntries?: string[]; pendingWrite?: { added?: string[] } } }
          | undefined;
        assert.ok(interruptedSaved?.noProxy?.pendingWrite, "L1: pendingWrite must remain persisted when confirm fails");
        assert.equal(
          interruptedSaved?.noProxy?.addedEntries?.length,
          0,
          "L1: addedEntries must stay empty before restart recovery",
        );
        const persistedCfg = { ...env1.globalCfg };
        const persistedState = [...env1.globalStateMap.entries()];
        env1.deactivate();

        // Rebuild a brand-new controller instance with the interrupted state
        const env2 = createRemoteExtensionHarness(persistedCfg, { initialState: persistedState });
        try {
          env2.activate();
          assert.equal(
            await waitUntil(() => {
              const rec = env2.globalStateMap.get("antigravityTether.savedMachineSettings.v2") as
                | { noProxy?: { addedEntries?: string[]; pendingWrite?: unknown } }
                | undefined;
              return Boolean(
                rec?.noProxy &&
                  rec.noProxy.pendingWrite === undefined &&
                  (rec.noProxy.addedEntries?.length ?? 0) === DEFAULT_NO_PROXY.length,
              );
            }),
            true,
            "M1: restarted controller must promote confirmed pendingWrite into addedEntries",
          );
          await (env2.commands.get("antigravityTether.disableAndCleanup")?.() as Promise<void>);
          assert.equal(
            env2.globalCfg["http.noProxy"],
            undefined,
            "M1: cleanup after post-write interruption must remove all Tether-written defaults",
          );
          await waitUntil(async () => !(await isPortOpen(p1)));
        } finally {
          env2.cleanup();
        }
      } finally {
        env1.cleanup();
      }
    }

    // M1 (pre-write interruption): only pendingWrite persisted (before http.noProxy ran),
    // user manually sets ["LOCALHOST", "corp.internal"] -> rebuilt controller cleanup preserves BOTH!
    {
      const p1 = await allocFreePort();
      const t1 = await allocFreePort();
      const env = createRemoteExtensionHarness(
        {
          "antigravityTether.remoteProxyPort": p1,
          "antigravityTether.tunnelPort": t1,
          "antigravityTether.autoConfigureHttpProxy": false,
          "http.noProxy": ["LOCALHOST", "corp.internal"],
        },
        {
          initialState: [
            [
              "antigravityTether.savedMachineSettings.v2",
              {
                proxy: { existed: false, original: undefined, lastWritten: `http://127.0.0.1:${p1}` },
                noProxy: {
                  existed: false,
                  original: undefined,
                  addedEntries: [],
                  pendingWrite: {
                    before: [],
                    target: [...DEFAULT_NO_PROXY],
                    added: [...DEFAULT_NO_PROXY],
                  },
                },
                portAttributes: {},
              },
            ],
          ],
        },
      );
      try {
        env.activate();
        assert.equal(
          await waitUntil(() => !env.globalStateMap.has("antigravityTether.savedMachineSettings.v2")),
          true,
          "M1: autoConfigureHttpProxy=false startup must reconcile & restore backup",
        );
        assert.deepEqual(
          env.globalCfg["http.noProxy"],
          ["LOCALHOST", "corp.internal"],
          "M1: pre-write interrupted pendingWrite must NOT delete user's manual LOCALHOST",
        );
        await (env.commands.get("antigravityTether.disableAndCleanup")?.() as Promise<void>);
        await waitUntil(async () => !(await isPortOpen(p1)));
      } finally {
        env.cleanup();
      }
    }
  });

  it("keeps http.noProxy recovery exact when user concurrently deletes corp.internal or adds lowercase localhost during pendingWrite staging", async () => {
    for (const scenario of ["delete-corp", "add-lowercase-localhost"] as const) {
      const p1 = await allocFreePort();
      const t1 = await allocFreePort();
      let mutatedOnce = false;
      let failConfirm = true;
      const initialNoProxy = scenario === "delete-corp" ? ["corp.internal"] : undefined;
      const env1 = createRemoteExtensionHarness(
        {
          "antigravityTether.remoteProxyPort": p1,
          "antigravityTether.tunnelPort": t1,
          "antigravityTether.autoConfigureHttpProxy": true,
          ...(initialNoProxy ? { "http.noProxy": initialNoProxy } : {}),
        },
        {
          hooks: {
            onStateUpdate: (_k, v) => {
              const rec = v as
                | {
                    noProxy?: { addedEntries?: string[]; pendingWrite?: { target?: string[]; added?: string[] } };
                  }
                | undefined;
              if (!mutatedOnce && rec?.noProxy?.pendingWrite?.added && rec.noProxy.pendingWrite.added.length > 0) {
                mutatedOnce = true;
                if (scenario === "delete-corp") {
                  delete env1.globalCfg["http.noProxy"];
                } else {
                  env1.globalCfg["http.noProxy"] = ["localhost"];
                }
                return;
              }
              if (
                mutatedOnce &&
                failConfirm &&
                rec?.noProxy &&
                rec.noProxy.pendingWrite === undefined &&
                Array.isArray(rec.noProxy.addedEntries) &&
                rec.noProxy.addedEntries.length > 0
              ) {
                failConfirm = false;
                throw new Error(`sim-confirm-fail-${scenario}`);
              }
            },
          },
        },
      );
      try {
        env1.activate();
        assert.equal(await waitUntil(() => mutatedOnce && !failConfirm), true);
        const savedSnap = env1.globalStateMap.get("antigravityTether.savedMachineSettings.v2") as
          | { noProxy?: { addedEntries?: string[]; pendingWrite?: { target?: string[]; added?: string[] } } }
          | undefined;
        assert.ok(savedSnap?.noProxy?.pendingWrite, `M1 (${scenario}): updated pendingWrite must be persisted`);
        assert.equal(savedSnap?.noProxy?.addedEntries?.length, 0);
        if (scenario === "delete-corp") {
          assert.equal(savedSnap?.noProxy?.pendingWrite?.target?.includes("corp.internal"), false);
        } else {
          assert.equal(savedSnap?.noProxy?.pendingWrite?.added?.includes("localhost"), false);
        }

        const persistedCfg = { ...env1.globalCfg };
        const persistedState = [...env1.globalStateMap.entries()];
        env1.deactivate();

        const env2 = createRemoteExtensionHarness(persistedCfg, { initialState: persistedState });
        try {
          env2.activate();
          assert.equal(
            await waitUntil(() => {
              const r = env2.globalStateMap.get("antigravityTether.savedMachineSettings.v2") as
                | { noProxy?: { pendingWrite?: unknown; addedEntries?: string[] } }
                | undefined;
              return Boolean(
                r?.noProxy && r.noProxy.pendingWrite === undefined && (r.noProxy.addedEntries?.length ?? 0) > 0,
              );
            }),
            true,
          );
          await (env2.commands.get("antigravityTether.disableAndCleanup")?.() as Promise<void>);
          if (scenario === "delete-corp") {
            assert.equal(
              env2.globalCfg["http.noProxy"],
              undefined,
              "M1 (delete-corp): all 8 defaults must be cleaned up after restart",
            );
          } else {
            assert.deepEqual(
              env2.globalCfg["http.noProxy"],
              ["localhost"],
              "M1 (add-lowercase-localhost): user's lowercase localhost must survive cleanup after restart",
            );
          }
          await waitUntil(async () => !(await isPortOpen(p1)));
        } finally {
          env2.cleanup();
        }
      } finally {
        env1.cleanup();
      }
    }
  });

  it("preserves concurrent edits during port-switch rollback and surfaces SettingsRollbackError failedKeys", async () => {
    const p1 = await allocFreePort();
    const t1 = await allocFreePort();
    const p2 = await allocFreePort();
    const t2 = await allocFreePort();
    let failP2 = false;
    let failAutoRb = false;
    let failIdleRb = false;
    let failSecondWrite = false;
    let injectedConcurrentIdle = false;
    const env = createRemoteExtensionHarness(
      {
        "antigravityTether.remoteProxyPort": p1,
        "antigravityTether.tunnelPort": t1,
        "antigravityTether.autoConfigureHttpProxy": false,
      },
      {
        hooks: {
          onConfigUpdate: (full, val, cfg) => {
            if (failP2 && full === "http.proxy" && val === `http://127.0.0.1:${p2}`) {
              failP2 = false;
              if (!injectedConcurrentIdle) {
                injectedConcurrentIdle = true;
                cfg["antigravityTether.remoteIdleTimeoutMinutes"] = 39;
              }
              throw new Error("sim-p2-proxy-fail");
            }
            if (failAutoRb && full === "antigravityTether.autoConfigureHttpProxy" && val === false) {
              failAutoRb = false;
              throw new Error("sim-auto-rb-fail");
            }
            if (failSecondWrite && full === "antigravityTether.autoConfigureHttpProxy" && val === true) {
              failSecondWrite = false;
              throw new Error("sim-second-write-fail");
            }
            if (failIdleRb && full === "antigravityTether.remoteIdleTimeoutMinutes" && val === undefined) {
              failIdleRb = false;
              throw new Error("sim-idle-rb-fail");
            }
          },
        },
      },
    );
    try {
      env.activate();
      assert.equal(await waitUntil(() => isPortOpen(p1)), true);
      env.commands.get("antigravityTether.openPanel")?.();
      const bridge = env.getPanelBridge();
      assert.ok(bridge);

      // Concurrent remoteIdleTimeoutMinutes = 39 preserved on failed port switch rollback!
      failP2 = true;
      failAutoRb = true;
      await assert.rejects(
        () =>
          bridge.onSaveRemoteSettings({
            remoteProxyPort: p2,
            tunnelPort: t2,
            remoteIdleTimeoutMinutes: 22,
            bootQueueTimeoutMs: 12_000,
            autoConfigureHttpProxy: true,
          }),
        /partial settings rollback failed for: autoConfigureHttpProxy/,
      );
      assert.equal(env.globalCfg["antigravityTether.remoteProxyPort"], p1);
      assert.equal(env.globalCfg["antigravityTether.tunnelPort"], t1);
      assert.equal(
        env.globalCfg["antigravityTether.remoteIdleTimeoutMinutes"],
        39,
        "M3: rollback must skip keys concurrently edited to 39 (!== writtenValue 22)",
      );
      assert.equal(await waitUntil(() => isPortOpen(p1)), true);
      assert.equal(await waitUntil(async () => !(await isPortOpen(p2))), true);

      // L1: writeChangedRemoteSettings write failure + rollback failure surfaces SettingsRollbackError with failedKeys
      delete env.globalCfg["antigravityTether.remoteIdleTimeoutMinutes"];
      env.globalCfg["antigravityTether.autoConfigureHttpProxy"] = false;
      failSecondWrite = true;
      failIdleRb = true;
      await assert.rejects(
        () =>
          bridge.onSaveRemoteSettings({
            remoteProxyPort: p1,
            tunnelPort: t1,
            remoteIdleTimeoutMinutes: 25,
            bootQueueTimeoutMs: 12_000,
            autoConfigureHttpProxy: true,
          }),
        (err: unknown) =>
          err instanceof Error &&
          err.name === "SettingsRollbackError" &&
          /partial settings rollback failed for: remoteIdleTimeoutMinutes/.test(err.message),
      );

      await (env.commands.get("antigravityTether.disableAndCleanup")?.() as Promise<void>);
      await waitUntil(async () => !(await isPortOpen(p1)));
    } finally {
      env.cleanup();
    }
  });

  it("applies surviving non-port edits after failed port switches, skips deleted explicit keys matching manifest default, and retires stale offline tunnelPort attributes", async () => {
    // M2 (IDE Settings & Panel surviving non-port edits) & M3 (deleted explicit key matching manifest default)
    {
      const p1 = await allocFreePort();
      const t1 = await allocFreePort();
      const t2 = await allocFreePort();
      const p2 = await allocFreePort();
      const uid = typeof process.getuid === "function" ? process.getuid() : 1000;
      const managedSock = getDaemonSocketPath(uid, p1);
      let deleteAutoDuringSwitch = false;
      let enableAutoDuringPanelFail = false;
      const env = createRemoteExtensionHarness(
        {
          "antigravityTether.remoteProxyPort": p1,
          "antigravityTether.tunnelPort": t1,
          "antigravityTether.autoConfigureHttpProxy": true,
        },
        {
          hooks: {
            onConfigUpdate: (full, val, cfg) => {
              if (deleteAutoDuringSwitch && full === "http.proxy" && val === `http://127.0.0.1:${p2}`) {
                deleteAutoDuringSwitch = false;
                // M3: User deletes explicit autoConfigureHttpProxy key (manifest default is `true`)
                delete cfg["antigravityTether.autoConfigureHttpProxy"];
                throw new Error("sim-m3-switch-fail");
              }
              if (enableAutoDuringPanelFail && full === "antigravityTether.remoteProxyPort" && val === p1) {
                enableAutoDuringPanelFail = false;
                // M2 (Panel): User enables autoConfigureHttpProxy=true via IDE while Panel rollback is suppressed
                cfg["antigravityTether.autoConfigureHttpProxy"] = true;
              }
            },
          },
        },
      );
      let winBSock: net.Socket | null = null;
      try {
        env.activate();
        assert.equal(await waitUntil(() => env.globalCfg["http.proxy"] === `http://127.0.0.1:${p1}`), true);

        // Attach Standby B so port switches are rejected
        const winB = await connectUds(managedSock);
        winBSock = winB.socket;
        sendNdjson(winB.socket, {
          type: "HELLO",
          windowId: "standby-m2",
          pid: process.pid,
          expectedProxyPort: p1,
          expectedTunnelPort: t1,
          protocolVersion: PROTOCOL_VERSION,
        });
        await winB.waitFor((m) => m.type === "WELCOME");

        // M2 (IDE Settings): single edit changes tunnelPort -> t2 AND autoConfigureHttpProxy -> false
        env.globalCfg["antigravityTether.tunnelPort"] = t2;
        env.globalCfg["antigravityTether.autoConfigureHttpProxy"] = false;
        env.fireConfigChange();
        assert.equal(
          await waitUntil(
            () =>
              env.globalCfg["antigravityTether.tunnelPort"] === t1 &&
              env.globalCfg["antigravityTether.autoConfigureHttpProxy"] === false &&
              env.globalCfg["http.proxy"] === undefined,
            4_000,
          ),
          true,
          "M2 (IDE Settings): surviving autoConfigureHttpProxy=false must clean up Machine http.proxy",
        );

        // M2 (Panel): Panel port switch rejected; while rollback runs (events suppressed), user turns
        // autoConfigureHttpProxy=true in IDE -> rollback preserves true AND configures Machine http.proxy!
        env.commands.get("antigravityTether.openPanel")?.();
        const bridge = env.getPanelBridge();
        assert.ok(bridge);
        enableAutoDuringPanelFail = true;
        await assert.rejects(
          () =>
            bridge.onSaveRemoteSettings({
              remoteProxyPort: p2,
              tunnelPort: t1,
              remoteIdleTimeoutMinutes: 15,
              bootQueueTimeoutMs: 12_000,
              autoConfigureHttpProxy: false,
            }),
          /another window|另一窗口/i,
        );
        assert.equal(env.globalCfg["antigravityTether.remoteProxyPort"], p1);
        assert.equal(env.globalCfg["antigravityTether.autoConfigureHttpProxy"], true);
        assert.equal(
          env.globalCfg["http.proxy"],
          `http://127.0.0.1:${p1}`,
          "M2 (Panel): surviving autoConfigureHttpProxy=true must take effect & configure Machine http.proxy",
        );

        // Reset autoConfigureHttpProxy to false, disconnect Standby B, then run M3 deletion test
        env.globalCfg["antigravityTether.autoConfigureHttpProxy"] = false;
        env.fireConfigChange();
        assert.equal(await waitUntil(() => env.globalCfg["http.proxy"] === undefined), true);
        winB.socket.destroy();
        winBSock = null;
        assert.equal(
          await waitUntil(async () => {
            const probe = await connectUds(managedSock);
            sendNdjson(probe.socket, { type: "GET_STATUS", requestId: "m3-chk" });
            const st = await probe.waitFor((m) => m.type === "STATUS_UPDATE" && m.requestId === "m3-chk");
            probe.socket.destroy();
            return st.type === "STATUS_UPDATE" && st.status.connectedWindows === 1;
          }),
          true,
        );

        // M3: Explicit autoConfigureHttpProxy=false -> Panel saves true + p2 -> user deletes key
        // (schema default is true!) while switch fails -> rollback MUST skip deleted key!
        deleteAutoDuringSwitch = true;
        await assert.rejects(
          () =>
            bridge.onSaveRemoteSettings({
              remoteProxyPort: p2,
              tunnelPort: t1,
              remoteIdleTimeoutMinutes: 15,
              bootQueueTimeoutMs: 12_000,
              autoConfigureHttpProxy: true,
            }),
          /sim-m3-switch-fail/,
        );
        assert.equal(env.globalCfg["antigravityTether.remoteProxyPort"], p1);
        assert.equal(
          Object.prototype.hasOwnProperty.call(env.globalCfg, "antigravityTether.autoConfigureHttpProxy"),
          false,
          "M3: rollback must skip key deleted by user even when manifest default equals written value true",
        );

        await (env.commands.get("antigravityTether.disableAndCleanup")?.() as Promise<void>);
        await waitUntil(async () => !(await isPortOpen(p1)));
      } finally {
        winBSock?.destroy();
        env.cleanup();
      }
    }

    // M5: offline tunnelPort edit retires stale t1 from remote.portsAttributes
    {
      const p1 = await allocFreePort();
      const t1 = await allocFreePort();
      const t2 = await allocFreePort();
      const sharedState: Array<[string, unknown]> = [];
      const env1 = createRemoteExtensionHarness({
        "antigravityTether.remoteProxyPort": p1,
        "antigravityTether.tunnelPort": t1,
        "antigravityTether.autoConfigureHttpProxy": true,
      });
      try {
        env1.activate();
        assert.equal(
          await waitUntil(() => {
            const attrs = env1.globalCfg["remote.portsAttributes"] as Record<string, unknown> | undefined;
            return Boolean(attrs && attrs[String(t1)]);
          }),
          true,
        );
        for (const entry of env1.globalStateMap.entries()) {
          sharedState.push(entry);
        }
        const savedAttrsBefore = env1.globalCfg["remote.portsAttributes"] as Record<string, unknown>;
        env1.deactivate();

        const env2 = createRemoteExtensionHarness(
          {
            "antigravityTether.remoteProxyPort": p1,
            "antigravityTether.tunnelPort": t2,
            "antigravityTether.autoConfigureHttpProxy": true,
            "remote.portsAttributes": { ...savedAttrsBefore },
          },
          { initialState: sharedState },
        );
        try {
          env2.activate();
          assert.equal(
            await waitUntil(() => {
              const attrs = env2.globalCfg["remote.portsAttributes"] as Record<string, unknown> | undefined;
              return Boolean(attrs && attrs[String(t2)] && !attrs[String(t1)]);
            }),
            true,
            "M5: stale t1 must be retired and only t2 managed",
          );
          await (env2.commands.get("antigravityTether.disableAndCleanup")?.() as Promise<void>);
          await waitUntil(async () => !(await isPortOpen(p1)));
        } finally {
          env2.cleanup();
        }
      } finally {
        env1.cleanup();
      }
    }
  });
});
