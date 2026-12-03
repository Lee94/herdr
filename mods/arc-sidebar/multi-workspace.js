// The "多个目录" side of the "新建工作区" window, and the window that manages a
// multi-folder workspace once it exists. Creating one is ticking folders in the
// folder picker (picker-view.js); each becomes a project named after its folder.
// The root of an existing workspace shows in the picker too, and opens it.
// (test/workspaces.mjs runs this file with its imports replaced: keep each one
// on a single line, and add what a new import brings to the test's bindings.)

import { div, svg } from "gpui-kit";
import { v_flex, h_flex, Input, InputState } from "gpui-base";
import { exec, knownAgents, run, closeOverlay, theme } from "herdr";
import { agentArguments, createGitClient, createWorkspaceClient } from "./workspaces.js";
import { FolderPicker, PICKER_ICONS, rememberFolder } from "./picker-view.js";
import { BranchSelect, worktreeSwitch } from "./branch-select.js";
import { defaultWorkspaceName, dirTarget, displayPath, normFolder, projectAliases } from "./folder-picker.js";

const operate = createWorkspaceClient(exec);
const gitClient = createGitClient(exec);
const DEFAULT_STORAGE = "~/.local/share/herdr/workspaces";

export class MultiWorkspace {
  constructor(p, cx, store) {
    this.p = p;
    this.cx = cx;
    this.store = store;
    this.machine = p.machine ?? null;
    this.handle = cx.focus_handle();
    this.workspace = p.workspace ?? null;
    this.mode = this.workspace?.mode ?? (p.projects ? "worktree" : "link");
    this.busy = false;
    this.error = "";
    this.confirmCleanup = false;
    this.allowPartial = false;
    this.showStorage = false;
    this.agents = [];
    this.selected = [];
    this.repairs = new Map();
    this.picker = null;
    this.name = this.input(this.workspace?.name ?? "", this.workspace ? "工作区名称" : "工作区名称（可选，默认用所选文件夹名）");
    this.storage = this.input("", `存放目录，默认 ${DEFAULT_STORAGE}`);
    this.branch = this.input("", "新分支名，如 payment-v2");
    // The ticked folders' repositories, by normFolder key: undefined while read, null when not one.
    this.repos = new Map();
    // The branch each worktree starts from, picked in its folder's tag, by normFolder
    // key; not there (or "") is the repository's own default.
    this.bases = new Map();
    // A dropdown for each folder's tag, by normFolder key.
    this.selects = new Map();
    this.branch.on("submit", () => this.create());
    this.name.on("submit", () => (this.workspace ? this.save() : this.create()));
    if (this.workspace) {
      this.handle.focus();
      this.refresh();
    } else {
      this.startPicking(p.projects ?? [], cx);
    }
    cx.spawn(async (cx) => {
      try {
        this.agents = (await knownAgents({ on: this.machine })).filter((agent) => agent.installed);
      } catch (error) {
        this.agentError = String(error?.message ?? error);
      }
      cx.notify();
    });
  }

  input(value, placeholder) {
    const state = InputState.new({ value, placeholder });
    state.on("change", () => this.cx.notify());
    return state;
  }

  // Creating: the picker, ticked with `projects` (a task copy of another workspace).
  startPicking(projects, cx) {
    this.selected = projects.filter((project) => project?.sourcePath).map((project) => ({
      path: project.sourcePath, alias: project.alias ?? "",
    }));
    if (!this.picker) {
      this.picker = new FolderPicker(cx ?? this.cx, {
        id: "mp",
        machine: this.machine,
        recents: () => this.store.recents?.(this.machine) ?? [],
        checked: (row) => this.isSelected(row.path),
        onPick: (row, event, cx) => this.pick(row, event, cx),
        // The storage folder exists only once a workspace has been made in it.
        emptyNote: (target) => {
          const home = this.picker?.userHome ?? "";
          const storage = dirTarget(`${this.storage.value().trim() || DEFAULT_STORAGE}/`);
          return normFolder(this.machine, displayPath(target, home)) === normFolder(this.machine, displayPath(storage, home))
            ? "还没有多项目工作区"
            : "";
        },
      });
    }
    this.loadRepos();
    this.picker.focus();
  }

