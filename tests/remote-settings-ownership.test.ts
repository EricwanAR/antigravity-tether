import assert from "node:assert/strict";
import net from "node:net";
import { describe, it } from "node:test";
import {
  allocFreePort,
  createRemoteExtensionHarness,
  isPortOpen,
  waitUntil,
} from "./helpers/remote-ext-harness.ts";

describe("Machine settings ownership and fault recovery", () => {
  it("never touches unowned http.proxy or remote.portsAttributes during disableAndCleanup", async () => {
    const p1 = await allocFreePort();
    const t1 = await allocFreePort();
    const env = createRemoteExtensionHarness(
      {
        "antigravityTether.remoteProxyPort": p1,
        "antigravityTether.tunnelPort": t1,
        "antigravityTether.autoConfigureHttpProxy": false,
        "http.proxy": `http://127.0.0.1:${p1}`,
        "remote.portsAttributes": {
          [String(t1)]: { label: "UserDefined", onAutoForward: "silent", protocol: "https" },
        },
      },
      { version: "0.2.2" },
    );
    try {
      env.activate();
      assert.equal(await waitUntil(() => isPortOpen(p1)), true, "Scenario A daemon should listen");
      await (env.commands.get("antigravityTether.disableAndCleanup")?.() as Promise<void>);
      assert.equal(env.globalCfg["http.proxy"], `http://127.0.0.1:${p1}`, "H4: unowned http.proxy must stay intact");
      assert.deepEqual(
        (env.globalCfg["remote.portsAttributes"] as Record<string, unknown>)[String(t1)],
        { label: "UserDefined", onAutoForward: "silent", protocol: "https" },
        "H4: unowned onAutoForward must stay intact",
      );
      await waitUntil(async () => !(await isPortOpen(p1)));
    } finally {
      env.cleanup();
    }
  });

  it("does not storm-reconnect on persistent portsAttributes failure and pre-persists V2 backup before throwing", async () => {
    const p1 = await allocFreePort();
    const t1 = await allocFreePort();
    let udsConnectCount = 0;
    const origNetConnect = net.createConnection;
    net.createConnection = ((...args: unknown[]): net.Socket => {
      if (typeof args[0] === "string" && args[0].endsWith(".sock")) udsConnectCount += 1;
      return (origNetConnect as (...a: unknown[]) => net.Socket)(...args);
    }) as typeof net.createConnection;
    const env = createRemoteExtensionHarness(
      {
        "antigravityTether.remoteProxyPort": p1,
        "antigravityTether.tunnelPort": t1,
        "antigravityTether.autoConfigureHttpProxy": true,
      },
      {
        version: "0.2.2",
        hooks: {
          onConfigUpdate: (full) => {
            if (full === "remote.portsAttributes") throw new Error("readonly-settings");
          },
        },
      },
    );
    try {
      env.activate();
      assert.equal(
        await waitUntil(() => env.globalCfg["http.proxy"] === `http://127.0.0.1:${p1}`),
        true,
        "http.proxy written",
      );
      const initialConnects = udsConnectCount;
      await new Promise((r) => setTimeout(r, 1_300));
      net.createConnection = origNetConnect;
      assert.equal(
        udsConnectCount,
        initialConnects,
        "H2: persistent Machine config failure must NOT cause 1s reconnect storm",
      );
      assert.ok(
        env.globalStateMap.has("antigravityTether.savedMachineSettings.v2"),
        "M2: V2 backup must already exist before portsAttributes threw",
      );
      await (env.commands.get("antigravityTether.disableAndCleanup")?.() as Promise<void>);
      assert.equal(env.globalCfg["http.proxy"], undefined, "M2: pre-persisted backup restored http.proxy cleanly");
      await waitUntil(async () => !(await isPortOpen(p1)));
    } finally {
      net.createConnection = origNetConnect;
      env.cleanup();
    }
  });

  it("recovers old daemon when rollback cfg.update throws and restores all fields from a legacy v0.2.0 V2 snapshot", async () => {
    const p1 = await allocFreePort();
    const t1 = await allocFreePort();
    const p2 = await allocFreePort();
    let failProxyWrite = false;
    let failRollbackPortWrite = false;
    let proxyWriteFailed = false;
    let rollbackPortWriteFailed = false;
    const env = createRemoteExtensionHarness(
      {
        "antigravityTether.remoteProxyPort": p1,
        "antigravityTether.tunnelPort": t1,
        "antigravityTether.autoConfigureHttpProxy": true,
        "http.proxy": `http://127.0.0.1:${p1}`,
        "remote.portsAttributes": {
          [String(t1)]: {
            label: "Antigravity Tether Tunnel",
            protocol: "https",
            requireLocalPort: true,
            onAutoForward: "silent",
          },
        },
      },
      {
        version: "0.2.4",
        initialState: [
          [
            "antigravityTether.savedMachineSettings.v2",
            {
              proxy: { existed: false, original: undefined, lastWritten: `http://127.0.0.1:${p1}` },
              noProxy: { existed: true, original: ["corp.internal"], addedEntries: [] },
              portAttributes: {
                [String(t1)]: {
                  existed: true,
                  original: { label: "custom", protocol: "https", requireLocalPort: true, onAutoForward: "notify" },
                  lastWrittenLabel: "Antigravity Tether Tunnel",
                  originalHadLabel: true,
                  originalLabel: "custom",
                  originalHadOnAutoForward: true,
                  originalOnAutoForward: "notify",
                  lastWrittenOnAutoForward: "silent",
                },
              },
            },
          ],
        ],
        hooks: {
          onConfigUpdate: (full, val) => {
            if (failProxyWrite && full === "http.proxy") {
              failProxyWrite = false;
              proxyWriteFailed = true;
              throw new Error("sim-http-proxy-write-fail");
            }
            if (failRollbackPortWrite && full === "antigravityTether.remoteProxyPort" && val === p1) {
              failRollbackPortWrite = false;
              rollbackPortWriteFailed = true;
              throw new Error("sim-rollback-port-write-fail");
            }
          },
        },
      },
    );
    try {
      env.activate();
      assert.equal(await waitUntil(() => isPortOpen(p1)), true, "Scenario C initial daemon running");

      // H3: Fail new port switch AND fail rollback remoteProxyPort write -> old daemon p1 MUST STILL recover!
      failProxyWrite = true;
      failRollbackPortWrite = true;
      env.globalCfg["antigravityTether.remoteProxyPort"] = p2;
      env.fireConfigChange();
      assert.equal(
        await waitUntil(() => proxyWriteFailed && rollbackPortWriteFailed, 4_000),
        true,
        "H3: BOTH failProxyWrite and failRollbackPortWrite hooks must actually fire",
      );
      assert.equal(proxyWriteFailed, true, "H3: failProxyWrite hook must actually fire during port switch");
      assert.equal(rollbackPortWriteFailed, true, "H3: failRollbackPortWrite hook must actually fire during rollback");
      assert.equal(
        await waitUntil(() => isPortOpen(p1), 3_000),
        true,
        "H3: old daemon p1 must be recovered even when rollback cfg.update throws",
      );
      assert.equal(
        await waitUntil(async () => !(await isPortOpen(p2)), 3_000),
        true,
        "H3: new port p2 must be stopped after rollback",
      );

      // M1: Turn autoConfigureHttpProxy false -> recovers ALL 4 fields from v0.2.0 V2 snapshot!
      env.globalCfg["antigravityTether.remoteProxyPort"] = p1;
      env.globalCfg["antigravityTether.autoConfigureHttpProxy"] = false;
      env.fireConfigChange();
      assert.equal(await waitUntil(() => env.globalCfg["http.proxy"] === undefined), true, "M1/H6: http.proxy cleared");
      assert.deepEqual(
        (env.globalCfg["remote.portsAttributes"] as Record<string, unknown>)[String(t1)],
        { label: "custom", protocol: "https", requireLocalPort: true, onAutoForward: "notify" },
        "M1: all 4 original fields from legacy v0.2.0 V2 snapshot must be restored",
      );

      await (env.commands.get("antigravityTether.disableAndCleanup")?.() as Promise<void>);
      await waitUntil(async () => !(await isPortOpen(p1)));
    } finally {
      env.cleanup();
    }
  });

  it("shuts down daemon and retains backup when restore fails during disable, then boots on new port saved while disabled", async () => {
    const p1 = await allocFreePort();
    const t1 = await allocFreePort();
    const p3 = await allocFreePort();
    let failRestoreProxy = false;
    const env = createRemoteExtensionHarness(
      {
        "antigravityTether.remoteProxyPort": p1,
        "antigravityTether.tunnelPort": t1,
        "antigravityTether.autoConfigureHttpProxy": true,
      },
      {
        version: "0.2.4",
        hooks: {
          onConfigUpdate: (full, val) => {
            if (failRestoreProxy && full === "http.proxy" && val === undefined) {
              failRestoreProxy = false;
              throw new Error("sim-restore-fail");
            }
          },
        },
      },
    );
    try {
      env.activate();
      assert.equal(await waitUntil(() => env.globalCfg["http.proxy"] === `http://127.0.0.1:${p1}`), true);

      // M4: Fail http.proxy restore during disableAndCleanup -> daemon MUST STILL shut down and backup retained!
      failRestoreProxy = true;
      await (env.commands.get("antigravityTether.disableAndCleanup")?.() as Promise<void>);
      assert.equal(
        await waitUntil(async () => !(await isPortOpen(p1))),
        true,
        "M4: daemon must shut down even when restoreMachineSettings throws",
      );
      assert.ok(
        env.globalStateMap.has("antigravityTether.savedMachineSettings.v2"),
        "M4: backup retained after failed restore",
      );

      // M3: Save new port p3 while disabled via panel bridge -> re-enable boots on p3!
      env.commands.get("antigravityTether.openPanel")?.();
      const bridge = env.getPanelBridge();
      assert.ok(bridge, "Panel bridge captured");
      const saveRes = await bridge.onSaveRemoteSettings({
        remoteProxyPort: p3,
        tunnelPort: t1,
        remoteIdleTimeoutMinutes: 15,
        bootQueueTimeoutMs: 12000,
        autoConfigureHttpProxy: false,
      });
      assert.equal(saveRes.pendingEnable, true, "M3: saving while disabled reports pendingEnable");
      await bridge.onReconnect();
      assert.equal(
        await waitUntil(() => isPortOpen(p3), 3_000),
        true,
        "M3: re-enabling must boot daemon on newly saved port p3",
      );

      await (env.commands.get("antigravityTether.disableAndCleanup")?.() as Promise<void>);
      await waitUntil(async () => !(await isPortOpen(p3)));
    } finally {
      env.cleanup();
    }
  });

  it("preserves concurrent portsAttributes edits, skips http.proxy writes on logLevel change, serializes toggleRoutingMode, and keeps confirmed lastWritten on failed port switch", async () => {
    const p1 = await allocFreePort();
    const t1 = await allocFreePort();
    const p2 = await allocFreePort();
    let httpProxyWrites = 0;
    let failP2ProxyWrite = false;
    let p2ProxyWriteFailed = false;
    let injectPort5000OnPortsAttrRead = false;

    const env = createRemoteExtensionHarness(
      {
        "antigravityTether.remoteProxyPort": p1,
        "antigravityTether.tunnelPort": t1,
        "antigravityTether.autoConfigureHttpProxy": true,
        "antigravityTether.proxyAgentTerminal": false,
        "antigravityTether.routingMode": "auto",
        "antigravityTether.logLevel": "info",
      },
      {
        version: "0.2.3",
        hooks: {
          onInspect: (full, cfg) => {
            if (injectPort5000OnPortsAttrRead && full === "remote.portsAttributes") {
              injectPort5000OnPortsAttrRead = false;
              const existing = (cfg["remote.portsAttributes"] ?? {}) as Record<string, unknown>;
              cfg["remote.portsAttributes"] = { ...existing, "5000": { label: "App" } };
            }
          },
          onConfigUpdate: (full, val) => {
            if (full === "http.proxy") {
              httpProxyWrites += 1;
              if (failP2ProxyWrite && val === `http://127.0.0.1:${p2}`) {
                failP2ProxyWrite = false;
                p2ProxyWriteFailed = true;
                throw new Error("injected-p2-proxy-write-fail");
              }
            }
          },
        },
      },
    );
    try {
      injectPort5000OnPortsAttrRead = true;
      env.activate();
      assert.equal(await waitUntil(() => env.globalCfg["http.proxy"] === `http://127.0.0.1:${p1}`), true);
      assert.equal(
        ((env.globalCfg["remote.portsAttributes"] as Record<string, { label?: string }>)["5000"])?.label,
        "App",
        "#6: concurrent port 5000 MUST be preserved",
      );

      const writesBeforeLog = httpProxyWrites;
      env.globalCfg["antigravityTether.logLevel"] = "debug";
      env.fireConfigChange();
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(httpProxyWrites, writesBeforeLog, "Convergence #2: logLevel change must skip Machine http.proxy write");

      assert.equal(env.globalCfg["antigravityTether.routingMode"], "auto");
      await Promise.all([
        env.commands.get("antigravityTether.toggleRoutingMode")?.() as Promise<void>,
        env.commands.get("antigravityTether.toggleRoutingMode")?.() as Promise<void>,
      ]);
      assert.equal(env.globalCfg["antigravityTether.routingMode"], "auto", "#9: double concurrent toggle must return to auto");

      const savedBefore = env.globalStateMap.get("antigravityTether.savedMachineSettings.v2") as {
        proxy: { lastWritten?: string };
      };
      assert.ok(savedBefore);
      assert.equal(savedBefore.proxy.lastWritten, `http://127.0.0.1:${p1}`);
      failP2ProxyWrite = true;
      env.globalCfg["antigravityTether.remoteProxyPort"] = p2;
      env.fireConfigChange();
      assert.equal(
        await waitUntil(() => p2ProxyWriteFailed && isPortOpen(p1), 4_000),
        true,
        "#2: p2 proxy write must fail and p1 recover",
      );
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(env.globalCfg["http.proxy"], `http://127.0.0.1:${p1}`, "#2: http.proxy remains p1 after failed p2 write");
      const savedAfterFail = env.globalStateMap.get("antigravityTether.savedMachineSettings.v2") as {
        proxy: { lastWritten?: string };
      };
      assert.equal(savedAfterFail.proxy.lastWritten, `http://127.0.0.1:${p1}`, "#2: lastWritten stays confirmed p1");
      await (env.commands.get("antigravityTether.disableAndCleanup")?.() as Promise<void>);
      assert.equal(env.globalCfg["http.proxy"], undefined, "#2: disableAndCleanup must restore p1 back to original undefined");
      assert.equal(env.globalStateMap.has("antigravityTether.savedMachineSettings.v2"), false, "#2: backup must be deleted after restore");
      assert.equal(await waitUntil(async () => !(await isPortOpen(p1))), true);
    } finally {
      env.cleanup();
    }
  });

  it("reverts unset keys to undefined on write failure and converges autoConfigureHttpProxy across failed restore and re-save", async () => {
    const p1 = await allocFreePort();
    const t1 = await allocFreePort();
    let failRestoreUnset = false;
    let restoreFailedOnce = false;
    let failIdleWrite = false;
    let proxyWriteCount = 0;

    const env = createRemoteExtensionHarness(
      {
        "antigravityTether.remoteProxyPort": p1,
        "antigravityTether.tunnelPort": t1,
        "antigravityTether.autoConfigureHttpProxy": true,
      },
      {
        version: "0.2.3",
        hooks: {
          onConfigUpdate: (full, val) => {
            if (full === "http.proxy") {
              proxyWriteCount += 1;
              if (failRestoreUnset && val === undefined) {
                failRestoreUnset = false;
                restoreFailedOnce = true;
                throw new Error("sim-restore-fail-on-false");
              }
            }
            if (failIdleWrite && full === "antigravityTether.autoConfigureHttpProxy" && val === false) {
              failIdleWrite = false;
              throw new Error("sim-second-setting-write-fail");
            }
          },
        },
      },
    );
    try {
      env.activate();
      assert.equal(await waitUntil(() => env.globalCfg["http.proxy"] === `http://127.0.0.1:${p1}`), true);

      env.commands.get("antigravityTether.openPanel")?.();
      const bridge = env.getPanelBridge();
      assert.ok(bridge);

      assert.equal("antigravityTether.remoteIdleTimeoutMinutes" in env.globalCfg, false);
      failIdleWrite = true;
      await assert.rejects(
        () =>
          bridge.onSaveRemoteSettings({
            remoteProxyPort: p1,
            tunnelPort: t1,
            remoteIdleTimeoutMinutes: 30,
            bootQueueTimeoutMs: 12000,
            autoConfigureHttpProxy: false,
          }),
        /sim-second-setting-write-fail/,
      );
      assert.equal(
        env.globalCfg["antigravityTether.remoteIdleTimeoutMinutes"],
        undefined,
        "#4: previously-unset key must revert to undefined",
      );
      assert.equal("antigravityTether.remoteIdleTimeoutMinutes" in env.globalCfg, false);

      failRestoreUnset = true;
      await assert.rejects(
        () =>
          bridge.onSaveRemoteSettings({
            remoteProxyPort: p1,
            tunnelPort: t1,
            remoteIdleTimeoutMinutes: 15,
            bootQueueTimeoutMs: 12000,
            autoConfigureHttpProxy: false,
          }),
        /sim-restore-fail-on-false/,
      );
      assert.equal(restoreFailedOnce, true);
      assert.equal(env.globalCfg["antigravityTether.autoConfigureHttpProxy"], false, "#4: disk reflects false");

      const writesBeforeResave = proxyWriteCount;
      await bridge.onSaveRemoteSettings({
        remoteProxyPort: p1,
        tunnelPort: t1,
        remoteIdleTimeoutMinutes: 15,
        bootQueueTimeoutMs: 12000,
        autoConfigureHttpProxy: true,
      });
      assert.equal(env.globalCfg["antigravityTether.autoConfigureHttpProxy"], true, "#4: re-save MUST write true to disk");
      assert.equal(env.globalCfg["http.proxy"], `http://127.0.0.1:${p1}`, "#4: Machine http.proxy converged");
      assert.equal(proxyWriteCount, writesBeforeResave, "#4: http.proxy already p1 so converged cleanly without error");

      await bridge.onSaveRemoteSettings({
        remoteProxyPort: p1,
        tunnelPort: t1,
        remoteIdleTimeoutMinutes: 15,
        bootQueueTimeoutMs: 12000,
        autoConfigureHttpProxy: false,
      });
      assert.equal(env.globalCfg["http.proxy"], undefined, "#4: subsequent true->false restores http.proxy cleanly");

      await (env.commands.get("antigravityTether.disableAndCleanup")?.() as Promise<void>);
      assert.equal(await waitUntil(async () => !(await isPortOpen(p1))), true);
    } finally {
      env.cleanup();
    }
  });

  it("cleans up stranded old http.proxy and clears backup on re-enable after failed disable and offline port change", async () => {
    const p1 = await allocFreePort();
    const t1 = await allocFreePort();
    const p2 = await allocFreePort();
    let failDisableRestore = false;

    const env = createRemoteExtensionHarness(
      {
        "antigravityTether.remoteProxyPort": p1,
        "antigravityTether.tunnelPort": t1,
        "antigravityTether.autoConfigureHttpProxy": true,
      },
      {
        version: "0.2.3",
        hooks: {
          onConfigUpdate: (full, val) => {
            if (failDisableRestore && full === "http.proxy" && val === undefined) {
              failDisableRestore = false;
              throw new Error("sim-disable-restore-fail");
            }
          },
        },
      },
    );
    try {
      env.activate();
      assert.equal(await waitUntil(() => env.globalCfg["http.proxy"] === `http://127.0.0.1:${p1}`), true);

      failDisableRestore = true;
      await (env.commands.get("antigravityTether.disableAndCleanup")?.() as Promise<void>);
      assert.equal(await waitUntil(async () => !(await isPortOpen(p1))), true);
      assert.equal(env.globalCfg["http.proxy"], `http://127.0.0.1:${p1}`, "#5: old http.proxy stranded after failed disable");
      assert.ok(env.globalStateMap.has("antigravityTether.savedMachineSettings.v2"), "#5: backup retained");

      env.commands.get("antigravityTether.openPanel")?.();
      const bridge = env.getPanelBridge();
      assert.ok(bridge);
      const saveRes = await bridge.onSaveRemoteSettings({
        remoteProxyPort: p2,
        tunnelPort: t1,
        remoteIdleTimeoutMinutes: 15,
        bootQueueTimeoutMs: 12000,
        autoConfigureHttpProxy: false,
      });
      assert.equal(saveRes.pendingEnable, true);

      await bridge.onReconnect();
      assert.equal(await waitUntil(() => isPortOpen(p2), 4_000), true, "#5: re-enable boots daemon on p2");
      assert.equal(
        await waitUntil(() => env.globalCfg["http.proxy"] === undefined, 3_000),
        true,
        "#5: stranded old http.proxy restored on re-enable",
      );
      assert.equal(env.globalStateMap.has("antigravityTether.savedMachineSettings.v2"), false, "#5: backup cleared on re-enable");

      await (env.commands.get("antigravityTether.disableAndCleanup")?.() as Promise<void>);
      assert.equal(await waitUntil(async () => !(await isPortOpen(p2))), true);
    } finally {
      env.cleanup();
    }
  });
});
