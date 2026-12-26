# Antigravity Tether

**English** | [简体中文](./README.md)

**Antigravity Tether** is a pure TypeScript / Node.js reverse proxy tunnel extension suite for **Antigravity IDE (`>= 2.6.0`)** over Remote-SSH. Without ever touching `~/.ssh/config` or patching any IDE binaries, it bridges your local proxy to remote SSH development hosts so `agy` and IDE core services work reliably behind restricted networks—while keeping Agent commands and regular terminals direct at full server bandwidth by default.

---

## Core Guarantees & Architecture

- **100% Pure TypeScript / Node.js — Zero Native Binaries, Zero External Runtime Dependencies**
  - No `mgraftcp`, no `libdnsredir.so`, and no Go/C++ prebuilt binaries—eliminating cross-architecture (x86_64 / arm64) and glibc compatibility issues.
  - Built on Node.js standard modules (`node:http`, `net.BlockList`, etc.) plus a bundled pure-JS `socks` client, compiled into self-contained CJS bundles with zero `node_modules/` inside the `.vsix` archives and an auto-generated `THIRD_PARTY_NOTICES.txt` bundled in the Local VSIX.
  - Achieves **~100 MB/s** throughput over VS Code's `asExternalUri` single-TCP binary multiplexer (`ATTH` 16-byte framing, 512 KiB per-stream flow-control window, true `FIN` half-close, 25s/15s main-tunnel heartbeat).
  - Data plane runs in isolated Node.js child workers, keeping Extension Host event-loop impact **< 0.2 ms**.
- **Never Modifies `~/.ssh/config`**
  - Works out-of-the-box with Remote-SSH **Recent Connections** and **Current Window**—no manual `RemoteForward` directives or custom host aliases required.
- **100% ToS Compliant — Zero Runtime Tampering**
  - Never modifies `~/.gemini/bin/agy`, `agy.version.json`, `ptrace`, or `LD_PRELOAD`.
  - Relies exclusively on native Antigravity IDE `>= 2.6.0` Machine-level `http.proxy` (`http://127.0.0.1:17890`).
- **Early-Boot Stack & Multi-Window High Availability**
  - `activationEvents: ["*"]` with **0-await synchronous bind + `SCM_RIGHTS` FD handover** ensures the remote proxy port is listening immediately on startup.
  - **Boot Hold Queue (`12s` default)** holds early requests while the tunnel handshake finishes instead of failing fast, then drains seamlessly once connected.
  - Detached remote daemon automatically exits after **15 minutes of idle time** and supports **multi-window Leader / Standby millisecond failover**.
- **Linux `/proc` Process-Aware Routing, Manual Domain Mode & Zero-Restart Hot Toggle**
  - Supports hot-switchable `routingMode`: default `auto` prefers Linux `/proc` PID-tree classification (including `realpath`-canonicalized symlinked `~/.gemini` mounts) with automatic domain fallback in restricted containers; `domain` skips `/proc` I/O and routes strictly by domain rules.
  - Supports zero-restart hot toggling via `proxyAgentTerminal` (**Proxy Agent Commands**, default `false`):
    - In `/proc` mode: `agy` and IDE core traffic route through the tunnel, while shell commands spawned by `agy`/Agent (`curl`, `pip`, `git`, `huggingface-cli`, etc.) stay direct at full server bandwidth (regular integrated terminals do not use the proxy by default).
    - In domain mode (manual or fallback): `proxyDomains` route through the tunnel, and `proxyAgentTerminal` acts as a **Global Proxy** toggle for all other unmatched domains.
- **Fixed Tunnel Port & Multi-Server URI Mapping**
  - Uses a fixed remote `tunnelPort` (`17891`, never random) with automatic `remote.portsAttributes` (`"Antigravity Tether Tunnel"`, `onAutoForward: "silent"`) to suppress port-forwarding popups, and accurately parses mapped local URIs across multiple simultaneous SSH servers.

---

## Architecture Overview

