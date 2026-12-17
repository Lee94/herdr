// The "新建终端" dropdown: a plain terminal, or one of the coding agents
// installed on the machine (Herdr's knownAgents(): Claude Code, Codex, …).
// It is a popup copy of the mod (`mode: "new-terminal"`), so where the
// terminal goes travels in props (`target`), and main.js hands the
// constructor the function that starts it.

import { div, svg, image } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { knownAgents, shared, setShared, theme, openOverlay, closeOverlay } from "herdr";

// The installed agents each machine last reported, shown at once while the check runs again.
const AGENTS_KEY = "arc.agents";
const ROW = 31;

function cachedAgents(machine) {
  const all = shared(AGENTS_KEY);
  const list = all && typeof all === "object" ? all[machine ?? ""] : null;
  return Array.isArray(list) ? list : null;
}

const MAX_HEIGHT = 440;

// Padding and one row each: the terminal, then the agents. A popup is as tall
// as its content up to the height it was opened with; longer lists scroll.
function menuHeight(agents) {
  return Math.min(MAX_HEIGHT, 10 + (1 + agents) * ROW);
}

// target: { machine, key?, path?, customName?, spaceId? }; without `key`, a
// terminal outside any workspace. See startTerminal() in main.js.
export function openAgentMenu(target) {
  openOverlay({
    mod: "arc-sidebar",
    kind: "popup",
    width: 240,
    height: MAX_HEIGHT,
    props: { mode: "new-terminal", target },
  });
}

function agentIcon(agent, t) {
  if (!agent.icon) return svg("mods/workspace-chrome/terminal.svg").size(14).flex_none().text_color(t.foreground);
  return agent.tint
    ? svg(agent.icon).size(14).flex_none().text_color(t.foreground)
    : image(agent.icon).w(14).h(14).flex_none();
}

export class AgentMenu {
  // start(target, agent): agent is null for a plain terminal, else { name, run }.
  constructor(p, cx, start) {
    this.target = p.target ?? {};
    this.overlay = p.overlay;
    this.start = start;
    this.agents = cachedAgents(this.target.machine) ?? [];
    // 0 is the plain terminal, then the agents.
    this.at = 0;
    this.handle = cx.focus_handle();
    this.handle.focus();
    cx.spawn(async (cx) => {
      try {
        const list = await knownAgents({ on: this.target.machine ?? null });
        this.agents = list.filter((a) => a.installed && Array.isArray(a.run) && a.run.length > 0)
          .map(({ key, name, icon, tint, run }) => ({ key, name, icon, tint, run }));
        setShared(AGENTS_KEY, { ...(shared(AGENTS_KEY) ?? {}), [this.target.machine ?? ""]: this.agents });
      } catch {
        // The check failed: keep the agents it last found, if any.
      }
      if (this.at > this.agents.length) this.at = 0;
      cx.notify();
    });
  }

  choose(index) {
    const agent = index > 0 ? this.agents[index - 1] : null;
    if (index > 0 && !agent) return;
    closeOverlay(this.overlay);
    this.start(this.target, agent ? { key: agent.key, name: agent.name, run: agent.run } : null);
  }

  row(index, icon, label, hint) {
    const t = theme();
    return h_flex()
      .id(`arc-ntm-${index}`)
      .h(ROW)
      .flex_none()
      .px(9)
      .gap(10)
      .rounded(4)
      .items_center()
      .cursor_pointer()
      .text_color(t.foreground)
      .when(index === this.at, (el) => el.bg(t.selected))
      .hover((s) => s.bg(t.hover))
      .on_click(() => this.choose(index))
      .child(icon)
      .child(div().flex_1().min_w(0).truncate().child(label))
      .child(div().flex_none().text_size(11).text_color(t.dim).child(hint));
  }

  render() {
    const t = theme();
    const count = 1 + this.agents.length;
    return v_flex()
      .id("arc-new-terminal-menu")
      .track_focus(this.handle)
      .w_full()
      .h(menuHeight(this.agents.length))
      .p(5)
      .bg(t.popover)
      .text_size(12.8)
      .on_key_down((e, cx) => {
        if (e.modifiers?.control || e.modifiers?.platform || e.modifiers?.alt) return;
        if (e.key === "down") this.at = (this.at + 1) % count;
        else if (e.key === "up") this.at = (this.at + count - 1) % count;
        else if (e.key === "enter") this.choose(this.at);
        else if (e.key === "escape") closeOverlay(this.overlay);
        else if (/^[1-9]$/.test(e.key) && Number(e.key) <= this.agents.length) this.choose(Number(e.key));
        else return;
        cx.stop_propagation();
        cx.notify();
      })
      .child(v_flex().flex_1().min_h(0).overflow_y_scrollbar()
        .child(this.row(0, svg("mods/workspace-chrome/terminal.svg").size(14).flex_none().text_color(t.foreground), "终端", ""))
        .children(this.agents.map((a, i) => this.row(i + 1, agentIcon(a, t), a.name, i < 9 ? String(i + 1) : ""))));
  }
}
