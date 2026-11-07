// Machine buttons, then one folder per directory, then the terminals in that directory.

import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { spaces, machines, panes, focused, run, openOverlay, theme, shared, setShared, layout } from "herdr";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;
const eid = (s) => String(s ?? "local").replace(/[^a-zA-Z0-9_-]/g, "_");

function hash(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return (h >>> 0).toString(36);
}

const uid = (s) => `${eid(s)}_${hash(String(s ?? ""))}`;

const RANK = { blocked: 4, done: 3, working: 2, idle: 1 };

function worst(list) {
  let best = null;
  for (const status of list) if ((RANK[status] ?? 0) > (RANK[best] ?? 0)) best = status;
  return best;
}

function winPath(machine, path) {
  if (/^[A-Za-z]:[\\/]/.test(path ?? "")) return true;
  return machine == null && !String(path ?? "").startsWith("/");
}

function normFolder(machine, path) {
  let p = String(path ?? "").trim();
  if (!p) return "";
  if (winPath(machine, p)) {
    p = p.replace(/\//g, "\\");
    if (p.length > 3) p = p.replace(/\\+$/, "");
    return p.toLowerCase();
  }
  if (p.length > 1) p = p.replace(/\/+$/, "");
  return p;
}

function baseName(path) {
  const parts = String(path ?? "").replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? "";
}

function folderLabel(group) {
  const raw = String(group.path ?? "").trim();
  if (!raw || raw === "~") return group.spaces.find((s) => s.named)?.name || group.spaces[0]?.name || "Home";
  const base = baseName(raw);
  if (!base || /^[A-Za-z]:$/.test(base)) return group.spaces[0]?.name || raw;
  return base;
}

function parentLabel(path) {
  const parts = String(path ?? "").replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean);
  if (parts.length < 2) return "";
  return parts[parts.length - 2];
}

function termLabel(p) {
  const prog = p.program?.name;
  const live = (p.title ?? "").trim();
  const pathLike = /^[~/]|^[A-Za-z]:\\/.test(live);
  if (live && live !== prog && !pathLike) return live;
  return prog || p.mod || "Terminal";
}

function glyph(program, size, color) {
  if (!program?.icon) return svg("mods/workspace-chrome/terminal.svg").size(size).flex_none().text_color(color);
  return program.tint
    ? svg(program.icon).size(size).flex_none().text_color(color)
    : image(program.icon).w(size).h(size).flex_none();
}

function groupsOf(mine, all) {
  const groups = new Map();
  const ensure = (machine, path) => {
    const key = normFolder(machine, path);
    let group = groups.get(key);
    if (!group) {
      group = { key, path: path || "", machine, spaces: [], entries: [] };
      groups.set(key, group);
    } else if (path && !group.path) group.path = path;
    return group;
  };
  for (const space of mine) {
    const tabs = new Map((space.tabs ?? []).map((tab) => [tab.id, tab]));
    const terms = all.filter((pane) => tabs.has(pane.tab));
    if (!terms.length) {
      const group = ensure(space.machine, space.folder);
      if (!group.spaces.some((item) => item.id === space.id)) group.spaces.push(space);
      continue;
    }
    for (const pane of terms) {
      const group = ensure(space.machine, pane.cwd || space.folder);
      if (!group.spaces.some((item) => item.id === space.id)) group.spaces.push(space);
      group.entries.push({ pane, space, tab: tabs.get(pane.tab) });
    }
  }
  const list = [...groups.values()];
  for (const group of list) {
    group.entries.sort((a, b) => (a.space.index - b.space.index) || ((a.tab?.index ?? 0) - (b.tab?.index ?? 0)));
    group.label = folderLabel(group);
  }
  const counts = {};
  for (const group of list) counts[group.label] = (counts[group.label] ?? 0) + 1;
  for (const group of list) {
    const parent = parentLabel(group.path);
    if (counts[group.label] > 1 && parent) group.label = `${parent}/${group.label}`;
  }
  return list;
}

export default class ArcSidebar extends View {
  init() {
    this.picked = null;
    this.seenFocus = undefined;
    this.seenTerm = undefined;
    this.folded = new Set(JSON.parse(localStorage.getItem("arc.folded") ?? "[]"));
  }

