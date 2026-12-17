// The "多个目录" side of the "新建工作区" window, and the window that manages a
// multi-folder workspace once it exists. Creating one is ticking folders in the
// folder picker (picker-view.js); each becomes a project named after its folder.
// The root of an existing workspace shows in the picker too, and opens it.
// Managing one is renaming it, and adding folders (ticked in the same picker)
// or deleting them. Terminals and agents start from the sidebar's "+".
// (test/workspaces.mjs runs this file with its imports replaced: keep each one
// on a single line, and add what a new import brings to the test's bindings.)

import { div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Popover } from "gpui-base";
import { exec, closeOverlay, theme, shared, setShared } from "herdr";
import { busyNote, dialogButton, dialogFooter, dialogHeader, fieldBox, linkButton } from "./dialog-kit.js";
import { createGitClient, createWorkspaceClient } from "./workspaces.js";
import { FolderPicker, PICKER_ICONS, rememberFolder } from "./picker-view.js";
import { BranchSelect, worktreeSwitch } from "./branch-select.js";
import { defaultWorkspaceName, dirTarget, displayPath, normFolder, projectAliases } from "./folder-picker.js";
import { TEMPLATES_KEY, templateFromWorkspace, templatesFor, upsertTemplate, withoutTemplate } from "./templates.js";

const operate = createWorkspaceClient(exec);
const gitClient = createGitClient(exec);
const DEFAULT_STORAGE = "~/.local/share/herdr/workspaces";
const ICONS = {
  add: "mods/workspace-chrome/folder-plus.svg",
  plus: "mods/workspace-chrome/plus.svg",
  trash: "mods/arc-sidebar/icons/trash-2.svg",
  branch: "mods/workspace-chrome/git-branch.svg",
  link: "mods/arc-sidebar/icons/link.svg",
  storage: "mods/workspace-chrome/folder.svg",
  workspace: "mods/workspace-chrome/layers.svg",
  template: "mods/workspace-chrome/layers.svg",
  chevron: "mods/workspace-chrome/chevron-down.svg",
  warning: "mods/arc-sidebar/icons/circle-alert.svg",
  bot: "mods/arc-sidebar/icons/bot.svg",
};
const ROW = 32;

// A path under a home folder as ~/…, for showing; the machine's home is not
// known here, so this goes by the usual places.
function shortPath(path) {
  return String(path ?? "").replace(/^(\/Users\/[^/]+|\/home\/[^/]+|\/root)(?=\/|$)/, "~");
}

