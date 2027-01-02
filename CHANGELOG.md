# Changelog

All notable changes to **Antigravity Tether** are documented in this file.

## [Unreleased]

## [0.4.1] - 2027-01-02

### Highlights / 更新亮点

- **One-Click Extension Pack (`ericwanar.antigravity-tether`)**:
  - Introduced the **Antigravity Tether** Extension Pack bundling both `Antigravity Tether (Local)` and `Antigravity Tether (Remote)` so installing in a Remote-SSH window sets up both sides in one click.
- **VS Code Marketplace & Open VSX Distribution**:
  - Added official VS Code Marketplace release support along with Open VSX publishing support, including complete extension metadata (`homepage`, `bugs`, and search `keywords`) for easier discovery.
  - Streamlined the marketplace listing with an embedded changelog directly in the extension details view.

### 中文摘要

- **新增一键安装扩展包（`ericwanar.antigravity-tether`）**：
  - 推出 **Antigravity Tether** Extension Pack，统一打包 `Antigravity Tether (Local)` 与 `Antigravity Tether (Remote)`，在 Remote-SSH 窗口中安装即可一键部署本机端与远端扩展。
- **支持 VS Code Marketplace 与 Open VSX 发布**：
  - 正式支持 VS Code Marketplace 发布并同步支持 Open VSX 发布，补充了主页、问题反馈地址与搜索关键词元数据，便于在扩展市场中直接检索。
  - 优化扩展市场详情页展示，并在扩展详情页内嵌更新日志（Changelog）。

## [0.4.0] - 2027-01-01

### Highlights / 更新亮点

- **VS Code Remote-SSH + `google.google-antigravity` Support**:
  - Automatically detects non-Antigravity host IDEs (such as VS Code) from `product.json` and skips the Antigravity IDE `>= 2.6.0` minimum-version warning while displaying the actual host IDE name and version.
  - Added a safety fuse for `http.useLocalProxyConfiguration: true` when `autoConfigureHttpProxy` is enabled: pauses before binding the proxy port or writing `http.proxy` (preventing accidental edits to local IDE settings), surfaces a warning status bar / Control Panel banner / diagnostics check, and provides a one-click action to disable `http.useLocalProxyConfiguration` and resume.
  - Added `antigravity-cli-auto-updater-974169037036.us-central1.run.app` to `DEFAULT_PROXY_DOMAINS` (now 12 domains) so `google.google-antigravity` CLI auto-updates work smoothly in Domain Mode.
  - Stripped inherited proxy environment variables (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY`, etc.) when spawning the remote daemon to avoid self-proxy loops.
  - Added diagnostic warning when `http.proxySupport` is set to `"off"`.
- **Direct OS Network Outbound Mode (`direct`)**:
  - Added `direct` option to `antigravityTether.localProxyType` (alongside `http` and `socks5`) so users on local TUN proxies, VPNs, or direct-access networks can bridge traffic through the local OS network stack without configuring a local proxy port.

### 中文摘要

- **新增 VS Code Remote-SSH + `google.google-antigravity` 支持**：
  - 自动从 `product.json` 识别非 Antigravity IDE 宿主（如 VS Code），跳过 Antigravity `>= 2.6.0` 最低版本提示，并在本地面板中显示实际宿主 IDE 名称与版本。
  - 新增 `http.useLocalProxyConfiguration` 作用域冲突保险丝：开启 `autoConfigureHttpProxy` 且检测到该项为 `true` 时主动暂停绑定端口与写入 `http.proxy`（避免误改本地 IDE 设置），在状态栏、控制面板、诊断页给出明确提示，并提供一键关闭并恢复按钮。
  - 默认代理域名列表新增 `antigravity-cli-auto-updater-974169037036.us-central1.run.app`（共 12 条），保障域名模式下 `google.google-antigravity` 自动拉取/更新 `agy` 正常通过代理。
  - 启动远程守护进程时清理继承的代理环境变量，避免形成代理回环；在诊断中新增 `http.proxySupport: "off"` 告警提示。
- **新增本机直连 / TUN 网络模式（`direct`）**：
  - `antigravityTether.localProxyType` 新增 `direct` 选项，支持直接复用本机系统网络栈（适配 TUN 模式代理、VPN 或直连网络环境），无需填写本地代理端口。

## [0.3.0] - 2026-12-27

- Hardened multi-window failover to release stale IDE tunnel port forwards cleanly on takeover.
- Refined Machine-level `http.proxy` / `http.noProxy` ownership, rollback, and conflict recovery.
- Added extension icons and marketplace gallery styling.
- Dropped pre-release legacy UDS and V1/v0.2.0 config migration paths.
