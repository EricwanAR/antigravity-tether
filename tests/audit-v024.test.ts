import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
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
  getDaemonSocketPath,
  getLegacyDaemonSocketPath,
  mergeNoProxy,
  mergeNoProxyEntries,
  MuxSession,
  NdjsonFramer,
  PROTOCOL_VERSION,
  sendNdjson,
  tokenFromHex,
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

describe("v0.2.4 Suite 1 — Cross-version legacy daemon upgrade handover (H1 Option 1B)", () => {
  it("hands over a 0.2.2 daemon into the 0700 private dir, rejects stubborn legacy sockets, and ignores symlinks", async () => {
    const uid = typeof process.getuid === "function" ? process.getuid() : 1000;
    const legacyBase = mkdtempSync(join(tmpdir(), "at-v024-leg-"));

    try {
      // 1a. Real compliant 0.2.2 daemon (0 windows, 15m idle timeout) steps aside for 0.2.4 one-way nudge!
      const p1 = await allocFreePort();
      const t1 = await allocFreePort();
      const legacyPath1 = getLegacyDaemonSocketPath(uid, p1, legacyBase);
      const legacyDaemon = new RemoteProxyDaemon({
        remoteProxyPort: p1,
        tunnelPort: t1,
        socketPath: legacyPath1,
        idleTimeoutMs: 15 * 60_000,
        pingIntervalMs: 0,
      });
      await legacyDaemon.start();
      // Register daemonExtensionVersion = "0.2.2" via initial HELLO, then disconnect (0 windows, 15m idle)
      const initClient = await connectUds(legacyPath1);
      sendNdjson(initClient.socket, {
        type: "HELLO",
        windowId: "legacy-win",
        pid: process.pid,
        extensionVersion: "0.2.2",
        protocolVersion: PROTOCOL_VERSION,
      } as never);
      await initClient.waitFor((m) => m.type === "WELCOME");
      initClient.socket.destroy();
      assert.equal(await waitUntil(() => legacyDaemon.getStatusSnapshot().connectedWindows === 0), true);
      assert.equal(legacyDaemon.isStopped, false);

      const newSockPath = getDaemonSocketPath(uid, p1);
      const bootRes = await ensureRemoteDaemon({
        remoteProxyPort: p1,
        tunnelPort: t1,
        extensionVersion: "0.2.4",
        legacyBaseDir: legacyBase,
      });
      assert.equal(bootRes.coldStart, true, "0.2.4 must cold-bind cleanly after legacy handover");
      assert.equal(bootRes.socketPath, newSockPath);
      assert.equal(legacyDaemon.isStopped, true, "0.2.2 daemon must have stepped aside cleanly");

      // Clean up the newly forked 0.2.4 daemon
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

      // 1b. Stubborn legacy socket that ignores nudge -> throws LegacyDaemonConflictError
      const p2 = await allocFreePort();
      const t2 = await allocFreePort();
      const legacyPath2 = getLegacyDaemonSocketPath(uid, p2, legacyBase);
      const holder = net.createServer();
      await new Promise<void>((r) => holder.listen(p2, "127.0.0.1", r));
      const stubbornUds = net.createServer((s) => {
        s.on("data", () => {});
      });
      await new Promise<void>((r) => stubbornUds.listen(legacyPath2, r));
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
      } finally {
        await new Promise<void>((r) => stubbornUds.close(() => r()));
        await new Promise<void>((r) => holder.close(() => r()));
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
          (err: unknown) =>
            err instanceof Error && !(err instanceof LegacyDaemonConflictError),
        );
        assert.equal(decoyConnections, 0, "Symlink at legacy path MUST NEVER be nudged or connected");
      } finally {
        await new Promise<void>((r) => decoySrv.close(() => r()));
        await new Promise<void>((r) => holder3.close(() => r()));
      }
    } finally {
      rmSync(legacyBase, { recursive: true, force: true });
    }
  });
});

