# Herdr mods 与 layouts

这个仓库是本机 Herdr 自定义内容的 git 源：自己的 mod，以及从内置 layout 克隆出来的 layout。

[Herdr](https://herdr.dev) 每次启动都会按 `installed.json` 重写自带的 mod 和 layout。那些文件留在 `~/.config/herdr-app`，不放进这个仓库。这里只跟踪启动后仍然保留的自己的内容。

## 仓库里有什么

| 路径 | 内容 |
| :--- | :--- |
| `mods/arc-sidebar/` | Arc 侧边栏。默认按机器分组列出所有机器的工作区，「工作区」标题行左侧的下拉框可切换为只看一台机器；工作区按目录收成文件夹，文件夹里直接列终端；「新建终端」按钮是下拉菜单，可直接启动该机器上已安装的 coding agent（Claude Code、Codex 等）；「新建工作区」在同一个窗口中创建单目录或多目录工作区。Agents 列表不在这个 mod 里。 |
| `layouts/arc.json` | 从 `main` 0.1.13 克隆的 layout。侧边栏是 `arc-sidebar`，下面仍是内置 `agents`。 |
| `docs/multi-project-workspace.md` | 多目录工作区的设计说明。 |
| `test/` | `arc-sidebar` 的逻辑测试，`npm test` 全部运行。 |

每个 mod 目录里的 `jsconfig.json` 是编辑器配置，Herdr 不会覆盖已有的这份文件。

## 不入库

- 自带 mod 和 layout：`agents`、`spaces`、`main`、`terminals`、`win98` 等。要改它们时先 `mod.clone` / `layout.clone`，再把克隆结果放进 `mods/` 或 `layouts/`。
- `gpui-kit.d.ts`。Herdr 把它写进已安装的 mod 目录，只给编辑器做类型检查。
- `~/.config/herdr-app` 里的运行时状态（`shared.json`、`data/` 等）。

## 安装到本机

```bash
npm run install:app
```

`npm run install:app` 会把 `mods/` 下每个 mod 拷到 `~/.config/herdr-app/mods/`，把 `layouts/` 下的用户 layout 拷到 `~/.config/herdr-app/layouts/`。它会跳过 `main.json`、`terminals.json`、`win98.json`。

当前使用的 layout 是 `arc`：

```bash
herdr-app do layout.switch --name arc
```

也可以用 `Ctrl+Shift+L` 切换。改完 mod 后跑 `herdr-app check mods/arc-sidebar` 和 `npm test`。
