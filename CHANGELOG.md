# Changelog

All notable changes to **Antigravity Tether** are documented in this file.

## [Unreleased]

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
- **Documentation & CI**:
  - Updated Chinese and English READMEs and localization strings for VS Code `google.google-antigravity` and Direct OS outbound mode.
  - Automated GitHub Release notes extraction from `CHANGELOG.md` (with Conventional Commit fallback) and tag-to-package version verification in CI.

### 中文摘要

- **新增 VS Code Remote-SSH + `google.google-antigravity` 支持**：
  - 自动从 `product.json` 识别非 Antigravity IDE 宿主（如 VS Code），跳过 Antigravity `>= 2.6.0` 最低版本提示，并在本地面板中显示实际宿主 IDE 名称与版本。
  - 新增 `http.useLocalProxyConfiguration` 作用域冲突保险丝：开启 `autoConfigureHttpProxy` 且检测到该项为 `true` 时主动暂停绑定端口与写入 `http.proxy`（避免误改本地 IDE 设置），在状态栏、控制面板、诊断页给出明确提示，并提供一键关闭并恢复按钮。
  - 默认代理域名列表新增 `antigravity-cli-auto-updater-974169037036.us-central1.run.app`（共 12 条），保障域名模式下 `google.google-antigravity` 自动拉取/更新 `agy` 正常通过代理。
  - 启动远程守护进程时清理继承的代理环境变量，避免形成代理回环；在诊断中新增 `http.proxySupport: "off"` 告警提示。
- **新增本机直连 / TUN 网络模式（`direct`）**：
  - `antigravityTether.localProxyType` 新增 `direct` 选项，支持直接复用本机系统网络栈（适配 TUN 模式代理、VPN 或直连网络环境），无需填写本地代理端口。
- **文档与发布流水线**：
  - 更新中英文 README 及扩展文案，完善 VS Code 与直连模式说明。
  - CI 自动校验 tag 与 4 个 `package.json` 版本号一致，并从 `CHANGELOG.md` 自动提取更新日志生成 GitHub Release（未匹配时回退至 commit 分类汇总）。

## [0.3.0] - 2026-12-27

- Hardened multi-window failover to release stale IDE tunnel port forwards cleanly on takeover.
- Refined Machine-level `http.proxy` / `http.noProxy` ownership, rollback, and conflict recovery.
- Consolidated remote extension test harnesses, added extension icons/banner, and rewrote bilingual README documentation.
- Dropped pre-release legacy UDS and V1/v0.2.0 config migration paths.
