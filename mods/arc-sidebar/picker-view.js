// The folder picker on both sides of the "新建工作区" window. One field is both
// the path and the search, as in Zed's path prompt (folder-picker.js reads it).
// ↑↓ move the highlight, Tab opens the highlighted folder, and deleting the "/"
// a path ends in goes up a level. Empty, it lists recent folders and the home
// folder. Enter hands the highlighted row to whoever made the picker.
//
// Given `checked`, the list is a checklist ("多个目录"): a row shows whether it
// is ticked, a click on its box is handed over like Enter, and a click anywhere
// else on it opens the folder (the current folder and a workspace's root are
// handed over instead).

import { div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Scrollbar, ScrollHandle } from "gpui-base";
import { exec, home, window, shared, setShared, theme } from "herdr";
import {
  LIST_SCRIPT,
  parseListing,
  parentDirOf,
  joinDirPath,
  splitPathQuery,
  dirTarget,
  displayPath,
  parentInput,
  rankFolders,
  rankRecents,
  hitSegments,
  baseName,
  normFolder,
} from "./folder-picker.js";

const RECENT_FOLDERS_KEY = "arc.recentFolders";

// Lucide icons (ISC) shipped with this mod, and Herdr's own.
export const PICKER_ICONS = {
  home: "mods/arc-sidebar/icons/house.svg",
  up: "mods/arc-sidebar/icons/arrow-up.svg",
  eye: "mods/arc-sidebar/icons/eye.svg",
  eyeOff: "mods/arc-sidebar/icons/eye-off.svg",
  folderOpen: "mods/arc-sidebar/icons/folder-open.svg",
  folderGit: "mods/arc-sidebar/icons/folder-git-2.svg",
  enter: "mods/arc-sidebar/icons/corner-down-left.svg",
  folder: "mods/workspace-chrome/folder.svg",
  workspace: "mods/workspace-chrome/layers.svg",
  check: "mods/workspace-chrome/check.svg",
  open: "mods/workspace-chrome/chevron-right.svg",
  remove: "mods/workspace-chrome/x.svg",
};

// Folders picked before, newest first, per machine ("" is this computer).
export function recentFolders(machine) {
  const all = shared(RECENT_FOLDERS_KEY);
  const list = all && typeof all === "object" && !Array.isArray(all) ? all[machine ?? ""] : null;
  return Array.isArray(list) ? list.filter((p) => typeof p === "string" && p) : [];
}

export function rememberFolder(machine, path) {
  const all = shared(RECENT_FOLDERS_KEY);
  const map = all && typeof all === "object" && !Array.isArray(all) ? { ...all } : {};
  const key = normFolder(machine, path);
  map[machine ?? ""] = [path, ...recentFolders(machine).filter((p) => normFolder(machine, p) !== key)].slice(0, 20);
  setShared(RECENT_FOLDERS_KEY, map);
}

