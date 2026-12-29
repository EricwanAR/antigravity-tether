import assert from "node:assert/strict";
import Module from "node:module";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import vm from "node:vm";
import {
  CMD_LOCAL_PROBE_PROXY,
  CMD_LOCAL_UPDATE_PROXY,
  CMD_OPEN_PANEL,
  DEFAULT_CONFIG,
  type LocalProbeResult,
  type LocalProxyConfig,
  type RemoteRuntimeConfig,
} from "../packages/shared/src/index.ts";
import {
  allocFreePort,
  createRemoteExtensionHarness,
  makeConnectedLocalStatus,
  waitUntil,
} from "./helpers/remote-ext-harness.ts";

function baseConfig(): RemoteRuntimeConfig {
  return {
    remoteProxyPort: DEFAULT_CONFIG.remoteProxyPort,
    tunnelPort: DEFAULT_CONFIG.tunnelPort,
    proxyAgentTerminal: false,
    routingMode: "auto",
    logLevel: "info",
    remoteIdleTimeoutMinutes: DEFAULT_CONFIG.remoteIdleTimeoutMinutes,
    bootQueueTimeoutMs: DEFAULT_CONFIG.bootQueueTimeoutMs,
    autoConfigureHttpProxy: true,
    directDomains: [],
    proxyDomains: [...DEFAULT_CONFIG.proxyDomains],
  };
}