  setMode(mode, cx) {
    if (this.busy || this.mode === mode) return;
    this.mode = mode;
    this.error = "";
    for (const select of this.selects.values()) select.close(cx);
    this.loadRepos();
    (cx ?? this.cx).notify();
  }

  // The dropdown behind a ticked folder's tag. Made while its branches are read
  // (loadRepos), as its field cannot be made during a render.
  selectFor(item) {
    const key = normFolder(this.machine, item.path);
    let select = this.selects.get(key);
    if (!select) {
      select = new BranchSelect(this.cx, {
        id: `multi-base-${this.selects.size}`,
        repos: () => (this.repos.get(key) ? [this.repos.get(key)] : []),
        value: () => this.baseOf(key),
        defaultEntry: () => ({ label: "仓库的默认分支", detail: this.repos.get(key)?.defaultBase ?? "" }),
        defaultName: () => this.repos.get(key)?.defaultBase ?? "",
        loading: () => this.repos.get(key) === undefined,
        onPick: (name, cx) => {
          this.bases.set(key, name);
          this.error = "";
          cx.notify();
        },
      });
      this.selects.set(key, select);
    }
    return select;
  }

  baseOf(key) {
    return this.bases.get(key) ?? "";
  }

  // An open dropdown takes ↑↓ and Escape. Answers whether one took the key.
  selectKey(event, cx) {
    return [...this.selects.values()].some((select) => select.key(event, cx));
  }

  // Reads the ticked folders' branches for the base-branch dropdown, each once.
  loadRepos() {
    if (this.mode !== "worktree" || this.workspace) return;
    for (const item of this.selected) {
      const key = normFolder(this.machine, item.path);
      this.selectFor(item);
      if (this.repos.has(key)) continue;
      this.repos.set(key, undefined);
      this.cx.spawn(async () => {
        let info = null;
        try {
          info = await gitClient.inspectRepo(item.path, this.machine);
        } catch {}
        this.repos.set(key, info);
        this.cx.notify();
      });
    }
  }

  selectedRepos() {
    const aliases = projectAliases(this.selected);
    return this.selected.map((item, index) => {
      const key = normFolder(this.machine, item.path);
      return { alias: aliases[index], info: this.repos.get(key), base: this.baseOf(key) };
    });
  }

  // The ticked repositories that do not have the branch picked for them. A tag
  // lists only its own repository's branches, so this is one gone since it was read.
  missingBase() {
    return this.selectedRepos()
      .filter((repo) => repo.info && repo.base && !repo.info.refs.some((ref) => ref.name === repo.base));
  }

  missingText(missing) {
    const bases = new Set(missing.map((repo) => repo.base));
    return bases.size === 1
      ? `${missing.map((repo) => repo.alias).join("、")} 没有分支 ${missing[0].base}`
      : missing.map((repo) => `${repo.alias} 没有分支 ${repo.base}`).join("；");
  }

  focus() {
    if (this.workspace || !this.picker) this.handle.focus();
    else this.picker.focus();
  }

  // ↑↓ and Tab go to the picker while creating. Answers whether a key was taken.
  key(event, cx) {
    return !this.workspace && Boolean(this.picker?.key(event, cx));
  }

  isSelected(path) {
    const key = normFolder(this.machine, path);
    return this.selected.some((item) => normFolder(this.machine, item.path) === key);
  }

  toggle(row) {
    if (this.busy || !row?.path) return;
    const key = normFolder(this.machine, row.path);
    const at = this.selected.findIndex((item) => normFolder(this.machine, item.path) === key);
    if (at >= 0) this.selected.splice(at, 1);
    else this.selected.push({ path: row.path, git: row.git, branch: row.branch });
    this.error = "";
    this.loadRepos();
    this.cx.notify();
  }

  // Enter or a click in the picker: ⌘↵ creates, a workspace's root opens it,
  // a folder is ticked or unticked.
  pick(row, event = {}, cx) {
    if (this.busy) return;
    if (event.secondary) return this.create();
    if (row?.ws) return this.restore(row.path);
    if (row) return this.toggle(row);
    const typed = this.picker.text.trim();
    if (!typed) return;
    (cx ?? this.cx).spawn(async () => {
      try {
        const folder = await this.picker.resolveTyped();
        if (folder?.ws) this.restore(folder.path);
        else if (folder && !this.isSelected(folder.path)) this.toggle(folder);
      } catch {
        this.error = `找不到文件夹 ${typed}`;
        this.cx.notify();
      }
    });
  }

