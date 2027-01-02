# Architecture Map — Antigravity Tether (`v0.4.0`)

On-demand module and cross-boundary contract index for Antigravity Tether (`v0.4.0`), so agents can locate files, IPC/command contracts, and domain tests without full-file reads. For behavioral rules and failure modes, read [invariants.md](invariants.md).

---

## 1. Module & File Map

### `packages/shared/src/` (`@antigravity-tether/shared`)

| Path | Lines | Responsibility | Key Entry Symbols |
| --- | ---: | --- | --- |
| `src/index.ts` | 11 | Barrel re-export for all shared modules | `*` re-exports |
| `src/constants.ts` | 186 | Command IDs, defaults (`17890`/`17891`), exact 12 `DEFAULT_PROXY_DOMAINS`, timing/port limits, runtime path helpers | `CMD_LOCAL_*`, `CMD_REMOTE_SHOW_MENU`, `DEFAULT_CONFIG`, `validateRemotePorts`, `getDaemonRuntimeDir`, `getDaemonSocketPath`, `getDaemonLogPath` |
| `src/types.ts` | 194 | Shared control-plane, daemon, worker, diagnostics, and traffic bucket types | `LocalProxyConfig`, `RemoteRuntimeConfig`, `DaemonStatusSnapshot`, `LocalWorkerStatus`, `ConnectTunnelPayload`, `ConnectTunnelResult`, `RemoteStateNotification`, `FullDiagnosticsReport` |
| `src/domain.ts` | 410 | Hostname normalization, wildcard/CIDR (`net.BlockList`) matching with LRU-capped caches, `noProxy` merging | `normalizeHostname`, `matchDomainPattern`, `matchesAnyPattern`, `shouldBypassProxy`, `mergeNoProxyEntries` |
| `src/uri.ts` | 100 | Parse `asExternalUri` result into loopback fallback candidates | `parseTunnelUri`, `ParsedTunnelUri`, `TunnelEndpoint` |
| `src/version.ts` | 237 | Semver parser/comparator and Antigravity IDE version detection (`>= 2.6.0`) | `parseSemver`, `compareSemver`, `isVersionAtLeast`, `detectAntigravityVersion` |
| `src/i18n.ts` | 330 | EN/ZH message catalog and locale resolver | `Locale`, `I18nKey`, `MESSAGES`, `resolveLocale`, `t` |
| `src/runtime-security.ts` | 177 | Per-UID `0700` runtime directory & UDS symlink/foreign-UID/mode validation | `ensurePrivateRuntimeDir`, `validateSecureSocketPath` |
| `src/ipc/protocol.ts` | 377 | Byte-safe NDJSON framer (1 MiB line cap) + canonical UDS/stdio IPC message unions | `NdjsonFramer`, `sendNdjson`, `sendNdjsonAsync`, `RemoteHelloMessage`, `RemoteExtToDaemonMessage`, `DaemonToRemoteExtMessage`, `LocalExtToWorkerMessage`, `LocalWorkerToExtMessage` |
| `src/mux/protocol.ts` | 500 | `ATTH` 16-byte binary framing, incremental `FrameDecoder`, payload codecs, 256-bit token auth | `MUX_MAGIC`, `MUX_HEADER_SIZE`, `FrameType`, `encodeFrame`, `FrameDecoder`, `encodeOpenPayload`, `decodeOpenPayload`, `generateAuthToken`, `verifyAuthToken` |
| `src/mux/stream.ts` | 420 | Credit-flow-controlled `Duplex` logical stream (`512 KiB` window, `256 KiB` threshold, `32 KiB` chunk) | `MuxStream`, `DEFAULT_INITIAL_WINDOW_SIZE`, `DEFAULT_WINDOW_UPDATE_THRESHOLD`, `DEFAULT_MAX_DATA_CHUNK_SIZE` |
| `src/mux/session.ts` | 963 | Multiplexing session (auth handshake, concurrent streams, deferred `OPEN_OK` batch, `PING`/`PONG` heartbeat) | `MuxSession`, `MuxRole`, `MuxSessionOptions`, `TokenValidator` |

### `packages/local/` (`antigravity-tether-local`, `extensionKind: ["ui"]`)

