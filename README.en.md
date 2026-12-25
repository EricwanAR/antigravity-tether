# Antigravity Tether

**English** | [简体中文](./README.md)

**Antigravity Tether** is a pure TypeScript / Node.js reverse proxy tunnel extension suite for **Antigravity IDE (`>= 2.6.0`)** over Remote-SSH. Without ever touching `~/.ssh/config` or patching any IDE binaries, it bridges your local proxy to remote SSH development hosts so `agy` and IDE core services work reliably behind restricted networks—while keeping remote Agent terminal traffic direct at full server bandwidth by default.

---

## Core Guarantees & Architecture

- **100% Pure TypeScript / Node.js — Zero Native Binaries**
  - No `mgraftcp`, no `libdnsredir.so`, and no Go/C++ prebuilt binaries—eliminating cross-architecture (x86_64 / arm64) and glibc compatibility issues.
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
- **Linux `/proc` Process-Aware Routing & Zero-Restart Hot Toggle**
  - Inspects `/proc` on Linux to classify connecting process trees, with zero-restart hot toggling via `proxyAgentTerminal` (default `false`):
    - `agy` and IDE core traffic route through the reverse tunnel;
    - Agent terminal commands (`curl`, `pip`, `git`, `huggingface-cli`, etc.) stay direct at full server bandwidth;
    - Automatically falls back to domain-whitelist routing (`proxyDomains` / `directDomains`) in restricted `/proc` (`hidepid` / hardened container) environments.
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
|           ▲                                      |         |           ├─ /proc Process Classifier (or Domain Fallback)|
|           │                                      |         |           │   ├─ agy / IDE Core ──► Tunnel               |
|           └────────────── Single-TCP Binary Mux ◄══════════╪═══════════╡   └─ Agent Terminal ──► Direct (hot toggle)  |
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
antigravity --install-extension ./antigravity-tether-local-0.1.0.vsix

# 2. Install the remote extension on your SSH host (or from a connected remote terminal)
antigravity --install-extension ./antigravity-tether-remote-0.1.0.vsix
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
| `antigravityTether.proxyAgentTerminal` | `boolean` | `false` | Route Agent terminal commands through the tunnel. Hot-toggleable without restart; `false` keeps `curl`/`pip`/`git`/`huggingface-cli` direct. |
| `antigravityTether.remoteIdleTimeoutMinutes` | `number` | `15` | Minutes of idle time after all remote windows disconnect before the daemon exits. |
| `antigravityTether.bootQueueTimeoutMs` | `number` | `12000` | Maximum time (ms) the Boot Hold Queue buffers early requests while the tunnel connects. |
| `antigravityTether.autoConfigureHttpProxy` | `boolean` | `true` | Automatically manage Machine-level `http.proxy` and `NO_PROXY` bypass entries. |
| `antigravityTether.directDomains` | `string[]` | `[]` | Domains that always bypass the tunnel (supports `*.example.com` wildcards). |
| `antigravityTether.proxyDomains` | `string[]` | See below | Domains routed through the tunnel in domain-whitelist or `/proc`-fallback mode. |

**Default `proxyDomains`**:
`*.googleapis.com`, `*.google.com`, `*.googleusercontent.com`, `*.gstatic.com`, `antigravity.google`, `*.antigravity.google`, `open-vsx.org`, `*.open-vsx.org`, `googleapis.com`, `google.com`.

**Default `NO_PROXY` bypass entries**:
`localhost`, `127.0.0.1`, `::1`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16`, `*.local`.

---

## Commands, Status Bar & Troubleshooting

### Commands

| Command ID | Description |
| :--- | :--- |
| `antigravityTether.openPanel` | Open the Antigravity Tether control panel (tunnel state, RTT, traffic counters, classifier mode). |
| `antigravityTether.toggleProxyAgentTerminal` | **Zero-restart hot toggle** for routing Agent terminal commands through the tunnel vs. direct. |
| `antigravityTether.runDiagnostics` | Run built-in end-to-end diagnostics (IDE version check, local proxy probe, tunnel connectivity, `/proc` access, Machine `http.proxy`). |
| `antigravityTether.reconnect` | Force reconnect the reverse tunnel. |
| `antigravityTether.configureLocalProxy` | Interactive prompt to configure local proxy host, port, and protocol. |
| `antigravityTether.localStatus` | Open the local status panel to inspect local proxy probe results, tunnel status, and IDE version. |
| `antigravityTether.disableAndCleanup` | One-click disable: removes managed Machine `http.proxy` settings and shuts down the remote daemon cleanly. |

### Status Bar

The status bar item displays live tunnel connectivity, Leader/Standby role, and Agent terminal proxy state. Click it at any time to open the control panel.

### Troubleshooting

1. **Cold-start `agy` reload hint**:
   On the very first connection to a remote host, `agy` may launch before Machine-level `http.proxy` is written. If prompted, click **Reload Window** (or run `Developer: Reload Window`) once so `agy` picks up `http.proxy`. Subsequent sessions connect automatically without reloading.
2. **Local proxy unreachable**:
   Run `antigravityTether.runDiagnostics` to verify whether your local proxy (default `127.0.0.1:7890`) is reachable, or use `antigravityTether.configureLocalProxy` to update host/port/type.
3. **Restricted `/proc` environments (`hidepid` / containers)**:
   When `/proc` process inspection is restricted, the daemon automatically switches to domain-whitelist fallback (`proxyDomains` / `directDomains`) and reports the active classifier mode in the panel and diagnostics output.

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