  async perform(action) {
    if (this.busy) return;
    this.busy = true;
    this.handle.focus();
    this.error = "";
    this.cx.notify();
    try {
      await action();
    } catch (error) {
      this.error = String(error?.message ?? error);
    } finally {
      this.busy = false;
      this.cx.notify();
    }
  }

  remember(ws) {
    this.workspace = this.store.save(ws);
    this.mode = ws.mode;
    this.allowPartial = false;
    this.name.set_value(ws.name);
    // A link that broke can be pointed at the folder's new place.
    for (const project of ws.projects) {
      if (project.type !== "symlink") continue;
      const state = this.repairs.get(project.alias) ?? this.input("", "项目的新路径");
      state.set_value(project.sourcePath ?? "");
      this.repairs.set(project.alias, state);
    }
  }

  refresh() {
    this.cx.spawn(() => this.perform(async () => {
      this.remember(await operate("inspect", this.workspace, this.machine));
    }));
  }

  restore(rootPath) {
    this.cx.spawn(() => this.perform(async () => {
      this.remember(await operate("import", { rootPath }, this.machine));
    }));
  }

  create() {
    if (this.workspace) return;
    this.cx.spawn(() => this.perform(async () => {
      if (!this.selected.length) throw new Error("请至少勾选一个文件夹。");
      const branch = this.branch.value().trim();
      if (this.mode === "worktree" && !branch) throw new Error("请输入新分支名。");
      const missing = this.mode === "worktree" ? this.missingBase() : [];
      if (missing.length) throw new Error(`${this.missingText(missing)}，请点文件夹标签里的分支另选。`);
      const aliases = projectAliases(this.selected);
      const ws = await operate("prepare", {
        name: this.name.value().trim() || defaultWorkspaceName(aliases),
        mode: this.mode,
        storagePath: this.storage.value().trim(),
        branch,
        projects: this.selected.map((item, index) => {
          const base = this.mode === "worktree" ? this.baseOf(normFolder(this.machine, item.path)) : "";
          return { sourcePath: item.path, alias: aliases[index], ...(base ? { base } : {}) };
        }),
      }, this.machine);
      for (const item of this.selected) rememberFolder(this.machine, item.path);
      this.remember(ws);
      this.remember(await operate("apply", ws, this.machine));
    }));
  }

  retry() {
    this.cx.spawn(() => this.perform(async () => {
      this.remember(await operate("apply", this.workspace, this.machine));
    }));
  }

  save() {
    this.cx.spawn(() => this.perform(async () => {
      this.remember(await operate("update", { ...this.workspace, name: this.name.value() }, this.machine));
    }));
  }

  open(agent) {
    this.cx.spawn(() => this.perform(async () => {
      const ws = await operate("inspect", this.workspace, this.machine);
      const allowPartial = this.allowPartial;
      this.remember(ws);
      this.allowPartial = allowPartial;
      if (ws.status === "cleaning" || !ws.projects.some((project) => project.status === "ready")) throw new Error("没有可打开的项目。请先重试，或等清理完成。");
      if (ws.status !== "ready" && !allowPartial) throw new Error("创建未完成。请重试，或选择只打开就绪项目。");
      const argv = agent ? agentArguments(agent, ws) : undefined;
      this.store.pending(ws);
      run("space.new", { machine: this.machine ?? "", folder: ws.rootPath, name: ws.name, ...(argv ? { argv } : {}) });
      closeOverlay(this.p.overlay);
    }));
  }

  repair(project) {
    this.cx.spawn(() => this.perform(async () => {
      this.remember(await operate("repair-link", {
        ...this.workspace, alias: project.alias, sourcePath: this.repairs.get(project.alias)?.value() ?? "",
      }, this.machine));
    }));
  }