| Path | Lines | Responsibility | Key Entry Symbols |
| --- | ---: | --- | --- |
| `src/extension.ts` | 442 | UI-side controller, command registration, host/version gate, wires status bar & worker client | `activate`, `deactivate` |
| `src/config.ts` | 318 | Local proxy config read/validation/persistence, connect/probe payload validation, interactive proxy wizard | `readLocalProxyConfig`, `validateLocalProxyConfig`, `validateConnectPayload`, `parseProbeProxyOptions`, `persistLocalProxyConfig`, `configureLocalProxyInteractive` |
| `src/status-bar.ts` | 344 | Single bottom-left status bar (`Agy Tether:`), icon-less anchored hover `MarkdownString` menu, remote state merging | `LocalStatusBarController`, `buildHoverMarkdown`, `mergeRemoteStateNotification`, `HOVER_TRUSTED_COMMANDS`, `CMD_LOCAL_STATUS*` |
| `src/worker-client.ts` | 347 | Child-process supervisor for `local-tunnel-worker.js`, request/reply IPC multiplexing, fallback status | `LocalWorkerClient`, `PendingWorkerRequest`, `WorkerStatusReply`, `createFallbackWorkerStatus` |
| `src/panel.ts` | 484 | Lightweight local status webview (when remote extension is missing or clicked locally) | `showLocalStatusPanel`, `LocalStatusPanelSnapshot`, `LocalStatusPanelCallbacks`, `LocalStatusPanelController` |
| `src/worker/local-tunnel-worker.ts` | 884 | Standalone worker (no `vscode`): connects reverse tunnel over `ATTH` mux, reconnect backoff, auth classification | `LocalTunnelWorker`, `LocalTunnelWorkerOptions`, `LocalTunnelWorkerConnectParams` |
| `src/worker/upstream.ts` | 882 | Outbound upstream dialers (HTTP CONNECT, bundled `socks@2.8.11` SOCKS5, direct), absolute-to-origin HTTP rewrite, probe | `UpstreamConnectError`, `isLocalProxyUnreachableError`, `connectViaHttpProxy`, `connectViaSocks5Proxy`, `connectDirect`, `connectUpstream`, `probeLocalProxy`, `createHttpAbsoluteToOriginTransform` |

### `packages/remote/` (`antigravity-tether-remote`, `extensionKind: ["workspace"]`)