// The resolved folder, its own marks, and the folders in it (folder-picker.js).
// A folder that is not there is a listing with `missing`, not an error.
export async function listFolders(targetPath, on) {
  const missing = () => ({ path: String(targetPath ?? ""), git: false, branch: "", ws: false, entries: [], missing: true });
  const windowsList = async () => {
    const escaped = String(targetPath ?? "").replace(/['‘’‚‛]/g, "$&$&");
    const ps = [
      "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false);",
      "& { param($p)",
      "  $t = if (-not $p -or $p -eq '~') { $HOME } elseif ($p.StartsWith('~/') -or $p.StartsWith('~\\')) { Join-Path $HOME $p.Substring(2) } else { $p };",
      "  if (-not (Test-Path -LiteralPath $t -PathType Container)) { exit 2 };",
      "  $resolved = (Resolve-Path -LiteralPath $t -ErrorAction Stop).Path;",
      "  $dirs = @(Get-ChildItem -LiteralPath $resolved -Directory -Force -ErrorAction Stop | Where-Object Name -ne '.git' | Select-Object -First 400 -ExpandProperty Name);",
      "  @{ path = $resolved; dirs = $dirs } | ConvertTo-Json -Compress",
      `} '${escaped}'`,
    ].join(" ");
    const r = await exec("powershell", ["-NoProfile", "-Command", ps], { on });
    if (r.code === 2) return missing();
    if (r.code !== 0) throw new Error((r.stderr || r.stdout || "无法读取文件夹").trim());
    const parsed = JSON.parse(r.stdout || "{}");
    const dirs = Array.isArray(parsed.dirs) ? parsed.dirs : parsed.dirs ? [parsed.dirs] : [];
    const entries = dirs.map((name) => ({ name: String(name), git: false, branch: "", ws: false }));
    return { path: parsed.path || targetPath, git: false, branch: "", ws: false, entries };
  };

  if (!on && window()?.platform === "windows") return windowsList();

  let r;
  try {
    r = await exec("sh", ["-c", LIST_SCRIPT, "arc-dirs", String(targetPath ?? "")], { on });
  } catch (e) {
    if (on && String(e).includes("cannot start sh")) return windowsList();
    throw e;
  }
  if (r.code === 2) return missing();
  if (r.code !== 0) throw new Error((r.stderr || "没有访问权限，无法打开这个文件夹").trim());
  return parseListing(r.stdout, targetPath);
}

function statusLine(t, text, color, spinner = false) {
  return h_flex()
    .flex_none()
    .px(10)
    .py(8)
    .gap(8)
    .items_center()
    .text_size(12)
    .text_color(color)
    .when(spinner, (el) => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).text_color(t.working).spin(900)))
    .child(div().min_w(0).child(text));
}

export class FolderPicker {
  // opts.machine: null for this computer.
  // opts.recents(): folders that are workspaces already, newest first; with
  //   opts.showAdded they are marked "已添加".
  // opts.checked(row): makes the list a checklist and says whether a row is ticked.
  // opts.onPick(row, { secondary, click }, cx): Enter (secondary for ⌘↵), and in
  //   a checklist a click on a box, the current folder or a workspace's root.
  //   `row` is null when nothing is listed for the text.
  // opts.onHighlight(row, cx): the highlighted row may have changed.
  // opts.emptyNote(target, { missing }): what a folder with nothing to show says
  //   instead of the usual line; the workspace storage names itself this way.
  // opts.id: prefix for element ids, so two pickers in one window keep apart.
  constructor(cx, opts = {}) {
    this.opts = opts;
    this.id = opts.id ?? "fp";
    this.machine = opts.machine ?? null;
    // A machine's home is learned from its first listing.
    this.userHome = this.machine ? "" : (home() || "");
    this.showHidden = false;
    this.listings = new Map();
    this.loading = new Set();
    this.slow = new Set();
    this.sel = 0;
    this.rowChild = [];
    this.text = "";
    this.focused = false;
    this.scroll = ScrollHandle.new();
    this.input = InputState.new({ value: "", placeholder: opts.placeholder ?? "搜索文件夹，或输入路径，如 ~/Code/herdr" });
    this.input.on("change", (_e, cx) => this.onChange(cx));
    this.input.on("submit", (e, cx) => this.opts.onPick?.(this.selectedRow(), { secondary: Boolean(e?.secondary) }, cx));
    this.input.on("focus", (_e, cx) => {
      this.focused = true;
      cx.notify();
    });
    this.input.on("blur", (_e, cx) => {
      this.focused = false;
      cx.notify();
    });
    this.ensureListing("~", cx);
  }

  get checklist() {
    return typeof this.opts.checked === "function";
  }

  focus() {
    this.focused = true;
    this.input.focus();
  }

  onChange(cx) {
    const next = this.input.value();
    const prev = this.text;
    // Deleting the "/" a path ends in goes up a level: "~/Code/" → "~/".
    if (/[\\/]$/.test(prev) && next === prev.slice(0, -1) && this.cursorAtEnd(next)) {
      const up = parentInput(prev, this.userHome);
      if (up !== null) {
        this.setPath(up, cx);
        return;
      }
    }
    this.text = next;
    this.changed(cx);
  }

  cursorAtEnd(text) {
    try {
      const range = this.input.selected_range();
      return range.start === range.end && range.end === text.length;
    } catch {
      return true;
    }
  }

