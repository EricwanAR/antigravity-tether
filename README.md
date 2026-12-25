# Antigravity Tether

[English](./README.en.md) | **简体中文**

**Antigravity Tether** 是面向 **Antigravity IDE（`>= 2.6.0`）Remote-SSH** 场景的纯 TypeScript / Node.js 反向代理隧道扩展套件。它在不修改 `~/.ssh/config`、不篡改任何 IDE 二进制文件的前提下，将本地代理安全、高速地桥接到远程开发主机，让远程 `agy` 语言服务器与 IDE 核心服务稳定联网，同时默认保持远程终端直连服务器原生带宽。

---

## 核心特性与设计保证

- **100% 纯 TypeScript / Node.js，零原生二进制依赖**
  - 不使用 `mgraftcp`、`libdnsredir.so` 或任何 Go/C++ 预编译二进制，彻底免去跨架构（x86_64 / arm64）与 glibc 兼容烦恼。
  - 基于 VS Code `asExternalUri` 单条 TCP 连接的自定义二进制多路复用协议（`ATTH` 16 字节帧头、512 KiB 流控窗口、完整 `FIN` 半关闭支持、25s/15s 心跳），实测吞吐可达 **~100 MB/s**。
  - 数据面完全隔离在独立 Node.js Worker 子进程中运行，对 Extension Host 事件循环的开销 **< 0.2 ms**。
- **绝不修改 `~/.ssh/config`**
  - 原生适配 Remote-SSH 的 **Recent Connections（最近连接）** 与 **Current Window（当前窗口）**，无需手动添加 `RemoteForward` 或特殊 Host 别名。
- **100% 合规（ToS Compliant），绝不入侵 IDE 运行时**
  - 绝不修改 `~/.gemini/bin/agy`、`agy.version.json`，不使用 `ptrace` 或 `LD_PRELOAD` 注入。
  - 完全基于 Antigravity IDE `>= 2.6.0` 原生支持的 Machine 级 `http.proxy`（默认 `http://127.0.0.1:17890`）工作。
- **极速冷启动与多窗口高可用**
  - `activationEvents: ["*"]` 尽早激活，采用 **0-await 同步端口绑定 + `SCM_RIGHTS` 文件描述符移交**，确保远程代理端口在启动瞬间即就绪。
  - 内置 **Boot Hold Queue（启动保持队列，默认 12 秒）**：在隧道握手完成前暂存早期请求而非直接报错，握手完成后无缝放行。
  - 独立守护进程支持 **15 分钟空闲自动退出**，并在多窗口并发场景下实现 **Leader / Standby 毫秒级故障切换**。
- **Linux `/proc` 进程级智能分流与零重启热切换**
  - 通过 Linux `/proc` 识别发起请求的客户端进程树，支持 `proxyAgentTerminal` **零重启热切换**（默认 `false`）：
    - `agy` 与 IDE 核心服务流量默认走加密多路复用隧道；
    - Agent 终端中的 `curl`、`pip`、`git`、`huggingface-cli` 等命令默认直连，跑满远程服务器原生带宽；
    - 在受限容器或 `hidepid` 环境中，自动平滑降级为域名白名单模式（`proxyDomains` / `directDomains`）。
- **固定隧道端口与多服务器映射适配**
  - 远程隧道默认固定监听 `tunnelPort: 17891`（不使用随机端口），自动写入 `remote.portsAttributes`（标签 `"Antigravity Tether Tunnel"`，`onAutoForward: "silent"`），避免端口转发弹窗打扰，并自动解析多服务器同时连接时的本地映射 URI。

---

## 架构概览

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

## 安装指南

> **前置要求**：Antigravity IDE `>= 2.6.0`，本地已运行可用的 HTTP 或 SOCKS5 代理（默认 `127.0.0.1:7890`）。

| 安装方式 | 状态 | 适用场景与说明 |
| :--- | :--- | :--- |
| **离线双 `.vsix` 安装** | **当前推荐** | 从 [GitHub Releases](../../releases) 下载两个 `.vsix` 包，分别安装到本地端与远程 SSH 主机端。 |
| **Open VSX 扩展包（Extension Pack）** | **规划中** | 发布至 Open VSX 后，将提供一键安装 Extension Pack，自动同时部署本地端与远程端扩展。 |

### 方式一：离线双 `.vsix` 安装（当前）

从 Release 页面获取以下两个文件：
1. `antigravity-tether-local-<version>.vsix` — 安装在**本地 Antigravity IDE**
2. `antigravity-tether-remote-<version>.vsix` — 安装在**远程 SSH 主机**

#### 通过命令行安装

```bash
# 1. 在本地终端安装本地端扩展
antigravity --install-extension ./antigravity-tether-local-0.1.0.vsix

# 2. 在远程 SSH 主机（或连接到远程后的终端）安装远程端扩展
antigravity --install-extension ./antigravity-tether-remote-0.1.0.vsix
```

#### 通过图形界面安装

1. 在本地窗口打开 **Extensions** 面板，点击右上角 `...` -> **Install from VSIX...**，选择 `antigravity-tether-local-<version>.vsix`。
2. 连接到目标 Remote-SSH 主机后，再次打开 **Extensions** -> `...` -> **Install from VSIX...**，选择远程主机上的 `antigravity-tether-remote-<version>.vsix`（或在本地右键安装至 SSH 目标主机）。

### 方式二：Open VSX Extension Pack（规划中）

待扩展正式发布至 Open VSX 后，只需搜索并安装 `Antigravity Tether Extension Pack`，即可一键完成本地端与远程端的自动联动安装。

---

## 配置参考

