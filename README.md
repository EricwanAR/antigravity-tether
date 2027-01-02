<p align="center">
  <img src="./assets/banner.png" alt="Antigravity Tether" width="820" />
</p>

<h1 align="center">Antigravity Tether</h1>

<p align="center">
  为 <strong>Antigravity IDE (≥ 2.6.0) Remote-SSH</strong> 与 <strong>VS Code Remote-SSH + Google Antigravity (<code>google.google-antigravity</code>)</strong> 打造的轻量级反向代理隧道扩展套件
</p>

<p align="center">
  <a href="./README.en.md">English</a> · <strong>简体中文</strong> ·
  <a href="./LICENSE">MIT License</a> ·
  <a href="../../releases">Releases</a>
</p>

---

在 Remote-SSH 远程开发时（无论是 Antigravity IDE 还是安装了 `google.google-antigravity` 扩展的 VS Code），远程主机往往无法直连 Google / Antigravity 服务。**Antigravity Tether** 通过 IDE 原生端口转发通道将你本机的 HTTP / SOCKS5 代理或本机网络栈（TUN / VPN / 直连）安全桥接到远程开发机，让 `agy` 与核心服务开箱即用，同时默认保留远程终端的原生服务器直连带宽。

## 为什么用它

- **不改 `~/.ssh/config`，无需常驻本地窗口**：区别于 `antigravity-ssh-proxy`，不需要专门保持一个本地会话窗口常开，Recent Connections 和 Current Window 直接可用。
- **不修改 `agy`，原生机制接入**：完全基于 Antigravity IDE `>= 2.6.0` 与 VS Code Remote-SSH 原生支持的 Machine 级 `http.proxy`，不篡改任何 IDE 二进制或版本文件。
- **纯 Node.js，零二进制依赖**：不包含任何预编译二进制或原生扩展，Linux `x86_64` / `ARM64` / Docker 容器通用，无需担心 glibc 兼容问题。
- **默认只代理 `agy`，终端跑满原生带宽**：在 Linux 下自动按进程分流，默认放行 `curl`、`pip`、`git`、`huggingface-cli` 等远程直连；需要时可在状态栏一键热切换「代理 Agent 执行的命令」或「域名模式」，无需重启。
- **多窗口热备、空闲自动释放、一键无痕清理**：同一远程主机打开多个窗口时自动热备接管；所有窗口关闭后空闲 15 分钟自动退出；一键停用可无损还原用户原有代理配置。

---

## 快速开始

> **前置条件**：Antigravity IDE `>= 2.6.0`（或 VS Code Remote-SSH + `Google Antigravity` / `google.google-antigravity` 扩展），本机已运行可用的 HTTP / SOCKS5 代理（默认 `127.0.0.1:7890`），或本机处于 TUN 代理 / VPN / 可直连 Google 与 Antigravity 的网络环境（可在面板中切换为 `直连 / TUN` 模式）。

### 通过扩展市场安装 Extension Pack（推荐）

在 **Extensions（扩展）** 面板中搜索 **`Antigravity Tether`**（`ericwanar.antigravity-tether`，已上线 VS Code Marketplace，Open VSX 即将同步）并安装扩展包：

- **在 Remote-SSH 远程窗口中安装**：一键自动同时安装 **`Antigravity Tether (Local)`**（本机端）与 **`Antigravity Tether (Remote)`**（远端）。
- **若先在本地窗口安装了扩展包**：连接到 Remote-SSH 远程主机后，在扩展面板中找到 **`Antigravity Tether`** 并点击 **Install in SSH** 即可。

### 离线 VSIX 手动安装

从 [GitHub Releases](../../releases) 下载对应版本的两个 `.vsix` 包并保存在**本机**，无需手动上传到远程服务器：

- `antigravity-tether-local-<version>.vsix` — 安装在**本地 IDE**
- `antigravity-tether-remote-<version>.vsix` — 安装在**远程 SSH 主机**

1. 在本地窗口打开 **Extensions** 面板 → 点击右上角 `...` → **Install from VSIX...**，选择 `antigravity-tether-local-<version>.vsix`。
2. 连接到 Remote-SSH 远程主机后，再次打开 **Extensions** 面板 → `...` → **Install from VSIX...**，在文件选择框中选择本机的 `antigravity-tether-remote-<version>.vsix`（如默认显示远程目录，点击 **Show Local** 切换回本机目录即可）。

### 开始使用

