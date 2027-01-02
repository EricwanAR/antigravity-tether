# Core Invariants — Antigravity Tether (`v0.4.0`)

High-signal behavioral invariants, exact constants, and failure-mode guarantees across all 8 subsystems. Cross-reference file paths, command IDs, and IPC schemas in [architecture-map.md](architecture-map.md).

---

## 1. Machine Settings Ownership, Conflict Fuse & Convergence

- **Single V2 backup schema (`antigravityTether.savedMachineSettings.v2`)**:
  - `proxy`: `{ existed, original, lastWritten, pendingWritten? }`
  - `noProxy`: `{ existed, original, addedEntries, pendingWrite?: { before, target, added } }`
  - `portAttributes`: `Record<port, { existed, original, lastWrittenLabel, originalHadLabel?, originalLabel?, originalHadOnAutoForward?, originalOnAutoForward?, lastWrittenOnAutoForward? }>`
  - Only keys/fields that Tether actually wrote are tracked or restored; unrelated user settings are never overwritten or deleted.
- **Crash-safe `http.proxy` write**: Persist `proxy.pendingWritten` into `globalState` **before** updating `http.proxy` so an interrupted write can still be recognized as Tether-owned on the next boot or disable/cleanup.
- **Crash-safe `http.noProxy` write (`PendingNoProxyWrite`)**:
  1. Persist `pendingWrite = { before, target, added }` before updating `http.noProxy`.
  2. On recovery, `reconcilePendingNoProxyWrite(saved, currentNoProxyRaw)` promotes `pending.added` into confirmed `addedEntries` **only** when `pending.added.length > 0` and every entry in `pending.target` is present on disk (`currentExact.has(entry)`).
  3. Ambiguous or partial pending records are deleted without modifying user entries.
- **Field-level `remote.portsAttributes` ownership**:
  - Tracks `label` (`"Antigravity Tether Tunnel"`) and `onAutoForward` (`"silent"`) independently per port.
  - Restores a field only while its current disk value still matches Tether's last written value; preserves user-added fields and attributes on offline retired ports.
- **`http.useLocalProxyConfiguration` conflict safety fuse**:
  - When `http.useLocalProxyConfiguration === true` and `autoConfigureHttpProxy === true`, pause Machine proxy writes immediately: cold start skips spawning the daemon (0 daemon spawn, 0 settings writes), and a runtime transition disconnects the local tunnel, sends sole-window `SHUTDOWN` (`"proxy-scope-conflict"`), and prompts the user.
  - During restore/cleanup, skip `http.proxy` and `http.noProxy` restores when `globalRemoteValue === undefined` and retain the V2 backup rather than clobbering local IDE settings.
  - Resume only after explicit user resolution via `antigravityTether.resolveProxyScopeConflict` (sets `http.useLocalProxyConfiguration = false`).
- **Unified convergence**:
  - Both `handleConfigurationChanged()` and `saveRemoteSettings()` funnel through `convergeMachineSettings()` and `applyRemoteConfigChange()`.
  - Saves performed while `disabled === true` persist settings cleanly without re-enabling the proxy or mutating Machine `http.*` settings.

---

## 2. Daemon Lifecycle, Port Reconfiguration, Rollback & Generation Fencing

- **Monotonic `lifecycleGeneration` fencing**:
  - Every async startup, UDS connect, shutdown, disable, and port-reconfiguration path snapshots `const gen = this.lifecycleGeneration`.
  - After every `await`, guard state mutation with `isStaleGeneration(gen)` (`this.disposed || this.disabled || gen !== this.lifecycleGeneration`).
- **Tri-state atomic sole-window `SHUTDOWN`**:
  - `SHUTDOWN` passes `onlyIfSoleWindowId: this.windowId`; the daemon checks active windows atomically before accepting.
  - `SHUTDOWN_RESULT` reports `{ accepted, activeWindows, reason? }`.
  - Callers distinguish all three outcomes:
    1. `accepted: true` — safe to assume the daemon is exiting.
    2. `accepted: false` — sibling window(s) active; preserve shared daemon and never tear down their tunnel.
    3. Uncertain (timeout / transport error) — do **not** assume daemon died or overwrite sibling state.
