<p align="center">
  <img src="./assets/banner.png" alt="Antigravity Tether" width="820" />
</p>

<h1 align="center">Antigravity Tether</h1>

<p align="center">
  Lightweight reverse proxy tunnel extension suite for <strong>Antigravity IDE (≥ 2.6.0) Remote-SSH</strong> and <strong>VS Code Remote-SSH + Google Antigravity (<code>google.google-antigravity</code>)</strong>
</p>

<p align="center">
  <strong>English</strong> · <a href="./README.md">简体中文</a> ·
  <a href="./LICENSE">MIT License</a> ·
  <a href="../../releases">Releases</a>
</p>

---

When developing over Remote-SSH (using either Antigravity IDE or VS Code with the `google.google-antigravity` extension) on hosts without direct access to Google or Antigravity services, **Antigravity Tether** bridges your local HTTP / SOCKS5 proxy or local OS network stack (TUN / VPN / direct network) into the remote host over the IDE's native port-forwarding channel. It keeps `agy` and core services connected out of the box while letting remote terminal commands use full native server bandwidth by default.

## Why Antigravity Tether

- **Zero `~/.ssh/config` edits, no persistent local window required**: Unlike `antigravity-ssh-proxy`, you do not need to keep a dedicated local session window open — works directly with Recent Connections and Current Window.
- **No `agy` tampering, native integration**: Relies solely on native Machine-level `http.proxy` support in Antigravity IDE `>= 2.6.0` and VS Code Remote-SSH without touching any IDE binary or version file.
- **Pure Node.js, zero native binaries**: No compiled binaries or native addons — works cleanly across Linux `x86_64`, `ARM64`, and Docker containers without glibc headaches.
- **Process-aware routing with zero-restart hot toggle**: On Linux, routes `agy` and core IDE processes through the tunnel while keeping `curl`, `pip`, `git`, and `huggingface-cli` direct by default. Toggle **Proxy Agent Commands** or switch to **Domain Mode** live from the status bar without reloading.
- **Multi-window failover, idle auto-exit & clean restore**: Multiple windows on the same host share one daemon with automatic failover, exit automatically after 15 minutes idle, and cleanly restore your original proxy settings when disabled.

---

## Quick Start

> **Prerequisites**: Antigravity IDE `>= 2.6.0` (or VS Code Remote-SSH with the `Google Antigravity` / `google.google-antigravity` extension), and either a running local HTTP / SOCKS5 proxy (default `127.0.0.1:7890`) or a local machine with TUN / VPN / direct access to Google and Antigravity services (switchable to `Direct / TUN` mode in the Control Panel).

### Marketplace Extension Pack (Recommended)

Search for **`Antigravity Tether`** (`ericwanar.antigravity-tether`) in the **Extensions** view (available on VS Code Marketplace; Open VSX synced shortly) and install the Extension Pack:

- **Installing in a Remote-SSH window**: Installs both **`Antigravity Tether (Local)`** and **`Antigravity Tether (Remote)`** automatically in one click.
- **If installed in a local window first**: After connecting to your Remote-SSH host, find **`Antigravity Tether`** in the **Extensions** view and click **Install in SSH**.

<!-- marketplace:omit-start -->
### Offline VSIX Installation

Download both `.vsix` archives from [GitHub Releases](../../releases) and keep them on your **local machine** — no manual `scp` to the remote host is needed:

- `antigravity-tether-local-<version>.vsix` — install on your **local IDE**
- `antigravity-tether-remote-<version>.vsix` — install on the **remote SSH host**

1. In a local window, open the **Extensions** view → click `...` in the top-right → **Install from VSIX...** → select `antigravity-tether-local-<version>.vsix`.
2. Connect to your Remote-SSH host, open **Extensions** → `...` → **Install from VSIX...**, and select your local `antigravity-tether-remote-<version>.vsix` (if the picker opens on the remote filesystem, click **Show Local** first).
<!-- marketplace:omit-end -->

### Start using it

- If your local proxy is not at `http://127.0.0.1:7890`, or if your local machine uses TUN / VPN / direct internet access, click `Agy Tether:` in the bottom-left status bar to switch between `HTTP`, `SOCKS5`, and `Direct / TUN` inline.
- On the very first cold start, if a notification mentions that `agy` started before the proxy was ready, click **Reload Window** once; subsequent connections to that host work without reloading.