  setPath(text, cx) {
    // Set first: a change event from set_value then finds nothing new.
    this.text = text;
    this.input.set_value(text);
    this.input.set_selected_range({ start: text.length, end: text.length });
    this.changed(cx);
  }

  changed(cx) {
    this.sel = 0;
    const { dir } = splitPathQuery(this.text);
    if (dir) this.ensureListing(dirTarget(dir), cx);
    this.scroll.scroll_to_item(0);
    this.highlightChanged(cx);
    cx.notify();
  }

  highlightChanged(cx) {
    this.opts.onHighlight?.(this.selectedRow(), cx);
  }

  ensureListing(target, cx) {
    if (this.listings.has(target) || this.loading.has(target)) return;
    this.loading.add(target);
    // Only a slow listing (a machine, a big folder) shows the loading row.
    cx.timer.after(150, (cx) => {
      if (!this.loading.has(target)) return;
      this.slow.add(target);
      cx.notify();
    });
    cx.spawn(async (cx) => {
      let listing;
      try {
        listing = await listFolders(target, this.machine);
      } catch (e) {
        listing = { path: "", git: false, branch: "", ws: false, entries: [], error: String(e?.message ?? e) };
      }
      this.listings.set(target, listing);
      this.loading.delete(target);
      this.slow.delete(target);
      if (target === "~" && listing.path && !this.userHome) this.userHome = listing.path;
      this.highlightChanged(cx);
      cx.notify();
    });
  }