- **Zero-side-effect `WELCOME` port mismatch**:
  - `HELLO` includes `expectedProxyPort` and `expectedTunnelPort`.
  - On port mismatch in `WELCOME`, abort **before** mutating `runtimeConfig`, Machine settings, `leader` role, or panel state.
  - Allows clean self-recovery once the active daemon matches expected ports or exits.
- **`reconfigureDaemonPorts()` & scope-exact rollback**:
  1. Validates distinct integer ports in `[1024, 65535]` via `validateRemotePorts(remoteProxyPort, tunnelPort)`.
  2. Snapshots `WrittenSettingSnapshot` (`{ key, existed, globalValue, writtenGlobalValue }`) for the 5 remote keys (`remoteProxyPort`, `tunnelPort`, `remoteIdleTimeoutMinutes`, `bootQueueTimeoutMs`, `autoConfigureHttpProxy`).
  3. On failure, rolls back Global scope only when current value still matches `writtenGlobalValue` (ownership check).
  4. Records any key whose rollback failed in `failedRollbackKeys` and calls `reconcileSurvivingNonPortSettings(gen, failedRollbackKeys)` so unrelated non-port edits remain applied while active ports stay consistent.
- **Host-wide `disableAndCleanup()` vs Standby window close (`user-disabled` sibling guard)**:
  - Active disable (`disableAndCleanup()`) is intentionally host-wide: it restores Machine settings, disconnects the tunnel, and sends an **unconditional** `SHUTDOWN` (`reason: "user-disabled"`) inside `finally` (even if settings restore throws).
  - Sibling windows receiving `SHUTTING_DOWN` (`reason: "user-disabled"`) immediately set `disabled = true`, bump `lifecycleGeneration`, clear their active session, and **never** auto-respawn the daemon.
  - By contrast, merely closing or disconnecting a Standby window does **not** shut down the shared daemon; remaining windows keep operating uninterrupted.
- **Listener-leak stability**: Repeated reconnect/conflict/shutdown cycles must cleanly detach socket/event listeners (regression-tested to 100x cycles).

---

## 3. 0-Await Early Bind, `SCM_RIGHTS` Handover & Worker Env Sanitization

- **0-`await` synchronous cold bind**:
  - When `validateSecureSocketPath()` returns `"missing"`, `ensureRemoteDaemon()` invokes `net.createServer({ pauseOnConnect: true, allowHalfOpen: true }).listen(remoteProxyPort, bindHost)` synchronously **before any `await`**.
  - Buffers up to `DEFAULT_MAX_EARLY_SOCKETS = 128` paused client sockets in memory until handover completes.
- **`SCM_RIGHTS` FD handover sequence**:
  1. Fork detached `remote-proxy-worker.js` with `stdio: ["ignore", "ignore", "ignore", "ipc"]` and `detached: true`.
  2. Wait for `WORKER_READY_FOR_TAKEOVER`.
  3. Send `TAKEOVER_SERVER` with the listening `net.Server` FD; stop accepting in parent and close parent listener.
  4. Sequentially send each non-destroyed buffered socket via `TAKEOVER_SOCKET`.
  5. Send `TAKEOVER_COMPLETE` with `count` and await `TAKEOVER_ACK`.
  6. Disconnect IPC channel and `child.unref()` so Extension Host exit does not kill the daemon.
- **Explicit `allowHalfOpen = true` restoration**:
  - Adopted Node IPC handles lose `allowHalfOpen`; the daemon must explicitly restore `allowHalfOpen = true` on adopted server and client sockets to avoid truncating half-closed HTTP/CONNECT responses.