所有配置均位于 `antigravityTether.*` 命名空间下：

### 本地端配置（Local / User Settings）

| 配置项 | 类型 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `antigravityTether.localProxyHost` | `string` | `"127.0.0.1"` | 本地代理监听地址。 |
| `antigravityTether.localProxyPort` | `number` | `7890` | 本地代理监听端口。 |
| `antigravityTether.localProxyType` | `"http" \| "socks5"` | `"http"` | 本地代理协议类型（支持 HTTP CONNECT 与 SOCKS5）。 |

### 远程端配置（Remote / Machine Settings）

| 配置项 | 类型 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `antigravityTether.remoteProxyPort` | `number` | `17890` | 远程主机本地 HTTP 代理监听端口（同时写入 Machine 级 `http.proxy`）。 |
| `antigravityTether.tunnelPort` | `number` | `17891` | 远程固定反向隧道端口，自动配置为静默转发（`"Antigravity Tether Tunnel"`）。 |
| `antigravityTether.proxyAgentTerminal` | `boolean` | `false` | 是否将 Agent 终端命令流量走代理；支持零重启热切换。设为 `false` 时 `curl`/`pip`/`git` 等命令保持直连。 |
| `antigravityTether.remoteIdleTimeoutMinutes` | `number` | `15` | 所有远程窗口关闭后，守护进程在空闲多少分钟后自动退出。 |
| `antigravityTether.bootQueueTimeoutMs` | `number` | `12000` | 启动保持队列（Boot Hold Queue）最大等待毫秒数，用于平滑衔接冷启动期间的早期请求。 |
| `antigravityTether.autoConfigureHttpProxy` | `boolean` | `true` | 是否自动管理远程 Machine 级 `http.proxy` 与 `NO_PROXY` 绕过列表。 |
| `antigravityTether.directDomains` | `string[]` | `[]` | 强制直连域名列表（支持 `*.example.com` 通配符），优先级高于代理规则。 |
| `antigravityTether.proxyDomains` | `string[]` | 见下方默认列表 | 域名白名单模式（及受限 `/proc` 降级模式）下强制走隧道的域名列表。 |

**默认 `proxyDomains`**：
`*.googleapis.com`、`*.google.com`、`*.googleusercontent.com`、`*.gstatic.com`、`antigravity.google`、`*.antigravity.google`、`open-vsx.org`、`*.open-vsx.org`、`googleapis.com`、`google.com`。

**默认直连绕过列表（`NO_PROXY`）**：
`localhost`、`127.0.0.1`、`::1`、`10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`、`169.254.0.0/16`、`*.local`。

---

## 命令、状态栏与故障排查

### 可用命令（Command Palette）

| 命令 ID | 用途 |
| :--- | :--- |
| `antigravityTether.openPanel` | 打开 Antigravity Tether 控制面板，查看隧道状态、实时 RTT、分流统计与分类模式。 |
| `antigravityTether.toggleProxyAgentTerminal` | **零重启热切换** Agent 终端代理开关（直连 / 走隧道即时生效）。 |
| `antigravityTether.runDiagnostics` | 运行端到端自检（IDE 版本、本地代理探测、隧道连通性、`/proc` 权限与 Machine `http.proxy` 配置）。 |
| `antigravityTether.reconnect` | 手动重连反向隧道。 |
| `antigravityTether.configureLocalProxy` | 通过交互式向导快速配置本地代理地址、端口与协议类型。 |
| `antigravityTether.localStatus` | 打开本地端状态面板，查看本地代理探测结果、隧道连接与 IDE 版本信息。 |
| `antigravityTether.disableAndCleanup` | 一键停用代理、恢复并清理 Machine 级 `http.proxy` 设置并关闭远程守护进程。 |

### 状态栏

底部状态栏实时显示隧道连接状态、当前角色（Leader / Standby）以及 Agent 终端代理开关状态；点击状态栏即可打开控制面板。

### 常见排查

1. **首次安装后 `agy` 仍未走代理（冷启动提示）**：
   如果首次连接远程主机时 `agy` 进程在 Machine 级 `http.proxy` 写入之前就已启动，扩展会提示重载窗口。点击提示中的 **Reload Window**（或执行 `Developer: Reload Window`）即可让 `agy` 读取新代理配置；此后重新打开该主机无需再次重载。
2. **本地代理无法连通**：
   执行 `antigravityTether.runDiagnostics` 检查本地代理端口（默认 `127.0.0.1:7890`）是否可达，或运行 `antigravityTether.configureLocalProxy` 更新为你的本地代理端口与协议（HTTP / SOCKS5）。
3. **受限容器环境中 `/proc` 不可读**：
   若远程容器启用了 `hidepid` 导致无法读取其他进程信息，守护进程会自动降级为域名白名单模式（`proxyDomains` / `directDomains`），并在控制面板与诊断报告中明确标示，不影响 IDE 核心联网。

---

## 开发与验证

需要 Node.js `>= 20` 与 pnpm：

```bash
# 安装依赖
pnpm install

# 类型检查
pnpm run typecheck

# 代码规范检查
pnpm run lint

# 构建本地与远程扩展生产包（esbuild CJS）
pnpm run build

# 运行自动化测试套件
pnpm run test

# 打包并自动校验双 .vsix 产物结构（输出至 dist/）
pnpm run package
```

---

## 致谢与许可证

- 特别感谢 [**`antigravity-ssh-proxy`**](https://github.com/search?q=antigravity-ssh-proxy) 项目带来的架构启发与宝贵思路。
- 本项目基于 [MIT License](./LICENSE) 开源（`Copyright (c) 2026 EricwanAR`）。
