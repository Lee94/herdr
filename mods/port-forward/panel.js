import { div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { hc, theme, shared, setShared, props, closeOverlay, run, focused, spaces } from "herdr";
import { RULES_KEY, machineConnection, validateRule, startArgs, connectionReady } from "./forward.js";

let operation = Promise.resolve();
const busy = new Set();

const rules = () => {
  const value = shared(RULES_KEY);
  return Array.isArray(value) ? value : [];
};

function updateRule(id, patch) {
  setShared(RULES_KEY, rules().map((rule) => rule.id === id ? { ...rule, ...patch } : rule));
}

async function core(args) {
  const result = await hc(args);
  if (result.code !== 0) throw new Error((result.stderr || result.stdout || "herdr-core 命令失败").trim());
  return JSON.parse(result.stdout);
}

export class PortForwardController {
  constructor(owner, cx, embedded = false) {
    this.owner = owner;
    this.embedded = embedded;
    this.handle = cx.focus_handle();
    if (!embedded) this.handle.focus();
    this.machines = [];
    this.machine = "";
    this.notice = "";
    this.processes = {};
    this.busy = busy;
    this.refreshing = false;
    this.pendingRefresh = false;
    this.pendingMachines = false;
    this.revision = 0;
    this.fields = {};
    for (const [key, value, placeholder] of [
      ["localPort", "", "例如 3000"],
      ["remoteHost", "127.0.0.1", "远端服务地址"],
      ["remotePort", "", "例如 3000"],
    ]) {
      const input = InputState.new({ value, placeholder });
      input.on("change", (_event, cx) => { this.notice = ""; cx.notify(); });
      input.on("submit", (_event, cx) => this.add(cx));
      this.fields[key] = input;
    }
    if (!embedded || owner.section === "port-forward") this.refresh(cx, true);
    cx.timer.every(5000, (cx) => {
      if (!this.embedded || this.owner.section === "port-forward") this.refresh(cx);
    });
  }

  selectMachine(machine, cx) {
    this.machine = machine.name;
    this.notice = machineConnection(machine).target ? "" : "此远端机器的连接配置不支持 SSH 端口转发。";
    cx.notify();
  }

  refresh(cx, loadMachines = false) {
    if (this.refreshing) {
      this.pendingRefresh = true;
      this.pendingMachines ||= loadMachines;
      return;
    }
    this.refreshing = true;
    const revision = this.revision;
    cx.spawn(async (cx) => {
      try {
        if (loadMachines) {
          const result = await core(["machine", "ls", "--json"]);
          this.machines = (result.machines ?? []).filter((machine) => !machine.temporary);
          if (!this.machine) {
            const active = spaces().find((space) => space.id === focused()?.space)?.machine;
            const machine = this.machines.find((item) => item.name === active) ?? this.machines[0];
            if (machine) this.selectMachine(machine, cx);
          }
        }
        const result = await core(["ls", "--all", "--label", "mod=port-forward", "--json"]);
        const processes = {};
        for (const rule of rules()) {
          const terminal = (result.terminals ?? []).find((item) => item.address === rule.terminal);
          if (!terminal) continue;
          const cached = this.processes[rule.id];
          const previous = cached?.address === terminal.address ? cached : null;
          let text = previous?.text ?? "";
          let ready = rule.readyTerminal === terminal.address || (previous?.ready ?? false);
          if (!previous || terminal.state !== previous.state || (terminal.state === "live" && !ready)) {
            const output = await core(["read", terminal.address, "--json", "--lines", "2000"]);
            text = output.text ?? "";
            ready = terminal.state === "live" && (ready || connectionReady(text));
          }
          if (ready && rule.readyTerminal !== terminal.address && rules().some((item) => item.id === rule.id && item.terminal === terminal.address)) {
            updateRule(rule.id, { readyTerminal: terminal.address });
          }
          processes[rule.id] = { ...terminal, text, ready };
        }
        if (revision === this.revision) this.processes = processes;
      } catch (error) {
        this.notice = String(error.message ?? error);
      } finally {
        this.refreshing = false;
        cx.notify();
        if (this.pendingRefresh) {
          const machines = this.pendingMachines;
          this.pendingRefresh = false;
          this.pendingMachines = false;
          this.refresh(cx, machines);
        }
      }
    });
  }

  add(cx) {
    try {
      const machine = this.machines.find((item) => item.name === this.machine);
      if (!machine) throw new Error("请选择远端机器。");
      const rule = validateRule({
        machine: machine.name, ...machineConnection(machine),
        ...Object.fromEntries(Object.entries(this.fields).map(([key, input]) => [key, input.value()])),
      });
      const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
      setShared(RULES_KEY, [...rules(), { ...rule, id, terminal: null, error: "" }]);
      this.fields.localPort.set_value("");
      this.fields.remotePort.set_value("");
      this.notice = "";
    } catch (error) {
      this.notice = String(error.message ?? error);
    }
    cx.notify();
  }

  act(rule, action, cx) {
    if (this.busy.has(rule.id)) return;
    this.busy.add(rule.id);
    const previous = operation;
    let finish;
    operation = new Promise((resolve) => { finish = resolve; });
    cx.notify();
    cx.spawn(async (cx) => {
      await previous;
      try {
        const current = rules().find((item) => item.id === rule.id);
        if (!current) return;
        const list = await core(["ls", "--all", "--label", "mod=port-forward", "--json"]);
        const terminal = (list.terminals ?? []).find((item) => item.address === current.terminal);
        if (action === "start") {
          if (terminal?.state === "live") return;
          const machines = await core(["machine", "ls", "--json"]);
          const machine = (machines.machines ?? []).find((item) => item.name === current.machine && !item.temporary);
          if (!machine) throw new Error("远端机器不存在，请刷新主机列表。");
          const resolved = validateRule({ ...current, ...machineConnection(machine) });
          for (const other of rules()) {
            if (other.id === rule.id || Number(other.localPort) !== resolved.localPort) continue;
            const running = (list.terminals ?? []).find((item) => item.address === other.terminal && item.state === "live");
            if (running) await core(["kill", running.address, "--json"]);
            updateRule(other.id, { terminal: null, readyTerminal: null, error: "" });
            delete this.processes[other.id];
          }
          const result = await core(startArgs({ ...current, ...resolved }));
          if (!result.address) throw new Error("herdr-core 未返回转发进程地址。");
          updateRule(rule.id, { ...resolved, terminal: result.address, readyTerminal: null, error: "" });
          this.processes[rule.id] = { address: result.address, state: "live", text: "", ready: false };
        } else if (action === "stop") {
          if (terminal?.state === "live") await core(["kill", current.terminal, "--json"]);
          updateRule(rule.id, { terminal: null, error: "" });
          delete this.processes[rule.id];
        } else if (action === "remove") {
          if (terminal?.state === "live") throw new Error("请先停止转发，再删除规则。");
          setShared(RULES_KEY, rules().filter((item) => item.id !== rule.id));
          delete this.processes[rule.id];
        }
      } catch (error) {
        updateRule(rule.id, { error: String(error.message ?? error) });
      } finally {
        finish();
        this.busy.delete(rule.id);
        this.revision++;
        cx.notify();
        this.refresh(cx);
      }
    });
  }

  button(t, id, label, action, disabled = false, primary = false) {
    return div().id(id).px(11).py(6).rounded(7).border_1()
      .border_color(primary ? t.solid : t.border).bg(primary ? t.solid : t.raised)
      .text_color(primary ? t.solid_foreground : t.foreground).text_size(12)
      .when(disabled, (el) => el.opacity(0.45))
      .when(!disabled, (el) => el.cursor_pointer().hover((style) => style.opacity(0.8)))
      .on_mouse_down("left", (_event, cx) => cx.stop_propagation())
      .on_click((_event, cx) => { if (!disabled) action(cx); }).child(label);
  }

  field(t, key, label) {
    return v_flex().flex_1().min_w(0).gap(6)
      .child(div().text_size(11).text_color(t.muted).child(label))
      .child(Input.new(this.fields[key]).h(34).px(10).rounded(7).border_1()
        .border_color(t.input).bg(t.background).text_size(13).text_color(t.foreground));
  }

  renderRule(t, rule) {
    const process = this.processes[rule.id];
    const live = process?.state === "live";
    const busy = this.busy.has(rule.id);
    const failed = process?.state === "finished" || Boolean(rule.error);
    const status = busy ? "处理中…" : live ? (process.ready ? "转发中" : "连接中 / 等待认证") : failed ? "已结束 / 失败" : "已停止";
    return v_flex().p(14).gap(8).rounded(9).border_1().border_color(t.border).bg(t.surface)
      .child(h_flex().gap(10).items_center()
        .child(v_flex().flex_1().min_w(0).gap(4)
          .child(div().text_size(14).font_medium().child(`127.0.0.1:${rule.localPort} → ${rule.remoteHost}:${rule.remotePort}`))
          .child(div().text_size(11).text_color(t.dim).child(rule.machine)))
        .child(div().text_size(11).text_color(live ? t.done : failed ? t.blocked : t.dim).child(status)))
      .child(h_flex().gap(7)
        .child(this.button(t, `pf-start-${rule.id}`, live ? "停止" : "启动", (cx) => this.act(rule, live ? "stop" : "start", cx), busy))
        .when(Boolean(process), (el) => el.child(this.button(t, `pf-log-${rule.id}`, "查看终端 / 认证", () => run("terminal.peek", { terminal: rule.terminal }))))
        .child(div().flex_1())
        .child(this.button(t, `pf-remove-${rule.id}`, "删除", (cx) => this.act(rule, "remove", cx), busy || live)))
      .when(Boolean(rule.error), (el) => el.child(div().text_size(12).text_color(t.blocked).child(rule.error)))
      .when(failed && Boolean(process?.text), (el) => el.child(div().text_size(11).text_color(t.muted).child(process.text.slice(-1800))));
  }

  render() {
    const t = theme();
    const list = rules();
    return v_flex().id("port-forward").track_focus(this.handle).w_full().h(this.embedded ? 560 : 600).min_h(0)
      .p(this.embedded ? 0 : 22).gap(14).bg(t.popover).text_color(t.foreground)
      .on_key_down((event, cx) => {
        if (!this.embedded && event.key === "escape" && props()?.overlay) {
          closeOverlay(props().overlay);
          cx.stop_propagation();
        }
      })
      .child(h_flex().items_center().gap(8)
        .child(div().flex_1().text_size(18).font_semibold().child("端口转发"))
        .child(this.button(t, "pf-refresh", "刷新主机", (cx) => this.refresh(cx, true), this.refreshing))
        .when(!this.embedded, (el) => el.child(this.button(t, "pf-close", "关闭", () => closeOverlay(props()?.overlay)))))
      .child(div().text_size(12).text_color(t.dim).child("通过 SSH 访问远端服务。仅监听本机回环地址，关闭面板后转发继续运行。"))
      .child(h_flex().gap(6).flex_wrap().children(this.machines.map((machine, index) =>
        this.button(t, `pf-machine-${index}`, machine.name, (cx) => this.selectMachine(machine, cx), false, this.machine === machine.name))))
      .child(h_flex().gap(10)
        .child(this.field(t, "localPort", "本地端口"))
        .child(this.field(t, "remoteHost", "服务地址（从远端主机访问）"))
        .child(this.field(t, "remotePort", "远端端口")))
      .child(h_flex().justify_end().child(this.button(t, "pf-add", "添加转发规则", (cx) => this.add(cx), false, true)))
      .when(Boolean(this.notice), (el) => el.child(div().text_size(12).text_color(t.blocked).child(this.notice)))
      .child(v_flex().id("pf-rules").flex_1().min_h(0).gap(10).overflow_y_scrollbar().mode("always")
        .when(list.length === 0, (el) => el.child(v_flex().p(22).gap(8)
          .child(div().text_size(14).child("还没有端口转发"))
          .child(div().text_size(12).text_color(t.dim).child("例如：将远端 3000 端口映射到本机 3000，添加后点击启动。"))))
        .children(list.map((rule) => this.renderRule(t, rule))));
  }
}
