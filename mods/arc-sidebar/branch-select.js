// "新建 worktree" on both sides of the "新建工作区" window: a switch beside the
// name field, and while it is on, a dropdown of the branch the worktree starts
// from. The dropdown lists local branches, then each remote's (workspaces.js
// branchMenu); typing in its field narrows it, ↑↓ and Enter pick. The "单个目录"
// side shows it beside the branch name (render); the "多个目录" side opens one
// from each ticked folder's tag (renderTag), for that repository alone.

import { div, svg } from "gpui-kit";
import { v_flex, h_flex, Input, InputState, Popover, Switch } from "gpui-base";
import { theme } from "herdr";
import { branchMenu } from "./workspaces.js";

const ICONS = {
  branch: "mods/workspace-chrome/git-branch.svg",
  chevron: "mods/workspace-chrome/chevron-down.svg",
  check: "mods/workspace-chrome/check.svg",
  spinner: "mods/workspace-chrome/spinner.svg",
};

export function worktreeSwitch(id, on, onChange, { disabled = false, tip = "" } = {}) {
  const t = theme();
  const track = h_flex().flex_none().w(28).h(16).p(2).items_center().rounded(8)
    .border_1().border_color(on ? t.accent : t.input).bg(on ? t.accent : t.raised)
    .when(on, (el) => el.justify_end())
    .child(div().size(10).rounded(5).bg(on ? t.accent_foreground : t.muted));
  return h_flex().id(`${id}-wrap`).flex_none().tooltip(tip).child(
    Switch.new(id).checked(on).disabled(disabled)
      .on_change((checked, cx) => onChange(checked, cx))
      .child(h_flex().h(32).px(8).gap(7).items_center().rounded(7)
        .when(disabled, (el) => el.opacity(0.5))
        .when(!disabled, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)))
        .child(track)
        .child(div().text_size(12).text_color(on ? t.foreground : t.muted).child("新建 worktree"))),
  );
}

export class BranchSelect {
  // opts.id: element ids start with it.
  // opts.repos(): inspectRepo results whose branches are listed.
  // opts.value(): the chosen branch; "" is the default entry.
  // opts.defaultEntry(): { label, detail } for "" at the top, or null for none.
  // opts.defaultName(): the branch a repository starts from when not told (single folder).
  // opts.loading(): whether the repositories are still being read.
  // opts.onPick(name, cx).
  constructor(cx, opts) {
    this.cx = cx;
    this.opts = opts;
    this.open = false;
    this.at = 0;
    this.items = [];
    this.query = InputState.new({ value: "", placeholder: "筛选分支" });
    this.query.on("change", (_e, cx) => {
      this.at = 0;
      (cx ?? this.cx).notify();
    });
    this.query.on("submit", (_e, cx) => {
      const item = this.items[this.at];
      if (item) this.pick(item.name, cx ?? this.cx);
    });
  }

  setOpen(open, cx) {
    if (this.open === open) return;
    this.open = open;
    if (open) {
      this.query.set_value("");
      this.at = -1;
      // The popover takes the keyboard as it opens; the field wants it.
      this.query.focus();
      cx?.timer?.after(40, () => this.query.focus());
    }
    (cx ?? this.cx).notify();
  }

  close(cx) {
    this.setOpen(false, cx);
  }

  pick(name, cx) {
    this.open = false;
    this.opts.onPick(name, cx ?? this.cx);
    (cx ?? this.cx).notify();
  }

  // ↑↓ move the highlight, Enter picks it, Escape closes. Answers whether the key was taken.
  key(event, cx) {
    if (!this.open) return false;
    if (event.key === "escape") {
      this.close(cx);
      return true;
    }
    if (event.key !== "down" && event.key !== "up") return false;
    if (!this.items.length) return true;
    const step = event.key === "down" ? 1 : -1;
    this.at = this.at < 0 ? (step > 0 ? 0 : this.items.length - 1) : (this.at + step + this.items.length) % this.items.length;
    (cx ?? this.cx).notify();
    return true;
  }

  tags(entry, total) {
    const tags = [];
    if (entry.current && entry.current === total) tags.push("当前");
    if (entry.tracking && entry.tracking === total) tags.push("跟踪");
    else if (entry.name === this.opts.defaultName?.()) tags.push("默认");
    if (total > 1 && entry.count < total) tags.push(`${entry.count}/${total} 个仓库`);
    return tags.join(" · ");
  }

  label(value) {
    if (!value) return this.opts.defaultEntry?.()?.label ?? "";
    return value === "HEAD" ? "HEAD（当前提交）" : value;
  }

