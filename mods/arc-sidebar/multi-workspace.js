import { div } from "gpui-kit";
import { v_flex, h_flex, Input, InputState } from "gpui-base";
import { exec, knownAgents, pickFolder, run, closeOverlay, theme } from "herdr";
import { agentArguments, createGitClient, createWorkspaceClient } from "./workspaces.js";

const operate = createWorkspaceClient(exec);
const gitClient = createGitClient(exec);

export class MultiWorkspace {
  constructor(p, cx, store) {
    this.p = p;
    this.cx = cx;
    this.store = store;
    this.handle = cx.focus_handle();
    this.handle.focus();
    this.workspace = p.workspace ?? null;
    this.mode = this.workspace?.mode ?? (p.projects ? "worktree" : "link");
    this.busy = false;
    this.error = "";
    this.confirmCleanup = false;
    this.allowPartial = false;
    this.showBranchOverrides = false;
    this.agents = [];
    this.name = this.input(this.workspace?.name ?? "", "工作区名称");
    this.description = this.input(this.workspace?.description ?? "", "任务说明（可选）");
    this.storage = this.input("", "存放目录（可选，默认 ~/.local/share/herdr/workspaces）");
    this.restorePath = this.input("", "已有工作区的根目录");
    this.branch = this.input("", "默认分支，如 payment-v2");
    this.rows = [];
    for (const project of this.workspace?.projects ?? p.projects ?? []) this.addRow(project);
    if (!this.rows.length) this.addRow();
    if (this.workspace) this.refresh();
    cx.spawn(async (cx) => {
      try {
        this.agents = (await knownAgents({ on: p.machine ?? null })).filter((agent) => agent.installed);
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

  addRow(project = {}) {
    const source = project.sourcePath ?? "";
    const alias = project.alias ?? source.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? "";
    const row = {
      id: this.nextRowId = (this.nextRowId ?? 0) + 1,
      generatedAlias: alias,
      source: this.input(source, "项目路径"),
      alias: this.input(alias, "别名"),
      description: this.input(project.description ?? "", "用途（可选）"),
      base: this.input(project.base ?? "", "基准，默认当前分支远端"),
      branch: this.input(project.branch ?? "", "分支，默认同上"),
      existing: Boolean(project.existingBranch),
      repo: null,
      repoError: "",
      repoSource: "",
      repoPromise: null,
      baseOpen: false,
    };
    row.source.on("change", () => {
      if (!this.workspace && (!row.alias.value().trim() || row.alias.value() === row.generatedAlias)) {
        row.generatedAlias = row.source.value().replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? "";
        row.alias.set_value(row.generatedAlias);
      }
      this.cx.notify();
    });
    this.rows.push(row);
    this.cx.notify();
    if (!this.workspace && this.mode === "worktree" && row.source.value().trim()) this.cx.spawn(() => this.loadRowRepo(row));
  }

  loadRowRepo(row) {
    const source = row.source.value().trim();
    if (!source || this.workspace || this.mode !== "worktree") return Promise.resolve();
    if (row.repoSource === source && row.repoPromise) return row.repoPromise;
    row.repoSource = source;
    row.repoError = "";
    row.repoPromise = (async () => {
      try {
        const info = await gitClient.inspectRepo(source, this.p.machine);
        if (row.source.value().trim() === source) {
          row.repo = info;
          if (info && !row.base.value().trim()) row.base.set_value(info.defaultBase);
        }
      } catch (error) {
        if (row.source.value().trim() === source) {
          row.repo = null;
          row.repoError = String(error?.message ?? error);
        }
      } finally {
        if (row.repoSource === source) {
          row.repoSource = "";
          row.repoPromise = null;
        }
        this.cx.notify();
      }
    })();
    return row.repoPromise;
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
    this.description.set_value(ws.description ?? "");
    this.rows = [];
    for (const project of ws.projects) this.addRow(project);
  }

  refresh() {
    this.cx.spawn(() => this.perform(async () => {
      this.remember(await operate("inspect", this.workspace, this.p.machine));
    }));
  }

  restore() {
    this.cx.spawn(() => this.perform(async () => {
      this.remember(await operate("import", { rootPath: this.restorePath.value().trim() }, this.p.machine));
    }));
  }

  create() {
    this.cx.spawn(() => this.perform(async () => {
      await Promise.all(this.rows.map((row) => this.loadRowRepo(row)));
      const ws = await operate("prepare", {
        name: this.name.value(),
        description: this.description.value(),
        mode: this.mode,
        storagePath: this.storage.value().trim(),
        branch: this.branch.value().trim(),
        projects: this.rows.map((row) => ({
          sourcePath: row.source.value(), alias: row.alias.value(), description: row.description.value(),
          base: row.base.value().trim(), branch: row.branch.value().trim(), existingBranch: row.existing,
        })),
      }, this.p.machine);
      this.remember(ws);
      this.remember(await operate("apply", ws, this.p.machine));
    }));
  }

  retry() {
    this.cx.spawn(() => this.perform(async () => {
      this.remember(await operate("apply", this.workspace, this.p.machine));
    }));
  }

  save() {
    this.cx.spawn(() => this.perform(async () => {
      this.remember(await operate("update", {
        ...this.workspace,
        name: this.name.value(), description: this.description.value(),
        purposes: Object.fromEntries(this.rows.map((row) => [row.alias.value().trim(), row.description.value()])),
      }, this.p.machine));
    }));
  }

  open(agent) {
    this.cx.spawn(() => this.perform(async () => {
      const ws = await operate("inspect", this.workspace, this.p.machine);
      const allowPartial = this.allowPartial;
      this.remember(ws);
      this.allowPartial = allowPartial;
      if (ws.status === "cleaning" || !ws.projects.some((project) => project.status === "ready")) throw new Error("没有可打开的项目。请先重试，或等清理完成。");
      if (ws.status !== "ready" && !allowPartial) throw new Error("创建未完成。请重试，或选择只打开就绪项目。");
      const argv = agent ? agentArguments(agent, ws) : undefined;
      this.store.pending(ws);
      run("space.new", { machine: this.p.machine ?? "", folder: ws.rootPath, name: ws.name, ...(argv ? { argv } : {}) });
      closeOverlay(this.p.overlay);
    }));
  }

  repair(row, project) {
    this.cx.spawn(() => this.perform(async () => {
      this.remember(await operate("repair-link", {
        ...this.workspace, alias: project.alias, sourcePath: row.source.value(),
      }, this.p.machine));
    }));
  }

  cleanup() {
    this.cx.spawn(() => this.perform(async () => {
      if (this.store.hasTerminals(this.workspace)) throw new Error("请先关闭这个工作区的终端和 Agent，再删除目录。");
      await operate("cleanup", this.workspace, this.p.machine);
      this.store.remove(this.workspace);
      closeOverlay(this.p.overlay);
    }));
  }

  clone() {
    const projects = this.workspace.projects.map((project) => ({
      alias: project.alias, sourcePath: project.sourcePath, description: project.description,
    }));
    this.workspace = null;
    this.mode = "worktree";
    this.name.set_value("");
    this.description.set_value("");
    this.branch.set_value("");
    this.rows = [];
    for (const project of projects) this.addRow(project);
    this.confirmCleanup = false;
    this.allowPartial = false;
    this.showBranchOverrides = false;
    this.error = "";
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

  hint() {
    const t = theme();
    const text = this.mode === "link"
      ? "直接修改原项目。需要 Python 3。"
      : "每个仓库单独检出。未提交的改动不会带过来，也不会拉取或推送。需要 Python 3 和 Git。";
    return div().text_size(11).text_color(t.dim).child(text);
  }

  field(state, grow = true) {
    const t = theme();
    const control = this.busy ? div().child(state.value()).opacity(0.7) : Input.new(state);
    return control.h(32).px(9).items_center().rounded(6).border_1().border_color(t.input)
      .bg(t.background).text_color(t.foreground).text_size(12).when(grow, (el) => el.flex_1().min_w(0));
  }

  renderBasePicker(row) {
    const t = theme();
    const refs = row.repo?.refs ?? [];
    const query = row.base.value().trim().toLowerCase();
    const filtered = (query ? refs.filter((ref) => ref.name.toLowerCase().includes(query)) : refs).slice(0, 20);
    return v_flex().gap(1).max_h(160).overflow_y_scroll().rounded(6).border_1().border_color(t.border).bg(t.raised).p(4)
      .when(!row.repo, (el) => el.child(div().px(8).py(6).text_size(11.5).text_color(t.muted)
        .child(row.repoError || (row.repoPromise ? "正在读取仓库分支…" : "未找到可用分支"))))
      .when(Boolean(row.repo) && filtered.length === 0, (el) => el.child(div().px(8).py(6).text_size(11.5).text_color(t.muted).child("没有匹配的分支")))
      .children(filtered.map((ref, index) =>
        h_flex().id(`multi-base-${row.id}-${index}`).h(28).px(8).gap(8).items_center().rounded(6)
          .cursor_pointer().hover((s) => s.bg(t.hover))
          .on_click(() => {
            row.base.set_value(ref.name);
            row.baseOpen = false;
            this.cx.notify();
          })
          .child(div().text_size(11.5).text_color(t.foreground).child(ref.name))
          .child(div().flex_1())
          .child(div().text_size(10.5).text_color(t.dim)
            .child(ref.name === row.repo?.defaultBase ? "默认" : ref.kind === "remote" ? "远端" : "本地"))));
  }

  renderRow(row, index) {
    const t = theme();
    const project = this.workspace?.projects[index];
    const meta = [
      project?.sourcePath,
      project?.branch ? `分支 ${project.branch}` : "",
      project?.base ? `基准 ${project.base}` : "",
    ].filter(Boolean).join(" · ");
    return v_flex().id(`multi-project-${row.id}`).flex_none().p(8).gap(6).rounded(7).border_1().border_color(t.border).bg(t.background)
      .child(h_flex().gap(6).items_center()
        .child(project
          ? div().flex_1().min_w(0).truncate().font_medium().child(project.alias)
          : this.field(row.alias, false).w(120))
        .when(!project, (el) => el.child(this.field(row.source)))
        .when(!project && !this.p.machine, (el) => el.child(this.button(`browse-${row.id}`, "浏览", () => {
          this.cx.spawn(() => this.perform(async () => {
            const picked = await pickFolder({ prompt: "选择项目文件夹" });
            if (picked) {
              row.source.set_value(picked);
              if (!row.alias.value().trim()) row.alias.set_value(picked.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? "");
              await this.loadRowRepo(row);
            }
          }));
        })))
        .when(!project, (el) => el.child(this.button(`remove-${row.id}`, "移除", () => {
          this.rows = this.rows.filter((item) => item !== row);
          this.cx.notify();
        })))
        .when(Boolean(project), (el) => el.child(div().flex_none().text_size(11)
          .text_color(project?.status === "ready" ? t.done : project?.status === "failed" ? t.blocked : t.working)
          .child(this.statusText(project?.status)))))
      .when(Boolean(project), (el) => el.child(div().min_w(0).truncate().text_size(11).text_color(t.dim)
        .tooltip(project?.path ? `工作区路径 ${project.path}` : "")
        .child(meta)))
      .when(Boolean(project?.error), (el) => el.child(div().text_size(12).text_color(t.blocked).child(project?.error ?? "")))
      .when(project?.type === "symlink" && project.status !== "ready" && this.workspace?.status !== "cleaning", (el) => el
        .child(h_flex().gap(6).child(this.field(row.source))
          .child(this.button(`repair-${row.id}`, "修复链接", () => this.repair(row, project)))))
      .child(this.field(row.description, false))
      .when(!this.workspace && this.mode === "worktree" && this.showBranchOverrides, (el) => el
        .child(h_flex().gap(6).items_center()
          .child(this.field(row.base))
          .child(this.button(`base-${row.id}`, row.baseOpen ? "收起分支" : "选择基准", () => {
            row.baseOpen = !row.baseOpen;
            if (row.baseOpen) this.cx.spawn(() => this.loadRowRepo(row));
            this.cx.notify();
          }, row.baseOpen))
          .child(this.field(row.branch))
          .child(this.button(`existing-${row.id}`, row.existing ? "已有分支" : "新建分支", () => {
            row.existing = !row.existing;
            this.cx.notify();
          }, row.existing)))
        .when(row.baseOpen, (el2) => el2.child(this.renderBasePicker(row)))
        .when(Boolean(row.repoError), (el2) => el2.child(div().text_size(11).text_color(t.blocked).child(row.repoError))));
  }

  render() {
    const t = theme();
    const ws = this.workspace;
    return v_flex().id("multi-workspace-dialog").track_focus(this.handle)
      .on_key_down((event, cx) => {
        if (event.key === "escape") {
          cx.stop_propagation();
          if (!this.busy) closeOverlay(this.p.overlay);
        }
      })
      .size_full().min_h(0).p(16).gap(8).bg(t.popover).text_color(t.foreground).text_size(13)
      .child(h_flex().items_center().gap(8)
        .child(div().flex_1().font_semibold().text_size(16).child(ws ? "多项目工作区" : "新建多项目工作区"))
        .child(div().text_size(11).text_color(t.dim).child(this.p.machine ?? "本机")))
      .when(!ws, (el) => el.child(this.hint()))
      .child(this.field(this.name, false))
      .child(this.field(this.description, false))
      .when(!ws, (el) => el
        .child(h_flex().gap(6)
          .child(this.button("link", "链接目录", () => { this.mode = "link"; this.cx.notify(); }, this.mode === "link"))
          .child(this.button("worktree", "工作树", () => {
            this.mode = "worktree";
            for (const row of this.rows) this.cx.spawn(() => this.loadRowRepo(row));
            this.cx.notify();
          }, this.mode === "worktree")))
        .when(this.mode === "worktree", (line) => line.child(h_flex().gap(6).items_center()
          .child(this.field(this.branch))
          .child(this.button("branch-overrides", this.showBranchOverrides ? "收起分支" : "按项目设置分支", () => {
            this.showBranchOverrides = !this.showBranchOverrides;
            this.cx.notify();
          }, this.showBranchOverrides)))))
      .when(Boolean(ws), (el) => el.child(div().min_w(0).truncate().text_size(11).text_color(t.dim)
        .child(`${ws?.rootPath} · ${this.statusText(ws?.status)}`)))
      .child(h_flex().items_center().justify_between()
        .child(div().text_size(11).font_medium().text_color(t.dim).child("项目"))
        .when(!ws, (line) => line.child(this.button("add-project", "添加项目", () => this.addRow()))))
      .child(v_flex().id("multi-project-list").flex_1().min_h(0).gap(6).overflow_y_scrollbar().mode("always")
        .children(this.rows.map((row, index) => this.renderRow(row, index))))
      .when(!ws, (el) => el
        .child(div().h(1).bg(t.border))
        .child(this.field(this.storage, false))
        .child(h_flex().gap(6).items_center()
          .child(div().flex_none().text_size(11).text_color(t.dim).child("重新打开"))
          .child(this.field(this.restorePath))
          .child(this.button("restore", "打开", () => this.restore(), false, !this.restorePath.value().trim()))))
      .when(Boolean(ws?.warning), (el) => el.child(div().text_size(12).text_color(t.working).child(ws?.warning ?? "")))
      .when(Boolean(this.error), (el) => el.child(div().text_size(12).text_color(t.blocked).child(this.error)))
      .when(this.busy, (el) => el.child(div().text_size(12).text_color(t.working).child("正在处理，请不要关闭窗口。")))
      .when(!ws, (el) => el.child(h_flex().justify_end().gap(8)
        .child(this.button("cancel", "取消", () => closeOverlay(this.p.overlay)))
        .child(this.button("create", "创建工作区", () => this.create(), true, !this.rows.length))))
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
          .child(this.button("save", "保存", () => this.save(), false, ws?.status === "cleaning"))
          .when(ws?.status !== "ready", (row) => row.child(this.button("retry", "重试", () => this.retry(), false, ws?.status === "cleaning")))
          .child(this.button("clone", "新建任务工作树", () => this.clone(), false, ws?.status === "cleaning")))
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
