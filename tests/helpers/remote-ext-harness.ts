import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import Module from "node:module";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  NdjsonFramer,
  type DaemonToRemoteExtMessage,
  type LocalProxyConfig,
  type LocalWorkerStatus,
} from "../../packages/shared/src/index.ts";

function cloneValue<T>(value: T): T {
  return value === undefined ? value : structuredClone(value);
}

function loadManifestConfigDefaults(): Record<string, unknown> {
  const manifestPath = resolve("packages/remote/package.json");
  const pkg = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    contributes?: {
      configuration?: {
        properties?: Record<string, { default?: unknown }>;
      };
    };
  };
  const props = pkg.contributes?.configuration?.properties ?? {};
  const defaults: Record<string, unknown> = {};
  for (const [key, spec] of Object.entries(props)) {
    if (Object.prototype.hasOwnProperty.call(spec, "default")) {
      defaults[key] = spec.default;
    }
  }
  return defaults;
}

const REMOTE_MANIFEST_DEFAULTS = loadManifestConfigDefaults();

export interface HarnessPanelBridge {
  getState?(): unknown;
  onSaveRemoteSettings(settings: {
    remoteProxyPort: number;
    tunnelPort: number;
    remoteIdleTimeoutMinutes: number;
    bootQueueTimeoutMs: number;
    autoConfigureHttpProxy: boolean;
  }): Promise<{ restarted: boolean; pendingEnable?: boolean }>;
  onReconnect(): Promise<void>;
  onSaveLocalProxy?(cfg: LocalProxyConfig): Promise<unknown>;
  onResolveProxyScopeConflict?(): Promise<void>;
}

export interface HarnessHooks {
  onInspect?: (fullKey: string, cfg: Record<string, unknown>) => void;
  onConfigUpdate?: (
    fullKey: string,
    val: unknown,
    cfg: Record<string, unknown>,
  ) => void | Promise<void>;
  onStateUpdate?: (key: string, val: unknown) => void | Promise<void>;
  onAsExternalUri?: (uriStr: string) => string | Promise<string>;
  onConnectTunnel?: (arg: unknown) => unknown | Promise<unknown>;
  onShowWarningMessage?: (msg: string, items: unknown[]) => unknown | Promise<unknown>;
}

export interface HarnessEnv {
  tmpDir: string;
  globalCfg: Record<string, unknown>;
  globalStateMap: Map<string, unknown>;
  commands: Map<string, (...args: unknown[]) => unknown>;
  executedCommands: Array<{ id: string; args: unknown[] }>;
  connectTunnelCalls: Array<Record<string, unknown>>;
  notifyRemoteStateCalls: Array<Record<string, unknown>>;
  asExternalUriCalls: string[];
  warnings: string[];
  errors: string[];
  infoMessages: string[];
  mockVscode: Record<string, unknown>;
  ctx: {
    extensionPath: string;
    extension: { packageJSON: { version: string } };
    subscriptions: Array<{ dispose(): void }>;
    globalState: {
      get: (k: string) => unknown;
      update: (k: string, v: unknown) => Promise<void>;
    };
  };
  fireConfigChange(section?: string): void;
  getPanelBridge(): HarnessPanelBridge | null;
  activate(): void;
  deactivate(): void;
  cleanup(): void;
}

export interface LoadedExtension {
  activate(ctx: HarnessEnv["ctx"]): void;
  deactivate(): void;
}

const DEFAULT_EXT_BUNDLE_PATH = resolve("packages/remote/dist/extension.js");

interface LoaderBinding {
  mockVscode: Record<string, unknown>;
  onPanelBridge: (bridge: HarnessPanelBridge) => void;
}

let currentLoadBinding: LoaderBinding | null = null;
let loaderPatched = false;

function ensureLoaderPatched(): void {
  if (loaderPatched) {
    return;
  }
  const mod = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = mod._load;
  mod._load = function (request: string, parent: unknown, isMain: boolean): unknown {
    const binding = currentLoadBinding;
    if (binding !== null) {
      if (request === "vscode") {
        return binding.mockVscode;
      }
      if (request === "node:module" || request === "module") {
        const realMod = origLoad.call(this, request, parent, isMain) as typeof Module;
        const onPanelBridge = binding.onPanelBridge;
        return new Proxy(realMod, {
          get(target, prop, receiver) {
            if (prop === "createRequire") {
              return (filename: string | URL) => {
                const innerReq = target.createRequire(filename);
                const wrappedReq = ((id: string) => {
                  if (id === "./panel.js") {
                    return {
                      createTetherPanel: (bridge: HarnessPanelBridge) => {
                        onPanelBridge(bridge);
                        return {
                          reveal() {},
                          postState() {},
                          dispose() {},
                        };
                      },
                    };
                  }
                  return innerReq(id);
                }) as NodeJS.Require;
                Object.assign(wrappedReq, innerReq);
                return wrappedReq;
              };
            }
            return Reflect.get(target, prop, receiver);
          },
        });
      }
    }
    return origLoad.call(this, request, parent, isMain);
  };
  loaderPatched = true;
}

