# Herdr mods 与 layouts

这个仓库是本机 Herdr 自定义内容的 git 源：自己的 mod、从内置 layout 克隆出来的 layout，以及 Tailscale CLI 插件。

[Herdr](https://herdr.dev) 每次启动都会按 `installed.json` 重写自带的 mod 和 layout。那些文件留在 `~/.config/herdr-app`，不放进这个仓库。这里只跟踪启动后仍然保留的自己的内容。

## 仓库里有什么

| 路径 | 内容 |
| :--- | :--- |
| `mods/arc-sidebar/` | Arc 侧边栏。顶上一排机器按钮，下面按目录收成文件夹，文件夹里直接列终端。Agents 列表不在这个 mod 里。 |
| `layouts/arc.json` | 从 `main` 0.1.13 克隆的 layout。侧边栏是 `arc-sidebar`，下面仍是内置 `agents`。 |
| `mods/tailscale/` | Tailscale 面板。命令面板 `mod.open` 打开浮层，并在 Settings 的 Machines 下补一个 Tailscale 标签。 |
| `mods/port-forward/` | SSH / Tailscale SSH 端口转发面板。通过 `herdr-core` 在后台维持端口转发进程。 |
| `mods/caddy/` | 内置 Caddy 反代与 HTTPS 面板。按需自动下载 Caddy 到 `~/.config/herdr-app/bin/`，管理 `Caddyfile` 与后台反代进程。 |
| `herdr-plugin.toml`、`src/`、`test/` | Tailscale CLI 插件。`herdr plugin link` 指向本仓库根目录。用法见 [docs/tailscale.md](docs/tailscale.md)。 |

每个 mod 目录里的 `jsconfig.json` 是编辑器配置，Herdr 不会覆盖已有的这份文件。

## 不入库

- 自带 mod 和 layout：`agents`、`spaces`、`main`、`terminals`、`win98` 等。要改它们时先 `mod.clone` / `layout.clone`，再把克隆结果放进 `mods/` 或 `layouts/`。
- `gpui-kit.d.ts`。Herdr 把它写进已安装的 mod 目录，只给编辑器做类型检查。
- `~/.config/herdr-app` 里的运行时状态。`shared.json` 里有 Tailscale 的 SSH 用户名和密码，不要拷进仓库。

## 安装到本机

```bash
npm run install:app
herdr plugin link D:\code\herdr
herdr server reload-config
```

`npm run install:app` 会把 `mods/` 下每个 mod 拷到 `~/.config/herdr-app/mods/`，把 `layouts/` 下的用户 layout 拷到 `~/.config/herdr-app/layouts/`。它会跳过 `main.json`、`terminals.json`、`win98.json`。Tailscale 还会在 Settings 窗口被重写之后把 Tailscale 标签补回去。

当前使用的 layout 是 `arc`：

```bash
herdr-app do layout.switch --name arc
```

也可以用 `Ctrl+Shift+L` 切换。改完 mod 后跑 `herdr-app check`。
