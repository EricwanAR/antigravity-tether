# AGENTS.md — Antigravity Tether Engineering Guidelines

This document captures the frozen architectural constraints, module boundaries, UI/UX contracts, and verification workflow for **Antigravity Tether** (`antigravity-tether`).

---

## 1. Frozen Architectural Redlines

1. **Pure TypeScript / Node.js, zero native binaries**:
   - Never introduce `.node` addons, Go/C++ binaries, `mgraftcp`, or `libdnsredir.so`.
   - Zero external runtime dependencies in packaged VSIX archives (`node_modules/` MUST NOT exist inside any `.vsix`). Pure-JS npm libraries bundled inline by `esbuild` are permitted (currently `socks@2.8.11` + transitive MIT libs inside `packages/local/dist/local-tunnel-worker.js`), and `scripts/third-party-notices.mjs` MUST auto-generate and byte-verify `extension/THIRD_PARTY_NOTICES.txt` from the `esbuild` metafile.
2. **Never modify `~/.ssh/config` or tamper with `agy`**:
   - Never write `Include`, `RemoteForward`, or `ControlMaster` into `~/.ssh/config`.
   - Never modify `~/.gemini/bin/agy`, `agy.version.json`, or inject `LD_PRELOAD` / `ptrace`.
   - Integrate strictly through Machine-level `http.proxy`, `http.noProxy`, and `remote.portsAttributes` in both Antigravity IDE `>= 2.6.0` and VS Code Remote-SSH (`google.google-antigravity`), with the `http.useLocalProxyConfiguration` conflict safety fuse (pause writes and prompt before overwriting local IDE settings).
3. **Data plane isolated in standalone workers over binary TCP Mux**:
   - Never proxy network payload traffic through VS Code `executeCommand` / Extension Host JSON-RPC (`executeCommand` is control plane only).
   - Standalone worker bundles (`local-tunnel-worker.js`, `remote-proxy-worker.js`) MUST NOT import `vscode`.
   - Retain the hardened custom `ATTH` binary TCP Mux (512 KiB per-stream flow-control window, `FIN` half-close, 256-bit one-time session token auth, 25s/15s main-connection `PING`/`PONG`). Any `node:http2` replacement must be benchmarked on a separate PoC branch first.
   - **Never set a short idle timeout on individual logical MuxStreams** (SSE, gRPC, HTTP/2, and autocomplete streams legitimately stay silent for minutes).
4. **Fixed remote tunnel port (`17891`)**:
   - Never use random `listen(0)` in production (`vscode.env.asExternalUri` persists forwarded entries).
   - Always configure `remote.portsAttributes` (`label: "Antigravity Tether Tunnel"`, `onAutoForward: "silent"`) and parse the actual mapped host/port returned by `asExternalUri` (with IPv4/IPv6 loopback fallback).
5. **Fast startup & trust boundaries**:
   - Both extensions MUST use `"activationEvents": ["*"]` (never `onStartupFinished`), with lazy-loaded `./panel.js` kept external in `esbuild`.
   - Cold start uses **0-`await` synchronous `net.createServer({ pauseOnConnect: true, allowHalfOpen: true }).listen()`** + `SCM_RIGHTS` FD handover (explicitly restoring `allowHalfOpen = true` on adopted handles) + bounded Boot Hold Queue + 15-minute idle auto-exit daemon.
   - All daemon runtime files live inside a per-UID **`0700` private directory** (`/tmp/antigravity-tether-<uid>/daemon-<proxyPort>.{sock,log}`, files `0600`), enforced via `ensurePrivateRuntimeDir()` / `validateSecureSocketPath()` (`lstatSync`, rejecting symlinks and foreign UIDs) and `O_NOFOLLOW` + `fchmodSync(fd, 0o600)` in `DaemonLogger`.
   - Preserve `mode: "http"` vs `mode: "connect"` in `http-proxy.ts` (never rewrite plaintext HTTP to `CONNECT :80`) and perform synchronous `/proc` classification BEFORE `httpServer.emit("connection", socket)`.