| Path | Lines | Responsibility | Key Entry Symbols |
| --- | ---: | --- | --- |
| `src/extension.ts` | 1177 | Remote controller coordinator, activation/lifecycle, command wiring, delegates settings/daemon/tunnel/diagnostics/panel | `activate`, `deactivate` |
| `src/remote-config.ts` | 332 | Remote runtime config parsing, conflict detection, V2 backup/pending-write types, field-level `portsAttributes` helpers, error classes | `readRuntimeConfig`, `getProxyConflictReason`, `reconcilePendingNoProxyWrite`, `buildFieldLevelPortAttrRecord`, `restoreFieldLevelPortAttr`, `DaemonPortMismatchError`, `SettingsRollbackError`, `MultiWindowPortConflictError` |
| `src/machine-settings.ts` | 529 | Machine-level `http.proxy`, `http.noProxy`, `remote.portsAttributes` ownership, V2 backup/restore, rollback, convergence, conflict fuse | `MachineSettingsManager`, `MachineSettingsManagerDeps` |
| `src/config-coordinator.ts` | 443 | Serialized config change handling, port reconfiguration with rollback, multi-window port conflict guard, surviving non-port reconciliation | `ConfigCoordinator`, `ConfigCoordinatorDeps` |
| `src/daemon-client.ts` | 455 | UDS NDJSON IPC client to `remote-proxy-worker`, `HELLO`/reconnect/heartbeat, request-response correlation, graceful shutdown | `DaemonUdsClient`, `DaemonUdsClientDeps`, `WelcomeMessage` |
| `src/tunnel-connector.ts` | 396 | Leader/Standby reverse tunnel establishment via `asExternalUri`, single-execution guard, local `connectTunnel`/`disconnectTunnel` & status envelope parsing | `TunnelConnector`, `TunnelConnectorDeps`, `unwrapLocalStatusResponse` |
| `src/diagnostics.ts` | 382 | Full local+remote diagnostics orchestration, IDE version & cold-start `agy` checks, remote QuickPick menu | `runFullDiagnostics`, `showQuickPickMenu`, `checkAntigravityIdeVersion`, `checkColdStartRunningAgy` |
| `src/early-bind.ts` | 580 | 0-`await` synchronous `net.createServer().listen()` + `SCM_RIGHTS` FD handover to detached daemon, sanitized worker env | `ensureRemoteDaemon`, `probeDaemonSocket`, `DEFAULT_MAX_EARLY_SOCKETS`, `ParentToWorkerTakeoverMessage`, `WorkerToParentTakeoverMessage` |
| `src/panel.ts` | 367 | Control Panel webview host controller (externalized from `extension.js` for lazy load), CSP nonce & host message dispatch | `createTetherPanel`, `PanelHostBridge`, `PanelStatePayload`, `RemoteSettingsUpdate`, `TetherPanelController` |
| `src/panel/messages.ts` | 147 | Typed webview inbound message union & runtime payload parser/validator | `RemoteSettingsUpdate`, `WebviewInboundMessage`, `parseWebviewMessage` |
| `src/panel/styles.ts` | 573 | Control Panel CSS stylesheet builder (VS Code theme variables, layout, toast & card styles) | `buildPanelStyles` |
| `src/panel/markup.ts` | 480 | Control Panel EN/ZH label catalog, HTML escaping, and semantic body markup builder | `buildPanelLabels`, `PanelLabels`, `buildPanelBodyMarkup`, `escapeHtml` |
| `src/panel/client-script.ts` | 576 | Webview client-side script builder (state rendering, inline edit-revision guards, form validation, toast notifications) | `buildPanelClientScript` |
| `src/worker/remote-proxy-worker.ts` | 1132 | Detached daemon coordinator (no `vscode`): FD takeover, idle/uninstall auto-exit, wires boot queue, window registry, tunnel, UDS, HTTP proxy | `RemoteProxyDaemon`, `RemoteProxyDaemonOptions`, `DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS` |
| `src/worker/boot-queue.ts` | 217 | Bounded Boot Hold Queue with core-IDE reserved slots, batched flush, and timeout eviction | `BootHoldQueue`, `BootHoldQueueOptions`, `DEFAULT_MAX_BOOT_QUEUE_SIZE`, `DEFAULT_CORE_IDE_RESERVED_SLOTS`, `DEFAULT_BOOT_QUEUE_FLUSH_BATCH_SIZE` |
| `src/worker/traffic-stats.ts` | 46 | Per-route traffic counter tracker and snapshot helper | `TrafficStatsTracker` |
| `src/worker/daemon-diagnostics.ts` | 230 | Remote daemon self-diagnostics builder (ports, tunnel, `/proc`, logger health, boot queue) | `buildRemoteDiagnostics`, `RemoteDiagnosticsInput`, `formatByteSize` |
| `src/worker/window-registry.ts` | 288 | Connected VS Code window registry, Leader/Standby election & failover, semver upgrade step-aside, sole-window checks | `WindowRegistry`, `WindowClient`, `WindowRegistryOptions` |
| `src/worker/tunnel-manager.ts` | 262 | Reverse tunnel TCP server, pending unauthenticated connection cap, `ATTH` `MuxSession` lifecycle & auth token rotation | `TunnelManager`, `TunnelManagerOptions`, `DEFAULT_MAX_PENDING_UNAUTH_TUNNEL_CONNECTIONS` |
| `src/worker/uds-protocol-handler.ts` | 429 | UDS NDJSON control-plane handler (`HELLO`, `UPDATE_CONFIG`, `CLAIM_LEADER`, `GET_STATUS`, `RUN_DIAGNOSTICS`, `SHUTDOWN`, `HEARTBEAT`) | `UdsProtocolHandler`, `UdsProtocolHandlerDeps` |
| `src/worker/daemon-listeners.ts` | 143 | TCP & UDS `net.Server` bind helpers (`0700`/`0600`), graceful server close, UDS socket inode ownership & safe unlink | `listenTcpServer`, `listenUdsServer`, `closeServerGracefully`, `isUdsSocketReplaced`, `unlinkOwnedUdsSocket` |
| `src/worker/http-proxy.ts` | 1270 | `node:http` proxy bridge preserving `mode: "http"` vs `"connect"`, sync pre-classification, 5-step routing | `resolveProxyRoute`, `createHttpProxyServer`, `TunnelUnavailableError`, `DEFAULT_HEADER_TIMEOUT_MS`, `DEFAULT_KEEP_ALIVE_TIMEOUT_MS`, `DEFAULT_DIRECT_CONNECT_TIMEOUT_MS` |
| `src/worker/proc-classifier.ts` | 1149 | Linux `/proc` socket-inode-to-PID classifier, symlink `realpath` + `cmdline` fallback, anchor-bounded shell walk, cooldown-unverified retry | `ProcClassifier`, `detectRunningAgyPids`, `parseProcNetTcpInode`, `formatIpv4PortHex`, `formatIpv6PortHex` |
| `src/worker/logger.ts` | 621 | `0600` (`O_NOFOLLOW` + `fchmodSync`) rotating async file logger with bounded FIFO queue & recent-entries ring buffer | `DaemonLogger`, `DEFAULT_DAEMON_LOG_MAX_BYTES`, `DEFAULT_DAEMON_LOG_MAX_QUEUE_BYTES`, `DEFAULT_DAEMON_LOG_RECENT_ENTRIES` |

