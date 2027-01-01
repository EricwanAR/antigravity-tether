import assert from "node:assert/strict";
import net from "node:net";
import { describe, it } from "node:test";
import { MuxSession, tokenFromHex } from "../packages/shared/src/index.ts";
import {
  allocFreePort,
  createRemoteExtensionHarness,
  isPortOpen,
  waitUntil,
} from "./helpers/remote-ext-harness.ts";

describe("Shared daemon lifecycle and single-execution tunnel failover", () => {
  it("does not shut down Window A's shared daemon when Standby Window B disconnects", async () => {
    const p1 = await allocFreePort();
    const t1 = await allocFreePort();
    const envA = createRemoteExtensionHarness(
      {
        "antigravityTether.remoteProxyPort": p1,
        "antigravityTether.tunnelPort": t1,
        "antigravityTether.autoConfigureHttpProxy": false,
      },
      { version: "0.2.2" },
    );
    const envB = createRemoteExtensionHarness(
      {
        "antigravityTether.remoteProxyPort": p1,
        "antigravityTether.tunnelPort": t1,
        "antigravityTether.autoConfigureHttpProxy": false,
      },
      { version: "0.2.2" },
    );
    const origNetConnect = net.createConnection;
    try {
      envA.activate();
      assert.equal(await waitUntil(() => isPortOpen(p1)), true, "H1: Window A daemon listening");

      // Deterministic barrier: wait until Window B connects to UDS and receives WELCOME
      let winBWelcomeResolve!: () => void;
      const winBWelcomeP = new Promise<void>((res) => {
        winBWelcomeResolve = res;
      });
      net.createConnection = ((...args: unknown[]): net.Socket => {
        const sock = (origNetConnect as (...a: unknown[]) => net.Socket)(...args);
        if (typeof args[0] === "string" && args[0].endsWith(".sock")) {
          let buf = "";
          const onData = (c: Buffer): void => {
            buf += c.toString("utf8");
            if (buf.includes('"type":"WELCOME"')) {
              sock.off("data", onData);
              winBWelcomeResolve();
            }
          };
          sock.on("data", onData);
        }
        return sock;
      }) as typeof net.createConnection;

      envB.activate();
      await Promise.race([
        winBWelcomeP,
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error("Timed out waiting for Window B WELCOME")), 3_000)),
      ]);
      net.createConnection = origNetConnect;
      envB.deactivate();
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(await isPortOpen(p1), true, "H1: cancelling Window B MUST NOT shut down Window A's shared daemon");

      await (envA.commands.get("antigravityTether.disableAndCleanup")?.() as Promise<void>);
      await waitUntil(async () => !(await isPortOpen(p1)));
    } finally {
      net.createConnection = origNetConnect;
      envB.cleanup();
      envA.cleanup();
    }
  });

  it("invokes asExternalUri exactly once on manual reconnectTunnel (CLAIM_LEADER)", async () => {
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

  it("keeps onAutoForward=silent and releases exact port on retry, tunnel-lost-failover, and leader-disconnected-failover across 3 windows", async () => {
    const p1 = await allocFreePort();
    const t1 = await allocFreePort();
    let connectAttemptsA = 0;
    const activeConnA: { mux: MuxSession | null; tcp: net.Socket | null } = {
      mux: null,
      tcp: null,
    };

    const envA = createRemoteExtensionHarness(
      {
        "antigravityTether.remoteProxyPort": p1,
        "antigravityTether.tunnelPort": t1,
        "antigravityTether.autoConfigureHttpProxy": true,
      },
      {
        hooks: {
          onConnectTunnel: async (rawArg) => {
            connectAttemptsA += 1;
            if (connectAttemptsA === 1) {
              // Non-fatal EOF from stale forwarded tunnel (must NOT be treated as connected!)
              return {
                ok: false,
                fatal: false,
                error: "Underlying tunnel socket ended (EOF)",
                status: {
                  state: "reconnecting",
                  localProxy: { host: "127.0.0.1", port: 7890, type: "http" },
                  tunnelEndpoint: null,
                  rttMs: null,
                  activeStreams: 0,
                  totalStreams: 0,
                  bytesUp: 0,
                  bytesDown: 0,
                  connectedAt: null,
                  reconnectAttempt: 1,
                  lastError: "Underlying tunnel socket ended (EOF)",
                  pid: null,
                },
              };
            }
            // Establish a real authenticated MuxSession so we can trigger real `tunnel-lost-failover`
            const payload = rawArg as { tunnelPort: number; tokenHex: string };
            const tcp = net.connect(payload.tunnelPort, "127.0.0.1");
            await new Promise<void>((r, rej) => {
              tcp.once("connect", r);
              tcp.once("error", rej);
            });
            const mux = new MuxSession(tcp, { role: "client", pingIntervalMs: 0 });
            mux.on("error", () => {});
            await mux.authenticateClient(tokenFromHex(payload.tokenHex), 2_000);
            activeConnA.tcp = tcp;
            activeConnA.mux = mux;
            return {
              ok: true,
              status: {
                state: "connected",
                localProxy: { host: "127.0.0.1", port: 7890, type: "http" },
                tunnelEndpoint: null,
                rttMs: 2,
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

    const envB = createRemoteExtensionHarness({
      "antigravityTether.remoteProxyPort": p1,
      "antigravityTether.tunnelPort": t1,
      "antigravityTether.autoConfigureHttpProxy": false,
    });
    const envC = createRemoteExtensionHarness({
      "antigravityTether.remoteProxyPort": p1,
      "antigravityTether.tunnelPort": t1,
      "antigravityTether.autoConfigureHttpProxy": false,
    });

    const getCloseCalls = (env: typeof envA) =>
      env.executedCommands.filter((c) => c.id === "remote.tunnel.closeInline");
    const assertEveryClosePrecededByContextClear = (env: typeof envA) => {
      const relevant = env.executedCommands.filter(
        (c) => c.id === "setContext" || c.id === "remote.tunnel.closeInline",
      );
      for (let i = 0; i < relevant.length; i += 1) {
        const entry = relevant[i]!;
        if (entry.id !== "remote.tunnel.closeInline") {
          continue;
        }
        const prev = relevant[i - 1];
        assert.ok(prev, "closeInline must be immediately preceded by setContext");
        assert.equal(prev.id, "setContext");
        assert.deepEqual(prev.args, ["tunnelViewMultiSelection", undefined]);
        const payload = entry.args[0] as Record<string, unknown>;
        assert.equal(payload["tunnelType"], "Forwarded");
        assert.equal(payload["remotePort"], t1);
        assert.ok(
          payload["remoteHost"] === "127.0.0.1" || payload["remoteHost"] === "localhost",
          `Unexpected remoteHost: ${String(payload["remoteHost"])}`,
        );
        assert.ok(payload["source"], "Payload must satisfy Ype(r) with non-null source");
      }
    };

    try {
      // 1. Window A activates as Leader: attempt 1 gets non-fatal EOF -> releases exact port -> attempt 2 authenticates real MuxSession
      envA.activate();
      assert.equal(
        await waitUntil(() => connectAttemptsA >= 2 && activeConnA.mux !== null, 4_000),
        true,
        "Must retry connect after non-fatal EOF and authenticate real MuxSession",
      );
      assert.equal(envA.asExternalUriCalls.length, 2, "Must re-resolve asExternalUri on retry");
      assert.equal(getCloseCalls(envA).length, 2, "Must close 127.0.0.1 and localhost for t1 before retry");
      assertEveryClosePrecededByContextClear(envA);
      assert.equal(
        await waitUntil(() => {
          const attrs = envA.globalCfg["remote.portsAttributes"] as
            | Record<string, Record<string, unknown>>
            | undefined;
          return attrs?.[String(t1)]?.["onAutoForward"] === "silent";
        }),
        true,
        "Tunnel port must retain onAutoForward: 'silent'",
      );

      // 2. Windows B & C join as Standbys: neither calls closeInline or asExternalUri while A is healthy
      envB.activate();
      envC.activate();
      await new Promise((r) => setTimeout(r, 250));
      assert.equal(getCloseCalls(envB).length, 0, "Standby B must not release while Leader A is healthy");
      assert.equal(getCloseCalls(envC).length, 0, "Standby C must not release while Leader A is healthy");
      assert.equal(envB.asExternalUriCalls.length, 0);
      assert.equal(envC.asExternalUriCalls.length, 0);

      // 3. Mux TCP drops BEFORE UDS closes -> real `tunnel-lost-failover`!
      // Remaining Standby (3-window case) MUST release its stale IDE forward reference for t1!
      activeConnA.mux?.close();
      activeConnA.tcp?.destroy();
      activeConnA.mux = null;
      activeConnA.tcp = null;
      assert.equal(
        await waitUntil(
          () => envB.asExternalUriCalls.length >= 1 || envC.asExternalUriCalls.length >= 1,
          4_000,
        ),
        true,
        "H1: One Standby must be promoted to Leader on tunnel-lost-failover",
      );
      const [promoted1, remainingStandby1] =
        envB.asExternalUriCalls.length >= 1 ? [envB, envC] : [envC, envB];
      assert.equal(
        await waitUntil(() => getCloseCalls(remainingStandby1).length >= 2, 2_000),
        true,
        "H1: Remaining Standby (3-window case) must release stale IDE forward on tunnel-lost-failover",
      );
      assertEveryClosePrecededByContextClear(remainingStandby1);
      assert.equal(remainingStandby1.asExternalUriCalls.length, 0, "Remaining Standby must not call asExternalUri");
      assert.equal(
        await waitUntil(() => promoted1.connectTunnelCalls.length >= 1, 2_000),
        true,
        "Promoted Leader must establish tunnel on tunnel-lost-failover",
      );

      // 4. Now close promoted1's UDS -> `leader-disconnected-failover`!
      // Both the next promoted Leader (before asExternalUri) and the other Standby must release t1.
      const standbyClosesBefore = getCloseCalls(remainingStandby1).length;
      const aClosesBefore = getCloseCalls(envA).length;
      const aUriBefore = envA.asExternalUriCalls.length;
      promoted1.deactivate();
      assert.equal(
        await waitUntil(
          () =>
            remainingStandby1.asExternalUriCalls.length >= 1 ||
            envA.asExternalUriCalls.length > aUriBefore,
          4_000,
        ),
        true,
        "Next window must be promoted on leader-disconnected-failover",
      );
      assert.equal(
        await waitUntil(
          () =>
            getCloseCalls(remainingStandby1).length >= standbyClosesBefore + 2 &&
            getCloseCalls(envA).length >= aClosesBefore + 2,
          2_000,
        ),
        true,
        "Both promoted Leader and remaining Standby must release stale IDE forward on leader-disconnected-failover",
      );
      assertEveryClosePrecededByContextClear(remainingStandby1);
      assertEveryClosePrecededByContextClear(envA);

      // Cleanup daemon via surviving window
      await (remainingStandby1.commands.get("antigravityTether.disableAndCleanup")?.() as Promise<void>);
      await waitUntil(async () => !(await isPortOpen(p1)));
    } finally {
      try {
        activeConnA.mux?.close();
        activeConnA.tcp?.destroy();
      } catch {
        // Ignore cleanup errors
      }
      envA.cleanup();
      envB.cleanup();
      envC.cleanup();
    }
  });
});