```text
+--------------------------------------------------+         +----------------------------------------------------------+
|                 Local Machine                    |         |                 Remote SSH Host (Linux)                  |
|                                                  |         |                                                          |
|  [Local Antigravity IDE]                         |         |  [Remote Antigravity Server]                             |
|   └─ antigravity-tether-local (UI / Control)     |         |   ├─ Machine Setting: http.proxy = http://127.0.0.1:17890|
|       └─ local-tunnel-worker.js (Node Worker)    |         |   └─ antigravity-tether-remote (Leader / Standby)        |
|           │                                      |         |       └─ remote-proxy-worker.js (Detached Daemon)        |
|           │  HTTP / SOCKS5                       |         |           ├─ 0-await Bind + SCM_RIGHTS FD Handover       |
|           ▼                                      |         |           ├─ Local Proxy Listener (:17890)               |
|  [Local Proxy 127.0.0.1:7890]                    |         |           ├─ Boot Hold Queue (12s)                       |
|           ▲                                      |         |           ├─ /proc Classifier or Domain Mode             |
|           │                                      |         |           │   ├─ agy / IDE Core ──► Tunnel               |
|           └────────────── Single-TCP Binary Mux ◄══════════╪═══════════╡   └─ Agent Commands ──► Direct (hot toggle)  |
|                           via asExternalUri      |  SSH    |           └─ Fixed Tunnel Listener (:17891, silent)      |
|                           (ATTH Mux, ~100 MB/s)  | Forward |                                                          |
+--------------------------------------------------+         +----------------------------------------------------------+
```

---

## Installation

> **Prerequisites**: Antigravity IDE `>= 2.6.0` and a reachable local HTTP or SOCKS5 proxy (defaults to `127.0.0.1:7890`).

| Method | Status | Summary |
| :--- | :--- | :--- |
| **Offline Dual `.vsix` Installation** | **Available Now** | Download both `.vsix` packages from [GitHub Releases](../../releases) and install the local package locally and the remote package on the SSH host. |
| **Open VSX Extension Pack** | **Planned** | Once published to Open VSX, a single-click Extension Pack will bundle and install both local and remote extensions automatically. |

### Option 1: Offline Dual `.vsix` Installation (Current)

Download both artifacts from Releases:
1. `antigravity-tether-local-<version>.vsix` — install on your **local Antigravity IDE**
2. `antigravity-tether-remote-<version>.vsix` — install on your **remote SSH host**

#### Via CLI

```bash
# 1. Install the local extension on your local machine
antigravity --install-extension ./antigravity-tether-local-0.2.4.vsix

# 2. Install the remote extension on your SSH host (or from a connected remote terminal)
antigravity --install-extension ./antigravity-tether-remote-0.2.4.vsix
```

#### Via Extensions UI

1. In a local window, open **Extensions**, click `...` -> **Install from VSIX...**, and select `antigravity-tether-local-<version>.vsix`.
2. Connect to your Remote-SSH host, open **Extensions** -> `...` -> **Install from VSIX...**, and select `antigravity-tether-remote-<version>.vsix` on the remote host.

### Option 2: Open VSX Extension Pack (Planned)

Once published to Open VSX, installing the `Antigravity Tether Extension Pack` will automatically deploy both `ericwanar.antigravity-tether-local` and `ericwanar.antigravity-tether-remote` in one click.

---

## Configuration Reference

All settings live under the `antigravityTether.*` namespace:

### Local Settings (User / Local)

| Setting | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `antigravityTether.localProxyHost` | `string` | `"127.0.0.1"` | Hostname or IP of your local proxy server. |
| `antigravityTether.localProxyPort` | `number` | `7890` | Port of your local proxy server. |
| `antigravityTether.localProxyType` | `"http" \| "socks5"` | `"http"` | Local proxy protocol (`http` CONNECT or `socks5`). |

### Remote Settings (Machine / Remote)