export function loadFreshRemoteExtension(
  bundlePath = DEFAULT_EXT_BUNDLE_PATH,
  binding?: LoaderBinding,
): LoadedExtension {
  ensureLoaderPatched();
  const req = Module.createRequire(import.meta.url);
  const resolved = req.resolve(bundlePath);
  delete req.cache[resolved];
  const prev = currentLoadBinding;
  currentLoadBinding = binding ?? null;
  try {
    return req(resolved) as LoadedExtension;
  } finally {
    currentLoadBinding = prev;
  }
}

export function makeConnectedLocalStatus(): LocalWorkerStatus {
  return {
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
  };
}

export async function allocFreePort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((res, rej) => {
    srv.once("error", rej);
    srv.listen(0, "127.0.0.1", () => res());
  });
  const addr = srv.address();
  const port = addr && typeof addr !== "string" ? addr.port : 0;
  await new Promise<void>((res) => srv.close(() => res()));
  return port;
}

export function isPortOpen(port: number): Promise<boolean> {
  return new Promise((res) => {
    const s = net.connect(port, "127.0.0.1");
    s.once("connect", () => {
      s.destroy();
      res(true);
    });
    s.once("error", () => res(false));
  });
}

export interface UdsClient {
  socket: net.Socket;
  waitFor: (
    pred: (m: DaemonToRemoteExtMessage) => boolean,
    ms?: number,
  ) => Promise<DaemonToRemoteExtMessage>;
}

