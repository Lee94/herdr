// Machine buttons, then workspace folders and the terminals inside them.
// A terminal can also be created on its own, outside any workspace.
// Workspaces can be created, renamed, and kept independently of terminals.

import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Scrollbar } from "gpui-base";
import {
  spaces,
  machines,
  panes,
  focused,
  run,
  openOverlay,
  closeOverlay,
  props,
  exec,
  home,
  pickFolder,
  window,
  theme,
  shared,
  setShared,
  layout,
  nextCommand,
} from "herdr";
import { MultiWorkspace } from "./multi-workspace.js";
import { createGitClient, workspaceForSpace, workspaceContainsPath } from "./workspaces.js";

const WORKSPACES_KEY = "arc.workspaces";
const REMOVED_SPACES_KEY = "arc.removedSpaces";
const SELECTED_WS_KEY = "arc.selectedWorkspace";
const SELECTED_BY_MACHINE_KEY = "arc.selectedWorkspaceByMachine";
const LOOSE_SPACES_KEY = "arc.looseSpaces";
const PENDING_LOOSE_KEY = "arc.pendingLooseTerminal";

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
  return machine == null && !String(path ?? "").startsWith("/") && !String(path ?? "").startsWith("~");
}

function normFolder(machine, path) {
  let p = String(path ?? "").trim();
  if (!p) return "~";
  if (winPath(machine, p)) {
    p = p.replace(/\//g, "\\");
    if (p.length > 3) p = p.replace(/\\+$/, "");
    return p.toLowerCase();
  }
  if (p.length > 1) p = p.replace(/\/+$/, "");
  return p;
}

function wsScopeKey(machine, key) {
  return `${machine ?? ""}::${key}`;
}

function selectedByMachine() {
  const raw = shared(SELECTED_BY_MACHINE_KEY);
  return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
}

// The workspace the sidebar last had open on each machine, so switching
// machines shows that machine's workspace instead of any of its workspaces.
function selectedWorkspace(machine) {
  return selectedByMachine()[machine ?? ""] ?? null;
}

// Also keeps the legacy single key pointing at the current machine's workspace.
function selectWorkspace(machine, scope) {
  const map = selectedByMachine();
  if (scope) map[machine ?? ""] = scope;
  else delete map[machine ?? ""];
  setShared(SELECTED_BY_MACHINE_KEY, map);
  setShared(SELECTED_WS_KEY, scope ?? null);
}

function forgetWorkspaceSelection(machine, scope) {
  const map = selectedByMachine();
  if (map[machine ?? ""] !== scope) return;
  delete map[machine ?? ""];
  setShared(SELECTED_BY_MACHINE_KEY, map);
  if (shared(SELECTED_WS_KEY) === scope) setShared(SELECTED_WS_KEY, null);
}

function baseName(path) {
  const parts = String(path ?? "").replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? "";
}

function folderLabel(group) {
  if (group.customName) return group.customName;
  const namedSpace = group.spaces.find((s) => s.named && s.name);
  if (namedSpace) return namedSpace.name;
  const raw = String(group.path ?? "").trim();
  if (!raw || raw === "~") return group.spaces[0]?.name || "主目录";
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
  return prog || p.mod || "终端";
}

function glyph(program, size, color) {
  if (!program?.icon) return svg("mods/workspace-chrome/terminal.svg").size(size).flex_none().text_color(color);
  return program.tint
    ? svg(program.icon).size(size).flex_none().text_color(color)
    : image(program.icon).w(size).h(size).flex_none();
}

function readWorkspaces() {
  let raw = shared(WORKSPACES_KEY);
  if (!Array.isArray(raw)) {
    try {
      const local = JSON.parse(localStorage.getItem(WORKSPACES_KEY) ?? "null");
      if (Array.isArray(local)) raw = local;
    } catch {}
  }
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const machine = item.machine ? String(item.machine) : null;
    const path = String(item.path ?? "").trim() || "~";
    const key = item.kind === "multi" && item.id ? `multi:${item.id}` : normFolder(machine, path);
    const scope = wsScopeKey(machine, key);
    if (seen.has(scope)) continue;
    seen.add(scope);
    out.push({
      ...item,
      key,
      machine,
      path,
      name: String(item.name ?? "").trim(),
    });
  }
  return out;
}

function writeWorkspaces(list) {
  try {
    localStorage.setItem(WORKSPACES_KEY, JSON.stringify(list));
  } catch {}
  setShared(WORKSPACES_KEY, list);
}

function saveMultiWorkspace(workspace) {
  const list = readWorkspaces();
  const at = list.findIndex((item) => item.id === workspace.id && (item.machine ?? null) === (workspace.machine ?? null));
  const next = { ...workspace, spaceIds: list[at]?.spaceIds ?? workspace.spaceIds ?? [] };
  if (at >= 0) list[at] = next;
  else list.push(next);
  writeWorkspaces(list);
  return next;
}

function spaceWorkspaceKey(space, allPanes) {
  const folder = spaceFolder(space, allPanes);
  return workspaceForSpace(space, readWorkspaces(), folder)?.key ?? normFolder(space.machine, folder);
}

function openMultiWorkspace(machine, workspace = null, projects = null) {
  openOverlay({
    mod: "arc-sidebar", kind: "dialog", modal: true, width: 640, height: 640,
    props: { mode: "multi-workspace", machine: machine ?? null, workspace, projects },
  });
}

function addOrUpdateWorkspace(machine, rawPath, customName) {
  const normMachine = machine ? String(machine) : null;
  const path = String(rawPath ?? "").trim() || "~";
  const key = normFolder(normMachine, path);
  const list = readWorkspaces();
  const existing = list.find((w) => (w.machine ?? null) === normMachine && w.key === key);
  if (existing) {
    if (path && (!existing.path || existing.path === "~")) existing.path = path;
    if (customName !== undefined) existing.name = String(customName).trim();
  } else {
    list.push({
      key,
      machine: normMachine,
      path,
      name: customName ? String(customName).trim() : "",
    });
  }
  writeWorkspaces(list);
  selectWorkspace(normMachine, wsScopeKey(normMachine, key));
  return { key, machine: normMachine, path };
}

function removeSavedWorkspace(machine, key, spaceIds = []) {
  const normMachine = machine ? String(machine) : null;
  if (spaceIds.length) {
    const removed = new Set(Array.isArray(shared(REMOVED_SPACES_KEY)) ? shared(REMOVED_SPACES_KEY) : []);
    for (const id of spaceIds) removed.add(id);
    setShared(REMOVED_SPACES_KEY, [...removed]);
  }
  const next = readWorkspaces().filter((w) => !((w.machine ?? null) === normMachine && w.key === key));
  writeWorkspaces(next);
  forgetWorkspaceSelection(normMachine, wsScopeKey(normMachine, key));
  for (const id of spaceIds) {
    run("space.close", { id, confirmed: true });
  }
}

function focusSpacePane(space, pane) {
  run("space.select", { id: space.id });
  if (!pane) return;
  if (pane.tab) run("tab.select", { id: pane.tab });
  if (pane.pane) run("pane.focus", { pane: pane.pane });
  else if (pane.terminal) run("pane.focus", { terminal: pane.terminal });
}

// Resolve a space's fixed workspace folder: prefers `space.folder` so `cd` inside
// a terminal does not split or move the terminal to another workspace folder.
function spaceFolder(space, allPanes) {
  const explicit = String(space?.folder ?? "").trim();
  if (explicit) return explicit;
  const tabs = new Set((space?.tabs ?? []).map((t) => t.id));
  const firstCwd = allPanes.find((p) => tabs.has(p.tab) && p.cwd)?.cwd;
  return String(firstCwd ?? "").trim() || "~";
}

