import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import Module from "node:module";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import vm from "node:vm";
import { DEFAULT_CONFIG, type RemoteRuntimeConfig } from "../packages/shared/src/index.ts";

function baseConfig(overrides?: Partial<RemoteRuntimeConfig>): RemoteRuntimeConfig {
  return {
    ...DEFAULT_CONFIG,
    directDomains: [],
    proxyDomains: ["*"],
    noProxy: [],
    ...overrides,
  };
}

describe("Control Panel webview state reconciliation", () => {
  it("real rendered panel.js webview script preserves in-flight edits across saveResult and state refresh", async () => {
    const panelModPath = resolve("packages/remote/dist/panel.js");
    assert.ok(existsSync(panelModPath), "Build packages/remote/dist/panel.js before running tests");

    let renderedHtml = "";
    const mockVscode = {
      env: { language: "en" },
      ViewColumn: { Active: 1 },
      window: {
        createWebviewPanel: () => ({
          webview: {
            set html(v: string) {
              renderedHtml = v;
            },
            get html() {
              return renderedHtml;
            },
            onDidReceiveMessage: () => ({ dispose() {} }),
            postMessage: () => Promise.resolve(true),
          },
          reveal() {},
          onDidDispose: () => ({ dispose() {} }),
          dispose() {},
        }),
      },
    };
    const m = Module as unknown as {
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = m._load;
    m._load = function (request: string, parent: unknown, isMain: boolean) {
      if (request === "vscode") return mockVscode;
      return origLoad.call(this, request, parent, isMain);
    };
    try {
      const req = Module.createRequire(import.meta.url);
      delete req.cache[req.resolve(panelModPath)];
      const panelMod = req(panelModPath) as {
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
        onSaveLocalProxy: async () => null,
        onProbeLocalProxy: async () => null,
        onSaveRemoteSettings: async () => ({ restarted: false }),
        onReconnect: async () => {},
        onRunDiagnostics: async () => ({}),
        onCopyDiagnosticsReport: async () => {},
        onShowRemoteLogs: async () => {},
        onShowLocalLogs: async () => {},
        onOpenSettings: async () => {},
        onDisableAndCleanup: async () => {},
      });
      ctrl.dispose();
    } finally {
      m._load = origLoad;
    }

    const scriptMatch = renderedHtml.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch?.[1], "Expected rendered inline webview script");

    // Minimal fake DOM to execute the real rendered panel script end-to-end
    interface FakeEl {
      id: string;
      value: string;
      checked: boolean;
      disabled: boolean;
      textContent: string;
      innerHTML: string;
      className: string;
      style: Record<string, string>;
      classList: { toggle(c: string, force?: boolean): void; add(c: string): void; remove(c: string): void };
      listeners: Map<string, Array<(ev?: unknown) => void>>;
      addEventListener(type: string, cb: (ev?: unknown) => void): void;
      dispatch(type: string, ev?: unknown): void;
      setAttribute(): void;
      querySelectorAll(): FakeEl[];
    }
    const elements = new Map<string, FakeEl>();
    const getEl = (id: string): FakeEl => {
      let el = elements.get(id);
      if (!el) {
        const classes = new Set<string>();
        el = {
          id,
          value: "",
          checked: false,
          disabled: false,
          textContent: "",
          innerHTML: "",
          className: "",
          style: {},
          classList: {
            toggle(c, force) {
              if (force === undefined) {
                if (classes.has(c)) classes.delete(c);
                else classes.add(c);
              } else if (force) classes.add(c);
              else classes.delete(c);
            },
            add(c) {
              classes.add(c);
            },
            remove(c) {
              classes.delete(c);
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
          setAttribute() {},
          querySelectorAll() {
            return [];
          },
        };
        elements.set(id, el);
      }
      return el;
    };

    const posted: Array<Record<string, unknown>> = [];
    const windowListeners = new Map<string, Array<(ev: unknown) => void>>();
    const sandbox = {
      document: {
        getElementById: (id: string) => getEl(id),
        activeElement: null,
        querySelectorAll: () => [],
      },
      window: {
        addEventListener: (type: string, cb: (ev: unknown) => void) => {
          const list = windowListeners.get(type) ?? [];
          list.push(cb);
          windowListeners.set(type, list);
        },
      },
      acquireVsCodeApi: () => ({
        postMessage: (m: Record<string, unknown>) => posted.push(m),
      }),
      setTimeout,
      clearTimeout,
      console,
    };
    const sendToWebview = (data: unknown): void => {
      for (const cb of windowListeners.get("message") ?? []) cb({ data });
    };

    vm.runInNewContext(scriptMatch[1], sandbox);

    const mkState = (localPort: number) => ({
      locale: "en",
      disabled: false,
      role: "leader",
      windowId: "w1",
      remoteStatus: null,
      runtimeConfig: baseConfig(),
      localStatus: {
        state: "connected",
        localProxy: { host: "127.0.0.1", port: localPort, type: "http" },
        tunnelEndpoint: null,
        rttMs: 1,
        activeStreams: 0,
        totalStreams: 0,
        bytesUp: 0,
        bytesDown: 0,
        connectedAt: Date.now(),
        reconnectAttempt: 0,
        lastError: null,
        pid: 1,
      },
      localProbe: null,
      diagnostics: null,
      runningDiagnostics: false,
    });

    // 1. Initial state fills local proxy inputs
    sendToWebview({ type: "state", payload: mkState(7890) });
    assert.equal(getEl("in-proxy-port").value, "7890");

    // 2. User edits to 7891 and clicks Save
    getEl("in-proxy-port").value = "7891";
    getEl("in-proxy-port").dispatch("input");
    getEl("btn-save-local").dispatch("click");
    const saveMsg = posted.find((m) => m["type"] === "saveLocalProxy");
    assert.ok(saveMsg && typeof saveMsg["requestId"] === "string");
    assert.equal(getEl("btn-save-local").disabled, true);

    // 3. While save is in-flight, user edits to 7892!
    getEl("in-proxy-port").value = "7892";
    getEl("in-proxy-port").dispatch("input");

    // 4. First save succeeds -> button re-enables, BUT dirty stays true so incoming 7891 state MUST NOT overwrite 7892!
    sendToWebview({ type: "saveResult", target: "local", requestId: saveMsg["requestId"], ok: true, message: "Saved" });
    assert.equal(getEl("btn-save-local").disabled, false);
    sendToWebview({ type: "state", payload: mkState(7891) });
    assert.equal(
      getEl("in-proxy-port").value,
      "7892",
      "L2: in-flight user edit 7892 must NOT be overwritten by saveResult + state refresh",
    );

    // 5. Spurious saveResult when pendingLocalSaveId === null MUST be ignored!
    sendToWebview({ type: "saveResult", target: "local", requestId: 999, ok: true, message: "Spurious" });
    sendToWebview({ type: "state", payload: mkState(7891) });
    assert.equal(getEl("in-proxy-port").value, "7892", "L2: null pendingLocalSaveId saveResult must not clear dirty");
  });
});