- **`EADDRINUSE` concurrent cold-start race**:
  - If two windows cold-start simultaneously, the loser cleans up its temporary server and polls `probeDaemonSocket()` every `50 ms` up to `remainingMs()` (default `handoverTimeoutMs = 5_000 ms`) to attach to the winner's UDS socket.
- **`buildSanitizedWorkerEnv()`**:
  - Deletes all 8 inherited proxy env vars (`HTTP_PROXY`, `http_proxy`, `HTTPS_PROXY`, `https_proxy`, `ALL_PROXY`, `all_proxy`, `NO_PROXY`, `no_proxy`) and sets `ANTIGRAVITY_TETHER_DAEMON=1`, `ANTIGRAVITY_TETHER_TAKEOVER=1` so the worker never loops back through itself.
- **Worker owns UDS cleanup**:
  - `early-bind.ts` never unlinks an existing UDS socket path; only the daemon that won TCP listen may replace or unlink it.

---

## 4. Boot Hold Queue, Multi-Window `HELLO`, Leader/Standby & Exit Policies

- **Boot Hold Queue bounds (`remote-proxy-worker.ts`)**:
  - Total cap: `DEFAULT_MAX_BOOT_QUEUE_SIZE = 256`.
  - Reserved slots for core IDE/agy traffic: `DEFAULT_CORE_IDE_RESERVED_SLOTS = 64` (non-core requests are rejected/evicted before core slots are consumed).
  - Flush batch size when tunnel connects: `DEFAULT_BOOT_QUEUE_FLUSH_BATCH_SIZE = 16`.
  - Hold expiry timeout: `DEFAULT_BOOT_QUEUE_TIMEOUT_MS = 12_000 ms`.
- **Leader / Standby election & failover**:
  - First authenticated `HELLO` window becomes `leader`; subsequent windows become `standby`.
  - Only the `leader` dials the reverse tunnel and executes `asExternalUri()` (single-execution per tunnel lifecycle).
  - Standby grace period on disconnect: `DEFAULT_STANDBY_GRACE_MS = 30_000 ms`.
  - `TUNNEL_LOST` notifies windows so a healthy standby can promote and re-establish cleanly (tested in 3-window `tunnel-lost` and `leader-disconnected` scenarios).
- **Semver upgrade step-aside**:
  - On `HELLO`, if both current and incoming semvers parse and `compareSemver(incomingVer, currentVer) > 0`, the older running daemon steps aside **before** mutating window registry, leader assignment, or config state.
  - Because of this guard, any release updating `remote-proxy-worker.js` must bump all 5 `package.json` files (`root`, `shared`, `local`, `remote`, `pack`).
- **Inode-checked UDS unlink**:
  - Before calling `udsServer.close()` or unlinking `socketPath` during shutdown, verify `lstatSync(socketPath).ino` matches the inode this daemon created; never clobber a newer daemon's socket.
- **Exit & unauthenticated tunnel bounds**:
  - Idle auto-exit: `DEFAULT_REMOTE_IDLE_TIMEOUT_MINUTES = 15` minutes continuously idle.
  - Extension uninstall monitor: polls `knownExtensionPaths` every `30_000 ms`; exits with `"extension-uninstalled"` when gone.
  - Graceful shutdown drain cap: `DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS = 1_500 ms`.
  - Pending unauthenticated tunnel connection cap: `DEFAULT_MAX_PENDING_UNAUTH_TUNNEL_CONNECTIONS = 8`.

---

## 5. HTTP Proxy Bridge, Routing Precedence & Synchronous `/proc` Classifier

- **Synchronous pre-classification before `llhttp`**:
  - `acceptSocket()` classifies the peer socket via `ProcClassifier` **synchronously before** `httpServer.emit("connection", socket)`.
  - Preserves `pauseOnConnect` buffered bytes and `allowHalfOpen` semantics.
