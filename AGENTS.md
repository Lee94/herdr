# herdr 仓库说明

本仓库存放本机 Herdr 的自定义 mod 和 layout，用法见 `README.md`。

## 模块结构

- `mods/arc-sidebar/`：Arc 侧边栏。
  - `main.js`：侧边栏本体，以及按 `props.mode` 区分的浮层（`new-workspace`、`space-menu`、`rename-space`、`multi-workspace`、`new-terminal`）。没有 `mode` 时渲染侧边栏。`nextCommand()` 接受 `new-workspace`、`multi-workspace` 与 `new-terminal` 三个命令（`herdr-app do arc-sidebar.new-terminal` 在当前机器上打开「新建终端」下拉菜单，可用于截图检查）。
    - 创建工作区只有 `new-workspace` 一个窗口，`props.kind` 为 `single` 或 `multi`，「多个目录」一侧嵌入 `MultiWorkspace`（`embedded: true`，不画自己的标题）。`multi-workspace` 只用于已有多项目工作区的管理窗口（`props.workspace`）。
    - `test/workspaces.mjs` 去掉 `multi-workspace.js` 的 import 后直接执行源码，给这个文件新增 import 时要同步补上测试里的 `bindings`；import 只能写成单行，多行会去不干净。测试里的 `FolderPicker`、`BranchSelect` 是只记录 `opts` 的替身（`BranchSelect.renderTag` 另记下传入的 `look`），通过 `picker.opts.onPick(row, event, cx)` 模拟勾选。
  - `multi-workspace.js`：「多个目录」一侧和已有多项目工作区的管理窗口。创建时用勾选模式的选择器选文件夹，项目别名取文件夹名，不再有任务说明和项目用途（2026-12-03 删除，后端读取旧元数据时会去掉这两个字段）。选择器里带 `.herdr-workspace.json` 的目录单击即重新打开该工作区。
  - `workspaces.js`、`workspace-backend.js`：多项目工作区的数据与目标机器上执行的 Python 脚本，不导入 `herdr`，可在 node 中测试。worktree 模式下请求（或项目）里不带 `base` 时由后端取各仓库的默认基准分支，仓库缺少指定的基准时报「<别名> 没有分支 <名称>」，不带 `existingBranch` 时按分支是否已存在自动判断。
  - `branch-select.js`：两侧共用的「新建 worktree」开关 `worktreeSwitch` 和基准分支下拉框 `BranchSelect`（`Popover`，向上展开，内含筛选框）。下拉框的分组由 `workspaces.js` 的 `branchMenu` 计算：先本地分支，再按远端分组（`origin` 在前）；传入多个仓库时标注拥有该分支的仓库数（目前每个下拉框都只传一个仓库）。单目录一侧的下拉框在分支名旁，值默认为仓库的默认基准。多目录一侧没有统一的下拉框（2026-12-03 删除），每个仓库的已选标签里有一个只含该仓库分支的下拉框（`renderTag`，在 `loadRepos()` 中创建，因为渲染期间不能调用 `InputState.new`），值存在 `bases` 中，空串或不存在表示仓库的默认分支；创建时作为项目级 `base` 传给后端。
  - `folder-picker.js`：文件夹选择器的纯逻辑（拆分路径与搜索词、匹配排序、列目录的 sh 脚本及其输出解析、`normFolder`、项目别名 `projectAliases`），不导入 `herdr`。
  - `picker-view.js`：两侧共用的选择器组件 `FolderPicker`（搜索框、列表、按键），以及 `listFolders`、`rememberFolder`。同一个输入框既用来输入路径也用来搜索；↑↓ 与 Tab 由持有者在外层 `on_key_down` 中调用 `picker.key()` 处理（单目录在 `renderNewWorkspace()`，多目录在 `MultiWorkspace.render()`），回车走输入框的 `submit` 并交给 `opts.onPick`，「删除末尾 / 回到上级」在 `change` 事件中判断；搜索框右侧的上一级按钮调用 `up()`，`parentPath()` 为 null（起始的最近使用视图、根目录、远程机器尚未得知主目录）时置灰。传入 `opts.checked` 即为勾选模式：单击行进入文件夹（双击的第二下被忽略，否则会连进两层），单击行首复选框所在的一列（`tick()`，宽 28）才交给 `onPick`；「当前文件夹」行和多项目工作区根目录的行单击仍交给 `onPick`。最近选过的文件夹按机器保存在 `shared("arc.recentFolders")`。列目录脚本以退出码 2 表示目录不存在，`listFolders` 返回带 `missing` 的空列表，选择器把它显示为灰色提示而不是红色错误；`opts.emptyNote(target)` 可给某个文件夹另写提示（工作区存放目录还没有创建时显示「还没有多项目工作区」）。
  - 侧边栏的拖拽排序（`main.js` 的 `draggable()`）：没有通用的元素拖放 API，做法与 Herdr 自带的 `spaces` mod 相同，`on_mouse_down` 记下被拖的行，各行 `on_mouse_move` 标记目标，在目标行 `on_mouse_up` 时执行移动；根节点的 `on_window_mouse_up` 延迟 30 毫秒清除状态，保证目标行先处理。每行带若干 `roles`（第一个是它自己），终端行同时是所在工作区的落点，所以工作区可以放在另一个工作区的任意一行上，横线画在该工作区上方或最后一行下方。机器顺序保存在 `shared("arc.machineOrder")`（本机记作 `""`，未拖过的排在后面）；工作区顺序就是 `arc.workspaces` 列表的顺序；终端只能在所在工作区（或独立终端之间）移动，同一空间内用 `tab.move`（标签栏顺序随之改变），跨空间用 `space.move`（整个空间一起移动）。
  - 机器选择与「全部」视图（2026-12-03）：顶部原来的机器按钮栏已删除（用户认为不美观，调研后选定下拉框加机器标题的方案）。机器多于一台时，「工作区」标题行左侧是机器下拉框（`machineMenu()`，`Popover`，打开状态 `this.machineMenuOpen`），菜单依次为「全部机器」、各台机器（右侧是工作区数量和状态圆点，连接中、离线时显示文字）、「添加机器…」（`mod.open machine-add`）；只有本机时仍显示纯文字「工作区」。默认是「全部」视图，按「机器标题 → 工作区文件夹 → 终端」列出每台机器；选择保存在侧边栏副本的 `localStorage` 键 `arc.machineView`（`all` / `one`，不存在时为 `all`）。变窄后的图标栏仍是「全部」加各机器图标。机器标题可以单击折叠（折叠键 `m:<机器>`，本机为 `m:`）、拖拽排序（`machineRole()`，单机视图中没有排序入口）；标题上的「+」和新建工作区按钮作用于这台机器，只在鼠标停在标题上时显示（`on_hover` 记录在 `this.hoverHead`），避免与上方标题行的按钮重复；标题行的按钮作用于 `picked`。`this.picked` 在「全部」视图中仍随焦点变化，供命令面板的命令使用；每台机器各有自己的 active 空间和已选工作区，所以 `current()` 只在 `picked` 那台机器上高亮。不同机器可能有相同路径的文件夹，因此远程机器文件夹的折叠键写作 `f:<机器>::<路径>`（`foldKey()`，本机仍为 `f:<路径>`），元素 id 和终端拖拽范围也都带上机器。
  - 列表的对齐规则（2026-12-04，用户指出三层结构视觉不协调后修改）：各行左侧共用三列，从侧边栏左边缘量起分别为 14（宽 16，放文件夹的展开箭头，以及机器标题、独立终端、机器下拉框的图标，用 `lead()` 包一层居中）、36（文件夹图标、工作区内终端的图标，以及机器标题、独立终端、机器下拉框的名称）、56（文件夹名和其中终端的名称）；右侧文件夹的「+」、终端状态圆点都放在 18 宽的框里（`trail()`），与「工作区」行右侧按钮居中对齐在同一条竖线上。机器标题是分组标题而不是树的一层，左侧不放箭头，折叠箭头紧跟在机器名后面（10 号、间距 4）；标题右端平时为空，鼠标停留时只出现「+」和新建工作区两个 18 宽的按钮，正好位于「工作区」行两个按钮的正下方。不要把折叠箭头放回右端：那样悬停时会并排出现三个图标（用户反对，2026-12-04）。「全部」视图中第二台起的每台机器标题上方有一条分隔线（`arc-sep-*`，高 17 的行中间画 1 像素 `t.border`，左右各缩进 6，与行内容两端对齐；用户指出机器之间没有分隔后添加），机器标题本身不再有上边距。行的内边距统一为 6、子元素间距 6，文件夹和终端的文字都是 13。所在工作区的终端已显示并高亮时，文件夹行只把文字变亮、不加背景，避免两块高亮叠在一起。修改行布局时保持这几列对齐。
  - `agent-menu.js`：「新建终端」下拉菜单（`mode: "new-terminal"` 的 popup）。标题栏和机器标题上的「+」（只有加号图标，不带向下箭头，用户要求，2026-12-04）、文件夹行的「+」和空列表里的「新建终端」都打开它（多项目工作区的「+」仍打开管理窗口，右键菜单里的「新建终端」仍直接新建终端）。第一项是普通终端，下面紧接着列出 `knownAgents({ on: machine })` 报告为已安装的 agent，按 ↑↓/回车或数字 1–9 选择。菜单是一个平铺列表，不加「Coding Agent」之类的分组标题、分隔线或检查状态提示（用户要求，2026-12-03）；检查失败时只保留上次的结果，不显示错误。结果按机器缓存在 `shared("arc.agents")`，打开时先显示缓存再重新检查。浮层是另一份副本，终端位置通过 `props.target` 传入（`{ machine, key, path, customName, spaceId }`，没有 `key` 表示独立终端），由 `main.js` 的 `startTerminal()` 调用 `space.new` / `tab.new` 并传入 agent 的 `run` 作为 `argv`、名称作为标签名。popup 的高度取自内容，根节点必须给出显式高度，否则 `flex_1` 的列表会被压成 0。
  - `order.js`：拖拽排序的纯逻辑（`moveTo`：移到目标处，向下放在目标之后、向上放在目标之前；`orderBy`：按保存的顺序排序），不导入 `herdr`。
  - `icons/`：mod 自带的 lucide 图标（ISC 许可证），路径写作 `mods/arc-sidebar/icons/<name>.svg`。