  // Folders picked before on this machine, then the workspaces it already has.
  recentItems() {
    const machine = this.machine;
    const existing = this.opts.recents?.() ?? [];
    const added = new Set(this.opts.showAdded ? existing.map((p) => normFolder(machine, p)) : []);
    const seen = new Set();
    const out = [];
    for (const path of [...recentFolders(machine), ...existing]) {
      const key = normFolder(machine, path);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ path, name: baseName(path) || path, display: displayPath(path, this.userHome), added: added.has(key) });
      if (out.length >= 12) break;
    }
    return out;
  }

  // What the list shows for the text typed: sections of rows, and the rows alone.
  model() {
    const machine = this.machine;
    const { dir, query } = splitPathQuery(this.text);
    const sections = [];
    if (!dir) {
      const recents = rankRecents(this.recentItems(), query).map((r) => ({ ...r, kind: "recent", input: `${r.display}/` }));
      const taken = new Set(recents.map((r) => normFolder(machine, r.path)));
      const listing = this.listings.get("~");
      const children = listing && !listing.error
        ? rankFolders(listing.entries, query, this.showHidden)
          .map((e) => ({ ...e, kind: "child", path: joinDirPath(listing.path, e.name), input: `~/${e.name}/` }))
          .filter((r) => !taken.has(normFolder(machine, r.path)))
        : [];
      if (recents.length) sections.push({ key: "recent", title: "最近使用", rows: recents });
      sections.push({
        key: "home",
        target: "~",
        title: "主目录",
        rows: children,
        loading: !listing && this.slow.has("~"),
        missing: Boolean(listing?.missing),
        error: listing?.error ?? "",
      });
    } else {
      const target = dirTarget(dir);
      const listing = this.listings.get(target);
      const rows = [];
      if (listing && !listing.error && !listing.missing) {
        if (!query) {
          const atHome = displayPath(listing.path, this.userHome) === "~";
          rows.push({
            kind: "current",
            name: atHome ? "主目录" : (baseName(listing.path) || listing.path),
            path: listing.path,
            git: listing.git,
            branch: listing.branch,
            ws: listing.ws,
            hits: [],
          });
        }
        const sep = dir.endsWith("\\") ? "\\" : "/";
        for (const e of rankFolders(listing.entries, query, this.showHidden)) {
          rows.push({ ...e, kind: "child", path: joinDirPath(listing.path, e.name), input: `${dir}${e.name}${sep}` });
        }
      }
      sections.push({
        key: "dir",
        target,
        rows,
        pending: !listing,
        loading: !listing && this.slow.has(target),
        missing: Boolean(listing?.missing),
        error: listing?.error ?? "",
      });
    }
    return { sections, rows: sections.flatMap((s) => s.rows), query, dir };
  }

  selectedRow() {
    const { rows } = this.model();
    return rows[Math.min(this.sel, rows.length - 1)] ?? null;
  }

  // What a folder with nothing to show says: its own line when the owner named
  // it (the workspace storage), else that it is empty or not there.
  emptyNote(target, missing) {
    const custom = target ? this.opts.emptyNote?.(target, { missing }) : "";
    return custom || (missing ? "这个文件夹不存在" : "这个文件夹里没有子文件夹");
  }

  // ↑↓ and Tab, while the field has the keyboard. Answers whether it took the key.
  key(e, cx) {
    if (!this.focused) return false;
    const m = e.modifiers ?? {};
    if (m.control || m.alt || m.platform) return false;
    if (e.key === "down" || e.key === "up") this.move(e.key === "down" ? 1 : -1, cx);
    else if (e.key === "tab" && !m.shift) this.enter(this.selectedRow(), cx);
    else return false;
    cx.stop_propagation();
    cx.notify();
    return true;
  }

  move(step, cx) {
    const { rows } = this.model();
    if (!rows.length) return;
    this.sel = Math.max(0, Math.min(rows.length - 1, Math.min(this.sel, rows.length - 1) + step));
    const child = this.rowChild[this.sel];
    if (child !== undefined) this.scroll.scroll_to_item(child);
    this.highlightChanged(cx);
  }

  // The folder above the one listed, as the field's text. Null at the top, and
  // when the list is the recent folders and the home folder's.
  parentPath() {
    const { dir } = splitPathQuery(this.text);
    return dir ? parentInput(dir, this.userHome) : null;
  }

  up(cx) {
    const parent = this.parentPath();
    if (parent !== null) this.setPath(parent, cx);
  }

  // Opens a folder in the list: its path goes in the field, and its folders show.
  enter(row, cx) {
    if (!row || row.kind === "current") return;
    this.setPath(row.input, cx);
  }

  click(row, index, event, cx) {
    this.sel = index;
    if (this.checklist) {
      // A click opens a folder; its box ticks it (tick()). The current folder
      // has nowhere to open, and a workspace's root is handed over to be opened.
      // The second click of a double-click would open whatever folder came to
      // sit under the pointer, so only the first counts.
      if ((event?.click_count ?? 1) < 2) {
        if (row.kind === "current" || row.ws) this.opts.onPick?.(row, { click: true }, cx);
        else this.enter(row, cx);
      }
    } else if (event?.click_count >= 2) {
      if (row.kind === "current") this.opts.onPick?.(row, { click: true }, cx);
      else this.enter(row, cx);
    }
    this.highlightChanged(cx);
    this.focus();
    cx.notify();
  }

  // A click on a row's box in a checklist: the row is handed over like Enter.
  tick(row, index, event, cx) {
    this.sel = index;
    // A second click of a double-click would undo the first.
    if ((event?.click_count ?? 1) < 2) this.opts.onPick?.(row, { click: true }, cx);
    this.highlightChanged(cx);
    this.focus();
    cx.notify();
  }

  // The typed path as a folder, for when nothing in the list stands for it:
  // its folder isn't read yet, or it was pasted whole. Throws if it isn't one.
  async resolveTyped() {
    const typed = this.text.trim();
    if (!typed) return null;
    const res = await listFolders(dirTarget(typed), this.machine);
    if (res.missing) throw new Error("这个文件夹不存在");
    const path = res.path || typed;
    return { kind: "typed", path, name: baseName(path) || path, git: res.git, branch: res.branch, ws: res.ws };
  }

  iconButton(id, icon, tip, onClick, active = false, disabled = false) {
    const t = theme();
    return h_flex()
      .id(`${this.id}-${id}`)
      .flex_none()
      .size(28)
      .items_center()
      .justify_center()
      .rounded(6)
      .text_color(active ? t.accent : t.dim)
      .tooltip(tip)
      .when(disabled, (el) => el.opacity(0.4))
      .when(!disabled, (el) =>
        el
          .cursor_pointer()
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => {
            onClick(cx);
            this.focus();
          }),
      )
      .child(svg(icon).size(15));
  }

  renderSearch() {
    const t = theme();
    return h_flex()
      .flex_none()
      .h(38)
      .pl(11)
      .pr(4)
      .gap(8)
      .items_center()
      .rounded(8)
      .border_1()
      .border_color(this.focused ? t.accent : t.input)
      .bg(t.background)
      .child(svg("mods/workspace-chrome/search.svg").size(15).flex_none().text_color(t.dim))
      .child(Input.new(this.input).flex_1().h_full().text_size(13).text_color(t.foreground))
      .when(this.loading.size > 0, (el) =>
        el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)),
      )
      .child(this.iconButton("up", PICKER_ICONS.up, "上一级文件夹", (cx) => this.up(cx), false, this.parentPath() === null))
      .child(this.iconButton("home", PICKER_ICONS.home, "主目录", (cx) => this.setPath("~/", cx)))
      .child(
        this.iconButton(
          "hidden",
          this.showHidden ? PICKER_ICONS.eye : PICKER_ICONS.eyeOff,
          this.showHidden ? "不显示以 . 开头的文件夹" : "显示以 . 开头的文件夹",
          (cx) => {
            this.showHidden = !this.showHidden;
            this.sel = 0;
            this.highlightChanged(cx);
            cx.notify();
          },
          this.showHidden,
        ),
      );
  }

  renderName(row, color, t) {
    if (!row.hits?.length) return div().min_w(0).truncate().text_color(color).child(row.name);
    return h_flex()
      .min_w(0)
      .overflow_hidden()
      .children(
        hitSegments(row.name, row.hits).map((seg) =>
          div().flex_none().text_color(seg.hit ? t.accent : color).when(seg.hit, (el) => el.font_semibold()).child(seg.text),
        ),
      );
  }

  renderRow(row, index, on, t) {
    const current = row.kind === "current";
    const checklist = this.checklist;
    const ticked = checklist && !row.ws && Boolean(this.opts.checked(row));
    const icon = row.ws ? PICKER_ICONS.workspace : current ? PICKER_ICONS.folderOpen : row.git ? PICKER_ICONS.folderGit : PICKER_ICONS.folder;
    const where = row.kind === "recent" ? displayPath(parentDirOf(row.path) ?? "", this.userHome) : "";
    const badge = (text) => div().flex_none().px(5).py(1).rounded(4).bg(t.raised).text_size(10.5).text_color(t.dim).child(text);
    return h_flex()
      .id(`${this.id}-row-${index}`)
      .flex_none()
      .h(30)
      // In a checklist the box's strip reaches the row's left edge, to be easy to hit.
      .pl(checklist ? 0 : 10)
      .pr(10)
      .gap(9)
      .items_center()
      .rounded(6)
      .cursor_pointer()
      // The keyboard's row is tinted with the accent so a hovered row can't pass for it.
      .when(on, (el) => el.bg(`${t.accent}26`))
      .when(!on, (el) => el.hover((s) => s.bg(t.hover)))
      .on_click((e, cx) => this.click(row, index, e, cx))
      .when(checklist, (el) =>
        el.child(
          row.ws
            ? div().flex_none().w(28)
            : h_flex()
              .id(`${this.id}-tick-${index}`)
              .flex_none()
              .w(28)
              .h_full()
              .pl(10)
              .items_center()
              .tooltip(ticked ? "取消勾选（↵）" : "勾选（↵）")
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click((e, cx) => {
                cx.stop_propagation();
                this.tick(row, index, e, cx);
              })
              .child(
                h_flex()
                  .flex_none()
                  .size(15)
                  .items_center()
                  .justify_center()
                  .rounded(4)
                  .border_1()
                  .border_color(ticked ? t.accent : t.input)
                  .bg(ticked ? t.accent : t.background)
                  .when(ticked, (box) => box.child(svg(PICKER_ICONS.check).size(11).text_color(t.accent_foreground))),
              ),
        ),
      )
      .child(svg(icon).size(15).flex_none().text_color(current || row.ws ? t.accent : on ? t.foreground : t.muted))
      .child(this.renderName(row, row.hidden ? t.muted : t.foreground, t))
      .when(current, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child("当前文件夹")))
      .when(Boolean(where), (el) => el.child(div().min_w(0).truncate().text_size(11).text_color(t.dim).child(where)))
      .child(div().flex_1())
      .when(Boolean(row.added), (el) => el.child(badge("已添加")))
      .when(Boolean(row.ws), (el) =>
        el.child(badge("多项目工作区").id(`${this.id}-ws-${index}`).when(checklist, (tag) => tag.tooltip("单击打开这个工作区"))),
      )
      .when(Boolean(row.git), (el) =>
        el.child(
          h_flex()
            .flex_none()
            .max_w(170)
            .gap(4)
            .items_center()
            .text_size(11)
            .text_color(t.dim)
            .child(svg("mods/workspace-chrome/git-branch.svg").size(11).flex_none())
            .child(div().min_w(0).truncate().child(row.branch || "Git")),
        ),
      )
      .when(on && !checklist, (el) =>
        el.child(
          h_flex()
            .flex_none()
            .h(18)
            .px(4)
            .items_center()
            .rounded(4)
            .border_1()
            .border_color(t.border)
            .bg(t.raised)
            .child(svg(PICKER_ICONS.enter).size(11).text_color(t.muted)),
        ),
      )
      // In a checklist the row opens on a click anyway; the chevron says so, and
      // opens a workspace's root, whose row is handed over instead.
      .when(checklist && !current, (el) =>
        el.child(
          h_flex()
            .id(`${this.id}-in-${index}`)
            .flex_none()
            .size(22)
            .items_center()
            .justify_center()
            .rounded(5)
            .text_color(t.dim)
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .tooltip("进入这个文件夹（Tab）")
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => {
              cx.stop_propagation();
              this.enter(row, cx);
              this.focus();
            })
            .child(svg(PICKER_ICONS.open).size(13)),
        ),
      );
  }

  renderList() {
    const t = theme();
    const machineLabel = this.machine ?? "本机";
    const model = this.model();
    const { sections, rows } = model;
    if (this.sel > rows.length - 1) this.sel = Math.max(0, rows.length - 1);

    // The list's children, and where each row sits among them for scroll_to_item.
    const children = [];
    this.rowChild = [];
    let index = 0;
    for (const section of sections) {
      const shown = section.rows.length || section.loading || section.missing || section.error;
      if (section.title && shown) {
        children.push(
          h_flex()
            .flex_none()
            .px(10)
            .pt(children.length ? 10 : 4)
            .pb(4)
            .gap(6)
            .items_center()
            .text_size(11)
            .font_medium()
            .text_color(t.dim)
            .when(section.key === "recent", (el) => el.child(svg("mods/workspace-chrome/clock.svg").size(11)))
            .when(section.key === "home", (el) => el.child(svg(PICKER_ICONS.home).size(11)))
            .child(section.title),
        );
      }
      if (section.loading) children.push(statusLine(t, `正在读取${machineLabel}的文件夹…`, t.dim, true));
      if (section.missing) children.push(statusLine(t, this.emptyNote(section.target, true), t.dim));
      if (section.error) children.push(statusLine(t, section.error, t.blocked));
      for (const row of section.rows) {
        this.rowChild.push(children.length);
        children.push(this.renderRow(row, index, index === this.sel, t));
        index++;
      }
    }
    if (!rows.length && !sections.some((s) => s.pending || s.loading || s.missing || s.error)) {
      children.push(
        statusLine(
          t,
          model.query
            ? `没有名称包含「${model.query}」的文件夹`
            : this.emptyNote(model.dir ? dirTarget(model.dir) : "~", false),
          t.dim,
        ),
      );
    }

    return div()
      .relative()
      .flex_1()
      .min_h(0)
      .rounded(8)
      .border_1()
      .border_color(t.border)
      .bg(t.background)
      .child(
        v_flex()
          .id(`${this.id}-list`)
          .size_full()
          .p(4)
          .gap(1)
          .overflow_y_scroll()
          .track_scroll(this.scroll)
          .children(children),
      )
      .child(Scrollbar.vertical(`${this.id}-list`).mode("hover").absolute().inset_0());
  }
}
