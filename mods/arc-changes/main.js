// Adapted from Herdr Changes 0.1.20 to display Arc multi-folder workspaces.
import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Scrollbar, v_virtual_list } from "gpui-base";
import { spaces, panes, focused, exec, readTextFile, watchFolder, theme, settings, window, props, shared, checking } from "herdr";

// The panels share data in one VM, but their host tasks belong to separate copies.
const scans = globalThis[Symbol.for("herdr.repoStatus.v2")] ??= new Map();

async function repoStatus(root, on, { after, visiting, urgent, allowInactive }, cx, current) {
  const repo = JSON.stringify([on, root]), now = Date.now();
  for (const [key, scan] of scans) {
    if (scan.pollAt <= now || (!scan.pollAt && scan.task.is_done())) scans.delete(key);
  }
  while (current()) {
    let scan = scans.get(repo);
    const pending = scan && !scan.pollAt && !scan.task.is_done();
    const reusable = scan?.status?.code === 0 && Date.now() < scan.pollAt
      && (scan.started >= after || (!urgent && Date.now() < scan.watchAt));
    if (!reusable && (!pending || (visiting && scan.started !== undefined && scan.started < after))) {
      if (!allowInactive && window()?.active === false) return null;
      const next = {};
      next.task = cx.spawn(async cx => {
        await cx.sleep(25); // Let both listeners for a watch batch join before starting Git.
        if (!allowInactive && window()?.active === false) return;
        next.started = Date.now();
        try {
          next.status = await exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"], { cwd: root, on });
        } catch (error) {
          next.error = error;
        } finally {
          const finished = Date.now(), duration = finished - next.started;
          const delay = duration < 500 ? 0 : Math.min(60000, 5 * duration);
          next.watchAt = finished + delay;
          next.pollAt = finished + Math.max(10000, delay);
          if (next.status?.code !== 0 && scans.get(repo) === next) scans.delete(repo);
        }
      });
      scans.set(repo, next);
      scan = next;
    }
    // Resume through our own host task, so another copy's close cannot cancel our follow-up work.
    while (current() && !scan.pollAt && !scan.task.is_done()) await cx.sleep(50);
    if (!current()) return null;
    if (!scan.pollAt) continue; // The scanning copy closed or reloaded.
    return scan;
  }
  return null;
}

function location() {
  const f = focused(), all = spaces();
  const space = all.find(s => s.id === f?.space) ?? all.find(s => s.active);
  const pane = f?.pane ? panes().find(p => p.pane === f.pane) : null;
  const detached = f?.pane === null && Boolean(f.terminal);
  const on = detached ? (f.terminal.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  const cwd = pane?.cwd || f?.cwd || space?.folder;
  return changesLocation(shared("arc.workspaces"), detached ? null : space, cwd, on);
}
function changesLocation(saved, space, cwd, on) {
  const workspaces = (Array.isArray(saved) ? saved : []).filter(ws => ws?.kind === "multi" && (ws.machine ?? null) === on);
  const normalize = path => {
    const value = (path || "").replace(/\\/g, "/").replace(/\/+$/, "");
    return /^[a-z]:/i.test(value) ? value.toLowerCase() : value;
  };
  const folder = normalize(space?.folder || cwd);
  const ws = (space && workspaces.find(ws => ws.spaceIds?.includes(space.id))) ?? workspaces.find(ws => {
    const root = normalize(ws.rootPath || ws.path);
    return root && (folder === root || folder.startsWith(root + "/"));
  });
  if (!ws) return { on, projects: cwd ? [{ cwd }] : [] };
  return {
    on, workspace: ws.id,
    projects: (ws.projects || []).filter(p => p.status === "ready" && p.path).map(p => ({ alias: p.alias, cwd: p.path })),
  };
}

const key = () => JSON.stringify(location());
// Reads write nothing under .git (no index refresh or lock, no fsmonitor cookie):
// the folder watch would see it, and every refresh would start the next one.
const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];
const countLines = (text) => text ? text.split("\n").length - Number(text.endsWith("\n")) : 0;
const wideGlyph = /[\p{Ideographic}\p{Emoji_Presentation}\p{Extended_Pictographic}\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6]/gu;

