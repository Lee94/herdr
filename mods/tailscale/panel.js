import { div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import {
  exec,
  hc,
  run,
  shared,
  setShared,
  notify,
  openOverlay,
  closeOverlay,
  props,
  window,
  appHome,
  readTextFile,
  writeTextFile,
  terminals,
} from "herdr";

const TS_KEY = "tailscale.config";

const DEFAULT_CFG = {
  sshMode: "ssh", // fallback when a peer does not advertise Tailscale SSH ("ssh" | "tailscale-ssh")
  openPlace: "tab", // "tab" | "right" | "down" | "space"
  onlineOnly: false,
  hostUsers: {}, // { [peerKey]: "ubuntu" }
  hostPasswords: {}, // { [peerKey]: "secret" }
  hostSshModes: {}, // { [peerKey]: "ssh" | "tailscale-ssh" }
};

export function readTsConfig() {
  const raw = shared(TS_KEY);
  if (!raw || typeof raw !== "object") {
    return {
      ...DEFAULT_CFG,
      hostUsers: {},
      hostPasswords: {},
      hostSshModes: {},
    };
  }
  const { defaultUser: _user, defaultPassword: _password, ...rest } = raw;
  return {
    ...DEFAULT_CFG,
    ...rest,
    hostUsers: raw.hostUsers && typeof raw.hostUsers === "object" ? { ...raw.hostUsers } : {},
    hostPasswords:
      raw.hostPasswords && typeof raw.hostPasswords === "object" ? { ...raw.hostPasswords } : {},
    hostSshModes:
      raw.hostSshModes && typeof raw.hostSshModes === "object" ? { ...raw.hostSshModes } : {},
  };
}

export function writeTsConfig(patch) {
  const cur = readTsConfig();
  const next = { ...cur, ...patch };
  setShared(TS_KEY, next);
  return next;
}

async function writeFileSafe(filePath, content) {
  for (let i = 0; i < 3; i++) {
    const existing = await readTextFile(filePath).catch(() => null);
    try {
      await writeTextFile(filePath, content, existing);
      return true;
    } catch {}
  }
  return false;
}

async function runTailscaleCmd(args) {
  const plat = window()?.platform;
  const bins =
    plat === "windows"
      ? ["C:\\Program Files\\Tailscale\\tailscale.exe", "tailscale.exe", "tailscale"]
      : plat === "macos"
        ? [
            "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
            "/usr/local/bin/tailscale",
            "/opt/homebrew/bin/tailscale",
            "tailscale",
          ]
        : ["tailscale"];

  let lastErr = null;
  for (const bin of bins) {
    try {
      let r;
      if (plat === "windows") {
        r = await exec(bin, args);
      } else {
        r = await exec("sh", ["-c", 'TERM="${TERM:-xterm-256color}" "$@"', "_", bin, ...args]);
      }
      if (r && r.code === 0) {
        if (args.includes("--json") && (!r.stdout || !r.stdout.trim().startsWith("{"))) {
          lastErr = (r.stderr || r.stdout || "Tailscale 返回的不是有效 JSON").trim();
          continue;
        }
        return { ...r, bin };
      }
      lastErr = (r?.stderr || r?.stdout || `退出码 ${r?.code}`).trim();
    } catch (e) {
      lastErr = e;
    }
  }
  return { code: 1, stdout: "", stderr: String(lastErr ?? "找不到 Tailscale 命令"), bin: "tailscale" };
}

function parseStatusJson(raw) {
  const data = JSON.parse(raw);
  const backendState = data?.BackendState || "Unknown";
  const suffix = data?.MagicDNSSuffix || data?.CurrentTailnet?.MagicDNSSuffix || "";
  const tailnet = data?.CurrentTailnet?.Name || suffix || "Tailnet";

  const norm = (n, key = "") => {
    if (!n) return null;
    const ips = Array.isArray(n.TailscaleIPs) ? n.TailscaleIPs : [];
    const ipv4 = ips.find((x) => !x.includes(":")) || ips[0] || "";
    const dns = (n.DNSName || "").replace(/\.$/, "");
    const short =
      suffix && dns.endsWith(`.${suffix}`)
        ? dns.slice(0, -(suffix.length + 1))
        : dns.split(".")[0] || n.HostName || ipv4 || key;
    const direct = Boolean(n.CurAddr);
    const relay = n.Relay || "";
    return {
      id: String(n.ID || key || short),
      hostName: n.HostName || short,
      shortName: short,
      dnsName: dns,
      ipv4,
      os: n.OS || "未知",
      online: Boolean(n.Online),
      active: Boolean(n.Active),
      sshEnabled: Array.isArray(n.sshHostKeys) && n.sshHostKeys.length > 0,
      route: direct ? `直连 (${n.CurAddr})` : relay ? `中继 ${relay}` : "空闲",
    };
  };

  const self = norm(data?.Self, "self");
  const peers = Object.entries(data?.Peer ?? {})
    .map(([k, v]) => norm(v, k))
    .filter(Boolean);

  peers.sort((a, b) => {
    if (a.online !== b.online) return a.online ? -1 : 1;
    if (a.active !== b.active) return a.active ? -1 : 1;
    return a.shortName.localeCompare(b.shortName);
  });

  return {
    ok: true,
    backendState,
    connected: backendState === "Running",
    needsLogin: backendState === "NeedsLogin",
    tailnet,
    suffix,
    self,
    peers,
    onlineCount: peers.filter((p) => p.online).length,
  };
}

function placeLabel(place) {
  return { tab: "新标签", right: "向右分屏", down: "向下分屏", space: "新空间" }[place] || place;
}

function backendLabel(state) {
  return {
    Running: "运行中",
    NeedsLogin: "需要登录",
    Stopped: "已停止",
    Starting: "启动中",
    NoState: "无状态",
    Unknown: "未知",
  }[state] || state || "未知";
}

export class TailscaleController {
  constructor(hostView, cx) {
    this.view = hostView;
    this.status = null;
    this.loading = false;
    this.error = null;
    this.notice = null;
    this.busyAction = null; // "up" | "down" | null
    this.peerBusy = {}; // peerKey -> string
    this.peerMsg = {}; // peerKey -> { text, ok }
    this.peerAuth = {}; // peerKey -> { user, pass, showPass }
    this.expandedKey = null;
    this.showCustomPass = false;
    this.filterText = "";
    this.customTarget = "";
    this.customPassword = "";
    this.customMode = "ssh";

    this.filterInput = InputState.new({ placeholder: "按名称、IP 或系统筛选…" });
    this.filterInput.on("change", (_e, cx) => {
      this.filterText = this.filterInput.value();
      cx.notify();
    });

    this.customInput = InputState.new({ placeholder: "user@100.x.y.z 或 host.ts.net" });
    this.customInput.on("change", (_e, cx) => {
      this.customTarget = this.customInput.value();
      cx.notify();
    });
    this.customInput.on("submit", (_e, cx) => {
      const target = this.customTarget.trim();
      if (target) {
        this.connectTarget(target, target.split("@").pop(), cx, {
          mode: this.customMode,
          password: this.customPassword || "",
          peerKey: target,
        });
      }
    });

    this.customPassInput = InputState.new({ placeholder: "SSH 密码（可选）" });
    this.customPassInput.set_masked(true);
    this.customPassInput.on("change", (_e, cx) => {
      this.customPassword = this.customPassInput.value();
      cx.notify();
    });
    this.customPassInput.on("submit", (_e, cx) => {
      const target = this.customTarget.trim();
      if (target) {
        this.connectTarget(target, target.split("@").pop(), cx, {
          mode: this.customMode,
          password: this.customPassword || "",
          peerKey: target,
        });
      }
    });
  }

  async refresh(cx) {
    if (this.loading) return;
    this.loading = true;
    if (typeof cx?.notify === "function") cx.notify();
    try {
      const r = await runTailscaleCmd(["status", "--json"]);
      if (r.code !== 0 || !r.stdout || !r.stdout.trim().startsWith("{")) {
        throw new Error((r.stderr || r.stdout || "Tailscale 没有在运行").trim());
      }
      this.status = parseStatusJson(r.stdout);
      for (const peer of this.status.peers) this.ensurePeerFields(peer);
      this.error = null;
    } catch (e) {
      this.error = String(e);
    } finally {
      this.loading = false;
      if (typeof cx?.notify === "function") cx.notify();
    }
  }

  peerKey(p) {
    return p.dnsName || p.ipv4 || p.shortName || p.id;
  }

  peerUser(p, cfg = readTsConfig()) {
    return (
      cfg.hostUsers[this.peerKey(p)] ||
      cfg.hostUsers[p.shortName] ||
      cfg.hostUsers[p.ipv4] ||
      ""
    );
  }

  peerPassword(p, cfg = readTsConfig()) {
    return (
      cfg.hostPasswords[this.peerKey(p)] ??
      cfg.hostPasswords[p.shortName] ??
      cfg.hostPasswords[p.ipv4] ??
      ""
    );
  }

  /**
   * Resolve SSH mode ("ssh" | "tailscale-ssh") for a peer/service.
   * - If the user explicitly configured this service in `hostSshModes`, use that.
   * - Otherwise, if the service has Tailscale SSH enabled (`p.sshEnabled === true`), default to `"tailscale-ssh"`.
   * - Otherwise fallback to `cfg.sshMode || "ssh"`.
   */
  peerSshMode(p, cfg = readTsConfig()) {
    if (p) {
      const explicit =
        cfg.hostSshModes[this.peerKey(p)] ||
        cfg.hostSshModes[p.shortName] ||
        cfg.hostSshModes[p.ipv4];
      if (explicit === "ssh" || explicit === "tailscale-ssh") {
        return explicit;
      }
      if (p.sshEnabled) {
        return "tailscale-ssh";
      }
    }
    return cfg.sshMode || "ssh";
  }

  savePeerSshMode(p, mode, cx) {
    const cfg = readTsConfig();
    const key = this.peerKey(p);
    if (mode === "ssh" || mode === "tailscale-ssh") {
      cfg.hostSshModes[key] = mode;
    } else {
      delete cfg.hostSshModes[key];
    }
    writeTsConfig({ hostSshModes: cfg.hostSshModes });
    cx.notify();
  }

  savePeerAuth(peerKey, userVal, passVal, cx) {
    const cfg = readTsConfig();
    const cleanUser = (userVal || "").trim();
    if (cleanUser) cfg.hostUsers[peerKey] = cleanUser;
    else delete cfg.hostUsers[peerKey];

    const cleanPass = passVal || "";
    if (cleanPass) cfg.hostPasswords[peerKey] = cleanPass;
    else delete cfg.hostPasswords[peerKey];

    writeTsConfig({
      hostUsers: cfg.hostUsers,
      hostPasswords: cfg.hostPasswords,
    });
    cx.notify();
  }

  ensurePeerFields(p) {
    const key = this.peerKey(p);
    const existing = this.peerAuth[key];
    if (existing) return existing;
    const user = InputState.new({ placeholder: "用户名" });
    user.set_value(this.peerUser(p));
    const pass = InputState.new({ placeholder: "留空则使用密钥" });
    pass.set_masked(true);
    pass.set_value(this.peerPassword(p));
    const fields = { user, pass, showPass: false };
    const save = (_e, cx) => this.savePeerAuth(key, user.value(), pass.value(), cx);
    user.on("change", save);
    pass.on("change", save);
    this.peerAuth[key] = fields;
    return fields;
  }

  formatTarget(p, cfg = readTsConfig()) {
    const host = p.ipv4 || p.dnsName || p.shortName;
    const u = this.peerUser(p, cfg);
    return u ? `${u}@${host}` : host;
  }

  async buildPasswordSshArgv(target, mode, password, keyHint = "") {
    const safeId =
      String(keyHint || target || "host")
        .replace(/[^a-zA-Z0-9_-]/g, "_")
        .slice(0, 48) || "host";
    const baseDir = `${appHome()}/data`;
    const plat = window()?.platform;

    if (plat === "windows") {
      const passPath = `${baseDir}/ts-pass-${safeId}.txt`;
      const askpassPath = `${baseDir}/ts-askpass-${safeId}.cmd`;
      const launchPath = `${baseDir}/ts-launch-${safeId}.cmd`;
      const winPassPath = passPath.replace(/\//g, "\\");
      const winAskpassPath = askpassPath.replace(/\//g, "\\");
      const winLaunchPath = launchPath.replace(/\//g, "\\");

      await writeFileSafe(passPath, `${password}\r\n`);
      await writeFileSafe(
        askpassPath,
        `@echo off\r\necho "%~1" | findstr /i "yes/no fingerprint" >nul && (echo yes) || (type "${winPassPath}")\r\n`,
      );
      const sshLine =
        mode === "tailscale-ssh"
          ? `tailscale ssh %*`
          : `ssh -o StrictHostKeyChecking=accept-new -o PreferredAuthentications=password,keyboard-interactive,publickey %*`;
      await writeFileSafe(
        launchPath,
        `@echo off\r\nset "SSH_ASKPASS=${winAskpassPath}"\r\nset "SSH_ASKPASS_REQUIRE=force"\r\nset "DISPLAY=1"\r\n${sshLine}\r\n`,
      );
      return ["cmd.exe", "/c", winLaunchPath, target];
    }

    const passPath = `${baseDir}/ts-pass-${safeId}.txt`;
    const askpassPath = `${baseDir}/ts-askpass-${safeId}.sh`;
    const launchPath = `${baseDir}/ts-launch-${safeId}.sh`;

    await writeFileSafe(passPath, `${password}\n`);
    await writeFileSafe(
      askpassPath,
      `#!/bin/sh\ncase "$1" in\n  *yes/no*|*fingerprint*) printf 'yes\\n' ;;\n  *) cat '${passPath.replace(/'/g, "'\\''")}' ;;\nesac\n`,
    );
    const sshLine =
      mode === "tailscale-ssh"
        ? `exec tailscale ssh "$@"`
        : `exec ssh -o StrictHostKeyChecking=accept-new -o PreferredAuthentications=password,keyboard-interactive,publickey "$@"`;
    await writeFileSafe(
      launchPath,
      `#!/bin/sh\nexport SSH_ASKPASS='${askpassPath.replace(/'/g, "'\\''")}'\nexport SSH_ASKPASS_REQUIRE=force\nexport DISPLAY="\${DISPLAY:-1}"\n${sshLine}\n`,
    );
    await exec("chmod", ["700", passPath, askpassPath, launchPath]).catch(() => null);
    return ["sh", launchPath, target];
  }

  async watchAndAnswerTerminalPassword(address, password, cx) {
    if (!address || !password) return;
    let answeredYes = false;
    let answeredPass = false;
    for (let i = 0; i < 30; i++) {
      if (cx?.sleep) await cx.sleep(350);
      const r = await hc(["read", address]).catch(() => null);
      const screen = (r?.stdout || "").trim();
      if (!screen) continue;
      if (!answeredYes && /\(yes\/no(\/\[fingerprint\])?\)\?\s*$/i.test(screen)) {
        answeredYes = true;
        await hc(["send", "--force", address, "yes"]).catch(() => null);
        continue;
      }
      if (!answeredPass && /password:\s*$/i.test(screen)) {
        answeredPass = true;
        await hc(["send", "--force", address, password]).catch(() => null);
        break;
      }
    }
  }

  toggleTailscale(wantUp, cx) {
    if (this.busyAction) return;
    this.busyAction = wantUp ? "up" : "down";
    this.notice = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await runTailscaleCmd([wantUp ? "up" : "down"]);
        if (r.code !== 0) throw new Error((r.stderr || r.stdout || "命令失败").trim());
        await this.refresh(cx);
        this.notice = wantUp ? "已连接到 Tailscale。" : "已断开 Tailscale。";
      } catch (e) {
        this.error = String(e);
      } finally {
        this.busyAction = null;
      }
      cx.notify();
    });
  }

  pingPeer(p, cx) {
    const key = this.peerKey(p);
    if (this.peerBusy[key]) return;
    this.peerBusy[key] = "ping";
    delete this.peerMsg[key];
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const target = p.ipv4 || p.dnsName || p.shortName;
        const r = await runTailscaleCmd(["ping", "--c=1", "--timeout=4s", target]);
        const line = ((r.stdout || r.stderr || "").trim().split(/\r?\n/)[0] || "没有响应").trim();
        this.peerMsg[key] = { text: line, ok: r.code === 0 };
      } catch (e) {
        this.peerMsg[key] = { text: String(e), ok: false };
      } finally {
        delete this.peerBusy[key];
      }
      cx.notify();
    });
  }

  connectTarget(target, title, cx, options = {}) {
    const cfg = readTsConfig();
    const place = options.placeOverride || cfg.openPlace || "tab";
    const mode = options.mode || cfg.sshMode || "ssh";
    const password = options.password ?? "";
    const keyHint = options.peerKey || target;

    cx.spawn(async (cx) => {
      let argv;
      if (password) {
        argv = await this.buildPasswordSshArgv(target, mode, password, keyHint);
      } else {
        argv = mode === "tailscale-ssh" ? ["tailscale", "ssh", target] : ["ssh", target];
      }

      const beforeAddrs = new Set((terminals() || []).map((t) => t.address));

      if (place === "space") {
        run("space.new", { name: `ts:${title}`, argv });
      } else if (place === "right" || place === "down") {
        run("pane.split", { direction: place, argv });
      } else {
        run("tab.new", { name: `ts:${title}`, argv });
      }

      const cmdDisplay = mode === "tailscale-ssh" ? `tailscale ssh ${target}` : `ssh ${target}`;
      notify({
        title: `正在连接 ${title}`,
        body: `${cmdDisplay}${password ? "（使用密码）" : ""}（${placeLabel(place)}）`,
        level: "info",
      });

      const overlayId = props()?.overlay;
      if (overlayId && !password) {
        closeOverlay(overlayId);
        return;
      }

      if (password) {
        // If a terminal prompt appears (e.g. tailscale ssh on Windows), answer it before closing
        if (cx?.sleep) await cx.sleep(200);
        const afterTerm = (terminals() || []).find((t) => !beforeAddrs.has(t.address));
        if (overlayId) closeOverlay(overlayId);
        if (afterTerm?.address) {
          await this.watchAndAnswerTerminalPassword(afterTerm.address, password, cx);
        }
      }
      cx.notify();
    });
  }

  addMachine(p, cx) {
    const key = this.peerKey(p);
    if (this.peerBusy[key]) return;
    const cfg = readTsConfig();
    const target = this.formatTarget(p, cfg);
    const mode = this.peerSshMode(p, cfg);
    const password = this.peerPassword(p, cfg);
    this.peerBusy[key] = "machine";
    delete this.peerMsg[key];
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const name = p.shortName || p.hostName || p.dnsName || p.ipv4;
        const addArgs =
          mode === "tailscale-ssh"
            ? ["machine", "add", "--via", `tailscale ssh ${target}`, "--name", name, "--json"]
            : ["machine", "add", target, "--name", name, "--json"];
        const r = await hc(addArgs).catch((e) => ({
          code: 1,
          stderr: String(e),
          stdout: "",
        }));
        let why = null;
        try {
          why =
            r.code === 0
              ? null
              : JSON.parse(r.stdout || r.stderr).error ?? {
                  message: (r.stderr || r.stdout).trim(),
                };
        } catch {
          why = { message: (r.stderr || r.stdout || "连接失败").trim() };
        }
        if (!why) {
          this.peerMsg[key] = { text: `已把 ${target}（${mode}）加入机器列表。`, ok: true };
          if (typeof this.view.loadMachines === "function") await this.view.loadMachines();
        } else if (
          ["hc_missing", "incompatible", "login_needed", "auth_failed", "host_key"].includes(why.kind) ||
          /password|passphrase|host key|permission denied|login/i.test(why.message ?? "")
        ) {
          const termCmd =
            mode === "tailscale-ssh"
              ? ["hc", "machine", "add", "--via", `tailscale ssh ${target}`, "--name", name]
              : ["hc", "machine", "add", target, "--name", name];
          const termRun = await hc([
            "run",
            "--bg",
            "--json",
            "--no-parent",
            "--no-notify",
            "--name",
            `add-${p.shortName.replace(/[^a-z0-9_-]/gi, "-").toLowerCase()}`.slice(0, 32),
            "--",
            ...termCmd,
          ]).catch(() => null);
          let address = null;
          try {
            address = termRun?.code === 0 ? JSON.parse(termRun.stdout).address : null;
          } catch {}
          if (address) {
            openOverlay({
              kind: "dialog",
              key: `machine-add-${target}`,
              width: 640,
              height: 300,
              layout: {
                type: "column",
                children: [
                  {
                    type: "block",
                    size: { px: 30 },
                    content: { mod: "machine-add", props: { part: "bar", target } },
                  },
                  { type: "block", content: { terminal: address } },
                ],
              },
            });
            this.peerMsg[key] = {
              text: password
                ? "正在设置终端里自动填写 SSH 密码…"
                : "请在弹出的终端里完成 SSH 设置。",
              ok: true,
            };
            cx.notify();
            if (password) {
              await this.watchAndAnswerTerminalPassword(address, password, cx);
              if (typeof this.view.loadMachines === "function") await this.view.loadMachines();
            }
          } else {
            this.peerMsg[key] = { text: why.message || "需要在终端里完成设置。", ok: false };
          }
        } else {
          this.peerMsg[key] = { text: why.message || "添加机器失败。", ok: false };
        }
      } finally {
        delete this.peerBusy[key];
      }
      cx.notify();
    });
  }

  isMachineAdded(p) {
    const list = this.view.machineList ?? [];
    return list.some(
      (m) =>
        m.name === p.shortName ||
        m.target?.includes(p.ipv4) ||
        (p.dnsName && m.target?.includes(p.dnsName)) ||
        m.target?.endsWith(`@${p.shortName}`) ||
        m.target === p.shortName,
    );
  }

  segmented(t, idPrefix, options, current, onSelect, compact = false) {
    return h_flex()
      .flex_none()
      .flex_wrap()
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
            .px(compact ? 11 : 12)
            .py(compact ? 5 : 6)
            .rounded(6)
            .border_1()
            .text_size(compact ? 11.5 : 12.5)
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

  renderPeerRow(t, p, cfg) {
    const key = this.peerKey(p);
    const open = this.expandedKey === key;
    const busy = this.peerBusy[key];
    const msg = this.peerMsg[key];
    const pass = this.peerPassword(p, cfg);
    const peerMode = this.peerSshMode(p, cfg);
    const target = this.formatTarget(p, cfg);
    const added = this.isMachineAdded(p);
    const fields = this.peerAuth[key];
    const dotColor = p.online ? t.ansi2 : t.dim;

    const btn = (id, label, onClick, primary = false) =>
      div()
        .id(id)
        .px(12)
        .py(6)
        .rounded(7)
        .border_1()
        .border_color(primary ? t.accent : t.border)
        .bg(primary ? t.accent : t.raised)
        .text_size(12)
        .font_medium()
        .text_color(primary ? t.accent_foreground : t.foreground)
        .cursor_pointer()
        .hover((s) => (primary ? s.opacity(0.9) : s.bg(t.hover)))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => {
          cx.stop_propagation();
          onClick(_e, cx);
        })
        .child(label);

    const textInput = (state) =>
      Input.new(state)
        .w_full()
        .h(32)
        .px(12)
        .rounded(7)
        .border_1()
        .border_color(t.input)
        .bg(t.background)
        .text_size(13)
        .text_color(t.foreground);

    const labeled = (label, control) =>
      h_flex()
        .w_full()
        .gap(12)
        .items_center()
        .child(div().w(48).flex_none().text_size(12).text_color(t.dim).child(label))
        .child(div().flex_1().min_w(0).child(control));

    return v_flex()
      .w_full()
      .border_b(1)
      .border_color(t.border)
      .child(
        h_flex()
          .id(`ts-peer-${p.id}`)
          .w_full()
          .gap(10)
          .px(10)
          .py(10)
          .items_center()
          .cursor_pointer()
          .rounded(8)
          .when(open, (el) => el.bg(t.raised))
          .when(!open, (el) => el.hover((s) => s.bg(t.hover)))
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => {
            cx.stop_propagation();
            this.expandedKey = open ? null : key;
            cx.notify();
          })
          .child(
            svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`)
              .size(11)
              .flex_none()
              .text_color(t.dim),
          )
          .child(div().w(8).h(8).flex_none().rounded(4).bg(dotColor))
          .child(
            v_flex()
              .flex_1()
              .min_w(0)
              .gap(2)
              .child(
                h_flex()
                  .w_full()
                  .gap(6)
                  .items_center()
                  .min_w(0)
                  .child(
                    div()
                      .flex_1()
                      .min_w(0)
                      .truncate()
                      .text_size(14)
                      .font_medium()
                      .text_color(t.foreground)
                      .child(p.shortName),
                  )
                  .child(
                    div()
                      .flex_none()
                      .px(8)
                      .py(2)
                      .rounded(4)
                      .bg(open ? t.background : t.raised)
                      .text_size(11)
                      .text_color(t.muted)
                      .child(p.os),
                  )
                  .when(p.sshEnabled, (el) =>
                    el.child(
                      div()
                        .flex_none()
                        .px(8)
                        .py(2)
                        .rounded(4)
                        .bg(t.ansi2 + "22")
                        .text_size(11)
                        .text_color(t.ansi2)
                        .child("TS-SSH 已开启"),
                    ),
                  ),
              )
              .when(!open && Boolean(msg), (el) =>
                el.child(
                  div()
                    .w_full()
                    .min_w(0)
                    .text_size(12)
                    .truncate()
                    .text_color(msg.ok ? t.ansi2 : t.blocked)
                    .child(msg.text ?? ""),
                ),
              ),
          )
          .child(
            btn(
              `ts-conn-${p.id}`,
              "连接",
              (_e, cx) =>
                this.connectTarget(target, p.shortName, cx, {
                  mode: peerMode,
                  password: pass,
                  peerKey: key,
                }),
              true,
            ).flex_none(),
          ),
      )
      .when(open, (el) =>
        el.child(
          v_flex()
            .w_full()
            .pl(28)
            .pr(10)
            .pt(8)
            .pb(14)
            .gap(10)
            .child(
              labeled(
                "SSH",
                this.segmented(
                  t,
                  `ts-pmode-${p.id}`,
                  [
                    ["ssh", "OpenSSH"],
                    ["tailscale-ssh", "TS-SSH"],
                  ],
                  peerMode,
                  (val, cx) => this.savePeerSshMode(p, val, cx),
                  true,
                ),
              ),
            )
            .when(Boolean(fields), (row) =>
              row
                .child(labeled("用户", textInput(fields.user)))
                .child(
                  labeled(
                    "密码",
                    h_flex()
                      .w_full()
                      .gap(8)
                      .items_center()
                      .child(div().flex_1().min_w(0).child(textInput(fields.pass)))
                      .child(
                        btn(`ts-pshow-${p.id}`, fields.showPass ? "隐藏" : "显示", (_e, cx) => {
                          fields.showPass = !fields.showPass;
                          fields.pass.set_masked(!fields.showPass);
                          cx.notify();
                        }).flex_none(),
                      ),
                  ),
                ),
            )
            .child(
              h_flex()
                .gap(8)
                .items_center()
                .flex_wrap()
                .when(Boolean(busy), (row) =>
                  row
                    .child(svg("mods/workspace-chrome/spinner.svg").size(12).text_color(t.working).spin(900))
                    .child(div().text_size(12).text_color(t.muted).child(busy === "ping" ? "正在 Ping…" : "正在添加…")),
                )
                .when(!busy, (row) =>
                  row
                    .child(btn(`ts-ping-${p.id}`, "探测", (_e, cx) => this.pingPeer(p, cx)))
                    .when(added, (line) =>
                      line.child(div().px(2).text_size(12).text_color(t.ansi2).child("已在机器列表")),
                    )
                    .when(!added, (line) =>
                      line.child(btn(`ts-madd-${p.id}`, "添加机器", (_e, cx) => this.addMachine(p, cx))),
                    ),
                ),
            )
            .when(Boolean(msg), (row) =>
              row.child(
                div()
                  .text_size(12)
                  .text_color(msg.ok ? t.ansi2 : t.blocked)
                  .child(msg.text ?? ""),
              ),
            ),
        ),
      );
  }

  render(t, _cx) {
    const cfg = readTsConfig();
    const st = this.status;
    const connected = Boolean(st?.connected);
    const stateColor = connected ? t.ansi2 : st?.needsLogin ? t.working : t.blocked;

    const allPeers = st?.peers ?? [];
    const q = this.filterText.trim().toLowerCase();
    const filteredPeers = allPeers.filter((p) => {
      if (cfg.onlineOnly && !p.online) return false;
      if (!q) return true;
      return (
        p.shortName.toLowerCase().includes(q) ||
        p.dnsName.toLowerCase().includes(q) ||
        p.ipv4.toLowerCase().includes(q) ||
        p.os.toLowerCase().includes(q)
      );
    });
    const statusLine = st
      ? `${backendLabel(st.backendState)} · ${st.tailnet} · ${st.onlineCount}/${allPeers.length} 在线`
      : this.error
        ? "无法获取 Tailscale 状态"
        : "正在读取本机 Tailscale 状态…";
    const pref = (label, control) =>
      h_flex()
        .w_full()
        .gap(12)
        .py(6)
        .items_center()
        .flex_wrap()
        .child(div().w(48).flex_none().text_size(12).text_color(t.dim).child(label))
        .child(control);
    const field = (state) =>
      Input.new(state)
        .h(32)
        .px(12)
        .rounded(7)
        .border_1()
        .border_color(t.input)
        .bg(t.background)
        .text_size(13)
        .text_color(t.foreground);

    return v_flex()
      .w_full()
      .gap(4)
      .child(this.view.heading(t, "Tailscale 网络"))
      .child(
        h_flex()
          .w_full()
          .gap(12)
          .px(2)
          .py(12)
          .items_center()
          .border_b(1)
          .border_color(t.border)
          .child(div().w(8).h(8).flex_none().rounded(4).bg(stateColor))
          .child(
            v_flex()
              .flex_1()
              .min_w(0)
              .gap(1)
              .child(
                div()
                  .truncate()
                  .text_size(14)
                  .text_color(t.foreground)
                  .child(st?.self?.shortName || "本机"),
              )
              .child(div().truncate().text_size(12).text_color(t.dim).child(statusLine)),
          )
          .child(
            h_flex()
              .gap(8)
              .items_center()
              .flex_none()
              .child(
                this.view.button(t, "ts-refresh", this.loading ? "刷新中" : "刷新", (_e, cx) => {
                  cx.spawn(async (cx) => {
                    await this.refresh(cx);
                    if (typeof this.view.loadMachines === "function") await this.view.loadMachines();
                    cx.notify();
                  });
                }),
              )
              .when(Boolean(this.busyAction), (el) =>
                el.child(
                  div()
                    .px(10)
                    .py(5)
                    .text_size(12.5)
                    .text_color(t.muted)
                    .child(this.busyAction === "up" ? "正在连接…" : "正在断开…"),
                ),
              )
              .when(!this.busyAction && connected, (el) =>
                el.child(this.view.button(t, "ts-down", "断开", (_e, cx) => this.toggleTailscale(false, cx))),
              )
              .when(!this.busyAction && !connected, (el) =>
                el.child(
                  div()
                    .id("ts-up")
                    .px(14)
                    .py(6)
                    .rounded(7)
                    .bg(t.accent)
                    .text_color(t.accent_foreground)
                    .text_size(13)
                    .font_semibold()
                    .cursor_pointer()
                    .on_click((_e, cx) => this.toggleTailscale(true, cx))
                    .child("连接 Tailscale"),
                ),
              ),
          ),
      )
      .when(Boolean(this.error), (el) =>
        el.child(div().py(6).text_size(12.5).text_color(t.blocked).child(this.error)),
      )
      .when(Boolean(this.notice), (el) =>
        el.child(div().py(6).text_size(12.5).text_color(t.ansi2).child(this.notice)),
      )
      .child(
        v_flex()
          .w_full()
          .pt(12)
          .pb(14)
          .gap(6)
          .border_b(1)
          .border_color(t.border)
          .child(
            pref(
              "SSH",
              this.segmented(
                t,
                "ts-mode",
                [
                  ["ssh", "OpenSSH"],
                  ["tailscale-ssh", "TS-SSH"],
                ],
                cfg.sshMode,
                (val, cx) => {
                  writeTsConfig({ sshMode: val });
                  cx.notify();
                },
                true,
              ),
            ),
          )
          .child(
            pref(
              "位置",
              this.segmented(
                t,
                "ts-place",
                [
                  ["tab", "标签"],
                  ["right", "向右"],
                  ["down", "向下"],
                  ["space", "新空间"],
                ],
                cfg.openPlace,
                (val, cx) => {
                  writeTsConfig({ openPlace: val });
                  cx.notify();
                },
                true,
              ),
            ),
          )
          .child(
            div()
              .pt(8)
              .text_size(12)
              .text_color(t.dim)
              .child("已开启 Tailscale SSH 的主机默认用它。点一行展开账号，点「连接」按这个位置打开终端。"),
          ),
      )
      .child(
        h_flex()
          .w_full()
          .items_center()
          .gap(10)
          .pt(16)
          .pb(10)
          .child(
            div()
              .flex_1()
              .min_w(0)
              .truncate()
              .text_size(13)
              .font_semibold()
              .text_color(t.foreground)
              .child(`远端主机（${filteredPeers.length}）`),
          )
          .child(
            this.segmented(
              t,
              "ts-online",
              [
                ["all", "全部"],
                ["online", "在线"],
              ],
              cfg.onlineOnly ? "online" : "all",
              (val, cx) => {
                writeTsConfig({ onlineOnly: val === "online" });
                cx.notify();
              },
              true,
            ),
          ),
      )
      .child(div().w_full().pt(2).pb(8).child(field(this.filterInput).w_full()))
      .when(filteredPeers.length === 0, (el) =>
        el.child(
          div()
            .py(16)
            .text_size(12.5)
            .text_color(t.dim)
            .child(
              this.loading || (!st && !this.error)
                ? "正在加载 Tailnet 设备…"
                : "没有匹配的 Tailscale 设备。",
            ),
        ),
      )
      .child(v_flex().w_full().children(filteredPeers.map((p) => this.renderPeerRow(t, p, cfg))))
      .child(
        h_flex()
          .w_full()
          .pt(18)
          .pb(4)
          .gap(10)
          .flex_wrap()
          .items_center()
          .child(div().w_full().text_size(12).text_color(t.dim).child("其他主机"))
          .child(field(this.customInput).flex_1().min_w(160))
          .child(field(this.customPassInput).w(132).flex_none())
          .child(
            this.segmented(
              t,
              "ts-custom-mode",
              [
                ["ssh", "OpenSSH"],
                ["tailscale-ssh", "TS-SSH"],
              ],
              this.customMode,
              (val, cx) => {
                this.customMode = val;
                cx.notify();
              },
              true,
            ),
          )
          .child(
            div()
              .id("ts-custom-connect")
              .h(30)
              .px(12)
              .flex()
              .items_center()
              .flex_none()
              .rounded(7)
              .bg(t.accent)
              .text_color(t.accent_foreground)
              .text_size(12.5)
              .font_semibold()
              .when(!this.customTarget.trim(), (el) => el.opacity(0.4))
              .cursor_pointer()
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click((_e, cx) => {
                cx.stop_propagation();
                const target = this.customTarget.trim();
                if (target) {
                  this.connectTarget(target, target.split("@").pop(), cx, {
                    mode: this.customMode,
                    password: this.customPassword || "",
                    peerKey: target,
                  });
                }
              })
              .child("连接"),
          ),
      );
  }
}