- `layouts/arc.json`：从内置 `main` layout 克隆，侧边栏放 `arc-sidebar`。
- `install-herdr-app.mjs`：`npm run install:app` 把 `mods/` 与 `layouts/` 复制到 `~/.config/herdr-app/`，只复制不删除；从仓库删掉的 mod 要另外删除已安装的副本。
- 2026-12-04 已删除 `tailscale`、`port-forward`、`caddy` 三个 mod 与面向终端版 `herdr` 的 Tailscale CLI 插件（`herdr-plugin.toml`、`src/`、`docs/tailscale.md`），需要时从 git 历史恢复。

## 测试与验证

- 逻辑测试：`npm test` 依次运行 `node test/workspaces.mjs`、`node test/folder-picker.mjs`（后者会在临时目录中用本机 `sh` 实际运行列目录脚本）、`node test/order.mjs`。
- 浮层的特定状态可以这样截图：临时修改已安装副本（单目录改 `main.js` 的 `initFolderPicker()`，多目录改 `multi-workspace.js` 的构造函数），用 `cx.timer.after(60, …)` 调 `picker.setPath()` 或设置 `selected`，截图后再用仓库里的文件覆盖回去。`herdr-app` 的说明禁止在用户的真实屏幕上模拟键盘和鼠标，所以按键行为需要用户自己试。
- `herdr-app check mods/<name>` 只渲染默认视图（不带 props），浮层模式要在实际窗口中检查：把文件复制到 `~/.config/herdr-app/mods/<name>/` 后 Herdr 会热加载；用 `herdr-app do mod.open --name arc-sidebar` 或 `herdr-app do arc-sidebar.<command>` 打开，`herdr-app shot <file>` 截图（像素为界面尺寸的 2 倍，可用 `magick <in> -crop WxH+X+Y +repage <out>` 裁剪），`herdr-app status` 的 `errors` 应为空。