- 若本机代理不是默认的 `http://127.0.0.1:7890`，或本机使用 TUN / VPN / 可直连外网，点击左下角 `Agy Tether:` 打开控制面板，在线切换为 HTTP / SOCKS5 或 `直连 / TUN` 模式即可。
- 首次冷启动如果提示 `agy` 早于代理启动，按提示点一次 **Reload Window** 即可；后续重连该主机无需再重载。

---

## 日常使用

左下角状态栏会以 **`Agy Tether:`** 前缀实时显示当前状态（如 `Agy Tether: agy`、`Agy Tether: all`、`Agy Tether: domain`、`Agy Tether: standby`、`Agy Tether: local proxy down`）：

- **左键单击**：打开 **Antigravity Tether 控制面板**，可查看实时分流流量、运行端到端诊断、在线修改本地代理与远端设置、切换分流模式和日志级别。
- **鼠标悬停**：弹出快捷菜单，可一键切换代理开关、切换分流模式、手动重连、查看日志、打开设置或停用清理。

---

## 常用配置

大部分常用选项都可以直接在控制面板内调整，也可以在 IDE 设置（`antigravityTether.*`）中配置：

| 配置项 | 作用域 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `antigravityTether.localProxyHost` | Local | `"127.0.0.1"` | 本地代理监听地址（`localProxyType` 为 `direct` 时忽略） |
| `antigravityTether.localProxyPort` | Local | `7890` | 本地代理监听端口（`localProxyType` 为 `direct` 时忽略） |
| `antigravityTether.localProxyType` | Local | `"http"` | 本地出口模式：`http` / `socks5` / `direct`（直连本机系统网络栈，适用于 TUN / VPN / 本机可直连） |
| `antigravityTether.routingMode` | Remote | `"auto"` | 分流模式：`auto` 优先按 Linux `/proc` 识别进程（受限环境自动降级为域名模式）；`domain` 手动纯域名分流 |
| `antigravityTether.proxyAgentTerminal` | Remote | `false` | `/proc` 模式下控制是否「代理 Agent 执行的命令」；域名模式下作为「全局代理」开关（即时生效） |
| `antigravityTether.remoteProxyPort` | Remote | `17890` | 远端本地代理监听端口（自动写入 Machine 级 `http.proxy`） |
| `antigravityTether.tunnelPort` | Remote | `17891` | 远端固定反向隧道端口（自动静默转发） |
| `antigravityTether.autoConfigureHttpProxy` | Remote | `true` | 是否自动管理远端 Machine 级 `http.proxy` 与 `http.noProxy` |

<details>
<summary><strong>更多配置项与默认域名 / 直连规则</strong></summary>

| 配置项 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `antigravityTether.logLevel` | `"info"` | 远端守护进程日志级别（`debug` / `info` / `warn` / `error`），设为 `debug` 可记录单条分流决策 |
| `antigravityTether.remoteIdleTimeoutMinutes` | `15` | 所有远端窗口关闭后，守护进程空闲多久自动退出（分钟） |
| `antigravityTether.bootQueueTimeoutMs` | `12000` | 启动期间在隧道就绪前暂存早期请求的最大等待时间（毫秒） |
| `antigravityTether.directDomains` | `[]` | 强制直连域名（支持 `*.example.com`），优先级高于代理规则 |
| `antigravityTether.proxyDomains` | 12 项默认域名 | 域名模式（手动或降级）下走隧道的域名列表 |

- **默认 `proxyDomains`（12 项）**：`*.googleapis.com`、`*.google.com`、`*.googleusercontent.com`、`*.gstatic.com`、`antigravity.google`、`*.antigravity.google`、`*.gvt1.com`、`*.gvt2.com`、`*.pki.goog`、`googleapis.com`、`google.com`、`antigravity-cli-auto-updater-974169037036.us-central1.run.app`。如需经隧道访问 Open VSX，可自行将 `open-vsx.org`、`*.open-vsx.org` 加入此列表。
- **默认直连绕过（`NO_PROXY`）**：`localhost`、`127.0.0.1`、`::1`、`10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`、`169.254.0.0/16`、`*.local`。

</details>

<details>
<summary><strong>全部命令列表（Command Palette）</strong></summary>

