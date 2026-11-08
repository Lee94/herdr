import { div } from "gpui-kit";
import { v_flex, h_flex, Input, InputState } from "gpui-base";
import { exec, knownAgents, pickFolder, run, closeOverlay, theme } from "herdr";
import { agentArguments, createWorkspaceClient } from "./workspaces.js";

const operate = createWorkspaceClient(exec);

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
    this.agents = [];
    this.name = this.input(this.workspace?.name ?? "", "Workspace name");
    this.description = this.input(this.workspace?.description ?? "", "Task description (optional)");
    this.storage = this.input("", "Storage folder (default: ~/.local/share/herdr/workspaces)");
    this.restorePath = this.input("", "Existing workspace root to reopen");
    this.branch = this.input("", "Default task branch, e.g. payment-v2");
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
      source: this.input(source, "Absolute source folder or ~/path"),
      alias: this.input(alias, "Project alias"),
      description: this.input(project.description ?? "", "Purpose (optional)"),
      base: this.input(project.base ?? "", "Base ref (default: HEAD)"),
      branch: this.input(project.branch ?? "", "Branch (default above)"),
      existing: Boolean(project.existingBranch),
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
      if (ws.status === "cleaning" || !ws.projects.some((project) => project.status === "ready")) throw new Error("No projects are available. Retry setup or finish cleanup first.");
      if (ws.status !== "ready" && !allowPartial) throw new Error("Setup is incomplete. Retry, or explicitly choose to open only the available projects.");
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
      if (this.store.hasTerminals(this.workspace)) throw new Error("Close this workspace's terminals and agents before deleting its directories.");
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
    this.error = "";
    this.cx.notify();
  }

  button(id, text, action, primary = false, disabled = false) {
    const t = theme();
    return h_flex().id(`multi-${id}`).h(30).px(10).items_center().rounded(6)
      .border_1().border_color(primary ? t.solid : t.input).bg(primary ? t.solid : t.raised)
      .text_size(12).text_color(primary ? t.solid_foreground : t.foreground)
      .when(disabled || this.busy, (el) => el.opacity(0.5))
      .when(!disabled && !this.busy, (el) => el.cursor_pointer().hover((s) => s.bg(primary ? t.accent : t.hover)).on_click(action))
      .child(text);
  }

  field(state, grow = true) {
    const t = theme();
    const control = this.busy ? div().child(state.value()).opacity(0.7) : Input.new(state);
    return control.h(32).px(9).items_center().rounded(6).border_1().border_color(t.input)
      .bg(t.background).text_color(t.foreground).text_size(12).when(grow, (el) => el.flex_1().min_w(0));
  }

  renderRow(row, index) {
    const t = theme();
    const project = this.workspace?.projects[index];
    return v_flex().id(`multi-project-${row.id}`).flex_none().p(10).gap(7).rounded(7).border_1().border_color(t.border).bg(t.background)
      .child(h_flex().gap(7).items_center()
        .child(project ? div().flex_1().font_medium().child(project.alias) : this.field(row.alias))
        .when(!this.workspace, (el) => el.child(this.button(`remove-${row.id}`, "Remove", () => {
          this.rows = this.rows.filter((item) => item !== row);
          this.cx.notify();
        })))
        .when(Boolean(project), (el) => el.child(div().text_size(11).text_color(project?.status === "ready" ? t.done : t.blocked).child(project?.status ?? ""))))
      .when(!this.workspace, (el) => el.child(h_flex().gap(7)
        .child(this.field(row.source))
        .when(!this.p.machine, (line) => line.child(this.button(`browse-${row.id}`, "Browse…", () => {
          this.cx.spawn(() => this.perform(async () => {
            const picked = await pickFolder({ prompt: "Select project folder" });
            if (picked) {
              row.source.set_value(picked);
              if (!row.alias.value().trim()) row.alias.set_value(picked.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? "");
            }
          }));
        })))))
      .when(Boolean(project), (el) => el
        .child(div().text_size(11).text_color(t.dim).child(`Source: ${project?.sourcePath}`))
        .child(div().text_size(11).text_color(t.muted).child(`Workspace: ${project?.path}`))
        .when(Boolean(project?.branch), (line) => line.child(div().text_size(11).text_color(t.muted).child(`Branch: ${project?.branch} · Base: ${project?.base}`)))
        .when(Boolean(project?.error), (line) => line.child(div().text_size(12).text_color(t.blocked).child(project?.error ?? ""))))
      .when(project?.type === "symlink" && project.status !== "ready" && this.workspace?.status !== "cleaning", (el) => el
        .child(h_flex().gap(7).child(this.field(row.source))
          .child(this.button(`repair-${row.id}`, "Repair link", () => this.repair(row, project)))))
      .child(this.field(row.description, false))
      .when(!this.workspace && this.mode === "worktree", (el) => el
        .child(h_flex().gap(7).child(this.field(row.base)).child(this.field(row.branch)))
        .child(this.button(`existing-${row.id}`, row.existing ? "Use existing branch · selected" : "Create new branch", () => {
          row.existing = !row.existing;
          this.cx.notify();
        })));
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
      .size_full().min_h(0).p(16).gap(10).bg(t.popover).text_color(t.foreground).text_size(13)
      .child(h_flex().items_center().gap(8)
        .child(div().flex_1().font_semibold().text_size(16).child(ws ? "Multi-project Workspace" : "New Multi-project Workspace"))
        .child(div().text_size(11).text_color(t.dim).child(this.p.machine ?? "This PC")))
      .child(div().text_size(11).text_color(t.dim).child("Requires Python 3 on this machine; worktrees also require Git."))
      .child(this.field(this.name, false))
      .child(this.field(this.description, false))
      .when(!ws, (el) => el
        .child(h_flex().gap(8)
          .child(this.button("link", this.mode === "link" ? "Symlinks · selected" : "Symlinks", () => { this.mode = "link"; this.cx.notify(); }, this.mode === "link"))
          .child(this.button("worktree", this.mode === "worktree" ? "Worktrees · selected" : "Worktrees", () => { this.mode = "worktree"; this.cx.notify(); }, this.mode === "worktree")))
        .child(this.field(this.storage, false))
        .when(this.mode === "worktree", (line) => line.child(this.field(this.branch, false)))
        .child(h_flex().gap(7).child(this.field(this.restorePath))
          .child(this.button("restore", "Reopen", () => this.restore(), false, !this.restorePath.value().trim()))))
      .child(div().text_size(12).text_color(t.muted).child(this.mode === "link"
        ? "Symlinks edit the original projects directly. Agent permissions apply to their real paths."
        : "Each project gets an isolated worktree. Uncommitted source changes are not copied. No fetch or push."))
      .when(Boolean(ws), (el) => el.child(div().text_size(11).text_color(t.dim).child(`${ws?.rootPath} · ${ws?.status}`)))
      .child(v_flex().id("multi-project-list").flex_1().min_h(0).gap(8).overflow_y_scrollbar().mode("always")
        .children(this.rows.map((row, index) => this.renderRow(row, index)))
        .when(!ws, (el) => el.child(this.button("add-project", "Add project", () => this.addRow()))))
      .when(Boolean(ws?.warning), (el) => el.child(div().text_size(12).text_color(t.working).child(ws?.warning ?? "")))
      .when(Boolean(this.error), (el) => el.child(div().text_size(12).text_color(t.blocked).child(this.error)))
      .when(this.busy, (el) => el.child(div().text_size(12).text_color(t.working).child("Working… Keep this dialog open until the operation finishes.")))
      .when(!ws, (el) => el.child(h_flex().justify_end().gap(8)
        .child(this.button("cancel", "Cancel", () => closeOverlay(this.p.overlay)))
        .child(this.button("create", "Create workspace", () => this.create(), true, !this.rows.length))))
      .when(Boolean(ws), (el) => el
        .child(h_flex().gap(6)
          .child(this.button("refresh", "Refresh", () => this.refresh()))
          .child(this.button("save", "Save descriptions", () => this.save(), false, ws?.status === "cleaning"))
          .child(this.button("retry", "Retry setup", () => this.retry(), false, ws?.status === "cleaning"))
          .child(this.button("clone", "New task worktrees", () => this.clone(), false, ws?.status === "cleaning")))
        .when(ws?.status === "incomplete", (line) => line.child(this.button("partial", this.allowPartial ? "Available projects only · selected" : "Allow opening available projects only", () => {
          this.allowPartial = !this.allowPartial;
          this.cx.notify();
        })))
        .child(h_flex().flex_none().flex_wrap().gap(6)
          .child(this.button("terminal", "Open terminal", () => this.open(), true, ws?.status === "cleaning"))
          .children(this.agents.map((agent, index) => this.button(`agent-${index}`, `Start ${agent.name}`, () => this.open(agent), false, ws?.status === "cleaning"))))
        .when(Boolean(this.agentError), (line) => line.child(div().text_size(11).text_color(t.dim).child(`Agent listing: ${this.agentError}`)))
        .when(this.confirmCleanup, (line) => line.child(div().text_size(12).text_color(t.blocked)
          .child("Delete this task directory? Symlink targets and Git branches are kept. Dirty worktrees and additional files block deletion.")))
        .child(h_flex().justify_between().gap(8)
          .child(this.button("cleanup", this.confirmCleanup ? "Confirm deletion" : "Delete task directories…", () => {
            if (this.confirmCleanup) this.cleanup();
            else { this.confirmCleanup = true; this.cx.notify(); }
          }))
          .child(this.button("close", "Close", () => closeOverlay(this.p.overlay)))));
  }
}