// Spaces created by "New terminal" stay out of the workspace list.
function syncLooseSpaces(allSpaces) {
  const liveIds = new Set(allSpaces.map((s) => s.id));
  const raw = Array.isArray(shared(LOOSE_SPACES_KEY)) ? shared(LOOSE_SPACES_KEY) : [];
  let next = raw.filter((id) => liveIds.has(id));
  const pending = shared(PENDING_LOOSE_KEY);
  if (pending && typeof pending === "object") {
    const known = new Set(Array.isArray(pending.known) ? pending.known : []);
    const machine = pending.machine ?? null;
    const fresh = allSpaces.filter((s) => (s.machine ?? null) === machine && !known.has(s.id) && !next.includes(s.id));
    if (fresh.length) {
      next = [...next, ...fresh.map((s) => s.id)];
      setShared(PENDING_LOOSE_KEY, null);
    }
  }
  if (next.length !== raw.length || next.some((id, i) => id !== raw[i])) {
    setShared(LOOSE_SPACES_KEY, next);
  }
  return new Set(next);
}

function syncWorkspacesFromLive(allSpaces, allPanes, looseIds = new Set()) {
  const list = readWorkspaces();
  const liveIds = new Set(allSpaces.map((s) => s.id));
  const rawRemoved = Array.isArray(shared(REMOVED_SPACES_KEY)) ? shared(REMOVED_SPACES_KEY) : [];
  const removed = new Set(rawRemoved.filter((id) => liveIds.has(id)));
  if (removed.size !== rawRemoved.length) {
    setShared(REMOVED_SPACES_KEY, [...removed]);
  }

  let changed = false;
  for (const space of allSpaces) {
    if (removed.has(space.id) || looseIds.has(space.id)) continue;
    const machine = space.machine ?? null;
    const folder = spaceFolder(space, allPanes);
    const multi = workspaceForSpace(space, list, folder);
    if (multi) {
      if (!multi.spaceIds?.includes(space.id)) {
        multi.spaceIds = [...(multi.spaceIds ?? []), space.id];
        changed = true;
      }
      continue;
    }
    const key = normFolder(machine, folder);
    const existing = list.find((w) => (w.machine ?? null) === machine && w.key === key);
    if (!existing) {
      list.push({
        key,
        machine,
        path: folder,
        name: space.named && space.name ? space.name : "",
      });
      changed = true;
    } else {
      if (folder && folder !== "~" && (!existing.path || existing.path === "~")) {
        existing.path = folder;
        changed = true;
      }
      if (space.named && space.name && !existing.name) {
        existing.name = space.name;
        changed = true;
      }
    }
  }
  if (changed) writeWorkspaces(list);
  return { workspaces: list, removed };
}

function groupsOf(machine, savedWorkspaces, mineSpaces, allPanes, removedIds = new Set(), looseIds = new Set()) {
  const groups = new Map();
  const ensure = (m, path, customName = "", workspace = null) => {
    const key = workspace?.key ?? normFolder(m, path);
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        path: path || "~",
        machine: m ?? null,
        customName: customName || "",
        workspace,
        spaces: [],
        entries: [],
      };
      groups.set(key, group);
    } else {
      if (path && path !== "~" && (!group.path || group.path === "~")) group.path = path;
      if (customName && !group.customName) group.customName = customName;
    }
    return group;
  };

  for (const ws of savedWorkspaces) {
    if ((ws.machine ?? null) !== (machine ?? null)) continue;
    ensure(machine, ws.path, ws.name, ws.kind === "multi" ? ws : null);
  }

  for (const space of mineSpaces) {
    if (removedIds.has(space.id) || looseIds.has(space.id)) continue;
    const folder = spaceFolder(space, allPanes);
    const workspace = workspaceForSpace(space, savedWorkspaces, folder);
    const group = ensure(space.machine, workspace?.path ?? folder, workspace?.name ?? (space.named ? space.name : ""), workspace);
    if (!group.spaces.some((item) => item.id === space.id)) group.spaces.push(space);
    const tabs = new Map((space.tabs ?? []).map((tab) => [tab.id, tab]));
    const terms = allPanes.filter((pane) => tabs.has(pane.tab));
    for (const pane of terms) {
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
    if (group.customName) continue;
    const parent = parentLabel(group.path);
    if (counts[group.label] > 1 && parent) group.label = `${parent}/${group.label}`;
  }
  return list;
}

function parentDirOf(path) {
  const raw = String(path ?? "").trim();
  if (!raw || raw === "/" || raw === "~") return null;
  if (/^[A-Za-z]:\\?$/.test(raw)) return null;
  if (/^[A-Za-z]:[\\/]/.test(raw)) {
    const clean = raw.replace(/[\\/]+$/, "");
    const idx = Math.max(clean.lastIndexOf("\\"), clean.lastIndexOf("/"));
    if (idx <= 2) return `${clean.slice(0, 2)}\\`;
    return clean.slice(0, idx);
  }
  const clean = raw.replace(/\/+$/, "");
  const idx = clean.lastIndexOf("/");
  if (idx < 0) return null;
  if (idx === 0) return "/";
  return clean.slice(0, idx);
}

function joinDirPath(base, name) {
  const raw = String(base ?? "").trim();
  if (!raw || raw === "/") return `/${name}`;
  if (/^[A-Za-z]:[\\/]?$/.test(raw)) return `${raw.slice(0, 2)}\\${name}`;
  const sep = raw.includes("\\") ? "\\" : "/";
  return `${raw.replace(/[\\/]+$/, "")}${sep}${name}`;
}

async function listDirectoriesOnMachine(targetPath, on) {
  const windowsList = async () => {
    const escaped = String(targetPath ?? "").replace(/['‘’‚‛]/g, "$&$&");
    const ps = [
      "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false);",
      "& { param($p)",
      "  $t = if (-not $p -or $p -eq '~') { $HOME } elseif ($p.StartsWith('~/') -or $p.StartsWith('~\\')) { Join-Path $HOME $p.Substring(2) } else { $p };",
      "  $resolved = (Resolve-Path -LiteralPath $t -ErrorAction Stop).Path;",
      "  $dirs = @(Get-ChildItem -LiteralPath $resolved -Directory -Force -ErrorAction Stop | Where-Object Name -ne '.git' | Select-Object -First 400 -ExpandProperty Name);",
      "  @{ path = $resolved; dirs = $dirs } | ConvertTo-Json -Compress",
      `} '${escaped}'`,
    ].join(" ");
    const r = await exec("powershell", ["-NoProfile", "-Command", ps], { on });
    if (r.code !== 0) throw new Error((r.stderr || r.stdout || "无法读取文件夹").trim());
    const parsed = JSON.parse(r.stdout || "{}");
    const dirs = Array.isArray(parsed.dirs) ? parsed.dirs : parsed.dirs ? [parsed.dirs] : [];
    return { path: parsed.path || targetPath, dirs };
  };

  if (!on && window()?.platform === "windows") return windowsList();

  const shScript = [
    'target="$1"',
    'if [ -z "$target" ] || [ "$target" = "~" ]; then target="$HOME";',
    'elif [ "${target#~/}" != "$target" ]; then target="$HOME/${target#~/}"; fi',
    'cd -- "$target" 2>/dev/null || exit 1',
    'pwd',
    'n=0',
    'for p in * .[!.]* ..?*; do',
    '  [ -d "$p" ] || continue',
    '  [ "$p" = ".git" ] && continue',
    '  printf "%s\\0" "$p"',
    '  n=$((n+1))',
    '  [ "$n" -ge 400 ] && break',
    'done',
  ].join("\n");

  let r;
  try {
    r = await exec("sh", ["-c", shScript, "arc-dirs", String(targetPath ?? "")], { on });
  } catch (e) {
    if (on && String(e).includes("cannot start sh")) return windowsList();
    throw e;
  }
  if (r.code !== 0) throw new Error((r.stderr || "找不到目录，或没有访问权限").trim());
  const out = r.stdout ?? "";
  const nl = out.indexOf("\n");
  const resolved = (nl >= 0 ? out.slice(0, nl) : out).trim();
  const rest = nl >= 0 ? out.slice(nl + 1) : "";
  const dirs = rest.split("\0").filter(Boolean);
  return { path: resolved || targetPath, dirs };
}

async function gitCheckoutKind(folder, on) {
  if (!folder || folder === "~") return null;
  const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: folder, on }).catch(() => null);
  const common = await exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: folder, on }).catch(() => null);
  if (!top || !common || top.code !== 0 || common.code !== 0) return null;
  return common.stdout.trim() === `${top.stdout.trim()}/.git` ? "main" : "linked";
}