### `scripts/`

| Path | Lines | Responsibility | Key Entry Symbols |
| --- | ---: | --- | --- |
| `scripts/build.mjs` | 211 | `esbuild` CJS bundler (`node20`), defines `__ANTIGRAVITY_TETHER_VERSION__`, rejects `.node` addons & `vscode` in workers | `buildAll`, `ROOT_DIR` |
| `scripts/package-vsix.mjs` | 542 | Packages all 3 VSIXs (`local`, `remote`, `pack`) via `vsce --no-dependencies` and runs L4 pure-JS ZIP verifier (bundles, icon, README, CHANGELOG, notices, `extensionPack`) | `packageAll` |
| `scripts/marketplace-readme.mjs` | 363 | Renders concise store-neutral English marketplace READMEs from `README.en.md` (single external banner, absolute links, stripped `<details>`/`mermaid`/Common Settings) and validates output | `renderMarketplaceReadme`, `validateMarketplaceReadme`, `getExpectedBannerUrl` |
| `scripts/third-party-notices.mjs` | 129 | Extracts bundled `node_modules` licenses from `esbuild` metafile and renders deterministic `THIRD_PARTY_NOTICES.txt` | `collectThirdPartyPackages`, `renderThirdPartyNotices` |
| `scripts/release-notes.mjs` | 303 | Verifies all 5 `package.json` versions (`root`, `shared`, `local`, `remote`, `pack`) match git tag; extracts `CHANGELOG.md` section (or Conventional Commits fallback) | `verifyPackageVersions`, `extractChangelogSection`, `generateReleaseNotes` |

---

## 2. Cross-Boundary Contract Tables

### 2.1 Local ↔ Remote `executeCommand` Control Plane

| Command ID | Owner | Caller(s) | Payload / Return Summary |
| --- | --- | --- | --- |
| `antigravityTether.internal.local.connectTunnel` | `local` | `remote` | `ConnectTunnelPayload` → `ConnectTunnelResult` (`{ ok, status, error?, fatal? }`) |
| `antigravityTether.internal.local.disconnectTunnel` | `local` | `remote` | `{ reason?, remoteWindowId?, sessionId? }` → `{ ok: true, ignored?: true, status: LocalWorkerStatus \| null }` |
| `antigravityTether.internal.local.getStatus` | `local` | `remote` | none → `{ ok: true, status: LocalWorkerStatus, localProxy, ideVersion, lastProbe }` |
| `antigravityTether.internal.local.probeProxy` | `local` | `remote` / `local` | `{ localProxy?, timeoutMs? }` → `LocalProbeResult` |
| `antigravityTether.internal.local.notifyRemoteState` | `local` | `remote` | `Partial<RemoteStateNotification>` → `{ ok: true }` (updates status bar & hover menu) |
| `antigravityTether.internal.local.updateLocalProxy` | `local` | `remote` | `LocalProxyConfig` → `{ ok: true, localProxy, probe, status }` (bumps `proxyConfigRevision`, updates worker & probes) |
| `antigravityTether.internal.local.statusBarClick` | `local` | Status bar click | none → calls `CMD_OPEN_PANEL`, falls back to `localStatus` |
| `antigravityTether.internal.local.openSettings` | `local` | Hover menu / UI | none → opens local extension settings |
| `antigravityTether.internal.remote.showMenu` | `remote` | Hover menu / UI | none → opens remote QuickPick menu |
| `antigravityTether.openPanel` | `remote` | `local` / Palette | none → opens/reveals Control Panel webview |
| `antigravityTether.toggleProxyAgentTerminal` | `remote` | Menu / Palette | none → toggles `proxyAgentTerminal` |
| `antigravityTether.toggleRoutingMode` | `remote` | Menu / Palette | none → toggles `auto` ↔ `domain` |
| `antigravityTether.runDiagnostics` | `remote` | Menu / Panel | none → runs `FullDiagnosticsReport` (combines local probe + remote daemon checks) |
| `antigravityTether.reconnect` | `remote` | Menu / Panel | none → forces reverse tunnel reconnect |
| `antigravityTether.disableAndCleanup` | `remote` | Menu / Panel | none → restores Machine settings, disconnects tunnel & sends unconditional `"user-disabled"` daemon shutdown (syncing sibling windows to disabled) |
| `antigravityTether.resolveProxyScopeConflict` | `remote` | Banner / Panel | none → sets `http.useLocalProxyConfiguration = false` & resumes |
| `antigravityTether.showRemoteLogs` | `remote` | Menu / Panel | none → opens remote output channel / daemon log |
| `antigravityTether.openSettings` | `remote` | Menu / Panel | optional `query?: string` → opens VS Code Settings UI |
| `antigravityTether.configureLocalProxy` | `local` | `remote` / Menu | none → interactive local proxy config wizard |
| `antigravityTether.showLocalLogs` | `local` | `remote` / Menu | none → opens local output channel |
| `antigravityTether.localStatus` | `local` | Fallback click | none → calls `showLocalStatusPanel` |