  cleanup() {
    this.cx.spawn(() => this.perform(async () => {
      if (this.store.hasTerminals(this.workspace)) throw new Error("请先关闭这个工作区的终端和 Agent，再删除目录。");
      await operate("cleanup", this.workspace, this.machine);
      this.store.remove(this.workspace);
      closeOverlay(this.p.overlay);
    }));
  }

  // A new workspace of worktrees from the same projects.
  clone(cx) {
    const projects = this.workspace.projects.map((project) => ({ alias: project.alias, sourcePath: project.sourcePath }));
    this.workspace = null;
    this.mode = "worktree";
    this.bases.clear();
    this.name.set_value("");
    this.branch.set_value("");
    this.confirmCleanup = false;
    this.allowPartial = false;
    this.error = "";
    this.startPicking(projects, cx);
    this.cx.notify();
  }

  button(id, text, action, primary = false, disabled = false, danger = false) {
    const t = theme();
    return h_flex().id(`multi-${id}`).h(30).px(10).items_center().rounded(6)
      .border_1().border_color(danger ? t.blocked : primary ? t.solid : t.input).bg(primary ? t.solid : t.raised)
      .text_size(12).text_color(danger ? t.blocked : primary ? t.solid_foreground : t.foreground)
      .when(disabled || this.busy, (el) => el.opacity(0.5))
      .when(!disabled && !this.busy, (el) => el.cursor_pointer().hover((s) => s.bg(primary ? t.accent : t.hover)).on_click(action))
      .child(text);
  }

  textButton(id, text, action, active = false) {
    const t = theme();
    return div().id(`multi-${id}`).flex_none().text_size(11.5).text_color(active ? t.accent : t.muted)
      .when(!this.busy, (el) => el.cursor_pointer().hover((s) => s.text_color(t.foreground)).on_click(action))
      .child(text);
  }

  statusText(status) {
    return {
      ready: "就绪",
      incomplete: "未完成",
      cleaning: "清理中",
      pending: "等待",
      creating: "创建中",
      failed: "失败",
      removed: "已移除",
    }[status] ?? status ?? "";
  }

  field(state, grow = true) {
    const t = theme();
    const control = this.busy ? div().child(state.value()).opacity(0.7) : Input.new(state);
    return control.h(32).px(10).items_center().rounded(7).border_1().border_color(t.input)
      .bg(t.background).text_color(t.foreground).text_size(13).when(grow, (el) => el.flex_1().min_w(0));
  }

  // The branch a ticked repository's worktree starts from, in its chip; a click picks another.
  renderBase(item, alias) {
    const key = normFolder(this.machine, item.path);
    const select = this.selects.get(key);
    if (!select) return null;
    const info = this.repos.get(key);
    const base = this.baseOf(key);
    const missing = Boolean(info && base && !info.refs.some((ref) => ref.name === base));
    const label = base || info?.defaultBase || "默认分支";
    return select.renderTag({
      label,
      tone: missing ? "missing" : base ? "chosen" : "default",
      tip: missing
        ? `${alias} 没有分支 ${base}，点击另选`
        : `${alias} 从${base ? "" : "默认分支 "}${label} 新建 worktree，点击另选`,
    });
  }

  // The ticked folders, as removable chips under the list; with worktrees on,
  // each repository's chip carries the branch its worktree starts from.
  renderSelected() {
    const t = theme();
    const aliases = projectAliases(this.selected);
    const home = this.picker?.userHome ?? "";
    const worktree = this.mode === "worktree";
    if (!this.selected.length) return null;
    return h_flex().id("multi-selected").flex_none().flex_wrap().gap(6).items_center().min_h(26).max_h(64).overflow_y_scroll()
      .child(div().flex_none().text_size(11.5).text_color(t.dim).child(`已选 ${this.selected.length} 个`))
      .children(this.selected.map((item, index) => {
        const info = this.repos.get(normFolder(this.machine, item.path));
        const notRepo = worktree && (item.git === false || info === null);
        const tag = worktree && !notRepo ? this.renderBase(item, aliases[index]) : null;
        return h_flex().id(`multi-chip-${index}`).flex_none().h(24).pl(8).pr(3).gap(5).items_center().rounded(6)
          .border_1().border_color(notRepo ? t.blocked : t.border).bg(t.raised).text_size(12)
          .tooltip(notRepo ? `${displayPath(item.path, home)}：不是 Git 仓库，无法新建 worktree` : displayPath(item.path, home))
          .child(svg(item.git || info ? PICKER_ICONS.folderGit : PICKER_ICONS.folder).size(13).flex_none().text_color(notRepo ? t.blocked : t.muted))
          .child(div().text_color(notRepo ? t.blocked : t.foreground).child(aliases[index]))
          .when(Boolean(tag), (el) => el.child(tag))
          .child(h_flex().id(`multi-unpick-${index}`).flex_none().size(18).items_center().justify_center().rounded(4)
            .text_color(t.dim)
            .when(!this.busy, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click(() => this.toggle(item)))
            .child(svg(PICKER_ICONS.remove).size(11)));
      }));
  }