6. **Git & licensing hygiene**:
   - MIT License, copyright `EricwanAR`, publisher `ericwanar`.
   - Never push to git remotes unless explicitly requested by the user. Keep `res-raw/` gitignored as local raw artwork staging.

---

## 2. Progressive Disclosure & Task → Read First Routing

Before opening large source files (`packages/remote/src/extension.ts`, `remote-proxy-worker.ts`, `http-proxy.ts`, `proc-classifier.ts`) or evaluating feasibility, read [docs/architecture-map.md](docs/architecture-map.md) (module/IPC/test index) and [docs/invariants.md](docs/invariants.md) (8 invariant domains) first.

| Change Area | Invariants | Primary Source File(s) | Domain Test(s) to Run |
| --- | --- | --- | --- |
| Machine settings, backup, conflict fuse | §1 | `packages/remote/src/{machine-settings,remote-config}.ts`, `packages/shared/src/domain.ts` | `remote-settings-ownership.test.ts`, `remote-settings-rollback.test.ts`, `vscode-compat.test.ts` |
| Port reconfig, rollback, multi-window conflicts | §2 | `packages/remote/src/{config-coordinator,machine-settings}.ts`, `packages/remote/src/worker/{remote-proxy-worker,uds-protocol-handler,window-registry}.ts` | `remote-port-conflicts.test.ts`, `remote-settings-rollback.test.ts`, `daemon-security-and-logging.test.ts` |
| Early bind, `SCM_RIGHTS` handover, worker env | §3 | `packages/remote/src/early-bind.ts`, `packages/remote/src/worker/{remote-proxy-worker,daemon-listeners}.ts` | `lifecycle-ha.test.ts`, `vscode-compat.test.ts` |
| Boot queue, `HELLO`, Leader/Standby, exit policy | §4 | `packages/remote/src/worker/{boot-queue,window-registry,uds-protocol-handler,remote-proxy-worker}.ts`, `packages/remote/src/{daemon-client,extension}.ts` | `lifecycle-ha.test.ts`, `daemon-security-and-logging.test.ts`, `remote-tunnel-failover.test.ts` |
| HTTP proxy bridge, routing, `/proc` classifier | §5 | `packages/remote/src/worker/{http-proxy,proc-classifier,traffic-stats}.ts` | `proc-routing.test.ts`, `http-worker-hardening.test.ts`, `daemon-security-and-logging.test.ts` |
| Tunnel auth, `asExternalUri`, upstream/direct | §6 | `packages/remote/src/tunnel-connector.ts`, `packages/remote/src/worker/tunnel-manager.ts`, `packages/local/src/{worker-client,config}.ts`, `packages/local/src/worker/{local-tunnel-worker,upstream}.ts` | `proxy-upstream.test.ts`, `direct-mode.test.ts`, `http-worker-hardening.test.ts`, `remote-tunnel-failover.test.ts` |
| UDS/dir permissions & rotating async logger | §7 | `packages/shared/src/runtime-security.ts`, `packages/remote/src/worker/{daemon-listeners,logger}.ts` | `daemon-security-and-logging.test.ts`, `proc-routing.test.ts` |
| `ATTH` binary mux & NDJSON framing | §8 | `packages/shared/src/mux/*`, `packages/shared/src/ipc/protocol.ts` | `mux.test.ts` |
| Control Panel webview, diagnostics & status bar | §3 UI | `packages/remote/src/{panel.ts,panel/*.ts,diagnostics.ts}`, `packages/local/src/{status-bar,panel,extension}.ts` | `panel-webview.test.ts`, `direct-mode.test.ts`, `vscode-compat.test.ts` |
| Build, VSIX packaging, marketplace README, notices, release notes | §1/§6 | `scripts/{build,package-vsix,marketplace-readme,third-party-notices,release-notes}.mjs` | `node --test tests/marketplace-packaging.test.ts && pnpm --config.verify-deps-before-run=false run package` |