  saveFolded() {
    localStorage.setItem("arc.folded", JSON.stringify([...this.folded]));
  }

  followFocus() {
    const focus = focused();
    const id = focus?.space ?? null;
    const term = focus?.terminal ?? null;
    if (id === this.seenFocus && term === this.seenTerm) return;
    this.seenFocus = id;
    this.seenTerm = term;
    const space = spaces().find((item) => item.id === id);
    if (!space) return;
    this.picked = space.machine ?? null;
    const pane = panes().find((item) => item.terminal && item.terminal === term)
      ?? panes().find((item) => item.pane && item.pane === focus?.pane);
    const key = normFolder(space.machine, pane?.cwd || space.folder);
    if (this.folded.delete(`f:${key}`)) this.saveFolded();
  }

  pick(machine, cx) {
    this.picked = machine ?? null;
    this.seenFocus = focused()?.space ?? null;
    this.seenTerm = focused()?.terminal ?? null;
    if (narrow()) {
      setShared("sidebar.collapsed", false);
      run("layout.resize", { id: "sidebar", px: shared("sidebar.width") ?? 268 });
    }
    cx.notify();
  }

  toggle(key, cx) {
    this.folded.has(key) ? this.folded.delete(key) : this.folded.add(key);
    this.saveFolded();
    cx.notify();
  }

  primarySpace(group) {
    const id = focused()?.space;
    return group.spaces.find((space) => space.id === id)
      ?? group.spaces.find((space) => space.active)
      ?? group.spaces[0];
  }

  openPane(space, pane) {
    run("space.select", { id: space.id });
    run("tab.select", { id: pane.tab });
    if (pane.pane) run("pane.focus", { pane: pane.pane });
    else if (pane.terminal) run("pane.focus", { terminal: pane.terminal });
  }

  openGroup(group) {
    const focus = focused();
    const current = group.entries.find((entry) => entry.pane.focused || (entry.pane.terminal && focus?.terminal === entry.pane.terminal));
    const entry = current ?? group.entries[0];
    if (!entry) {
      const space = this.primarySpace(group);
      if (space) run("space.select", { id: space.id });
      return;
    }
    this.openPane(entry.space, entry.pane);
  }

  addTerminal(group) {
    const space = this.primarySpace(group);
    if (!space) {
      const args = { machine: this.picked ?? "" };
      if (group.path) args.folder = group.path;
      run("space.new", args);
      return;
    }
    const args = { space: space.id };
    if (group.path) args.folder = group.path;
    run("tab.new", args);
  }

  machineNames() {
    const remote = new Set([
      ...machines().map((m) => m.name).filter(Boolean),
      ...spaces().map((s) => s.machine).filter(Boolean),
    ]);
    return [null, ...[...remote].sort()];
  }

  machineState(machine) {
    if (machine == null) return "ready";
    return machines().find((m) => m.name === machine)?.layout ?? "ready";
  }

  machineMeta(machine, t) {
    const state = this.machineState(machine);
    const count = spaces().filter((s) => (s.machine ?? null) === (machine ?? null)).length;
    const sub = state === "loading" ? "Connecting…"
      : state === "unavailable" ? "Offline"
      : count === 0 ? "No spaces"
      : count === 1 ? "1 space"
      : `${count} spaces`;
    const dot = state === "loading" ? t.working : state === "unavailable" ? t.dim : t.done;
    return { state, sub, dot };
  }

  statusDot(state, color, size) {
    return div().size(size).flex_none().rounded_full().bg(color)
      .when(state === "loading", (el) => el.loop("opacity", { from: 0.3, to: 1, period: 900 }));
  }

