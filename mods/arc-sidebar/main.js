// Machine buttons, then workspace folders and the terminals inside them.
// A terminal can also be created on its own, outside any workspace.
// Workspaces can be created, renamed, and kept independently of terminals.

import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Popover } from "gpui-base";
import {
  spaces,
  machines,
  knownAgents,
  panes,
  terminals,
  focused,
  run,
  openOverlay,
  closeOverlay,
  props,
  exec,
  hc,
  home,
  theme,
  shared,
  setShared,
  layout,
  nextCommand,
  checking,
  appHome,
  readTextFile,
  writeTextFile,
  notify,
  layoutOptions,
  window,
} from "herdr";
import { installForwardSettings } from "./port-forward-settings.js";
import { MultiWorkspace } from "./multi-workspace.js";
import { workspaceCommand } from "./workspace-commands.js";
import { antigravitySshTarget, openAntigravityProject, agentArguments, createWorkspaceClient, createGitClient, workspaceForSpace, workspaceContainsPath, worktreeCopy } from "./workspaces.js";
import { GIT_FETCH_INTERVAL, checkWorkspaceGit, syncWorktreeBases, updateWorkspaceGit } from "./git-sync.js";
import { normFolder } from "./folder-picker.js";
import { FolderPicker, rememberFolder } from "./picker-view.js";
import { BranchSelect, worktreeSwitch } from "./branch-select.js";
import { moveTo, orderBy } from "./order.js";
import { AgentMenu, openAgentMenu } from "./agent-menu.js";
import { busyNote, dialogButton, dialogFooter, dialogHeader, fieldBox } from "./dialog-kit.js";
import { campfireBuilder } from "./campfire.js";

const WORKSPACES_KEY = "arc.workspaces";
const REMOVED_SPACES_KEY = "arc.removedSpaces";
const SELECTED_WS_KEY = "arc.selectedWorkspace";
const SELECTED_BY_MACHINE_KEY = "arc.selectedWorkspaceByMachine";
const LOOSE_SPACES_KEY = "arc.looseSpaces";
const PENDING_LOOSE_KEY = "arc.pendingLooseTerminal";
const MACHINE_ORDER_KEY = "arc.machineOrder";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

const sidebarWidth = () => find(layout(), "sidebar")?.size?.px ?? 268;
const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;
const eid = (s) => String(s ?? "local").replace(/[^a-zA-Z0-9_-]/g, "_");

function hash(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return (h >>> 0).toString(36);
}

const uid = (s) => `${eid(s)}_${hash(String(s ?? ""))}`;

// A workspace folder's fold state. This computer's folders keep the plain key
// they always had; another machine's add the machine, since in the 全部 view
// two machines can have a folder at the same path.
const foldKey = (machine, key) => `f:${machine ? wsScopeKey(machine, key) : key}`;

// The list keeps three columns, measured from the sidebar's left edge: 14
// (16 wide) for a folder's fold box and the icon of a machine heading, a loose
// terminal or the machine menu; 36 for a folder's name, a workspace terminal's
// icon and the name of a heading, a loose terminal or the machine menu; 56 for
// the names of the terminals in folders. On the right, a folder's
// "+", a heading's chevron, a terminal's status dot and the buttons of the
// 「工作区」 row are centred on one line too. Rows sit in the list's 8 of
// padding and have 6 of their own, with 6 between their parts.
const lead = (el) => div().w(16).flex_none().flex().items_center().justify_center().child(el);
const trail = (el) => div().size(18).flex_none().flex().items_center().justify_center().child(el);
// The campfire under the list (campfire.js). The sidebar works its frames out
// in the background, one per timer tick (`buildFire`), and shows it once they
// are done. Three layers of dots, one per ink, each row its own text that
// Herdr steps through natively (`.frames`), so render never runs for it and it
// stops while not drawn. The layout option `campfire` (Settings > Look) turns it off.
const FIRE = { w: 104, h: 52, count: 24, ms: 150 };
let fireFrames = null;

function buildFire(cx, done) {
  const builder = campfireBuilder(FIRE);
  const tick = (cx) => {
    if (!builder.step()) return cx.timer.after(30, tick);
    fireFrames = builder.result();
    done(cx);
  };
  cx.timer.after(500, tick);
}

function campfire(t) {
  const layer = (tone, color) => v_flex().absolute().top(0).left(0).children(fireFrames[tone].map(({ lead, lines }) => {
    // 3.333 px JetBrains Mono at line height 0.6: a "▪" every 2 px, both ways.
    const line = div().h(2).flex_none().ml(lead * 2).whitespace_nowrap().font_family("JetBrains Mono")
      .text_size(10 / 3).line_height(0.6).text_color(color);
    return Array.isArray(lines) ? line.frames(lines, FIRE.ms) : line.child(lines);
  }));
  return h_flex().id("arc-campfire").flex_none().justify_center()
    .child(div().relative().flex_none().w(FIRE.w * 2).h(FIRE.h * 2)
      .child(layer("faint", t.border))
      .child(layer("mid", t.dim))
      .child(layer("dark", t.muted)));
}

// The tree's guide, a 1px line down the middle of the first column (under a
// folder's box); the caller gives its top and bottom.
const guide = (t) => div().absolute().left(13.5).w(1).bg(t.border);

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

// What a terminal row says: the name someone gave the pane, else the title the
// program set (unless it is just a path or the program's name), else the program.
// A program that sets no title leaves Herdr's stand-in, the terminal's address
// ("t2g", or "t7" for "ubuntu/t7"), which is not a name either.
function termLabel(p) {
  const given = String(p.name ?? "").trim();
  if (given) return given;
  const prog = p.program?.name;
  const live = String(p.title ?? "").trim();
  const pathLike = /^[~/]|^[A-Za-z]:\\/.test(live);
  const address = String(p.terminal ?? "");
  const isAddress = Boolean(address) && (live === address || live === address.split("/").pop());
  if (live && live !== prog && !pathLike && !isAddress) return live;
  return prog || p.mod || "终端";
}

// Terminals started through the MCP service or herdr-workspace carry
// `herdr.origin=agent` in their core; the sidebar marks them with a bot icon.
// A pane's terminal has no machine prefix, while a remote core terminal's
// address does, so matching adds the space's machine (or keeps a prefix the
// pane already has).
function agentTerminals() {
  try {
    return new Set(terminals()
      .filter((term) => term?.labels?.["herdr.origin"] === "agent" && typeof term.address === "string")
      .map((term) => term.address));
  } catch {
    return new Set();
  }
}

function agentTerminal(addresses, space, pane) {
  const id = pane?.terminal;
  if (!id || !addresses) return false;
  if (id.includes("/")) return addresses.has(id);
  const machine = space?.machine ?? null;
  return addresses.has(machine ? `${machine}/${id}` : id);
}

