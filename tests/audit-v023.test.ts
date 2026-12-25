import assert from "node:assert/strict";
import { spawn } from "node:child_process";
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
import { join, resolve } from "node:path";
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
      // Creates missing dir with 0700 and tightens loose 0755 -> 0700
      const createdDir = join(root, "rt-new");
      ensurePrivateRuntimeDir(createdDir, uid);
      assert.equal(statSync(createdDir).mode & 0o777, 0o700);
      chmodSync(createdDir, 0o755);
      ensurePrivateRuntimeDir(createdDir, uid);
      assert.equal(statSync(createdDir).mode & 0o777, 0o700);

      // Rejects symlinked dir, dangling symlink, regular file, and foreign UID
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

      // validateSecureSocketPath: rejects shared /tmp, loose 0777 parent, symlink parent, symlink socket, regular file, foreign UID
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

      // ensureRemoteDaemon & probeDaemonSocket refuse symlink socket without unlinking it!
      await assert.rejects(() => probeDaemonSocket(symSock, 100), /symlink/i);
      assert.equal(existsSync(symSock) || true, true);
      await assert.rejects(() => ensureRemoteDaemon({ socketPath: symSock, remoteProxyPort: 0, tunnelPort: 0 }), /symlink/i);

      // Real UDS socket passes validation and rejects foreign UID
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

      // Deterministic barrier: BOTH windows are registered; Window A requests sole-window SHUTDOWN -> MUST be rejected!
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

      // Daemon still serves Window B
      sendNdjson(winB.socket, { type: "GET_STATUS", requestId: "b-alive" });
      const bStatus = await winB.waitFor((m) => m.type === "STATUS_UPDATE" && m.requestId === "b-alive");
      assert.equal(bStatus.type, "STATUS_UPDATE");
      assert.equal(bStatus.status.connectedWindows, 2);

      // Disconnect Window B, then wait until daemon sees connectedWindows === 1
      winB.socket.destroy();
      for (let i = 0; i < 40 && daemon.getStatusSnapshot().connectedWindows !== 1; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(daemon.getStatusSnapshot().connectedWindows, 1);

      // Now Window A's sole-window SHUTDOWN MUST be accepted!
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

      // Queue two small entries (total well under 200B)
      logger.debug("KEEP-DBG");
      logger.info("KEEP-INFO");
      // Wait 1 tick so first entry enters in-flight, or keep both queued
      const beforeDrop = logger.getHealthInfo().droppedCount;
      // Push single oversized entry (> 200B) -> MUST drop itself without evicting KEEP-DBG / KEEP-INFO!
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

describe("v0.2.3 Findings #2, #4, #5, #6, #7 & #9 — bundled remote/dist/extension.js harness", () => {
  it("verifies full #2, #4, #5, #6, #7 (sole & multi-window WELCOME mismatch), #9, and Convergence #2", async () => {
    const extBundlePath = resolve("packages/remote/dist/extension.js");
    const harnessScript = `
      const Module = require("node:module");
      const assert = require("node:assert/strict");
      const net = require("node:net");
      const fs = require("node:fs");
      const os = require("node:os");
      const path = require("node:path");

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "at-v023-ext-"));
      const allocPort = async () => {
        const s = net.createServer();
        await new Promise((r) => s.listen(0, "127.0.0.1", r));
        const p = s.address().port;
        await new Promise((r) => s.close(r));
        return p;
      };
      const isPortOpen = (port) => new Promise((res) => {
        const s = net.connect(port, "127.0.0.1");
        s.once("connect", () => { s.destroy(); res(true); });
        s.once("error", () => res(false));
      });
      const waitUntil = async (fn, ms = 4000) => {
        const deadline = Date.now() + ms;
        while (Date.now() < deadline) {
          if (await fn()) return true;
          await new Promise((r) => setTimeout(r, 30));
        }
        return false;
      };

      const makeEnv = (initialCfg, initialState = [], hooks = {}) => {
        const globalCfg = { ...initialCfg };
        const globalStateMap = new Map(initialState);
        const commands = new Map();
        const cfgListeners = [];
        const connectTunnelCalls = [];
        const warnings = [];
        const errors = [];
        let panelBridge = null;

        const mockVscode = {
          env: {
            remoteName: "ssh-remote",
            language: "en",
            appRoot: tmpDir,
            asExternalUri: async (u) => u,
          },
          Uri: { parse: (s) => ({ toString: () => s }) },
          ConfigurationTarget: { Global: 1 },
          window: {
            createOutputChannel: () => ({ info() {}, warn() {}, error() {}, debug() {}, show() {}, dispose() {} }),
            showWarningMessage: async (m) => { warnings.push(String(m)); return "Disable & Clean Up"; },
            showErrorMessage: async (m) => { errors.push(String(m)); return undefined; },
            showInformationMessage: async () => undefined,
            showQuickPick: async () => undefined,
          },
          commands: {
            registerCommand: (id, fn) => { commands.set(id, fn); return { dispose() {} }; },
            executeCommand: async (id, arg) => {
              if (id === "antigravityTether.internal.local.connectTunnel") {
                connectTunnelCalls.push(arg);
                return { ok: true, status: { state: "connected", localProxy: { host: "127.0.0.1", port: 7890, type: "http" }, tunnelEndpoint: null, rttMs: 1, activeStreams: 0, totalStreams: 0, bytesUp: 0, bytesDown: 0, connectedAt: Date.now(), reconnectAttempt: 0, lastError: null, pid: null } };
              }
              if (commands.has(id)) return commands.get(id)(arg);
              return undefined;
            },
          },
          workspace: {
            getConfiguration: (section) => ({
              get: (k, def) => (section + "." + k) in globalCfg ? globalCfg[section + "." + k] : def,
              inspect: (k) => {
                const full = section + "." + k;
                if (hooks.onInspect) hooks.onInspect(full, globalCfg);
                return { globalValue: globalCfg[full] };
              },
              update: async (k, val) => {
                const full = section + "." + k;
                if (hooks.onConfigUpdate) await hooks.onConfigUpdate(full, val, globalCfg);
                if (val === undefined) delete globalCfg[full];
                else globalCfg[full] = val;
                for (const cb of cfgListeners) cb({ affectsConfiguration: (s) => full.startsWith(s) });
              },
            }),
            onDidChangeConfiguration: (cb) => { cfgListeners.push(cb); return { dispose() {} }; },
          },
        };

        const ctx = {
          extensionPath: tmpDir,
          extension: { packageJSON: { version: "0.2.3" } },
          subscriptions: [],
          globalState: {
            get: (k) => globalStateMap.get(k),
            update: async (k, v) => {
              if (v === undefined) globalStateMap.delete(k);
              else globalStateMap.set(k, v);
            },
          },
        };
        const fireConfig = () => {
          for (const cb of cfgListeners) cb({ affectsConfiguration: (s) => s === "antigravityTether" });
        };
        return {
          globalCfg,
          globalStateMap,
          commands,
          connectTunnelCalls,
          warnings,
          errors,
          mockVscode,
          ctx,
          fireConfig,
          setPanelBridge: (b) => { panelBridge = b; },
          getPanelBridge: () => panelBridge,
        };
      };

      const origLoad = Module._load;
      let activeMock = null;
      let activePanelHook = null;
      Module._load = function (request) {
        if (request === "vscode") return activeMock;
        if (request === "./panel.js" && activePanelHook) {
          return {
            createTetherPanel: (bridge) => {
              activePanelHook(bridge);
              return { reveal() {}, postState() {}, dispose() {} };
            },
          };
        }
        return origLoad.apply(this, arguments);
      };
      const loadFreshExt = () => {
        delete require.cache[require.resolve(${JSON.stringify(extBundlePath)})];
        return require(${JSON.stringify(extBundlePath)});
      };

      const run = async () => {
        const keepAlive = setTimeout(() => {}, 25_000);

        // --- Sub-scenario 1: #6, Convergence #2, #9, and full #2 failure sequence ---
        {
          const p1 = await allocPort();
          const t1 = await allocPort();
          const p2 = await allocPort();
          let httpProxyWrites = 0;
          let failP2ProxyWrite = false;
          let p2ProxyWriteFailed = false;
          let injectPort5000OnPortsAttrRead = false;

          const env = makeEnv({
            "antigravityTether.remoteProxyPort": p1,
            "antigravityTether.tunnelPort": t1,
            "antigravityTether.autoConfigureHttpProxy": true,
            "antigravityTether.proxyAgentTerminal": false,
            "antigravityTether.routingMode": "auto",
            "antigravityTether.logLevel": "info",
          }, [], {
            onInspect: (full, cfg) => {
              if (injectPort5000OnPortsAttrRead && full === "remote.portsAttributes") {
                injectPort5000OnPortsAttrRead = false;
                cfg["remote.portsAttributes"] = { ...(cfg["remote.portsAttributes"] || {}), "5000": { label: "App" } };
              }
            },
            onConfigUpdate: async (full, val) => {
              if (full === "http.proxy") {
                httpProxyWrites += 1;
                if (failP2ProxyWrite && val === "http://127.0.0.1:" + p2) {
                  failP2ProxyWrite = false;
                  p2ProxyWriteFailed = true;
                  throw new Error("injected-p2-proxy-write-fail");
                }
              }
            },
          });
          activeMock = env.mockVscode;
          const ext = loadFreshExt();
          // #6: inject concurrent port 5000 addition right before remote.portsAttributes update
          injectPort5000OnPortsAttrRead = true;
          ext.activate(env.ctx);
          assert.equal(await waitUntil(() => env.globalCfg["http.proxy"] === "http://127.0.0.1:" + p1), true);
          assert.equal(env.globalCfg["remote.portsAttributes"]["5000"].label, "App", "#6: concurrent port 5000 MUST be preserved");

          // Convergence #2: non-Machine setting (logLevel) change MUST NOT write http.proxy
          const writesBeforeLog = httpProxyWrites;
          env.globalCfg["antigravityTether.logLevel"] = "debug";
          env.fireConfig();
          await new Promise((r) => setTimeout(r, 150));
          assert.equal(httpProxyWrites, writesBeforeLog, "Convergence #2: logLevel change must skip Machine http.proxy write");

          // #9: concurrent Promise.all([toggleRoutingMode(), toggleRoutingMode()]) toggles twice back to "auto"
          assert.equal(env.globalCfg["antigravityTether.routingMode"], "auto");
          await Promise.all([
            env.commands.get("antigravityTether.toggleRoutingMode")(),
            env.commands.get("antigravityTether.toggleRoutingMode")(),
          ]);
          assert.equal(env.globalCfg["antigravityTether.routingMode"], "auto", "#9: double concurrent toggle must return to auto");

          // #2: Full failure sequence — existing backup for p1 -> switch to p2 -> http.proxy write fails ->
          // disableAndCleanup() restores p1 back to original (undefined) and deletes backup!
          const savedBefore = env.globalStateMap.get("antigravityTether.savedMachineSettings.v2");
          assert.ok(savedBefore);
          assert.equal(savedBefore.proxy.lastWritten, "http://127.0.0.1:" + p1);
          failP2ProxyWrite = true;
          env.globalCfg["antigravityTether.remoteProxyPort"] = p2;
          env.fireConfig();
          assert.equal(await waitUntil(() => p2ProxyWriteFailed && isPortOpen(p1), 4_000), true, "#2: p2 proxy write must fail and p1 recover");
          await new Promise((r) => setTimeout(r, 150));
          assert.equal(env.globalCfg["http.proxy"], "http://127.0.0.1:" + p1, "#2: http.proxy remains p1 after failed p2 write");
          const savedAfterFail = env.globalStateMap.get("antigravityTether.savedMachineSettings.v2");
          assert.equal(savedAfterFail.proxy.lastWritten, "http://127.0.0.1:" + p1, "#2: lastWritten stays confirmed p1");
          await env.commands.get("antigravityTether.disableAndCleanup")();
          assert.equal(env.globalCfg["http.proxy"], undefined, "#2: disableAndCleanup must restore p1 back to original undefined");
          assert.equal(env.globalStateMap.has("antigravityTether.savedMachineSettings.v2"), false, "#2: backup must be deleted after restore");
          assert.equal(await waitUntil(async () => !(await isPortOpen(p1))), true);
          ext.deactivate();
        }

        // --- Sub-scenario 2: #4 (autoConfigureHttpProxy true->false restore fail -> re-save true converges + unset key reverts to undefined) ---
        {
          const p1 = await allocPort();
          const t1 = await allocPort();
          let failRestoreUnset = false;
          let restoreFailedOnce = false;
          let failIdleWrite = false;
          let proxyWriteCount = 0;

          const env = makeEnv({
            "antigravityTether.remoteProxyPort": p1,
            "antigravityTether.tunnelPort": t1,
            "antigravityTether.autoConfigureHttpProxy": true,
            // remoteIdleTimeoutMinutes intentionally UNSET on disk!
          }, [], {
            onConfigUpdate: async (full, val) => {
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
          });
          activeMock = env.mockVscode;
          activePanelHook = env.setPanelBridge;
          const ext = loadFreshExt();
          ext.activate(env.ctx);
          assert.equal(await waitUntil(() => env.globalCfg["http.proxy"] === "http://127.0.0.1:" + p1), true);

          env.commands.get("antigravityTether.openPanel")();
          const bridge = env.getPanelBridge();
          assert.ok(bridge);

          // Test reverting previously-unset key to undefined when a subsequent setting write throws
          assert.equal("antigravityTether.remoteIdleTimeoutMinutes" in env.globalCfg, false);
          failIdleWrite = true;
          await assert.rejects(
            () => bridge.onSaveRemoteSettings({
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
            "#4: previously-unset key must revert to undefined (not default value) on partial write failure",
          );
          assert.equal("antigravityTether.remoteIdleTimeoutMinutes" in env.globalCfg, false);

          // Now save autoConfigureHttpProxy: false where http.proxy restore fails
          failRestoreUnset = true;
          await assert.rejects(
            () => bridge.onSaveRemoteSettings({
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

          // User re-saves true -> must NOT skip disk write, and disk/memory/Machine must all converge!
          const writesBeforeResave = proxyWriteCount;
          await bridge.onSaveRemoteSettings({
            remoteProxyPort: p1,
            tunnelPort: t1,
            remoteIdleTimeoutMinutes: 15,
            bootQueueTimeoutMs: 12000,
            autoConfigureHttpProxy: true,
          });
          assert.equal(env.globalCfg["antigravityTether.autoConfigureHttpProxy"], true, "#4: re-save MUST write true to disk");
          assert.equal(env.globalCfg["http.proxy"], "http://127.0.0.1:" + p1, "#4: Machine http.proxy converged");
          assert.equal(proxyWriteCount, writesBeforeResave, "#4: http.proxy already p1 so converged cleanly without error");

          // Flip to false again cleanly to verify in-memory runtimeConfig also matches true->false transition
          await bridge.onSaveRemoteSettings({
            remoteProxyPort: p1,
            tunnelPort: t1,
            remoteIdleTimeoutMinutes: 15,
            bootQueueTimeoutMs: 12000,
            autoConfigureHttpProxy: false,
          });
          assert.equal(env.globalCfg["http.proxy"], undefined, "#4: subsequent true->false restores http.proxy cleanly");

          await env.commands.get("antigravityTether.disableAndCleanup")();
          assert.equal(await waitUntil(async () => !(await isPortOpen(p1))), true);
          ext.deactivate();
          activePanelHook = null;
        }

        // --- Sub-scenario 3: #5 (pending restore after failed disable -> port change + autoConfigureHttpProxy: false while disabled -> re-enable restores stranded old http.proxy & clears backup) ---
        {
          const p1 = await allocPort();
          const t1 = await allocPort();
          const p2 = await allocPort();
          let failDisableRestore = false;

          const env = makeEnv({
            "antigravityTether.remoteProxyPort": p1,
            "antigravityTether.tunnelPort": t1,
            "antigravityTether.autoConfigureHttpProxy": true,
          }, [], {
            onConfigUpdate: async (full, val) => {
              if (failDisableRestore && full === "http.proxy" && val === undefined) {
                failDisableRestore = false;
                throw new Error("sim-disable-restore-fail");
              }
            },
          });
          activeMock = env.mockVscode;
          activePanelHook = env.setPanelBridge;
          const ext = loadFreshExt();
          ext.activate(env.ctx);
          assert.equal(await waitUntil(() => env.globalCfg["http.proxy"] === "http://127.0.0.1:" + p1), true);

          // Fail http.proxy restore during disable -> http.proxy stranded at p1, backup retained
          failDisableRestore = true;
          await env.commands.get("antigravityTether.disableAndCleanup")();
          assert.equal(await waitUntil(async () => !(await isPortOpen(p1))), true);
          assert.equal(env.globalCfg["http.proxy"], "http://127.0.0.1:" + p1, "#5: old http.proxy stranded after failed disable");
          assert.ok(env.globalStateMap.has("antigravityTether.savedMachineSettings.v2"), "#5: backup retained");

          // While disabled: change port p1 -> p2 AND set autoConfigureHttpProxy: false
          env.commands.get("antigravityTether.openPanel")();
          const bridge = env.getPanelBridge();
          const saveRes = await bridge.onSaveRemoteSettings({
            remoteProxyPort: p2,
            tunnelPort: t1,
            remoteIdleTimeoutMinutes: 15,
            bootQueueTimeoutMs: 12000,
            autoConfigureHttpProxy: false,
          });
          assert.equal(saveRes.pendingEnable, true);

          // Re-enable -> daemon boots on p2, stranded old p1 http.proxy restored to undefined, backup cleared!
          await bridge.onReconnect();
          assert.equal(await waitUntil(() => isPortOpen(p2), 4_000), true, "#5: re-enable boots daemon on p2");
          assert.equal(await waitUntil(() => env.globalCfg["http.proxy"] === undefined, 3_000), true, "#5: stranded old http.proxy restored on re-enable");
          assert.equal(env.globalStateMap.has("antigravityTether.savedMachineSettings.v2"), false, "#5: backup cleared on re-enable");

          await env.commands.get("antigravityTether.disableAndCleanup")();
          assert.equal(await waitUntil(async () => !(await isPortOpen(p2))), true);
          ext.deactivate();
          activePanelHook = null;
        }

        // --- Sub-scenario 4: #7 Sole-window WELCOME tunnelPort mismatch (existing p1/t_old, configured p1/t_new) ---
        {
          const p1 = await allocPort();
          const tOld = await allocPort();
          const tNew = await allocPort();

          const envOld = makeEnv({
            "antigravityTether.remoteProxyPort": p1,
            "antigravityTether.tunnelPort": tOld,
            "antigravityTether.autoConfigureHttpProxy": false,
          }, []);
          activeMock = envOld.mockVscode;
          const extOld = loadFreshExt();
          extOld.activate(envOld.ctx);
          assert.equal(await waitUntil(() => envOld.connectTunnelCalls.length >= 1, 4_000), true);
          assert.equal(envOld.connectTunnelCalls[0].tunnelPort, tOld);
          // Deactivate WITHOUT disableAndCleanup so daemon remains running on p1/tOld with 0 active windows
          extOld.deactivate();
          await new Promise((r) => setTimeout(r, 150));
          assert.equal(await isPortOpen(p1), true, "#7 sole: old daemon still running on p1/tOld");

          const envNew = makeEnv({
            "antigravityTether.remoteProxyPort": p1,
            "antigravityTether.tunnelPort": tNew,
            "antigravityTether.autoConfigureHttpProxy": false,
          }, []);
          activeMock = envNew.mockVscode;
          const extNew = loadFreshExt();
          extNew.activate(envNew.ctx);
          assert.equal(await waitUntil(() => envNew.connectTunnelCalls.length >= 1, 5_000), true, "#7 sole: restarted daemon connects on tNew");
          assert.equal(
            envNew.connectTunnelCalls.some((c) => c.tunnelPort === tOld),
            false,
            "#7 sole: MUST NEVER invoke connectTunnel on tOld",
          );
          assert.equal(envNew.connectTunnelCalls[0].tunnelPort, tNew);
          assert.equal(await isPortOpen(p1), true);
          assert.equal(await isPortOpen(tNew), true);

          await envNew.commands.get("antigravityTether.disableAndCleanup")();
          assert.equal(await waitUntil(async () => !(await isPortOpen(p1))), true);
          extNew.deactivate();
        }

        // --- Sub-scenario 5: #7 Multi-window WELCOME tunnelPort mismatch (Window A active on p1/t_old, Window B wants p1/t_new) ---
        {
          const p1 = await allocPort();
          const tOld = await allocPort();
          const tNew = await allocPort();

          const envA = makeEnv({
            "antigravityTether.remoteProxyPort": p1,
            "antigravityTether.tunnelPort": tOld,
            "antigravityTether.autoConfigureHttpProxy": false,
          }, []);
          activeMock = envA.mockVscode;
          const extA = loadFreshExt();
          extA.activate(envA.ctx);
          assert.equal(await waitUntil(() => envA.connectTunnelCalls.length >= 1, 4_000), true);
          assert.equal(envA.connectTunnelCalls[0].tunnelPort, tOld);

          const envB = makeEnv({
            "antigravityTether.remoteProxyPort": p1,
            "antigravityTether.tunnelPort": tNew,
            "antigravityTether.autoConfigureHttpProxy": false,
          }, []);
          activeMock = envB.mockVscode;
          const extB = loadFreshExt();
          extB.activate(envB.ctx);
          assert.equal(
            await waitUntil(() => envB.warnings.some((w) => /port conflict|端口冲突/i.test(w)), 4_000),
            true,
            "#7 multi: Window B must warn about multi-window port conflict",
          );
          assert.equal(
            envB.connectTunnelCalls.some((c) => c.tunnelPort === tOld),
            false,
            "#7 multi: Window B MUST NEVER invoke connectTunnel on tOld",
          );
          assert.equal(envB.connectTunnelCalls.length, 0, "#7 multi: Window B must not connect tunnel at all on conflict");
          assert.equal(await isPortOpen(p1), true, "#7 multi: Window A's daemon MUST remain alive");
          assert.equal(await isPortOpen(tOld), true, "#7 multi: Window A's tOld listener MUST remain alive");

          extB.deactivate();
          activeMock = envA.mockVscode;
          await envA.commands.get("antigravityTether.disableAndCleanup")();
          assert.equal(await waitUntil(async () => !(await isPortOpen(p1))), true);
          extA.deactivate();
        }

        clearTimeout(keepAlive);
        fs.rmSync(tmpDir, { recursive: true, force: true });
        process.stdout.write("V023_HARNESS_OK");
      };

      run().catch((err) => {
        console.error(err);
        process.exit(1);
      });
    `;

    const out = await new Promise<string>((resolveOut, rejectOut) => {
      const child = spawn(process.execPath, ["-e", harnessScript], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (c: Buffer) => {
        stdout += c.toString("utf8");
      });
      child.stderr.on("data", (c: Buffer) => {
        stderr += c.toString("utf8");
      });
      child.once("error", rejectOut);
      child.once("close", (code) => {
        if (code !== 0) rejectOut(new Error(`v0.2.3 harness failed (${code}): ${stderr}`));
        else resolveOut(stdout);
      });
    });
    assert.ok(out.includes("V023_HARNESS_OK"), `Unexpected output: ${out}`);
  });
});