- **Preserve `mode: "http"` vs `mode: "connect"`**:
  - Plaintext HTTP requests open mux streams with `mode: "http"` (never rewritten to `CONNECT host:80`).
  - `CONNECT` requests open mux streams with `mode: "connect"`.
- **Explicit HTTP socket phase timers (`http-proxy.ts`)**:
  - Max header bytes: `DEFAULT_MAX_HTTP_HEADER_BYTES = 64 KiB` (shared with local worker parser).
  - Header read timeout: `DEFAULT_HEADER_TIMEOUT_MS = 30_000 ms`.
  - Keep-Alive idle timeout: `DEFAULT_KEEP_ALIVE_TIMEOUT_MS = 5_000 ms`.
  - Direct upstream TCP connect timeout: `DEFAULT_DIRECT_CONNECT_TIMEOUT_MS = 15_000 ms`.
  - Error socket close grace: `ERROR_SOCKET_CLOSE_GRACE_MS = 2_000 ms` (drains unread payload so half-open sockets terminate cleanly).
- **5-step `resolveProxyRoute(host, trafficClass, config)` precedence**:
  1. `noProxy` match (`shouldBypassProxy`, `net.BlockList` CIDR + hostname patterns) → `direct` (`terminalDirect`, `"no-proxy"`).
  2. `directDomains` match → `direct` (`terminalDirect`, `"direct-domain"`).
  3. `trafficClass === "ide-agy"` → `tunnel` (`ideAgyProxy`, `"proc-core-pid"`).
  4. `trafficClass === "terminal"` → `proxyAgentTerminal ? tunnel (terminalProxy, "agent-cmd-proxy") : direct (terminalDirect, "non-core-direct")`.
  5. `trafficClass === null` (`domain-manual`, `domain-fallback`, or indeterminate `/proc`) → `proxyDomains` match (`tunnel`, `ideAgyProxy`, `"proxy-domain-matched"`), else `proxyAgentTerminal` (`tunnel`, `terminalProxy`, `"global-proxy"`), else `direct` (`terminalDirect`, `"unmatched"`).
- **`ProcClassifier` heuristics & caches (`proc-classifier.ts`)**:
  - Resolves both logical and `fs.realpathSync()` paths for `~/.gemini`, `~/.gemini/bin`, and server root directories; strips `" (deleted)"` suffix; falls back to `/proc/<pid>/cmdline` `argv[0]` for wrappers or bind mounts.
  - **Anchor-bounded shell walk** (max depth `12`): checks `comm` against `SHELL_NAMES` (`sh`, `bash`, `zsh`, `dash`, `fish`, `csh`, `tcsh`, `ksh`, `mksh`, `ash`, `pwsh`, `screen`, `tmux`) and stops immediately on reaching any anchor PID (`anchor.pid`, `anchor.ppid`, `extraCorePids`) so `sshd -> sh -> Remote Server -> language_server` is not misclassified as terminal.
  - **Cooldown-unverified re-verify**: `/proc/net/tcp[6]` snapshot TTL is `25 ms`; cache-miss core-PID refresh cooldown is `20 ms`; `inodeCache` holds max `256` entries. A miss skipped solely due to cooldown returns provisional `"terminal"` with `cooldownUnverified: true` and `retryAfterMs`, and is **never cached** so domain rules remain safe and Keep-Alive sockets re-verify after cooldown.
  - Shared `domain.ts` caches are bounded (`MAX_SINGLE_BLOCKLIST_CACHE = 256`, `MAX_RULESET_CACHE = 64`).

---

## 6. Reverse Tunnel Auth, `asExternalUri` Mapping & Local Upstream Modes

- **Fixed port & `parseTunnelUri()` loopback candidates**:
  - Never bind `listen(0)` in production (`asExternalUri` persists forwarded port entries).
  - Always use fixed `tunnelPort` (`17891`), set `remote.portsAttributes` (`label: "Antigravity Tether Tunnel"`, `onAutoForward: "silent"`), and try mapped host/port plus IPv4/IPv6 loopback fallbacks.
  - Local worker connect timeouts: single candidate `3_000 ms`, overall connect `7_000 ms`, upstream dial `10_000 ms`, local probe `3_000 ms`.