  button(machine, on, t) {
    const label = machine ?? "This PC";
    const remote = machine != null;
    const { state, sub, dot } = this.machineMeta(machine, t);
    return h_flex()
      .id(`arc-m-${eid(machine)}`)
      .flex_1()
      .min_w(0)
      .h(42)
      .relative()
      .px(8)
      .gap(7)
      .items_center()
      .rounded(9)
      .border_1()
      .border_color(on ? t.accent + "66" : t.border)
      .bg(on ? t.accent + "14" : t.surface)
      .cursor_pointer()
      .when(!on, (el) => el.hover((s) => s.bg(t.hover).border_color(t.input)))
      .tooltip(remote ? `${label} · ${sub}` : label)
      .on_click((_e, cx) => this.pick(machine, cx))
      .child(div().size(24).flex_none().flex().items_center().justify_center().rounded(7)
        .bg(on ? t.accent : t.raised)
        .text_color(on ? t.accent_foreground : t.muted)
        .child(svg(`mods/workspace-chrome/${remote ? "server" : "monitor"}.svg`).size(13)))
      .child(v_flex().flex_1().min_w(0).gap(1)
        .child(div().truncate().text_size(12).text_color(on ? t.foreground : t.muted)
          .when(on, (el) => el.font_medium())
          .child(label))
        .child(div().truncate().text_size(9.5).text_color(t.dim).child(sub)))
      .when(remote, (el) => el.child(
        div().absolute().top(5).right(5).child(this.statusDot(state, dot, 5))));
  }

  machineRows(names, t) {
    const cols = (find(layout(), "sidebar")?.size?.px ?? 268) >= 380 ? 3 : 2;
    const rows = [];
    for (let i = 0; i < names.length; i += cols) {
      const cells = names.slice(i, i + cols)
        .map((m) => this.button(m, (m ?? null) === (this.picked ?? null), t));
      while (cells.length < cols) cells.push(div().flex_1().min_w(0));
      rows.push(h_flex().flex_none().gap(5).children(cells));
    }
    return rows;
  }