export default class ArcSidebar extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.mode = p.mode ?? "sidebar";

    if (this.mode === "multi-workspace") {
      this.multi = new MultiWorkspace(p, cx, {
        save: saveMultiWorkspace,
        pending: (ws) => selectWorkspace(ws.machine, wsScopeKey(ws.machine, ws.key)),
        remove: (ws) => removeSavedWorkspace(ws.machine, ws.key),
        hasTerminals: (ws) => spaces().some((space) => {
          if ((space.machine ?? null) !== (ws.machine ?? null)) return false;
          if (workspaceForSpace(space, [ws], spaceFolder(space, panes()))) return true;
          const tabs = new Set((space.tabs ?? []).map((tab) => tab.id));
          return panes().some((pane) => tabs.has(pane.tab) && workspaceContainsPath(ws, pane.cwd));
        }),
      });
      return;
    }

    if (this.mode === "folder-picker") {
      this.initFolderPicker(p, cx);
      return;
    }
    if (this.mode === "space-menu") {
      this.initSpaceMenu(p, cx);
      return;
    }
    if (this.mode === "rename-space") {
      this.initRenameSpace(p, cx);
      return;
    }

    this.picked = null;
    this.seenFocus = undefined;
    this.seenTerm = undefined;
    // Set when focus clears because a terminal or space closed, before the next space is chosen.
    this.pendingClose = false;
    this.folded = new Set(JSON.parse(localStorage.getItem("arc.folded") ?? "[]"));
    if (typeof nextCommand === "function") cx.spawn(async () => {
      for (;;) {
        const command = await nextCommand();
        if (command === "multi-workspace") openMultiWorkspace(this.picked);
      }
    });
  }

  // ---- Folder Picker Dialog (Local & Remote) ----------------------------

  initFolderPicker(p, cx) {
    this.pickerMachine = p.machine ?? null;
    this.userHome = this.pickerMachine ? "~" : (home() || "~");
    this.currentDir = this.userHome;
    this.dirs = [];
    this.loadingDir = true;
    this.dirError = "";
    this.showHidden = false;
    this.pathText = this.currentDir;
    this.nameText = "";

    this.pathInput = InputState.new({ value: this.currentDir, placeholder: "文件夹路径…" });
    this.pathInput.on("change", (_e, cx) => {
      this.pathText = this.pathInput.value();
      this.dirError = "";
      cx.notify();
    });
    this.pathInput.on("submit", (_e, cx) => {
      const typed = this.pathText.trim();
      if (typed && typed !== this.currentDir) {
        this.loadPickerDir(typed, cx);
      } else {
        this.confirmPicker(this.currentDir, cx);
      }
    });
    this.pathFocused = true;
    this.pathInput.on("focus", (_e, cx) => { this.pathFocused = true; cx.notify(); });
    this.pathInput.on("blur", (_e, cx) => { this.pathFocused = false; cx.notify(); });

    this.nameInput = InputState.new({ value: "", placeholder: "工作区名称（可选）" });
    this.nameInput.on("change", (_e, cx) => {
      this.nameText = this.nameInput.value();
      cx.notify();
    });
    this.nameInput.on("submit", (_e, cx) => {
      this.confirmPicker(this.pathText.trim() || this.currentDir, cx);
    });
    this.nameFocused = false;
    this.nameInput.on("focus", (_e, cx) => { this.nameFocused = true; cx.notify(); });
    this.nameInput.on("blur", (_e, cx) => { this.nameFocused = false; cx.notify(); });

    this.worktreeMode = false;
    this.creating = false;
    this.gitClient = createGitClient(exec, this.pickerMachine ? "" : (home() || ""));
    this.gitInfo = null;
    this.gitFolder = "";
    this.gitDefaultBase = "";
    this.gitError = "";
    this.gitLoading = false;
    this.baseOpen = false;
    this.wtBranch = InputState.new({ value: "", placeholder: "新分支名" });
    this.wtBranch.on("change", (_e, cx) => cx.notify());
    this.wtBase = InputState.new({ value: "", placeholder: "基准分支" });
    this.wtBase.on("change", (_e, cx) => cx.notify());

    this.handle = cx.focus_handle();
    this.pathInput.focus();
    cx.timer.after(400, () => this.pathInput.focus());
    this.loadPickerDir(this.currentDir, cx, true);
  }

  loadPickerDir(targetPath, cx, initial = false) {
    this.loadingDir = true;
    this.dirError = "";
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const res = await listDirectoriesOnMachine(targetPath, this.pickerMachine);
        if (initial && res.path) this.userHome = res.path;
        this.currentDir = res.path || targetPath;
        this.pathText = this.currentDir;
        this.pathInput.set_value(this.currentDir);
        this.dirs = (res.dirs ?? []).sort((a, b) => {
          const ah = a.startsWith(".");
          const bh = b.startsWith(".");
          if (ah !== bh) return ah ? 1 : -1;
          return a.localeCompare(b);
        });
        if (this.worktreeMode) await this.loadPickerGit(cx);
      } catch (e) {
        this.dirError = String(e?.message ?? e);
      } finally {
        this.loadingDir = false;
        cx.notify();
      }
    });
  }

  async loadPickerGit(cx, folder = this.currentDir) {
    const target = String(folder ?? "").trim();
    if (!target || target === "~") {
      this.gitInfo = null;
      this.gitDefaultBase = "";
      this.gitError = "";
      this.gitLoading = false;
      cx.notify();
      return;
    }
    this.gitLoading = true;
    this.gitError = "";
    cx.notify();
    try {
      const info = await this.gitClient.inspectRepo(target, this.pickerMachine);
      if (target !== this.currentDir) return;
      this.gitFolder = target;
      this.gitInfo = info;
      const previousDefault = this.gitDefaultBase;
      this.gitDefaultBase = info?.defaultBase ?? "";
      if (info) {
        const currentBase = this.wtBase.value().trim();
        if (!currentBase || currentBase === previousDefault) {
          this.wtBase.set_value(info.defaultBase);
          this.wtBase.set_selected_range({ start: 0, end: info.defaultBase.length });
        }
      } else {
        this.wtBase.set_value("");
      }
    } catch (error) {
      if (target === this.currentDir) {
        this.gitFolder = target;
        this.gitInfo = null;
        this.gitDefaultBase = "";
        this.gitError = String(error?.message ?? error);
      }
    } finally {
      if (target === this.currentDir) {
        this.gitLoading = false;
        cx.notify();
      }
    }
  }

  setWorktreeMode(on, cx) {
    if (this.worktreeMode === on) return;
    this.worktreeMode = on;
    this.baseOpen = false;
    this.gitError = "";
    if (on) {
      this.wtBranch.set_value("");
      this.wtBase.set_value("");
      cx.spawn(async () => this.loadPickerGit(cx));
    }
    cx.notify();
  }

  filteredBaseRefs() {
    const refs = this.gitInfo?.refs ?? [];
    const query = this.wtBase.value().trim().toLowerCase();
    const filtered = query ? refs.filter((ref) => ref.name.toLowerCase().includes(query)) : refs;
    return filtered.slice(0, 20);
  }

  pickBaseRef(ref, cx) {
    this.wtBase.set_value(ref.name);
    this.baseOpen = false;
    cx.notify();
  }

  async createWorktreeWorkspace(folder, cx) {
    if (this.creating) return;
    this.creating = true;
    this.dirError = "";
    cx.notify();
    try {
      let info = this.gitInfo;
      if (!info || this.gitFolder !== folder) info = await this.gitClient.inspectRepo(folder, this.pickerMachine);
      const worktree = await this.gitClient.createWorktree({
        folder,
        branch: this.wtBranch.value(),
        base: this.wtBase.value().trim() || info?.defaultBase || "",
        on: this.pickerMachine,
      });
      addOrUpdateWorkspace(this.pickerMachine, worktree.path, this.nameText.trim());
      closeOverlay(props()?.overlay);
    } catch (error) {
      this.dirError = String(error?.message ?? error);
    } finally {
      this.creating = false;
      cx.notify();
    }
  }

  pickNativeFolder(cx) {
    cx.spawn(async (cx) => {
      try {
        const picked = await pickFolder({ prompt: "添加工作区" });
        if (picked) {
          this.confirmPicker(picked, cx);
        }
      } catch (e) {
        this.dirError = String(e?.message ?? e);
        cx.notify();
      }
    });
  }

  confirmPicker(folderPath, cx) {
    const clean = String(folderPath ?? "").trim();
    if (!clean || this.creating) return;
    if (this.worktreeMode) {
      cx.spawn(async () => this.createWorktreeWorkspace(clean, cx));
      return;
    }
    addOrUpdateWorkspace(this.pickerMachine, clean, this.nameText.trim());
    closeOverlay(props()?.overlay);
  }

  renderFolderPicker() {
    const t = theme();
    const machineLabel = this.pickerMachine ?? "本机";
    const parent = parentDirOf(this.currentDir);
    const visibleDirs = this.dirs.filter((d) => this.showHidden || !d.startsWith("."));

    const smallBtn = (id, label, onClick, active = false) =>
      h_flex()
        .id(id)
        .h(28)
        .px(9)
        .items_center()
        .rounded(6)
        .border_1()
        .border_color(active ? t.accent : t.input)
        .bg(active ? t.accent + "22" : t.raised)
        .text_size(11.5)
        .text_color(active ? t.foreground : t.muted)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click(onClick)
        .child(label);

    const baseRefs = this.filteredBaseRefs();
    const fieldInput = (state) =>
      Input.new(state)
        .w_full()
        .h(30)
        .px(10)
        .items_center()
        .rounded(7)
        .border_1()
        .border_color(t.input)
        .bg(t.background)
        .text_size(12.5)
        .text_color(t.foreground);

    return v_flex()
      .id("arc-folder-picker")
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          closeOverlay(props()?.overlay);
          cx.stop_propagation();
        }
      })
      .size_full()
      .min_h(0)
      .p(16)
      .gap(10)
      .bg(t.popover)
      .text_color(t.foreground)
      .text_size(13)
      .child(
        h_flex()
          .items_center()
          .gap(8)
          .child(svg("mods/workspace-chrome/folder-plus.svg").size(16).text_color(t.accent))
          .child(div().font_semibold().text_size(14.5).child("添加工作区"))
          .child(
            h_flex()
              .px(7)
              .py(2)
              .gap(5)
              .items_center()
              .rounded(5)
              .bg(t.raised)
              .border_1()
              .border_color(t.border)
              .text_size(11)
              .text_color(t.muted)
              .child(svg(`mods/workspace-chrome/${this.pickerMachine ? "server" : "monitor"}.svg`).size(11))
              .child(machineLabel),
          )
          .child(div().flex_1())
          .when(!this.pickerMachine, (el) =>
            el.child(smallBtn("fp-native", "系统选择…", (_e, cx) => this.pickNativeFolder(cx))),
          )
          .child(div().text_size(11).text_color(t.dim).child("Esc")),
      )
      .child(
        h_flex()
          .gap(6)
          .items_center()
          .child(
            Input.new(this.pathInput)
              .flex_1()
              .h(32)
              .px(10)
              .items_center()
              .rounded(7)
              .border_1()
              .border_color(this.pathFocused ? t.accent : t.input)
              .bg(t.background)
              .text_size(12.5)
              .text_color(t.foreground),
          )
          .child(smallBtn("fp-go", "打开", (_e, cx) => this.loadPickerDir(this.pathText.trim() || "~", cx)))
          .child(
            smallBtn("fp-up", "上级", (_e, cx) => {
              if (parent) this.loadPickerDir(parent, cx);
            }),
          )
          .child(smallBtn("fp-home", "~", (_e, cx) => this.loadPickerDir(this.userHome || "~", cx)))
          .child(
            smallBtn(
              "fp-hidden",
              "隐藏项",
              (_e, cx) => {
                this.showHidden = !this.showHidden;
                cx.notify();
              },
              this.showHidden,
            ),
          ),
      )
      .child(
        h_flex()
          .gap(6)
          .items_center()
          .child(smallBtn("fp-mode-folder", "原目录", (_e, cx) => this.setWorktreeMode(false, cx), !this.worktreeMode))
          .child(smallBtn("fp-mode-worktree", "创建 worktree", (_e, cx) => this.setWorktreeMode(true, cx), this.worktreeMode))
          .when(this.worktreeMode, (el) =>
            el.child(div().flex_1())
              .child(div().text_size(11).text_color(t.dim).child("在 ~/.herdr/worktrees 下创建")),
          ),
      )
      .when(this.worktreeMode, (el) =>
        el.child(
          v_flex()
            .gap(8)
            .child(
              h_flex()
                .gap(6)
                .child(h_flex().flex_1().child(fieldInput(this.wtBranch)))
                .child(
                  h_flex()
                    .w(230)
                    .child(fieldInput(this.wtBase))
                    .child(
                      smallBtn("fp-base-toggle", this.baseOpen ? "收起" : "选择分支", (_e, cx) => {
                        this.baseOpen = !this.baseOpen;
                        cx.notify();
                      }, this.baseOpen),
                    ),
                ),
            )
            .when(this.baseOpen, (el2) =>
              el2.child(
                v_flex()
                  .gap(1)
                  .max_h(160)
                  .overflow_y_scroll()
                  .rounded(7)
                  .border_1()
                  .border_color(t.border)
                  .bg(t.raised)
                  .p(4)
                  .when(baseRefs.length === 0, (el3) =>
                    el3.child(div().px(8).py(6).text_size(11.5).text_color(t.muted).child("没有可选分支")),
                  )
                  .children(
                    baseRefs.map((ref, index) =>
                      h_flex()
                        .id(`fp-base-${index}`)
                        .h(28)
                        .px(8)
                        .gap(8)
                        .items_center()
                        .rounded(6)
                        .cursor_pointer()
                        .hover((s) => s.bg(t.hover))
                        .on_click((_e, cx) => this.pickBaseRef(ref, cx))
                        .child(div().text_size(11.5).text_color(t.foreground).child(ref.name))
                        .child(div().flex_1())
                        .child(
                          div()
                            .text_size(10.5)
                            .text_color(t.dim)
                            .child(ref.name === this.gitInfo?.defaultBase ? "默认" : ref.kind === "remote" ? "远端" : "本地"),
                        ),
                    ),
                  ),
              ),
            )
            .when(this.gitLoading, (el2) => el2.child(div().text_size(11).text_color(t.muted).child("正在读取 Git 分支…")))
            .when(Boolean(this.gitError), (el2) => el2.child(div().text_size(11).text_color(t.blocked).child(this.gitError)))
            .when(!this.gitLoading && !this.gitError && this.gitInfo === null, (el2) =>
              el2.child(div().text_size(11).text_color(t.blocked).child("当前目录不是 Git 仓库，无法创建 worktree。")),
            )
            .when(Boolean(this.gitInfo), (el2) =>
              el2.child(
                div()
                  .text_size(11)
                  .text_color(t.dim)
                  .child(`当前分支 ${this.gitInfo.current ?? "detached"} · 默认基准 ${this.gitInfo.defaultBase}`),
              ),
            ),
        ),
      )
      .when(Boolean(this.dirError), (el) =>
        el.child(div().px(4).text_size(12).text_color(t.blocked).child(this.dirError)),
      )
      .child(
        div()
          .relative()
          .flex_1()
          .min_h(0)
          .rounded(8)
          .border_1()
          .border_color(t.border)
          .bg(t.background)
          .child(
            v_flex()
              .id("fp-list")
              .size_full()
              .p(6)
              .gap(1)
              .overflow_y_scroll()
              .when(Boolean(parent) && !this.loadingDir, (el) =>
                el.child(
                  h_flex()
                    .id("fp-row-parent")
                    .h(28)
                    .px(8)
                    .gap(8)
                    .items_center()
                    .rounded(6)
                    .cursor_pointer()
                    .text_color(t.muted)
                    .hover((s) => s.bg(t.hover).text_color(t.foreground))
                    .on_click((_e, cx) => this.loadPickerDir(parent, cx))
                    .child(svg("mods/workspace-chrome/folder.svg").size(14).text_color(t.dim))
                    .child(div().flex_1().child(".. 上级目录")),
                ),
              )
              .when(this.loadingDir, (el) =>
                el.child(
                  h_flex()
                    .p(10)
                    .gap(8)
                    .items_center()
                    .text_size(12)
                    .text_color(t.dim)
                    .child(svg("mods/workspace-chrome/spinner.svg").size(12).text_color(t.working).spin(900))
                    .child(`正在加载${machineLabel}的文件夹…`),
                ),
              )
              .when(!this.loadingDir && visibleDirs.length === 0, (el) =>
                el.child(div().p(10).text_size(12).text_color(t.dim).child("这个文件夹里没有子目录。")),
              )
              .children(
                this.loadingDir
                  ? []
                  : visibleDirs.map((dirName, i) => {
                      const fullPath = joinDirPath(this.currentDir, dirName);
                      return h_flex()
                        .id(`fp-dir-${i}`)
                        .h(29)
                        .px(8)
                        .gap(8)
                        .items_center()
                        .rounded(6)
                        .cursor_pointer()
                        .hover((s) => s.bg(t.hover))
                        .on_click((_e, cx) => this.loadPickerDir(fullPath, cx))
                        .child(svg("mods/workspace-chrome/folder.svg").size(14).flex_none().text_color(t.muted))
                        .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(dirName))
                        .child(
                          div()
                            .id(`fp-pick-${i}`)
                            .px(8)
                            .py(2)
                            .rounded(5)
                            .border_1()
                            .border_color(t.border)
                            .bg(t.raised)
                            .text_size(11)
                            .text_color(t.muted)
                            .hover((s) => s.bg(t.accent).text_color(t.accent_foreground).border_color(t.accent))
                            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                            .on_click((_e, cx) => {
                              cx.stop_propagation();
                              this.confirmPicker(fullPath, cx);
                            })
                            .child("选择"),
                        );
                    }),
              ),
          )
          .child(Scrollbar.vertical("fp-list").mode("always").absolute().inset_0()),
      )
      .child(
        Input.new(this.nameInput)
          .h(30)
          .px(10)
          .items_center()
          .rounded(7)
          .border_1()
          .border_color(this.nameFocused ? t.accent : t.input)
          .bg(t.background)
          .text_size(12)
          .text_color(t.foreground),
      )
      .child(
        h_flex()
          .justify_between()
          .items_center()
          .gap(8)
          .child(
            div()
              .flex_1()
              .min_w(0)
              .truncate()
              .text_size(11.5)
              .text_color(t.dim)
              .child(`目标：${this.pathText.trim() || this.currentDir}`),
          )
          .child(
            h_flex()
              .gap(8)
              .child(
                h_flex()
                  .id("fp-cancel")
                  .h(30)
                  .px(12)
                  .items_center()
                  .rounded(7)
                  .border_1()
                  .border_color(t.input)
                  .bg(t.raised)
                  .text_size(12.5)
                  .text_color(t.foreground)
                  .cursor_pointer()
                  .hover((s) => s.bg(t.hover))
                  .on_click(() => closeOverlay(props()?.overlay))
                  .child("取消"),
              )
              .child(
                h_flex()
                  .id("fp-confirm")
                  .h(30)
                  .px(14)
                  .items_center()
                  .rounded(7)
                  .bg(t.solid)
                  .text_size(12.5)
                  .font_medium()
                  .text_color(t.solid_foreground)
                  .cursor_pointer()
                  .hover((s) => s.opacity(0.88))
                  .on_click((_e, cx) => this.confirmPicker(this.pathText.trim() || this.currentDir, cx))
                  .child("添加工作区"),
              ),
          ),
      );
  }

  // ---- Workspace Context Menu Popup -------------------------------------

  initSpaceMenu(p, cx) {
    this.at = 0;
    this.gitKind = null;
    this.handle = cx.focus_handle();
    this.handle.focus();
    if (p.path && p.path !== "~") {
      cx.spawn(async (cx) => {
        this.gitKind = await gitCheckoutKind(p.path, p.machine).catch(() => null);
        cx.notify();
      });
    }
  }

  spaceMenuItems() {
    const p = props() ?? {};
    const spaceIds = Array.isArray(p.spaceIds) ? p.spaceIds : p.spaceId ? [p.spaceId] : [];
    const items = [
      ["新建终端", "plus", "new-terminal"],
      ["重命名", "square-pen", "rename-workspace"],
    ];
    if (p.workspace?.kind === "multi") {
      items.push(["管理项目", "folder", "manage-projects"]);
      items.push(["新建任务工作树", "git-branch", "multi-worktrees"]);
    }
    if (this.gitKind && p.workspace?.kind !== "multi") {
      items.push(["新建工作树", "git-branch", "worktree-new"]);
      items.push(["打开工作树", "git-branch", "worktree-open"]);
    }
    if (this.gitKind === "linked" && p.spaceId) {
      items.push(["移除工作树", "git-branch", "worktree-remove"]);
    }
    if (spaceIds.length > 0) {
      items.push(["关闭终端", "minus", "close-terminals"]);
    }
    items.push(["移除工作区", "x", "remove-workspace"]);
    return items;
  }

  runSpaceMenuItem(action) {
    const p = props() ?? {};
    const spaceIds = Array.isArray(p.spaceIds) ? p.spaceIds : p.spaceId ? [p.spaceId] : [];
    closeOverlay(p.overlay);

    if (action === "new-terminal") {
      if (p.workspace?.kind === "multi") {
        openMultiWorkspace(p.machine, p.workspace);
        return;
      }
      if (p.spaceId) {
        const args = { space: p.spaceId };
        if (p.path && p.path !== "~") args.folder = p.path;
        run("tab.new", args);
      } else {
        const args = { machine: p.machine ?? "" };
        if (p.path && p.path !== "~") args.folder = p.path;
        if (p.customName) args.name = p.customName;
        run("space.new", args);
      }
      return;
    }

    if (action === "manage-projects" || (action === "rename-workspace" && p.workspace?.kind === "multi")) {
      openMultiWorkspace(p.machine, p.workspace);
      return;
    }
    if (action === "multi-worktrees") {
      openMultiWorkspace(p.machine, null, p.workspace.projects.map((project) => ({
        alias: project.alias, sourcePath: project.sourcePath, description: project.description,
      })));
      return;
    }

    if (action === "rename-workspace") {
      openOverlay({
        mod: "arc-sidebar",
        kind: "dialog",
        width: 380,
        height: 210,
        props: {
          mode: "rename-space",
          workspaceKey: p.workspaceKey,
          machine: p.machine ?? null,
          path: p.path,
          value: p.customName || p.label || "",
          spaceIds,
        },
      });
      return;
    }

    if (action === "worktree-new" || action === "worktree-open" || action === "worktree-remove") {
      const wtAction = action.replace("worktree-", "");
      openOverlay({
        mod: "worktree",
        kind: "dialog",
        ...(wtAction === "open" ? { width: 560, height: 480 } : { width: 440, height: 260 }),
        props: {
          ...(p.spaceId ? { space: p.spaceId } : {}),
          folder: p.path,
          machine: p.machine ?? null,
          action: wtAction,
        },
      });
      return;
    }

    if (action === "close-terminals") {
      for (const id of spaceIds) {
        run("space.close", { id, confirmed: true });
      }
      return;
    }

    if (action === "remove-workspace") {
      removeSavedWorkspace(p.machine ?? null, p.workspaceKey ?? normFolder(p.machine, p.path), spaceIds);
    }
  }

  renderSpaceMenu() {
    const t = theme();
    const list = this.spaceMenuItems();
    return v_flex()
      .id("arc-space-menu")
      .track_focus(this.handle)
      .w_full()
      .min_h(0)
      .p(5)
      .bg(t.popover)
      .text_size(12.8)
      .on_key_down((e, cx) => {
        if (e.key === "down") this.at = (this.at + 1) % list.length;
        else if (e.key === "up") this.at = (this.at + list.length - 1) % list.length;
        else if (e.key === "enter") this.runSpaceMenuItem(list[this.at]?.[2]);
        else if (e.key === "escape") closeOverlay(props()?.overlay);
        else return;
        cx.stop_propagation();
        cx.notify();
      })
      .children(
        list.map((it, i) => {
          const [label, icon, action] = it;
          const sepBefore = i > 0 && (action === "close-terminals" || action === "remove-workspace" || (action === "worktree-new" && list[i - 1][2] === "rename-workspace"));
          return v_flex()
            .when(sepBefore, (el) => el.child(div().mx(7).my(4).h(1).bg(t.border)))
            .child(
              h_flex()
                .id(`arc-smi-${i}`)
                .h(31)
                .px(8)
                .gap(9)
                .rounded(7)
                .items_center()
                .justify_between()
                .text_color(action === "remove-workspace" ? t.blocked : t.foreground)
                .when(i === this.at, (el) => el.bg(t.selected))
                .hover((s) => s.bg(t.hover))
                .on_click(() => this.runSpaceMenuItem(action))
                .child(svg(`mods/workspace-chrome/${icon}.svg`).size(14).flex_none().text_color(action === "remove-workspace" ? t.blocked : t.muted))
                .child(div().flex_1().child(label)),
            );
        }),
      );
  }

  // ---- Workspace Rename Dialog ------------------------------------------

  initRenameSpace(p, cx) {
    this.renameText = p.value ?? "";
    this.renameInput = InputState.new({ value: this.renameText, placeholder: "留空则使用文件夹名" });
    if (this.renameText) {
      this.renameInput.set_selected_range({ start: 0, end: this.renameText.length });
    }
    this.renameInput.on("change", (_e, cx) => {
      this.renameText = this.renameInput.value();
      cx.notify();
    });
    this.renameInput.on("submit", () => this.submitRename());
    this.renameFocused = true;
    this.renameInput.on("focus", (_e, cx) => { this.renameFocused = true; cx.notify(); });
    this.renameInput.on("blur", (_e, cx) => { this.renameFocused = false; cx.notify(); });
    this.renameInput.focus();
    cx.timer.after(400, () => this.renameInput.focus());
    this.handle = cx.focus_handle();
  }

  submitRename() {
    const p = props() ?? {};
    const name = this.renameText.trim();
    closeOverlay(p.overlay);
    addOrUpdateWorkspace(p.machine ?? null, p.path, name);
    const spaceIds = Array.isArray(p.spaceIds) ? p.spaceIds : [];
    for (const id of spaceIds) {
      run("space.rename", { id, name });
    }
  }

  renderRenameSpace() {
    const t = theme();
    const p = props() ?? {};
    const button = (id, text, primary, action) =>
      h_flex()
        .id(id)
        .h(32)
        .px(14)
        .items_center()
        .rounded(8)
        .border_1()
        .border_color(primary ? t.solid : t.input)
        .bg(primary ? t.solid : t.raised)
        .text_color(primary ? t.solid_foreground : t.foreground)
        .text_size(12.5)
        .font_medium()
        .cursor_pointer()
        .hover((s) => s.opacity(0.88))
        .on_click(action)
        .child(text);

    return v_flex()
      .id("arc-rename-space")
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          closeOverlay(p.overlay);
          cx.stop_propagation();
        }
      })
      .w_full()
      .min_h(0)
      .p(18)
      .bg(t.popover)
      .text_color(t.foreground)
      .child(
        h_flex()
          .items_center()
          .child(div().flex_1().text_size(15).font_semibold().child("重命名工作区"))
          .child(div().text_size(11).text_color(t.dim).child("Esc")),
      )
      .child(div().pt(14).pb(6).text_size(11.5).text_color(t.dim).child("名称（留空则使用文件夹名）"))
      .child(
        Input.new(this.renameInput)
          .h(36)
          .px(10)
          .rounded(9)
          .border_1()
          .border_color(this.renameFocused ? t.accent : t.input)
          .bg(t.background)
          .text_size(12.8)
          .text_color(t.foreground),
      )
      .child(
        h_flex()
          .pt(18)
          .gap(8)
          .justify_end()
          .child(button("arc-rn-cancel", "取消", false, () => closeOverlay(p.overlay)))
          .child(button("arc-rn-save", "保存", true, () => this.submitRename())),
      );
  }

  // ---- Main Sidebar View ------------------------------------------------

  saveFolded() {
    localStorage.setItem("arc.folded", JSON.stringify([...this.folded]));
  }

  noteFocusedWorkspace(space, allPanes, looseIds) {
    if (looseIds.has(space.id)) return;
    const key = spaceWorkspaceKey(space, allPanes);
    selectWorkspace(space.machine, wsScopeKey(space.machine, key));
    if (this.folded.delete(`f:${key}`)) this.saveFolded();
  }

  // Closing a terminal or workspace makes Herdr focus some other space, which may
  // be on another machine. Stay on the machine the sidebar is showing. A later
  // focus change whose previous space is still open is the user moving, so follow
  // it; the workspace selection is kept per machine, so the sidebar then shows
  // the workspace last used on the machine the user moved to.
  followFocus(allSpaces, allPanes, looseIds = new Set(), removedIds = new Set()) {
    const focus = focused();
    const id = focus?.space ?? null;
    const term = focus?.terminal ?? null;
    if (id === this.seenFocus && term === this.seenTerm) return;

    const prevId = this.seenFocus;
    const prevTerm = this.seenTerm;
    this.seenFocus = id;
    this.seenTerm = term;

    const space = id ? allSpaces.find((item) => item.id === id) : null;
    if (prevId === undefined) {
      if (!space) return;
      this.picked = space.machine ?? null;
      this.noteFocusedWorkspace(space, allPanes, looseIds);
      return;
    }

    const prevSpaceGone = prevId != null && (!allSpaces.some((item) => item.id === prevId) || removedIds.has(prevId));
    const prevTermGone = prevTerm != null && !allPanes.some((pane) => pane.terminal === prevTerm);
    const closed = prevSpaceGone || prevTermGone || this.pendingClose;
    if (!space) {
      if (prevSpaceGone || prevTermGone) this.pendingClose = true;
      return;
    }

    const nextMachine = space.machine ?? null;
    if (closed && (nextMachine ?? null) !== (this.picked ?? null)) {
      this.pendingClose = false;
      return;
    }

    this.pendingClose = false;
    this.picked = nextMachine;
    this.noteFocusedWorkspace(space, allPanes, looseIds);
  }

  pick(machine, cx) {
    this.picked = machine ?? null;
    this.seenFocus = focused()?.space ?? null;
    this.seenTerm = focused()?.terminal ?? null;
    this.pendingClose = false;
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

  openPane(space, pane, loose = false) {
    if (!loose) {
      selectWorkspace(space.machine, wsScopeKey(space.machine, spaceWorkspaceKey(space, panes())));
    }
    run("space.select", { id: space.id });
    run("tab.select", { id: pane.tab });
    if (pane.pane) run("pane.focus", { pane: pane.pane });
    else if (pane.terminal) run("pane.focus", { terminal: pane.terminal });
  }

  openGroup(group, cx) {
    const scope = wsScopeKey(group.machine, group.key);
    selectWorkspace(group.machine, scope);
    if (this.folded.delete(`f:${group.key}`)) this.saveFolded();
    const focus = focused();
    const current = group.entries.find((entry) => entry.pane.focused || (entry.pane.terminal && focus?.terminal === entry.pane.terminal));
    const entry = current ?? group.entries[0];
    if (!entry) {
      const space = this.primarySpace(group);
      if (space) run("space.select", { id: space.id });
      else cx?.notify();
      return;
    }
    this.openPane(entry.space, entry.pane);
  }

  addTerminal(group) {
    if (group.workspace?.kind === "multi") {
      openMultiWorkspace(group.machine, group.workspace);
      return;
    }
    const scope = wsScopeKey(group.machine, group.key);
    selectWorkspace(group.machine, scope);
    if (this.folded.delete(`f:${group.key}`)) this.saveFolded();
    const space = this.primarySpace(group);
    if (!space) {
      const args = { machine: group.machine ?? this.picked ?? "" };
      if (group.path && group.path !== "~") args.folder = group.path;
      if (group.customName) args.name = group.customName;
      run("space.new", args);
      return;
    }
    const args = { space: space.id };
    if (group.path && group.path !== "~") args.folder = group.path;
    run("tab.new", args);
  }

  newTerminal() {
    const machine = this.picked ?? null;
    const pending = shared(PENDING_LOOSE_KEY);
    if (!pending || (pending.machine ?? null) !== machine) {
      const known = spaces()
        .filter((s) => (s.machine ?? null) === machine)
        .map((s) => s.id);
      setShared(PENDING_LOOSE_KEY, { machine, known });
    }
    run("space.new", { machine: machine ?? "" });
  }

  openNewWorkspace(machine) {
    openOverlay({
      mod: "arc-sidebar",
      kind: "dialog",
      width: 540,
      height: 460,
      props: {
        mode: "folder-picker",
        machine: machine ?? null,
      },
    });
  }

  machineNames(savedWorkspaces) {
    const remote = new Set([
      ...machines().map((m) => m.name).filter(Boolean),
      ...spaces().map((s) => s.machine).filter(Boolean),
      ...savedWorkspaces.map((w) => w.machine).filter(Boolean),
    ]);
    return [null, ...[...remote].sort()];
  }

  machineState(machine) {
    if (machine == null) return "ready";
    return machines().find((m) => m.name === machine)?.layout ?? "ready";
  }

  machineMeta(machine, savedWorkspaces, allSpaces, allPanes, removedIds, looseIds, t) {
    const state = this.machineState(machine);
    const mine = allSpaces.filter((s) => (s.machine ?? null) === (machine ?? null));
    const count = groupsOf(machine, savedWorkspaces, mine, allPanes, removedIds, looseIds).length;
    const sub = state === "loading" ? "连接中…"
      : state === "unavailable" ? "离线"
      : count === 0 ? "没有工作区"
      : `${count} 个工作区`;
    const dot = state === "loading" ? t.working : state === "unavailable" ? t.dim : t.done;
    return { state, sub, dot };
  }

  statusDot(state, color, size) {
    return div().size(size).flex_none().rounded_full().bg(color)
      .when(state === "loading", (el) => el.loop("opacity", { from: 0.3, to: 1, period: 900 }));
  }

  button(machine, on, savedWorkspaces, allSpaces, allPanes, removedIds, looseIds, t) {
    const label = machine ?? "本机";
    const remote = machine != null;
    const { state, sub, dot } = this.machineMeta(machine, savedWorkspaces, allSpaces, allPanes, removedIds, looseIds, t);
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

  machineRows(names, savedWorkspaces, allSpaces, allPanes, removedIds, looseIds, t) {
    const cols = (find(layout(), "sidebar")?.size?.px ?? 268) >= 380 ? 3 : 2;
    const rows = [];
    for (let i = 0; i < names.length; i += cols) {
      const cells = names.slice(i, i + cols)
        .map((m) => this.button(m, (m ?? null) === (this.picked ?? null), savedWorkspaces, allSpaces, allPanes, removedIds, looseIds, t));
      while (cells.length < cols) cells.push(div().flex_1().min_w(0));
      rows.push(h_flex().flex_none().gap(5).children(cells));
    }
    return rows;
  }

  folder(group, open, t) {
    const scope = wsScopeKey(group.machine, group.key);
    const on = group.spaces.some((space) => space.active) || selectedWorkspace(group.machine) === scope;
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
        openOverlay({
          mod: "arc-sidebar",
          kind: "popup",
          width: 248,
          height: 280,
          props: {
            mode: "space-menu",
            workspaceKey: group.key,
            workspace: group.workspace,
            machine: group.machine ?? null,
            path: group.path,
            label: group.label,
            customName: group.customName || "",
            spaceId: space?.id ?? null,
            spaceIds: group.spaces.map((s) => s.id),
          },
        });
      })
      .on_click((_e, cx) => this.openGroup(group, cx))
      .child(div().id(`arc-fold-${id}`).size(16).flex_none().flex().items_center().justify_center()
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => { cx.stop_propagation(); this.toggle(`f:${group.key}`, cx); })
        .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(11).text_color(t.dim)))
      .child(svg(`mods/workspace-chrome/${group.workspace ? "folder-plus" : "folder"}.svg`).size(14).flex_none().text_color(on ? t.foreground : t.dim))
      .child(div().flex_1().min_w(0).truncate().child(group.label))
      .when(Boolean(group.workspace), (el) => el.child(div().text_size(10).text_color(group.workspace?.status === "ready" ? t.dim : t.blocked)
        .child(`${group.workspace?.projects?.length ?? 0}${group.workspace?.status === "ready" ? "" : " !"}`)))
      .when(Boolean(status), (el) => el.child(div().size(6).rounded(3).flex_none().bg(t[status] ?? t.unknown)))
      .child(div().id(`arc-add-${id}`).size(18).flex_none().flex().items_center().justify_center().rounded(4).text_color(t.dim)
        .tooltip(`在${group.label}中新建终端`)
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => { cx.stop_propagation(); this.addTerminal(group); })
        .child(svg("mods/workspace-chrome/plus.svg").size(12)));
  }

  terminal(space, pane, t, loose = false) {
    const focus = focused();
    const on = pane.focused || (pane.terminal && focus?.terminal === pane.terminal);
    const label = termLabel(pane);
    return h_flex()
      .id(`arc-t-${eid(pane.pane || pane.terminal)}`)
      .h(26)
      .flex_none()
      .pl(loose ? 8 : 28)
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
      .on_click(() => this.openPane(space, pane, loose))
      .child(glyph(pane.program, 14, on ? t.foreground : t.dim))
      .child(div().flex_1().min_w(0).truncate().child(label))
      .when(Boolean(pane.status), (el) => el.child(div().size(6).rounded(3).flex_none().bg(t[pane.status] ?? t.unknown)));
  }

  looseSpace(space, t) {
    const on = space.active || focused()?.space === space.id;
    const label = space.name || "终端";
    return h_flex()
      .id(`arc-loose-${eid(space.id)}`)
      .h(26)
      .flex_none()
      .px(8)
      .gap(7)
      .items_center()
      .rounded(7)
      .cursor_pointer()
      .text_size(12.5)
      .text_color(on ? t.foreground : t.muted)
      .when(on, (el) => el.bg(t.raised))
      .hover((s) => s.bg(on ? t.raised : t.hover).text_color(t.foreground))
      .on_click(() => run("space.select", { id: space.id }))
      .child(svg("mods/workspace-chrome/terminal.svg").size(14).flex_none().text_color(on ? t.foreground : t.dim))
      .child(div().flex_1().min_w(0).truncate().child(label));
  }

  looseRows(spacesInMachine, allPanes, looseIds, t) {
    const rows = [];
    for (const space of spacesInMachine) {
      if (!looseIds.has(space.id)) continue;
      const tabs = new Map((space.tabs ?? []).map((tab) => [tab.id, tab]));
      const terms = allPanes.filter((pane) => tabs.has(pane.tab));
      terms.sort((a, b) => (tabs.get(a.tab)?.index ?? 0) - (tabs.get(b.tab)?.index ?? 0));
      if (!terms.length) rows.push(this.looseSpace(space, t));
      else for (const pane of terms) rows.push(this.terminal(space, pane, t, true));
    }
    return rows;
  }

  render() {
    if (this.mode === "multi-workspace") return this.multi.render();
    if (this.mode === "folder-picker") return this.renderFolderPicker();
    if (this.mode === "space-menu") return this.renderSpaceMenu();
    if (this.mode === "rename-space") return this.renderRenameSpace();

    const allSpaces = spaces();
    const allPanes = panes();
    const looseIds = syncLooseSpaces(allSpaces);
    const { workspaces: savedWorkspaces, removed: removedIds } = syncWorkspacesFromLive(allSpaces, allPanes, looseIds);

    this.followFocus(allSpaces, allPanes, looseIds, removedIds);
    const t = theme();
    const names = this.machineNames(savedWorkspaces);
    if (!names.some((m) => (m ?? null) === (this.picked ?? null))) this.picked = null;
    const collapsed = narrow();

    if (collapsed) {
      return v_flex().size_full().bg(t.chrome).pt(8).gap(6).items_center().children(
        names.map((m) => {
          const on = (m ?? null) === (this.picked ?? null);
          const remote = m != null;
          const { state, sub, dot } = this.machineMeta(m, savedWorkspaces, allSpaces, allPanes, removedIds, looseIds, t);
          return div().id(`arc-rail-${eid(m)}`).size(32).flex_none().relative().flex().items_center().justify_center()
            .rounded(9)
            .cursor_pointer()
            .text_color(on ? t.accent_foreground : t.dim)
            .when(on, (el) => el.bg(t.accent))
            .when(!on, (el) => el.hover((s) => s.bg(t.hover).text_color(t.foreground)))
            .tooltip(`${m ?? "本机"} · ${sub}`)
            .on_click((_e, cx) => this.pick(m, cx))
            .child(svg(`mods/workspace-chrome/${remote ? "server" : "monitor"}.svg`).size(16))
            .when(remote, (el) => el.child(
              div().absolute().bottom(1).right(1).size(10).rounded_full().bg(t.chrome).flex().items_center().justify_center()
                .child(this.statusDot(state, dot, 6))));
        }),
      );
    }

    const mine = allSpaces.filter((s) => (s.machine ?? null) === (this.picked ?? null));
    const layoutState = machines().find((m) => (m.name ?? null) === (this.picked ?? null))?.layout;
    const groups = groupsOf(this.picked, savedWorkspaces, mine, allPanes, removedIds, looseIds);
    const rows = this.looseRows(mine, allPanes, looseIds, t);
    for (const group of groups) {
      const open = !this.folded.has(`f:${group.key}`);
      rows.push(this.folder(group, open, t));
      if (open) for (const entry of group.entries) rows.push(this.terminal(entry.space, entry.pane, t));
    }
    if (!groups.length && !rows.length) {
      if (layoutState === "loading" || layoutState === "unavailable") {
        const note = layoutState === "loading" ? "加载中…" : "不可用";
        rows.push(div().id("arc-empty").h(28).px(8).flex_none().text_size(12).text_color(t.dim).child(note));
      } else {
        rows.push(h_flex().id("arc-empty-terminal").h(28).px(8).flex_none().gap(7).items_center().rounded(7)
          .text_size(12).text_color(t.dim).cursor_pointer()
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click(() => this.newTerminal())
          .child(svg("mods/workspace-chrome/plus.svg").size(12))
          .child("新建终端"));
        rows.push(h_flex().id("arc-empty-new").h(28).px(8).flex_none().gap(7).items_center().rounded(7)
          .text_size(12).text_color(t.dim).cursor_pointer()
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click(() => this.openNewWorkspace(this.picked))
          .child(svg("mods/workspace-chrome/folder-plus.svg").size(12))
          .child("新建工作区"));
      }
    }

    const iconButton = (id, icon, tip, action) =>
      div().id(id).size(22).flex_none().flex().items_center().justify_center().rounded(6).text_color(t.dim)
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip(tip)
        .on_click(action)
        .child(svg(`mods/workspace-chrome/${icon}.svg`).size(13));

    return v_flex().size_full().min_h(0).bg(t.chrome).text_size(13)
      .child(v_flex().flex_none().px(8).pt(10).gap(5).pb(8).children(this.machineRows(names, savedWorkspaces, allSpaces, allPanes, removedIds, looseIds, t)))
      .child(div().flex_none().h(1).mx(12).bg(t.border))
      .child(h_flex().flex_none().px(12).pt(7).pb(4).items_center().justify_between()
        .child(div().text_size(10).font_semibold().text_color(t.dim).child("工作区"))
        .child(h_flex().gap(2).items_center().children([
          iconButton("arc-new-terminal", "plus", `在${this.picked ?? "本机"}新建终端`, () => this.newTerminal()),
          iconButton("arc-new-space", "folder-plus", `在${this.picked ?? "本机"}添加工作区`, () => this.openNewWorkspace(this.picked)),
          iconButton("arc-new-multi", "git-branch", `在${this.picked ?? "本机"}新建多项目工作区`, () => openMultiWorkspace(this.picked)),
        ])))
      .child(v_flex().flex_1().min_h(0).px(8).pt(2).pb(10).gap(1).overflow_y_scrollbar().mode("always").children(rows));
  }
}