function agentMark(t, size = 11) {
  return svg("mods/arc-sidebar/icons/bot.svg").size(size).flex_none().text_color(t.dim).tooltip("由 Agent 创建");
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

// The machines in the order they were dragged into ("" is this computer).
// Ones never dragged keep their place after those.
function orderMachines(names) {
  return orderBy(names, shared(MACHINE_ORDER_KEY), (m) => m ?? "");
}

function moveMachine(names, from, to) {
  const list = names.map((m) => m ?? "");
  if (moveTo(list, list.indexOf(from ?? ""), list.indexOf(to ?? ""))) setShared(MACHINE_ORDER_KEY, list);
}

// A machine's workspaces show in the saved list's order, so a drag reorders it.
function moveWorkspace(machine, fromKey, toKey) {
  const list = readWorkspaces();
  const at = (key) => list.findIndex((w) => (w.machine ?? null) === (machine ?? null) && w.key === key);
  if (moveTo(list, at(fromKey), at(toKey))) writeWorkspaces(list);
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

// An existing multi-folder workspace opens its manager (or with `adding`, the
// window that adds folders to it); without one this is the "新建工作区" window on
// its "多个目录" side (projects: a task copy of another one).
function openMultiWorkspace(machine, workspace = null, projects = null, { adding = false } = {}) {
  if (!workspace) {
    openWorkspaceDialog(machine, { kind: "multi", projects });
    return;
  }
  // The manager is as tall as its folders need, so a short list does not leave
  // it half empty; adding folders needs room for the picker.
  const rows = Math.max(3, workspace.projects?.length ?? 0);
  openOverlay({
    mod: "arc-sidebar", kind: "dialog", modal: true, width: 640, height: adding ? 640 : Math.min(640, 252 + rows * 33),
    props: { mode: "multi-workspace", machine: machine ?? null, workspace, adding },
  });
}

// One window creates both kinds of workspace: one folder (or a new worktree of it),
// or several folders combined.
function openWorkspaceDialog(machine, { kind = "single", projects = null } = {}) {
  openOverlay({
    mod: "arc-sidebar", kind: "dialog", modal: true, width: 640, height: 720,
    props: { mode: "new-workspace", machine: machine ?? null, kind, projects },
  });
}

// Starts a terminal where the "新建终端" dropdown was opened, running `agent`
// ({ name, run }, from knownAgents()) when one was picked. `target` is a
// workspace folder ({ machine, key, path, customName, spaceId: one of its open
// spaces or null }), or without `key` a space of its own on `machine`. The
// dropdown is another copy of the mod, so this only touches shared state; the
// sidebar unfolds the folder when the new terminal takes focus. In a
// multi-folder workspace of links, Claude Code is also given the linked folders
// (agentArguments); another agent is refused there, with a notification.
function startTerminal(target, agent = null, reportError = false) {
  const machine = target?.machine ?? null;
  const multi = target?.key == null ? null
    : readWorkspaces().find((w) => w.kind === "multi" && (w.machine ?? null) === machine && w.key === target.key);
  if (agent && multi) {
    try {
      agent = { ...agent, run: agentArguments(agent, multi) };
    } catch (error) {
      if (reportError) throw error;
      notify({ title: `无法在${multi.name || "多项目工作区"}中启动 ${agent.name}`, body: String(error?.message ?? error), level: "warning" });
      return;
    }
  }
  if (target?.key == null) {
    const pending = shared(PENDING_LOOSE_KEY);
    if (!pending || (pending.machine ?? null) !== machine) {
      const known = spaces()
        .filter((s) => (s.machine ?? null) === machine)
        .map((s) => s.id);
      setShared(PENDING_LOOSE_KEY, { machine, known });
    }
    run("space.new", { machine: machine ?? "", ...(agent ? { tab: agent.name, argv: agent.run } : {}) });
    return;
  }
  selectWorkspace(machine, wsScopeKey(machine, target.key));
  const folder = target.path && target.path !== "~" ? { folder: target.path } : {};
  if (!target.spaceId || !spaces().some((s) => s.id === target.spaceId)) {
    const args = { machine: machine ?? "", ...folder };
    if (target.customName) args.name = target.customName;
    if (agent) Object.assign(args, { tab: agent.name, argv: agent.run });
    run("space.new", args);
    return;
  }
  run("tab.new", { space: target.spaceId, ...folder, ...(agent ? { name: agent.name, argv: agent.run } : {}) });
}

function multiStore() {
  return {
    save: saveMultiWorkspace,
    remove: (ws) => removeSavedWorkspace(ws.machine, ws.key),
    // The manager and the window that adds folders open each other, each at its own size.
    openAdding: (ws) => openMultiWorkspace(ws.machine, ws, null, { adding: true }),
    openManager: (ws) => openMultiWorkspace(ws.machine, ws),
    recents: (machine) => workspaceFolders(machine),
    // Terminals in the workspace, or with `project` only those inside that folder
    // (by its path in the workspace or the folder it stands for).
    hasTerminals: (ws, project = null) => spaces().some((space) => {
      if ((space.machine ?? null) !== (ws.machine ?? null)) return false;
      const inside = project
        ? (cwd) => [project.path, project.realPath].some((root) => root && workspaceContainsPath({ rootPath: root }, cwd))
        : (cwd) => workspaceContainsPath(ws, cwd);
      if (!project && workspaceForSpace(space, [ws], spaceFolder(space, panes()))) return true;
      const tabs = new Set((space.tabs ?? []).map((tab) => tab.id));
      return panes().some((pane) => tabs.has(pane.tab) && inside(pane.cwd));
    }),
  };
}

const workspaceOperate = createWorkspaceClient(exec);

// Real terminals inside the workspace directory that cleanup removes. An open
// space of the workspace alone is fine; a terminal in a link's source is too,
// since only the link is removed.
function workspaceTerminals(ws) {
  const machine = ws.machine ?? null;
  return panes().some((pane) => {
    if (!pane.cwd || !workspaceContainsPath(ws, pane.cwd)) return false;
    return spaces().some((item) => (item.machine ?? null) === machine && (item.tabs ?? []).some((tab) => tab.id === pane.tab));
  });
}

async function cliTerminal(ws, key) {
  if (ws.status !== "ready") throw new Error("请先修复或重试未就绪的工作区。");
  let agent = null;
  if (key) {
    const agents = await knownAgents({ on: ws.machine });
    agent = agents.find(a => a.installed && (a.key === key || a.name === key));
    if (!agent) throw new Error("找不到已安装的 Agent：" + key);
  }
  const space = spaces().find(s => workspaceForSpace(s, [ws], spaceFolder(s, panes())));
  startTerminal({ ...ws, customName: ws.name, spaceId: space?.id }, agent, true);
  return { id: ws.id, rootPath: ws.rootPath, agent: agent?.name ?? null };
}

async function checkFolder(folder, machine) {
  const script = [
    'target="$1"',
    'case "$target" in',
    '  ""|"~") target="$HOME" ;;',
    '  "~/"*) target="$HOME/${target#"~/"}" ;;',
    "esac",
    '[ -d "$target" ] || exit 2',
    'cd -- "$target" 2>/dev/null || exit 1',
    "pwd",
  ].join("\n");
  const result = await exec("sh", ["-c", script, "sh", String(folder)], { on: machine ?? null });
  if (result.code === 2) throw new Error("找不到文件夹：" + folder);
  if (result.code !== 0) throw new Error((result.stderr || "无法访问文件夹：" + folder).trim());
  const resolved = String(result.stdout ?? "").trim();
  return resolved || folder;
}

function openSpaceIdsFor(ws) {
  const allSpaces = spaces();
  const allPanes = panes();
  const machine = ws.machine ?? null;
  if (ws.kind === "multi") {
    return allSpaces.filter((space) => workspaceForSpace(space, [ws], spaceFolder(space, allPanes))).map((space) => space.id);
  }
  const loose = new Set(Array.isArray(shared(LOOSE_SPACES_KEY)) ? shared(LOOSE_SPACES_KEY) : []);
  const removed = new Set(Array.isArray(shared(REMOVED_SPACES_KEY)) ? shared(REMOVED_SPACES_KEY) : []);
  return allSpaces
    .filter((space) => (space.machine ?? null) === machine && !loose.has(space.id) && !removed.has(space.id))
    .filter((space) => normFolder(space.machine, spaceFolder(space, allPanes)) === ws.key)
    .map((space) => space.id);
}

async function listKnownAgents(machine) {
  const list = await knownAgents({ on: machine ?? null });
  const installed = list
    .filter((a) => a.installed && Array.isArray(a.run) && a.run.length > 0)
    .map(({ key, name, icon, tint, run }) => ({ key, name, icon, tint, run }));
  setShared("arc.agents", { ...(shared("arc.agents") ?? {}), [machine ?? ""]: installed });
  return list;
}

async function handleWorkspaceCommand(id) {
  const dir = appHome() + "/data/arc-cli/" + id;
  const input = await readTextFile(dir + "/request");
  if (!input) return;
  // Multiple sidebar copies can receive a command. Exactly one claims it.
  try { await writeTextFile(dir + "/started", "1", null); } catch { return; }
  let reply;
  try {
    const git = createGitClient(exec, home() || "");
    const value = await workspaceCommand(JSON.parse(input), {
      list: readWorkspaces,
      store: multiStore(),
      operate: workspaceOperate,
      terminal: cliTerminal,
      git,
      agents: listKnownAgents,
      spacesFor: openSpaceIdsFor,
      checkFolder,
      addSingle: (machine, folderPath, customName, select = false, origin = "") => addOrUpdateWorkspace(machine, folderPath, customName, select, origin),
      renameSingle: (ws, newName, spaceIds) => {
        const saved = addOrUpdateWorkspace(ws.machine, ws.path, newName, false);
        for (const spaceId of spaceIds) run("space.rename", { id: spaceId, name: newName });
        return saved;
      },
      removeSingle: (ws, spaceIds) => removeSavedWorkspace(ws.machine, ws.key, spaceIds),
      closeSpaces: (spaceIds) => {
        for (const spaceId of spaceIds) run("space.close", { id: spaceId, confirmed: true });
      },
    });
    reply = { value };
  } catch (error) {
    reply = { error: String(error.message ?? error) };
  }
  await writeTextFile(dir + "/result", JSON.stringify(reply), null);
}

function addOrUpdateWorkspace(machine, rawPath, customName, select = true, origin = "") {
  const normMachine = machine ? String(machine) : null;
  const path = String(rawPath ?? "").trim() || "~";
  const key = normFolder(normMachine, path);
  const list = readWorkspaces();
  const existing = list.find((w) => (w.machine ?? null) === normMachine && w.key === key);
  let saved;
  if (existing) {
    if (path && (!existing.path || existing.path === "~")) existing.path = path;
    if (customName !== undefined) existing.name = String(customName).trim();
    saved = existing;
  } else {
    saved = {
      key,
      machine: normMachine,
      path,
      name: customName ? String(customName).trim() : "",
      ...(origin ? { origin } : {}),
    };
    list.push(saved);
  }
  writeWorkspaces(list);
  if (select) selectWorkspace(normMachine, wsScopeKey(normMachine, key));
  return { ...saved };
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
  const ensure = (m, path, customName = "", workspace = null, origin = "") => {
    const key = workspace?.key ?? normFolder(m, path);
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        path: path || "~",
        machine: m ?? null,
        customName: customName || "",
        workspace,
        origin: origin || workspace?.origin || "",
        spaces: [],
        entries: [],
      };
      groups.set(key, group);
    } else {
      if (path && path !== "~" && (!group.path || group.path === "~")) group.path = path;
      if (customName && !group.customName) group.customName = customName;
      if (!group.origin && (origin || workspace?.origin)) group.origin = origin || workspace.origin;
    }
    return group;
  };

  for (const ws of savedWorkspaces) {
    if ((ws.machine ?? null) !== (machine ?? null)) continue;
    ensure(machine, ws.path, ws.name, ws.kind === "multi" ? ws : null, ws.origin);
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

// Folders that are workspaces already on a machine, newest first.
function workspaceFolders(machine) {
  return readWorkspaces()
    .filter((w) => (w.machine ?? null) === (machine ?? null) && w.kind !== "multi" && w.path && w.path !== "~")
    .map((w) => w.path)
    .reverse();
}

async function gitCheckoutKind(folder, on) {
  if (!folder || folder === "~") return null;
  const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: folder, on }).catch(() => null);
  const common = await exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: folder, on }).catch(() => null);
  if (!top || !common || top.code !== 0 || common.code !== 0) return null;
  return common.stdout.trim() === `${top.stdout.trim()}/.git` ? "main" : "linked";
}

function workspaceFromGroup(group) {
  return group.workspace?.kind === "multi"
    ? { ...group.workspace, machine: group.machine ?? group.workspace.machine ?? null }
    : { kind: "single", name: group.label ?? "", machine: group.machine ?? null, path: group.path };
}

// One notification for however many repositories an update touched. A
// repository whose local changes were saved or dropped says so; a failure
// says why, and a conflict restoring a stash points at git stash.
function gitUpdateNotice(name, results) {
  const label = (repo) => repo.alias || "仓库";
  const updated = results.filter((repo) => repo.state === "updated");
  const skipped = results.filter((repo) => repo.state === "skipped");
  const failed = results.filter((repo) => repo.state === "failed");
  const lines = [
    ...updated.map((repo) => {
      const rebased = repo.strategy === "rebase";
      const reset = repo.strategy === "reset";
      const how = reset ? "重置到远端" : "变基到远端";
      const dirtyNote = repo.dirtyAction === "stash"
        ? (rebased || reset ? `已${how}并恢复本地改动` : "已贮藏并恢复本地改动")
        : repo.dirtyAction === "discard"
          ? (rebased || reset ? `已${how}并丢弃本地改动` : "已丢弃本地改动")
          : (rebased || reset ? `已${how}` : "");
      const note = repo.message || dirtyNote;
      return `已更新 ${label(repo)}${note ? `（${note}）` : ""}`;
    }),
    ...skipped.map((repo) => `${label(repo)}：${repo.message}`),
    ...failed.map((repo) => `${label(repo)}：${repo.message}`),
  ];
  if (!lines.length) lines.push("远端没有新的提交。");
  return {
    title: failed.length ? "更新未全部完成" : !updated.length && skipped.length ? "部分项目未更新" : skipped.length ? "已更新部分项目" : updated.length ? "已更新" : "已是最新",
    body: [name, ...lines].filter(Boolean).join("\n"),
    level: failed.length || skipped.length ? "warning" : updated.length ? "success" : "info",
  };
}

// The notice for a worktree's base branch, kept up to date by the periodic
// scan. A conflict or a failure names the repository and says the worktree
// was left as it was.
function baseSyncNotice(name, results) {
  const label = (repo) => repo.alias || "仓库";
  const updated = results.filter((repo) => repo.state === "updated");
  const skipped = results.filter((repo) => repo.state === "skipped" || repo.state === "conflict");
  const failed = results.filter((repo) => repo.state === "failed");
  const incoming = (repo) => repo.merged ?? repo.behind;
  const lines = [
    ...updated.map((repo) => repo.strategy === "fast-forward"
      ? `${label(repo)}：已快进到 ${repo.base}（${incoming(repo)} 个新提交）`
      : `${label(repo)}：已把 ${repo.base} 的 ${incoming(repo)} 个新提交变基进来`),
    ...skipped.map((repo) => `${label(repo)}：${repo.message}`),
    ...failed.map((repo) => `${label(repo)}：${repo.message}`),
  ];
  return {
    title: failed.length ? "自动同步基准分支失败"
      : skipped.length ? "自动同步基准分支已跳过"
        : "已自动同步基准分支",
    body: [name, ...lines].filter(Boolean).join("\n"),
    level: failed.length ? "error" : skipped.length ? "warning" : "success",
  };
}