// Keep room for spacing marks and give wide glyphs at least two columns.
function displayColumns(text) {
  let columns = text.length;
  for (const glyph of text.match(wideGlyph) ?? []) {
    if (glyph.length === 1) columns++;
  }
  return columns;
}

// The diff was laid out for 11px text: 20px rows, 7px characters.
const rowHeight = size => Math.ceil(size * 1.8), charWidth = size => size * 0.64;

// Text draws a tab as nothing: pad each to the next 4-column stop.
const untab = (text) => text.replace(/[^\t]*\t/g, (s) => s.slice(0, -1).padEnd((s.length - 1) - (s.length - 1) % 4 + 4));

// Numbers each diff line once, so a frame only draws the rows on screen.
function diffRows(lines) {
  let old = 0, next = 0;
  return lines.map((line) => {
    const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
    if (match) { old = +match[1]; next = +match[2]; return { kind: "@", text: line }; }
    const kind = line[0];
    if (kind === "-") return { kind, number: old++, text: untab(line.slice(1)) || " " };
    if (kind === "+") return { kind, number: next++, text: untab(line.slice(1)) || " " };
    if (kind === " ") { old++; return { kind, number: next++, text: untab(line.slice(1)) || " " }; }
    return { kind: "", text: line };
  });
}

export default class Changes extends View {
  init(_props, cx) {
    this.files = []; this.rows = []; this.longest = 0; this.gutterChars = 4; this.message = ""; this.handle = cx.focus_handle();
    this.input = InputState.new({ placeholder: "Commit message" });
    this.input.on("change", (_e, cx) => {
      const hadMessage = Boolean(this.message.trim());
      this.message = this.input.value();
      if (hadMessage !== Boolean(this.message.trim())) cx.notify();
    });
    this.input.on("submit", (_e, cx) => this.commit(cx));
    this.input.on("focus", (_e, cx) => { this.typing = true; cx.notify(); });
    this.input.on("blur", (_e, cx) => { this.typing = false; cx.notify(); });
    this.refresh(cx);
    if (!checking()) cx.timer.every(500, cx => this.refreshIfDue(cx));
  }

  refreshIfDue(cx) {
    const active = window()?.active !== false, context = this.context;
    const refocused = active && this.windowActive === false;
    this.windowActive = active;
    if (!context) return;
    if (refocused && (context.dirtyAt || !context.watch)) context.catchUp = true;
    if (!active || this.loading || this.busy) return;
    const now = Date.now();
    if (context.catchUp || (context.dirtyAt && now >= context.watchAt) || now >= context.pollAt) this.refresh(cx);
  }

  watch(root, context, cx) {
    if (context.on || context.watch?.root === root) return;
    context.watch?.pending?.cancel();
    const watch = { root };
    context.watch = watch;
    cx.spawn(async cx => {
      try {
        while (this.context === context && context.watch === watch) {
          watch.pending = watchFolder(root);
          const paths = await watch.pending;
          if (paths.length && context.watch === watch && this.current(context)) {
            context.dirtyAt = Date.now() + 1;
            this.refreshIfDue(cx);
          }
        }
      } catch {
        if (context.watch === watch) context.watch = null;
      }
    });
  }

  // One visit to a folder: results from an earlier visit to the same folder are stale too.
  current(context) {
    return this.context === context && key() === context.key;
  }