---

## Everyday Usage

The bottom-left status bar displays live state with the **`Agy Tether:`** prefix (e.g. `Agy Tether: agy`, `Agy Tether: all`, `Agy Tether: domain`, `Agy Tether: standby`, `Agy Tether: local proxy down`):

- **Left-click**: Opens the **Antigravity Tether Control Panel** with live traffic stats, end-to-end diagnostics, inline local/remote configuration, routing mode switcher, and log level controls.
- **Hover**: Shows a compact anchored menu to toggle proxy mode, switch routing mode, reconnect, open logs/settings, or disable and clean up.

---

## Common Settings

Most settings can be changed directly in the Control Panel or under `antigravityTether.*`:

| Setting | Scope | Default | Description |
| :--- | :--- | :--- | :--- |
| `antigravityTether.localProxyHost` | Local | `"127.0.0.1"` | Local upstream proxy host (ignored when `localProxyType` is `direct`) |
| `antigravityTether.localProxyPort` | Local | `7890` | Local upstream proxy port (ignored when `localProxyType` is `direct`) |
| `antigravityTether.localProxyType` | Local | `"http"` | Local outbound mode (`http` / `socks5` / `direct` for local OS network stack / TUN / VPN) |
| `antigravityTether.routingMode` | Remote | `"auto"` | `auto` prefers Linux `/proc` process detection (auto-falls back to domain rules); `domain` routes strictly by domain lists |
| `antigravityTether.proxyAgentTerminal` | Remote | `false` | In `/proc` mode, toggles **Proxy Agent Commands**; in Domain Mode, acts as **Global Proxy** (instant effect) |
| `antigravityTether.remoteProxyPort` | Remote | `17890` | Remote local proxy port (configured as Machine `http.proxy`) |
| `antigravityTether.tunnelPort` | Remote | `17891` | Fixed remote reverse-tunnel port (auto-forwarded silently) |
| `antigravityTether.autoConfigureHttpProxy` | Remote | `true` | Automatically manage Machine `http.proxy` and `http.noProxy` |

<details>
<summary><strong>Advanced Settings & Default Rules</strong></summary>

| Setting | Default | Description |
| :--- | :--- | :--- |
| `antigravityTether.logLevel` | `"info"` | Remote daemon log level (`debug` / `info` / `warn` / `error`); `debug` logs per-connection routing decisions |
| `antigravityTether.remoteIdleTimeoutMinutes` | `15` | Idle minutes after all remote windows close before the daemon exits |
| `antigravityTether.bootQueueTimeoutMs` | `12000` | Max milliseconds to hold early startup requests while the tunnel connects |
| `antigravityTether.directDomains` | `[]` | Always-direct domain rules (`*.example.com`), highest priority |
| `antigravityTether.proxyDomains` | 12 defaults | Tunnel domain allowlist used in manual or fallback Domain Mode |