| Setting | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `antigravityTether.remoteProxyPort` | `number` | `17890` | Localhost HTTP proxy port on the remote host (written to Machine `http.proxy`). |
| `antigravityTether.tunnelPort` | `number` | `17891` | Fixed remote tunnel port, auto-configured as silent (`"Antigravity Tether Tunnel"`). |
| `antigravityTether.routingMode` | `"auto" \| "domain"` | `"auto"` | Traffic classification mode: `auto` prefers Linux `/proc` PID-tree classification with domain fallback; `domain` skips `/proc` and routes strictly via `proxyDomains` / `directDomains` (with `proxyAgentTerminal` acting as the Global Proxy toggle). |
| `antigravityTether.proxyAgentTerminal` | `boolean` | `false` | **Proxy Agent Commands** (hot-toggleable without restart). Normal integrated terminals do not use the proxy by default; in `/proc` mode this controls shell commands spawned by `agy`/Agent (`curl`/`pip`/`git`/`huggingface-cli`); in domain mode it acts as a **Global Proxy** toggle. |
| `antigravityTether.logLevel` | `"debug" \| "info" \| "warn" \| "error"` | `"info"` | Hot-switchable remote daemon log level (`debug` logs per-request `/proc` or domain routing decisions). |
| `antigravityTether.remoteIdleTimeoutMinutes` | `number` | `15` | Minutes of idle time after all remote windows disconnect before the daemon exits. |
| `antigravityTether.bootQueueTimeoutMs` | `number` | `12000` | Maximum time (ms) the Boot Hold Queue buffers early requests while the tunnel connects. |
| `antigravityTether.autoConfigureHttpProxy` | `boolean` | `true` | Automatically manage Machine-level `http.proxy` and `NO_PROXY` bypass entries. |
| `antigravityTether.directDomains` | `string[]` | `[]` | Domains that always bypass the tunnel (supports `*.example.com` wildcards). |
| `antigravityTether.proxyDomains` | `string[]` | See below | Domains routed through the tunnel in domain mode (manual or `/proc` fallback). |

**Default `proxyDomains` (11 Google / Antigravity core entries)**:
`*.googleapis.com`, `*.google.com`, `*.googleusercontent.com`, `*.gstatic.com`, `antigravity.google`, `*.antigravity.google`, `*.gvt1.com`, `*.gvt2.com`, `*.pki.goog`, `googleapis.com`, `google.com`.
> Note: `open-vsx.org` / `*.open-vsx.org` is no longer forced in the default list; add it manually to `antigravityTether.proxyDomains` if your network requires proxying Open VSX.

