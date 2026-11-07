# Tailscale 插件

仓库总览、mod 和 layout 的安装方式见 [README](../README.md)。这篇是 Tailscale CLI 插件和面板的用法。

# `herdr-tailscale` — Herdr Tailscale Remote Manager Mod

为 [Herdr](https://herdr.dev) 实现的 **Tailscale 接入与远端主机连接管理 Mod（Plugin）**。支持在 Herdr 内直接管理本地 Tailscale 节点连接状态（`tailscale up` / `tailscale down`）、浏览 Tailnet 在线节点、通过 `ssh` / `tailscale ssh` / `herdr --remote` 在分屏（Split Pane）、新标签页（Tab）或新工作区（Workspace）中一键连接远端主机，以及将 Tailscale 节点注册到 `herdr machine` 多机侧边栏中。

---

## 核心功能

1. **接入并控制本机 Tailscale**：
   - 自动发现跨平台 `tailscale` CLI（Windows `C:\Program Files\Tailscale\tailscale.exe`、macOS `/Applications/Tailscale.app/...`、Linux `tailscale`）。
   - 支持在 Herdr Action 面板或 TUI 内直接执行 `tailscale up`（接入网络）与 `tailscale down`（断开网络），并通过 `herdr notification show` 推送桌面/终端通知。
   - 实时展示当前 Tailnet 名称、本机 Tailscale IPv4/IPv6、在线节点数、连接方式（直连 `direct` 或中继 `DERP relay`）及节点 Tailscale SSH 状态。

2. **交互式 TUI 与桌面 GPUI 远端连接面板**：
   - **按服务独立配置 `OpenSSH` / `Tailscale SSH`**：开启了 Tailscale SSH（`sshHostKeys`）的服务会自动默认选中 `Tailscale SSH`，未开启的服务默认选中 `OpenSSH`，并且每个服务都可以单独切换并持久化保存。
   - **支持通过密码连接 SSH**：每台服务单独配置 SSH 用户名与密码（支持密码掩码显示/隐藏），连接或添加 Herdr Machine 时自动通过 `SSH_ASKPASS` 及终端交互完成密码认证。
   - **`dashboard`（弹窗面板）**：支持搜索过滤、收藏置顶、配置每个节点的专属 SSH 用户名/密码、切换每个节点的 `OpenSSH` / `Tailscale SSH` 模式、测试节点 `tailscale ping` 延迟。
   - **`peers`（侧边分屏面板）**：紧凑型节点监控与快速连接面板，可常驻在 Agent 终端旁。

3. **多种方式连接 Tailscale 远端主机**：
   - **向右/向下分屏打开 SSH (`herdr pane split`)**：在当前窗口旁立即启动远端主机终端。
   - **新标签页 / 新工作区打开 SSH (`herdr tab create` / `herdr workspace create`)**：为远端主机创建独立标签页或工作区并自动命名（如 `ts:gpu-devbox`）。
   - **原生接入远端 Herdr Server (`herdr --remote <user@host>`)**：直接通过 Tailscale 隧道 Attach 远端主机的 Herdr 会话。
   - **注册为 Herdr 远端机器 (`herdr machine add`)**：一键将 Tailscale 节点添加到 Herdr 的多机侧边栏列表，支持 `herdr --machine <label>` 跨机操控远端 AI Coding Agents。
   - **`ts://` 终端链接点击直连 (`[[link_handlers]]`)**：在任意 Herdr 终端中点击形如 `ts://ubuntu@100.101.102.10` 或 `ts://user@host/herdr` 的链接即可触发快速连接。

---

## 安装与启用

### 1. Herdr 桌面端 (`herdr-app` Settings 标签页与 GPUI Mod)

本项目包含一个 GPUI 桌面版 Mod（[mods/tailscale/](../mods/tailscale)）。命令面板 `mod.open` 打开 Tailscale 面板；同一个 mod 还会在 **Settings（设置）** 窗口左侧栏、`Machines` 下方加上 **`Tailscale`** 标签页。Herdr 每次启动会重写 `frame/`，所以这个 mod 留着一个不画界面的隐藏窗口，启动时把标签页补回去：

```bash
npm run install:app
```

执行后会自动完成：
- 安装 GPUI Mod 到 `~/.config/herdr-app/mods/tailscale/`（命令面板 `mod.open`，或已绑定的快捷键）
- 将 **`Tailscale`** 标签页集成到 `~/.config/herdr-app/frame/settings/`（左下角 **Settings -> Tailscale**）
- 把以前单独的 `tailscale-sync` 隐藏窗口改接到这一个 mod 上，并删掉 `mods/tailscale-sync`

### 2. Herdr CLI 插件链接 (`herdr` CLI)

在终端中执行：

```bash
herdr plugin link D:\code\herdr
herdr server reload-config
```

验证插件是否已加载：

```bash
herdr plugin list
herdr plugin action list --plugin herdr.tailscale
```

---

## 在 Herdr 中使用

### 1. 打开交互式管理面板

通过 Herdr 快捷键打开 Action 面板选择 **`Tailscale: Open Remote Manager`**，或在命令行运行：

```bash
herdr plugin pane open --plugin herdr.tailscale --entrypoint dashboard
```

也可以打开常驻侧边分屏：

```bash
herdr plugin pane open --plugin herdr.tailscale --entrypoint peers --placement split
```

### 2. TUI 快捷键一览

| 快捷键 | 功能说明 |
| :--- | :--- |
| `↑` / `↓` 或 `j` / `k` | 上下选择 Tailscale 远端节点 |
| `Enter` / `s` | 在右侧新分屏 (`split-right`) 中通过 SSH 连接选中节点 |
| `d` | 在下方新分屏 (`split-down`) 中通过 SSH 连接选中节点 |
| `t` | 在新标签页 (`tab`) 中连接选中节点 |
| `w` | 在新工作区 (`workspace`) 中连接选中节点 |
| `a` | 使用 `herdr --remote <target>` 接入远端主机的 Herdr 服务 |
| `m` | 将选中节点添加/移除 `herdr machine` 多机列表 |
| `u` | 为当前选中节点设置专属 SSH 用户名（持久化保存） |
| `x` | 为当前选中节点设置专属 SSH 密码（持久化保存，输入时掩码显示） |
| `c` | 为当前选中节点切换连接模式：`ssh`（标准 OpenSSH） / `tailscale-ssh`（`tailscale ssh`，开启 Tailscale SSH 的节点默认选中） |
| `Shift+C` | 切换全局默认回退 SSH 模式 |
| `o` | 切换默认打开位置：`split-right` / `split-down` / `tab` / `workspace` |
| `f` | 收藏 / 取消收藏节点（★ 置顶显示） |
| `p` | 对选中节点执行 `tailscale ping` 测试直连/中继延迟 |
| `/` | 按主机名、IP、操作系统或 Tag 实时过滤节点 |
| `v` | 切换是否显示离线（Offline）节点 |
| `g` | 手动输入自定义 `[user@]host` 目标并连接 |
| `Shift+U` | 执行 `tailscale up` 启动并接入 Tailscale |
| `Shift+D` | 执行 `tailscale down` 断开本地 Tailscale |
| `r` | 刷新 Tailscale 与 Herdr Machine 状态 |
| `q` / `Esc` | 退出面板 |

### 3. 直接触发插件 Actions

```bash
# 打开 Tailscale 远端管理弹窗
herdr plugin action invoke open-dashboard --plugin herdr.tailscale

# 接入 Tailscale (tailscale up)
herdr plugin action invoke tailscale-up --plugin herdr.tailscale

# 断开 Tailscale (tailscale down)
herdr plugin action invoke tailscale-down --plugin herdr.tailscale

# 快速连接选中文本或最近连接的远端主机
herdr plugin action invoke quick-connect --plugin herdr.tailscale

# 同步并检查 Tailscale 远端机器状态
herdr plugin action invoke sync-machines --plugin herdr.tailscale

# 在 Herdr 右上角弹出当前 Tailscale 网络状态通知
herdr plugin action invoke status-notify --plugin herdr.tailscale
```

---

## 独立 CLI 诊断与测试

插件同时提供可直接调用的 CLI 工具：

```bash
# 环境与连通性自检
node src/cli.mjs doctor

# 查看当前 Tailscale 状态与节点列表
node src/cli.mjs status
node src/cli.mjs peers

# 运行单元测试
npm test
```