- **Default `proxyDomains` (12 entries)**: `*.googleapis.com`, `*.google.com`, `*.googleusercontent.com`, `*.gstatic.com`, `antigravity.google`, `*.antigravity.google`, `*.gvt1.com`, `*.gvt2.com`, `*.pki.goog`, `googleapis.com`, `google.com`, `antigravity-cli-auto-updater-974169037036.us-central1.run.app`. Add `open-vsx.org` / `*.open-vsx.org` manually if your network requires tunneling Open VSX.
- **Default `NO_PROXY` bypass**: `localhost`, `127.0.0.1`, `::1`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16`, `*.local`.

</details>

<details>
<summary><strong>All Commands (Command Palette)</strong></summary>

| Command ID | Description |
| :--- | :--- |
| `antigravityTether.openPanel` | Open the Control Panel |
| `antigravityTether.toggleProxyAgentTerminal` | Toggle Proxy Agent Commands / Global Proxy |
| `antigravityTether.toggleRoutingMode` | Switch between Auto (`/proc`) and Domain Mode |
| `antigravityTether.runDiagnostics` | Run end-to-end diagnostics |
| `antigravityTether.reconnect` | Reconnect the reverse tunnel |
| `antigravityTether.configureLocalProxy` | Configure local proxy host, port, and protocol |
| `antigravityTether.localStatus` | Open local status panel |
| `antigravityTether.showRemoteLogs` | Open Remote output log channel |
| `antigravityTether.showLocalLogs` | Open Local output log channel |
| `antigravityTether.openSettings` | Open IDE Settings filtered to `antigravityTether` |
| `antigravityTether.disableAndCleanup` | Stop daemon, restore managed proxy settings, and disconnect |

</details>

<details>
<summary><strong>How It Works</strong></summary>

```mermaid
flowchart LR
  subgraph Local["Local Machine"]
    IDE["Local Antigravity IDE / VS Code"] --> LExt["tether-local (UI / Status Bar)"]
    LExt --> LWorker["local-tunnel-worker (Subprocess)"]
    LWorker -->|"HTTP / SOCKS5 / Direct (OS Stack)"| LProxy["Local Proxy or Local TUN / Direct Egress"]
  end

  subgraph Remote["Remote SSH Host (Linux)"]
    RServer["Remote Server (http.proxy = 127.0.0.1:17890)"] --> RExt["tether-remote (Leader / Standby)"]
    RExt -->|"0700 UDS Control Plane"| RDaemon["remote-proxy-worker (Detached Daemon)"]
    RDaemon --> Cls{"/proc Classifier or Domain Mode"}
    Cls -->|"agy / IDE Core"| Tunnel["Reverse Tunnel (:17891, silent)"]
    Cls -->|"Agent Cmds (Direct by default, hot toggle)"| Direct["Direct Remote Egress"]
  end

  Tunnel <==>|"Single-TCP Binary Mux (asExternalUri)"| LWorker
```

All proxy data-plane traffic runs inside isolated Node.js worker subprocesses over a single multiplexed binary TCP reverse tunnel, keeping the Extension Host responsive.

</details>

<details>
<summary><strong>Logs & Troubleshooting</strong></summary>

- **Logs**: Open `Antigravity Tether (Remote)` or `Antigravity Tether (Local)` in the Output panel. The remote daemon also writes rotating logs (2 MiB cap) to `/tmp/antigravity-tether-<uid>/daemon-<proxyPort>.log`.
- **Local proxy unreachable**: Run **Diagnostics** from the Control Panel to verify your local proxy port (default `7890`) and protocol (`http` / `socks5`), or switch to `Direct / TUN` (`direct`) mode if your local machine uses TUN / VPN / direct access.
- **Symlinked `.gemini` or restricted containers**: Symlinked `~/.gemini` mounts are resolved automatically via `realpath`. If `/proc` is restricted (e.g. `hidepid`), the daemon automatically falls back to Domain Mode and indicates this in the panel.
- **VS Code proxy scope conflict & `http.proxySupport`**: If `http.useLocalProxyConfiguration` is `true` in a remote window while `autoConfigureHttpProxy` is enabled, writing `http.proxy` would overwrite your local IDE settings — Antigravity Tether safely pauses (showing the conflict in the status bar and Control Panel) and offers a one-click button to disable `http.useLocalProxyConfiguration`. Also avoid setting `http.proxySupport` to `"off"`, as that prevents VS Code and `google.google-antigravity` from propagating proxy settings (flagged by **Run Diagnostics**).

</details>

<details>
<summary><strong>Development & Packaging</strong></summary>

Requires Node.js `>= 22` and `pnpm` (see [AGENTS.md](./AGENTS.md) for architectural constraints and contributor guidelines):

```bash
pnpm install
pnpm run typecheck
pnpm run lint
pnpm run build
pnpm run test
pnpm run package   # Build & validate all 3 .vsix packages (local, remote, and Extension Pack) into dist/
```

</details>

---

## Acknowledgements, Disclaimer & License

- **Acknowledgements**: Inspired by [**`antigravity-ssh-proxy`**](https://github.com/dinobot22/antigravity-ssh-proxy) and its pioneering work on Remote-SSH proxying.
- **Disclaimer**: Antigravity Tether is an independent, unofficial open-source community project and is not affiliated with, sponsored by, or endorsed by Google LLC or the Antigravity team. "Google", "Antigravity", and "agy" are trademarks or product names of Google LLC or its affiliates, used here solely to describe compatibility.
- **License**: Released under the [MIT License](./LICENSE) (`Copyright (c) 2026 EricwanAR`).
