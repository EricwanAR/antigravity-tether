import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { RemoteProxyDaemon } from "../packages/remote/src/worker/remote-proxy-worker.ts";
import {
  MuxSession,
  PROTOCOL_VERSION,
  getDaemonSocketPath,
  sendNdjson,
  tokenFromHex,
} from "../packages/shared/src/index.ts";
import {
  allocFreePort,
  connectUds,
  createRemoteExtensionHarness,
  isPortOpen,
  makeConnectedLocalStatus,
  waitUntil,
} from "./helpers/remote-ext-harness.ts";

describe("WELCOME tunnelPort mismatch handling", () => {
  it("restarts sole-window daemon when configured tunnelPort differs from running daemon", async () => {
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
      assert.equal(
        await waitUntil(() => envNew.connectTunnelCalls.length >= 1, 5_000),
        true,
        "#7 sole: restarted daemon connects on tNew",
      );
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
  });

  it("warns and leaves Window A untouched on multi-window WELCOME tunnelPort mismatch", async () => {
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
  });
});

describe("Multi-window port-switch rejection", () => {
  it("keeps Leader A, activeMuxClient, and the single CONNECT mux-test.invalid:443 MuxStream echoing before and after rejection", async () => {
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

describe("WELCOME port conflict zero-pollution and self-recovery", () => {
  it("never mutates Window A state on mismatched HELLO", async () => {
    const dir = mkdtempSync(join(tmpdir(), "at-h3-"));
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
  });

  it("lets Window B self-recover via Panel and IDE Settings after port conflict", async () => {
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
  });

  it("recovers previously-connected Window A to fresh ports with Machine settings convergence and lets unattached windows retry the same port", async () => {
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

describe("Repeated port-switch rejection stability and uncertain shutdown protection", () => {
  it("leaks zero close listeners across 100 consecutive rejected port switches and aborts cleanly on timeout, ERROR, or disconnected UDS", async () => {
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