### 2.2 Remote Extension ↔ Remote Proxy Daemon (UDS NDJSON) & Cold-Start Handover

**UDS NDJSON (`RemoteExtToDaemonMessage` → daemon):** `HELLO` (`windowId`, `pid`, `ppid?`, `execPath?`, `extensionPath?`, `extensionVersion?`, `protocolVersion`, `config?`, `expectedProxyPort?`, `expectedTunnelPort?`), `UPDATE_CONFIG`, `CLAIM_LEADER` (`force?`), `RELEASE_LEADER`, `GET_STATUS`, `RUN_DIAGNOSTICS`, `SHUTDOWN` (`onlyIfSoleWindowId?`), `HEARTBEAT`, `SUBSCRIBE_STATS`.

**UDS NDJSON (`DaemonToRemoteExtMessage` → remote ext):** `WELCOME` (`daemonPid`, `protocolVersion`, `role`, `tokenHex`, `tunnelPort`, `proxyPort`, `status`), `ROLE_ASSIGNED`, `TUNNEL_LOST`, `STATUS_UPDATE`, `DIAGNOSTICS_RESULT`, `SHUTTING_DOWN`, `SHUTDOWN_RESULT` (`accepted`, `activeWindows`, `reason?`), `LOG`, `ERROR`.

**Cold-Start `SCM_RIGHTS` Takeover (Node child IPC, `early-bind.ts` ↔ `remote-proxy-worker.ts`):**

| Direction | Message `type` | Attached Handle / Fields |
| --- | --- | --- |
| Worker → Parent | `WORKER_READY_FOR_TAKEOVER` | `pid` |
| Parent → Worker | `TAKEOVER_SERVER` | `net.Server` FD; `remoteProxyPort`, `tunnelPort`, `bindHost`, `socketPath`, timeouts, `bootAnchor`, `config?` |
| Parent → Worker | `TAKEOVER_SOCKET` | Buffered paused `net.Socket` FD (sent 0..`maxEarlySockets` times) |
| Parent → Worker | `TAKEOVER_COMPLETE` | `count` |
| Worker → Parent | `TAKEOVER_ACK` | `pid`, `adoptedSockets` |
| Worker → Parent | `WORKER_ERROR` | `message` |

### 2.3 Local Extension ↔ Local Tunnel Worker (Node Child IPC)