describe("Direct / TUN local outbound mode — UI & Extension integration", () => {
  it("remote Control Panel supports switching to Direct / TUN mode, hiding host/port, saving, and rendering diagnostics", async () => {
    const req = Module.createRequire(import.meta.url);
    const panelPath = resolve("packages/remote/dist/panel.js");
    delete req.cache[req.resolve(panelPath)];

    let renderedHtml = "";
    let receiveHandler: ((raw: unknown) => void) | null = null;
    const savedConfigs: LocalProxyConfig[] = [];
    const webviewOutbound: Array<Record<string, unknown>> = [];

    const m = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = m._load;
    m._load = function (request: string, parent: unknown, isMain: boolean): unknown {
      if (request === "vscode") {
        return {
          env: { language: "en" },
          ViewColumn: { One: 1 },
          window: {
            createWebviewPanel: () => ({
              webview: {
                get html() {
                  return renderedHtml;
                },
                set html(v: string) {
                  renderedHtml = v;
                },
                onDidReceiveMessage: (cb: (raw: unknown) => void) => {
                  receiveHandler = cb;
                  return { dispose() {} };
                },
                postMessage: (msg: Record<string, unknown>) => {
                  webviewOutbound.push(msg);
                  return Promise.resolve(true);
                },
              },
              onDidDispose: () => ({ dispose() {} }),
              reveal() {},
              dispose() {},
            }),
          },
        };
      }
      return origLoad.call(this, request, parent, isMain);
    };

    try {
      const panelMod = req(panelPath) as {
        createTetherPanel: (bridge: Record<string, unknown>) => { dispose(): void };
      };
      const ctrl = panelMod.createTetherPanel({
        getState: () => ({
          locale: "en",
          disabled: false,
          role: "leader",
          windowId: "w1",
          remoteStatus: null,
          runtimeConfig: baseConfig(),
          localStatus: null,
          localProbe: null,
          diagnostics: null,
          runningDiagnostics: false,
        }),
        onRefresh: async () => {},
        onToggleTerminalProxy: async () => {},
        onSetRoutingMode: async () => {},
        onSetLogLevel: async () => {},
        onSaveLocalProxy: async (cfg: LocalProxyConfig): Promise<LocalProbeResult> => {
          savedConfigs.push(cfg);
          return {
            timestamp: Date.now(),
            ok: true,
            localProxy: cfg,
            tcpReachable: true,
            proxyHandshakeOk: true,
            latencyMs: null,
            error: null,
          };
        },
        onProbeLocalProxy: async (): Promise<LocalProbeResult> => ({
          timestamp: Date.now(),
          ok: true,
          localProxy: { host: "127.0.0.1", port: 7890, type: "direct" },
          tcpReachable: true,
          proxyHandshakeOk: true,
          latencyMs: null,
          error: null,
        }),
        onSaveRemoteSettings: async () => ({ restarted: false }),
        onReconnect: async () => {},
        onRunDiagnostics: async () => ({}),
        onCopyDiagnosticsReport: async () => {},
        onShowRemoteLogs: async () => {},
        onShowLocalLogs: async () => {},
        onOpenSettings: async () => {},
        onDisableAndCleanup: async () => {},
      });

      // Verify host-side parseWebviewMessage accepts direct even with empty host/port
      assert.ok(receiveHandler);
      (receiveHandler as (raw: unknown) => void)({
        type: "saveLocalProxy",
        requestId: "req-direct-1",
        config: { type: "direct", host: "", port: 0 },
      });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(savedConfigs.length, 1);
      assert.equal(savedConfigs[0]?.type, "direct");
      assert.equal(savedConfigs[0]?.host, DEFAULT_CONFIG.localProxyHost);
      assert.equal(savedConfigs[0]?.port, DEFAULT_CONFIG.localProxyPort);
      const saveResultMsg = webviewOutbound.find((msg) => msg["type"] === "saveResult");
      assert.ok(saveResultMsg);
      assert.equal(saveResultMsg["ok"], true);
      assert.match(String(saveResultMsg["message"]), /Direct mode/i);

      ctrl.dispose();
    } finally {
      m._load = origLoad;
    }

    // Verify rendered inline webview script behavior with fake DOM
    const scriptMatch = renderedHtml.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch?.[1], "Expected rendered inline webview script");

    interface FakeEl {
      id: string;
      value: string;
      checked: boolean;
      disabled: boolean;
      textContent: string;
      innerHTML: string;
      className: string;
      classes: Set<string>;
      children: FakeEl[];
      firstChild: FakeEl | null;
      classList: {
        toggle(c: string, force?: boolean): void;
        add(c: string): void;
        remove(c: string): void;
        contains(c: string): boolean;
      };
      listeners: Map<string, Array<(ev?: unknown) => void>>;
      addEventListener(type: string, cb: (ev?: unknown) => void): void;
      dispatch(type: string, ev?: unknown): void;
      appendChild(child: FakeEl): FakeEl;
      removeChild(child: FakeEl): FakeEl;
    }

    const createEl = (id: string): FakeEl => {
      const classes = new Set<string>();
      const children: FakeEl[] = [];
      const el: FakeEl = {
        id,
        value: "",
        checked: false,
        disabled: false,
        textContent: "",
        innerHTML: "",
        className: "",
        classes,
        children,
        get firstChild() {
          return children[0] ?? null;
        },
        classList: {
          toggle(c, force) {
            if (force === undefined) {
              if (classes.has(c)) classes.delete(c);
              else classes.add(c);
            } else if (force) {
              classes.add(c);
            } else {
              classes.delete(c);
            }
          },
          add(c) {
            classes.add(c);
          },
          remove(c) {
            classes.delete(c);
          },
          contains(c) {
            return classes.has(c);
          },
        },
        listeners: new Map(),
        addEventListener(type, cb) {
          const list = this.listeners.get(type) ?? [];
          list.push(cb);
          this.listeners.set(type, list);
        },
        dispatch(type, ev) {
          for (const cb of this.listeners.get(type) ?? []) cb(ev ?? { target: this });
        },
        appendChild(child) {
          children.push(child);
          return child;
        },
        removeChild(child) {
          const idx = children.indexOf(child);
          if (idx >= 0) children.splice(idx, 1);
          return child;
        },
      };
      return el;
    };

    const elements = new Map<string, FakeEl>();
    const getEl = (id: string): FakeEl => {
      let el = elements.get(id);
      if (!el) {
        el = createEl(id);
        elements.set(id, el);
      }
      return el;
    };

    const posted: Array<Record<string, unknown>> = [];
    const windowListeners = new Map<string, Array<(ev: unknown) => void>>();
    const sandbox = {
      document: {
        getElementById: (id: string) => getEl(id),
        createElement: (tag: string) => createEl(tag),
        activeElement: null,
      },
      window: {
        addEventListener: (type: string, cb: (ev: unknown) => void) => {
          const list = windowListeners.get(type) ?? [];
          list.push(cb);
          windowListeners.set(type, list);
        },
      },
      acquireVsCodeApi: () => ({
        postMessage: (msg: Record<string, unknown>) => posted.push(msg),
      }),
      setTimeout,
      clearTimeout,
      console,
    };
    const sendToWebview = (data: unknown): void => {
      for (const cb of windowListeners.get("message") ?? []) cb({ data });
    };

    vm.runInNewContext(scriptMatch[1], sandbox);

    const mkState = (localProxy: LocalProxyConfig, withDiagnostics = false) => ({
      locale: "en",
      disabled: false,
      role: "leader",
      windowId: "w1",
      remoteStatus: null,
      runtimeConfig: baseConfig(),
      localStatus: {
        ...makeConnectedLocalStatus(),
        localProxy,
      },
      localProbe: {
        timestamp: Date.now(),
        ok: true,
        localProxy,
        tcpReachable: true,
        proxyHandshakeOk: true,
        latencyMs: localProxy.type === "direct" ? null : 2,
        error: null,
      },
      diagnostics: withDiagnostics
        ? {
            timestamp: Date.now(),
            localProbe: {
              timestamp: Date.now(),
              ok: true,
              localProxy,
              tcpReachable: true,
              proxyHandshakeOk: true,
              latencyMs: null,
              error: null,
            },
            localWorkerStatus: null,
            remoteDiagnostics: { checks: [] },
            remoteStatus: null,
            summary: { passed: 1, warnings: 0, failed: 0 },
          }
        : null,
      runningDiagnostics: false,
    });

    // 1. Initial HTTP state keeps host/port and Probe button visible
    sendToWebview({ type: "state", payload: mkState({ host: "127.0.0.1", port: 7890, type: "http" }) });
    assert.equal(getEl("in-proxy-host").classList.contains("hidden"), false);
    assert.equal(getEl("in-proxy-port").classList.contains("hidden"), false);
    assert.equal(getEl("direct-proxy-hint").classList.contains("hidden"), true);
    assert.equal(getEl("btn-probe").classList.contains("hidden"), false);
    assert.equal(getEl("ov-local-val").textContent, "http://127.0.0.1:7890");

    // 2. Switching dropdown to direct immediately hides host/port, shows hint, and updates Save button label
    getEl("in-proxy-type").value = "direct";
    getEl("in-proxy-type").dispatch("change");
    assert.equal(getEl("in-proxy-host").classList.contains("hidden"), true);
    assert.equal(getEl("in-proxy-port").classList.contains("hidden"), true);
    assert.equal(getEl("direct-proxy-hint").classList.contains("hidden"), false);
    assert.equal(getEl("btn-save-local").textContent, "Save");

    // 3. Clearing host box still allows saving direct mode cleanly
    getEl("in-proxy-host").value = "";
    getEl("btn-save-local").dispatch("click");
    const saveMsg = posted.find((m) => m["type"] === "saveLocalProxy");
    assert.ok(saveMsg);
    const postedCfg = saveMsg["config"] as LocalProxyConfig;
    assert.equal(postedCfg.type, "direct");
    assert.equal(postedCfg.host, "127.0.0.1");
    assert.equal(postedCfg.port, 7890);

    // 4. Confirm saveResult and push direct state with diagnostics
    sendToWebview({
      type: "saveResult",
      target: "local",
      requestId: saveMsg["requestId"],
      ok: true,
      message: "Switched to local Direct mode (system network stack)",
    });
    sendToWebview({
      type: "state",
      payload: mkState({ host: "127.0.0.1", port: 7890, type: "direct" }, true),
    });
    assert.equal(getEl("ov-local-val").textContent, "Direct (System Network)");
    assert.equal(getEl("ov-local-pill").textContent, "Direct");
    assert.equal(getEl("btn-probe").classList.contains("hidden"), true);

    // Diagnostics row renders direct detail and PASS badge
    const diagBody = getEl("diag-body");
    assert.equal(diagBody.children.length, 1);
    const rowCells = diagBody.children[0]!.children;
    assert.equal(rowCells[1]!.children[0]!.textContent, "PASS");
    assert.match(rowCells[2]!.textContent, /Direct \(system network stack\)/);

    // 5. Switching dropdown back to socks5 restores host/port visibility & Save & Probe label
    getEl("in-proxy-type").value = "socks5";
    getEl("in-proxy-type").dispatch("change");
    assert.equal(getEl("in-proxy-host").classList.contains("hidden"), false);
    assert.equal(getEl("in-proxy-port").classList.contains("hidden"), false);
    assert.equal(getEl("direct-proxy-hint").classList.contains("hidden"), true);
    assert.equal(getEl("btn-save-local").textContent, "Save & Probe");
  });

  it("local extension preserves saved host/port when switching to direct mode and clears status bar warning", async () => {
    const req = Module.createRequire(import.meta.url);
    const localExtPath = resolve("packages/local/dist/extension.js");
    delete req.cache[req.resolve(localExtPath)];

    const configStore: Record<string, unknown> = {
      "antigravityTether.localProxyType": "socks5",
      "antigravityTether.localProxyHost": "192.168.10.2",
      "antigravityTether.localProxyPort": 10808,
    };
    const commands = new Map<string, (...args: unknown[]) => unknown>();
    const statusBarState: {
      text: string;
      tooltip: { value: string } | undefined;
      backgroundColor: unknown;
      visible: boolean;
    } = {
      text: "",
      tooltip: undefined,
      backgroundColor: undefined,
      visible: false,
    };

    const m = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = m._load;
    m._load = function (request: string, parent: unknown, isMain: boolean): unknown {
      if (request === "vscode") {
        return {
          env: {
            language: "en",
            appRoot: "/tmp",
            remoteName: "ssh-remote",
          },
          StatusBarAlignment: { Left: 1, Right: 2 },
          ConfigurationTarget: { Global: 1 },
          ThemeColor: class ThemeColor {
            id: string;
            constructor(id: string) {
              this.id = id;
            }
          },
          MarkdownString: class MarkdownString {
            value: string;
            isTrusted: unknown;
            constructor(value: string) {
              this.value = value;
            }
          },
          extensions: {
            getExtension: () => ({ id: "ericwanar.antigravity-tether-remote" }),
          },
          window: {
            createOutputChannel: () => ({
              info() {},
              warn() {},
              error() {},
              debug() {},
              show() {},
              dispose() {},
            }),
            createStatusBarItem: () => ({
              name: "",
              command: "",
              get text() {
                return statusBarState.text;
              },
              set text(v: string) {
                statusBarState.text = v;
              },
              get tooltip() {
                return statusBarState.tooltip;
              },
              set tooltip(v: { value: string } | undefined) {
                statusBarState.tooltip = v;
              },
              get backgroundColor() {
                return statusBarState.backgroundColor;
              },
              set backgroundColor(v: unknown) {
                statusBarState.backgroundColor = v;
              },
              show() {
                statusBarState.visible = true;
              },
              hide() {
                statusBarState.visible = false;
              },
              dispose() {},
            }),
            showWarningMessage: async () => undefined,
            showInformationMessage: async () => undefined,
          },
          workspace: {
            getConfiguration: (section?: string) => ({
              get<T>(key: string, def?: T): T {
                const full = section ? `${section}.${key}` : key;
                return (full in configStore ? configStore[full] : def) as T;
              },
              async update(key: string, val: unknown): Promise<void> {
                const full = section ? `${section}.${key}` : key;
                configStore[full] = val;
              },
            }),
            onDidChangeConfiguration: () => ({ dispose() {} }),
          },
          commands: {
            registerCommand: (id: string, cb: (...args: unknown[]) => unknown) => {
              commands.set(id, cb);
              return { dispose() {} };
            },
            executeCommand: async () => undefined,
            getCommands: async () => [CMD_OPEN_PANEL],
          },
        };
      }
      return origLoad.call(this, request, parent, isMain);
    };

    interface LocalLoadedExtension {
      activate(ctx: { subscriptions: Array<{ dispose(): void }> }): void;
      deactivate(): void;
    }
    let loaded: LocalLoadedExtension | null = null;
    const subscriptions: Array<{ dispose(): void }> = [];

    try {
      const modLoaded = req(localExtPath) as LocalLoadedExtension;
      loaded = modLoaded;
      modLoaded.activate({ subscriptions });

      const updateCmd = commands.get(CMD_LOCAL_UPDATE_PROXY);
      const probeCmd = commands.get(CMD_LOCAL_PROBE_PROXY);
      assert.ok(updateCmd, "Expected CMD_LOCAL_UPDATE_PROXY command");
      assert.ok(probeCmd, "Expected CMD_LOCAL_PROBE_PROXY command");

      // Switch to direct with empty/dummy host & port -> MUST preserve saved 192.168.10.2:10808
      const res = (await updateCmd({ type: "direct", host: "", port: 0 })) as {
        ok: boolean;
        localProxy: LocalProxyConfig;
        probe: LocalProbeResult;
      };
      assert.equal(res.ok, true);
      assert.deepEqual(res.localProxy, {
        type: "direct",
        host: "192.168.10.2",
        port: 10808,
      });
      assert.equal(res.probe.ok, true);
      assert.equal(res.probe.latencyMs, null);

      assert.equal(configStore["antigravityTether.localProxyType"], "direct");
      assert.equal(configStore["antigravityTether.localProxyHost"], "192.168.10.2");
      assert.equal(configStore["antigravityTether.localProxyPort"], 10808);
      assert.equal(statusBarState.backgroundColor, undefined);
      assert.ok(
        statusBarState.tooltip?.value.includes("Direct (System Network)"),
        `Expected Direct label in status bar tooltip, got: ${statusBarState.tooltip?.value}`,
      );

      // Direct probe command returns ok with latencyMs = null
      const probeRes = (await probeCmd()) as LocalProbeResult;
      assert.equal(probeRes.ok, true);
      assert.equal(probeRes.latencyMs, null);
      assert.equal(probeRes.localProxy.type, "direct");
    } finally {
      for (const sub of subscriptions) {
        sub.dispose();
      }
      loaded?.deactivate();
      m._load = origLoad;
    }
  });

  it("remote extension panel bridge forwards direct mode update to local extension cleanly", async () => {
    const proxyPort = await allocFreePort();
    const tunnelPort = await allocFreePort();

    const env = createRemoteExtensionHarness({
      "antigravityTether.remoteProxyPort": proxyPort,
      "antigravityTether.tunnelPort": tunnelPort,
      "antigravityTether.autoConfigureHttpProxy": false,
    });

    try {
      // Override CMD_LOCAL_UPDATE_PROXY handling in harness mockVscode.commands.executeCommand
      const origExec = (
        env.mockVscode["commands"] as {
          executeCommand: (id: string, ...args: unknown[]) => Promise<unknown>;
        }
      ).executeCommand;
      (
        env.mockVscode["commands"] as {
          executeCommand: (id: string, ...args: unknown[]) => Promise<unknown>;
        }
      ).executeCommand = async (id: string, ...args: unknown[]) => {
        if (id === CMD_LOCAL_UPDATE_PROXY) {
          env.executedCommands.push({ id, args });
          const cfg = args[0] as LocalProxyConfig;
          return {
            ok: true,
            localProxy: cfg,
            status: { ...makeConnectedLocalStatus(), localProxy: cfg },
            probe: {
              timestamp: Date.now(),
              ok: true,
              localProxy: cfg,
              tcpReachable: true,
              proxyHandshakeOk: true,
              latencyMs: null,
              error: null,
            },
          };
        }
        return origExec(id, ...args);
      };

      env.activate();
      assert.equal(
        await waitUntil(() => env.connectTunnelCalls.length >= 1, 5_000),
        true,
        "Expected remote extension to connect tunnel",
      );

      const openPanel = env.commands.get(CMD_OPEN_PANEL);
      assert.ok(openPanel);
      openPanel();
      const bridge = env.getPanelBridge();
      assert.ok(bridge?.onSaveLocalProxy);

      const probe = (await bridge.onSaveLocalProxy({
        type: "direct",
        host: "127.0.0.1",
        port: 7890,
      })) as LocalProbeResult;

      assert.equal(probe.ok, true);
      assert.equal(probe.latencyMs, null);
      assert.equal(probe.localProxy.type, "direct");
      assert.ok(
        env.executedCommands.some(
          (c) =>
            c.id === CMD_LOCAL_UPDATE_PROXY &&
            (c.args[0] as LocalProxyConfig)?.type === "direct",
        ),
      );
    } finally {
      env.cleanup();
    }
  });
});
