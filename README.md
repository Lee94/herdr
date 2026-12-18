# Herdr mods 与 layouts

这个仓库是本机 Herdr 自定义内容的 git 源：自己的 mod，以及从内置 layout 克隆出来的 layout。

[Herdr](https://herdr.dev) 每次启动都会按 `installed.json` 重写自带的 mod 和 layout。那些文件留在 `~/.config/herdr-app`，不放进这个仓库。这里只跟踪启动后仍然保留的自己的内容。

## 仓库里有什么

| 路径 | 内容 |
| :--- | :--- |
| `mods/arc-sidebar/` | Arc 侧边栏。默认按机器分组列出所有机器的工作区，「工作区」标题行左侧的下拉框可切换为只看一台机器；工作区按目录收成文件夹，文件夹里直接列终端；「新建终端」按钮是下拉菜单，可直接启动该机器上已安装的 coding agent（Claude Code、Codex 等）；「新建工作区」在同一个窗口中创建单目录或多目录工作区。Git 工作区会定期 fetch，落后远端时显示警告图标，点击快进更新；worktree 模式的多目录工作区还会把各项目基准分支的新提交自动合入，冲突时跳过并提示。列表底部的空白处有一堆点阵篝火动画，可在 Settings > Look 的「侧边栏篝火」中关闭。Agents 列表不在这个 mod 里。 |
| `mods/arc-changes/` | Arc 的 Changes 面板。在多文件夹工作区按仓库列出改动，选择文件可预览差异，提交作用于标出的仓库。 |
| `mods/port-forward/` | 端口转发面板，可通过安全外壳协议（SSH）将本机端口转发到已配置机器可访问的服务。 |
| `mcp/`、`bin/herdr-mcp.mjs` | Herdr MCP（模型上下文协议）服务，支持 Streamable HTTP、Legacy SSE 与 stdio，供外部 Agent 操控工作区、终端/Agent、窗口焦点与截图。 |
| `layouts/arc.json` | 从 `main` 0.1.13 克隆的 layout。侧边栏是 `arc-sidebar`，下面仍是内置 `agents`。 |
| `docs/multi-project-workspace.md` | 多目录工作区的设计说明。 |
| `test/` | 侧边栏、工作区与 Changes 面板的测试，运行 `npm test` 可执行全部测试。 |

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

也可以用 `Ctrl+Shift+L` 切换。修改 mod 后，用 `herdr-app check mods/<name>` 检查对应面板，并运行 `npm test`。

右键侧边栏的本机项目，选择「用 Antigravity 打开」可切换到对应项目。本机安装 Antigravity 桌面端 2.33 或以上版本时，普通 SSH 连接的远端 Linux 项目也可以选择「用 Antigravity 通过 SSH 打开」。Herdr 会在远端登记或复用项目，并在本机打开该主机的 SSH 窗口。连接后在项目列表选择提示中的项目名。

## 远端 Git 更新

侧边栏启动约 4 秒后检查一次，此后每 5 分钟对所有已保存工作区的 Git 仓库执行 `git fetch`。文件夹当前分支落后其上游（没有上游时用同名远端分支）时，行尾出现警告图标；悬停会按仓库列出落后的提交数，多目录工作区逐个项目显示。点击图标会重新 fetch：没有本地提交的仓库快进合并；有本地修改或分叉时先弹出确认窗口，可选择贮藏或丢弃本地修改，以及把分叉分支变基到远端（保留本地提交）或重置到远端（丢弃本地提交，可通过 reflog 找回）。变基冲突会中止并恢复原状，fetch 失败的仓库不会改动。非 Git 文件夹和没有远端分支的仓库不显示警告。

worktree 模式的多目录工作区还会跟踪每个项目创建时记录的基准分支（例如 `upstream/release`）。每次扫描会 fetch 该分支，有新的提交时自动更新：工作树没有本地提交时快进，有本地提交时把本地提交变基到基准分支上，不生成合并提交。工作树有未提交的已跟踪改动、仓库正处于合并或变基中、基准分支无法获取，或变基发生冲突时跳过，不改变工作区，只发出提示；冲突会中止变基并把分支和工作树恢复原状，同一个冲突不会在下一轮重复尝试和提示，直到其中一侧出现新提交。自动更新只影响工作树分支，上方的警告图标仍取决于当前分支自己的上游。

## 用命令行管理多目录工作区

本机运行 Herdr 并加载 Arc 布局后，可从任意终端管理本机或远端机器上的多目录工作区。安装 mod 后，在仓库执行一次 `npm link` 即可使用 `herdr-workspace`，也可以直接运行 `./bin/herdr-workspace.mjs`。

```sh
herdr-workspace create ~/code/web ~/code/api --name 支付
herdr-workspace list
herdr-workspace add 支付 ~/code/docs
herdr-workspace copy 支付 --branch feature/payment --name 支付开发  # 各项目都须是 Git 仓库
herdr-workspace show 支付开发
herdr-workspace terminal 支付开发 --agent codex
herdr-workspace create --machine ubuntu --name 远程联调 '~/code/web' '~/code/api'
```

`create` 默认创建目录链接，加 `--branch` 创建 Git 工作树。`copy` 沿用原工作区记录的基准分支。两者都接受 `--storage` 指定存放位置，工作树还可用 `--base web=main` 单独指定某个仓库的基准分支。工作区可按唯一名称、ID 或完整根路径指定。机器名见 `hc machine ls`，省略 `--machine` 时操作本机。

`remove` 移除一个项目，`forget` 仅从侧边栏移除工作区，之后可用 `import 根目录` 恢复。`delete 工作区 --yes` 会清理工作区目录，保留链接指向的源目录和工作树使用的 Git 分支；侧边栏右键「删除工作区」与它相同，会先弹出确认。有打开的终端或未提交的工作树改动时，删除仍受已有检查保护。完整用法见 `herdr-workspace --help`。

命令输出 JSON，退出码 0 表示成功，1 表示参数、通信或操作错误，2 表示已返回工作区记录但工作区尚未就绪。可读取结果中的 `projects[].error`，处理后执行 `retry 工作区`。

### 多目录工作区模板

在多项目工作区的管理窗口底栏点击「保存为模板」，输入名称后，工作区的文件夹、别名、链接或 worktree 模式以及各项目的基准分支会保存下来。下次在「新建工作区」窗口切到「多个目录」，点「从模板创建」选择模板，就会勾选模板里的文件夹并切换模式；工作区名称、worktree 的新分支名和存放目录仍需按这次创建填写。模板按机器分开保存，同一台机器上再次用相同名称保存会更新原模板；模板行右侧的删除图标点两次才会删除。

## 端口转发

打开 Settings，在左侧 Machines 下方选择「端口转发」。选择远端机器，填写本地端口、服务地址和远端端口，点击「添加转发规则」，再点击「启动」。例如，服务在远端机器的 `127.0.0.1:3000` 上运行，本地端口填写 `8080`，启动后即可通过本机的 `127.0.0.1:8080` 访问。

本地端口由所有机器共用，已停止的规则也保留端口。例如两台机器都运行 3000 端口的服务，可以分别映射到本机的 8080 和 8081。停止并删除旧规则后可重新分配其端口。

面板支持普通 SSH 和通过 `tailscale ssh <目标>` 接入的机器。需要确认主机密钥或输入密码时，点击「查看终端 / 认证」。转发仅监听本机回环地址，由 `herdr-core` 在后台运行。关闭面板后仍可使用，再次打开面板可停止转发或删除已停止的规则。

## MCP 服务

本仓库提供零第三方依赖的 Node.js MCP 服务（`bin/herdr-mcp.mjs`），供外部 Agent 通过 MCP 操控本机 Herdr（单目录/多目录工作区管理、窗口截图、启动/控制/等待/关闭 Agent 与终端、窗口焦点切换）。

启动 HTTP MCP 服务（默认监听 `127.0.0.1:17420`）：

```sh
npm run start:mcp
# 或指定端口：node bin/herdr-mcp.mjs --port 17420
# 或以 stdio 模式运行：node bin/herdr-mcp.mjs --stdio
```

HTTP 模式同时提供三个端点：

- Streamable HTTP：`http://127.0.0.1:17420/mcp`
- Legacy SSE：`http://127.0.0.1:17420/sse`
- 健康检查：`http://127.0.0.1:17420/health`

工作区管理与 `knownAgents` 查询依赖 Herdr 桌面窗口运行并加载最新版 `arc-sidebar`（执行 `npm run install:app`）；底层终端控制直接经 `hc connect`（JSON-RPC 2.0）与 `herdr-core` 通信。服务默认拦截会中止整个 Herdr 或 Core 实例的全局命令（`server.stop`、`server.restart`、`app.quit`、`window.close` 等）。

### 终端调用与重试

`herdr_terminal` 支持以下调用。下表给出传给工具的参数。

| 操作 | 参数示例 |
| --- | --- |
| 列出工作区内的终端 | `{"action":"list","workspace":"herdr"}` |
| 新建普通终端 | `{"action":"create","workspace":"herdr","request_id":"shell-01"}` |
| 启动 Agent | `{"action":"create","workspace":"herdr","agent":"claude","task":"运行测试","request_id":"tests-01"}` |
| 读取远程输出 | `{"action":"read","terminal":"omarchy/t1p","lines":20}` |
| 发送消息 | `{"action":"send","terminal":"omarchy/t1p","text":"汇报测试结果","request_id":"report-01"}` |
| 等待进度 | `{"action":"wait","terminal":"omarchy/t1p","timeout":10}` |

- `list` 默认列出所有机器的活动终端。传 `machine: ""` 只查本机。按工作区筛选时，依据窗口空间归属匹配，不包括独立的后台终端。`herdr_inspect` 的 `what: "workspaces"` 支持 `include_terminals: true`。
- 后续操作请直接使用返回的 `terminal`。远程终端也可以拆成 `machine: "omarchy"` 和 `terminal: "t1p"`。省略机器时，短地址优先指向本机。只有读取和查询详情在本机找不到时才会尝试匹配唯一的活动远程终端。重名时会列出候选地址。
- `create`、`new` 和 `herdr_agent_start` 共用启动逻辑。启动工作区时默认操作本机，远程工作区需传 `machine`。关闭与删除仍需使用 `herdr_close`。
- 通过 MCP 创建的工作区、工作树与项目记录 `origin: "agent"`；创建的终端（含 Agent）在 core 中带 `herdr.origin=agent` 标签。侧边栏据此显示机器人图标，`herdr_terminal` 列表与 `herdr_inspect` 的终端摘要返回 `agentCreated: true`。`bin/herdr-workspace.mjs` 的创建请求同样带 `origin: "agent"`。
- 创建和发送可带唯一的 `request_id`。同一服务进程内，相同编号及参数的并发请求只执行一次。完成后保留成功或失败结果 5 分钟，最多同时记录 128 项。每个新操作使用新编号。重启服务、切换服务进程或超过保留时间后，先检查实际状态。
- 等待默认 20 秒。`ended: false` 且 `reason: "timeout"` 表示等待时间已到，可以继续读取或等待。窗口启动后等待失败时，响应仍包含已创建的 `terminal` 和 `wait.error`。此时不要重复创建或发送。
- 更新后，已有的标准输入输出（stdio）连接需要在客户端重新连接 Herdr 服务。HTTP 服务版本可以从 `/health` 查看。
