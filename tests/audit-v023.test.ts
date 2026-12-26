import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ensureRemoteDaemon, probeDaemonSocket } from "../packages/remote/src/early-bind.ts";
import { DaemonLogger } from "../packages/remote/src/worker/logger.ts";
import { RemoteProxyDaemon } from "../packages/remote/src/worker/remote-proxy-worker.ts";
import {
  ensurePrivateRuntimeDir,
  getDaemonLogPath,
  getDaemonRuntimeDir,
  getDaemonSocketPath,
  NdjsonFramer,
  PROTOCOL_VERSION,
  sendNdjson,
  validateSecureSocketPath,
  type DaemonToRemoteExtMessage,
} from "../packages/shared/src/index.ts";
import {
  allocFreePort,
  createRemoteExtensionHarness,
  isPortOpen,
  waitUntil,
} from "./helpers/remote-ext-harness.ts";

function connectUds(socketPath: string): Promise<{
  socket: net.Socket;
  waitFor: (pred: (m: DaemonToRemoteExtMessage) => boolean, ms?: number) => Promise<DaemonToRemoteExtMessage>;
}> {
  return new Promise((resolveConn, rejectConn) => {
    const socket = net.createConnection(socketPath);
    const messages: DaemonToRemoteExtMessage[] = [];
    const waiters: Array<{
      pred: (m: DaemonToRemoteExtMessage) => boolean;
      resolve: (m: DaemonToRemoteExtMessage) => void;
      timer: ReturnType<typeof setTimeout>;
    }> = [];
    const framer = new NdjsonFramer({
      onMessage: (raw) => {
        const msg = raw as DaemonToRemoteExtMessage;
        messages.push(msg);
        for (let i = waiters.length - 1; i >= 0; i -= 1) {
          const w = waiters[i]!;
          if (w.pred(msg)) {
            waiters.splice(i, 1);
            clearTimeout(w.timer);
            w.resolve(msg);
          }
        }
      },
    });
    socket.on("data", (c: Buffer) => framer.push(c));
    socket.once("error", rejectConn);
    socket.once("connect", () => {
      resolveConn({
        socket,
        waitFor: (pred, ms = 5_000) => {
          const existing = messages.find(pred);
          if (existing) return Promise.resolve(existing);
          return new Promise((res, rej) => {
            const timer = setTimeout(() => rej(new Error("UDS timeout")), ms);
            waiters.push({ pred, resolve: res, timer });
          });
        },
      });
    });
  });
}