  async scanProject({ cwd, alias }, context, request, cx) {
    const on = context.on;
    const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on });
    if (!this.current(context)) return null;
    if (top.code !== 0) throw new Error((top.stderr || "Not a git repository").trim());
    const root = top.stdout.trim(), git = (args) => exec("git", [...READ, ...args], { cwd: root, on });
    if (!context.multi) this.watch(root, context, cx);
    const scan = await repoStatus(root, on, request, cx, () => this.context === context);
    if (!scan || !this.current(context)) return null;
    const { status, started, pollAt, watchAt } = scan;

    // A failed scan still answers the edit that asked for it: retrying at once would spin.
    if (!context.multi && context.dirtyAt <= started) context.dirtyAt = 0;
    if (scan.error) throw scan.error;
    if (status.code !== 0) throw new Error(status.stderr);
    if (request.urgent && request.after > started) context.catchUp = true;
    const entries = status.stdout.split("\0").filter(Boolean), shown = entries.slice(0, 1000);
    const tracked = shown.some(entry => !entry.startsWith("??"));
    const hasHead = tracked && (await git(["rev-parse", "--verify", "HEAD"])).code === 0;
    const stats = Object.create(null);
    const results = !tracked ? [] : hasHead ? [await git(["diff", "HEAD", "--numstat", "-z", "--no-renames"])] : [await git(["diff", "--cached", "--numstat", "-z", "--no-renames"]), await git(["diff", "--numstat", "-z", "--no-renames"])];
    for (const result of results) {
      if (result.code !== 0) throw new Error(result.stderr);
      for (const entry of result.stdout.split("\0")) {
        const [a, d, ...parts] = entry.split("\t");
        if (!parts.length) continue;
        const path = parts.join("\t"), old = stats[path] ?? { add: 0, del: 0 };
        stats[path] = { add: old.add + (Number(a) || 0), del: old.del + (Number(d) || 0), binary: a === "-" };
      }
    }
    const files = [];
    for (const entry of shown) {
      const xy = entry.slice(0, 2), path = entry.slice(3), fresh = xy === "??";
      const conflict = xy.includes("U") || xy === "AA" || xy === "DD";
      const s = conflict ? "U" : xy.includes("D") ? "D" : fresh || xy.includes("A") ? "A" : "M";
      const stat = stats[path] ?? { add: 0, del: 0 };
      files.push({ id: JSON.stringify([root, path]), root, alias, hasHead, path, status: s, fresh, ...stat });
    }
    return { root, files, limited: entries.length > shown.length, started, pollAt, watchAt };
  }

  clearMessage() {
    this.message = "";
    this.input.set_value("");
  }

  selectedFile() { return this.files.find(f => f.id === this.open); }
  commitRoot() { return this.singleRoot || this.selectedFile()?.root; }

  refresh(cx, force = false) {
    const target = location(), { projects, on } = target, next = JSON.stringify(target);
    const visiting = next !== this.context?.key;
    if (visiting) {
      this.context?.watch?.pending?.cancel();
      this.context = { key: next, on, multi: Boolean(target.workspace), dirtyAt: 0 }; this.hasRepo = false; this.singleRoot = null; this.files = []; this.open = null;
      this.setLines([]); this.message = ""; this.input.set_value(""); this.error = null; this.note = null; this.closed = false; this.limited = false;
      this.loading = false;
    }
    // A load left behind in another folder (a slow git, a read that never ends) must not hold this one.
    const context = this.context;
    const now = Date.now();
    if (!projects.length) {
      this.error = context.multi ? "没有已就绪的项目文件夹" : null;
      context.catchUp = false;
      context.dirtyAt = 0;
      context.pollAt = now + 10000;
      return;
    }
    if (this.loading || this.busy) return;
    if (force || (context.catchUp && !context.dirtyAt)) context.dirtyAt = now + 1;
    const request = {
      after: visiting ? now + 1 : context.dirtyAt || (context.lastStatus ?? -1) + 1,
      visiting,
      urgent: force || visiting || context.catchUp,
      allowInactive: force || visiting,
    };
    // Multi-folder workspaces poll all projects together, including remote worktrees.
    if (context.multi) context.dirtyAt = 0;
    context.catchUp = false;
    context.pollAt = context.watchAt = now + 10000;
    this.loading = true;
    cx.spawn(async (cx) => {
      try {
        const results = [];
        // Limit simultaneous Git commands on the target machine, and retain project order.
        for (let i = 0; i < projects.length; i += 4) {
          if (!this.current(context)) return;
          const batch = await Promise.all(projects.slice(i, i + 4).map(async project => {
            try { return await this.scanProject(project, context, request, cx); }
            catch (error) {
              const reason = String(error.message || error);
              return { error: project.alias ? `${project.alias} · ${reason}` : reason };
            }
          }));
          results.push(...batch);
        }
        if (!this.current(context)) return;
        const roots = new Set(), files = [], errors = [];
        this.limited = false;
        for (const result of results) {
          if (!result) continue;
          if (result.error) { errors.push(result.error); continue; }
          if (roots.has(result.root)) continue;
          roots.add(result.root);
          files.push(...result.files);
          this.limited ||= result.limited;
          context.lastStatus = Math.max(context.lastStatus ?? 0, result.started);
          context.pollAt = Math.max(context.pollAt, result.pollAt);
          context.watchAt = result.watchAt;
        }
        this.error = errors.join("\n");
        this.hasRepo = roots.size > 0;
        const previousRoot = this.commitRoot();
        this.singleRoot = context.multi ? null : roots.values().next().value;
        this.files = files;
        if (this.open && !files.some(f => f.id === this.open)) { this.open = null; this.setLines([]); }
        if (!this.open && !this.closed && files.length) this.open = files[0].id;
        if (previousRoot && previousRoot !== this.commitRoot()) this.clearMessage();
        if (this.open) {
          const id = this.open;
          try { await this.load(id, context); }
          catch { if (this.current(context) && this.open === id) this.setLines(["Cannot preview this diff (too large or unreadable)"]); }
        }
      } catch (e) { if (this.current(context)) this.error = String(e); }
      finally {
        if (this.context === context) this.loading = false;
        cx.notify();
      }
    });
  }

  async load(id, context) {
    const file = this.files.find(f => f.id === id);
    if (!file) return;
    const { root, path, hasHead } = file, on = context.on;
    let lines;
    if (file.fresh || (!hasHead && file.status === "A")) {
      const text = await readTextFile(`${root}/${path}`, { on }).catch(() => null);
      if (text === null) lines = ["Cannot preview this file (binary, too large, or unreadable)"];
      else if (text.includes("\0")) lines = ["Binary file · no text diff"];
      else {
        file.add = countLines(text);
        lines = [`@@ -0,0 +1,${file.add} @@`, ...text.slice(0, 400000).replace(/\n$/, "").split("\n").slice(0, 1500).map(l => `+${l}`)];
      }
    } else {
      const r = await exec("git", [...READ, "--literal-pathspecs", "diff", ...(hasHead ? ["HEAD"] : []), "--no-ext-diff", "--no-textconv", "--no-color", "--", path], { cwd: root, on });
      if (r.code !== 0) throw new Error(r.stderr);
      const all = r.stdout.replace(/\n$/, "").split("\n"), first = all.findIndex((l) => l.startsWith("@@"));
      lines = first < 0 ? [file.binary ? "Binary file changed" : "No text diff available"] : all.slice(first);
    }
    if (this.current(context) && this.open === id) this.setLines(lines.slice(0, 1500).map(line => line.length > 4000 ? line.slice(0, 4000) + "… (line truncated)" : line));
  }

  setLines(lines) {
    this.rows = diffRows(lines);
    this.longest = Math.max(0, ...this.rows.map(row => displayColumns(row.text)));
    this.gutterChars = Math.max(4, String(Math.max(0, ...this.rows.map(row => row.number ?? 0))).length);
  }

  pick(id, cx) {
    const previousRoot = this.commitRoot();
    this.open = this.open === id ? null : id;
    if (previousRoot !== this.commitRoot()) this.clearMessage();
    this.setLines([]); this.note = null;
    this.closed = !this.open;
    const context = this.context;
    if (this.open) cx.spawn(async (cx) => {
      try { await this.load(id, context); }
      catch (e) { if (this.current(context) && this.open === id) this.note = `Cannot preview this diff (too large or unreadable): ${e}`; }
      cx.notify();
    });
    cx.notify();
  }

  commit(cx) {
    if (!this.message.trim() || !this.commitRoot() || this.busy || this.loading || this.context?.key !== key()) return;
    const root = this.commitRoot(), context = this.context, on = context.on, message = this.message.trim();
    this.busy = true; this.note = null;
    cx.spawn(async (cx) => {
      try {
        for (const args of [["add", "-A"], ["commit", "-m", message]]) {
          const r = await exec("git", args, { cwd: root, on });
          if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
        }
        if (this.current(context) && this.commitRoot() === root && this.message.trim() === message) this.clearMessage();
      } catch (e) { if (this.current(context)) this.note = `Commit failed: ${e}`; }
      finally { this.busy = false; this.refresh(cx, true); cx.notify(); }
    });
    cx.notify();
  }

  gutter(size) { return Math.ceil(this.gutterChars * charWidth(size)) + 2; }

  diffRow({ kind, number, text }, t, size) {
    const height = rowHeight(size);
    if (kind === "@") return div().w_full().px(12).h(height).flex_none().truncate().bg(t.raised).text_color(t.dim).child(text);
    return h_flex().w_full().h(height).flex_none().gap(10).when(kind === "+", (e) => e.bg(t.ansi2 + "18")).when(kind === "-", (e) => e.bg(t.ansi1 + "18"))
      .child(div().w(this.gutter(size)).flex_none().text_right().text_color(t.dim).child(number === undefined ? "" : String(number)))
      .child(div().flex_1().min_w(0).truncate().child(text));
  }

  render(cx) {
    if (key() !== this.context?.key) this.refresh(cx);
    else this.refreshIfDue(cx);
    const t = theme(), size = settings().font_size, add = this.files.reduce((n, f) => n + f.add, 0), del = this.files.reduce((n, f) => n + f.del, 0);
    const enabled = Boolean(this.message.trim() && this.commitRoot() && !this.busy && !this.loading);
    const bare = props()?.bare === true;
    return v_flex().id("changes").size_full().min_h(0).overflow_hidden().text_color(t.foreground).text_size(13)
      .when(!bare, el => el.rounded(10).bg(t.background).border_1().border_color(t.border))
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "escape" && this.typing) { this.typing = false; this.handle.focus(); cx.stop_propagation(); cx.notify(); }
      })
      // Bare (the Arc panel): a plain title in regular weight, as an editorial
      // column heading, and the count in a small tag.
      .child(h_flex().h(bare ? 46 : 42).flex_none().px(bare ? 16 : 14).gap(8).items_center()
        .when(bare, el => el.pt(6).text_size(14))
        .when(!bare, el => el.border_b(1).border_color(t.border))
        .child((bare ? div() : div().font_semibold()).child("Changes"))
        .child(div().px(5).py(1).rounded(3).border_1().border_color(t.border).when(bare, el => el.bg(t.raised)).text_size(10.5).text_color(bare ? t.foreground : t.muted).child(`${this.files.length} files`))
        .child(div().flex_1()).child(div().text_size(11).text_color(t.ansi2).child(`+${add}`)).child(div().text_size(11).text_color(t.ansi1).child(`−${del}`)))
      // overflow_y_scrollbar() wraps the list, so its flex sizing never reached the panel's layout.
      .child(div().flex_1().min_h(44).max_h(this.files.length * 28 + new Set(this.files.map(f => f.alias).filter(Boolean)).size * 24 + 12).relative().border_b(1).border_color(t.border)
        .child(v_flex().id("changes-list").absolute().inset_0().overflow_y_scroll().p(6).children(this.files.flatMap((f, index) => {
        const parts = f.path.split("/"), name = parts.pop();
        const group = f.alias && this.files[index - 1]?.root !== f.root
          ? [div().h(24).flex_none().px(8).flex().items_center().text_size(12).text_color(t.muted).truncate().child(f.alias)] : [];
        return [...group, h_flex().id(`change-${f.id}`).h(28).flex_none().px(8).gap(8).items_center().rounded(4).cursor_pointer().when(this.open === f.id, (e) => e.bg(t.selected)).hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.pick(f.id, cx))
          .child(div().w(14).text_size(11).text_color(f.status === "A" ? t.ansi2 : f.status === "D" ? t.ansi1 : f.status === "U" ? t.ansi1 : t.blocked).child(f.status))
          .child(h_flex().flex_1().min_w(0).child(div().text_color(t.dim).truncate().child(parts.length ? parts.join("/") + "/" : "")).child(div().max_w(260).min_w(0).truncate().child(name)))
          .when(f.add > 0, (e) => e.child(div().text_size(11).text_color(t.ansi2).child(`+${f.add}`))).when(f.del > 0, (e) => e.child(div().text_size(11).text_color(t.ansi1).child(`−${f.del}`)))];
      })).when(!this.files.length, (e) => e.child(div().p(8).text_color(t.dim).child(this.error || (this.loading ? "Loading changes…" : this.hasRepo ? "No uncommitted changes" : "No folder")))))
        .child(Scrollbar.vertical("changes-list").absolute().inset_0()))
      .when(Boolean(this.error && this.files.length), el => el.child(div().px(12).py(4).text_size(11).text_color(t.blocked).child(this.error)))
      .when(this.limited, el => el.child(div().px(12).py(4).text_size(11).text_color(t.dim).child("Showing up to 1,000 changed files per repository")))
      .child(div().flex_1().min_h(0).relative().font_family(settings().font_family ?? "JetBrains Mono").text_size(size)
        .child(div().id("changes-diff-x").size_full().overflow_x_scrollbar()
          .child(div().w_full().min_w(Math.max(300, this.longest * charWidth(size) + this.gutter(size) + 20)).h_full().child(v_virtual_list("changes-diff", this.rows.length, rowHeight(size), (i) => String(i),
            (range) => this.rows.slice(range.start, range.end).map((row) => this.diffRow(row, t, size))).size_full())))
        .child(Scrollbar.vertical("changes-diff").viewport_from_layout().absolute().inset_0())
        .when(!this.open && this.files.length > 0, (e) => e.child(div().absolute().top(6).px(12).text_size(11).text_color(t.dim).child("Select a file to view its changes"))))
      .when(Boolean(this.note), (e) => e.child(div().px(10).pb(8).text_size(11).text_color(t.ansi1).child(this.note)))
      .when(Boolean(this.selectedFile()?.alias), el => el.child(div().px(12).py(4).truncate().text_size(11).text_color(t.muted).child(`提交到 ${this.selectedFile().alias}`)))
      .child(h_flex().flex_none().p(10).gap(8).border_t(1).border_color(t.border)
        .child(div().id("commit-message").flex_1().min_w(0).h(32).px(10).flex().items_center().rounded(4).border_1().border_color(this.typing ? t.accent : t.border).cursor_text().on_mouse_down("left", (_e, cx) => cx.stop_propagation()).child(Input.new(this.input).h_full().text_size(12).text_color(t.foreground)))
        .child(div().id("commit").h(32).px(14).flex().items_center().rounded(4).bg(enabled ? t.solid : t.raised).text_color(enabled ? t.solid_foreground : t.dim).text_size(12).when(enabled, (e) => e.cursor_pointer()).on_click((_e, cx) => this.commit(cx)).child(this.busy ? "Committing…" : "Commit")));
  }
}