describe("v0.2.4 Suite 2 — Multi-window port-switch rejection preserves active MuxStream (H2)", () => {
  it("keeps Leader A, tunnelSession, and an active bidirectional MuxStream alive when port switch is rejected", async () => {
    const p1 = await allocFreePort();
    const t1 = await allocFreePort();
    const p2 = await allocFreePort();
    const uid = typeof process.getuid === "function" ? process.getuid() : 1000;
    const sockPath = getDaemonSocketPath(uid, p1);

    let activeMuxClient: MuxSession | null = null;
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
              accept();
              const up = net.connect(echoPort, "127.0.0.1");
              up.on("error", () => stream.destroy());
              stream.on("error", () => up.destroy());
              stream.pipe(up).pipe(stream);
            });
            activeMuxClient = mux;
            tunnelConnectResolve();
            return {
              ok: true,
              status: {
                state: "connected",
                localProxy: { host: "127.0.0.1", port: 7890, type: "http" },
                tunnelEndpoint: null,
                rttMs: 1,
                activeStreams: 0,
                totalStreams: 0,
                bytesUp: 0,
                bytesDown: 0,
                connectedAt: Date.now(),
                reconnectAttempt: 0,
                lastError: null,
                pid: null,
              },
            };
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

      // Open an active CONNECT stream through Leader A's proxy -> MuxSession -> echoServer
      const proxySock = net.connect(p1, "127.0.0.1");
      await new Promise<void>((r) => proxySock.once("connect", r));
      proxySock.write(`CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\nHost: 127.0.0.1:${echoPort}\r\n\r\n`);
      const connResp = await new Promise<string>((r) => proxySock.once("data", (d) => r(d.toString("latin1"))));
      assert.ok(connResp.includes("200 Connection Established"));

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

      // Existing MuxStream MUST keep echoing cleanly AFTER rejection, and settings rolled back to p1!
      assert.equal(await roundTrip("after-rejected-switch"), "after-rejected-switch");
      assert.equal(envA.globalCfg["antigravityTether.remoteProxyPort"], p1);
      assert.equal(await isPortOpen(p1), true);
      assert.equal(await isPortOpen(p2), false);

      proxySock.destroy();
      winB.socket.destroy();
      await waitUntil(async () => {
        const probe = await connectUds(sockPath);
        sendNdjson(probe.socket, { type: "GET_STATUS", requestId: "s" });
        const st = await probe.waitFor((m) => m.type === "STATUS_UPDATE" && m.requestId === "s");
        probe.socket.destroy();
        return st.type === "STATUS_UPDATE" && st.status.connectedWindows === 1;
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

describe("v0.2.4 Suite 3 — WELCOME port conflict zero-pollution (H3)", () => {
  it("never mutates Window A's routingMode, proxyAgentTerminal, window count, or Leader on mismatched HELLO", async () => {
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

      // Window B sends mismatched expectedTunnelPort WITH conflicting routingMode & proxyAgentTerminal!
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

      // Confirm ZERO state pollution on Window A's daemon!
      const snap = daemon.getStatusSnapshot();
      assert.equal(snap.connectedWindows, 1, "Mismatched Window B must NOT be registered");
      assert.equal(snap.routingMode, "auto", "Mismatched Window B must NOT merge routingMode");
      assert.equal(snap.proxyAgentTerminal, false, "Mismatched Window B must NOT merge proxyAgentTerminal");
      assert.equal(snap.leaderWindowId, "win-A", "Leader must remain win-A");

      winA.socket.destroy();
    } finally {
      await daemon.shutdown("cleanup");
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("v0.2.4 Suite 4 — Configuration write & rollback fault matrix (M2, M3, M5)", () => {
  it("verifies shared mergeNoProxyEntries, M3a/M3b noProxy ownership, M2 partial rollback, and M5 offline tunnelPort retirement", async () => {
    // Shared mergeNoProxyEntries unit check
    assert.deepEqual(mergeNoProxyEntries(["Localhost", "corp.internal", "localhost"], ["localhost", "127.0.0.1"]), {
      merged: ["Localhost", "corp.internal", "127.0.0.1"],
      added: ["127.0.0.1"],
    });
    assert.equal(mergeNoProxy("corp.internal", ["localhost", "CORP.INTERNAL"]), "corp.internal,localhost");

    // --- M3a: concurrent corp.internal insertion during globalState.update() before httpCfg.update("noProxy") ---
    {
      const p1 = await allocFreePort();
      const t1 = await allocFreePort();
      let injectedCorp = false;
      const env = createRemoteExtensionHarness(
        {
          "antigravityTether.remoteProxyPort": p1,
          "antigravityTether.tunnelPort": t1,
          "antigravityTether.autoConfigureHttpProxy": true,
        },
        {
          hooks: {
            onStateUpdate: (_k, v) => {
              const rec = v as { noProxy?: { addedEntries?: string[] } } | undefined;
              if (!injectedCorp && rec?.noProxy?.addedEntries && rec.noProxy.addedEntries.length > 0) {
                injectedCorp = true;
                env.globalCfg["http.noProxy"] = ["corp.internal"];
              }
            },
          },
        },
      );
      try {
        env.activate();
        assert.equal(await waitUntil(() => Array.isArray(env.globalCfg["http.noProxy"])), true);
        assert.equal(injectedCorp, true);
        const noProxy = env.globalCfg["http.noProxy"] as string[];
        assert.ok(noProxy.includes("corp.internal"), "M3a: concurrent corp.internal must be preserved");
        assert.ok(noProxy.includes("localhost"), "M3a: default localhost must also be merged");
        await (env.commands.get("antigravityTether.disableAndCleanup")?.() as Promise<void>);
        await waitUntil(async () => !(await isPortOpen(p1)));
      } finally {
        env.cleanup();
      }
    }

    // --- M3b: failed http.proxy write (before noProxy touched) + user sets ["localhost", "corp.internal"] -> cleanup preserves "localhost" ---
    {
      const p1 = await allocFreePort();
      const t1 = await allocFreePort();
      let failProxy = true;
      const env = createRemoteExtensionHarness(
        {
          "antigravityTether.remoteProxyPort": p1,
          "antigravityTether.tunnelPort": t1,
          "antigravityTether.autoConfigureHttpProxy": true,
        },
        {
          hooks: {
            onConfigUpdate: (full) => {
              if (failProxy && full === "http.proxy") {
                failProxy = false;
                throw new Error("sim-proxy-fail-before-noproxy");
              }
            },
          },
        },
      );
      try {
        env.activate();
        assert.equal(await waitUntil(() => !failProxy && isPortOpen(p1)), true);
        await new Promise((r) => setTimeout(r, 80));
        // User manually configures http.noProxy while Tether never touched it
        env.globalCfg["http.noProxy"] = ["localhost", "corp.internal"];
        await (env.commands.get("antigravityTether.disableAndCleanup")?.() as Promise<void>);
        assert.deepEqual(
          env.globalCfg["http.noProxy"],
          ["localhost", "corp.internal"],
          "M3b: cleanup must NOT delete user's localhost when addedEntries is empty",
        );
        await waitUntil(async () => !(await isPortOpen(p1)));
      } finally {
        env.cleanup();
      }
    }

    // --- M2: start with autoConfigureHttpProxy: false, switch to p2/t2 + autoConfigureHttpProxy: true
    // -> http.proxy write for p2 fails -> rollback fails on autoConfigureHttpProxy: false -> BOTH p1 & t1 STILL roll back! ---
    {
      const p1b = await allocFreePort();
      const t1b = await allocFreePort();
      const p2b = await allocFreePort();
      const t2b = await allocFreePort();
      let failP2b = false;
      let failAutoRb = false;
      const env2 = createRemoteExtensionHarness(
        {
          "antigravityTether.remoteProxyPort": p1b,
          "antigravityTether.tunnelPort": t1b,
          "antigravityTether.autoConfigureHttpProxy": false,
        },
        {
          hooks: {
            onConfigUpdate: (full, val) => {
              if (failP2b && full === "http.proxy" && val === `http://127.0.0.1:${p2b}`) {
                failP2b = false;
                throw new Error("sim-p2b-proxy-fail");
              }
              if (
                failAutoRb &&
                full === "antigravityTether.autoConfigureHttpProxy" &&
                val === false
              ) {
                failAutoRb = false;
                throw new Error("sim-auto-rb-fail");
              }
            },
          },
        },
      );
      try {
        env2.activate();
        assert.equal(await waitUntil(() => isPortOpen(p1b)), true);
        env2.commands.get("antigravityTether.openPanel")?.();
        const bridge = env2.getPanelBridge();
        assert.ok(bridge);

        failP2b = true;
        failAutoRb = true;
        await assert.rejects(
          () =>
            bridge.onSaveRemoteSettings({
              remoteProxyPort: p2b,
              tunnelPort: t2b,
              remoteIdleTimeoutMinutes: 15,
              bootQueueTimeoutMs: 12_000,
              autoConfigureHttpProxy: true,
            }),
          /partial settings rollback failed for: autoConfigureHttpProxy/,
        );
        assert.equal(env2.globalCfg["antigravityTether.remoteProxyPort"], p1b, "M2: remoteProxyPort must STILL roll back");
        assert.equal(env2.globalCfg["antigravityTether.tunnelPort"], t1b, "M2: tunnelPort must STILL roll back");
        assert.equal(await waitUntil(() => isPortOpen(p1b)), true);
        assert.equal(await waitUntil(async () => !(await isPortOpen(p2b))), true);
        await (env2.commands.get("antigravityTether.disableAndCleanup")?.() as Promise<void>);
        await waitUntil(async () => !(await isPortOpen(p1b)));
      } finally {
        env2.cleanup();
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

        // Instance 2 starts offline-edited to t2 with persisted globalState & remote.portsAttributes from env1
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

describe("v0.2.4 Suite 5 — Single-execution lifecycle (L1) & uncertain shutdown (M1)", () => {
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

  it("M1: IPC timeout, ERROR reply, and disconnected socket during port switch abort without touching http.proxy or launching p2", async () => {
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
    try {
      let interceptMode: "none" | "timeout" | "error" = "none";
      await realDaemon.start();

      env.activate();
      assert.equal(await waitUntil(() => env.globalCfg["http.proxy"] === `http://127.0.0.1:${p1}`), true);
      env.commands.get("antigravityTether.openPanel")?.();
      const bridge = env.getPanelBridge();
      assert.ok(bridge);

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
        // 1. IPC timeout -> uncertain -> aborts without touching http.proxy or launching p2!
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

        // 2. ERROR reply -> uncertain -> aborts without touching http.proxy or launching p2!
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

      // 3. Disconnected socket -> uncertain -> aborts without touching http.proxy or launching p2!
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
      assert.equal(await isPortOpen(p2), false);
    } finally {
      net.Socket.prototype.write = origWrite;
      await realDaemon.shutdown("cleanup");
      env.cleanup();
    }
  });
});