export function connectUds(socketPath: string): Promise<UdsClient> {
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

export async function waitUntil(
  pred: () => boolean | Promise<boolean>,
  timeoutMs = 4_000,
  intervalMs = 25,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) {
      return true;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return false;
}

export function createRemoteExtensionHarness(
  initialCfg: Record<string, unknown>,
  options?: {
    version?: string;
    initialState?: Array<[string, unknown]>;
    hooks?: HarnessHooks;
    bundlePath?: string;
    tmpDir?: string;
    globalRemoteKeys?: Set<string>;
    includeGlobalRemoteValue?: boolean;
  },
): HarnessEnv {
  const ownedTmpDir = options?.tmpDir === undefined;
  const tmpDir = options?.tmpDir ?? mkdtempSync(join(tmpdir(), "at-ext-harness-"));
  const globalCfg: Record<string, unknown> = cloneValue({ ...initialCfg });
  const globalStateMap = new Map<string, unknown>(
    (options?.initialState ?? []).map(([k, v]) => [k, cloneValue(v)]),
  );
  const commands = new Map<string, (...args: unknown[]) => unknown>();
  const executedCommands: Array<{ id: string; args: unknown[] }> = [];
  const cfgListeners: Array<(ev: { affectsConfiguration(s: string): boolean }) => void> = [];
  const connectTunnelCalls: Array<Record<string, unknown>> = [];
  const notifyRemoteStateCalls: Array<Record<string, unknown>> = [];
  const asExternalUriCalls: string[] = [];
  const warnings: string[] = [];
  const errors: string[] = [];
  const infoMessages: string[] = [];
  const hooks = options?.hooks ?? {};
  let panelBridge: HarnessPanelBridge | null = null;
  let extInstance: LoadedExtension | null = null;
  // Keep Node 22's event loop alive for the lifetime of the harness (modeling VS Code's
  // Extension Host) when production timers/daemons are intentionally `.unref()`'d during restart.
  const keepAliveTimer = setInterval(() => {}, 60_000);

  const mockVscode: Record<string, unknown> = {
    env: {
      remoteName: "ssh-remote",
      language: "en",
      appRoot: tmpDir,
      asExternalUri: async (u: { toString(skipEncoding?: boolean): string }) => {
        const uriStr = u.toString(true);
        asExternalUriCalls.push(uriStr);
        const mapped = hooks.onAsExternalUri ? await hooks.onAsExternalUri(uriStr) : uriStr;
        return { toString: () => mapped };
      },
    },
    Uri: {
      parse: (s: string) => ({ toString: () => s }),
    },
    ConfigurationTarget: { Global: 1 },
    window: {
      createOutputChannel: () => ({
        info() {},
        warn() {},
        error() {},
        debug() {},
        show() {},
        dispose() {},
      }),
      showWarningMessage: async (m: unknown, ...items: unknown[]) => {
        const msg = String(m);
        warnings.push(msg);
        if (hooks.onShowWarningMessage) {
          return hooks.onShowWarningMessage(msg, items);
        }
        return "Disable & Clean Up";
      },
      showErrorMessage: async (m: unknown) => {
        errors.push(String(m));
        return undefined;
      },
      showInformationMessage: async (m: unknown) => {
        infoMessages.push(String(m));
        return undefined;
      },
      showQuickPick: async () => undefined,
    },
    commands: {
      registerCommand: (id: string, fn: (...args: unknown[]) => unknown) => {
        commands.set(id, fn);
        return { dispose() {} };
      },
      executeCommand: async (id: string, ...args: unknown[]) => {
        const arg = args[0];
        executedCommands.push({ id, args });
        if (id === "antigravityTether.internal.local.connectTunnel") {
          if (arg && typeof arg === "object") {
            connectTunnelCalls.push(arg as Record<string, unknown>);
          }
          if (hooks.onConnectTunnel) {
            return hooks.onConnectTunnel(arg);
          }
          return { ok: true, status: makeConnectedLocalStatus() };
        }
        if (id === "antigravityTether.internal.local.notifyRemoteState") {
          if (arg && typeof arg === "object") {
            notifyRemoteStateCalls.push(cloneValue(arg as Record<string, unknown>));
          }
        }
        const handler = commands.get(id);
        if (handler) {
          return handler(...args);
        }
        return undefined;
      },
    },
    workspace: {
      getConfiguration: (section: string) => ({
        get: (k: string, def?: unknown) => {
          const full = `${section}.${k}`;
          if (full in globalCfg) {
            return cloneValue(globalCfg[full]);
          }
          if (full in REMOTE_MANIFEST_DEFAULTS) {
            return cloneValue(REMOTE_MANIFEST_DEFAULTS[full]);
          }
          return def;
        },
        inspect: (k: string) => {
          const full = `${section}.${k}`;
          hooks.onInspect?.(full, globalCfg);
          const hasGlobalRemote =
            options?.includeGlobalRemoteValue === true ||
            Boolean(options?.globalRemoteKeys?.has(full));
          return {
            globalValue: full in globalCfg ? cloneValue(globalCfg[full]) : undefined,
            ...(hasGlobalRemote
              ? { globalRemoteValue: full in globalCfg ? cloneValue(globalCfg[full]) : undefined }
              : {}),
            defaultValue:
              full in REMOTE_MANIFEST_DEFAULTS
                ? cloneValue(REMOTE_MANIFEST_DEFAULTS[full])
                : undefined,
          };
        },
        update: async (k: string, val: unknown) => {
          const full = `${section}.${k}`;
          if (hooks.onConfigUpdate) {
            await hooks.onConfigUpdate(full, cloneValue(val), globalCfg);
          }
          if (val === undefined) {
            delete globalCfg[full];
          } else {
            globalCfg[full] = cloneValue(val);
          }
          for (const cb of cfgListeners) {
            cb({ affectsConfiguration: (s) => full.startsWith(s) });
          }
        },
      }),
      onDidChangeConfiguration: (cb: (ev: { affectsConfiguration(s: string): boolean }) => void) => {
        cfgListeners.push(cb);
        return { dispose() {} };
      },
    },
  };

  const ctx: HarnessEnv["ctx"] = {
    extensionPath: tmpDir,
    extension: { packageJSON: { version: options?.version ?? "0.2.4" } },
    subscriptions: [],
    globalState: {
      get: (k) => cloneValue(globalStateMap.get(k)),
      update: async (k, v) => {
        const snapshot = cloneValue(v);
        if (hooks.onStateUpdate) {
          await hooks.onStateUpdate(k, snapshot);
        }
        if (snapshot === undefined) {
          globalStateMap.delete(k);
        } else {
          globalStateMap.set(k, snapshot);
        }
      },
    },
  };

  return {
    tmpDir,
    globalCfg,
    globalStateMap,
    commands,
    executedCommands,
    connectTunnelCalls,
    notifyRemoteStateCalls,
    asExternalUriCalls,
    warnings,
    errors,
    infoMessages,
    mockVscode,
    ctx,
    fireConfigChange: (section = "antigravityTether") => {
      for (const cb of cfgListeners) {
        cb({
          affectsConfiguration: (s) =>
            s === section || section.startsWith(`${s}.`) || s.startsWith(`${section}.`),
        });
      }
    },
    getPanelBridge: () => panelBridge,
    activate: () => {
      extInstance = loadFreshRemoteExtension(options?.bundlePath, {
        mockVscode,
        onPanelBridge: (b) => {
          panelBridge = b;
        },
      });
      extInstance.activate(ctx);
    },
    deactivate: () => {
      extInstance?.deactivate();
      extInstance = null;
    },
    cleanup: () => {
      clearInterval(keepAliveTimer);
      try {
        extInstance?.deactivate();
      } catch {
        // Ignore cleanup errors
      }
      extInstance = null;
      if (ownedTmpDir) {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  };
}