  row(t, index, { name, label, detail = "", tags = "" }, chosen) {
    const id = this.opts.id;
    return h_flex().id(`${id}-item-${index}`).flex_none().min_h(28).px(8).py(4).gap(8).items_center().rounded(6)
      .role("list_box_option").aria_selected(chosen)
      .when(index === this.at, (el) => el.bg(t.hover).aria_active_descendant())
      .cursor_pointer().hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => this.pick(name, cx))
      .child(div().flex_none().w(12).when(chosen, (el) => el.child(svg(ICONS.check).size(12).text_color(t.accent))))
      .child(v_flex().flex_1().min_w(0)
        .child(div().truncate().text_size(12).text_color(t.foreground).child(label))
        .when(Boolean(detail), (el) => el.child(div().truncate().text_size(10.5).text_color(t.dim).child(detail))))
      .when(Boolean(tags), (el) => el.child(div().flex_none().text_size(10.5).text_color(t.dim).child(tags)));
  }

  renderMenu(t, value) {
    const repos = this.opts.repos() ?? [];
    const query = this.query.value();
    const groups = branchMenu(repos, query);
    const fallback = this.opts.defaultEntry?.() ?? null;
    const items = [];
    const rows = [];
    if (fallback && !query.trim()) {
      items.push({ name: "" });
      rows.push(this.row(t, 0, { name: "", label: fallback.label, detail: fallback.detail }, !value));
    }
    for (const group of groups) {
      rows.push(div().flex_none().px(8).pt(8).pb(3).text_size(10.5).font_medium().text_color(t.dim).child(group.title));
      for (const entry of group.entries) {
        const index = items.length;
        items.push({ name: entry.name });
        rows.push(this.row(t, index, { name: entry.name, label: entry.name, tags: this.tags(entry, repos.length) }, entry.name === value));
      }
      if (group.more) {
        rows.push(div().flex_none().px(8).py(4).text_size(10.5).text_color(t.dim).child(`还有 ${group.more} 个，输入名称筛选`));
      }
    }
    this.items = items;
    if (this.at < 0) this.at = Math.max(0, items.findIndex((item) => item.name === value));
    if (this.at >= items.length) this.at = items.length - 1;
    const empty = this.opts.loading?.() ? "正在读取分支…" : repos.length ? "没有匹配的分支" : "没有可选的分支";
    return v_flex().id(`${this.opts.id}-menu`).w(320).max_h(320).p(4).gap(4).rounded(8)
      .border_1().border_color(t.border).bg(t.popover).shadow_lg().text_color(t.foreground)
      .on_key_down((event, cx) => {
        if (this.key(event, cx)) cx.stop_propagation();
      })
      .child(Input.new(this.query).flex_none().h(28).px(8).items_center().rounded(6)
        .border_1().border_color(t.input).bg(t.background).text_size(12).text_color(t.foreground))
      .child(v_flex().id(`${this.opts.id}-list`).role("list_box").flex_1().min_h(0).gap(1).overflow_y_scroll()
        .when(!rows.length, (el) => el.child(div().px(8).py(6).text_size(11.5).text_color(t.muted).child(empty)))
        .children(rows));
  }

  // `width`: the trigger's width in pixels, or null to fill the row.
  // `anchor`: the menu's corner on the trigger; "bottom_right" opens it upward,
  // "top_right" downward.
  render(width = null, anchor = "bottom_right") {
    const t = theme();
    const value = this.opts.value();
    const label = this.label(value);
    const loading = Boolean(this.opts.loading?.());
    const trigger = h_flex().id(`${this.opts.id}-trigger`).h(30).px(9).gap(6).items_center().rounded(7)
      .when(width === null, (el) => el.w_full()).when(width !== null, (el) => el.w(width))
      .border_1().border_color(this.open ? t.accent : t.input).bg(t.background)
      .cursor_pointer().hover((s) => s.bg(t.hover))
      .tooltip("新 worktree 从这个分支开始")
      .child(svg(ICONS.branch).size(12).flex_none().text_color(t.dim))
      .child(div().flex_1().min_w(0).truncate().text_size(13).text_color(label ? t.foreground : t.dim).child(label || "基准分支"))
      .child(loading
        ? svg(ICONS.spinner).size(12).flex_none().text_color(t.working).spin(900)
        : svg(ICONS.chevron).size(14).flex_none().text_color(t.dim));
    return this.popover(t, trigger, anchor, value);
  }

  // A small trigger inside a folder's tag. `label` is the branch shown, `tone`
  // "default" (the repository's own), "chosen" or "missing" (it has no such branch).
  renderTag({ label, tone = "default", tip = "" }) {
    const t = theme();
    const color = tone === "missing" ? t.blocked : tone === "chosen" ? t.foreground : t.muted;
    const loading = Boolean(this.opts.loading?.());
    const trigger = h_flex().id(`${this.opts.id}-trigger`).flex_none().h(18).pl(5).pr(3).gap(4).items_center().rounded(4)
      .border_1().border_color(this.open ? t.accent : tone === "missing" ? t.blocked : t.border).bg(t.background)
      .cursor_pointer().hover((s) => s.bg(t.hover))
      .tooltip(tip)
      .child(svg(ICONS.branch).size(11).flex_none().text_color(tone === "missing" ? t.blocked : t.dim))
      .child(div().max_w(180).truncate().text_size(11.5).text_color(color).child(loading ? "读取分支…" : label))
      .child(loading
        ? svg(ICONS.spinner).size(11).flex_none().text_color(t.working).spin(900)
        : svg(ICONS.chevron).size(12).flex_none().text_color(t.dim));
    // The tags sit under the folder list, so the menu opens upward over it, from the tag's left edge.
    return this.popover(t, trigger, "bottom_left", this.opts.value());
  }

  popover(t, trigger, anchor, value) {
    return Popover.new(this.opts.id).anchor(anchor).open(this.open)
      .on_open_change((open, cx) => this.setOpen(open, cx))
      .trigger(trigger)
      .content(this.renderMenu(t, value));
  }
}