| Direction | Message `type` | Key Fields |
| --- | --- | --- |
| Ext → Worker | `CONNECT` | `requestId?`, `tunnelUri`, `tokenHex`, `localProxy`, `tunnelPort?` |
| Ext → Worker | `DISCONNECT` | `requestId?`, `reason?` |
| Ext → Worker | `UPDATE_LOCAL_PROXY` | `requestId?`, `localProxy` |
| Ext → Worker | `PROBE_LOCAL_PROXY` | `requestId?`, `localProxy?`, `timeoutMs?` |
| Ext → Worker | `GET_STATUS` | `requestId?` |
| Ext → Worker | `SHUTDOWN` | `requestId?`, `reason?` |
| Worker → Ext | `READY` | `pid`, `protocolVersion` |
| Worker → Ext | `STATE_CHANGED` | `state`, `status`, `reason?` |
| Worker → Ext | `PROBE_RESULT` | `requestId?`, `result` |
| Worker → Ext | `STATUS_RESULT` | `requestId?`, `status`, `error?`, `fatal?` |
| Worker → Ext | `LOG` | `level`, `message`, `timestamp` |

### 2.4 Webview Message Contracts

- **Remote Control Panel (`packages/remote/src/panel.ts`)**:
  - **Inbound (Webview → Host):** `ready`, `refresh`, `reconnect`, `probeLocalProxy`, `runDiagnostics`, `copyReport`, `showRemoteLogs`, `showLocalLogs`, `resolveProxyScopeConflict`, `disableAndCleanup`, `toggleTerminalProxy` (`enabled`), `setRoutingMode` (`mode`), `setLogLevel` (`level`), `openSettings` (`query?`), `saveLocalProxy` (`requestId`, `config`), `saveRemoteSettings` (`requestId`, settings).
  - **Outbound (Host → Webview):** `state` (`payload: PanelStatePayload`), `toast` (`message`), `saveResult` (`target`, `requestId`, `ok`, `message`).
- **Local Status Panel (`packages/local/src/panel.ts`)**:
  - **Inbound (Webview → Host):** `refresh`, `probe`, `configure`.
  - **Outbound:** full HTML re-render via `render(snapshot)` with fresh CSP nonce.

### 2.5 Exact Default Lists (`packages/shared/src/constants.ts`)