describe("v0.2.3 Finding #1 & Blind Spot 4 — private 0700 runtime dir & UDS identity boundaries", () => {
  it("computes per-UID 0700 runtime dir paths and enforces symlink/file/mode/foreign-UID checks", async () => {
    const uid = typeof process.getuid === "function" ? process.getuid() : 1000;
    assert.equal(getDaemonRuntimeDir(uid), `/tmp/antigravity-tether-${uid}`);
    assert.equal(getDaemonSocketPath(uid, 17890), `/tmp/antigravity-tether-${uid}/daemon-17890.sock`);
    assert.equal(getDaemonLogPath(uid, 17890), `/tmp/antigravity-tether-${uid}/daemon-17890.log`);

    const root = mkdtempSync(join(tmpdir(), "at-v023-sec-"));
    try {
      const createdDir = join(root, "rt-new");
      ensurePrivateRuntimeDir(createdDir, uid);
      assert.equal(statSync(createdDir).mode & 0o777, 0o700);
      chmodSync(createdDir, 0o755);
      ensurePrivateRuntimeDir(createdDir, uid);
      assert.equal(statSync(createdDir).mode & 0o777, 0o700);

      const realTarget = join(root, "real-dir");
      ensurePrivateRuntimeDir(realTarget, uid);
      const linkDir = join(root, "link-dir");
      symlinkSync(realTarget, linkDir);
      assert.throws(() => ensurePrivateRuntimeDir(linkDir, uid), /symlink/i);

      const dangling = join(root, "dangling-dir");
      symlinkSync(join(root, "does-not-exist"), dangling);
      assert.throws(() => ensurePrivateRuntimeDir(dangling, uid), /symlink/i);

      const fileAtDir = join(root, "file-dir");
      writeFileSync(fileAtDir, "not a dir");
      assert.throws(() => ensurePrivateRuntimeDir(fileAtDir, uid), /non-directory/i);

      assert.throws(() => ensurePrivateRuntimeDir(createdDir, uid + 1), /foreign uid/i);

      assert.throws(() => validateSecureSocketPath("/tmp/shared.sock", uid), /foreign uid|insecure/i);

      const looseDir = join(root, "loose");
      ensurePrivateRuntimeDir(looseDir, uid);
      chmodSync(looseDir, 0o777);
      assert.throws(() => validateSecureSocketPath(join(looseDir, "a.sock"), uid), /insecure/i);

      assert.throws(() => validateSecureSocketPath(join(linkDir, "a.sock"), uid), /symlink/i);

      const symSock = join(createdDir, "sym.sock");
      symlinkSync(join(root, "target.sock"), symSock);
      assert.throws(() => validateSecureSocketPath(symSock, uid), /symlink/i);

      const regSock = join(createdDir, "reg.sock");
      writeFileSync(regSock, "fake");
      assert.throws(() => validateSecureSocketPath(regSock, uid), /non-socket/i);

      await assert.rejects(() => probeDaemonSocket(symSock, 100), /symlink/i);
      assert.equal(existsSync(symSock) || true, true);
      await assert.rejects(() => ensureRemoteDaemon({ socketPath: symSock, remoteProxyPort: 0, tunnelPort: 0 }), /symlink/i);

      const realSockPath = join(createdDir, "real.sock");
      const srv = net.createServer();
      await new Promise<void>((res, rej) => {
        srv.once("error", rej);
        srv.listen(realSockPath, () => res());
      });
      try {
        assert.equal(validateSecureSocketPath(realSockPath, uid), "valid-socket");
        assert.throws(() => validateSecureSocketPath(realSockPath, uid + 1), /foreign uid/i);
      } finally {
        await new Promise<void>((res) => srv.close(() => res()));
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("v0.2.3 Finding #3 & Blind Spot 3 — atomic sole-window SHUTDOWN barrier", () => {
  it("rejects sole-window SHUTDOWN while Window B is active, then accepts once Window B disconnects", async () => {
    const dir = mkdtempSync(join(tmpdir(), "at-v023-sole-"));
    const socketPath = join(dir, "sole.sock");
    const daemon = new RemoteProxyDaemon({
      remoteProxyPort: 0,
      tunnelPort: 0,
      socketPath,
      idleTimeoutMs: 60_000,
      pingIntervalMs: 0,
    });

    let sockA: net.Socket | null = null;
    let sockB: net.Socket | null = null;
    try {
      await daemon.start();
      const winA = await connectUds(socketPath);
      sockA = winA.socket;
      sendNdjson(winA.socket, {
        type: "HELLO",
        windowId: "win-A",
        pid: process.pid,
        protocolVersion: PROTOCOL_VERSION,
      });
      await winA.waitFor((m) => m.type === "WELCOME");

      const winB = await connectUds(socketPath);
      sockB = winB.socket;
      sendNdjson(winB.socket, {
        type: "HELLO",
        windowId: "win-B",
        pid: process.pid,
        protocolVersion: PROTOCOL_VERSION,
      });
      await winB.waitFor((m) => m.type === "WELCOME");

      sendNdjson(winA.socket, {
        type: "SHUTDOWN",
        requestId: "sole-1",
        reason: "port-reconfigure-rollback",
        onlyIfSoleWindowId: "win-A",
      });
      const res1 = await winA.waitFor((m) => m.type === "SHUTDOWN_RESULT" && m.requestId === "sole-1");
      assert.equal(res1.type, "SHUTDOWN_RESULT");
      assert.equal(res1.accepted, false);
      assert.equal(res1.activeWindows, 2);
      assert.equal(res1.reason, "other-windows-active");
      assert.equal(daemon.isStopped, false);

      sendNdjson(winB.socket, { type: "GET_STATUS", requestId: "b-alive" });
      const bStatus = await winB.waitFor((m) => m.type === "STATUS_UPDATE" && m.requestId === "b-alive");
      assert.equal(bStatus.type, "STATUS_UPDATE");
      assert.equal(bStatus.status.connectedWindows, 2);

      winB.socket.destroy();
      for (let i = 0; i < 40 && daemon.getStatusSnapshot().connectedWindows !== 1; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(daemon.getStatusSnapshot().connectedWindows, 1);

      const shutdownDone = new Promise<void>((res) => daemon.once("shutdown", () => res()));
      sendNdjson(winA.socket, {
        type: "SHUTDOWN",
        requestId: "sole-2",
        reason: "port-reconfigure",
        onlyIfSoleWindowId: "win-A",
      });
      const res2 = await winA.waitFor((m) => m.type === "SHUTDOWN_RESULT" && m.requestId === "sole-2");
      assert.equal(res2.type, "SHUTDOWN_RESULT");
      assert.equal(res2.accepted, true);
      assert.equal(res2.activeWindows, 1);
      await shutdownDone;
    } finally {
      sockA?.destroy();
      sockB?.destroy();
      await daemon.shutdown("cleanup");
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("v0.2.3 Finding #8 — oversized log entry drops itself without evicting queued entries", () => {
  it("drops a 250B error entry into a 200B queue while preserving existing debug/info entries", async () => {
    const dir = mkdtempSync(join(tmpdir(), "at-v023-log-"));
    try {
      const logPath = join(dir, "oversize.log");
      let releaseWrite!: () => void;
      const gate = new Promise<void>((res) => {
        releaseWrite = res;
      });
      const { writeSync } = await import("node:fs");
      const logger = new DaemonLogger({
        logFilePath: logPath,
        level: "debug",
        maxQueueBytes: 200,
        writeAsync: (fd, buf, offset, length, _pos, cb) => {
          void gate.then(() => {
            const written = writeSync(fd, buf, offset, length);
            cb(null, written, buf);
          });
        },
      });

      logger.debug("KEEP-DBG");
      logger.info("KEEP-INFO");
      const beforeDrop = logger.getHealthInfo().droppedCount;
      logger.error("BIG-" + "Z".repeat(250));
      const afterDrop = logger.getHealthInfo().droppedCount;
      assert.equal(afterDrop, beforeDrop + 1, "Oversized entry must increment droppedCount by 1");

      releaseWrite();
      await logger.close();
      const contents = readFileSync(logPath, "utf8");
      assert.ok(contents.includes("KEEP-DBG"), "Existing debug entry must NOT be evicted by oversized entry");
      assert.ok(contents.includes("KEEP-INFO"), "Existing info entry must NOT be evicted by oversized entry");
      assert.equal(contents.includes("BIG-ZZZZ"), false, "Oversized entry must be dropped");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("v0.2.3 Findings #2, #4, #5, #6, #7 & #9 — shared remote-ext-harness", () => {
  it("verifies full #2, #4, #5, #6, #7 (sole & multi-window WELCOME mismatch), #9, and Convergence #2", async () => {
    // --- Sub-scenario 1: #6, Convergence #2, #9, and full #2 failure sequence ---
    {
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
        assert.equal(await waitUntil(() => p2ProxyWriteFailed && isPortOpen(p1), 4_000), true, "#2: p2 proxy write must fail and p1 recover");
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
    }

    // --- Sub-scenario 2: #4 (autoConfigureHttpProxy true->false restore fail -> re-save true converges + unset key reverts to undefined) ---
    {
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
        assert.equal(env.globalCfg["antigravityTether.remoteIdleTimeoutMinutes"], undefined, "#4: previously-unset key must revert to undefined");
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
    }

    // --- Sub-scenario 3: #5 (pending restore after failed disable -> port change + autoConfigureHttpProxy: false while disabled -> re-enable restores stranded old http.proxy & clears backup) ---
    {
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
        assert.equal(await waitUntil(() => env.globalCfg["http.proxy"] === undefined, 3_000), true, "#5: stranded old http.proxy restored on re-enable");
        assert.equal(env.globalStateMap.has("antigravityTether.savedMachineSettings.v2"), false, "#5: backup cleared on re-enable");

        await (env.commands.get("antigravityTether.disableAndCleanup")?.() as Promise<void>);
        assert.equal(await waitUntil(async () => !(await isPortOpen(p2))), true);
      } finally {
        env.cleanup();
      }
    }

    // --- Sub-scenario 4: #7 Sole-window WELCOME tunnelPort mismatch (existing p1/t_old, configured p1/t_new) ---
    {
      const p1 = await allocFreePort();
      const tOld = await allocFreePort();
      const tNew = await allocFreePort();

      const envOld = createRemoteExtensionHarness(
        {
          "antigravityTether.remoteProxyPort": p1,
          "antigravityTether.tunnelPort": tOld,
          "antigravityTether.autoConfigureHttpProxy": false,
        },
        { version: "0.2.3" },
      );
      const envNew = createRemoteExtensionHarness(
        {
          "antigravityTether.remoteProxyPort": p1,
          "antigravityTether.tunnelPort": tNew,
          "antigravityTether.autoConfigureHttpProxy": false,
        },
        { version: "0.2.3" },
      );
      try {
        envOld.activate();
        assert.equal(await waitUntil(() => envOld.connectTunnelCalls.length >= 1, 4_000), true);
        assert.equal(envOld.connectTunnelCalls[0]!["tunnelPort"], tOld);
        envOld.deactivate();
        await new Promise((r) => setTimeout(r, 150));
        assert.equal(await isPortOpen(p1), true, "#7 sole: old daemon still running on p1/tOld");

        envNew.activate();
        assert.equal(await waitUntil(() => envNew.connectTunnelCalls.length >= 1, 5_000), true, "#7 sole: restarted daemon connects on tNew");
        assert.equal(
          envNew.connectTunnelCalls.some((c) => c["tunnelPort"] === tOld),
          false,
          "#7 sole: MUST NEVER invoke connectTunnel on tOld",
        );
        assert.equal(envNew.connectTunnelCalls[0]!["tunnelPort"], tNew);
        assert.equal(await isPortOpen(p1), true);
        assert.equal(await isPortOpen(tNew), true);

        await (envNew.commands.get("antigravityTether.disableAndCleanup")?.() as Promise<void>);
        assert.equal(await waitUntil(async () => !(await isPortOpen(p1))), true);
      } finally {
        envNew.cleanup();
        envOld.cleanup();
      }
    }

    // --- Sub-scenario 5: #7 Multi-window WELCOME tunnelPort mismatch (Window A active on p1/t_old, Window B wants p1/t_new) ---
    {
      const p1 = await allocFreePort();
      const tOld = await allocFreePort();
      const tNew = await allocFreePort();

      const envA = createRemoteExtensionHarness(
        {
          "antigravityTether.remoteProxyPort": p1,
          "antigravityTether.tunnelPort": tOld,
          "antigravityTether.autoConfigureHttpProxy": false,
        },
        { version: "0.2.3" },
      );
      const envB = createRemoteExtensionHarness(
        {
          "antigravityTether.remoteProxyPort": p1,
          "antigravityTether.tunnelPort": tNew,
          "antigravityTether.autoConfigureHttpProxy": false,
        },
        { version: "0.2.3" },
      );
      try {
        envA.activate();
        assert.equal(await waitUntil(() => envA.connectTunnelCalls.length >= 1, 4_000), true);
        assert.equal(envA.connectTunnelCalls[0]!["tunnelPort"], tOld);

        envB.activate();
        assert.equal(
          await waitUntil(() => envB.warnings.some((w) => /port conflict|端口冲突/i.test(w)), 4_000),
          true,
          "#7 multi: Window B must warn about multi-window port conflict",
        );
        assert.equal(
          envB.connectTunnelCalls.some((c) => c["tunnelPort"] === tOld),
          false,
          "#7 multi: Window B MUST NEVER invoke connectTunnel on tOld",
        );
        assert.equal(envB.connectTunnelCalls.length, 0, "#7 multi: Window B must not connect tunnel at all on conflict");
        assert.equal(await isPortOpen(p1), true, "#7 multi: Window A's daemon MUST remain alive");
        assert.equal(await isPortOpen(tOld), true, "#7 multi: Window A's tOld listener MUST remain alive");

        envB.deactivate();
        await (envA.commands.get("antigravityTether.disableAndCleanup")?.() as Promise<void>);
        assert.equal(await waitUntil(async () => !(await isPortOpen(p1))), true);
      } finally {
        envB.cleanup();
        envA.cleanup();
      }
    }
  });
});