- **Bounded retry & `remote.tunnel.closeInline` release**:
  - `establishReverseTunnel()` retries with delays `[500, 1_500, 3_000] ms`.
  - Stale IDE forwards are released by clearing `tunnelViewMultiSelection` then invoking `remote.tunnel.closeInline` with explicit payload `{ tunnelType: "Forwarded", remoteHost, remotePort: tunnelPort, source: { source: 0, description: "" } }` for both `"127.0.0.1"` and `"localhost"`.
  - Failover stale-forward release depends on reason:
    - `leader-disconnected-failover`: newly promoted Leader passes `releaseStaleForwardFirst: true` (releases stale forward before `asExternalUri`), and remaining Standbys call `releaseIdeTunnelForward(..., "standby-failover-release")` to drop their refcount on the departed Leader's tunnel.
    - `tunnel-lost-failover`: newly promoted Leader passes `releaseStaleForwardFirst: false` (releases only on non-fatal retry), while remaining Standbys still call `releaseIdeTunnelForward(..., "standby-failover-release")`.
- **Fatal vs transient tunnel errors**:
  - `INVALID_AUTH_TOKEN` / `AUTH_ERR` produce `fatal: true` and halt worker reconnect loops (leader may request one fresh token if `allowAuthTokenRefresh === true`).
  - Transient errors produce `fatal: false` and retry with exponential backoff (`250 ms` base → `5_000 ms` max).
- **`isLocalProxyUnreachableError()` taxonomy (`upstream.ts`)**:
  - Returns `true` **only** for `UpstreamConnectError.isLocalProxyUnreachable` or codes in `LOCAL_PROXY_UNREACHABLE_CODES`: `PROXY_TCP_CONNECT_FAILED`, `PROXY_CONNECT_TIMEOUT`, `SOCKS5_GREETING_FAILED`, `ECONNREFUSED`, `EHOSTUNREACH`, `ENETUNREACH`, `EADDRNOTAVAIL`.
  - Per-target proxy responses (HTTP `403`/`502`/`504`, SOCKS5 target host unreachable) return `false` so a single dead target never flags the local proxy offline.
- **SOCKS5 / direct HTTP transform**:
  - `createHttpAbsoluteToOriginTransform()` rewrites absolute-URI request lines to origin-form for plaintext HTTP forwarded over SOCKS5 (`socks@2.8.11`) or direct sockets; HTTP CONNECT header cap is `16 KiB`.
- **Host version gate**:
  - `local` enforces `MIN_ANTIGRAVITY_IDE_VERSION = "2.6.0"` **only** when `ideVersion.isAntigravityIde` is `true`; VS Code Remote-SSH (`google.google-antigravity`) skips this warning.

---

## 7. Runtime Trust Boundaries & Rotating Async Logger

- **Private runtime directory & files**:
  - Directory: `/tmp/antigravity-tether-<uid>/` — strict mode `0700`.
  - Socket & log: `daemon-<proxyPort>.{sock,log}` — strict mode `0600`.
- **`runtime-security.ts` checks**:
  - `ensurePrivateRuntimeDir()` uses `lstatSync()`, refuses symlinks (including dangling), non-directories, and foreign UIDs, and enforces/re-verifies `0700` via `chmodSync` + `lstatSync`.
  - `validateSecureSocketPath()` verifies parent dir is non-symlink, same-UID, `(mode & 0o077) === 0`, and target (if present) is a non-symlink Unix socket owned by `expectedUid`.
- **`DaemonLogger` FD hardening (`logger.ts`)**:
  - Opens log files with `O_NOFOLLOW | O_WRONLY | O_CREAT | O_APPEND`.
  - Verifies regular file and ownership via `fstatSync()` and unconditionally tightens permissions with `fchmodSync(fd, 0o600)`.