| 命令 ID | 说明 |
| :--- | :--- |
| `antigravityTether.openPanel` | 打开控制面板 |
| `antigravityTether.toggleProxyAgentTerminal` | 切换「代理 Agent 执行的命令」/「全局代理」 |
| `antigravityTether.toggleRoutingMode` | 在「自动（优先 `/proc`）」与「域名模式」间切换 |
| `antigravityTether.runDiagnostics` | 运行端到端诊断 |
| `antigravityTether.reconnect` | 手动重连反向隧道 |
| `antigravityTether.configureLocalProxy` | 配置本地代理地址、端口与协议 |
| `antigravityTether.localStatus` | 查看本地端状态面板 |
| `antigravityTether.showRemoteLogs` | 打开远端日志输出频道 |
| `antigravityTether.showLocalLogs` | 打开本地日志输出频道 |
| `antigravityTether.openSettings` | 打开 IDE 设置并筛选 `antigravityTether` |
| `antigravityTether.disableAndCleanup` | 停用代理、还原受管设置并关闭远端守护进程 |

</details>

<details>
<summary><strong>工作原理概览</strong></summary>

```mermaid
flowchart LR
  subgraph Local["本地机器 (Local)"]
    IDE["Local Antigravity IDE / VS Code"] --> LExt["tether-local (UI / 状态栏)"]
    LExt --> LWorker["local-tunnel-worker (独立进程)"]
    LWorker -->|"HTTP / SOCKS5 / Direct (OS 网络栈)"| LProxy["本地代理 或 本机 TUN / 直连出口"]
  end

  subgraph Remote["远程 SSH 主机 (Linux)"]
    RServer["Remote Server (http.proxy = 127.0.0.1:17890)"] --> RExt["tether-remote (Leader / Standby)"]
    RExt -->|"0700 UDS 控制面"| RDaemon["remote-proxy-worker (后台守护进程)"]
    RDaemon --> Cls{"/proc 进程分流 或 域名模式"}
    Cls -->|"agy / IDE 核心"| Tunnel["反向隧道监听 (:17891, silent)"]
    Cls -->|"Agent 命令 (默认直连, 可热切)"| Direct["远端原生直连出口"]
  end

  Tunnel <==>|"单 TCP 二进制多路复用 (asExternalUri)"| LWorker
```

数据面全部运行在独立的本地与远端 Node.js 子进程中，通过单条复用的二进制 TCP 反向隧道转发，不占用 Extension Host 主线程。

</details>

<details>
<summary><strong>日志与常见问题排查</strong></summary>

- **查看日志**：在 Output 面板分别查看 `Antigravity Tether (Remote)` 与 `Antigravity Tether (Local)`；远端守护进程同时将轮转日志（单文件上限 2 MiB）写入 `/tmp/antigravity-tether-<uid>/daemon-<proxyPort>.log`。
- **本地代理不可达**：点击控制面板「运行诊断」检查本机代理端口（默认 `7890`）与协议类型（HTTP / SOCKS5）；若本机使用 TUN / VPN 或本身可直连，可直接切换为 `直连 / TUN`（`direct`）模式。
- **Docker 软链接 `.gemini` 或受限容器**：软链接挂载的 `~/.gemini` 会自动解析真实路径识别 `agy`；若容器启用了 `hidepid` 限制读取 `/proc`，守护进程会自动降级为域名模式并在面板标示。
- **VS Code 代理作用域冲突与 `http.proxySupport`**：若远端窗口开启了 `http.useLocalProxyConfiguration` 且同时启用了 `autoConfigureHttpProxy`，写入 `http.proxy` 会覆盖本机 IDE 设置——此时扩展会自动安全暂停（状态栏与面板会提示冲突），并在控制面板与弹窗中提供一键关闭 `http.useLocalProxyConfiguration` 的按钮；此外，请勿将 `http.proxySupport` 设为 `"off"`，否则 VS Code 与 `google.google-antigravity` 不会继承代理设置（可在「运行诊断」中查看检查结果）。

</details>

<details>
<summary><strong>本地开发与构建</strong></summary>

需要 Node.js `>= 22` 与 `pnpm`（架构约束与维护规范见 [AGENTS.md](./AGENTS.md)）：

```bash
pnpm install
pnpm run typecheck
pnpm run lint
pnpm run build
pnpm run test
pnpm run package   # 生成并校验全部 3 个 .vsix 包（local、remote 与 Extension Pack）至 dist/
```

</details>

---

## 致谢与免责声明

- **致谢**：特别感谢 [**`antigravity-ssh-proxy`**](https://github.com/dinobot22/antigravity-ssh-proxy) 项目带来的宝贵思路与灵感启发。
- **免责声明**：本项目为独立的开源社区项目，与 Google LLC 或 Antigravity 官方无任何隶属、关联、赞助或背书关系。“Google”、“Antigravity” 及 “agy” 均为 Google LLC 或其关联方的商标或产品名称，在本项目中仅用于说明兼容性。
- **许可证**：基于 [MIT License](./LICENSE) 开源（`Copyright (c) 2026 EricwanAR`）。