- `packages/shared` (`@antigravity-tether/shared`): mux, IPC, security, domain/CIDR (`net.BlockList`), URI, version, constants, i18n.
- `packages/local` (`antigravity-tether-local`, `extensionKind: ["ui"]`): extension coordinator, `config.ts`, `status-bar.ts`, `worker-client.ts`, local panel, tunnel worker (`socks@2.8.11`).
- `packages/remote` (`antigravity-tether-remote`, `extensionKind: ["workspace"]`): extension coordinator, `machine-settings.ts`, `config-coordinator.ts`, `daemon-client.ts`, `tunnel-connector.ts`, `diagnostics.ts`, `early-bind.ts`, `panel/` webview modules, daemon/worker modules.
- `packages/pack` (`antigravity-tether`, `categories: ["Extension Packs"]`): pure declarative Extension Pack bundling `ericwanar.antigravity-tether-local` and `ericwanar.antigravity-tether-remote`.
- `tests/`: 14 domain `*.test.ts` suites + `tests/helpers/remote-ext-harness.ts` (per-instance panel binding, `structuredClone` state, manifest defaults).

---

## 3. Locked UI/UX Contracts (Do Not Regress)

- Single bottom-left status bar item owned by `packages/local`: prefix `Agy Tether:`, alignment `Left, 100`, `id: "antigravityTether.status"`, `name: "Antigravity Tether"`.
- Left-click opens the Control Panel directly; hover shows an icon-less anchored `MarkdownString` menu with explicit `isTrusted: { enabledCommands: [...] }` allowlist.
- Control Panel (`packages/remote/src/panel.ts`): top-center toast, keep `↻` refresh icon, non-highlighted secondary Reconnect button, no log path in header meta row, hide window-role badge when `<= 1` window, uniform settings rows without repeated "instant effect" tags, Row 1 Routing Mode (`auto` / `domain`), Row 2 dynamic label (`Proxy Agent Commands` ↔ `Global Proxy` with no parenthetical), Row 3 inline local proxy edit with edit-revision guard, Row 4 log level + log viewers, collapsible More Settings without `"Click to expand"` copy.
- Default ports remain `17890` / `17891`; `DEFAULT_PROXY_DOMAINS` remains the exact 12 Google/Antigravity domains (including `antigravity-cli-auto-updater-974169037036.us-central1.run.app`, no `open-vsx.org`).

---

## 4. Maintenance & Anti-Snowball Discipline

- **Avoid turning `packages/remote/src/extension.ts` into a database transaction manager**: VS Code's `workspace.getConfiguration().update()` and `globalState.update()` do not offer cross-key ACID transactions. Prefer simple, self-healing, single-ownership paths over stacking extra pending flags, retry timers, or secondary recovery pipelines.
- **Triage review findings pragmatically**:
  - Block/fix immediately: repeatable crashes on normal network faults, security boundary regressions, multi-window disruption, or permanent user config corruption.
  - Accept or defer: multi-fault simultaneous races inside millisecond `await` gaps whose remediation adds more state complexity than real-world risk.
- **Release versioning reminder**: When shipping changes to `remote-proxy-worker.js` intended to replace an already-installed running daemon, always bump the semver across all five `package.json` files (`root`, `shared`, `local`, `remote`, `pack`) so running daemons step aside cleanly on newer `HELLO`.
- **Changelog & Release Notes hygiene**: `CHANGELOG.md` and GitHub Release notes MUST only list user-facing code/feature changes, behavioral improvements, and bug fixes. Never include non-code or internal maintenance items (such as documentation/README edits, CI/workflow updates, test-only changes, or repo chores).

---

## 5. Verification Commands

In sandboxed environments where pnpm dependency verification hits network 403, pass `--config.verify-deps-before-run=false`:

```bash
pnpm --config.verify-deps-before-run=false run typecheck
pnpm --config.verify-deps-before-run=false run lint
node scripts/build.mjs
node --test --test-timeout=30000 tests/*.test.ts
pnpm --config.verify-deps-before-run=false run package
```

All new remote-extension integration tests MUST reuse `tests/helpers/remote-ext-harness.ts` rather than duplicating inline mock environments.