  renderCreate(t) {
    const storage = this.storage.value().trim() || DEFAULT_STORAGE;
    const worktree = this.mode === "worktree";
    const missing = worktree ? this.missingBase() : [];
    return [
      // The name and the worktree switch first, as on the "单个目录" side.
      h_flex().flex_none().gap(8).items_center()
        .child(this.field(this.name))
        .child(worktreeSwitch("multi-worktree", worktree, (on, cx) => this.setMode(on ? "worktree" : "link", cx), {
          disabled: this.busy,
          tip: "开启后每个 Git 仓库各建一个 worktree，放在工作区里，分支已存在时直接检出它，原仓库里未提交的改动不会带过去；关闭时用软链接放入原目录，改动直接写进原目录",
        })),
      this.picker.renderSearch(),
      this.picker.renderList(),
      this.renderSelected(),
      worktree ? this.field(this.branch, false) : null,
      this.showStorage ? this.field(this.storage, false) : null,
      h_flex().flex_none().gap(12).items_center()
        // Only a branch some repository lacks is said here; the rest is in tooltips.
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.blocked)
          .when(missing.length > 0, (el) => el.child(`${this.missingText(missing)}，点文件夹标签里的分支另选`)))
        .child(div().id("multi-storage-where").flex_none().tooltip(`工作区建在 ${storage}`)
          .child(this.textButton("storage", this.showStorage ? "收起存放目录" : "存放目录", () => {
            this.showStorage = !this.showStorage;
            this.cx.notify();
          }, this.showStorage)))
        .child(this.textButton("existing", "打开已有工作区…", (_e, cx) => {
          this.picker.setPath(`${storage.replace(/[\\/]+$/, "")}/`, cx ?? this.cx);
          this.picker.focus();
        })),
    ].filter(Boolean);
  }

  renderProject(project, t) {
    const meta = [
      project.sourcePath,
      project.branch ? `分支 ${project.branch}` : "",
      project.base ? `基准 ${project.base}` : "",
    ].filter(Boolean).join(" · ");
    const repair = this.repairs.get(project.alias);
    return v_flex().id(`multi-project-${project.alias}`).flex_none().p(8).gap(6).rounded(7).border_1().border_color(t.border).bg(t.background)
      .child(h_flex().gap(6).items_center()
        .child(div().flex_1().min_w(0).truncate().font_medium().child(project.alias))
        .child(div().flex_none().text_size(11)
          .text_color(project.status === "ready" ? t.done : project.status === "failed" ? t.blocked : t.working)
          .child(this.statusText(project.status))))
      .child(div().min_w(0).truncate().text_size(11).text_color(t.dim)
        .tooltip(project.path ? `工作区路径 ${project.path}` : "")
        .child(meta))
      .when(Boolean(project.error), (el) => el.child(div().text_size(12).text_color(t.blocked).child(project.error ?? "")))
      .when(Boolean(repair) && project.status !== "ready" && this.workspace?.status !== "cleaning", (el) => el
        .child(h_flex().gap(6).child(this.field(repair))
          .child(this.button(`repair-${project.alias}`, "修复链接", () => this.repair(project)))));
  }

  renderManage(t) {
    const ws = this.workspace;
    return [
      this.field(this.name, false),
      div().min_w(0).truncate().text_size(11).text_color(t.dim).child(`${ws.rootPath} · ${this.statusText(ws.status)}`),
      div().text_size(11).font_medium().text_color(t.dim).child("项目"),
      v_flex().id("multi-project-list").flex_1().min_h(0).gap(6).overflow_y_scrollbar().mode("always")
        .children(ws.projects.map((project) => this.renderProject(project, t))),
    ];
  }

  render() {
    const t = theme();
    const ws = this.workspace;
    const creating = !ws && Boolean(this.picker);
    return v_flex().id("multi-workspace-dialog").track_focus(this.handle)
      .on_key_down((event, cx) => {
        // An open branch dropdown takes ↑↓ and Escape before the window does.
        if (this.selectKey(event, cx)) {
          cx.stop_propagation();
          return;
        }
        if (event.key === "escape") {
          cx.stop_propagation();
          if (!this.busy) closeOverlay(this.p.overlay);
          return;
        }
        this.key(event, cx);
      })
      .size_full().min_h(0).p(16).gap(10).bg(t.popover).text_color(t.foreground).text_size(13)
      // Inside the "新建工作区" window the window draws the title.
      .when(!this.p.embedded, (el) => el.child(h_flex().items_center().gap(8)
        .child(div().flex_1().font_semibold().text_size(16).child(ws ? "多项目工作区" : "新建多项目工作区"))
        .child(div().text_size(11).text_color(t.dim).child(this.machine ?? "本机"))))
      .children(creating ? this.renderCreate(t) : ws ? this.renderManage(t) : [])
      .when(Boolean(ws?.warning), (el) => el.child(div().text_size(12).text_color(t.working).child(ws?.warning ?? "")))
      .when(Boolean(this.error), (el) => el.child(div().flex_none().text_size(12).text_color(t.blocked).child(this.error)))
      .when(this.busy, (el) => el.child(div().flex_none().text_size(12).text_color(t.working).child("正在处理，请不要关闭窗口。")))
      .when(creating, (el) => el.child(h_flex().flex_none().items_center().gap(14)
        .child(div().flex_1())
        .child(h_flex().gap(8)
          .child(this.button("cancel", "取消", () => closeOverlay(this.p.overlay)))
          .child(this.button("create", this.selected.length ? `创建工作区（${this.selected.length}）` : "创建工作区", () => this.create(), true, !this.selected.length)))))
      .when(Boolean(ws), (el) => el
        .when(ws?.status === "incomplete", (line) => line.child(this.button("partial", this.allowPartial ? "只打开就绪项目" : "允许只打开就绪项目", () => {
          this.allowPartial = !this.allowPartial;
          this.cx.notify();
        }, this.allowPartial)))
        .child(h_flex().flex_none().flex_wrap().gap(6)
          .child(this.button("terminal", "打开终端", () => this.open(), true, ws?.status === "cleaning"))
          .children(this.agents.map((agent, index) => this.button(`agent-${index}`, `启动 ${agent.name}`, () => this.open(agent), false, ws?.status === "cleaning"))))
        .when(Boolean(this.agentError), (line) => line.child(div().text_size(11).text_color(t.dim).child(`无法获取 Agent：${this.agentError}`)))
        .child(h_flex().flex_wrap().gap(6)
          .child(this.button("refresh", "刷新", () => this.refresh()))
          .child(this.button("save", "保存名称", () => this.save(), false, ws?.status === "cleaning"))
          .when(ws?.status !== "ready", (row) => row.child(this.button("retry", "重试", () => this.retry(), false, ws?.status === "cleaning")))
          .child(this.button("clone", "新建任务工作树", (_e, cx) => this.clone(cx), false, ws?.status === "cleaning")))
        .when(this.confirmCleanup, (line) => line.child(div().text_size(12).text_color(t.blocked)
          .child("将删除任务目录。原项目和 Git 分支会保留。有未提交改动或额外文件时会停下。")))
        .child(div().h(1).bg(t.border))
        .child(h_flex().justify_between().gap(8)
          .child(this.button("cleanup", this.confirmCleanup ? "确认删除" : "删除目录", () => {
            if (this.confirmCleanup) this.cleanup();
            else { this.confirmCleanup = true; this.cx.notify(); }
          }, false, false, this.confirmCleanup))
          .child(this.button("close", "关闭", () => closeOverlay(this.p.overlay)))));
  }
}