  folder(group, open, t) {
    const on = group.spaces.some((space) => space.active);
    const status = worst(group.entries.map((entry) => entry.pane.status).filter(Boolean));
    const space = this.primarySpace(group);
    const id = uid(group.key);
    return h_flex()
      .id(`arc-f-${id}`)
      .h(28)
      .flex_none()
      .px(6)
      .gap(6)
      .items_center()
      .rounded(7)
      .cursor_pointer()
      .text_size(13)
      .text_color(on ? t.foreground : t.muted)
      .when(on, (el) => el.bg(t.selected))
      .when(!on, (el) => el.hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .when(Boolean(group.path), (el) => el.tooltip(group.path))
      .on_mouse_down("right", () => {
        if (!space) return;
        openOverlay({
          mod: "menu",
          kind: "popup",
          width: 200,
          height: 260,
          props: { tab: "space", target: { id: space.id } },
        });
      })
      .on_click(() => this.openGroup(group))
      .child(div().id(`arc-fold-${id}`).size(16).flex_none().flex().items_center().justify_center()
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => { cx.stop_propagation(); this.toggle(`f:${group.key}`, cx); })
        .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(11).text_color(t.dim)))
      .child(svg("mods/workspace-chrome/folder.svg").size(14).flex_none().text_color(on ? t.foreground : t.dim))
      .child(div().flex_1().min_w(0).truncate().child(group.label))
      .when(Boolean(status), (el) => el.child(div().size(6).rounded(3).flex_none().bg(t[status] ?? t.unknown)))
      .child(div().id(`arc-add-${id}`).size(18).flex_none().flex().items_center().justify_center().rounded(4).text_color(t.dim)
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => { cx.stop_propagation(); this.addTerminal(group); })
        .child(svg("mods/workspace-chrome/plus.svg").size(12)));
  }

  terminal(space, pane, t) {
    const focus = focused();
    const on = pane.focused || (pane.terminal && focus?.terminal === pane.terminal);
    const label = termLabel(pane);
    return h_flex()
      .id(`arc-t-${eid(pane.pane || pane.terminal)}`)
      .h(26)
      .flex_none()
      .pl(28)
      .pr(8)
      .gap(7)
      .items_center()
      .rounded(7)
      .cursor_pointer()
      .text_size(12.5)
      .text_color(on ? t.foreground : t.muted)
      .when(on, (el) => el.bg(t.raised))
      .hover((s) => s.bg(on ? t.raised : t.hover).text_color(t.foreground))
      .on_mouse_down("right", () => openOverlay({
        mod: "menu",
        kind: "popup",
        width: 220,
        props: { tab: "pane", target: { pane: pane.pane, terminal: pane.terminal } },
      }))
      .on_click(() => this.openPane(space, pane))
      .child(glyph(pane.program, 14, on ? t.foreground : t.dim))
      .child(div().flex_1().min_w(0).truncate().child(label))
      .when(Boolean(pane.status), (el) => el.child(div().size(6).rounded(3).flex_none().bg(t[pane.status] ?? t.unknown)));
  }

  render() {
    this.followFocus();
    const t = theme();
    const names = this.machineNames();
    if (!names.some((m) => (m ?? null) === (this.picked ?? null))) this.picked = null;
    const collapsed = narrow();

    if (collapsed) {
      return v_flex().size_full().bg(t.chrome).pt(8).gap(6).items_center().children(
        names.map((m) => {
          const on = (m ?? null) === (this.picked ?? null);
          const remote = m != null;
          const { state, sub, dot } = this.machineMeta(m, t);
          return div().id(`arc-rail-${eid(m)}`).size(32).flex_none().relative().flex().items_center().justify_center()
            .rounded(9)
            .cursor_pointer()
            .text_color(on ? t.accent_foreground : t.dim)
            .when(on, (el) => el.bg(t.accent))
            .when(!on, (el) => el.hover((s) => s.bg(t.hover).text_color(t.foreground)))
            .tooltip(`${m ?? "This PC"} · ${sub}`)
            .on_click((_e, cx) => this.pick(m, cx))
            .child(svg(`mods/workspace-chrome/${remote ? "server" : "monitor"}.svg`).size(16))
            .when(remote, (el) => el.child(
              div().absolute().bottom(1).right(1).size(10).rounded_full().bg(t.chrome).flex().items_center().justify_center()
                .child(this.statusDot(state, dot, 6))));
        }),
      );
    }

    const mine = spaces().filter((s) => (s.machine ?? null) === (this.picked ?? null));
    const layoutState = machines().find((m) => (m.name ?? null) === (this.picked ?? null))?.layout;
    const groups = groupsOf(mine, panes());
    const rows = [];
    for (const group of groups) {
      const open = !this.folded.has(`f:${group.key}`);
      rows.push(this.folder(group, open, t));
      if (open) for (const entry of group.entries) rows.push(this.terminal(entry.space, entry.pane, t));
    }
    if (!mine.length) {
      if (layoutState === "loading" || layoutState === "unavailable") {
        const note = layoutState === "loading" ? "Loading…" : "Unavailable";
        rows.push(div().id("arc-empty").h(28).px(8).flex_none().text_size(12).text_color(t.dim).child(note));
      } else {
        rows.push(h_flex().id("arc-empty-new").h(28).px(8).flex_none().gap(7).items_center().rounded(7)
          .text_size(12).text_color(t.dim).cursor_pointer()
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click(() => run("space.new", { machine: this.picked ?? "" }))
          .child(svg("mods/workspace-chrome/plus.svg").size(12))
          .child("New terminal"));
      }
    }

    return v_flex().size_full().min_h(0).bg(t.chrome).text_size(13)
      .child(v_flex().flex_none().px(8).pt(10).gap(5).pb(8).children(this.machineRows(names, t)))
      .child(div().flex_none().h(1).mx(12).bg(t.border))
      .child(h_flex().flex_none().px(12).pt(7).pb(4).items_center().justify_between()
        .child(div().text_size(10).font_semibold().text_color(t.dim).child("SPACES"))
        .child(div().id("arc-new-space").size(22).flex_none().flex().items_center().justify_center().rounded(6).text_color(t.dim)
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .tooltip(`New space on ${this.picked ?? "This PC"}`)
          .on_click(() => run("space.new", { machine: this.picked ?? "" }))
          .child(svg("mods/workspace-chrome/folder-plus.svg").size(13))))
      .child(v_flex().flex_1().min_h(0).px(8).pt(2).pb(10).gap(1).overflow_y_scrollbar().mode("always").children(rows));
  }
}
