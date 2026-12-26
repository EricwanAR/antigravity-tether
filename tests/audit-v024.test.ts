import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  ensureRemoteDaemon,
  LegacyDaemonConflictError,
} from "../packages/remote/src/early-bind.ts";
import { RemoteProxyDaemon } from "../packages/remote/src/worker/remote-proxy-worker.ts";
import {
  compareSemver,
  DEFAULT_NO_PROXY,
  getDaemonSocketPath,
  getLegacyDaemonSocketPath,
  mergeNoProxyEntries,
  MuxSession,
  NdjsonFramer,
  parseSemver,
  PROTOCOL_VERSION,
  sendNdjson,
  tokenFromHex,
  type DaemonToRemoteExtMessage,
} from "../packages/shared/src/index.ts";
import {
  allocFreePort,
  createRemoteExtensionHarness,
  isPortOpen,
  makeConnectedLocalStatus,
  waitUntil,
} from "./helpers/remote-ext-harness.ts";

function connectUds(socketPath: string): Promise<{
  socket: net.Socket;
  waitFor: (
    pred: (m: DaemonToRemoteExtMessage) => boolean,
    ms?: number,
  ) => Promise<DaemonToRemoteExtMessage>;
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

/**
 * Faithfully reproduces the historical v0.2.2 (`d2ba0ab`) legacy daemon UDS + TCP lifecycle:
 * - Starts with `daemonExtensionVersion = initialVersion` (which is `null` if never HELLO'd).
 * - When `daemonExtensionVersion === null`, a newer incoming HELLO adopts that version instead of exiting.
 * - When `daemonExtensionVersion !== null` and incoming semver is newer, sends `SHUTTING_DOWN`,
 *   ends the client socket, and after `shutdownDelayMs` closes TCP + unlinks the flat legacy UDS.
 */
async function startLegacy022DaemonStub(options: {
  proxyPort: number;
  socketPath: string;
  initialVersion: string | null;
  shutdownDelayMs?: number;
}): Promise<{ isStopped: () => boolean; stop: () => Promise<void> }> {
  let daemonVersion = options.initialVersion;
  let stopping = false;
  const openSockets = new Set<net.Socket>();

  const tcpSrv = net.createServer((s) => s.destroy());
  await new Promise<void>((res, rej) => {
    tcpSrv.once("error", rej);
    tcpSrv.listen(options.proxyPort, "127.0.0.1", () => res());
  });

  const closeAll = async (): Promise<void> => {
    if (stopping) return;
    stopping = true;
    if (options.shutdownDelayMs && options.shutdownDelayMs > 0) {
      await new Promise((r) => setTimeout(r, options.shutdownDelayMs));
    }
    for (const s of openSockets) {
      s.destroy();
    }
    openSockets.clear();
    await Promise.all([
      new Promise<void>((r) => tcpSrv.close(() => r())),
      new Promise<void>((r) => udsSrv.close(() => r())),
    ]);
    try {
      rmSync(options.socketPath, { force: true });
    } catch {
      // Ignore already unlinked
    }
  };

  const udsSrv = net.createServer((sock) => {
    openSockets.add(sock);
    sock.once("close", () => openSockets.delete(sock));
    const framer = new NdjsonFramer({
      onMessage: (raw) => {
        const msg = raw as { type?: string; extensionVersion?: string };
        if (msg?.type !== "HELLO") return;
        if (msg.extensionVersion) {
          if (daemonVersion === null) {
            // Historical v0.2.2 behavior: first HELLO sets version and does NOT step aside!
            daemonVersion = msg.extensionVersion;
          } else {
            const cur = parseSemver(daemonVersion);
            const inc = parseSemver(msg.extensionVersion);
            if (cur && inc && compareSemver(inc, cur) > 0) {
              sendNdjson(sock, { type: "SHUTTING_DOWN", reason: "extension-upgrade" });
              sock.end();
              void closeAll();
              return;
            }
          }
        }
        sendNdjson(sock, {
          type: "WELCOME",
          daemonPid: process.pid,
          protocolVersion: PROTOCOL_VERSION,
          role: "leader",
          tokenHex: "",
          tunnelPort: options.proxyPort + 1,
          proxyPort: options.proxyPort,
          status: {},
        });
      },
    });
    sock.on("data", (c: Buffer) => framer.push(c));
    sock.on("error", () => {});
  });
  await new Promise<void>((res, rej) => {
    udsSrv.once("error", rej);
    udsSrv.listen(options.socketPath, () => res());
  });

  return {
    isStopped: () => stopping,
    stop: closeAll,
  };
}

describe("v0.2.4 Suite 1 — Cross-version legacy daemon upgrade handover (H1 Option 1B & M5)", () => {
  it("hands over a real 0.2.2-semantics daemon into the 0700 private dir, rejects uninitialized 0.2.2 sockets, and ignores symlinks", async () => {
    const uid = typeof process.getuid === "function" ? process.getuid() : 1000;
    const legacyBase = mkdtempSync(join(tmpdir(), "at-v024-leg-"));

    try {
      // 1a. Historical v0.2.2 daemon (previously HELLO'd at 0.2.2, 0 active windows) steps aside for 0.2.4 nudge
      const p1 = await allocFreePort();
      const t1 = await allocFreePort();
      const legacyPath1 = getLegacyDaemonSocketPath(uid, p1, legacyBase);
      const legacy022 = await startLegacy022DaemonStub({
        proxyPort: p1,
        socketPath: legacyPath1,
        initialVersion: "0.2.2",
      });
      try {
        const newSockPath = getDaemonSocketPath(uid, p1);
        const bootRes = await ensureRemoteDaemon({
          remoteProxyPort: p1,
          tunnelPort: t1,
          extensionVersion: "0.2.4",
          legacyBaseDir: legacyBase,
        });
        assert.equal(bootRes.coldStart, true, "0.2.4 must cold-bind cleanly after 0.2.2 handover");
        assert.equal(bootRes.socketPath, newSockPath);
        assert.equal(legacy022.isStopped(), true, "0.2.2 daemon must have stepped aside cleanly");

        const cleanClient = await connectUds(bootRes.socketPath);
        sendNdjson(cleanClient.socket, {
          type: "HELLO",
          windowId: "cleanup-win",
          pid: process.pid,
          extensionVersion: "0.2.4",
          protocolVersion: PROTOCOL_VERSION,
        });
        await cleanClient.waitFor((m) => m.type === "WELCOME");
        sendNdjson(cleanClient.socket, { type: "SHUTDOWN", reason: "test-done" });
        cleanClient.socket.end();
        await waitUntil(async () => !(await isPortOpen(p1)));
      } finally {
        await legacy022.stop();
      }

      // 1b. Historical v0.2.2 daemon that NEVER received a first HELLO (initialVersion: null) ->
      // adopts incoming "0.2.4" without exiting, so ensureRemoteDaemon fails with LegacyDaemonConflictError!
      const p2 = await allocFreePort();
      const t2 = await allocFreePort();
      const legacyPath2 = getLegacyDaemonSocketPath(uid, p2, legacyBase);
      const uninitLegacy022 = await startLegacy022DaemonStub({
        proxyPort: p2,
        socketPath: legacyPath2,
        initialVersion: null,
      });
      try {
        await assert.rejects(
          () =>
            ensureRemoteDaemon({
              remoteProxyPort: p2,
              tunnelPort: t2,
              extensionVersion: "0.2.4",
              legacyBaseDir: legacyBase,
              handoverTimeoutMs: 600,
            }),
          (err: unknown) => err instanceof LegacyDaemonConflictError,
        );
        assert.equal(uninitLegacy022.isStopped(), false, "Never-HELLO'd 0.2.2 stub must remain running");
      } finally {
        await uninitLegacy022.stop();
      }

      // 1c. Symlink at legacy path -> MUST be ignored / NOT nudged!
      const p3 = await allocFreePort();
      const t3 = await allocFreePort();
      const decoyTarget = join(legacyBase, "decoy.sock");
      let decoyConnections = 0;
      const decoySrv = net.createServer((s) => {
        decoyConnections += 1;
        s.destroy();
      });
      await new Promise<void>((r) => decoySrv.listen(decoyTarget, r));
      const symLegacyPath = getLegacyDaemonSocketPath(uid, p3, legacyBase);
      symlinkSync(decoyTarget, symLegacyPath);
      const holder3 = net.createServer();
      await new Promise<void>((r) => holder3.listen(p3, "127.0.0.1", r));
      try {
        await assert.rejects(
          () =>
            ensureRemoteDaemon({
              remoteProxyPort: p3,
              tunnelPort: t3,
              extensionVersion: "0.2.4",
              legacyBaseDir: legacyBase,
              handoverTimeoutMs: 350,
            }),
          (err: unknown) => err instanceof Error && !(err instanceof LegacyDaemonConflictError),
        );
        assert.equal(decoyConnections, 0, "Symlink at legacy path MUST NEVER be nudged or connected");
      } finally {
        await new Promise<void>((r) => decoySrv.close(() => r()));
        await new Promise<void>((r) => holder3.close(() => r()));
      }

      // 1d. Regression (b): Dual windows A & B race while legacy socket exits in ~90ms AND winning worker takes ~350ms to listen
      const p4 = await allocFreePort();
      const t4 = await allocFreePort();
      const legacyPath4 = getLegacyDaemonSocketPath(uid, p4, legacyBase);
      const slowWorkerPath = join(legacyBase, "slow-takeover-worker.cjs");
      writeFileSync(
        slowWorkerPath,
        `
        const fs = require("node:fs");
        const net = require("node:net");
        let udsSrv = null;
        let tcpSrv = null;
        process.on("message", (msg, handle) => {
          if (msg && msg.type === "TAKEOVER_SERVER") {
            tcpSrv = handle;
            setTimeout(() => {
              try { fs.unlinkSync(msg.socketPath); } catch {}
              udsSrv = net.createServer((s) => s.on("data", () => {}));
              udsSrv.listen(msg.socketPath, () => {
                process.send({ type: "TAKEOVER_ACK", pid: process.pid });
                setTimeout(() => {
                  try { udsSrv.close(); } catch {}
                  try { tcpSrv.close(); } catch {}
                  process.exit(0);
                }, 400);
              });
            }, 350);
          } else if (msg && msg.type === "TAKEOVER_COMPLETE") {
            // handled after ACK timer
          }
        });
        process.send({ type: "WORKER_READY_FOR_TAKEOVER" });
        `,
      );
      const legTcp4 = net.createServer();
      await new Promise<void>((r) => legTcp4.listen(p4, "127.0.0.1", r));
      let exiting = false;
      const legUds4 = net.createServer((s) => {
        s.on("data", () => {
          if (exiting) return;
          exiting = true;
          setTimeout(() => {
            legUds4.close();
            legTcp4.close();
          }, 90);
        });
      });
      await new Promise<void>((r) => legUds4.listen(legacyPath4, r));

      const raceOpts = {
        remoteProxyPort: p4,
        tunnelPort: t4,
        extensionVersion: "0.2.4",
        legacyBaseDir: legacyBase,
        workerScriptPath: slowWorkerPath,
        handoverTimeoutMs: 3_000,
      };
      const [resA, resB] = await Promise.all([
        ensureRemoteDaemon(raceOpts),
        ensureRemoteDaemon(raceOpts),
      ]);
      const coldStarts = [resA.coldStart, resB.coldStart].filter(Boolean).length;
      const warmJoins = [resA.coldStart, resB.coldStart].filter((c) => !c).length;
      assert.equal(coldStarts, 1, "Exactly one window must win coldStart");
      assert.equal(warmJoins, 1, "Sibling window must wait and succeed warm with zero LegacyDaemonConflictError");
      await waitUntil(async () => !(await isPortOpen(p4)), 2_000);

      // 1e. M5: Fresh daemon started with extensionVersion: "0.2.4" (zero prior HELLO) steps aside for "0.2.5"
      const m5Sock = join(legacyBase, "m5-ver.sock");
      const m5Daemon = new RemoteProxyDaemon({
        remoteProxyPort: 0,
        tunnelPort: 0,
        socketPath: m5Sock,
        extensionVersion: "0.2.4",
        idleTimeoutMs: 60_000,
        pingIntervalMs: 0,
      });
      await m5Daemon.start();
      const shutdownP = new Promise<void>((r) => m5Daemon.once("shutdown", () => r()));
      const upClient = await connectUds(m5Sock);
      sendNdjson(upClient.socket, {
        type: "HELLO",
        windowId: "future-win",
        pid: process.pid,
        extensionVersion: "0.2.5",
        protocolVersion: PROTOCOL_VERSION,
      });
      const sdMsg = await upClient.waitFor((m) => m.type === "SHUTTING_DOWN");
      assert.equal(sdMsg.type, "SHUTTING_DOWN");
      assert.equal(sdMsg.reason, "extension-upgrade");
      await shutdownP;
      upClient.socket.destroy();
    } finally {
      rmSync(legacyBase, { recursive: true, force: true });
    }
  });
});

describe("v0.2.4 Suite 2 — Multi-window port-switch rejection preserves real MuxStream (H2 & L2)", () => {
  it("keeps Leader A, activeMuxClient, and the single CONNECT mux-test.invalid:443 MuxStream echoing before & after rejection", async () => {
    const p1 = await allocFreePort();
    const t1 = await allocFreePort();
    const p2 = await allocFreePort();
    const uid = typeof process.getuid === "function" ? process.getuid() : 1000;
    const sockPath = getDaemonSocketPath(uid, p1);

    let activeMuxClient: MuxSession | null = null;
    let muxStreamCount = 0;
    const echoServer = net.createServer((s) => s.pipe(s));
    await new Promise<void>((r) => echoServer.listen(0, "127.0.0.1", r));
    const echoAddr = echoServer.address();
    assert.ok(echoAddr && typeof echoAddr !== "string");
    const echoPort = echoAddr.port;

    let tunnelConnectResolve!: () => void;
    const tunnelReadyP = new Promise<void>((r) => {
      tunnelConnectResolve = r;
    });

    const envA = createRemoteExtensionHarness(
      {
        "antigravityTether.remoteProxyPort": p1,
        "antigravityTether.tunnelPort": t1,
        "antigravityTether.routingMode": "domain",
        "antigravityTether.proxyDomains": ["mux-test.invalid"],
        "antigravityTether.autoConfigureHttpProxy": false,
      },
      {
        hooks: {
          onConnectTunnel: async (arg) => {
            const payload = arg as { tunnelPort: number; tokenHex: string };
            const tcp = net.connect(payload.tunnelPort, "127.0.0.1");
            await new Promise<void>((r, rej) => {
              tcp.once("connect", r);
              tcp.once("error", rej);
            });
            const mux = new MuxSession(tcp, { role: "client", pingIntervalMs: 0 });
            mux.on("error", () => {});
            await mux.authenticateClient(tokenFromHex(payload.tokenHex), 2_000);
            mux.on("stream", (stream, _target, accept) => {
              muxStreamCount += 1;
              accept();
              const up = net.connect(echoPort, "127.0.0.1");
              up.on("error", () => stream.destroy());
              stream.on("error", () => up.destroy());
              stream.pipe(up).pipe(stream);
            });
            activeMuxClient = mux;
            tunnelConnectResolve();
            return { ok: true, status: makeConnectedLocalStatus() };
          },
        },
      },
    );

    let winBSock: net.Socket | null = null;
    try {
      envA.activate();
      await tunnelReadyP;
      assert.ok(activeMuxClient);

      // Register Standby Window B on the same daemon
      const winB = await connectUds(sockPath);
      winBSock = winB.socket;
      sendNdjson(winB.socket, {
        type: "HELLO",
        windowId: "standby-B",
        pid: process.pid,
        expectedProxyPort: p1,
        expectedTunnelPort: t1,
        protocolVersion: PROTOCOL_VERSION,
      });
      const bWelcome = await winB.waitFor((m) => m.type === "WELCOME");
      assert.equal(bWelcome.type, "WELCOME");
      assert.equal(bWelcome.role, "standby");
      const leaderId = bWelcome.status.leaderWindowId;
      assert.ok(leaderId && leaderId !== "standby-B");

      // L2: Route through domain rule -> real MuxSession -> single MuxStream -> echoServer
      const proxySock = net.connect(p1, "127.0.0.1");
      await new Promise<void>((r) => proxySock.once("connect", r));
      proxySock.write("CONNECT mux-test.invalid:443 HTTP/1.1\r\nHost: mux-test.invalid:443\r\n\r\n");
      const connResp = await new Promise<string>((r) => proxySock.once("data", (d) => r(d.toString("latin1"))));
      assert.ok(connResp.includes("200 Connection Established"));
      assert.equal(muxStreamCount, 1, "L2: CONNECT mux-test.invalid:443 must open exactly 1 real MuxStream");

      const roundTrip = (text: string): Promise<string> =>
        new Promise((r, rej) => {
          const timer = setTimeout(() => rej(new Error("echo timeout")), 2_000);
          proxySock.once("data", (d) => {
            clearTimeout(timer);
            r(d.toString("utf8"));
          });
          proxySock.write(text);
        });

      assert.equal(await roundTrip("before-switch-attempt"), "before-switch-attempt");

      // Attempt port switch via Panel bridge -> MUST be rejected while Window B is attached!
      envA.commands.get("antigravityTether.openPanel")?.();
      const bridge = envA.getPanelBridge();
      assert.ok(bridge);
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

      // L2 assertions: SAME single MuxStream echoes cleanly AFTER rejection, activeMuxClient stays open, Leader unchanged!
      assert.equal(muxStreamCount, 1, "L2: must remain the SAME single MuxStream");
      assert.equal((activeMuxClient as MuxSession).isClosed, false, "L2: activeMuxClient must stay open");
      assert.equal(await roundTrip("after-rejected-switch"), "after-rejected-switch");
      assert.equal(envA.globalCfg["antigravityTether.remoteProxyPort"], p1);
      assert.equal(await isPortOpen(p1), true);
      assert.equal(await isPortOpen(p2), false);

      sendNdjson(winB.socket, { type: "GET_STATUS", requestId: "chk-leader" });
      const st = await winB.waitFor((m) => m.type === "STATUS_UPDATE" && m.requestId === "chk-leader");
      assert.equal(st.type, "STATUS_UPDATE");
      assert.equal(st.status.leaderWindowId, leaderId, "L2: Leader must remain Window A");

      proxySock.destroy();
      winB.socket.destroy();
      await waitUntil(async () => {
        const probe = await connectUds(sockPath);
        sendNdjson(probe.socket, { type: "GET_STATUS", requestId: "s" });
        const snap = await probe.waitFor((m) => m.type === "STATUS_UPDATE" && m.requestId === "s");
        probe.socket.destroy();
        return snap.type === "STATUS_UPDATE" && snap.status.connectedWindows === 1;
      });
      await (envA.commands.get("antigravityTether.disableAndCleanup")?.() as Promise<void>);
      await waitUntil(async () => !(await isPortOpen(p1)));
    } finally {
      winBSock?.destroy();
      (activeMuxClient as MuxSession | null)?.destroy();
      envA.cleanup();
      await new Promise<void>((r) => echoServer.close(() => r()));
    }
  });
});

describe("v0.2.4 Suite 3 — WELCOME port conflict zero-pollution (H3) & self-recovery (H1)", () => {
  it("never mutates Window A state on mismatched HELLO, and lets Window B self-recover via Panel AND IDE Settings", async () => {
    const dir = mkdtempSync(join(tmpdir(), "at-v024-h3-"));
    const sockPath = join(dir, "h3.sock");
    const daemon = new RemoteProxyDaemon({
      remoteProxyPort: 0,
      tunnelPort: 0,
      socketPath: sockPath,
      idleTimeoutMs: 60_000,
      pingIntervalMs: 0,
    });

    try {
      await daemon.start();
      const winA = await connectUds(sockPath);
      sendNdjson(winA.socket, {
        type: "HELLO",
        windowId: "win-A",
        pid: process.pid,
        expectedProxyPort: daemon.proxyPort,
        expectedTunnelPort: daemon.tunnelPort,
        protocolVersion: PROTOCOL_VERSION,
        config: { routingMode: "auto", proxyAgentTerminal: false },
      });
      const wA = await winA.waitFor((m) => m.type === "WELCOME");
      assert.equal(wA.type, "WELCOME");
      assert.equal(wA.role, "leader");

      const winB = await connectUds(sockPath);
      sendNdjson(winB.socket, {
        type: "HELLO",
        windowId: "win-B",
        pid: process.pid,
        expectedProxyPort: daemon.proxyPort,
        expectedTunnelPort: daemon.tunnelPort + 1,
        protocolVersion: PROTOCOL_VERSION,
        config: { routingMode: "domain", proxyAgentTerminal: true },
      });
      const wB = await winB.waitFor((m) => m.type === "WELCOME");
      assert.equal(wB.type, "WELCOME");
      assert.equal(wB.role, "standby");
      assert.equal(wB.tokenHex, "");
      assert.equal(wB.tunnelPort, daemon.tunnelPort);
      winB.socket.destroy();

      const snap = daemon.getStatusSnapshot();
      assert.equal(snap.connectedWindows, 1);
      assert.equal(snap.routingMode, "auto");
      assert.equal(snap.proxyAgentTerminal, false);
      assert.equal(snap.leaderWindowId, "win-A");
      winA.socket.destroy();
    } finally {
      await daemon.shutdown("cleanup");
      rmSync(dir, { recursive: true, force: true });
    }

    // Regression (a): Conflict self-recovery via Panel AND separately via IDE Settings!
    for (const recoveryPath of ["panel", "settings"] as const) {
      const p1 = await allocFreePort();
      const tA = await allocFreePort();
      const tB = await allocFreePort();
      const uid = typeof process.getuid === "function" ? process.getuid() : 1000;
      const managedSock = getDaemonSocketPath(uid, p1);
      const envA = createRemoteExtensionHarness({
        "antigravityTether.remoteProxyPort": p1,
        "antigravityTether.tunnelPort": tA,
        "antigravityTether.autoConfigureHttpProxy": false,
      });
      const envB = createRemoteExtensionHarness({
        "antigravityTether.remoteProxyPort": p1,
        "antigravityTether.tunnelPort": tB,
        "antigravityTether.autoConfigureHttpProxy": false,
      });
      try {
        envA.activate();
        assert.equal(await waitUntil(() => envA.connectTunnelCalls.length >= 1), true);
        envB.activate();
        assert.equal(
          await waitUntil(() => envB.warnings.some((w) => /port conflict|端口冲突/i.test(w))),
          true,
          `(${recoveryPath}) Window B must hit port conflict warning`,
        );

        if (recoveryPath === "panel") {
          envB.commands.get("antigravityTether.openPanel")?.();
          const bridge = envB.getPanelBridge();
          assert.ok(bridge);
          await bridge.onSaveRemoteSettings({
            remoteProxyPort: p1,
            tunnelPort: tA,
            remoteIdleTimeoutMinutes: 15,
            bootQueueTimeoutMs: 12_000,
            autoConfigureHttpProxy: false,
          });
        } else {
          envB.globalCfg["antigravityTether.tunnelPort"] = tA;
          envB.fireConfigChange();
        }

        assert.equal(
          await waitUntil(async () => {
            const probe = await connectUds(managedSock);
            sendNdjson(probe.socket, { type: "GET_STATUS", requestId: "chk" });
            const st = await probe.waitFor((m) => m.type === "STATUS_UPDATE" && m.requestId === "chk");
            probe.socket.destroy();
            return st.type === "STATUS_UPDATE" && st.status.connectedWindows === 2;
          }, 4_000),
          true,
          `(${recoveryPath}) Window B must self-recover as Standby (connectedWindows === 2)`,
        );
        assert.equal(envB.globalCfg["antigravityTether.tunnelPort"], tA);

        envB.deactivate();
        await (envA.commands.get("antigravityTether.disableAndCleanup")?.() as Promise<void>);
        await waitUntil(async () => !(await isPortOpen(p1)));
      } finally {
        envB.cleanup();
        envA.cleanup();
      }
    }

    // H1 + L1: Previously-connected Window A (with autoConfigureHttpProxy: true!) loses daemon ->
    // Window B starts P1/T2 -> A reconnects & hits conflict -> A switches to fresh P2/T3 via Panel
    // (opened AFTER envB.activate(), testing L1!) AND via IDE Settings -> MUST converge http.proxy
    // AND remote.portsAttributes to the new ports and retire stale T1!
    for (const recoveryPath of ["panel", "settings"] as const) {
      const p1 = await allocFreePort();
      const t1 = await allocFreePort();
      const t2 = await allocFreePort();
      const pNew = await allocFreePort();
      const tNew = await allocFreePort();
      const uid = typeof process.getuid === "function" ? process.getuid() : 1000;
      const managedSock1 = getDaemonSocketPath(uid, p1);
      const envA = createRemoteExtensionHarness({
        "antigravityTether.remoteProxyPort": p1,
        "antigravityTether.tunnelPort": t1,
        "antigravityTether.autoConfigureHttpProxy": true,
      });
      const envB = createRemoteExtensionHarness({
        "antigravityTether.remoteProxyPort": p1,
        "antigravityTether.tunnelPort": t2,
        "antigravityTether.autoConfigureHttpProxy": false,
      });
      try {
        // 1. Window A connects cleanly to P1/T1 and converges Machine http.proxy & portsAttributes[T1]
        envA.activate();
        assert.equal(
          await waitUntil(() => {
            const attrs = envA.globalCfg["remote.portsAttributes"] as Record<string, unknown> | undefined;
            return (
              envA.connectTunnelCalls.length >= 1 &&
              envA.globalCfg["http.proxy"] === `http://127.0.0.1:${p1}` &&
              Boolean(attrs && attrs[String(t1)])
            );
          }),
          true,
        );

        // 2. Shut down the P1/T1 daemon cleanly (non-user-disabled) so Window A drops & schedules 1s reconnect
        const stopper = await connectUds(managedSock1);
        sendNdjson(stopper.socket, { type: "SHUTDOWN", reason: "replace-daemon" });
        stopper.socket.end();
        assert.equal(await waitUntil(async () => !(await isPortOpen(p1))), true);

        // 3. Window B starts a replacement daemon on P1/T2 BEFORE Window A's reconnect finishes
        envB.activate();
        assert.equal(await waitUntil(() => envB.connectTunnelCalls.length >= 1), true);

        // 4. Wait until Window A's 1s auto-reconnect fires, hits port conflict on P1/T2, and detaches
        await new Promise((r) => setTimeout(r, 1_300));
        const connectsBeforeRecovery = envA.connectTunnelCalls.length;

        // 5. L1: Open Window A's panel AFTER Window B was activated — A must get its OWN panel bridge!
        //    Switch Window A to a fresh available port pair (pNew/tNew) keeping autoConfigureHttpProxy=true!
        if (recoveryPath === "panel") {
          envA.commands.get("antigravityTether.openPanel")?.();
          const bridgeA = envA.getPanelBridge();
          assert.ok(bridgeA, "L1: Window A opened AFTER envB.activate() must receive its own panel bridge");
          assert.equal(envB.getPanelBridge(), null, "L1: Window B must NOT receive Window A's panel bridge");
          const saveRes = await bridgeA.onSaveRemoteSettings({
            remoteProxyPort: pNew,
            tunnelPort: tNew,
            remoteIdleTimeoutMinutes: 15,
            bootQueueTimeoutMs: 12_000,
            autoConfigureHttpProxy: true,
          });
          assert.equal(saveRes.restarted, true);
        } else {
          envA.globalCfg["antigravityTether.remoteProxyPort"] = pNew;
          envA.globalCfg["antigravityTether.tunnelPort"] = tNew;
          envA.fireConfigChange();
        }

        // 6. H1: New daemon listening, new tunnel connected, AND Machine http.proxy + portsAttributes converged!
        assert.equal(
          await waitUntil(() => {
            const attrs = envA.globalCfg["remote.portsAttributes"] as Record<string, unknown> | undefined;
            const latestTunnelCall = envA.connectTunnelCalls[envA.connectTunnelCalls.length - 1];
            return (
              envA.connectTunnelCalls.length > connectsBeforeRecovery &&
              latestTunnelCall?.["tunnelPort"] === tNew &&
              envA.globalCfg["http.proxy"] === `http://127.0.0.1:${pNew}` &&
              Boolean(attrs && attrs[String(tNew)] && !attrs[String(t1)])
            );
          }, 4_000),
          true,
          `H1 (${recoveryPath}): port recovery must connect new tunnel AND converge http.proxy & portsAttributes (retiring stale T1)`,
        );
        assert.equal(envA.globalCfg["antigravityTether.remoteProxyPort"], pNew);
        assert.equal(envA.globalCfg["antigravityTether.tunnelPort"], tNew);

        await (envA.commands.get("antigravityTether.disableAndCleanup")?.() as Promise<void>);
        await waitUntil(async () => !(await isPortOpen(pNew)));
        await (envB.commands.get("antigravityTether.disableAndCleanup")?.() as Promise<void>);
        await waitUntil(async () => !(await isPortOpen(p1)));
      } finally {
        envA.cleanup();
        envB.cleanup();
      }
    }

    // H1 (second half): Unattached window after initial conflict re-saves SAME port in Panel -> MUST retry attach!
    {
      const p1 = await allocFreePort();
      const tA = await allocFreePort();
      const tB = await allocFreePort();
      const envA = createRemoteExtensionHarness({
        "antigravityTether.remoteProxyPort": p1,
        "antigravityTether.tunnelPort": tA,
        "antigravityTether.autoConfigureHttpProxy": false,
      });
      const envB = createRemoteExtensionHarness({
        "antigravityTether.remoteProxyPort": p1,
        "antigravityTether.tunnelPort": tB,
        "antigravityTether.autoConfigureHttpProxy": false,
      });
      try {
        envA.activate();
        assert.equal(await waitUntil(() => envA.connectTunnelCalls.length >= 1), true);
        envB.activate();
        assert.equal(
          await waitUntil(() => envB.warnings.some((w) => /port conflict|端口冲突/i.test(w))),
          true,
        );

        // Stop Window A & its daemon so P/tB is now free
        await (envA.commands.get("antigravityTether.disableAndCleanup")?.() as Promise<void>);
        assert.equal(await waitUntil(async () => !(await isPortOpen(p1))), true);

        // User re-saves the EXACT SAME port (p1/tB) in Window B's panel -> must retry attach & connect!
        envB.commands.get("antigravityTether.openPanel")?.();
        const bridgeB = envB.getPanelBridge();
        assert.ok(bridgeB);
        const res = await bridgeB.onSaveRemoteSettings({
          remoteProxyPort: p1,
          tunnelPort: tB,
          remoteIdleTimeoutMinutes: 15,
          bootQueueTimeoutMs: 12_000,
          autoConfigureHttpProxy: false,
        });
        assert.equal(res.restarted, true, "Re-saving unchanged port while unattached must retry attach");
        assert.equal(await waitUntil(() => envB.connectTunnelCalls.length >= 1), true);

        await (envB.commands.get("antigravityTether.disableAndCleanup")?.() as Promise<void>);
        await waitUntil(async () => !(await isPortOpen(p1)));
      } finally {
        envB.cleanup();
        envA.cleanup();
      }
    }
  });
});

describe("v0.2.4 Suite 4 — Configuration write & rollback fault matrix (M2, M3, M5, L1)", () => {
  it("verifies mergeNoProxyEntries, M3 ownership, concurrent rollback preservation, M2 partial rollback, and M5 offline retirement", async () => {
    assert.deepEqual(mergeNoProxyEntries(["Localhost", "corp.internal", "localhost"], ["localhost", "127.0.0.1"]), {
      merged: ["Localhost", "corp.internal", "127.0.0.1"],
      added: ["127.0.0.1"],
    });

    // --- M3a / (d): concurrent ["LOCALHOST", "corp.internal"] during globalState.update -> cleanup preserves BOTH ---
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

    // --- M3b / (d): http.noProxy write throws -> user later adds ["localhost", "corp.internal"] -> cleanup preserves BOTH ---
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

    // --- M2 + (d): concurrent edit remoteIdleTimeoutMinutes = 39 during failed port switch is preserved on rollback;
    //     writeChangedRemoteSettings write failure + rollback failure surfaces structured failedKeys! ---
    {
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
    }

    // --- M1 (post-write interruption): http.noProxy succeeds, confirm globalState.update fails ->
    //     fresh controller restarts, promotes pendingWrite -> cleanup removes all 8 Tether defaults! ---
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

    // --- M1 (pre-write interruption): only pendingWrite persisted (before http.noProxy ran),
    //     user manually sets ["LOCALHOST", "corp.internal"] -> rebuilt controller cleanup preserves BOTH! ---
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

    // --- M1 (Priority #2): concurrent delete of corp.internal OR concurrent add of lowercase "localhost"
    //     during pendingWrite staging + confirm persistence failure -> restart & cleanup stay exact! ---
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
              const rec = v as {
                noProxy?: { addedEntries?: string[]; pendingWrite?: { target?: string[]; added?: string[] } };
              } | undefined;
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
              return Boolean(r?.noProxy && r.noProxy.pendingWrite === undefined && (r.noProxy.addedEntries?.length ?? 0) > 0);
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

    // --- M2 (Priority #3: BOTH IDE Settings AND Panel failure recovery apply surviving non-port edits!)
    //     & M3 (user deletes explicit key -> manifest default true must NOT fool rollback!) ---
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
              if (
                enableAutoDuringPanelFail &&
                full === "antigravityTether.remoteProxyPort" &&
                val === p1
              ) {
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

    // --- M5: offline tunnelPort edit retires stale t1 from remote.portsAttributes ---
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

describe("v0.2.4 Suite 5 — Single-execution lifecycle (L1), uncertain shutdown (M1), and 100x stability (c)", () => {
  it("L1: manual reconnectTunnel (CLAIM_LEADER) invokes asExternalUri exactly once", async () => {
    const p1 = await allocFreePort();
    const t1 = await allocFreePort();
    const env = createRemoteExtensionHarness({
      "antigravityTether.remoteProxyPort": p1,
      "antigravityTether.tunnelPort": t1,
      "antigravityTether.autoConfigureHttpProxy": false,
    });
    try {
      env.activate();
      assert.equal(await waitUntil(() => env.asExternalUriCalls.length === 1), true);
      await new Promise((r) => setTimeout(r, 120));
      const beforeReconnect = env.asExternalUriCalls.length;
      await (env.commands.get("antigravityTether.reconnect")?.() as Promise<void>);
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(
        env.asExternalUriCalls.length - beforeReconnect,
        1,
        "L1: manual CLAIM_LEADER reconnect must invoke asExternalUri EXACTLY ONCE",
      );
      await (env.commands.get("antigravityTether.disableAndCleanup")?.() as Promise<void>);
      await waitUntil(async () => !(await isPortOpen(p1)));
    } finally {
      env.cleanup();
    }
  });

  it("M1 + (c): 100 consecutive rejected port switches leak zero close listeners; timeout/ERROR/disconnected abort cleanly", async () => {
    const p1 = await allocFreePort();
    const t1 = await allocFreePort();
    const p2 = await allocFreePort();
    const uid = typeof process.getuid === "function" ? process.getuid() : 1000;
    const managedSock = getDaemonSocketPath(uid, p1);
    const realDaemon = new RemoteProxyDaemon({
      remoteProxyPort: p1,
      tunnelPort: t1,
      socketPath: managedSock,
      idleTimeoutMs: 60_000,
      pingIntervalMs: 0,
    });

    const env = createRemoteExtensionHarness({
      "antigravityTether.remoteProxyPort": p1,
      "antigravityTether.tunnelPort": t1,
      "antigravityTether.autoConfigureHttpProxy": true,
    });
    const origWrite = net.Socket.prototype.write;
    const origCreateConn = net.createConnection;
    let capturedUdsSock: net.Socket | null = null;
    try {
      let interceptMode: "none" | "timeout" | "error" = "none";
      await realDaemon.start();

      net.createConnection = ((...args: unknown[]): net.Socket => {
        const s = (origCreateConn as (...a: unknown[]) => net.Socket)(...args);
        if (typeof args[0] === "string" && args[0] === managedSock) {
          capturedUdsSock = s;
        }
        return s;
      }) as typeof net.createConnection;

      env.activate();
      assert.equal(await waitUntil(() => env.globalCfg["http.proxy"] === `http://127.0.0.1:${p1}`), true);
      net.createConnection = origCreateConn;
      assert.ok(capturedUdsSock);

      env.commands.get("antigravityTether.openPanel")?.();
      const bridge = env.getPanelBridge();
      assert.ok(bridge);

      // Register Standby B so port switches are rejected deterministically
      const winB = await connectUds(managedSock);
      sendNdjson(winB.socket, {
        type: "HELLO",
        windowId: "standby-100",
        pid: process.pid,
        expectedProxyPort: p1,
        expectedTunnelPort: t1,
        protocolVersion: PROTOCOL_VERSION,
      });
      await winB.waitFor((m) => m.type === "WELCOME");

      // Send a mismatched HELLO with panel open (M4: must NOT register window or leak statsSubscribed)
      const mismatchSock = await connectUds(managedSock);
      sendNdjson(mismatchSock.socket, {
        type: "HELLO",
        windowId: "mismatch-panel",
        pid: process.pid,
        expectedProxyPort: p1,
        expectedTunnelPort: t1 + 9,
        protocolVersion: PROTOCOL_VERSION,
      });
      await mismatchSock.waitFor((m) => m.type === "WELCOME");
      sendNdjson(mismatchSock.socket, { type: "SUBSCRIBE_STATS", windowId: "mismatch-panel", enabled: true });
      mismatchSock.socket.destroy();
      assert.equal(realDaemon.getStatusSnapshot().connectedWindows, 2, "Mismatched HELLO must not register window");

      const baselineCloseListeners = (capturedUdsSock as net.Socket).listenerCount("close");
      let warningsCount = 0;
      const onWarn = (): void => {
        warningsCount += 1;
      };
      process.on("warning", onWarn);
      try {
        for (let i = 0; i < 100; i += 1) {
          await assert.rejects(
            () =>
              bridge.onSaveRemoteSettings({
                remoteProxyPort: p2,
                tunnelPort: t1,
                remoteIdleTimeoutMinutes: 15,
                bootQueueTimeoutMs: 12_000,
                autoConfigureHttpProxy: true,
              }),
            /another window|另一窗口/i,
          );
        }
      } finally {
        process.off("warning", onWarn);
      }
      assert.equal(
        (capturedUdsSock as net.Socket).listenerCount("close"),
        baselineCloseListeners,
        "M1: 100 rejected port switches must leave socket close listener count completely flat",
      );
      assert.equal(warningsCount, 0, "M1: zero MaxListenersExceededWarning expected");
      winB.socket.destroy();
      await waitUntil(() => realDaemon.getStatusSnapshot().connectedWindows === 1);

      // Now verify timeout, ERROR reply, and disconnected socket -> uncertain
      net.Socket.prototype.write = function (this: net.Socket, chunk: unknown, ...rest: unknown[]): boolean {
        if (
          interceptMode !== "none" &&
          typeof chunk === "string" &&
          chunk.includes('"type":"SHUTDOWN"') &&
          chunk.includes("onlyIfSoleWindowId")
        ) {
          let activeUdsReqId = "";
          try {
            const parsed = JSON.parse(chunk.trim()) as { requestId?: string };
            activeUdsReqId = parsed.requestId ?? "";
          } catch {
            // ignore
          }
          if (interceptMode === "error" && activeUdsReqId) {
            queueMicrotask(() => {
              this.emit(
                "data",
                Buffer.from(
                  `${JSON.stringify({ type: "ERROR", requestId: activeUdsReqId, code: "INTERNAL", message: "sim-err" })}\n`,
                ),
              );
            });
          }
          return true;
        }
        return (origWrite as (...args: unknown[]) => boolean).call(this, chunk, ...rest);
      };

      try {
        interceptMode = "timeout";
        await assert.rejects(
          () =>
            bridge.onSaveRemoteSettings({
              remoteProxyPort: p2,
              tunnelPort: t1,
              remoteIdleTimeoutMinutes: 15,
              bootQueueTimeoutMs: 12_000,
              autoConfigureHttpProxy: true,
            }),
          /Could not confirm|无法确认/i,
        );
        assert.equal(env.globalCfg["http.proxy"], `http://127.0.0.1:${p1}`);
        assert.equal(await isPortOpen(p2), false);

        interceptMode = "error";
        await assert.rejects(
          () =>
            bridge.onSaveRemoteSettings({
              remoteProxyPort: p2,
              tunnelPort: t1,
              remoteIdleTimeoutMinutes: 15,
              bootQueueTimeoutMs: 12_000,
              autoConfigureHttpProxy: true,
            }),
          /Could not confirm|无法确认/i,
        );
        assert.equal(env.globalCfg["http.proxy"], `http://127.0.0.1:${p1}`);
        assert.equal(await isPortOpen(p2), false);
      } finally {
        net.Socket.prototype.write = origWrite;
        interceptMode = "none";
      }

      // Established session whose UDS unexpectedly dropped -> STILL protects with "uncertain" rollback!
      await realDaemon.shutdown("drop-for-m1");
      await new Promise((r) => setTimeout(r, 80));
      await assert.rejects(
        () =>
          bridge.onSaveRemoteSettings({
            remoteProxyPort: p2,
            tunnelPort: t1,
            remoteIdleTimeoutMinutes: 15,
            bootQueueTimeoutMs: 12_000,
            autoConfigureHttpProxy: true,
          }),
        /Could not confirm|无法确认/i,
      );
      assert.equal(env.globalCfg["http.proxy"], `http://127.0.0.1:${p1}`);
      assert.equal(env.globalCfg["antigravityTether.remoteProxyPort"], p1);
      assert.equal(await isPortOpen(p2), false);
    } finally {
      net.createConnection = origCreateConn;
      net.Socket.prototype.write = origWrite;
      await realDaemon.shutdown("cleanup");
      env.cleanup();
    }
  });
});