export default class ArcSidebar extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.mode = p.mode ?? "sidebar";
    // Both ways of creating a workspace use the one "新建工作区" window.
    if (this.mode === "new-workspace") {
      this.initNewWorkspace(p, cx, p.kind === "multi" ? "multi" : "single");
      return;
    }

    if (this.mode === "multi-workspace") {
      this.multi = new MultiWorkspace(p, cx, multiStore());
      return;
    }

    if (this.mode === "space-menu") {
      this.initSpaceMenu(p, cx);
      return;
    }
    if (this.mode === "new-terminal") {
      this.agentMenu = new AgentMenu(p, cx, startTerminal);
      return;
    }
    if (this.mode === "rename-space") {
      this.initRenameSpace(p, cx);
      return;
    }
    if (this.mode === "remove-workspace") {
      this.removing = false;
      this.removeError = "";
      this.handle = cx.focus_handle();
      this.handle.focus();
      return;
    }
    if (this.mode === "git-update") {
      this.initGitUpdate(p, cx);
      return;
    }

    this.picked = null;
    // The 全部 view, the default: every machine's workspaces under its own
    // heading. `picked` still follows focus meanwhile, for the commands that
    // act on one machine. The machine menu switches to one machine and back.
    this.all = localStorage.getItem("arc.machineView") !== "one";
    this.machineMenuOpen = false;
    this.hoverHead = null; // the machine heading under the pointer ("" is this computer)
    this.seenFocus = undefined;
    this.seenTerm = undefined;
    // Set when focus clears because a terminal or space closed, before the next space is chosen.
    this.pendingClose = false;
    this.folded = new Set(JSON.parse(localStorage.getItem("arc.folded") ?? "[]"));
    // Remote Git status by workspace scope (wsScopeKey). A check runs after
    // startup and then every GIT_FETCH_INTERVAL; the folder row shows a mark
    // while a repository is behind its upstream. `gitSeq` drops the results of
    // a check that an update has overtaken.
    this.gitStatus = new Map();
    this.gitUpdating = new Set();
    this.gitSeq = new Map();
    this.gitScanning = false;
    this.gitScanPending = false;
    this.gitScannedAt = 0;
    // Per workspace, which head and base commit a base-branch merge already
    // failed on: the scan then neither retries it nor repeats the notice.
    this.gitBaseAttempts = new Map();
    // `herdr-app check` renders once and reloads; a command loop would be left waiting.
    if (checking()) return;
    if (!fireFrames) buildFire(cx, (cx) => cx.notify());
    cx.timer.after(4000, (cx) => this.scanGit(cx));
    cx.timer.every(30 * 1000, (cx) => {
      if (Date.now() - this.gitScannedAt >= GIT_FETCH_INTERVAL) this.scanGit(cx);
    });
    cx.spawn(async () => {
      try {
        await installForwardSettings(appHome(), readTextFile, writeTextFile);
      } catch (error) {
        notify({ title: "无法加载端口转发设置", body: String(error.message ?? error), level: "error" });
      }
    });
    if (typeof nextCommand === "function") cx.spawn(async () => {
      for (;;) {
        const command = await nextCommand();
        if (/^workspace-cli-[0-9a-f-]{36}$/.test(command)) {
          await handleWorkspaceCommand(command.slice("workspace-cli-".length)).catch(error =>
            notify({ title: "工作区命令行通信失败", body: String(error.message ?? error), level: "error" }));
          cx.notify();
        } else if (command === "multi-workspace") openMultiWorkspace(this.picked);
        else if (command === "new-workspace") openWorkspaceDialog(this.picked);
        else if (command === "new-terminal") this.newTerminal();
        else if (command === "git-updated") this.scanGit(cx);
      }
    });
  }

  // ---- New Workspace Dialog: one folder, or several ---------------------

  initNewWorkspace(p, cx, kind) {
    this.cx = cx;
    this.kind = kind;
    this.multi = null;
    this.initFolderPicker(p, cx);
    if (kind === "multi") this.setKind("multi");
  }

  // The "多个目录" side is the multi-folder form, made the first time it shows.
  setKind(kind) {
    if (this.creating || this.multi?.busy) return;
    this.kind = kind === "multi" ? "multi" : "single";
    if (this.kind === "multi") {
      const p = props() ?? {};
      if (!this.multi) {
        this.multi = new MultiWorkspace(
          { machine: this.pickerMachine, overlay: p.overlay, projects: p.projects ?? undefined, embedded: true },
          this.cx,
          multiStore(),
        );
      }
      this.multi.focus();
    } else {
      this.picker.focus();
    }
    this.cx.notify();
  }

  renderNewWorkspace() {
    const t = theme();
    const created = this.kind === "multi" && Boolean(this.multi?.workspace);
    const busy = this.creating || Boolean(this.multi?.busy);
    const segment = (kind, label, tip) => {
      const on = this.kind === kind;
      return h_flex().id(`arc-nw-${kind}`).h(24).px(10).items_center().rounded(4)
        .text_size(12).text_color(on ? t.foreground : t.muted)
        .tooltip(tip)
        .when(on, (el) => el.bg(t.raised).font_medium())
        .when(!on && !busy, (el) => el.cursor_pointer().hover((s) => s.text_color(t.foreground))
          .on_click(() => this.setKind(kind)))
        .when(!on && busy, (el) => el.opacity(0.5))
        .child(label);
    };
    return v_flex()
      .id("arc-new-workspace")
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        // An open branch dropdown takes ↑↓ and Escape before the window does.
        if (this.kind === "multi" ? this.multi?.selectKey(e, cx) : this.baseSelect.key(e, cx)) {
          cx.stop_propagation();
          return;
        }
        if (e.key === "escape") {
          cx.stop_propagation();
          if (!busy) closeOverlay(props()?.overlay);
          return;
        }
        // The "多个目录" side takes its keys itself (multi-workspace.js).
        if (this.kind !== "multi") this.picker.key(e, cx);
      })
      .size_full()
      .min_h(0)
      .bg(t.popover)
      .text_color(t.foreground)
      .text_size(13)
      .child(dialogHeader({
        icon: created ? "mods/workspace-chrome/layers.svg" : "mods/workspace-chrome/folder-plus.svg",
        title: created ? (this.multi.adding ? "添加文件夹" : "多项目工作区") : "新建工作区",
        machine: this.pickerMachine,
        extra: created ? null : h_flex().p(2).gap(2).items_center().rounded(5).bg(t.surface).border_1().border_color(t.border)
          .child(segment("single", "单个目录", "一个文件夹，或从它新建的 worktree"))
          .child(segment("multi", "多个目录", "把几个项目放进一个工作区：链接原目录，或各建一个 worktree")),
      }))
      .child(v_flex().flex_1().min_h(0)
        .child(this.kind === "multi" ? this.multi.render() : this.renderFolderPicker()));
  }

  // ---- One folder: a workspace, or a new worktree of it -----------------
  // The folder picker (picker-view.js) lists the folders; Enter or "添加工作区"
  // takes the highlighted one.

  initFolderPicker(p, cx) {
    this.pickerMachine = p.machine ?? null;
    this.dirError = "";
    this.nameText = "";

    this.nameInput = InputState.new({ value: "", placeholder: "工作区名称（可选，默认用文件夹名）" });
    this.nameInput.on("change", (_e, cx) => {
      this.nameText = this.nameInput.value();
      cx.notify();
    });
    this.nameInput.on("submit", (_e, cx) => this.addFolder(this.picker.selectedRow(), cx));
    this.nameFocused = false;
    this.nameInput.on("focus", (_e, cx) => { this.nameFocused = true; cx.notify(); });
    this.nameInput.on("blur", (_e, cx) => { this.nameFocused = false; cx.notify(); });

    this.worktreeMode = false;
    this.creating = false;
    this.gitClient = createGitClient(exec, this.pickerMachine ? "" : (home() || ""));
    // undefined: not looked at yet; null: not a Git repository.
    this.gitInfo = undefined;
    this.gitTarget = "";
    this.gitFolder = "";
    this.gitDefaultBase = "";
    this.gitError = "";
    this.gitLoading = false;
    this.wtBranch = InputState.new({ value: "", placeholder: "新分支名" });
    this.wtBranch.on("change", (_e, cx) => cx.notify());
    this.wtBranch.on("submit", (_e, cx) => this.addFolder(this.picker.selectedRow(), cx));
    // The branch the worktree starts from; follows the repository's default until picked.
    this.wtBase = "";
    this.baseSelect = new BranchSelect(cx, {
      id: "fp-base",
      repos: () => (this.gitInfo ? [this.gitInfo] : []),
      value: () => this.wtBase,
      defaultName: () => this.gitDefaultBase,
      loading: () => this.gitLoading,
      onPick: (name, cx) => {
        this.wtBase = name;
        cx.notify();
      },
    });

    this.picker = new FolderPicker(cx, {
      machine: this.pickerMachine,
      recents: () => workspaceFolders(this.pickerMachine),
      showAdded: true,
      onPick: (row, _event, cx) => this.addFolder(row, cx),
      onHighlight: (_row, cx) => this.scheduleGit(cx),
    });

    this.handle = cx.focus_handle();
    // The overlay may not take the keyboard yet; ask again once it shows.
    const focusField = () => (this.kind === "multi" ? this.multi : this.picker)?.focus();
    focusField();
    cx.timer.after(400, focusField);
  }

  addFolder(row, cx) {
    if (this.creating) return;
    if (row) {
      this.confirmPicker(row.path, cx);
      return;
    }
    const typed = this.picker.text.trim();
    if (!typed) return;
    cx.spawn(async (cx) => {
      try {
        const folder = await this.picker.resolveTyped();
        if (folder) this.confirmPicker(folder.path, cx);
      } catch {
        this.dirError = `找不到文件夹 ${typed}`;
        cx.notify();
      }
    });
  }

  // In worktree mode, reads the highlighted folder's repository once the
  // highlight has stayed on it for a moment.
  scheduleGit(cx) {
    if (!this.worktreeMode) return;
    const target = this.picker.selectedRow()?.path ?? "";
    if (target === this.gitTarget) return;
    this.gitTarget = target;
    this.gitInfo = undefined;
    this.gitError = "";
    this.gitLoading = Boolean(target);
    if (!target) return;
    cx.timer.after(200, (cx) => {
      if (this.gitTarget !== target) return;
      cx.spawn(async (cx) => this.loadPickerGit(cx, target));
    });
  }

  async loadPickerGit(cx, target) {
    try {
      const info = await this.gitClient.inspectRepo(target, this.pickerMachine);
      if (target !== this.gitTarget) return;
      this.gitFolder = target;
      this.gitInfo = info;
      const previousDefault = this.gitDefaultBase;
      this.gitDefaultBase = info?.defaultBase ?? "";
      if (info) {
        // A branch picked in another repository may not be in this one.
        const known = info.refs.some((ref) => ref.name === this.wtBase);
        if (!this.wtBase || this.wtBase === previousDefault || !known) this.wtBase = info.defaultBase;
      } else {
        this.wtBase = "";
      }
    } catch (error) {
      if (target === this.gitTarget) {
        this.gitFolder = target;
        this.gitInfo = null;
        this.gitDefaultBase = "";
        this.gitError = String(error?.message ?? error);
      }
    } finally {
      if (target === this.gitTarget) {
        this.gitLoading = false;
        cx.notify();
      }
    }
  }

  setWorktreeMode(on, cx) {
    if (this.worktreeMode === on || this.creating) return;
    this.worktreeMode = on;
    this.baseSelect.close(cx);
    this.gitError = "";
    this.dirError = "";
    if (on) {
      this.wtBranch.set_value("");
      this.wtBase = "";
      this.gitTarget = "";
      this.gitDefaultBase = "";
      this.scheduleGit(cx);
    }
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
        base: this.wtBase || info?.defaultBase || "",
        on: this.pickerMachine,
      });
      rememberFolder(this.pickerMachine, folder);
      addOrUpdateWorkspace(this.pickerMachine, worktree.path, this.nameText.trim());
      closeOverlay(props()?.overlay);
    } catch (error) {
      this.dirError = String(error?.message ?? error);
    } finally {
      this.creating = false;
      cx.notify();
    }
  }

  confirmPicker(folderPath, cx) {
    const clean = String(folderPath ?? "").trim();
    if (!clean || this.creating) return;
    if (this.worktreeMode) {
      cx.spawn(async (cx) => this.createWorktreeWorkspace(clean, cx));
      return;
    }
    rememberFolder(this.pickerMachine, clean);
    addOrUpdateWorkspace(this.pickerMachine, clean, this.nameText.trim());
    closeOverlay(props()?.overlay);
  }

  renderFolderPicker() {
    const t = theme();
    const selected = this.picker.selectedRow();
    const busy = this.creating;
    const canAdd = !busy && Boolean(selected || this.picker.text.trim()) && !(this.worktreeMode && this.gitInfo === null);

    // Where the worktree comes from, in the footer's left part.
    const gitLine = () => {
      if (this.gitLoading) return busyNote("正在读取 Git 信息…");
      const note = (text, color) => div().min_w(0).truncate().text_size(11.5).text_color(color).child(text);
      if (this.gitError) return note(this.gitError, t.blocked);
      if (this.gitInfo === null) return note("所选文件夹不是 Git 仓库，无法新建 worktree。", t.blocked);
      if (!this.gitInfo) return note("在列表里选择一个 Git 仓库。", t.dim);
      return note(`从 ${this.gitInfo.name} 新建（当前分支 ${this.gitInfo.current ?? "detached"}），放在 ~/.herdr/worktrees`, t.dim);
    };

    // The "新建工作区" window draws the title, the machine and Esc above this.
    return v_flex()
      .id("arc-folder-picker")
      .size_full()
      .min_h(0)
      .bg(t.popover)
      .text_color(t.foreground)
      .text_size(13)
      .child(
        v_flex()
          .flex_1()
          .min_h(0)
          .p(16)
          .gap(10)
          // The name and the worktree switch first, as on the "多个目录" side; the branch under them.
          .child(
            h_flex()
              .flex_none()
              .gap(8)
              .items_center()
              .child(fieldBox(this.nameInput, { focused: this.nameFocused }).flex_1().min_w(0))
              .child(worktreeSwitch("fp-worktree", this.worktreeMode, (on, cx) => this.setWorktreeMode(on, cx), {
                disabled: busy,
                tip: "开启后从所选 Git 仓库新建一个 worktree，放在 ~/.herdr/worktrees；关闭时直接用所选文件夹",
              })),
          )
          .when(this.worktreeMode, (el) =>
            el.child(
              h_flex()
                .flex_none()
                .gap(8)
                .items_center()
                .child(fieldBox(this.wtBranch, { icon: "mods/workspace-chrome/git-branch.svg" }).flex_1().min_w(0))
                // Up here the branch list opens downward.
                .child(h_flex().flex_none().w(220).child(this.baseSelect.render(220, "top_right"))),
            ),
          )
          .child(this.picker.renderSearch())
          .child(this.picker.renderList())
          .when(Boolean(this.dirError), (el) =>
            el.child(div().flex_none().px(2).text_size(12).text_color(t.blocked).child(this.dirError)),
          ),
      )
      .child(dialogFooter([this.worktreeMode ? gitLine() : null], [
        dialogButton("fp-cancel", "取消", () => closeOverlay(props()?.overlay)),
        dialogButton("fp-confirm", busy ? "正在创建…" : this.worktreeMode ? "新建 worktree" : "添加工作区",
          (_e, cx) => this.addFolder(this.picker.selectedRow(), cx), { primary: true, disabled: !canAdd }),
      ]));
  }

  // ---- Workspace Context Menu Popup -------------------------------------

  initSpaceMenu(p, cx) {
    this.at = 0;
    this.gitKind = null;
    this.hasAntigravity = false;
    if (!checking() && p.path && p.path !== "~") {
      cx.spawn(async (cx) => {
        try {
          if (p.machine) {
            const list = await hc(["machine", "ls", "--json"]);
            if (list.code !== 0) return;
            this.sshTarget = antigravitySshTarget(JSON.parse(list.stdout).machines, p.machine);
            if (!this.sshTarget) return;
          }
          this.hasAntigravity = await workspaceOperate("antigravity-installed", { ssh: Boolean(p.machine) });
        } catch {
          this.hasAntigravity = false;
        }
        cx.notify();
      });
    }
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
    if (this.hasAntigravity) items.push([p.machine ? "用 Antigravity 通过 SSH 打开" : "用 Antigravity 打开", "monitor", "open-antigravity"]);
    if (p.workspace?.kind === "multi") {
      items.push(["管理项目", "folder", "manage-projects"]);
      items.push(["新建工作树", "git-branch", "multi-worktrees"]);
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
    items.push([p.workspace?.kind === "multi" ? "删除工作区" : "移除工作区", "x", "remove-workspace"]);
    return items;
  }

  runSpaceMenuItem(action, cx) {
    const p = props() ?? {};
    const spaceIds = Array.isArray(p.spaceIds) ? p.spaceIds : p.spaceId ? [p.spaceId] : [];
    if (action === "open-antigravity") {
      if (this.openingAntigravity) return;
      this.openingAntigravity = true;
      cx.spawn(async () => {
        try {
          const project = await openAntigravityProject(workspaceOperate, p.path, p.machine, this.sshTarget);
          if (p.machine) notify({ title: "已请求打开 Antigravity SSH 窗口", body: `请在 ${this.sshTarget} 的项目列表中选择「${project.name}」。` });
        } catch (error) {
          notify({ title: "无法打开 Antigravity 项目", body: String(error.message ?? error), level: "error" });
        } finally {
          closeOverlay(p.overlay);
        }
      });
      return;
    }
    closeOverlay(p.overlay);

    if (action === "new-terminal") {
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
      openMultiWorkspace(p.machine, null, worktreeCopy(p.workspace));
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
      const workspace = p.workspace?.kind === "multi" ? p.workspace : null;
      openOverlay({
        mod: "arc-sidebar",
        kind: "dialog",
        modal: true,
        width: 460,
        height: workspace ? 320 : 248,
        props: {
          mode: "remove-workspace",
          machine: p.machine ?? null,
          workspaceKey: p.workspaceKey ?? normFolder(p.machine, p.path),
          workspace,
          path: p.path,
          label: p.customName || workspace?.name || p.label || p.path || "",
          spaceIds,
        },
      });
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
        else if (e.key === "enter") this.runSpaceMenuItem(list[this.at]?.[2], cx);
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
                .rounded(4)
                .items_center()
                .justify_between()
                .text_color(action === "remove-workspace" ? t.blocked : t.foreground)
                .when(i === this.at, (el) => el.bg(t.selected))
                .hover((s) => s.bg(t.hover))
                .on_click((_e, cx) => this.runSpaceMenuItem(action, cx))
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
        .rounded(4)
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
          .child(div().flex_1().text_size(15).font_medium().child("重命名工作区"))
          .child(div().text_size(11).text_color(t.dim).child("Esc")),
      )
      .child(div().pt(14).pb(6).text_size(11.5).text_color(t.dim).child("名称（留空则使用文件夹名）"))
      .child(
        Input.new(this.renameInput)
          .h(36)
          .px(10)
          .rounded(4)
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

  // ---- Workspace Removal Dialog -----------------------------------------

  async removeWorkspace(cx) {
    const p = props() ?? {};
    if (this.removing) return;
    const workspace = p.workspace?.kind === "multi" ? p.workspace : null;
    const machine = p.machine ?? workspace?.machine ?? null;
    this.removing = true;
    this.removeError = "";
    cx.notify();
    try {
      if (workspace) {
        if (workspaceTerminals(workspace)) throw new Error("工作区中还有打开的终端，请先关闭后再删除。");
        await workspaceOperate("cleanup", workspace, machine);
      }
      removeSavedWorkspace(machine, p.workspaceKey ?? workspace?.key, Array.isArray(p.spaceIds) ? p.spaceIds : []);
      closeOverlay(p.overlay);
      if (workspace) notify({ title: "已删除工作区", body: workspace.rootPath ?? "", level: "success" });
    } catch (error) {
      this.removeError = String(error?.message ?? error);
    } finally {
      this.removing = false;
      cx.notify();
    }
  }

  renderRemoveWorkspace() {
    const t = theme();
    const p = props() ?? {};
    const workspace = p.workspace?.kind === "multi" ? p.workspace : null;
    const name = workspace?.name || p.label || p.path || "工作区";
    const location = workspace?.rootPath || p.path || "";
    const removing = this.removing;
    const note = removing ? busyNote(workspace ? "正在清理磁盘…" : "正在移除…") : null;
    return v_flex()
      .id("arc-remove-workspace")
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key !== "escape") return;
        cx.stop_propagation();
        if (!removing) closeOverlay(p.overlay);
      })
      .size_full()
      .min_h(0)
      .bg(t.popover)
      .text_color(t.foreground)
      .child(dialogHeader({
        icon: "mods/arc-sidebar/icons/trash-2.svg",
        title: workspace ? "删除工作区" : "移除工作区",
        machine: p.machine ?? null,
      }))
      .child(
        v_flex().flex_1().min_h(0).p(16).gap(10).overflow_y_scroll()
          .child(div().text_size(13).child(workspace
            ? `将删除「${name}」及其磁盘上的目录。`
            : `将从侧边栏移除「${name}」。`))
          .child(div().min_w(0).truncate().tooltip(location)
            .px(9).py(7).rounded(4).bg(t.background).border_1().border_color(t.border)
            .text_size(11.5).text_color(t.muted).child(location))
          .child(div().text_size(12).text_color(t.muted).child(workspace
            ? "软链接只删除链接，Git 工作树会被移除，分支保留，链接指向的源目录不受影响。有未提交或未跟踪的文件、额外文件或打开的终端时会中止。"
            : "磁盘上的文件夹不会被删除，其中打开的终端会关闭。"))
          .when(Boolean(this.removeError), (el) => el.child(h_flex().flex_none().gap(6).items_center().text_size(12).text_color(t.blocked)
            .child(svg("mods/arc-sidebar/icons/circle-alert.svg").size(13).flex_none())
            .child(div().flex_1().min_w(0).child(this.removeError)))),
      )
      .child(dialogFooter([note], [
        dialogButton("arc-rm-cancel", "取消", () => closeOverlay(p.overlay), { disabled: removing }),
        dialogButton("arc-rm-confirm", workspace ? "删除工作区" : "移除", (_e, cx) => this.removeWorkspace(cx),
          { danger: true, disabled: removing }),
      ]));
  }

  // ---- Git Update Confirmation ------------------------------------------

  initGitUpdate(p, cx) {
    this.gitBusy = false;
    this.gitError = "";
    this.gitDirtyChoice = "stash";
    this.gitDivergedChoice = "rebase";
    this.handle = cx.focus_handle();
    this.handle.focus();
  }

  gitUpdate(cx) {
    const p = props() ?? {};
    if (this.gitBusy) return;
    this.gitBusy = true;
    this.gitError = "";
    const dirty = Array.isArray(p.dirty) && p.dirty.length ? this.gitDirtyChoice : "skip";
    const diverged = Array.isArray(p.diverged) && p.diverged.length ? this.gitDivergedChoice : "skip";
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const { results } = await updateWorkspaceGit(exec, p.workspace ?? {}, { dirty, diverged });
        notify(gitUpdateNotice(p.workspace?.name || "工作区", results));
        run("arc-sidebar.git-updated");
        closeOverlay(p.overlay);
      } catch (error) {
        this.gitError = String(error?.message ?? error);
      } finally {
        this.gitBusy = false;
        cx.notify();
      }
    });
  }

  renderGitUpdate() {
    const t = theme();
    const p = props() ?? {};
    const workspace = p.workspace ?? {};
    const dirty = Array.isArray(p.dirty) ? p.dirty : [];
    const diverged = Array.isArray(p.diverged) ? p.diverged : [];
    const hasDirty = dirty.length > 0;
    const hasDiverged = diverged.length > 0;
    const busy = this.gitBusy;
    const name = workspace.name || "工作区";

    const heading = (text) => div().flex_none().text_size(11).font_medium().text_color(t.dim).child(text);
    const repoList = (prefix, repos, detail) => v_flex().flex_none().rounded(5).border_1().border_color(t.border).bg(t.background)
      .children(repos.map((repo, i) => h_flex().id(`${prefix}-${i}`).h(30).px(9).gap(8).items_center()
        .when(i > 0, (el) => el.border_t_1().border_color(t.border))
        .child(svg("mods/arc-sidebar/icons/circle-alert.svg").size(12).flex_none().text_color(t.working))
        .child(div().flex_1().min_w(0).truncate().child(repo.alias || "仓库"))
        .child(div().flex_none().text_size(11.5).text_color(t.dim).child(detail(repo)))));
    const choice = (id, label, detail, selected, pick, danger = false) => h_flex()
      .id(id).flex_none().min_h(38).px(8).py(6).gap(8).items_center().rounded(4).cursor_pointer()
      .when(selected, (el) => el.bg(t.selected))
      .when(!selected, (el) => el.hover((s) => s.bg(t.hover)))
      .on_click(pick)
      .child(div().size(14).flex_none().rounded(3).border_1().border_color(selected ? t.accent : t.input)
        .flex().items_center().justify_center()
        .when(selected, (el) => el.child(svg("mods/workspace-chrome/check.svg").size(10).text_color(t.accent))))
      .child(v_flex().flex_1().min_w(0).gap(1)
        .child(div().text_size(12.5).text_color(danger ? t.blocked : t.foreground).child(label))
        .child(div().text_size(11).text_color(t.dim).child(detail)));

    const children = [
      div().text_size(13).child(hasDirty && hasDiverged
        ? `「${name}」有本地修改和分叉的项目，更新前请选择处理方式。`
        : hasDiverged
          ? `「${name}」有 ${diverged.length} 个项目与远端分叉，请选择变基还是重置。`
          : `「${name}」有 ${dirty.length} 个项目存在本地修改，更新前请选择处理方式。`),
    ];
    if (hasDiverged) {
      children.push(heading(`分叉项目 · ${diverged.length}`));
      children.push(repoList("arc-git-diverged", diverged, (repo) => `${repo.ahead} 个本地提交，落后 ${repo.behind} 个`));
      children.push(v_flex().flex_none().gap(1)
        .child(choice("arc-git-strategy-rebase", "变基到远端", "保留本地提交，重新应用到远端更新之上",
          this.gitDivergedChoice === "rebase", (_e, cx) => {
            this.gitDivergedChoice = "rebase";
            cx.notify();
          }))
        .child(choice("arc-git-strategy-reset", "重置到远端", "丢弃本地提交，直接对齐远端；旧提交仍可通过 reflog 找回",
          this.gitDivergedChoice === "reset", (_e, cx) => {
            this.gitDivergedChoice = "reset";
            cx.notify();
          }, true)));
    }
    if (hasDirty) {
      children.push(heading(`本地修改 · ${dirty.length}`));
      children.push(repoList("arc-git-dirty", dirty, (repo) => `${repo.behind} 个新提交${repo.upstream ? `（${repo.upstream}）` : ""}`));
      children.push(v_flex().flex_none().gap(1)
        .child(choice("arc-git-dirty-stash", "贮藏后恢复", "更新前执行 git stash，更新后恢复；冲突时保留在 stash",
          this.gitDirtyChoice === "stash", (_e, cx) => {
            this.gitDirtyChoice = "stash";
            cx.notify();
          }))
        .child(choice("arc-git-dirty-discard", "丢弃修改", "更新成功后删除已跟踪文件的修改，无法撤销",
          this.gitDirtyChoice === "discard", (_e, cx) => {
            this.gitDirtyChoice = "discard";
            cx.notify();
          }, true)));
    }
    if (this.gitError) {
      children.push(h_flex().flex_none().gap(6).items_center().text_size(12).text_color(t.blocked)
        .child(svg("mods/arc-sidebar/icons/circle-alert.svg").size(13).flex_none())
        .child(div().flex_1().min_w(0).child(this.gitError)));
    }
    const summary = [
      hasDiverged ? (this.gitDivergedChoice === "reset" ? "重置到远端" : "变基到远端") : "",
      hasDirty ? (this.gitDirtyChoice === "discard" ? "丢弃本地修改" : "贮藏本地修改") : "",
    ].filter(Boolean).join("，");

    return v_flex()
      .id("arc-git-update")
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key !== "escape") return;
        cx.stop_propagation();
        if (!busy) closeOverlay(p.overlay);
      })
      .size_full()
      .min_h(0)
      .bg(t.popover)
      .text_color(t.foreground)
      .child(dialogHeader({
        icon: "mods/arc-sidebar/icons/circle-alert.svg",
        title: "更新远端更改",
        machine: p.machine ?? null,
      }))
      .child(v_flex().flex_1().min_h(0).p(16).gap(10).overflow_y_scroll().children(children))
      .child(dialogFooter([busy ? busyNote("正在更新，请不要关闭窗口")
        : summary ? div().text_size(11.5).text_color(t.dim).child(`${summary}后更新`) : null], [
        dialogButton("arc-git-cancel", "取消", () => closeOverlay(p.overlay), { disabled: busy }),
        dialogButton("arc-git-confirm", "更新", (_e, cx) => this.gitUpdate(cx), { primary: true, disabled: busy }),
      ]));
  }

  // ---- Main Sidebar View ------------------------------------------------

  saveFolded() {
    localStorage.setItem("arc.folded", JSON.stringify([...this.folded]));
  }

  // ---- Remote Git status ------------------------------------------------

  nextGitToken(scope) {
    const token = (this.gitSeq.get(scope) ?? 0) + 1;
    this.gitSeq.set(scope, token);
    return token;
  }

  // One pass over every saved workspace. A workspace already being updated is
  // left alone; its update writes the result itself. Each result replaces the
  // one before, so a folder's mark follows the latest fetch.
  scanGit(cx) {
    if (this.mode !== "sidebar") return;
    if (this.gitScanning) {
      this.gitScanPending = true;
      return;
    }
    if (window()?.visible === false) return;
    this.gitScanning = true;
    this.gitScannedAt = Date.now();
    cx.spawn(async (cx) => {
      try {
        const workspaces = readWorkspaces();
        const live = new Set(workspaces.map((ws) => wsScopeKey(ws.machine, ws.key)));
        for (const scope of this.gitStatus.keys()) {
          if (!live.has(scope)) this.gitStatus.delete(scope);
        }
        for (const scope of this.gitBaseAttempts.keys()) {
          if (!live.has(scope)) this.gitBaseAttempts.delete(scope);
        }
        for (const ws of workspaces) {
          const scope = wsScopeKey(ws.machine, ws.key);
          if (this.gitUpdating.has(scope)) continue;
          const token = this.nextGitToken(scope);
          try {
            const status = await checkWorkspaceGit(exec, ws);
            if (this.gitSeq.get(scope) === token) this.gitStatus.set(scope, status);
          } catch {}
          // A worktree workspace also follows the base branch each repository
          // started from. Only a rebase that needs nothing from the user runs;
          // anything else leaves the worktree alone and says so.
          if (ws.kind === "multi" && ws.mode === "worktree" && !this.gitUpdating.has(scope)) {
            try {
              let attempted = this.gitBaseAttempts.get(scope);
              if (!attempted) {
                attempted = new Map();
                this.gitBaseAttempts.set(scope, attempted);
              }
              const synced = await syncWorktreeBases(exec, ws, { attempted });
              const fresh = synced.results.filter((repo) => repo.notify !== false);
              if (fresh.length) notify(baseSyncNotice(ws.name || ws.path || "工作区", fresh));
            } catch {}
          }
          cx.notify();
        }
      } finally {
        this.gitScanning = false;
        const again = this.gitScanPending;
        this.gitScanPending = false;
        cx.notify();
        // An update in another copy asked for fresh status while this pass ran.
        if (again) {
          this.gitScannedAt = 0;
          this.scanGit(cx);
        }
      }
    });
  }

  gitNotice(status) {
    const lines = status.repos
      .filter((repo) => repo.behind > 0)
      .map((repo) => {
        const name = repo.alias ? `${repo.alias}：` : "";
        const upstream = repo.upstream ? `（${repo.upstream}）` : "";
        const ahead = repo.ahead ? `，本地另有 ${repo.ahead} 个提交` : "";
        return `${name}${repo.behind} 个新提交${upstream}${ahead}${repo.dirty ? "，本地有未提交改动" : ""}`;
      });
    const rebase = status.repos.some((repo) => repo.behind > 0 && repo.ahead > 0);
    return [...lines, status.dirty && rebase ? "点击选择本地修改处理方式和变基/重置后更新"
      : status.dirty ? "点击选择贮藏或丢弃后更新"
        : rebase ? "点击选择变基或重置后更新" : "点击以快进更新"].join("\n");
  }

  // The mark on a folder whose repository (or one of them) is behind its
  // upstream. A click fetches again and fast-forwards everything that can be;
  // repositories with local changes are skipped and named in the notification.
  gitBadge(group, t) {
    const scope = wsScopeKey(group.machine, group.key);
    if (this.gitUpdating.has(scope)) {
      return div().size(18).flex_none().flex().items_center().justify_center()
        .tooltip("正在更新远端更改…")
        .child(svg("mods/workspace-chrome/spinner.svg").size(12).text_color(t.working).spin(900));
    }
    const status = this.gitStatus.get(scope);
    if (!status || status.behind <= 0) return null;
    const id = uid(scope);
    return h_flex().id(`arc-git-${id}`).size(18).flex_none().items_center().justify_center().rounded(4)
      .cursor_pointer().text_color(t.working)
      .tooltip(this.gitNotice(status))
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        const diverged = status.repos.some((repo) => repo.behind > 0 && repo.ahead > 0);
        if (status.dirty || diverged) this.openGitUpdateDialog(group, status, cx);
        else this.updateGit(group, cx);
      })
      .child(svg("mods/arc-sidebar/icons/circle-alert.svg").size(13));
  }

  // Local changes need a choice before updating, and diverged branches need
  // one between rebasing (keep local commits) and resetting to the remote. The
  // dialog does the update itself, then asks this copy for a fresh scan.
  openGitUpdateDialog(group, status, cx) {
    const workspace = workspaceFromGroup(group);
    const dirty = status.repos
      .filter((repo) => repo.behind > 0 && repo.dirty)
      .map((repo) => ({ alias: repo.alias, behind: repo.behind, upstream: repo.upstream }));
    const diverged = status.repos
      .filter((repo) => repo.behind > 0 && repo.ahead > 0)
      .map((repo) => ({ alias: repo.alias, behind: repo.behind, ahead: repo.ahead, upstream: repo.upstream }));
    if (!dirty.length && !diverged.length) {
      this.updateGit(group, cx);
      return;
    }
    openOverlay({
      mod: "arc-sidebar",
      kind: "dialog",
      modal: true,
      width: 560,
      height: Math.min(620, Math.max(420, 370 + (dirty.length + diverged.length) * 26
        + (dirty.length ? 84 : 0) + (diverged.length ? 84 : 0))),
      props: {
        mode: "git-update",
        machine: group.machine ?? null,
        workspace,
        dirty,
        diverged,
      },
    });
  }

  // Without a choice from the dialog, unexpected local changes or divergence
  // are left alone and the confirmation opens with the fresh status.
  updateGit(group, cx, dirty = "skip", diverged = "skip") {
    const scope = wsScopeKey(group.machine, group.key);
    if (this.gitUpdating.has(scope)) return;
    this.gitUpdating.add(scope);
    const token = this.nextGitToken(scope);
    const workspace = workspaceFromGroup(group);
    const name = workspace.name || group.label || "工作区";
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const { results, status } = await updateWorkspaceGit(exec, workspace, { dirty, diverged });
        if (this.gitSeq.get(scope) === token) this.gitStatus.set(scope, status);
        notify(gitUpdateNotice(name, results));
        // The status said clean, but a change appeared before the fetch: clean
        // repositories are updated, and the ones that need a choice get the
        // same confirmation a second click would show.
        const needsChoice = results.some((repo) => repo.state === "skipped" && repo.behind > 0 && (repo.dirty || repo.ahead > 0));
        if (dirty === "skip" && diverged === "skip" && needsChoice) this.openGitUpdateDialog(group, status, cx);
      } catch (error) {
        notify({ title: `无法更新 ${name}`, body: String(error?.message ?? error), level: "error" });
      } finally {
        this.gitUpdating.delete(scope);
        cx.notify();
      }
    });
  }

  noteFocusedWorkspace(space, allPanes, looseIds) {
    if (looseIds.has(space.id)) return;
    const key = spaceWorkspaceKey(space, allPanes);
    selectWorkspace(space.machine, wsScopeKey(space.machine, key));
    if (this.folded.delete(foldKey(space.machine, key))) this.saveFolded();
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

  // One machine, or with `all` the 全部 view (which leaves `picked` as it is).
  pick(machine, cx, all = false) {
    if (!all) this.picked = machine ?? null;
    this.all = all;
    localStorage.setItem("arc.machineView", all ? "all" : "one");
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
    if (this.folded.delete(foldKey(group.machine, group.key))) this.saveFolded();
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

  // The dropdown of a folder's "+": a terminal or an agent in that folder.
  addTerminal(group) {
    openAgentMenu({
      machine: group.machine ?? null,
      key: group.key,
      path: group.path,
      customName: group.customName || "",
      spaceId: this.primarySpace(group)?.id ?? null,
    });
  }

  // The dropdown of the "+" above the list (or on a machine's heading in the
  // 全部 view): a terminal or an agent outside any workspace.
  newTerminal(machine = this.picked) {
    openAgentMenu({ machine: machine ?? null });
  }

  openNewWorkspace(machine) {
    openWorkspaceDialog(machine);
  }

  machineNames(savedWorkspaces) {
    const remote = new Set([
      ...machines().map((m) => m.name).filter(Boolean),
      ...spaces().map((s) => s.machine).filter(Boolean),
      ...savedWorkspaces.map((w) => w.machine).filter(Boolean),
    ]);
    return orderMachines([null, ...[...remote].sort()]);
  }

  machineState(machine) {
    if (machine == null) return "ready";
    return machines().find((m) => m.name === machine)?.layout ?? "ready";
  }

  machineMark(machine) {
    const state = this.machineState(machine);
    return { state, icon: state === "loading" ? "spinner" : machine != null ? "server" : "monitor" };
  }

  // A machine as a place in the list of machines, for dragging to reorder.
  machineRole(machine, names, index) {
    return {
      kind: "machine",
      scope: "",
      id: machine ?? "",
      index,
      drop: (from) => moveMachine(names, from.id || null, machine),
    };
  }

  // Only worth having with another machine besides this one.
  showAll(names) {
    return this.all && names.length > 1;
  }

  // The menu on the left of the 「工作区」 row: what it shows (全部机器 or one
  // machine) and, open, 全部机器, each machine with its state and how many
  // workspaces it has, and 添加机器. `count(machine)` is only asked while open.
  // `width`: the trigger's, in pixels. A `Popover` is not an element of its
  // own, so `flex_1` on it does nothing and `w_full` on the trigger only fills
  // the trigger's own content: the width has to be given.
  machineMenu(names, count, t, width) {
    const all = this.showAll(names);
    const open = Boolean(this.machineMenuOpen);
    const current = all ? { state: "ready", icon: "layers" } : this.machineMark(this.picked);
    const close = (cx) => {
      this.machineMenuOpen = false;
      cx.notify();
    };
    const icon = (name, spin = false) => {
      const glyph = svg(`mods/workspace-chrome/${name}.svg`).size(13).flex_none().text_color(t.dim);
      return spin ? glyph.spin(900) : glyph;
    };
    const item = (id, glyph, text, on, click, { extra = null, dim = false } = {}) => h_flex()
      .id(id).h(28).px(8).gap(8).items_center().rounded(4).cursor_pointer()
      .text_size(13).text_color(dim ? t.muted : t.foreground)
      .when(on, (el) => el.bg(t.selected))
      .hover((s) => s.bg(t.hover))
      .on_click(click)
      .child(glyph)
      .child(div().flex_1().min_w(0).truncate().child(text))
      .when(Boolean(extra), (el) => el.child(extra))
      .child(div().w(12).flex_none().when(on, (el) => el.child(svg("mods/workspace-chrome/check.svg").size(12).text_color(t.accent))));
    const sep = () => div().h(1).mx(6).my(3).bg(t.border);
    // A machine's state on the right: how many workspaces when it is there,
    // else 连接中 or 离线; the dot is green only when it is there.
    const meta = (m) => {
      const state = this.machineState(m);
      const n = state === "loading" || state === "unavailable" ? 0 : count(m);
      const note = state === "loading" ? "连接中" : state === "unavailable" ? "离线" : String(n);
      return h_flex().id(`arc-mm-meta-${uid(m ?? "")}`).gap(6).items_center().flex_none()
        .when(state !== "loading" && state !== "unavailable", (el) => el.tooltip(`${n} 个工作区`))
        .child(div().text_size(11).text_color(t.dim).child(note))
        .child(div().size(6).rounded(3).bg(state === "loading" || state === "unavailable" ? t.dim : t.ansi2));
    };
    const menu = () => v_flex().w(240).p(4).gap(1).rounded(6)
      .border_1().border_color(t.border).bg(t.popover).shadow_lg().text_color(t.foreground)
      .child(item("arc-mm-all", icon("layers"), "全部机器", all, (_e, cx) => {
        this.machineMenuOpen = false;
        this.pick(null, cx, true);
      }))
      .child(sep())
      .children(names.map((m) => {
        const { state, icon: name } = this.machineMark(m);
        return item(`arc-mm-${uid(m ?? "")}`, icon(name, state === "loading"), m ?? "本机",
          !all && (m ?? null) === (this.picked ?? null),
          (_e, cx) => {
            this.machineMenuOpen = false;
            this.pick(m, cx);
          },
          { extra: meta(m), dim: state === "unavailable" });
      }))
      .child(sep())
      .child(item("arc-mm-add", icon("plus"), "添加机器…", false, (_e, cx) => {
        close(cx);
        run("mod.open", { name: "machine-add" });
      }, { dim: true }));
    const glyph = svg(`mods/workspace-chrome/${current.icon}.svg`).size(13).flex_none().text_color(t.muted);
    // Laid out like the list's rows: the icon in the first column, the name in
    // the second, the chevron right after it. It fills the row up to the
    // buttons (the whole row in the 全部 view), so all of that opens the menu.
    const trigger = h_flex().id("arc-machine-menu").w(width).h(26).px(6).gap(6).items_center().rounded(4).cursor_pointer()
      .when(open, (el) => el.bg(t.hover))
      .hover((s) => s.bg(t.hover))
      .tooltip("选择显示哪台机器的工作区")
      .child(lead(current.state === "loading" ? glyph.spin(900) : glyph))
      .child(div().min_w(0).truncate().text_size(13).font_medium().text_color(t.foreground)
        .child(all ? "全部机器" : (this.picked ?? "本机")))
      .child(svg("mods/workspace-chrome/chevron-down.svg").size(10).flex_none().text_color(t.dim));
    return Popover.new("arc-machine-pop").anchor("top_left").open(open)
      .on_open_change((value, cx) => {
        this.machineMenuOpen = value;
        cx.notify();
      })
      .trigger(trigger)
      .content(open ? menu() : div());
  }

  // A machine's heading in the 全部 view: click to fold it, drag to reorder
  // the machines; its "+" and folder buttons act on that machine and show only
  // while the pointer is on the heading. They are the 全部 view's only way to
  // create there: its 「全部机器」 row has none.
  machineHeader(machine, open, t, names, index) {
    const { state, icon } = this.machineMark(machine);
    const where = machine ?? "本机";
    const id = uid(machine ?? "");
    const key = machine ?? "";
    const hovered = this.hoverHead === key;
    const tool = (key, tip, action, ...children) => h_flex().id(`arc-mh-${key}-${id}`).size(18).flex_none()
      .items_center().justify_center().rounded(4).text_color(t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .tooltip(tip)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); action(); })
      .children(children);
    const glyph = svg(`mods/workspace-chrome/${icon}.svg`).size(12).flex_none();
    // A section heading rather than one more level of the tree: its icon sits
    // in the column of the folders' boxes, its name in that of their names,
    // and the fold chevron right after the name. The right end holds nothing
    // but the two buttons while hovered.
    const row = h_flex()
      .id(`arc-mh-${id}`)
      .h(26)
      .flex_none()
      .px(6)
      .gap(6)
      .items_center()
      .rounded(4)
      .cursor_pointer()
      .text_color(t.dim)
      .hover((s) => s.bg(t.hover))
      .on_hover((on, cx) => {
        if (on) this.hoverHead = key;
        else if (this.hoverHead === key) this.hoverHead = null;
        else return;
        cx.notify();
      })
      .on_click((_e, cx) => this.toggle(`m:${key}`, cx))
      .child(lead(state === "loading" ? glyph.spin(900) : glyph))
      .child(h_flex().flex_1().min_w(0).gap(4).items_center()
        .child(div().min_w(0).truncate().text_size(12).font_medium()
          .text_color(state === "unavailable" ? t.dim : t.muted)
          .child(where))
        .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(10).flex_none()))
      .when(hovered, (el) => el
        .child(tool("term", `在${where}新建终端`, () => this.newTerminal(machine),
          svg("mods/workspace-chrome/plus.svg").size(12)))
        .child(tool("ws", `在${where}新建工作区（单个或多个目录）`, () => this.openNewWorkspace(machine),
          svg("mods/workspace-chrome/folder-plus.svg").size(12))));
    return this.draggable(row, [this.machineRole(machine, names, index)], t);
  }

  // Drag to reorder, as Herdr's own spaces list does: a press picks a row up, a
  // move over a row that takes it marks that row, a release there moves it.
  // `roles` are what a row is a place for, the first being what it is itself:
  // kind ("machine", "folder", "term"), scope (its list: a machine's
  // workspaces, one workspace's terminals), id, index (its place in that list),
  // drop(from), and optionally accepts(from) and the edges it may mark
  // ({ top, bottom }). A terminal row is also part of its workspace for a
  // workspace being dragged, so one can be dropped anywhere on another.
  draggable(el, roles, t, horizontal = false) {
    const d = this.drag;
    const role = d ? roles.find((r) => r.kind === d.kind && r.scope === d.scope) : null;
    const lifted = Boolean(role) && role.id === d.id && d.over !== d.id;
    const marked = Boolean(role) && role.id === d.over && role.id !== d.id;
    const after = marked && d.index < role.index;
    const edge = marked && (after ? role.edges?.bottom !== false : role.edges?.top !== false);
    const line = () => horizontal
      ? div().absolute().top(3).bottom(3).w(2).rounded(1).bg(t.accent).when(after, (l) => l.right(0)).when(!after, (l) => l.left(0))
      : div().absolute().left(0).right(0).h(2).rounded(1).bg(t.accent).when(after, (l) => l.bottom(0)).when(!after, (l) => l.top(0));
    return el
      .relative()
      .when(lifted, (e) => e.opacity(0.5))
      .when(edge, (e) => e.child(line()))
      .when(roles.length > 0, (e) => e.on_mouse_down("left", () => {
        this.drag = { ...roles[0], over: roles[0].id };
      }))
      .on_mouse_move((_e, cx) => {
        const d = this.drag;
        if (!d) return;
        const r = roles.find((x) => x.kind === d.kind && x.scope === d.scope);
        const over = r && (r.accepts?.(d) ?? true) ? r.id : null;
        if (d.over !== over) {
          d.over = over;
          cx.notify();
        }
      })
      .on_mouse_up("left", (_e, cx) => {
        const d = this.drag;
        if (!d) return;
        this.drag = null;
        const r = roles.find((x) => x.kind === d.kind && x.scope === d.scope);
        if (r && d.over === r.id && r.id !== d.id) r.drop(d);
        cx.notify();
      });
  }

  // A workspace as a place in its machine's list; `edges` says which of its
  // rows mark it, so the line falls above the workspace or below its last row.
  folderRole(group, index, edges) {
    return {
      kind: "folder",
      scope: group.machine ?? "",
      id: group.key,
      index,
      edges,
      drop: (from) => moveWorkspace(group.machine, from.id, group.key),
    };
  }

  // A terminal as a place in its list (`scope`): its tab, or its space when
  // the two are in different spaces.
  termRole(scope, space, pane, index) {
    const tabId = pane.tab;
    return {
      kind: "term",
      scope,
      id: pane.pane || pane.terminal,
      index,
      spaceId: space.id,
      tabId,
      accepts: (from) => from.tabId !== tabId,
      drop: (from) => this.moveTerminal(from, { spaceId: space.id, tabId }),
    };
  }

  // Within one space the dragged terminal's tab takes the other's place, so
  // the tab bar agrees; across spaces (a workspace can have several) its
  // whole space does.
  moveTerminal(from, to) {
    const all = spaces();
    if (from.spaceId === to.spaceId) {
      const index = all.find((s) => s.id === to.spaceId)?.tabs?.find((tab) => tab.id === to.tabId)?.index;
      if (from.tabId !== to.tabId && index) run("tab.move", { id: from.tabId, index });
      return;
    }
    const index = all.findIndex((s) => s.id === to.spaceId);
    if (index >= 0) run("space.move", { id: from.spaceId, index: index + 1 });
  }

  // Each machine keeps an active space and a selected workspace of its own, so
  // the 全部 view marks them only on the machine with focus (`picked` follows it).
  current(machine) {
    return !this.showingAll || (machine ?? null) === (this.picked ?? null);
  }

  folder(group, open, t, index = 0) {
    const scope = wsScopeKey(group.machine, group.key);
    const on = this.current(group.machine)
      && (group.spaces.some((space) => space.active) || selectedWorkspace(group.machine) === scope);
    // When the focused terminal shows below, that row is the one marked: the
    // folder only brightens, so two marked rows don't stack.
    const focus = focused();
    const holds = open && group.entries.some((e) => e.pane.focused || (e.pane.terminal && focus?.terminal === e.pane.terminal));
    const marked = on && !holds;
    const space = this.primarySpace(group);
    const id = uid(scope);
    const shown = open && group.entries.length > 0;
    const git = this.gitBadge(group, t);
    const row = h_flex()
      .id(`arc-f-${id}`)
      .h(28)
      .flex_none()
      .px(6)
      .gap(6)
      .items_center()
      .rounded(4)
      .cursor_pointer()
      .text_size(13)
      .text_color(on ? t.foreground : t.muted)
      .when(marked, (el) => el.bg(t.selected))
      .when(!marked, (el) => el.hover((s) => s.bg(t.hover).text_color(t.foreground)))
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
      // The tree's guide starts just under the box and runs down to its terminals.
      .when(shown, (el) => el.child(guide(t).top(22).bottom(-1)))
      // A folder is a heading of the tree, as in an outline: a box with − or +
      // in the first column (it folds), the name in the second, where its
      // terminals' icons sit.
      .child(div().id(`arc-fold-${id}`).size(16).flex_none().flex().items_center().justify_center()
        .text_color(t.dim)
        .hover((s) => s.text_color(t.foreground))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => { cx.stop_propagation(); this.toggle(foldKey(group.machine, group.key), cx); })
        .child(svg(`mods/arc-sidebar/icons/square-${open ? "minus" : "plus"}.svg`).size(12)))
      .child(div().flex_1().min_w(0).truncate().child(group.label))
      .when(group.origin === "agent", (el) => el.child(agentMark(t, 12)))
      // No folder count here: beside the "+" it read as a count of terminals.
      // Only a workspace that isn't ready gets a mark.
      .when(Boolean(group.workspace) && group.workspace?.status !== "ready", (el) => el.child(div().id(`arc-blocked-${id}`).text_size(10).text_color(t.blocked)
        .tooltip("工作区未就绪，可在右键菜单「管理项目」中查看").child("!")))
      .when(Boolean(git), (el) => el.child(git))
      .child(div().id(`arc-add-${id}`).size(18).flex_none().flex().items_center().justify_center().rounded(4).text_color(t.dim)
        .tooltip(`在${group.label}中新建终端`)
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => { cx.stop_propagation(); this.addTerminal(group); })
        .child(svg("mods/workspace-chrome/plus.svg").size(12)));
    return this.draggable(row, [this.folderRole(group, index, { top: true, bottom: !shown })], t);
  }

  // `last`: the last terminal of its folder, where the guide turns into └.
  terminal(space, pane, t, loose = false, roles = [], last = false, agentTerms = null) {
    const focus = focused();
    const on = pane.focused || (pane.terminal && focus?.terminal === pane.terminal);
    const made = agentTerminal(agentTerms, space, pane);
    const label = termLabel(pane);
    const icon = glyph(pane.program, 14, on ? t.foreground : t.muted);
    const status = Boolean(pane.status) && trail(div().size(6).rounded(3).bg(t[pane.status] ?? t.unknown));
    const menu = () => openOverlay({
      mod: "menu",
      kind: "popup",
      width: 220,
      props: { tab: "pane", target: { pane: pane.pane, terminal: pane.terminal } },
    });
    // Terminals are the tree's leaves: dark text, the selected one on a
    // tinted ground, as in an outline whose headings (the folders) are grey.
    if (loose) {
      const row = h_flex()
        .id(`arc-t-${eid(pane.pane || pane.terminal)}`)
        .h(26).flex_none().px(6).gap(6).items_center().rounded(4).cursor_pointer()
        .text_size(13).text_color(t.foreground)
        .when(on, (el) => el.bg(t.selected))
        .when(!on, (el) => el.hover((s) => s.bg(t.hover)))
        .on_mouse_down("right", menu)
        .on_click(() => this.openPane(space, pane, loose))
        .child(lead(icon))
        .child(div().flex_1().min_w(0).truncate().child(label))
        .when(made, (el) => el.child(agentMark(t)))
        .when(Boolean(status), (el) => el.child(status));
      return this.draggable(row, roles, t);
    }
    // In a folder the ground starts right of the guide, so the line stays
    // whole beside the selected row; the icon stays in the second column (36).
    const row = h_flex()
      .id(`arc-t-${eid(pane.pane || pane.terminal)}`)
      .h(26).flex_none().cursor_pointer()
      .on_mouse_down("right", menu)
      .on_click(() => this.openPane(space, pane, loose))
      .child(last ? guide(t).top(-1).h(14) : guide(t).top(-1).bottom(0))
      .when(last, (el) => el.child(div().absolute().left(13.5).top(13).w(4).h(1).bg(t.border)))
      .child(h_flex().flex_1().min_w(0).h_full().ml(18).pl(10).pr(6).gap(6).items_center().rounded(4)
        .text_size(13).text_color(t.foreground)
        .when(on, (el) => el.bg(t.selected))
        .when(!on, (el) => el.hover((s) => s.bg(t.hover)))
        .child(icon)
        .child(div().flex_1().min_w(0).truncate().child(label))
        .when(made, (el) => el.child(agentMark(t)))
        .when(Boolean(status), (el) => el.child(status)));
    return this.draggable(row, roles, t);
  }

  looseSpace(space, t) {
    const on = (this.current(space.machine) && space.active) || focused()?.space === space.id;
    const label = space.name || "终端";
    const row = h_flex()
      .id(`arc-loose-${eid(space.id)}`)
      .h(26)
      .flex_none()
      .px(6)
      .gap(6)
      .items_center()
      .rounded(4)
      .cursor_pointer()
      .text_size(13)
      .text_color(t.foreground)
      .when(on, (el) => el.bg(t.selected))
      .when(!on, (el) => el.hover((s) => s.bg(t.hover)))
      .on_click(() => run("space.select", { id: space.id }))
      .child(lead(svg("mods/workspace-chrome/terminal.svg").size(14).flex_none().text_color(on ? t.foreground : t.muted)))
      .child(div().flex_1().min_w(0).truncate().child(label));
    return this.draggable(row, [], t);
  }

  looseRows(spacesInMachine, allPanes, looseIds, t, agentTerms = null) {
    const rows = [];
    let index = 0;
    for (const space of spacesInMachine) {
      if (!looseIds.has(space.id)) continue;
      const tabs = new Map((space.tabs ?? []).map((tab) => [tab.id, tab]));
      const terms = allPanes.filter((pane) => tabs.has(pane.tab));
      terms.sort((a, b) => (tabs.get(a.tab)?.index ?? 0) - (tabs.get(b.tab)?.index ?? 0));
      if (!terms.length) rows.push(this.looseSpace(space, t));
      else for (const pane of terms) rows.push(this.terminal(space, pane, t, true, [this.termRole(`loose:${space.machine ?? ""}`, space, pane, index++)], false, agentTerms));
    }
    return rows;
  }

  // One machine's terminals outside any workspace, then its workspaces and the
  // terminals in them.
  machineRows(machine, savedWorkspaces, allSpaces, allPanes, removedIds, looseIds, t) {
    const mine = allSpaces.filter((s) => (s.machine ?? null) === (machine ?? null));
    const groups = groupsOf(machine, savedWorkspaces, mine, allPanes, removedIds, looseIds);
    const agentTerms = agentTerminals();
    const rows = this.looseRows(mine, allPanes, looseIds, t, agentTerms);
    groups.forEach((group, gi) => {
      const open = !this.folded.has(foldKey(group.machine, group.key));
      rows.push(this.folder(group, open, t, gi));
      if (!open) return;
      const last = group.entries.length - 1;
      group.entries.forEach((entry, i) => rows.push(this.terminal(entry.space, entry.pane, t, false, [
        this.termRole(`g:${wsScopeKey(group.machine, group.key)}`, entry.space, entry.pane, i),
        this.folderRole(group, gi, { top: false, bottom: i === last }),
      ], i === last, agentTerms)));
    });
    return rows;
  }

  render() {
    if (this.mode === "multi-workspace") return this.multi.render();
    if (this.mode === "new-workspace") return this.renderNewWorkspace();
    if (this.mode === "space-menu") return this.renderSpaceMenu();
    if (this.mode === "new-terminal") return this.agentMenu.render();
    if (this.mode === "rename-space") return this.renderRenameSpace();
    if (this.mode === "remove-workspace") return this.renderRemoveWorkspace();
    if (this.mode === "git-update") return this.renderGitUpdate();

    const allSpaces = spaces();
    const allPanes = panes();
    const looseIds = syncLooseSpaces(allSpaces);
    const { workspaces: savedWorkspaces, removed: removedIds } = syncWorkspacesFromLive(allSpaces, allPanes, looseIds);

    this.followFocus(allSpaces, allPanes, looseIds, removedIds);
    const t = theme();
    const names = this.machineNames(savedWorkspaces);
    if (!names.some((m) => (m ?? null) === (this.picked ?? null))) this.picked = null;
    const collapsed = narrow();
    const all = this.showAll(names);
    this.showingAll = all;
    const layoutOf = (machine) => machines().find((m) => (m.name ?? null) === (machine ?? null))?.layout;

    if (collapsed) {
      const cell = (id, icon, on, click) => div().id(id).size(32).flex_none().relative().flex().items_center().justify_center()
        .rounded(5)
        .cursor_pointer()
        .text_color(on ? t.accent_foreground : t.dim)
        .when(on, (el) => el.bg(t.accent))
        .when(!on, (el) => el.hover((s) => s.bg(t.hover).text_color(t.foreground)))
        .on_click(click)
        .child(svg(`mods/workspace-chrome/${icon}.svg`).size(16));
      const cells = names.map((m) => cell(`arc-rail-${eid(m)}`, m != null ? "server" : "monitor",
        !all && (m ?? null) === (this.picked ?? null), (_e, cx) => this.pick(m, cx)));
      if (names.length > 1) cells.unshift(cell("arc-rail-all", "layers", all, (_e, cx) => this.pick(null, cx, true)));
      return v_flex().size_full().bg(t.chrome).pt(8).gap(6).items_center().children(cells);
    }

    const section = (machine) => this.machineRows(machine, savedWorkspaces, allSpaces, allPanes, removedIds, looseIds, t);
    let rows;
    if (all) {
      rows = [];
      names.forEach((m, i) => {
        const open = !this.folded.has(`m:${m ?? ""}`);
        // A line between machines, from the rows' first column to their last.
        if (i > 0) {
          rows.push(div().id(`arc-sep-${uid(m ?? "")}`).h(17).px(6).flex_none().flex().items_center()
            .child(div().h(1).flex_1().bg(t.border)));
        }
        rows.push(this.machineHeader(m, open, t, names, i));
        if (!open) return;
        const own = section(m);
        if (own.length) {
          rows.push(...own);
          return;
        }
        const state = layoutOf(m);
        const note = state === "loading" ? "加载中…" : state === "unavailable" ? "不可用" : "没有工作区";
        rows.push(div().id(`arc-empty-${uid(m ?? "")}`).h(26).pl(28).flex_none().flex().items_center()
          .text_size(12).text_color(t.dim).child(note));
      });
    } else {
      rows = section(this.picked);
    }
    const layoutState = layoutOf(this.picked);
    if (!all && !rows.length) {
      if (layoutState === "loading" || layoutState === "unavailable") {
        const note = layoutState === "loading" ? "加载中…" : "不可用";
        rows.push(div().id("arc-empty").h(28).px(8).flex_none().text_size(12).text_color(t.dim).child(note));
      } else {
        rows.push(h_flex().id("arc-empty-terminal").h(28).px(8).flex_none().gap(7).items_center().rounded(4)
          .text_size(12).text_color(t.dim).cursor_pointer()
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click(() => this.newTerminal())
          .child(svg("mods/workspace-chrome/plus.svg").size(12))
          .child("新建终端"));
        rows.push(h_flex().id("arc-empty-new").h(28).px(8).flex_none().gap(7).items_center().rounded(4)
          .text_size(12).text_color(t.dim).cursor_pointer()
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click(() => this.openNewWorkspace(this.picked))
          .child(svg("mods/workspace-chrome/folder-plus.svg").size(12))
          .child("新建工作区"));
      }
    }

    const iconButton = (id, icon, tip, action) =>
      div().id(id).size(22).flex_none().flex().items_center().justify_center().rounded(4).text_color(t.dim)
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip(tip)
        .on_click(action)
        .child(svg(`mods/workspace-chrome/${icon}.svg`).size(13));

    const where = this.picked ?? "本机";
    const count = (machine) => groupsOf(machine, savedWorkspaces,
      allSpaces.filter((s) => (s.machine ?? null) === (machine ?? null)), allPanes, removedIds, looseIds).length;
    // With only this computer there is nothing to choose: the plain title.
    // The menu spans the row: the sidebar less the row's padding (8 and 8, or
    // 8 and 12) and, beside the buttons, their 22 + 2 + 22 and the gap of 6.
    const menuWidth = Math.max(80, sidebarWidth() - (all ? 16 : 20 + 6 + 46));
    const title = names.length > 1
      ? this.machineMenu(names, count, t, menuWidth)
      : div().text_size(11).font_medium().text_color(t.dim).child("工作区");

    return v_flex().size_full().min_h(0).relative().bg(t.chrome).text_size(13)
      // The campfire is a backdrop: pinned to the bottom, under everything
      // else (it comes first), taking no room, so a long list runs over it
      // rather than scrolling for it.
      .when(Boolean(fireFrames) && layoutOptions()?.campfire !== false, (el) => el
        .child(div().absolute().left(0).right(0).bottom(6).child(campfire(t))))
      // A release anywhere ends a drag; the row it lands on has it first.
      .on_window_mouse_up("left", (_e, cx) => {
        const d = this.drag;
        if (!d) return;
        cx.timer.after(30, (cx) => {
          if (this.drag !== d) return;
          this.drag = null;
          cx.notify();
        });
      })
      // The machine menu (or the plain title) and, on the right, new terminal
      // and new workspace on the machine shown. The 全部 view shows no one
      // machine, so there they are left out: each machine's heading has its own.
      // Its left edge is the rows' (8), so the menu's icon and name fall in the list's columns.
      // Without the buttons its right edge is the rows' too, so the menu spans as wide as they do;
      // with them, 12 keeps the buttons on the line of the rows' "+" and status dots.
      .child(h_flex().flex_none().gap(6).pl(names.length > 1 ? 8 : 14).pr(all ? 8 : 12).pt(7).pb(4).items_center().justify_between()
        .child(title)
        .when(!all, (el) => el.child(h_flex().gap(2).items_center().children([
          // Opens a menu: a terminal, or a coding agent installed on that machine.
          iconButton("arc-new-terminal", "plus", `在${where}新建终端`, () => this.newTerminal()),
          iconButton("arc-new-space", "folder-plus", `在${where}新建工作区（单个或多个目录）`, () => this.openNewWorkspace(this.picked)),
        ]))))
      .child(v_flex().flex_1().min_h(0).px(8).pt(2).pb(10).gap(1).overflow_y_scrollbar().mode("always").children(rows));
  }
}