- **Default ports**: `localProxy` `http://127.0.0.1:7890`, `remoteProxyPort = 17890`, fixed `tunnelPort = 17891` (`TUNNEL_PORT_LABEL = "Antigravity Tether Tunnel"`).
- **`DEFAULT_PROXY_DOMAINS` (exact 12, no `open-vsx.org`)**: `*.googleapis.com`, `*.google.com`, `*.googleusercontent.com`, `*.gstatic.com`, `antigravity.google`, `*.antigravity.google`, `*.gvt1.com`, `*.gvt2.com`, `*.pki.goog`, `googleapis.com`, `google.com`, `antigravity-cli-auto-updater-974169037036.us-central1.run.app`.
- **`DEFAULT_NO_PROXY` (exact 8)**: `localhost`, `127.0.0.1`, `::1`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16`, `*.local`.
- **Panel UI contract**: single bottom-left status bar (`Agy Tether:`, `Left, 100`, `id: "antigravityTether.status"`); left-click opens Control Panel; hover menu uses icon-less `MarkdownString` with explicit `isTrusted.enabledCommands` allowlist.

---

## 3. Runtime & Build Topology

`scripts/build.mjs` compiles **6** minified CJS bundles (`platform: "node"`, `target: "node20"`, `__ANTIGRAVITY_TETHER_VERSION__` define):

| Package | Entry Point | Output Bundle | Externals | `vscode` Allowed |
| --- | --- | --- | --- | :---: |
| `local` | `src/extension.ts` | `dist/extension.js` | `["vscode", "./panel.js"]` | Yes |
| `local` | `src/panel.ts` | `dist/panel.js` | `["vscode"]` | Yes |
| `local` | `src/worker/local-tunnel-worker.ts` | `dist/local-tunnel-worker.js` | `[]` (bundles `socks@2.8.11`) | **No** |
| `remote` | `src/extension.ts` | `dist/extension.js` | `["vscode", "./panel.js"]` | Yes |
| `remote` | `src/panel.ts` | `dist/panel.js` | `["vscode"]` | Yes |
| `remote` | `src/worker/remote-proxy-worker.ts` | `dist/remote-proxy-worker.js` | `[]` | **No** |

**Build & VSIX L4 Verification Gates (`scripts/package-vsix.mjs`):**
1. Rejects any `.node` input, import, or emitted file in `dist/` and inside any `.vsix`.
2. Rejects any `vscode` import or bundled `node_modules/vscode` inside standalone worker bundles.
3. Pure-JS ZIP parser asserts across all 3 VSIXs (`local`, `remote`, `pack`): `extension/LICENSE(.txt)` contains `EricwanAR`; `extension/package.json` matches disk name/version (and `extensionPack`/`Extension Packs` for `pack`); `extension/readme.md` matches rendered marketplace README byte-for-byte and passes `validateMarketplaceReadme()`; `extension/changelog.md` matches root `CHANGELOG.md`; `assets/icon.png` (and all 3 `dist/*.js` bundles for `local`/`remote`) match disk byte-for-byte; zero `node_modules/` entries; archive size `< 1 MB`.
4. When third-party packages are bundled (currently `local` only), verifies `extension/THIRD_PARTY_NOTICES.txt` matches `renderThirdPartyNotices()` byte-for-byte and lists every `name@version`.

---

## 4. Test Suite Domain Map

All 14 domain-focused `tests/*.test.ts` suites run via `node --test --test-timeout=30000 tests/*.test.ts`. Integration tests for `packages/remote/src/extension.ts` share the typed mock harness `tests/helpers/remote-ext-harness.ts` (per-instance panel binding, `structuredClone` by-value state, manifest defaults).

| Test File | Requires `dist/`? | Harness? | Coverage Scope |
| --- | :---: | :---: | --- |
| `tests/mux.test.ts` | No | No | `ATTH` binary framing, auth, flow control, throughput, half-close, keepalive, shared utils (`version`, `domain`, `uri`, `ipc/protocol`) |
| `tests/proxy-upstream.test.ts` | No | No | HTTP/SOCKS5/direct upstream routing, reconnect backoff, `localProxyUnreachable` detection |
| `tests/proc-routing.test.ts` | No | No | Linux `/proc` classification, hot switching, domain fallback, `DaemonLogger` basics |
| `tests/lifecycle-ha.test.ts` | No | No | 0-await early bind, `SCM_RIGHTS` FD handover, Boot Hold Queue, HA failover, idle auto-exit, HTTP/1.1 keep-alive |
| `tests/direct-mode.test.ts` | **Yes** | **Yes** | Direct/TUN outbound mode UI (`panel.js`, local/remote `extension.js`) & extension integration |
| `tests/vscode-compat.test.ts` | **Yes** | **Yes** | VS Code (`google.google-antigravity`) host detection, `http.useLocalProxyConfiguration` conflict fuse & resolution, worker env sanitization, updater routing, local status bar |
| `tests/http-worker-hardening.test.ts` | **Yes** | No | Bundled `local-tunnel-worker.js` CONNECT failure matrix, HTTP header/Keep-Alive 408 timeouts, SOCKS5 header-chunking & Host rewriting |
| `tests/daemon-security-and-logging.test.ts` | No | No | `0700`/`0600` runtime dir & UDS identity boundaries, bounded daemon shutdown, atomic sole-window `SHUTDOWN` barrier, boot-time semver upgrade step-aside, `/proc` cooldown refresh, slow-IO FIFO & oversized-entry `DaemonLogger` |
| `tests/panel-webview.test.ts` | **Yes** | No | Real rendered `packages/remote/dist/panel.js` webview script VM execution, in-flight edit preservation across `saveResult` & state refresh |
| `tests/remote-settings-ownership.test.ts` | **Yes** | **Yes** | Machine settings ownership, V2 backup/restore, disabled-state saves, `portsAttributes` preservation, config convergence |
| `tests/remote-settings-rollback.test.ts` | **Yes** | **Yes** | `http.noProxy` crash-recovery (`pendingWrite`), partial-rollback fault matrix, surviving non-port reconciliation, offline port retirement |
| `tests/remote-port-conflicts.test.ts` | **Yes** | **Yes** | Multi-window port-switch protection preserving real `MuxStream`, `WELCOME` port conflict zero-pollution & self-recovery, uncertain-shutdown & 100x listener-leak stability |
| `tests/remote-tunnel-failover.test.ts` | **Yes** | **Yes** | Multi-window Leader/Standby lifecycle, `asExternalUri` single-execution, `closeInline` port release, 3-window `tunnel-lost` & `leader-disconnected` failover |
| `tests/marketplace-packaging.test.ts` | No | No | Marketplace README rendering/stripping/link-rewriting & validation across `pack`/`local`/`remote`, plus 5-package `verifyPackageVersions` checks |