- **Bounded async FIFO & rotation**:
  - `DEFAULT_DAEMON_LOG_MAX_BYTES = 2 MiB` (file rotation boundary).
  - `DEFAULT_DAEMON_LOG_MAX_QUEUE_BYTES = 2 MiB` (in-memory FIFO queue cap).
  - `DEFAULT_DAEMON_LOG_RECENT_ENTRIES = 200` (ring buffer for Control Panel snapshot).
  - Async writes coalesce consecutive lines up to `min(64 KiB, maxBytes)` without crossing rotation boundaries.
  - **Oversized-entry self-drop**: if a single entry's byte length exceeds `maxQueueBytes`, drop it immediately rather than evicting lower-priority queued entries.

---

## 8. `ATTH` Binary TCP Mux & Control-Plane NDJSON Framing

- **16-byte header layout (`mux/protocol.ts`)**:
  - `[0..3]` ASCII magic `ATTH` (`0x41545448`)
  - `[4]` version (`1`)
  - `[5]` `FrameType`: `AUTH` (`0x01`), `AUTH_OK` (`0x02`), `AUTH_ERR` (`0x03`), `OPEN` (`0x04`), `OPEN_OK` (`0x05`), `OPEN_ERR` (`0x06`), `DATA` (`0x07`), `WINDOW_UPDATE` (`0x08`), `FIN` (`0x09`), `RST` (`0x0a`), `PING` (`0x0b`), `PONG` (`0x0c`)
  - `[6..7]` `flags` (uint16 BE), `[8..11]` `streamId` (uint32 BE), `[12..15]` `payloadLength` (uint32 BE, max `256 KiB`).
  - `FrameDecoder` uses a chunk queue with head offset to eliminate O(n²) `Buffer.concat` copying across TCP splits.
- **256-bit constant-time auth**:
  - `generateAuthToken()` emits 32 random bytes (`64` hex chars); `verifyAuthToken()` enforces length and uses `crypto.timingSafeEqual`.
  - Auth timeout: `DEFAULT_AUTH_TIMEOUT_MS = 5_000 ms`.
- **Main-connection heartbeat only (zero per-stream idle timeout)**:
  - `DEFAULT_PING_INTERVAL_MS = 25_000 ms`, `DEFAULT_PING_TIMEOUT_MS = 15_000 ms`.
  - **Never** set an idle timeout on individual logical `MuxStream`s (SSE, gRPC, HTTP/2, and autocomplete streams legitimately stay silent for minutes).
- **Flow control & half-close (`mux/stream.ts`)**:
  - Initial per-stream window: `DEFAULT_INITIAL_WINDOW_SIZE = 512 KiB`.
  - `WINDOW_UPDATE` threshold: `DEFAULT_WINDOW_UPDATE_THRESHOLD = 256 KiB`.
  - Max `DATA` chunk size: `DEFAULT_MAX_DATA_CHUNK_SIZE = 32 KiB`.
  - Full TCP-style `FIN` half-close (`0x09`) and immediate `RST` teardown (`0x0a`).
- **Deferred `OPEN_OK` batch resolution (`mux/session.ts`)**:
  - During batch frame decoding, `MuxSession` queues `OPEN_OK` promise resolutions in `deferredOpens` and flushes them after the batch finishes so back-to-back `DATA`/`FIN`/`RST` frames in the same TCP read are delivered in exact order.
  - Default `openTimeoutMs = 15_000 ms`.
- **Control-plane NDJSON framing (`ipc/protocol.ts`)**:
  - `NdjsonFramer` buffers raw bytes (preserving multi-byte UTF-8 split across chunks), enforces `DEFAULT_MAX_NDJSON_LINE_BYTES = 1 MiB`, and discards oversized or malformed lines cleanly without tearing down the IPC connection.