function parentOf(path) {
  const parts = shortPath(path).replace(/\/+$/, "").split("/");
  parts.pop();
  return parts.join("/") || "/";
}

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
    // Managing: ticking folders to add, and the folder whose deletion waits for a second click.
    this.adding = false;
    this.confirmRemove = null;
    this.showStorage = false;
    this.selected = [];
    this.repairs = new Map();
    this.picker = null;
    // Templates (templates.js, in shared state): the creating form's dropdown,
    // the manager's "保存为模板" name field, and a template whose deletion waits
    // for a second click.
    this.templateOpen = false;
    this.templateAt = 0;
    this.confirmTemplate = null;
    this.templateName = null;
    this.templateNote = "";
    // The field with the keyboard, for its ring.
    this.focused = null;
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
    this.name.on("submit", () => (this.workspace ? this.saveName() : this.create()));
    if (this.workspace && p.adding) {
      // The window that adds folders, opened from the manager, which has just read the workspace.
      this.adding = true;
      this.startPicking([], cx);
    } else if (this.workspace) {
      this.handle.focus();
      this.refresh();
    } else {
      this.startPicking(p.projects ?? [], cx);
    }
  }

  input(value, placeholder) {
    const state = InputState.new({ value, placeholder });
    state.on("change", () => this.cx.notify());
    state.on("focus", () => { this.focused = state; this.cx.notify(); });
    state.on("blur", () => { if (this.focused === state) this.focused = null; this.cx.notify(); });
    return state;
  }

  // Creating: the picker, ticked with `projects` (a worktree copy of another
  // workspace, worktreeCopy), each starting from the base branch it brings.
  startPicking(projects, cx) {
    this.selected = projects.filter((project) => project?.sourcePath).map((project) => ({
      path: project.sourcePath, alias: project.alias ?? "",
    }));
    for (const project of projects) {
      if (project?.sourcePath && project.base) this.bases.set(normFolder(this.machine, project.sourcePath), project.base);
    }
    if (!this.picker) {
      this.picker = new FolderPicker(cx ?? this.cx, {
        id: "mp",
        machine: this.machine,
        recents: () => this.store.recents?.(this.machine) ?? [],
        // While adding, the folders the workspace has show ticked too.
        checked: (row) => this.isSelected(row.path) || Boolean(this.projectAt(row.path)),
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

  // This machine's saved templates. They sit in shared state (templates.js), so
  // one saved in a manager is there in the next "新建工作区" window.
  templates() {
    return templatesFor(shared(TEMPLATES_KEY), this.machine);
  }

  writeTemplates(templates) {
    setShared(TEMPLATES_KEY, templates);
  }

  // A template replaces what is ticked: its folders and aliases, link or
  // worktree mode, and each worktree's base branch. The workspace name and the
  // new branch name stay as they are — every new workspace gives its own.
  applyTemplate(template, cx) {
    if (this.busy || !template || this.workspace) return;
    this.mode = template.mode === "worktree" ? "worktree" : "link";
    this.selected = template.projects.map((project) => ({ path: project.sourcePath, alias: project.alias ?? "" }));
    this.bases.clear();
    for (const project of template.projects) {
      if (project.base) this.bases.set(normFolder(this.machine, project.sourcePath), project.base);
    }
    // The branches are read again: the mode may have just changed, and these
    // are another set of folders.
    this.repos.clear();
    for (const select of this.selects.values()) select.close(cx);
    this.templateOpen = false;
    this.confirmTemplate = null;
    this.templateAt = 0;
    this.error = "";
    this.loadRepos();
    (cx ?? this.cx).notify();
  }

  // The first click asks, the second deletes the template.
  removeTemplate(template, cx) {
    if (this.busy) return;
    if (this.confirmTemplate !== template.id) {
      this.confirmTemplate = template.id;
      (cx ?? this.cx).notify();
      return;
    }
    this.writeTemplates(withoutTemplate(shared(TEMPLATES_KEY), template.id));
    this.confirmTemplate = null;
    if (!this.templates().length) this.templateOpen = false;
    (cx ?? this.cx).notify();
  }

  // An open template menu takes ↑↓, Enter and Escape. Answers whether it took the key.
  templateKey(event, cx) {
    if (!this.templateOpen) return false;
    if (event.key === "escape") {
      this.templateOpen = false;
      this.confirmTemplate = null;
      (cx ?? this.cx).notify();
      return true;
    }
    if (event.key !== "down" && event.key !== "up" && event.key !== "enter") return false;
    const templates = this.templates();
    if (!templates.length) return true;
    if (event.key === "enter") {
      this.applyTemplate(templates[Math.min(this.templateAt, templates.length - 1)], cx);
      return true;
    }
    const step = event.key === "down" ? 1 : -1;
    this.templateAt = (this.templateAt + step + templates.length) % templates.length;
    (cx ?? this.cx).notify();
    return true;
  }

  // Reads the ticked folders' branches for the base-branch dropdown, each once.
  loadRepos() {
    if (this.mode !== "worktree" || (this.workspace && !this.adding)) return;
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

  // The names the ticked folders get; added to a workspace, besides those it has.
  selectedAliases() {
    const taken = this.adding ? (this.workspace?.projects ?? []).map((project) => ({ path: project.sourcePath, alias: project.alias })) : [];
    return projectAliases([...taken, ...this.selected]).slice(taken.length);
  }

  selectedRepos() {
    const aliases = this.selectedAliases();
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

  picking() {
    return Boolean(this.picker) && (!this.workspace || this.adding);
  }

  focus() {
    if (this.picking()) this.picker.focus();
    else this.handle.focus();
  }

  // ↑↓ and Tab go to the picker while ticking folders. Answers whether a key was taken.
  key(event, cx) {
    return this.picking() && Boolean(this.picker.key(event, cx));
  }

  isSelected(path) {
    const key = normFolder(this.machine, path);
    return this.selected.some((item) => normFolder(this.machine, item.path) === key);
  }

  // While adding, the workspace's folder at `path`, if it has one there.
  projectAt(path) {
    if (!this.adding || !this.workspace) return null;
    const key = normFolder(this.machine, path);
    return this.workspace.projects.find((project) => normFolder(this.machine, project.sourcePath) === key) ?? null;
  }

  toggle(row) {
    if (this.busy || !row?.path) return;
    const key = normFolder(this.machine, row.path);
    const had = this.projectAt(row.path);
    if (had) {
      this.error = `${had.alias} 已在这个工作区里`;
      this.cx.notify();
      return;
    }
    const at = this.selected.findIndex((item) => normFolder(this.machine, item.path) === key);
    if (at >= 0) this.selected.splice(at, 1);
    else this.selected.push({ path: row.path, git: row.git, branch: row.branch });
    this.error = "";
    this.loadRepos();
    this.cx.notify();
  }

  // Enter or a click in the picker: ⌘↵ creates (or adds), a workspace's root
  // opens it, a folder is ticked or unticked.
  pick(row, event = {}, cx) {
    if (this.busy) return;
    if (event.secondary) return this.adding ? this.addFolders() : this.create();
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

  // A name typed but not saved yet stays in the field.
  remember(ws) {
    const typed = this.nameChanged() ? this.name.value() : null;
    this.workspace = this.store.save(ws);
    this.mode = ws.mode;
    this.name.set_value(typed ?? ws.name);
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
    if (this.adding) {
      this.error = "不能把另一个多项目工作区加进来";
      this.cx.notify();
      return;
    }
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
      const aliases = this.selectedAliases();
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

  // The name is saved by Enter, or on closing the window.
  nameChanged() {
    const name = this.name.value().trim();
    return Boolean(this.workspace && name && name !== this.workspace.name);
  }

  saveName(then = null) {
    if (!this.nameChanged()) return then?.();
    this.cx.spawn(() => this.perform(async () => {
      this.remember(await operate("update", { ...this.workspace, name: this.name.value().trim() }, this.machine));
      then?.();
    }));
  }

  // "保存为模板" asks for a name in the manager; Enter saves it, Escape cancels.
  startSavingTemplate(cx) {
    const ws = this.workspace;
    if (this.busy || !ws?.projects?.length) return;
    if (!this.templateName) {
      this.templateName = this.input(ws.name, "模板名称");
      this.templateName.on("submit", () => this.saveTemplate());
    }
    this.templateName.set_value(ws.name);
    this.templateNote = "";
    this.error = "";
    (cx ?? this.cx).notify();
    this.templateName.focus();
  }

  cancelTemplate() {
    this.templateName = null;
    this.templateNote = "";
    this.error = "";
    this.handle.focus();
    this.cx.notify();
  }

  // Saves the workspace's folders, aliases, mode and base branches. A template
  // of the same name on this machine is updated rather than added again.
  saveTemplate() {
    const ws = this.workspace;
    if (this.busy || !ws || !this.templateName) return;
    const name = this.templateName.value().trim();
    if (!name) {
      this.error = "请输入模板名称。";
      this.cx.notify();
      return;
    }
    const template = templateFromWorkspace(ws, name);
    if (!template.projects.length) {
      this.error = "这个工作区还没有文件夹，不能保存为模板。";
      this.cx.notify();
      return;
    }
    const existed = this.templates().some((item) => item.name === name);
    this.writeTemplates(upsertTemplate(shared(TEMPLATES_KEY), template));
    this.templateName = null;
    this.templateNote = existed ? `已更新模板「${name}」` : `已保存模板「${name}」`;
    this.error = "";
    this.handle.focus();
    this.cx.notify();
  }

  close() {
    if (this.busy) return;
    this.saveName(() => closeOverlay(this.p.overlay));
  }

  // The workspace's branch, which a folder added to a workspace of worktrees is checked out on.
  workspaceBranch() {
    const ws = this.workspace;
    return ws?.branch || ws?.projects?.find((project) => project.branch)?.branch || "";
  }

  // Adding folders: the picker of the "多个目录" side, in place of the list. The
  // manager is only as tall as its folders, so on its own it hands over to a
  // window of its own (store.openAdding), saving a typed name first.
  startAdding(cx) {
    if (this.busy || !this.workspace) return;
    if (!this.p.embedded && this.store.openAdding) {
      this.saveName(() => {
        this.store.openAdding(this.workspace);
        closeOverlay(this.p.overlay);
      });
      return;
    }
    this.adding = true;
    this.confirmRemove = null;
    this.error = "";
    this.startPicking([], cx);
    (cx ?? this.cx).notify();
  }

  // Back to the list; the window of its own goes back to the manager.
  stopAdding(cx) {
    if (this.p.adding) {
      this.store.openManager?.(this.workspace);
      closeOverlay(this.p.overlay);
      return;
    }
    this.adding = false;
    this.selected = [];
    this.error = "";
    for (const select of this.selects.values()) select.close(cx);
    this.handle.focus();
    (cx ?? this.cx).notify();
  }

  addFolders() {
    if (!this.adding) return;
    this.cx.spawn(() => this.perform(async () => {
      if (!this.selected.length) throw new Error("请至少勾选一个文件夹。");
      const worktree = this.mode === "worktree";
      const missing = worktree ? this.missingBase() : [];
      if (missing.length) throw new Error(`${this.missingText(missing)}，请点文件夹标签里的分支另选。`);
      const aliases = this.selectedAliases();
      const ws = this.workspace;
      const added = await operate("add-projects", {
        id: ws.id,
        rootPath: ws.rootPath,
        projects: this.selected.map((item, index) => {
          const base = worktree ? this.baseOf(normFolder(this.machine, item.path)) : "";
          return { sourcePath: item.path, alias: aliases[index], ...(base ? { base } : {}) };
        }),
      }, this.machine);
      for (const item of this.selected) rememberFolder(this.machine, item.path);
      this.adding = false;
      this.selected = [];
      this.remember(added);
      if (this.p.adding) {
        this.store.openManager?.(this.workspace);
        closeOverlay(this.p.overlay);
      }
    }));
  }

  // The first click asks, the second deletes: a link goes (the folder it points
  // to stays), a worktree is removed (its branch stays).
  removeFolder(project) {
    if (this.busy) return;
    if (this.confirmRemove !== project.alias) {
      this.confirmRemove = project.alias;
      this.error = "";
      this.cx.notify();
      return;
    }
    this.cx.spawn(() => this.perform(async () => {
      if (this.store.hasTerminals(this.workspace, project)) throw new Error(`请先关闭在 ${project.alias} 里打开的终端和 Agent，再删除它。`);
      this.remember(await operate("remove-project", { ...this.workspace, alias: project.alias }, this.machine));
      this.confirmRemove = null;
    }));
  }

  button(id, text, action, opts = {}) {
    return dialogButton(`multi-${id}`, text, action, { ...opts, disabled: Boolean(opts.disabled) || this.busy });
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

  field(state, opts = {}) {
    return fieldBox(state, { ...opts, focused: this.focused === state && !this.busy, readOnly: this.busy })
      .when(opts.grow !== false, (el) => el.flex_1().min_w(0));
  }

  // The branch a ticked repository's worktree starts from, in its row; a click picks another.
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

  // A panel like the picker's list: a heading, then rows that scroll.
  panel(id, heading, action, rows, { grow = false, maxRows = 0 } = {}) {
    const t = theme();
    return v_flex().flex_none().min_h(0).rounded(5).border_1().border_color(t.border).bg(t.background)
      .when(grow, (el) => el.flex_1())
      .child(h_flex().flex_none().h(30).pl(10).pr(4).gap(6).items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(11).font_medium().text_color(t.dim).child(heading))
        .when(Boolean(action), (el) => el.child(action)))
      .child(v_flex().id(id).min_h(0).px(4).pb(4).gap(1).overflow_y_scroll()
        .when(grow, (el) => el.flex_1())
        .when(maxRows > 0, (el) => el.max_h(maxRows * (ROW + 1) + 4))
        .children(rows));
  }

  // The templates of this machine, in the creating form: a dropdown whose rows
  // replace the ticks with a saved set of folders.
  renderTemplatePicker(t) {
    const templates = this.templates();
    if (!templates.length) return null;
    const open = this.templateOpen;
    const trigger = h_flex().id("multi-template-trigger").flex_none().h(30).px(9).gap(6).items_center().rounded(4)
      .border_1().border_color(open ? t.accent : t.input).bg(t.background)
      .cursor_pointer().hover((s) => s.bg(t.hover))
      .tooltip("用保存过的文件夹组合替换当前勾选")
      .child(svg(ICONS.template).size(13).flex_none().text_color(t.dim))
      .child(div().text_size(12).text_color(t.muted).child("从模板创建"))
      .child(svg(ICONS.chevron).size(12).flex_none().text_color(t.dim));
    const menu = () => v_flex().id("multi-template-menu").w(320).max_h(320).p(4).gap(1).rounded(5)
      .border_1().border_color(t.border).bg(t.popover).shadow_lg().text_color(t.foreground)
      .child(div().flex_none().px(8).py(4).text_size(10.5).font_medium().text_color(t.dim).child("从模板创建"))
      .child(v_flex().flex_1().min_h(0).gap(1).overflow_y_scroll()
        .children(templates.map((template) => this.renderTemplate(template, t))));
    return h_flex().flex_none().gap(8).items_center()
      .child(Popover.new("multi-template-pop").anchor("top_left").open(open)
        .on_open_change((value, cx) => {
          this.templateOpen = value;
          this.confirmTemplate = null;
          if (value) this.templateAt = 0;
          cx.notify();
        })
        .trigger(trigger)
        .content(open ? menu() : div()))
      .child(div().text_size(11).text_color(t.dim).child("替换当前勾选的文件夹"));
  }

  renderTemplate(template, t) {
    const asking = this.confirmTemplate === template.id;
    const detail = `${template.projects.length} 个文件夹 · ${template.mode === "worktree" ? "worktree" : "软链接"}`;
    return h_flex().id(`multi-template-${template.id}`).flex_none().min_h(40).px(8).py(5).gap(8).items_center().rounded(4)
      .cursor_pointer().hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => this.applyTemplate(template, cx))
      .child(svg(ICONS.template).size(14).flex_none().text_color(t.muted))
      .child(v_flex().flex_1().min_w(0)
        .child(div().truncate().text_size(12.5).text_color(t.foreground).child(template.name))
        .child(div().truncate().text_size(10.5).text_color(asking ? t.blocked : t.dim)
          .child(asking ? "再次点击右侧图标删除模板" : detail)))
      .child(h_flex().id(`multi-template-delete-${template.id}`).flex_none().size(22)
        .items_center().justify_center().rounded(4).text_color(asking ? t.blocked : t.dim)
        .tooltip(asking ? "再次点击删除这个模板" : "删除模板")
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => {
          cx.stop_propagation();
          this.removeTemplate(template, cx);
        })
        .child(svg(ICONS.trash).size(12)));
  }

  // The ticked folders, one row each, under the list; with worktrees on, each
  // repository's row carries the branch its worktree starts from.
  renderSelected() {
    const t = theme();
    if (!this.selected.length) return null;
    const aliases = this.selectedAliases();
    const home = this.picker?.userHome ?? "";
    const worktree = this.mode === "worktree";
    const rows = this.selected.map((item, index) => {
      const info = this.repos.get(normFolder(this.machine, item.path));
      const notRepo = worktree && (item.git === false || info === null);
      const tag = worktree && !notRepo ? this.renderBase(item, aliases[index]) : null;
      return h_flex().id(`multi-chip-${index}`).flex_none().h(ROW).pl(8).pr(4).gap(8).items_center().rounded(4)
        .hover((s) => s.bg(t.hover))
        .tooltip(displayPath(item.path, home))
        .child(svg(item.git || info ? PICKER_ICONS.folderGit : PICKER_ICONS.folder).size(14).flex_none().text_color(notRepo ? t.blocked : t.muted))
        .child(div().flex_none().max_w(200).truncate().text_color(notRepo ? t.blocked : t.foreground).child(aliases[index]))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(notRepo ? t.blocked : t.dim)
          .child(notRepo ? "不是 Git 仓库，无法新建 worktree" : parentOf(displayPath(item.path, home))))
        .when(Boolean(tag), (el) => el.child(tag))
        .child(h_flex().id(`multi-unpick-${index}`).flex_none().size(22).items_center().justify_center().rounded(4)
          .text_color(t.dim).tooltip("取消勾选")
          .when(!this.busy, (el) => el.cursor_pointer().hover((s) => s.bg(t.raised).text_color(t.foreground))
            .on_click(() => this.toggle(item)))
          .child(svg(PICKER_ICONS.remove).size(12)));
    });
    return this.panel("multi-selected", `已选 ${this.selected.length} 个文件夹`, null, rows, { maxRows: 4 });
  }

  missingLine(missing) {
    const t = theme();
    if (!missing.length) return null;
    return div().flex_none().truncate().text_size(12).text_color(t.blocked)
      .child(`${this.missingText(missing)}，点行里的分支另选`);
  }

  renderCreate() {
    const t = theme();
    const worktree = this.mode === "worktree";
    return [
      // The name and the worktree switch first, as on the "单个目录" side; the branch under them.
      h_flex().flex_none().gap(8).items_center()
        .child(this.field(this.name))
        .child(worktreeSwitch("multi-worktree", worktree, (on, cx) => this.setMode(on ? "worktree" : "link", cx), {
          disabled: this.busy,
          tip: "开启后每个 Git 仓库各建一个 worktree，放在工作区里，分支已存在时直接检出它，原仓库里未提交的改动不会带过去；关闭时用软链接放入原目录，改动直接写进原目录",
        })),
      worktree ? this.field(this.branch, { icon: ICONS.branch, grow: false }).flex_none() : null,
      this.renderTemplatePicker(t),
      this.picker.renderSearch(),
      this.picker.renderList(),
      this.renderSelected(),
      this.showStorage ? this.field(this.storage, { icon: ICONS.storage, grow: false }).flex_none() : null,
      this.missingLine(worktree ? this.missingBase() : []),
    ].filter(Boolean);
  }

  renderProject(project, t) {
    const repair = this.repairs.get(project.alias);
    const asking = this.confirmRemove === project.alias;
    const cleaning = this.workspace?.status === "cleaning";
    const ready = project.status === "ready";
    const tip = [`来源 ${project.sourcePath}`, project.path ? `工作区里 ${project.path}` : ""].filter(Boolean).join("\n");
    if (asking) {
      return h_flex().id(`multi-project-${project.alias}`).flex_none().min_h(ROW + 8).px(8).py(4).gap(8).items_center().rounded(4)
        .border_1().border_color(t.blocked)
        .child(svg(ICONS.trash).size(13).flex_none().text_color(t.blocked))
        .child(div().flex_1().min_w(0).text_size(12).text_color(t.foreground).child(project.type === "worktree"
          ? `删除 ${project.alias} 的 worktree？分支 ${project.branch ?? ""} 保留，有未提交的改动时会停下。`
          : `移除 ${project.alias} 的链接？原文件夹不受影响。`))
        .child(this.button(`remove-cancel-${project.alias}`, "取消", () => {
          this.confirmRemove = null;
          this.cx.notify();
        }, { small: true }))
        .child(this.button(`remove-confirm-${project.alias}`, "删除", () => this.removeFolder(project), { danger: true, small: true }));
    }
    return v_flex().id(`multi-project-${project.alias}`).flex_none().rounded(4)
      .child(h_flex().h(ROW).pl(8).pr(4).gap(8).items_center().rounded(4)
        .hover((s) => s.bg(t.hover))
        .tooltip(tip)
        .child(svg(project.type === "worktree" ? PICKER_ICONS.folderGit : ICONS.link).size(14).flex_none().text_color(ready ? t.muted : t.blocked))
        .child(div().flex_none().max_w(200).truncate().text_color(t.foreground).child(project.alias))
        .when(project.origin === "agent", (el) => el.child(svg(ICONS.bot).size(12).flex_none()
          .text_color(t.dim).tooltip("由 Agent 添加")))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(parentOf(project.sourcePath)))
        .when(Boolean(project.base), (el) => el.child(div().flex_none().max_w(170).truncate().text_size(11.5).text_color(t.dim)
          .child(`基于 ${project.base}`)))
        .when(!ready, (el) => el.child(div().flex_none().text_size(11.5)
          .text_color(project.status === "failed" ? t.blocked : t.working)
          .child(this.statusText(project.status))))
        .when(!cleaning, (el) => el.child(h_flex().id(`multi-delete-${project.alias}`).flex_none().size(22)
          .items_center().justify_center().rounded(4).text_color(t.dim)
          .tooltip("删除文件夹")
          .when(!this.busy, (b) => b.cursor_pointer().hover((s) => s.bg(t.raised).text_color(t.blocked))
            .on_click(() => this.removeFolder(project)))
          .child(svg(ICONS.trash).size(13)))))
      .when(Boolean(project.error), (el) => el.child(div().pl(30).pr(8).pb(6).text_size(11.5).text_color(t.blocked).child(project.error ?? "")))
      .when(Boolean(repair) && !ready && !cleaning, (el) => el
        .child(h_flex().pl(30).pr(4).pb(6).gap(6).items_center()
          .child(this.field(repair))
          .child(this.button(`repair-${project.alias}`, "修复链接", () => this.repair(project)))));
  }

  chip(icon, text, color = null) {
    const t = theme();
    return h_flex().flex_none().h(22).px(7).gap(5).items_center().rounded(4)
      .bg(t.raised).border_1().border_color(t.border).text_size(11.5).text_color(color ?? t.muted)
      .when(Boolean(icon), (el) => el.child(svg(icon).size(11).flex_none()))
      .child(text);
  }

  renderManage(t) {
    const ws = this.workspace;
    const cleaning = ws.status === "cleaning";
    const worktree = ws.mode === "worktree";
    const dot = ws.status === "ready" ? t.done : cleaning ? t.working : t.blocked;
    return [
      this.field(this.name, {
        grow: false,
        trailing: this.nameChanged() ? div().flex_none().text_size(11).text_color(t.dim).child("回车保存") : null,
      }).flex_none(),
      h_flex().flex_none().gap(6).items_center()
        .child(worktree
          ? this.chip(ICONS.branch, `worktree · ${this.workspaceBranch() || "未知分支"}`)
          : this.chip(ICONS.link, "软链接原目录"))
        .child(h_flex().flex_none().h(22).px(7).gap(6).items_center().rounded(4).bg(t.raised).border_1().border_color(t.border)
          .text_size(11.5).text_color(t.muted)
          .child(div().size(6).rounded(3).bg(dot))
          .child(this.statusText(ws.status)))
        .child(div().id("multi-root").flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim)
          .tooltip(ws.rootPath).child(shortPath(ws.rootPath))),
      // Saving the folders as a template: the name field appears here, under
      // the workspace's own name.
      this.templateName ? h_flex().flex_none().gap(6).items_center()
        .child(this.field(this.templateName, { icon: ICONS.template }))
        .child(this.button("template-confirm", "保存", () => this.saveTemplate(), { primary: true }))
        .child(this.button("template-cancel", "取消", () => this.cancelTemplate()))
        : null,
      this.templateNote
        ? div().flex_none().text_size(11.5).text_color(t.done).child(this.templateNote)
        : null,
      this.panel("multi-project-list", `文件夹 · ${ws.projects.length}`,
        linkButton("multi-add", ICONS.plus, "添加文件夹", (_e, cx) => this.startAdding(cx), { disabled: this.busy || cleaning }),
        ws.projects.length
          ? ws.projects.map((project) => this.renderProject(project, t))
          : [div().px(6).py(8).text_size(12).text_color(t.dim).child("还没有文件夹，点右上角「添加文件夹」。")],
        { grow: true }),
    ].filter(Boolean);
  }

  // Ticking folders to add: the picker, and what they will be.
  renderAdding() {
    return [
      this.picker.renderSearch(),
      this.picker.renderList(),
      this.renderSelected(),
      this.missingLine(this.mode === "worktree" ? this.missingBase() : []),
    ].filter(Boolean);
  }

  renderFooter(t, ws, creating) {
    const busy = this.busy ? busyNote("正在处理，请不要关闭窗口") : null;
    if (creating) {
      const storage = this.storage.value().trim() || DEFAULT_STORAGE;
      return dialogFooter(busy ? [busy] : [
        linkButton("multi-storage", ICONS.storage, "存放目录", () => {
          this.showStorage = !this.showStorage;
          this.cx.notify();
        }, { active: this.showStorage, tip: `工作区建在 ${storage}` }),
        linkButton("multi-existing", ICONS.workspace, "打开已有工作区…", (_e, cx) => {
          this.picker.setPath(`${storage.replace(/[\\/]+$/, "")}/`, cx ?? this.cx);
          this.picker.focus();
        }),
      ], [
        this.button("cancel", "取消", () => closeOverlay(this.p.overlay)),
        this.button("create", this.selected.length ? `创建工作区（${this.selected.length}）` : "创建工作区", () => this.create(), { primary: true, disabled: !this.selected.length }),
      ]);
    }
    if (!ws) return null;
    if (this.adding) {
      const branch = this.workspaceBranch();
      return dialogFooter([busy ?? div().min_w(0).truncate().text_size(11.5).text_color(t.dim)
        .child(this.mode === "worktree" ? `每个 Git 仓库在分支 ${branch || "（未知）"} 上新建 worktree` : "用软链接放入原目录")], [
        this.button("add-cancel", "取消", (_e, cx) => this.stopAdding(cx)),
        this.button("add-confirm", this.selected.length ? `添加文件夹（${this.selected.length}）` : "添加文件夹", () => this.addFolders(), { primary: true, disabled: !this.selected.length }),
      ]);
    }
    const unfinished = ws.status !== "ready" && ws.status !== "cleaning";
    return dialogFooter([busy ?? linkButton("multi-template-save", ICONS.template, "保存为模板",
      (_e, cx) => this.startSavingTemplate(cx), {
        disabled: this.busy || ws.status === "cleaning" || !ws.projects.length,
        tip: "把这个工作区的文件夹、别名和基准分支保存起来，下次创建时套用",
      })], [
      unfinished ? this.button("retry", "重试", () => this.retry()) : null,
      this.button("close", "关闭", () => this.close(), { primary: !unfinished }),
    ]);
  }

  render() {
    const t = theme();
    const ws = this.workspace;
    const creating = !ws && Boolean(this.picker);
    const body = creating ? this.renderCreate() : ws && this.adding ? this.renderAdding() : ws ? this.renderManage(t) : [];
    return v_flex().id("multi-workspace-dialog").track_focus(this.handle)
      .on_key_down((event, cx) => {
        // An open branch dropdown takes ↑↓ and Escape before the window does.
        if (this.selectKey(event, cx)) {
          cx.stop_propagation();
          return;
        }
        if (this.templateKey(event, cx)) {
          cx.stop_propagation();
          return;
        }
        if (event.key === "escape") {
          cx.stop_propagation();
          if (this.busy) return;
          if (this.templateName) this.cancelTemplate();
          else if (this.adding) this.stopAdding(cx);
          else if (this.confirmRemove) { this.confirmRemove = null; cx.notify(); }
          else if (ws) this.close();
          else closeOverlay(this.p.overlay);
          return;
        }
        this.key(event, cx);
      })
      .size_full().min_h(0).bg(t.popover).text_color(t.foreground).text_size(13)
      // Inside the "新建工作区" window the window draws the header.
      .when(!this.p.embedded, (el) => el.child(dialogHeader({
        icon: ws ? ICONS.workspace : ICONS.add,
        title: ws ? (this.adding ? "添加文件夹" : "多项目工作区") : "新建多项目工作区",
        machine: this.machine,
      })))
      .child(v_flex().flex_1().min_h(0).p(16).gap(10)
        .children(body)
        .when(Boolean(ws?.warning), (el) => el.child(div().flex_none().text_size(12).text_color(t.working).child(ws?.warning ?? "")))
        .when(Boolean(this.error), (el) => el.child(h_flex().flex_none().gap(6).items_center().text_size(12).text_color(t.blocked)
          .child(svg(ICONS.warning).size(13).flex_none())
          .child(div().flex_1().min_w(0).child(this.error)))))
      .child(this.renderFooter(t, ws, creating));
  }
}