**Default `NO_PROXY` bypass entries**:
`localhost`, `127.0.0.1`, `::1`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16`, `*.local`.

---

## Status Bar, Control Panel & Commands

### Bottom-Left Status Bar & Control Panel UX

The bottom-left status bar uses a compact **`Agy Tether:`** prefix reflecting live state:
- `Agy Tether: agy` (`/proc` mode, proxying `agy` / IDE core only)
- `Agy Tether: domain` (domain mode, routing by whitelist)
- `Agy Tether: all` (Proxy Agent Commands / Global Proxy enabled)
- `Agy Tether: standby` (multi-window standby role)
- `Agy Tether: local proxy down` (local upstream proxy unreachable)

Interactions:
- **Hover**: Opens a compact shortcut menu anchored right above the status bar for quick toggling, switching between `/proc` and domain mode, reconnecting, running diagnostics, opening remote/local logs, or jumping to IDE Settings.
- **Left-Click**: Opens the **Antigravity Tether Control Panel** directly, providing inline local/remote settings, routing mode and log level switches, live traffic breakdown, health diagnostics, and one-click IDE Settings navigation.

### Commands

| Command ID | Description |
| :--- | :--- |
| `antigravityTether.openPanel` | Open the Antigravity Tether Control Panel (overview, inline settings, live traffic, diagnostics). |
| `antigravityTether.toggleProxyAgentTerminal` | **Zero-restart hot toggle** for **Proxy Agent Commands** (acts as **Global Proxy** in domain mode). |
| `antigravityTether.toggleRoutingMode` | Hot-switch routing mode between `auto` (prefer `/proc`) and `domain`. |
| `antigravityTether.runDiagnostics` | Run built-in end-to-end diagnostics (IDE version check, local proxy probe, tunnel connectivity, `/proc` access, Machine `http.proxy`). |
| `antigravityTether.reconnect` | Force reconnect the reverse tunnel. |
| `antigravityTether.configureLocalProxy` | Interactive prompt to configure local proxy host, port, and protocol. |
| `antigravityTether.localStatus` | Open the local status panel to inspect local proxy probe results, tunnel status, and IDE version. |
| `antigravityTether.showRemoteLogs` | Open the `Antigravity Tether (Remote)` Output channel for live remote extension and daemon logs. |
| `antigravityTether.showLocalLogs` | Open the `Antigravity Tether (Local)` Output channel for live local extension and tunnel worker logs. |
| `antigravityTether.openSettings` | Open IDE Settings filtered to `antigravityTether`. |
| `antigravityTether.disableAndCleanup` | One-click disable: removes managed Machine `http.proxy` settings and shuts down the remote daemon cleanly. |

---

## Logging & Troubleshooting

### Dual-Track Logging

1. **VS Code Output Channels (Live Streaming)**:
   - **`Antigravity Tether (Remote)`**: Remote extension lifecycle, mapped tunnel URIs, Machine `http.proxy` management, and streamed logs from the remote daemon.
   - **`Antigravity Tether (Local)`**: Local extension activation, upstream proxy probes, and `local-tunnel-worker` reconnect events.
2. **Rotating Remote Daemon Log File**:
   - Path: `/tmp/antigravity-tether-<uid>/daemon-<proxyPort>.log` (stored inside a per-user `0700` private directory `/tmp/antigravity-tether-<uid>/` with `0600` owner-only file permissions, alongside the daemon socket `daemon-<proxyPort>.sock`; when upgrading from `<= 0.2.2`, normal running legacy daemons are handed over automatically into this `0700` private runtime directory, while rare uninitialized or stubborn legacy daemons holding the port trigger a conflict warning guiding manual cleanup).
   - Auto-rotation: Rotates to `.1` (keeping 1 backup) once the file reaches **2 MiB**.
   - Live debug tracing: Switch `antigravityTether.logLevel` to `"debug"` (hot-switchable from the Control Panel without restart) to inspect per-request `/proc` PID or domain routing decisions.

### Troubleshooting

1. **Cold-start `agy` reload hint**:
   On the very first connection to a remote host, `agy` may launch before Machine-level `http.proxy` is written. If prompted, click **Reload Window** (or run `Developer: Reload Window`) once so `agy` picks up `http.proxy`. Subsequent sessions connect automatically without reloading.
2. **Local proxy unreachable**:
   Run `antigravityTether.runDiagnostics` to verify whether your local proxy (default `127.0.0.1:7890`) is reachable, or update host/port/protocol inline in the Control Panel or via `antigravityTether.configureLocalProxy`.
3. **Restricted `/proc` environments (`hidepid` / containers)**:
   When `/proc` process inspection is restricted, the daemon automatically switches to domain-whitelist fallback (`proxyDomains` / `directDomains`) and reports the active classifier mode in the Control Panel and diagnostics output.
4. **Symlinked `.gemini` directories (e.g. Docker persistent mounts)**:
   If `~/.gemini` is symlinked to a persistent volume (such as `~/.gemini -> /mnt/persist/.gemini`), the `/proc` classifier automatically canonicalizes paths via `realpath` so `agy` processes are recognized accurately without extra configuration.

---

## Development & Verification

Requires Node.js `>= 20` and pnpm:

```bash
# Install dependencies
pnpm install

# Typecheck all packages
pnpm run typecheck

# Lint packages, scripts, and tests
pnpm run lint

# Build production CJS bundles (esbuild)
pnpm run build

# Run test suite
pnpm run test

# Package and structurally validate both .vsix artifacts (output in dist/)
pnpm run package
```

---

## Acknowledgments & License

- Special thanks to [**`antigravity-ssh-proxy`**](https://github.com/search?q=antigravity-ssh-proxy) for the original inspiration.
- Licensed under the [MIT License](./LICENSE) (`Copyright (c) 2026 EricwanAR`).
