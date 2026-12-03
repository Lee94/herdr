// The look the workspace windows share ("新建工作区" on both sides, and the
// window of a multi-folder workspace): a header with the title and the machine,
// a footer under a rule with the buttons on the right, the buttons, and fields.
// (test/workspaces.mjs stands in for these when it runs multi-workspace.js.)

import { div, svg } from "gpui-kit";
import { h_flex, Input } from "gpui-base";
import { theme } from "herdr";

const ICONS = {
  server: "mods/workspace-chrome/server.svg",
  monitor: "mods/workspace-chrome/monitor.svg",
  spinner: "mods/workspace-chrome/spinner.svg",
};

// The machine a window works on, as a small chip.
export function machineChip(machine) {
  const t = theme();
  return h_flex().flex_none().px(7).py(2).gap(5).items_center().rounded(5)
    .bg(t.raised).border_1().border_color(t.border).text_size(11).text_color(t.muted)
    .child(svg(machine ? ICONS.server : ICONS.monitor).size(11))
    .child(machine ?? "本机");
}

// extra: what sits right of the title, before "Esc" (the "单个目录 / 多个目录" switch).
export function dialogHeader({ icon, title, machine = null, extra = null }) {
  const t = theme();
  return h_flex().flex_none().px(16).pt(14).pb(10).gap(8).items_center().border_b_1().border_color(t.border)
    .child(svg(icon).size(16).flex_none().text_color(t.accent))
    .child(div().flex_none().font_semibold().text_size(14.5).child(title))
    .child(machineChip(machine))
    .child(div().flex_1())
    .when(Boolean(extra), (el) => el.child(extra))
    .child(div().flex_none().text_size(11).text_color(t.dim).child("Esc"));
}

// left: notes and small actions; right: the buttons, the main one last.
export function dialogFooter(left, right) {
  const t = theme();
  return h_flex().flex_none().px(16).py(12).gap(12).items_center().border_t_1().border_color(t.border)
    .child(h_flex().flex_1().min_w(0).gap(4).items_center().children(left.filter(Boolean)))
    .child(h_flex().flex_none().gap(8).items_center().children(right.filter(Boolean)));
}

export function dialogButton(id, label, action, { primary = false, danger = false, disabled = false, small = false } = {}) {
  const t = theme();
  return h_flex().id(id).flex_none().h(small ? 24 : 30).px(small ? 10 : primary ? 14 : 12).items_center().rounded(small ? 6 : 7)
    .text_size(small ? 12 : 12.5)
    .when(primary, (el) => el.bg(t.solid).text_color(t.solid_foreground).font_medium())
    .when(!primary, (el) => el.border_1().border_color(danger ? t.blocked : t.input).bg(t.raised)
      .text_color(danger ? t.blocked : t.foreground))
    .when(disabled, (el) => el.opacity(0.5))
    .when(!disabled, (el) => el.cursor_pointer()
      .hover((s) => (primary ? s.opacity(0.88) : s.bg(t.hover)))
      .on_click(action))
    .child(label);
}

// A quiet action with an icon: in a footer's left part, or a panel's heading.
export function linkButton(id, icon, label, action, { active = false, disabled = false, tip = "" } = {}) {
  const t = theme();
  return h_flex().id(id).flex_none().h(26).px(7).gap(5).items_center().rounded(6)
    .text_size(12).text_color(active ? t.accent : t.muted)
    .when(Boolean(tip), (el) => el.tooltip(tip))
    .when(disabled, (el) => el.opacity(0.5))
    .when(!disabled, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(action))
    .child(svg(icon).size(13).flex_none())
    .child(label);
}

// "正在处理…" with a spinner, in a footer's left part.
export function busyNote(text) {
  const t = theme();
  return h_flex().flex_none().gap(6).items_center().text_size(12).text_color(t.working)
    .child(svg(ICONS.spinner).size(12).text_color(t.working).spin(900))
    .child(text);
}

// A text field, with an icon in front if given; `focused` draws its ring.
// While `readOnly` it shows the value as text.
export function fieldBox(state, { icon = null, focused = false, readOnly = false, trailing = null } = {}) {
  const t = theme();
  return h_flex().h(32).px(10).gap(8).items_center().rounded(7)
    .border_1().border_color(focused ? t.accent : t.input).bg(t.background)
    .when(Boolean(icon), (el) => el.child(svg(icon).size(13).flex_none().text_color(t.dim)))
    .child(readOnly
      ? div().flex_1().min_w(0).truncate().text_size(13).text_color(t.muted).child(state.value())
      : Input.new(state).flex_1().h_full().text_size(13).text_color(t.foreground))
    .when(Boolean(trailing), (el) => el.child(trailing));
}
