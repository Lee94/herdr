import { div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import {
  exec,
  hc,
  theme,
  shared,
  setShared,
  props,
  closeOverlay,
  run,
  notify,
  window,
  appHome,
  readTextFile,
  writeTextFile,
} from "herdr";
import process from "process";
import {
  ROUTES_KEY,
  SETTINGS_KEY,
  DEFAULT_ADMIN_PORT,
  TLS_MODES,
  machineConnection,
  validateRoute,
  routeUrl,
  buildCaddyfile,
  tunnelStartArgs,
  tunnelReady,
  caddyPaths,
  downloadCaddyCommand,
  startServerArgs,
  reloadServerArgs,
  parseCaddyVersion,
  serverReady,
} from "./caddy.js";

let operation = Promise.resolve();

export function readRoutes() {
  const value = shared(ROUTES_KEY);
  return Array.isArray(value) ? value : [];
}

function updateRoute(id, patch) {
  setShared(
    ROUTES_KEY,
    readRoutes().map((item) => (item.id === id ? { ...item, ...patch } : item)),
  );
}

export function readCaddySettings() {
  const value = shared(SETTINGS_KEY);
  if (!value || typeof value !== "object") {
    return { adminPort: DEFAULT_ADMIN_PORT, readyTerminal: null };
  }
  return {
    adminPort: Number(value.adminPort) || DEFAULT_ADMIN_PORT,
    readyTerminal: value.readyTerminal ?? null,
  };
}

function updateCaddySettings(patch) {
  const next = { ...readCaddySettings(), ...patch };
  setShared(SETTINGS_KEY, next);
  return next;
}

async function core(args) {
  const result = await hc(args);
  if (result.code !== 0) {
    throw new Error((result.stderr || result.stdout || "herdr-core 命令失败").trim());
  }
  return JSON.parse(result.stdout);
}

async function writeFileAtomic(filePath, content) {
  for (let i = 0; i < 3; i++) {
    const existing = await readTextFile(filePath).catch(() => null);
    if (existing === content) return true;
    try {
      await writeTextFile(filePath, content, existing);
      return true;
    } catch {}
  }
  throw new Error(`写入配置文件失败：${filePath}`);
}

export class CaddyController {
  constructor(owner, cx, embedded = false) {
    this.owner = owner;
    this.embedded = embedded;
    this.handle = cx.focus_handle();
    if (!embedded) this.handle.focus();

    this.machines = [];
    this.machine = ""; // "" means local machine ("本机")
    this.tlsMode = "internal";
    this.insecureUpstream = false;
    this.notice = "";
    this.noticeOk = false;
    this.busy = false;
    this.downloading = false;
    this.refreshing = false;
    this.pendingRefresh = false;
    this.pendingBinaryCheck = false;
    this.revision = 0;

    this.binary = {
      installed: false,
      binPath: "",
      version: "",
      source: "", // "builtin" | "system" | ""
    };
    this.server = null; // { address, state, text, ready }
    this.tunnels = {}; // { [routeId]: { address, state, text, ready } }

    this.fields = {};
    for (const [key, value, placeholder] of [
      ["domain", "", "例如 app.localhost 或 localhost:8443"],
      ["upstream", "", "例如 3000 或 127.0.0.1:3000"],
      ["note", "", "可选备注，例如 远端后端服务"],
    ]) {
      const input = InputState.new({ value, placeholder });
      input.on("change", (_event, cx) => {
        this.notice = "";
        cx.notify();
      });
      input.on("submit", (_event, cx) => this.addRoute(cx));
      this.fields[key] = input;
    }

    if (!embedded || owner?.section === "caddy") {
      this.refresh(cx, true);
    }
    cx.timer.every(5000, (cx) => {
      if (!this.embedded || this.owner?.section === "caddy") {
        this.refresh(cx, false);
      }
    });
  }

  selectMachine(machineName, cx) {
    this.machine = machineName || "";
    if (this.machine) {
      const m = this.machines.find((item) => item.name === this.machine);
      if (m && !machineConnection(m).target) {
        this.notice = "此远端机器的连接配置不支持 SSH 隧道反代。";
        this.noticeOk = false;
      } else {
        this.notice = "";
      }
    } else {
      this.notice = "";
    }
    cx.notify();
  }

  platformInfo() {
    const plat = window()?.platform || process.platform || "linux";
    const arch = process.arch || "x64";
    return { platform: plat, arch };
  }

  paths() {
    const { platform } = this.platformInfo();
    return caddyPaths(appHome(), platform);
  }

  async detectBinary() {
    const { binPath } = this.paths();
    const candidates = [
      { path: binPath, source: "builtin" },
      { path: "caddy", source: "system" },
    ];
    for (const item of candidates) {
      try {
        const res = await exec(item.path, ["version"]);
        if (res && res.code === 0) {
          return {
            installed: true,
            binPath: item.path,
            version: parseCaddyVersion(res.stdout || res.stderr),
            source: item.source,
          };
        }
      } catch {}
    }
    return { installed: false, binPath, version: "", source: "" };
  }

  async ensureBinary(cx, forceDownload = false) {
    if (!forceDownload) {
      const found = await this.detectBinary();
      if (found.installed) {
        this.binary = found;
        return found;
      }
    }

    const { platform, arch } = this.platformInfo();
    const dl = downloadCaddyCommand(appHome(), platform, arch);
    this.downloading = true;
    this.notice = `正在自动下载内置 Caddy (${platform}/${arch})…`;
    this.noticeOk = true;
    cx.notify();

    try {
      const res = await exec(dl.command, dl.args);
      if (!res || res.code !== 0) {
        throw new Error((res?.stderr || res?.stdout || "下载 Caddy 失败").trim());
      }
      const version = parseCaddyVersion(res.stdout || res.stderr);
      const installed = {
        installed: true,
        binPath: dl.binPath,
        version: version || "已安装",
        source: "builtin",
      };
      this.binary = installed;
      this.notice = `已成功安装内置 Caddy ${installed.version}。`;
      this.noticeOk = true;
      return installed;
    } finally {
      this.downloading = false;
      cx.notify();
    }
  }

  async syncCaddyfile() {
    const { caddyfilePath } = this.paths();
    const settings = readCaddySettings();
    const content = buildCaddyfile(readRoutes(), { adminPort: settings.adminPort });
    await writeFileAtomic(caddyfilePath, content);
    return caddyfilePath;
  }

  async syncRemoteTunnels(serverActive) {
    const routes = readRoutes();
    const hasRemote = routes.some((r) => Boolean(r.machine));
    if (!hasRemote && Object.keys(this.tunnels).length === 0) return;

    const listRes = await core(["ls", "--all", "--label", "mod=caddy-tunnel", "--json"]).catch(
      () => ({ terminals: [] }),
    );
    const terminals = listRes.terminals ?? [];

    if (!serverActive) {
      for (const t of terminals) {
        if (t.state === "live") {
          await core(["kill", t.address, "--json"]).catch(() => null);
        }
      }
      for (const r of routes) {
        if (r.terminal) updateRoute(r.id, { terminal: null, readyTerminal: null });
      }
      this.tunnels = {};
      return;
    }

    let machines = this.machines;
    if (routes.some((r) => r.machine && r.enabled !== false)) {
      const mRes = await core(["machine", "ls", "--json"]).catch(() => ({ machines: [] }));
      machines = (mRes.machines ?? []).filter((m) => !m.temporary);
      this.machines = machines;
    }

    const activeRouteTerminals = new Set();
    for (const route of routes) {
      if (!route.machine) continue;
      const existingTerm = terminals.find((t) => t.address === route.terminal);
      if (route.enabled === false) {
        if (existingTerm?.state === "live") {
          await core(["kill", existingTerm.address, "--json"]).catch(() => null);
        }
        if (route.terminal) updateRoute(route.id, { terminal: null, readyTerminal: null });
        delete this.tunnels[route.id];
        continue;
      }

      if (existingTerm?.state === "live") {
        activeRouteTerminals.add(existingTerm.address);
        continue;
      }

      const machineObj = machines.find((m) => m.name === route.machine);
      if (!machineObj) {
        updateRoute(route.id, { error: `远端机器 ${route.machine} 不存在` });
        continue;
      }
      const conn = machineConnection(machineObj);
      const resolved = validateRoute({
        ...route,
        ...conn,
        existingRoutes: readRoutes().filter((item) => item.id !== route.id),
      });

      const started = await core(tunnelStartArgs({ ...route, ...resolved }));
      if (started?.address) {
        activeRouteTerminals.add(started.address);
        updateRoute(route.id, {
          ...resolved,
          terminal: started.address,
          readyTerminal: null,
          error: "",
        });
        this.tunnels[route.id] = {
          address: started.address,
          state: "live",
          text: "",
          ready: false,
        };
      }
    }

    for (const t of terminals) {
      if (t.state === "live" && !activeRouteTerminals.has(t.address)) {
        await core(["kill", t.address, "--json"]).catch(() => null);
      }
    }
  }

  refresh(cx, checkBinary = false) {
    if (this.refreshing) {
      this.pendingRefresh = true;
      this.pendingBinaryCheck ||= checkBinary;
      return;
    }
    this.refreshing = true;
    const revision = this.revision;
    cx.spawn(async (cx) => {
      try {
        if (checkBinary) {
          const mRes = await core(["machine", "ls", "--json"]).catch(() => null);
          if (mRes?.machines) {
            this.machines = mRes.machines.filter((m) => !m.temporary);
          }
        }
        if (checkBinary || !this.binary.installed) {
          this.binary = await this.detectBinary();
        }
        const list = await core(["ls", "--all", "--label", "mod=caddy", "--json"]);
        const terminals = list.terminals ?? [];
        const liveTerm = terminals.find((item) => item.state === "live");
        const targetTerm = liveTerm ?? terminals[terminals.length - 1] ?? null;

        if (!targetTerm) {
          if (revision === this.revision) this.server = null;
        } else {
          const settings = readCaddySettings();
          const previous = this.server?.address === targetTerm.address ? this.server : null;
          let text = previous?.text ?? "";
          let ready =
            settings.readyTerminal === targetTerm.address || (previous?.ready ?? false);

          if (
            !previous ||
            targetTerm.state !== previous.state ||
            (targetTerm.state === "live" && !ready)
          ) {
            const output = await core([
              "read",
              targetTerm.address,
              "--json",
              "--lines",
              "2000",
            ]);
            text = output.text ?? "";
            ready = targetTerm.state === "live" && (ready || serverReady(text));
          }
          if (ready && settings.readyTerminal !== targetTerm.address) {
            updateCaddySettings({ readyTerminal: targetTerm.address });
          }
          if (revision === this.revision) {
            this.server = { ...targetTerm, text, ready };
          }
        }

        const routes = readRoutes();
        if (routes.some((r) => Boolean(r.machine))) {
          const tunnelList = await core([
            "ls",
            "--all",
            "--label",
            "mod=caddy-tunnel",
            "--json",
          ]).catch(() => ({ terminals: [] }));
          const nextTunnels = {};
          for (const route of routes) {
            if (!route.machine || !route.terminal) continue;
            const term = (tunnelList.terminals ?? []).find(
              (item) => item.address === route.terminal,
            );
            if (!term) continue;
            const prev =
              this.tunnels[route.id]?.address === term.address ? this.tunnels[route.id] : null;
            let text = prev?.text ?? "";
            let ready = route.readyTerminal === term.address || (prev?.ready ?? false);
            if (!prev || term.state !== prev.state || (term.state === "live" && !ready)) {
              const out = await core(["read", term.address, "--json", "--lines", "1000"]).catch(
                () => ({ text: "" }),
              );
              text = out.text ?? "";
              ready = term.state === "live" && (ready || tunnelReady(text));
            }
            if (ready && route.readyTerminal !== term.address) {
              updateRoute(route.id, { readyTerminal: term.address });
            }
            nextTunnels[route.id] = { ...term, text, ready };
          }
          if (revision === this.revision) this.tunnels = nextTunnels;
        } else if (revision === this.revision) {
          this.tunnels = {};
        }
      } catch (error) {
        this.notice = String(error.message ?? error);
        this.noticeOk = false;
      } finally {
        this.refreshing = false;
        cx.notify();
        if (this.pendingRefresh) {
          const nextBin = this.pendingBinaryCheck;
          this.pendingRefresh = false;
          this.pendingBinaryCheck = false;
          this.refresh(cx, nextBin);
        }
      }
    });
  }

  runSerialized(cx, taskFn) {
    if (this.busy) return;
    this.busy = true;
    const previous = operation;
    let finish;
    operation = new Promise((resolve) => {
      finish = resolve;
    });
    cx.notify();

    cx.spawn(async (cx) => {
      await previous;
      try {
        await taskFn(cx);
      } catch (error) {
        this.notice = String(error.message ?? error);
        this.noticeOk = false;
      } finally {
        finish();
        this.busy = false;
        this.revision++;
        cx.notify();
        this.refresh(cx);
      }
    });
  }

  async reloadIfRunning(cx) {
    const list = await core(["ls", "--all", "--label", "mod=caddy", "--json"]);
    const running = (list.terminals ?? []).find((item) => item.state === "live");
    await this.syncRemoteTunnels(Boolean(running));
    const caddyfilePath = await this.syncCaddyfile();
    if (!running) return false;

    const bin = await this.ensureBinary(cx, false);
    const settings = readCaddySettings();
    const res = await exec(
      bin.binPath,
      reloadServerArgs(caddyfilePath, settings.adminPort),
    );
    if (!res || res.code !== 0) {
      throw new Error((res?.stderr || res?.stdout || "Caddy 重载配置失败").trim());
    }
    return true;
  }

  addRoute(cx) {
    const existing = readRoutes();
    let conn = { mode: "local", target: "" };
    if (this.machine) {
      const m = this.machines.find((item) => item.name === this.machine);
      if (!m) {
        this.notice = "所选远端机器不存在，请刷新主机列表。";
        this.noticeOk = false;
        cx.notify();
        return;
      }
      conn = machineConnection(m);
    }

    let domainVal = this.fields.domain.value().trim();
    const upstreamVal = this.fields.upstream.value().trim();
    if (!domainVal && this.machine && /^\d+$/.test(upstreamVal)) {
      const safeName = this.machine.replace(/[^a-zA-Z0-9-]/g, "-").toLowerCase();
      domainVal = `${safeName}-${upstreamVal}.localhost`;
    }

    let route;
    try {
      route = validateRoute({
        domain: domainVal,
        upstream: upstreamVal,
        note: this.fields.note.value(),
        machine: this.machine,
        ...conn,
        existingRoutes: existing,
        tlsMode: this.tlsMode,
        insecureUpstream: this.insecureUpstream,
        enabled: true,
      });
    } catch (error) {
      this.notice = String(error.message ?? error);
      this.noticeOk = false;
      cx.notify();
      return;
    }

    if (existing.some((item) => item.domain.toLowerCase() === route.domain.toLowerCase())) {
      this.notice = `访问域名 ${route.domain} 已存在，请先删除或修改原规则。`;
      this.noticeOk = false;
      cx.notify();
      return;
    }

    const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    setShared(ROUTES_KEY, [...existing, { ...route, id, terminal: null, error: "" }]);
    this.fields.domain.set_value("");
    this.fields.upstream.set_value("");
    this.fields.note.set_value("");
    const targetDesc = route.machine ? `${route.machine} (${route.upstream})` : route.upstream;
    this.notice = `已添加规则：${route.domain} → ${targetDesc}`;
    this.noticeOk = true;
    cx.notify();

    this.runSerialized(cx, async (cx) => {
      const reloaded = await this.reloadIfRunning(cx);
      if (reloaded) {
        this.notice = `已添加规则并热重载 Caddy：${route.domain} → ${targetDesc}`;
        this.noticeOk = true;
      }
    });
  }

  toggleRoute(route, cx) {
    this.runSerialized(cx, async (cx) => {
      const nextEnabled = route.enabled === false;
      updateRoute(route.id, { enabled: nextEnabled });
      const reloaded = await this.reloadIfRunning(cx);
      this.notice = `${nextEnabled ? "已启用" : "已暂停"} ${route.domain}${reloaded ? "（已热重载）" : ""}`;
      this.noticeOk = true;
    });
  }

  removeRoute(route, cx) {
    this.runSerialized(cx, async (cx) => {
      if (route.terminal) {
        await core(["kill", route.terminal, "--json"]).catch(() => null);
      }
      setShared(
        ROUTES_KEY,
        readRoutes().filter((item) => item.id !== route.id),
      );
      delete this.tunnels[route.id];
      const reloaded = await this.reloadIfRunning(cx);
      this.notice = `已删除 ${route.domain}${reloaded ? "（已热重载）" : ""}`;
      this.noticeOk = true;
    });
  }

  fillFromPortForward(pfRule, cx) {
    this.machine = "";
    const port = pfRule.localPort;
    this.fields.upstream.set_value(`127.0.0.1:${port}`);
    if (!this.fields.domain.value().trim()) {
      const safeName = String(pfRule.machine || "app")
        .replace(/[^a-zA-Z0-9-]/g, "-")
        .toLowerCase();
      this.fields.domain.set_value(`${safeName}-${port}.localhost`);
    }
    if (!this.fields.note.value().trim() && pfRule.machine) {
      this.fields.note.set_value(`转发自 ${pfRule.machine}:${pfRule.remotePort}`);
    }
    this.notice = `已填入端口转发 127.0.0.1:${port}，点击「添加反代规则」即可生效。`;
    this.noticeOk = true;
    cx.notify();
  }

  act(action, cx) {
    this.runSerialized(cx, async (cx) => {
      if (action === "download") {
        await this.ensureBinary(cx, true);
        return;
      }

      if (action === "trust") {
        const bin = await this.ensureBinary(cx, false);
        const res = await exec(bin.binPath, ["trust"]).catch((e) => ({
          code: 1,
          stderr: String(e),
          stdout: "",
        }));
        if (res.code === 0) {
          this.notice = "本地根证书已安装到系统信任库（浏览器访问本地 HTTPS 不再报警告）。";
          this.noticeOk = true;
        } else {
          run("tab.new", {
            name: "caddy:trust",
            argv: [bin.binPath, "trust"],
          });
          notify({
            title: "请在终端完成根证书授权",
            body: "安装系统根证书可能需要管理员权限，已在新标签页打开 caddy trust。",
            level: "info",
          });
          this.notice = "已在新终端标签页运行 caddy trust，请按提示完成系统授权。";
          this.noticeOk = true;
        }
        return;
      }

      const list = await core(["ls", "--all", "--label", "mod=caddy", "--json"]);
      const running = (list.terminals ?? []).filter((item) => item.state === "live");

      if (action === "start") {
        if (running.length > 0) return;
        const bin = await this.ensureBinary(cx, false);
        await this.syncRemoteTunnels(true);
        const caddyfilePath = await this.syncCaddyfile();
        const result = await core(startServerArgs(bin.binPath, caddyfilePath));
        if (!result.address) {
          throw new Error("herdr-core 未返回 Caddy 进程地址。");
        }
        updateCaddySettings({ readyTerminal: null });
        this.server = {
          address: result.address,
          state: "live",
          text: "",
          ready: false,
        };
        this.notice = "Caddy 反代服务已启动。";
        this.noticeOk = true;
      } else if (action === "stop") {
        for (const item of running) {
          await core(["kill", item.address, "--json"]);
        }
        await this.syncRemoteTunnels(false);
        updateCaddySettings({ readyTerminal: null });
        this.server = null;
        this.notice = "Caddy 反代服务与远端隧道已停止。";
        this.noticeOk = true;
      } else if (action === "reload") {
        const reloaded = await this.reloadIfRunning(cx);
        this.notice = reloaded
          ? "Caddy 配置与远端隧道已同步重载。"
          : "Caddyfile 已更新（当前服务未运行）。";
        this.noticeOk = true;
      }
    });
  }

  button(t, id, label, action, disabled = false, primary = false) {
    return div()
      .id(id)
      .px(11)
      .py(6)
      .rounded(7)
      .border_1()
      .border_color(primary ? t.solid : t.border)
      .bg(primary ? t.solid : t.raised)
      .text_color(primary ? t.solid_foreground : t.foreground)
      .text_size(12)
      .when(disabled, (el) => el.opacity(0.45))
      .when(!disabled, (el) => el.cursor_pointer().hover((style) => style.opacity(0.8)))
      .on_mouse_down("left", (_event, cx) => cx.stop_propagation())
      .on_click((_event, cx) => {
        if (!disabled) action(cx);
      })
      .child(label);
  }

  segmented(t, idPrefix, options, current, onSelect) {
    return h_flex()
      .flex_none()
      .p(3)
      .gap(3)
      .rounded(8)
      .border_1()
      .border_color(t.border)
      .bg(t.background)
      .children(
        options.map(([val, label]) => {
          const on = current === val;
          return div()
            .id(`${idPrefix}-${val}`)
            .px(10)
            .py(5)
            .rounded(6)
            .border_1()
            .text_size(11.5)
            .cursor_pointer()
            .when(on, (el) => el.bg(t.raised).text_color(t.foreground).border_color(t.border))
            .when(!on, (el) =>
              el
                .border_color(t.background)
                .text_color(t.muted)
                .hover((s) => s.text_color(t.foreground).bg(t.hover)),
            )
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => {
              cx.stop_propagation();
              onSelect(val, cx);
            })
            .child(label);
        }),
      );
  }

  field(t, key, label) {
    return v_flex()
      .flex_1()
      .min_w(0)
      .gap(6)
      .child(div().text_size(11).text_color(t.muted).child(label))
      .child(
        Input.new(this.fields[key])
          .h(34)
          .px(10)
          .rounded(7)
          .border_1()
          .border_color(t.input)
          .bg(t.background)
          .text_size(13)
          .text_color(t.foreground),
      );
  }

  renderRoute(t, route) {
    const enabled = route.enabled !== false;
    const url = routeUrl(route);
    const modeLabel =
      route.tlsMode === "internal"
        ? "本地自签 HTTPS (tls internal)"
        : route.tlsMode === "auto"
          ? "自动 HTTPS (ACME / Tailscale)"
          : "HTTP";
    const isRemote = Boolean(route.machine);
    const tunnel = isRemote ? this.tunnels[route.id] : null;
    const tunnelLive = tunnel?.state === "live";
    const targetText = isRemote
      ? `${route.machine}:${route.remoteHost}:${route.remotePort} (本地隧道 :${route.tunnelPort})`
      : route.upstream;
    const tunnelStatus = !isRemote
      ? null
      : !enabled
        ? "已暂停"
        : tunnelLive
          ? tunnel.ready
            ? "SSH 隧道已连通"
            : "SSH 隧道连接中 / 等待认证"
          : this.server?.state === "live"
            ? "SSH 隧道未启动 / 失败"
            : "随服务启动 SSH 隧道";

    return v_flex()
      .p(13)
      .gap(8)
      .rounded(9)
      .border_1()
      .border_color(t.border)
      .bg(t.surface)
      .when(!enabled, (el) => el.opacity(0.65))
      .child(
        h_flex()
          .gap(10)
          .items_center()
          .child(
            v_flex()
              .flex_1()
              .min_w(0)
              .gap(4)
              .child(
                h_flex()
                  .gap(8)
                  .items_center()
                  .child(
                    div()
                      .text_size(14)
                      .font_medium()
                      .text_color(t.foreground)
                      .child(`${url} → ${targetText}`),
                  )
                  .when(isRemote, (el) =>
                    el.child(
                      div()
                        .px(7)
                        .py(2)
                        .rounded(5)
                        .bg(t.raised)
                        .text_size(11)
                        .text_color(t.accent)
                        .child(`远端: ${route.machine}`),
                    ),
                  )
                  .when(Boolean(route.note), (el) =>
                    el.child(
                      div()
                        .px(7)
                        .py(2)
                        .rounded(5)
                        .bg(t.raised)
                        .text_size(11)
                        .text_color(t.muted)
                        .child(route.note),
                    ),
                  ),
              )
              .child(
                h_flex()
                  .gap(8)
                  .items_center()
                  .child(div().text_size(11).text_color(t.dim).child(modeLabel))
                  .when(Boolean(tunnelStatus), (el) =>
                    el.child(
                      div()
                        .text_size(11)
                        .text_color(tunnelLive && tunnel?.ready ? t.done : t.muted)
                        .child(`· ${tunnelStatus}`),
                    ),
                  )
                  .when(Boolean(route.insecureUpstream), (el) =>
                    el.child(
                      div()
                        .text_size(11)
                        .text_color(t.muted)
                        .child("· 跳过上游 TLS 校验"),
                    ),
                  ),
              ),
          )
          .child(
            div()
              .text_size(11)
              .text_color(enabled ? t.done : t.dim)
              .child(enabled ? "已启用" : "已暂停"),
          ),
      )
      .child(
        h_flex()
          .gap(7)
          .child(
            this.button(
              t,
              `caddy-open-${route.id}`,
              "浏览器打开",
              (cx) => cx.open_url(url),
              this.busy,
            ),
          )
          .child(
            this.button(
              t,
              `caddy-toggle-${route.id}`,
              enabled ? "暂停" : "启用",
              (cx) => this.toggleRoute(route, cx),
              this.busy,
            ),
          )
          .when(Boolean(route.terminal), (el) =>
            el.child(
              this.button(t, `caddy-tunnel-log-${route.id}`, "隧道终端 / 认证", () =>
                run("terminal.peek", { terminal: route.terminal }),
              ),
            ),
          )
          .child(div().flex_1())
          .child(
            this.button(
              t,
              `caddy-remove-${route.id}`,
              "删除",
              (cx) => this.removeRoute(route, cx),
              this.busy,
            ),
          ),
      )
      .when(Boolean(route.error), (el) =>
        el.child(div().text_size(11.5).text_color(t.blocked).child(route.error)),
      );
  }

  render() {
    const t = theme();
    const list = readRoutes();
    const pfRules = Array.isArray(shared("port-forward.rules"))
      ? shared("port-forward.rules")
      : [];
    const live = this.server?.state === "live";
    const failed = this.server?.state === "finished";
    const serverStatus = this.downloading
      ? "正在下载 Caddy…"
      : this.busy
        ? "处理中…"
        : live
          ? this.server.ready
            ? "运行中"
            : "启动中…"
          : failed
            ? "已退出 / 失败"
            : "已停止";

    const binStatus = this.binary.installed
      ? `${this.binary.source === "builtin" ? "内置" : "系统"} Caddy ${this.binary.version}`
      : "未安装 Caddy（点击启动或下载将自动安装到 ~/.config/herdr-app/bin）";

    return v_flex()
      .id("caddy-mod")
      .track_focus(this.handle)
      .w_full()
      .h(this.embedded ? 580 : 620)
      .min_h(0)
      .p(this.embedded ? 0 : 22)
      .gap(12)
      .bg(t.popover)
      .text_color(t.foreground)
      .on_key_down((event, cx) => {
        if (!this.embedded && event.key === "escape" && props()?.overlay) {
          closeOverlay(props().overlay);
          cx.stop_propagation();
        }
      })
      .child(
        h_flex()
          .items_center()
          .gap(8)
          .child(
            v_flex()
              .flex_1()
              .min_w(0)
              .gap(2)
              .child(
                h_flex()
                  .items_center()
                  .gap(8)
                  .child(div().text_size(18).font_semibold().child("Caddy 反代与 HTTPS"))
                  .child(
                    div()
                      .px(8)
                      .py(2)
                      .rounded(5)
                      .bg(t.raised)
                      .text_size(11)
                      .text_color(live ? t.done : failed ? t.blocked : t.dim)
                      .child(serverStatus),
                  ),
              )
              .child(div().text_size(11.5).text_color(t.dim).child(binStatus)),
          )
          .child(
            this.button(
              t,
              "caddy-refresh-machines",
              "刷新主机",
              (cx) => this.refresh(cx, true),
              this.refreshing,
            ),
          )
          .child(
            this.button(
              t,
              "caddy-download",
              this.binary.installed ? "更新 Caddy" : "下载 Caddy",
              (cx) => this.act("download", cx),
              this.busy || this.downloading,
            ),
          )
          .child(
            this.button(
              t,
              "caddy-trust",
              "信任本地证书",
              (cx) => this.act("trust", cx),
              this.busy || this.downloading,
            ),
          )
          .when(live, (el) =>
            el.child(
              this.button(
                t,
                "caddy-reload",
                "重载",
                (cx) => this.act("reload", cx),
                this.busy,
              ),
            ),
          )
          .child(
            this.button(
              t,
              "caddy-toggle-server",
              live ? "停止服务" : "启动服务",
              (cx) => this.act(live ? "stop" : "start", cx),
              this.busy || this.downloading,
              !live,
            ),
          )
          .when(Boolean(this.server?.address), (el) =>
            el.child(
              this.button(t, "caddy-log", "日志", () =>
                run("terminal.peek", { terminal: this.server.address }),
              ),
            ),
          )
          .when(!this.embedded, (el) =>
            el.child(
              this.button(t, "caddy-close", "关闭", () => closeOverlay(props()?.overlay)),
            ),
          ),
      )
      .child(
        h_flex()
          .gap(6)
          .items_center()
          .flex_wrap()
          .child(div().text_size(11.5).text_color(t.dim).child("服务所在机器："))
          .child(
            this.button(
              t,
              "caddy-machine-local",
              "本机 (Local)",
              (cx) => this.selectMachine("", cx),
              false,
              this.machine === "",
            ),
          )
          .children(
            this.machines.map((m, idx) =>
              this.button(
                t,
                `caddy-machine-${idx}`,
                m.name,
                (cx) => this.selectMachine(m.name, cx),
                false,
                this.machine === m.name,
              ),
            ),
          ),
      )
      .when(pfRules.length > 0, (el) =>
        el.child(
          h_flex()
            .gap(6)
            .items_center()
            .flex_wrap()
            .child(div().text_size(11.5).text_color(t.dim).child("或直接引用已有端口转发："))
            .children(
              pfRules.map((pf, idx) =>
                this.button(
                  t,
                  `caddy-pf-${idx}`,
                  `${pf.machine || "local"}:${pf.localPort}`,
                  (cx) => this.fillFromPortForward(pf, cx),
                  false,
                ),
              ),
            ),
        ),
      )
      .child(
        h_flex()
          .gap(10)
          .child(
            this.field(
              t,
              "domain",
              this.machine
                ? `本地访问域名（留空默认 ${this.machine}-<端口>.localhost）`
                : "访问域名 / 监听地址",
            ),
          )
          .child(
            this.field(
              t,
              "upstream",
              this.machine
                ? `远端 ${this.machine} 上的服务端口或地址`
                : "本机上游目标地址（或端口）",
            ),
          )
          .child(this.field(t, "note", "备注（可选）")),
      )
      .child(
        h_flex()
          .items_center()
          .gap(10)
          .flex_wrap()
          .child(
            this.segmented(t, "caddy-tls", TLS_MODES, this.tlsMode, (val, cx) => {
              this.tlsMode = val;
              cx.notify();
            }),
          )
          .child(
            this.button(
              t,
              "caddy-insecure-upstream",
              this.insecureUpstream ? "✓ 跳过上游 TLS 校验" : "跳过上游 TLS 校验",
              (cx) => {
                this.insecureUpstream = !this.insecureUpstream;
                cx.notify();
              },
              false,
              this.insecureUpstream,
            ),
          )
          .child(div().flex_1())
          .child(
            this.button(
              t,
              "caddy-add",
              "添加反代规则",
              (cx) => this.addRoute(cx),
              this.busy,
              true,
            ),
          ),
      )
      .when(Boolean(this.notice), (el) =>
        el.child(
          div()
            .text_size(12)
            .text_color(this.noticeOk ? t.done : t.blocked)
            .child(this.notice),
        ),
      )
      .when(failed && Boolean(this.server?.text), (el) =>
        el.child(
          div()
            .p(10)
            .rounded(7)
            .border_1()
            .border_color(t.border)
            .bg(t.background)
            .text_size(11)
            .text_color(t.blocked)
            .child(this.server.text.slice(-1200)),
        ),
      )
      .child(
        v_flex()
          .id("caddy-routes")
          .flex_1()
          .min_h(0)
          .gap(10)
          .overflow_y_scrollbar()
          .mode("always")
          .when(list.length === 0, (el) =>
            el.child(
              v_flex()
                .p(20)
                .gap(6)
                .rounded(9)
                .border_1()
                .border_color(t.border)
                .bg(t.surface)
                .child(div().text_size(14).child("还没有反代规则"))
                .child(
                  div()
                    .text_size(12)
                    .text_color(t.dim)
                    .child(
                      "在上方选择「本机」或任意「远端机器」，输入远端服务端口（例如 3000），添加后启动服务即可在本机通过 https://<机器名>-3000.localhost 直接访问远端服务（后台自动建立 SSH 隧道）。",
                    ),
                ),
            ),
          )
          .children(list.map((route) => this.renderRoute(t, route))),
      );
  }
}