## 排障经验

- mod 的 `localStorage` 按 props 分份保存在 `~/.config/herdr-app/data/<mod>/store-<hash>.json`，浮层副本与侧边栏副本互不可见。需要跨副本读取的状态用 `shared()` / `setShared()`。
- `Textarea` 每次回车都会触发 `submit` 事件；只有 `⌘↵` / `Ctrl+↵` 时 `event.secondary` 为真。
- `<mod>.<command>`（命令面板或 `herdr-app do`）只送达正在显示、并在 `nextCommand()` 上等待的副本。
- 程序没有设置终端标题时，`PaneInfo.title` 是终端地址（如 `t2g`），不能当作名称显示；`main.js` 的 `termLabel()` 已排除这种情况，Herdr 自带的 `tabs`、`agents` mod 也用 `live !== terminal` 做同样判断。
- 在多目录一侧打开已有工作区（`restore`）或创建工作区时，`store.save` 会把它写进侧边栏保存的列表 `shared("arc.workspaces")`。截图或试验用的临时工作区要用 `store.remove({ machine, key: "multi:<id>" })` 移除。
- 只复制 `workspaces.js` 等被导入的文件不会触发热加载，复制后需 `touch ~/.config/herdr-app/mods/<name>/main.js`。
- herdr 的 `exec` 不会展开 `cwd` 里的 `~`，传入 `~/x` 时 git 命令会失败。最近使用列表里可能存有这种旧路径，所以 `createGitClient` 的 `git()` 先用该机器的主目录替换开头的 `~`。
- 在 sh 脚本里，`${target#~/}` 中的 `~` 会被展开成家目录，导致 `~/x` 形式的路径匹配不上。旧的列目录脚本因此无法进入 `~/...` 路径（macOS 的 sh 和 dash 都已验证）。应写成 `case "$target" in "~/"*) target="$HOME/${target#"~/"}" ;; esac`。
