import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import * as forwarding from "../mods/port-forward/forward.js";
import * as caddy from "../mods/caddy/caddy.js";
import { patchPortForwardSettings, patchCaddySettings } from "../mods/tailscale/settings-patch.js";
import { createGitClient, workspaceForSpace, workspaceContainsPath } from "../mods/arc-sidebar/workspaces.js";
import {
  parseTailscaleStatusJson,
  formatSshTarget,
  buildRemoteConnectCommand,
  parseTailscaleUri
} from "../src/tailscale.mjs";
import {
  loadConfig,
  saveConfig,
  getPeerSshUser,
  setPeerSshUser,
  getPeerSshPassword,
  setPeerSshPassword,
  getPeerSshMode,
  setPeerSshMode,
  toggleFavoritePeer,
  isFavoritePeer
} from "../src/state.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

// Isolate test config/state directories
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-tailscale-test-"));
process.env.HERDR_PLUGIN_CONFIG_DIR = path.join(tempDir, "config");
process.env.HERDR_PLUGIN_STATE_DIR = path.join(tempDir, "state");

console.log("Running herdr-tailscale test suite...");

// 1. Validate herdr-plugin.toml manifest structure
{
  const manifestPath = path.join(rootDir, "herdr-plugin.toml");
  assert.ok(fs.existsSync(manifestPath), "herdr-plugin.toml must exist");
  const content = fs.readFileSync(manifestPath, "utf8");
  assert.match(content, /^id\s*=\s*"herdr\.tailscale"/m);
  assert.match(content, /^name\s*=\s*"Tailscale Remote Manager"/m);
  assert.match(content, /^version\s*=\s*"0\.1\.0"/m);
  assert.match(content, /^min_herdr_version\s*=\s*"0\.9\.0"/m);
  assert.match(content, /\[\[panes\]\]/m);
  assert.match(content, /\[\[actions\]\]/m);
  assert.match(content, /\[\[startup\]\]/m);
  assert.match(content, /\[\[link_handlers\]\]/m);
  console.log("✓ herdr-plugin.toml manifest validated");
}

// 2. Validate Tailscale status JSON parsing and sorting
{
  const sampleStatus = {
    Version: "1.104.5",
    BackendState: "Running",
    MagicDNSSuffix: "tail1234.ts.net",
    CurrentTailnet: {
      Name: "dev@example.com",
      MagicDNSSuffix: "tail1234.ts.net",
      MagicDNSEnabled: true
    },
    Self: {
      ID: "n1",
      PublicKey: "nodekey:self",
      HostName: "win-workstation",
      DNSName: "win-workstation.tail1234.ts.net.",
      OS: "windows",
      TailscaleIPs: ["100.101.102.1", "fd7a:115c:a1e0::1"],
      Online: true
    },
    Peer: {
      "nodekey:offline": {
        ID: "n2",
        HostName: "nas-backup",
        DNSName: "nas-backup.tail1234.ts.net.",
        OS: "linux",
        TailscaleIPs: ["100.101.102.50"],
        Online: false,
        Active: false
      },
      "nodekey:gpu": {
        ID: "n3",
        HostName: "gpu-devbox",
        DNSName: "gpu-devbox.tail1234.ts.net.",
        OS: "linux",
        TailscaleIPs: ["100.101.102.10", "fd7a:115c:a1e0::10"],
        Online: true,
        Active: true,
        CurAddr: "203.0.113.10:41641",
        sshHostKeys: ["ssh-ed25519 AAAAC3NzaC..."]
      }
    }
  };

  const parsed = parseTailscaleStatusJson(sampleStatus);
  assert.equal(parsed.connected, true);
  assert.equal(parsed.self.ipv4, "100.101.102.1");
  assert.equal(parsed.self.shortName, "win-workstation");
  assert.equal(parsed.onlinePeersCount, 1);
  assert.equal(parsed.totalPeersCount, 2);
  // Online GPU peer should be sorted first
  assert.equal(parsed.peers[0].shortName, "gpu-devbox");
  assert.equal(parsed.peers[0].sshEnabled, true);
  assert.equal(parsed.peers[1].shortName, "nas-backup");
  console.log("✓ Tailscale status JSON parser & peer sorting validated");
}

// 3. Validate SSH / Tailscale SSH / Herdr Remote command generation
{
  const sshCmd = buildRemoteConnectCommand({
    target: "ubuntu@100.101.102.10",
    mode: "ssh"
  });
  assert.equal(sshCmd, "ssh ubuntu@100.101.102.10");

  const remoteCmd = buildRemoteConnectCommand({
    target: "root@gpu-devbox.tail1234.ts.net",
    mode: "herdr-remote",
    remoteSession: "main",
    herdrBin: "herdr"
  });
  assert.equal(
    remoteCmd,
    "herdr --remote root@gpu-devbox.tail1234.ts.net --session main"
  );

  const uri1 = parseTailscaleUri("ts://ubuntu@100.101.102.10/herdr");
  assert.equal(uri1.target, "ubuntu@100.101.102.10");
  assert.equal(uri1.mode, "herdr-remote");

  const uri2 = parseTailscaleUri("devops@build-node.tail1234.ts.net");
  assert.equal(uri2.target, "devops@build-node.tail1234.ts.net");
  assert.equal(uri2.mode, "ssh");
  console.log("✓ Remote connection command builder & URI parser validated");
}

// 4. Validate state & config persistence
{
  saveConfig({ defaultSshUser: "developer" });
  const cfg = loadConfig();
  assert.equal(cfg.defaultSshUser, "developer");

  const mockPeer = {
    id: "n3",
    shortName: "gpu-devbox",
    hostName: "gpu-devbox",
    dnsName: "gpu-devbox.tail1234.ts.net",
    ipv4: "100.101.102.10"
  };
  assert.equal(getPeerSshUser(mockPeer), "developer");
  setPeerSshUser(mockPeer, "ubuntu");
  assert.equal(getPeerSshUser(mockPeer), "ubuntu");
  assert.equal(
    formatSshTarget(mockPeer, getPeerSshUser(mockPeer)),
    "ubuntu@gpu-devbox.tail1234.ts.net"
  );

  assert.equal(isFavoritePeer(mockPeer), false);
  toggleFavoritePeer(mockPeer);
  assert.equal(isFavoritePeer(mockPeer), true);

  // Per-service SSH mode: services with Tailscale SSH enabled default to "tailscale-ssh"
  const tsSshPeer = { ...mockPeer, sshEnabled: true };
  const stdSshPeer = {
    id: "n2",
    shortName: "nas-backup",
    hostName: "nas-backup",
    dnsName: "nas-backup.tail1234.ts.net",
    ipv4: "100.101.102.50",
    sshEnabled: false
  };
  assert.equal(getPeerSshMode(tsSshPeer), "tailscale-ssh");
  assert.equal(getPeerSshMode(stdSshPeer), "ssh");

  // Override per-service SSH mode explicitly
  setPeerSshMode(tsSshPeer, "ssh");
  assert.equal(getPeerSshMode(tsSshPeer), "ssh");
  setPeerSshMode(stdSshPeer, "tailscale-ssh");
  assert.equal(getPeerSshMode(stdSshPeer), "tailscale-ssh");

  // Per-service & default SSH password persistence + askpass command generation
  saveConfig({ defaultSshPassword: "GlobalPass123" });
  assert.equal(getPeerSshPassword(stdSshPeer), "GlobalPass123");
  setPeerSshPassword(tsSshPeer, "GpuSecret#99");
  assert.equal(getPeerSshPassword(tsSshPeer), "GpuSecret#99");

  const passCmd = buildRemoteConnectCommand({
    target: "ubuntu@100.101.102.10",
    mode: "ssh",
    password: getPeerSshPassword(tsSshPeer)
  });
  assert.ok(passCmd.includes("ts-launch-"), "Password SSH command should use generated askpass launcher");
  console.log("✓ Persistent config, per-service SSH mode (TS-SSH default), & password auth validated");
}

// 5. Validate arc-sidebar workspace & terminal separation
{
  const modSource = fs.readFileSync(path.join(rootDir, "mods/arc-sidebar/main.js"), "utf8");

  // Mock runtime state for herdr + gpui
  const sharedStore = new Map();
  const localStore = new Map();
  let mockSpaces = [];
  let mockPanes = [];
  let mockMachines = [];
  let mockFocused = {};
  let currentProps = {};
  const runCalls = [];
  const overlayCalls = [];
  const closedOverlays = [];

  function makeElement(tag) {
    let proxy;
    const el = {
      _tag: tag,
      _id: null,
      _children: [],
      _handlers: {},
      id(v) { el._id = v; return proxy; },
      child(c) { if (c != null) el._children.push(c); return proxy; },
      children(list) { if (Array.isArray(list)) el._children.push(...list.filter(Boolean)); return proxy; },
      when(cond, fn) { if (cond) fn(proxy); return proxy; },
      on_click(fn) { el._handlers.click = fn; return proxy; },
      on_mouse_down(btn, fn) { el._handlers[`mousedown:${btn}`] = fn; return proxy; },
      on_key_down(fn) { el._handlers.keydown = fn; return proxy; },
      hover(fn) { fn(proxy); return proxy; },
    };
    proxy = new Proxy(el, {
      get(target, prop) {
        if (prop in target) return target[prop];
        return () => proxy;
      }
    });
    return proxy;
  }

  function findById(root, targetId) {
    if (!root || typeof root !== "object") return null;
    if (root._id === targetId) return root;
    for (const child of root._children ?? []) {
      const found = findById(child, targetId);
      if (found) return found;
    }
    return null;
  }

  function collectText(root) {
    if (root == null) return "";
    if (typeof root === "string" || typeof root === "number") return String(root);
    return (root._children ?? []).map(collectText).join(" ");
  }

  class MockInputState {
    static new(opts = {}) { return new MockInputState(opts); }
    constructor(opts = {}) {
      this._val = opts.value ?? "";
      this._listeners = {};
    }
    value() { return this._val; }
    set_value(v, cx) {
      this._val = v;
      if (this._listeners.change) this._listeners.change({}, cx);
    }
    set_selected_range() {}
    on(ev, fn) { this._listeners[ev] = fn; }
    focus() {}
  }

  const herdrMock = {
    spaces: () => mockSpaces,
    machines: () => mockMachines,
    panes: () => mockPanes,
    focused: () => mockFocused,
    run: (action, args) => { runCalls.push({ action, args }); },
    openOverlay: (spec) => { overlayCalls.push(spec); },
    closeOverlay: (id) => { closedOverlays.push(id); },
    props: () => currentProps,
    exec: async (cmd, args, opts) => {
      if (cmd === "sh") {
        return { code: 0, stdout: "alpha/\nbeta/\n.hidden/\n", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
    home: () => "/home/developer",
    pickFolder: async () => "/home/developer/picked-project",
    window: { subscribe: () => () => {} },
    theme: () => new Proxy({}, { get: () => "#ffffff" }),
    shared: (k) => sharedStore.get(k),
    setShared: (k, v) => { sharedStore.set(k, v); },
    layout: () => ({ id: "sidebar", size: { px: 268 } }),
    nextCommand: () => new Promise(() => {}),
  };

  globalThis.localStorage = {
    getItem: (k) => localStore.get(k) ?? null,
    setItem: (k, v) => { localStore.set(k, String(v)); },
  };

  // Transform ESM imports/exports in mods/arc-sidebar/main.js to run in a Function
  const transformed = modSource
    .replace(/import\s*\{[^}]+\}\s*from\s*"\.\/multi-workspace.js";/, "const MultiWorkspace = class {}; ")
    .replace(/import\s*\{[^}]+\}\s*from\s*"\.\/workspaces.js";/, "const { createGitClient, workspaceForSpace, workspaceContainsPath } = __workspaceTools;")
    .replace(/import\s*\{[^}]+\}\s*from\s*"gpui-kit";/, "const { View, div, svg, image } = __gpuiKit;")
    .replace(/import\s*\{[^}]+\}\s*from\s*"gpui-base";/, "const { v_flex, h_flex, InputState, Input, Scrollbar } = __gpuiBase;")
    .replace(/import\s*\{[\s\S]*?\}\s*from\s*"herdr";/, "const { spaces, machines, panes, focused, run, openOverlay, closeOverlay, props, exec, home, pickFolder, window, theme, shared, setShared, layout } = __herdr;")
    .replace(/export\s+default\s+class\s+ArcSidebar\s+extends\s+View/, "class ArcSidebar extends View") + "\nreturn ArcSidebar;";

  const gpuiKitMock = {
    View: class {
      constructor(cx) {
        if (typeof this.init === "function") this.init(currentProps, cx);
      }
    },
    div: () => makeElement("div"),
    svg: () => makeElement("svg"),
    image: () => makeElement("image"),
  };
  const gpuiBaseMock = {
    v_flex: () => makeElement("v_flex"),
    h_flex: () => makeElement("h_flex"),
    InputState: MockInputState,
    Input: { new: () => makeElement("input") },
    Scrollbar: { vertical: () => makeElement("scrollbar") },
  };

  const fn = new Function("__gpuiKit", "__gpuiBase", "__herdr", "__workspaceTools", transformed);
  const RegisteredView = fn(gpuiKitMock, gpuiBaseMock, herdrMock, { createGitClient, workspaceForSpace, workspaceContainsPath });
  assert.ok(RegisteredView, "ArcSidebar View must be defined");

  const mockCx = {
    notify() {},
    stop_propagation() {},
    focus_handle: () => ({ focus() {} }),
    timer: { after: () => {} },
    spawn: (cb) => { cb(mockCx); },
  };

  // Test 5a: Clicking "#arc-new-space" opens folder-picker dialog without creating a terminal
  currentProps = {};
  const sidebar = new RegisteredView(mockCx);
  let tree = sidebar.render();
  const newSpaceBtn = findById(tree, "arc-new-space");
  assert.ok(newSpaceBtn, "#arc-new-space button should exist");
  newSpaceBtn._handlers.click({}, mockCx);
  assert.equal(runCalls.length, 0, "Clicking new workspace button must NOT run space.new or tab.new");
  assert.equal(overlayCalls.length, 1, "Clicking new workspace button must open folder-picker overlay");
  assert.equal(overlayCalls[0].props.mode, "folder-picker");

  // Test 5b: Confirming folder-picker creates a persistent workspace with 0 terminals
  currentProps = { mode: "folder-picker", machine: null, overlay: "ov-1" };
  const pickerView = new RegisteredView(mockCx);
  pickerView.pathInput.set_value("/home/developer/my-workspace", mockCx);
  pickerView.nameInput.set_value("My Custom WS", mockCx);
  const pickerTree = pickerView.render();
  const confirmBtn = findById(pickerTree, "fp-confirm");
  assert.ok(confirmBtn, "#fp-confirm button should exist in folder picker");
  confirmBtn._handlers.click({}, mockCx);

  assert.equal(runCalls.length, 0, "Confirming workspace in picker must NOT launch a terminal");
  const savedWs = sharedStore.get("arc.workspaces");
  assert.equal(savedWs.length, 1, "Workspace should be saved in shared('arc.workspaces')");
  assert.equal(savedWs[0].path, "/home/developer/my-workspace");
  assert.equal(savedWs[0].name, "My Custom WS");

  // Test 5c: Empty workspace renders in sidebar even with 0 live spaces/terminals
  currentProps = {};
  tree = sidebar.render();
  const sidebarText = collectText(tree);
  assert.ok(sidebarText.includes("My Custom WS"), "Sidebar should display saved workspace with 0 terminals");

  // Test 5d: Clicking '+' on empty workspace spawns a terminal via space.new
  // Find the add terminal button on the workspace row
  const findAddBtn = (node) => {
    if (!node || typeof node !== "object") return null;
    if (typeof node._id === "string" && node._id.startsWith("arc-add-")) return node;
    for (const c of node._children ?? []) {
      const r = findAddBtn(c);
      if (r) return r;
    }
    return null;
  };
  const addTermBtn = findAddBtn(tree);
  assert.ok(addTermBtn, "Workspace row must have a '+' add terminal button");
  addTermBtn._handlers.click({}, mockCx);
  assert.equal(runCalls.length, 1, "Clicking '+' on empty workspace should invoke run()");
  assert.equal(runCalls[0].action, "space.new");
  assert.equal(runCalls[0].args.folder, "/home/developer/my-workspace");

  // Test 5e: Terminal cd into subdirectory stays grouped under workspace's space.folder
  mockSpaces = [
    { id: "sp-1", machine: null, folder: "/home/developer/my-workspace", name: "my-workspace", active: true }
  ];
  mockPanes = [
    {
      space: "sp-1",
      tab: "tab-1",
      pane: "pane-1",
      terminal: "term-1",
      mod: "terminal",
      cwd: "/home/developer/my-workspace/src/deep/subdir",
      title: "zsh"
    }
  ];
  tree = sidebar.render();
  const countFolders = (node) => {
    if (!node || typeof node !== "object") return 0;
    let count = typeof node._id === "string" && node._id.startsWith("arc-f-") ? 1 : 0;
    for (const c of node._children ?? []) count += countFolders(c);
    return count;
  };
  assert.equal(
    countFolders(tree),
    1,
    "Terminal cd into a subdirectory must NOT split out a second workspace folder"
  );

  // Test 5f: Closing all terminals keeps the workspace in the sidebar
  mockSpaces = [];
  mockPanes = [];
  tree = sidebar.render();
  assert.equal(
    countFolders(tree),
    1,
    "Workspace must remain in the sidebar after all its terminals are closed"
  );

  // Test 5g: Removing workspace via space-menu deletes it from persistent storage
  currentProps = {
    mode: "space-menu",
    overlay: "ov-menu",
    workspaceKey: "/home/developer/my-workspace",
    machine: null,
    path: "/home/developer/my-workspace",
    label: "My Custom WS",
    spaceId: null,
    spaceIds: [],
  };
  const menuView = new RegisteredView(mockCx);
  menuView.runSpaceMenuItem("remove-workspace");
  assert.equal(sharedStore.get("arc.workspaces").length, 0, "Workspace should be removed from storage");

  // Test 5h: New terminal is not filed into a workspace, even when its folder matches one
  mockSpaces = [];
  mockPanes = [];
  runCalls.length = 0;
  overlayCalls.length = 0;
  tree = sidebar.render();
  const emptyTerm = findById(tree, "arc-empty-terminal");
  assert.ok(emptyTerm, "Empty sidebar should offer a terminal that is not a workspace");
  const headerTerm = findById(tree, "arc-new-terminal");
  assert.ok(headerTerm, "#arc-new-terminal button should exist beside Add workspace");
  sharedStore.set("arc.workspaces", [{
    key: "/home/developer/my-workspace",
    machine: null,
    path: "/home/developer/my-workspace",
    name: "My Custom WS",
  }]);
  headerTerm._handlers.click({}, mockCx);
  assert.equal(overlayCalls.length, 0, "New terminal must not open the workspace picker");
  assert.equal(runCalls.length, 1, "New terminal should invoke run()");
  assert.equal(runCalls[0].action, "space.new");
  assert.equal(runCalls[0].args.machine, "");
  assert.equal(runCalls[0].args.folder, undefined, "A free terminal must not be given a workspace folder");

  mockSpaces = [{
    id: "sp-loose",
    machine: null,
    folder: "/home/developer/my-workspace",
    name: "scratch",
    tabs: [{ id: "tab-l", index: 0 }],
  }];
  mockPanes = [{
    space: "sp-loose",
    tab: "tab-l",
    pane: "pane-l",
    terminal: "term-l",
    title: "scratch-shell",
  }];
  tree = sidebar.render();
  const savedAfter = sharedStore.get("arc.workspaces");
  assert.equal(savedAfter.length, 1, "A free terminal must not create another workspace");
  assert.deepEqual(sharedStore.get("arc.looseSpaces"), ["sp-loose"]);
  assert.equal(sharedStore.get("arc.pendingLooseTerminal"), null);
  const ids = [];
  const walkIds = (node) => {
    if (!node || typeof node !== "object") return;
    if (typeof node._id === "string") ids.push(node._id);
    for (const child of node._children ?? []) walkIds(child);
  };
  walkIds(tree);
  const folderAt = ids.findIndex((id) => id.startsWith("arc-f-"));
  const termAt = ids.findIndex((id) => id.startsWith("arc-t-"));
  assert.ok(termAt >= 0, "Free terminal should render as its own row");
  assert.ok(folderAt >= 0, "The existing workspace folder should still render");
  assert.ok(termAt < folderAt, "Free terminal should sit outside the workspace folder");
  assert.equal(ids.filter((id) => id.startsWith("arc-t-")).length, 1, "Free terminal should not also be listed inside the workspace");

  // Test 5i: Deleting a terminal or workspace must not switch the sidebar to another machine.
  mockMachines = [{ name: null, layout: "ready" }, { name: "remote", layout: "ready" }];
  mockSpaces = [
    {
      id: "sp-local",
      machine: null,
      folder: "/home/developer/local-app",
      name: "local-app",
      active: false,
      tabs: [{ id: "tab-local", index: 0 }],
    },
    {
      id: "sp-remote",
      machine: "remote",
      folder: "/home/dev/remote-app",
      name: "remote-app",
      active: true,
      tabs: [{ id: "tab-remote", index: 0 }],
    },
    {
      id: "sp-remote-2",
      machine: "remote",
      folder: "/home/dev/other",
      name: "other-remote",
      active: false,
      tabs: [{ id: "tab-remote-2", index: 0 }],
    },
  ];
  mockPanes = [
    { tab: "tab-local", pane: "pane-local", terminal: "term-local", title: "local-shell" },
    { tab: "tab-remote", pane: "pane-remote", terminal: "term-remote", title: "remote-shell" },
    { tab: "tab-remote-2", pane: "pane-remote-2", terminal: "term-remote-2", title: "other-shell" },
  ];
  mockFocused = { space: "sp-remote", terminal: "term-remote" };
  sharedStore.set("arc.workspaces", [
    { key: "/home/developer/local-app", machine: null, path: "/home/developer/local-app", name: "local-app" },
    { key: "/home/dev/remote-app", machine: "remote", path: "/home/dev/remote-app", name: "remote-app" },
    { key: "/home/dev/other", machine: "remote", path: "/home/dev/other", name: "other-remote" },
  ]);
  sharedStore.set("arc.looseSpaces", []);
  sharedStore.set("arc.removedSpaces", []);
  tree = sidebar.render();
  assert.equal(sidebar.picked, "remote", "Focus on a remote terminal selects that machine");
  assert.ok(collectText(tree).includes("other-remote"), "Sidebar lists the focused machine");
  assert.ok(!collectText(tree).includes("local-app"), "Sidebar hides other machines' workspaces");
  assert.equal(sharedStore.get("arc.selectedWorkspaceByMachine").remote, "remote::/home/dev/remote-app");

  mockSpaces = mockSpaces.filter((s) => s.id !== "sp-remote");
  mockPanes = mockPanes.filter((p) => p.terminal !== "term-remote");
  mockFocused = { space: "sp-local", terminal: "term-local" };
  runCalls.length = 0;
  tree = sidebar.render();
  assert.equal(sidebar.picked, "remote", "Closing a terminal must keep the sidebar on that machine");
  assert.ok(collectText(tree).includes("other-remote"), "A remaining workspace on that machine stays listed");
  assert.ok(!collectText(tree).includes("local-app"), "The sidebar must not follow focus onto another machine");
  assert.equal(
    runCalls.some((call) => call.action === "space.select"),
    false,
    "A close must not jump to another space on the same machine",
  );

  mockFocused = { space: "sp-remote-2", terminal: "term-remote-2" };
  tree = sidebar.render();
  assert.equal(sidebar.picked, "remote", "Settling on the remaining space stays on that machine");
  assert.equal(sharedStore.get("arc.selectedWorkspaceByMachine").remote, "remote::/home/dev/other", "The workspace in focus becomes that machine's workspace");

  mockFocused = { space: "sp-local", terminal: "term-local" };
  tree = sidebar.render();
  assert.equal(sidebar.picked, null, "Focusing a terminal that is still open follows that machine");
  assert.equal(sharedStore.get("arc.selectedWorkspace"), "::/home/developer/local-app", "Switching machines switches to that machine's workspace");
  assert.equal(sharedStore.get("arc.selectedWorkspaceByMachine").remote, "remote::/home/dev/other", "The other machine keeps its own workspace");
  assert.equal(sharedStore.get("arc.selectedWorkspaceByMachine")[""], "::/home/developer/local-app");

  mockFocused = { space: "sp-remote-2", terminal: "term-remote-2" };
  tree = sidebar.render();
  assert.equal(sidebar.picked, "remote");

  mockSpaces = mockSpaces.filter((s) => s.id !== "sp-remote-2");
  mockPanes = mockPanes.filter((p) => p.terminal !== "term-remote-2");
  mockFocused = {};
  tree = sidebar.render();
  mockFocused = { space: "sp-local", terminal: "term-local" };
  runCalls.length = 0;
  tree = sidebar.render();
  assert.equal(sidebar.picked, "remote", "Removing the last workspace must not switch machines");
  assert.ok(!collectText(tree).includes("local-app"), "An empty machine stays selected after its workspace is removed");
  assert.equal(
    runCalls.some((call) => call.action === "space.select"),
    false,
    "With nothing left on this machine, do not select another machine's space",
  );

  sharedStore.set("arc.workspaces", [{
    id: "multi-1", kind: "multi", key: "multi:multi-1", machine: null,
    name: "Cross-project task", path: "/tasks/payment", rootPath: "/tasks/payment",
    mode: "link", status: "ready", projects: [{ alias: "web" }, { alias: "api" }], spaceIds: [],
  }]);
  mockSpaces = [{ id: "sp-multi", machine: null, folder: "/tasks/payment", tabs: [{ id: "tab-multi" }] }];
  mockPanes = [{ tab: "tab-multi", terminal: "term-multi", cwd: "/projects/web", title: "task shell" }];
  mockFocused = { space: "sp-multi", terminal: "term-multi" };
  sidebar.picked = null;
  sidebar.seenFocus = undefined;
  tree = sidebar.render();
  assert.equal(sharedStore.get("arc.workspaces").length, 1, "Multi-project root must not create a duplicate single-folder workspace");
  assert.deepEqual(sharedStore.get("arc.workspaces")[0].spaceIds, ["sp-multi"], "Terminal membership is persisted by workspace ID");
  assert.equal(sharedStore.get("arc.selectedWorkspace"), "::multi:multi-1");
  assert.match(collectText(tree), /Cross-project task/);
  mockSpaces[0].folder = "/projects/web";
  tree = sidebar.render();
  assert.equal(sharedStore.get("arc.workspaces").length, 1, "Persisted membership survives a changed terminal directory");
  assert.equal(sharedStore.get("arc.selectedWorkspace"), "::multi:multi-1");
  findById(tree, "arc-new-multi")._handlers.click({}, mockCx);
  assert.equal(overlayCalls.at(-1).props.mode, "multi-workspace");

  console.log("✓ arc-sidebar workspace & terminal separation validated");
}

{
  const valid = { machine: "remote", mode: "ssh", target: "dev@box", localPort: "8080", remoteHost: "127.0.0.1", remotePort: "3000" };
  const rule = { ...forwarding.validateRule(valid), id: "test" };
  assert.equal(rule.localPort, 8080);
  for (const value of ["0", "65536", "1.5", "3e3", "3000;id", ""]) {
    assert.throws(() => forwarding.validateRule({ ...valid, localPort: value }));
    assert.throws(() => forwarding.validateRule({ ...valid, remotePort: value }));
  }
  for (const target of ["-oProxyCommand=whoami", "-Fx@host", "host;id", "host other", "user@-host"]) {
    assert.throws(() => forwarding.validateRule({ ...valid, target }));
  }
  assert.throws(() => forwarding.validateRule({ ...valid, machine: "" }), /请选择远端机器/);
  assert.throws(() => forwarding.validateRule({ ...valid, remoteHost: "localhost:22" }));
  const ipv6 = forwarding.validateRule({ ...valid, target: "dev@[::1]", remoteHost: "[::1]" });
  assert.ok(forwarding.forwardCommand(ipv6).includes("127.0.0.1:8080:[::1]:3000"));
  assert.deepEqual(forwarding.machineConnection({ via: true, target: "tailscale ssh dev@box" }), { mode: "tailscale", target: "dev@box" });
  assert.equal(forwarding.machineConnection({ via: true, target: "custom exec box" }).target, "");
  assert.deepEqual(forwarding.forwardCommand({ ...rule, mode: "tailscale" }).slice(0, 3), ["tailscale", "ssh", "dev@box"]);
  assert.ok(forwarding.startArgs(rule).includes("--no-parent"));
  assert.ok(!forwarding.startArgs(rule).includes("--keep"));
  assert.equal(forwarding.connectionReady("HERDR_PORT_FORWARD_READY\r\n"), true);
  assert.equal(forwarding.connectionReady("LocalCommand=echo HERDR_PORT_FORWARD_READY"), false);

  const source = fs.readFileSync(path.join(rootDir, "mods/port-forward/panel.js"), "utf8")
    .replace(/^import .*;\r?\n/gm, "")
    .replace("export class PortForwardController", "return class PortForwardController");
  const store = new Map();
  let live = [];
  let output = "HERDR_PORT_FORWARD_READY\n";
  let nextAddress = 1;
  let rejectStart = false;
  let rejectKill = false;
  const machineList = [{ name: "remote", target: "dev@box" }, { name: "other", target: "tailscale ssh dev@other", via: true }];
  let holdList = null;
  const calls = [];
  const host = {
    hc: async (args) => {
      calls.push(args);
      let data;
      if (args[0] === "machine") data = { machines: machineList };
      else if (args[0] === "ls") {
        if (holdList) {
          const hold = holdList;
          holdList = null;
          return hold;
        }
        data = { terminals: structuredClone(live) };
      } else if (args[0] === "run") {
        if (rejectStart) return { code: 1, stderr: "ssh missing", stdout: "" };
        const terminal = { address: `t${nextAddress++}`, state: "live" };
        live.push(terminal);
        data = terminal;
      } else if (args[0] === "read") data = { text: output };
      else if (args[0] === "kill") {
        if (rejectKill) return { code: 1, stderr: "cannot stop previous tunnel", stdout: "" };
        live = live.map((item) => item.address === args[1] ? { ...item, state: "finished" } : item);
        data = { ok: true };
      } else throw new Error(`Unexpected command: ${args}`);
      return { code: 0, stdout: JSON.stringify(data), stderr: "" };
    },
    shared: (key) => store.get(key),
    setShared: (key, value) => store.set(key, value),
    spaces: () => [], focused: () => null,
  };
  const InputState = { new: ({ value }) => ({ value: () => value, set_value: (next) => { value = next; }, on() {} }) };
  const bindings = { View: class {}, InputState, ...host, ...forwarding };
  const PortForward = new Function(...Object.keys(bindings), source)(...Object.values(bindings));
  const tasks = [];
  const cx = { focus_handle: () => ({ focus() {} }), notify() {}, timer: { every() {} }, spawn: (fn) => tasks.push(fn(cx)) };
  const flush = async () => { while (tasks.length) await tasks.shift(); };
  const view = new PortForward(null, cx);
  await flush();
  view.fields.localPort.set_value("8080");
  view.fields.remotePort.set_value("3000");
  view.add(cx);
  assert.equal(store.get(forwarding.RULES_KEY).length, 1);
  const saved = () => store.get(forwarding.RULES_KEY)[0];
  view.act(saved(), "start", cx);
  view.act(saved(), "start", cx);
  await flush();
  assert.equal(calls.filter((args) => args[0] === "run").length, 1, "Double-click must only start one process");
  assert.equal(view.processes[saved().id].ready, true);
  assert.equal(saved().readyTerminal, saved().terminal);
  output = "recent output without readiness marker";
  const reopened = new PortForward(null, cx);
  await flush();
  assert.equal(reopened.processes[saved().id].ready, true, "Reopening preserves confirmed readiness");
  reopened.act(saved(), "remove", cx);
  await flush();
  assert.equal(store.get(forwarding.RULES_KEY).length, 1, "A live forwarding rule cannot be deleted");
  reopened.act(saved(), "stop", cx);
  await flush();
  assert.equal(saved().terminal, null);
  assert.equal(live[0].state, "finished");
  rejectStart = true;
  view.act(saved(), "start", cx);
  await flush();
  assert.match(saved().error, /ssh missing/);
  assert.equal(saved().terminal, null, "A launch failure must not save a process address");
  rejectStart = false;
  output = "waiting for authentication";
  view.act(saved(), "start", cx);
  await flush();
  assert.equal(view.processes[saved().id].ready, false, "A restarted process must not inherit readiness");
  output = "bind: Address already in use";
  live = live.map((item) => ({ ...item, state: "finished" }));
  view.refresh(cx);
  await flush();
  assert.match(view.processes[saved().id].text, /Address already in use/);

  let release;
  const stale = { code: 0, stdout: JSON.stringify({ terminals: structuredClone(live) }), stderr: "" };
  holdList = new Promise((resolve) => { release = resolve; });
  view.refresh(cx);
  view.act(saved(), "start", cx);
  await tasks[tasks.length - 1];
  release(stale);
  await flush();
  assert.equal(view.processes[saved().id].address, saved().terminal, "A stale refresh must not hide a newly started process");
  assert.equal(view.processes[saved().id].state, "live");
  assert.equal(view.fields.target, undefined, "The SSH target must not be editable");
  view.selectMachine(machineList[1], cx);
  view.fields.localPort.set_value("8080");
  view.fields.remotePort.set_value("4000");
  view.add(cx);
  view.fields.localPort.set_value("8081");
  view.fields.remotePort.set_value("4000");
  view.add(cx);
  assert.equal(store.get(forwarding.RULES_KEY).length, 3, "Different machines may save the same local port");
  const [first, second, separate] = store.get(forwarding.RULES_KEY);
  const getRule = (id) => store.get(forwarding.RULES_KEY).find((item) => item.id === id);
  view.act(separate, "start", cx);
  await flush();
  const separateTerminal = getRule(separate.id).terminal;
  const firstTerminal = getRule(first.id).terminal;
  const switchCalls = calls.length;
  view.act(second, "start", cx);
  await flush();
  assert.equal(getRule(first.id).terminal, null, "The previous rule on the same local port must be stopped");
  assert.equal(live.find((item) => item.address === firstTerminal).state, "finished");
  assert.ok(getRule(second.id).terminal, "The later forwarding rule must be started");
  assert.equal(getRule(separate.id).terminal, separateTerminal, "A different local port must keep running");
  const switching = calls.slice(switchCalls);
  assert.ok(switching.findIndex((args) => args[0] === "kill") < switching.findIndex((args) => args[0] === "run"), "The old listener must close before starting the new one");
  view.act(getRule(first.id), "start", cx);
  reopened.act(getRule(second.id), "start", cx);
  await flush();
  assert.equal(getRule(first.id).terminal, null, "Rapid starts from multiple controllers must run in request order");
  assert.ok(getRule(second.id).terminal, "The last requested rule must win");
  const secondTerminal = getRule(second.id).terminal;
  rejectKill = true;
  const startsBeforeFailure = calls.filter((args) => args[0] === "run").length;
  view.act(getRule(first.id), "start", cx);
  await flush();
  assert.match(getRule(first.id).error, /cannot stop previous tunnel/);
  assert.equal(getRule(second.id).terminal, secondTerminal);
  assert.equal(calls.filter((args) => args[0] === "run").length, startsBeforeFailure, "A stop failure must prevent a competing listener");
  rejectKill = false;
  view.act(getRule(second.id), "stop", cx);
  await flush();
  machineList[1].target = "tailscale ssh updated@other";
  view.act(getRule(second.id), "start", cx);
  await flush();
  assert.equal(getRule(second.id).target, "updated@other", "Starting must use the current machine connection configuration");
  assert.equal(getRule(second.id).mode, "tailscale");
  for (const rule of [...store.get(forwarding.RULES_KEY)]) {
    view.act(rule, "stop", cx);
    await flush();
    view.act(rule, "remove", cx);
    await flush();
  }
  assert.deepEqual(store.get(forwarding.RULES_KEY), []);
  const callCount = calls.length;
  new PortForward({ section: "look" }, cx, true);
  await flush();
  assert.equal(calls.length, callCount, "An inactive settings tab must not start polling");
  console.log("✓ port forwarding validation, lifecycle, readiness persistence & refresh races validated");
}

{
  const original = `import { View } from "gpui-kit";
import { theme } from "herdr";
const SECTIONS = [{ id: "machines", title: "Machines", icon: "server" },];
class Settings extends View {
  init(_props, cx) { this.machineNotice = null; }
  select(s, cx) {
    this.handle.focus();
    if (s.id === "machines") cx.notify();
  }
  render() { return this.section === "look" ? null : this.section === "machines"
    ? this.machines(t) : null; }
}`;
  for (const source of [original, original.replace('const SECTIONS = [', 'const SECTIONS = [{ id: "tailscale", title: "Tailscale", icon: "tailscale" },')]) {
    const patched = patchPortForwardSettings(source);
    assert.match(patched, /title: "端口转发"/);
    assert.match(patched, /new PortForwardController\(this, cx, true\)/);
    assert.match(patched, /this\.portForward\.refresh\(cx, true\)/);
    assert.match(patched, /this\.portForward\.render\(\)/);
    assert.equal(patchPortForwardSettings(patched), patched, "Repeated patching must not duplicate the tab");
    const withCaddy = patchCaddySettings(patched);
    assert.match(withCaddy, /title: "Caddy 反代"/);
    assert.match(withCaddy, /new CaddyController\(this, cx, true\)/);
    assert.match(withCaddy, /this\.caddy\.refresh\(cx, true\)/);
    assert.match(withCaddy, /this\.caddy\.render\(\)/);
    assert.equal(patchCaddySettings(withCaddy), withCaddy, "Repeated Caddy patching must not duplicate the tab");
    new Function(withCaddy.replace(/^import .*;\r?\n/gm, ""));
  }
  assert.throws(() => patchPortForwardSettings("class ChangedSettings {}"), /Settings 结构已变化/);
  assert.throws(() => patchCaddySettings("class ChangedSettings {}"), /Settings 结构已变化/);
  const files = new Map([
    ["/app/frame/settings/main.js", original.replace('const SECTIONS = [', 'const SECTIONS = [{ id: "tailscale", title: "Tailscale", icon: "tailscale" },')],
    ["/app/mods/tailscale/panel.js", "tailscale panel"],
    ["/app/mods/tailscale/tailscale.svg", "<svg/>"],
    ["/app/mods/port-forward/panel.js", "forwarding panel"],
    ["/app/mods/port-forward/forward.js", "forwarding helpers"],
  ]);
  const syncSource = fs.readFileSync(path.join(rootDir, "mods/tailscale/settings-sync.js"), "utf8")
    .replace(/^import .*;\r?\n/gm, "").replace(/^export /gm, "");
  let writes = 0;
  const notices = [];
  const ensurePatched = new Function("appHome", "readTextFile", "writeTextFile", "patchPortForwardSettings", "notify", `${syncSource}\nreturn ensureSettingsPatched;`)(
    () => "/app",
    async (file) => files.get(file) ?? null,
    async (file, value, expected) => {
      assert.equal(files.get(file) ?? null, expected);
      files.set(file, value);
      writes++;
    },
    patchPortForwardSettings,
    (notice) => notices.push(notice),
  );
  assert.equal(await ensurePatched({}), true, "Startup must restore the forwarding tab even when Tailscale already exists");
  assert.equal(files.get("/app/frame/settings/port-forward.js"), "forwarding panel");
  const firstWrites = writes;
  assert.equal(await ensurePatched({}), false);
  assert.equal(writes, firstWrites, "An unchanged sync must not reload settings repeatedly");
  files.set("/app/frame/settings/main.js", original);
  files.delete("/app/mods/port-forward/panel.js");
  assert.equal(await ensurePatched({}), true);
  assert.match(files.get("/app/frame/settings/main.js"), /id: "tailscale"/, "A missing forwarding module must not block Tailscale restoration");
  assert.equal(notices.length, 1);
  assert.equal(notices[0].level, "error", "A failed forwarding sync must be visible");
  console.log("✓ settings tab insertion, startup restoration & idempotence validated");
}

// 8. Validate Caddy reverse proxy & HTTPS mod (validation, Caddyfile generation, auto-download, hot-reload)
{
  const r1 = caddy.validateRoute({
    domain: "app.localhost",
    upstream: "3000",
    tlsMode: "internal",
    note: "Frontend",
  });
  assert.equal(r1.domain, "app.localhost");
  assert.equal(r1.upstream, "127.0.0.1:3000");
  assert.equal(r1.tlsMode, "internal");
  assert.equal(caddy.routeUrl(r1), "https://app.localhost");

  const r2 = caddy.validateRoute({
    domain: "dev.tail1234.ts.net:8443",
    upstream: "https://127.0.0.1:9443",
    tlsMode: "auto",
    insecureUpstream: true,
  });
  assert.equal(r2.domain, "dev.tail1234.ts.net:8443");
  assert.equal(r2.upstream, "https://127.0.0.1:9443");
  assert.equal(r2.tlsMode, "auto");
  assert.equal(r2.insecureUpstream, true);

  const r3 = caddy.validateRoute({
    domain: ":8080",
    upstream: "[::1]:4000",
    tlsMode: "http",
  });
  assert.equal(r3.domain, ":8080");
  assert.equal(caddy.formatSiteAddress(r3), "http://:8080");
  assert.equal(caddy.routeUrl(r3), "http://localhost:8080");

  // Reject invalid / injection inputs
  assert.throws(() => caddy.validateRoute({ domain: ":8443", upstream: "3000", tlsMode: "internal" }), /启用 HTTPS 时需要指定域名/);
  assert.throws(() => caddy.validateRoute({ domain: "bad.localhost { respond 200 }", upstream: "3000" }));
  assert.throws(() => caddy.validateRoute({ domain: "app.localhost", upstream: "127.0.0.1:99999" }));

  const caddyfile = caddy.buildCaddyfile([r1, r2, r3, { ...r1, domain: "disabled.localhost", enabled: false }], { adminPort: 2019 });
  assert.match(caddyfile, /admin 127\.0\.0\.1:2019/);
  assert.match(caddyfile, /app\.localhost \{\n  tls internal\n  reverse_proxy 127\.0\.0\.1:3000\n\}/);
  assert.match(caddyfile, /dev\.tail1234\.ts\.net:8443 \{\n  reverse_proxy https:\/\/127\.0\.0\.1:9443 \{\n    transport http \{\n      tls_insecure_skip_verify\n    \}\n  \}\n\}/);
  assert.match(caddyfile, /http:\/\/:8080 \{\n  reverse_proxy \[::1\]:4000\n\}/);
  assert.ok(!caddyfile.includes("disabled.localhost"), "Disabled routes must be omitted from Caddyfile");

  // Auto-download command generation across platforms
  const winDl = caddy.downloadCaddyCommand("C:/Users/dev/.config/herdr-app", "windows", "x64");
  assert.equal(winDl.command, "powershell.exe");
  assert.equal(winDl.binPath, "C:/Users/dev/.config/herdr-app/bin/caddy.exe");
  assert.equal(winDl.url, "https://caddyserver.com/api/download?os=windows&arch=amd64");

  const macDl = caddy.downloadCaddyCommand("/Users/dev/.config/herdr-app", "macos", "arm64");
  assert.equal(macDl.command, "sh");
  assert.equal(macDl.binPath, "/Users/dev/.config/herdr-app/bin/caddy");
  assert.equal(macDl.url, "https://caddyserver.com/api/download?os=darwin&arch=arm64");

  assert.equal(caddy.parseCaddyVersion("v2.8.4 h1:q3pe0wpBj1OcHFZ3n/1nl4V4bxBrYoSoab7rL9BMYNk=\n"), "v2.8.4");
  assert.equal(caddy.serverReady('{"level":"info","msg":"serving initial configuration"}'), true);

  // Controller lifecycle: auto-download on start, Caddyfile writing, hot-reload on route mutation
  const panelSource = fs.readFileSync(path.join(rootDir, "mods/caddy/panel.js"), "utf8")
    .replace(/^import .*;\r?\n/gm, "")
    .replace(/^import \{[\s\S]*?\} from ".*";\r?\n/gm, "")
    .replace(/^export function /gm, "function ")
    .replace("export class CaddyController", "return class CaddyController");

  const store = new Map();
  const files = new Map();
  const execCalls = [];
  const hcCalls = [];
  let binInstalled = false;
  let liveServer = null;
  let liveTunnels = [];
  const machineList = [{ name: "gpu-box", target: "tailscale ssh dev@gpu-box", via: true }];

  const host = {
    exec: async (cmd, args) => {
      execCalls.push([cmd, args]);
      if (args?.[0] === "version") {
        if (!binInstalled) return { code: 1, stdout: "", stderr: "not found" };
        return { code: 0, stdout: "v2.8.4 h1:abc\n", stderr: "" };
      }
      if (cmd === "powershell.exe" || cmd === "sh") {
        binInstalled = true;
        return { code: 0, stdout: "v2.8.4\n", stderr: "" };
      }
      if (args?.[0] === "reload") {
        return { code: 0, stdout: "", stderr: "" };
      }
      if (args?.[0] === "trust") {
        return { code: 0, stdout: "trusted", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
    hc: async (args) => {
      hcCalls.push(args);
      if (args[0] === "machine") {
        return { code: 0, stdout: JSON.stringify({ machines: machineList }), stderr: "" };
      }
      if (args[0] === "ls") {
        if (args.includes("mod=caddy-tunnel")) {
          return { code: 0, stdout: JSON.stringify({ terminals: liveTunnels }), stderr: "" };
        }
        return { code: 0, stdout: JSON.stringify({ terminals: liveServer ? [liveServer] : [] }), stderr: "" };
      }
      if (args[0] === "run") {
        if (args.includes("mod=caddy-tunnel")) {
          const term = { address: `t-tun-${liveTunnels.length + 1}`, state: "live" };
          liveTunnels.push(term);
          return { code: 0, stdout: JSON.stringify(term), stderr: "" };
        }
        liveServer = { address: "t-caddy-1", state: "live" };
        return { code: 0, stdout: JSON.stringify(liveServer), stderr: "" };
      }
      if (args[0] === "read") {
        const text = String(args[1]).startsWith("t-tun-")
          ? "HERDR_CADDY_TUNNEL_READY\n"
          : "serving initial configuration\n";
        return { code: 0, stdout: JSON.stringify({ text }), stderr: "" };
      }
      if (args[0] === "kill") {
        if (liveServer?.address === args[1]) liveServer = null;
        liveTunnels = liveTunnels.filter((t) => t.address !== args[1]);
        return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: "" };
      }
      throw new Error(`Unexpected hc call: ${args}`);
    },
    theme: () => ({}),
    shared: (k) => store.get(k),
    setShared: (k, v) => store.set(k, v),
    props: () => ({}),
    closeOverlay: () => {},
    run: () => {},
    notify: () => {},
    window: () => ({ platform: "windows" }),
    appHome: () => "/app",
    readTextFile: async (p) => files.get(p) ?? null,
    writeTextFile: async (p, content) => { files.set(p, content); },
    process: { platform: "win32", arch: "x64" },
    div: () => ({}),
    v_flex: () => ({}),
    h_flex: () => ({}),
    Input: { new: () => ({}) },
    InputState: { new: ({ value }) => ({ value: () => value, set_value: (next) => { value = next; }, on() {} }) },
    ...caddy,
  };

  const CaddyController = new Function(...Object.keys(host), panelSource)(...Object.values(host));
  const tasks = [];
  const cx = { focus_handle: () => ({ focus() {} }), notify() {}, timer: { every() {} }, spawn: (fn) => tasks.push(fn(cx)) };
  const flush = async () => { while (tasks.length) await tasks.shift(); };

  const ctrl = new CaddyController(null, cx);
  await flush();
  assert.equal(ctrl.binary.installed, false, "Initially Caddy binary is not installed");
  assert.equal(ctrl.machines.length, 1, "Remote machines must be loaded");

  // Starting server when binary is missing should auto-download Caddy and start server
  ctrl.act("start", cx);
  await flush();
  assert.equal(binInstalled, true, "Starting Caddy must auto-download binary if missing");
  assert.equal(ctrl.binary.installed, true);
  assert.equal(ctrl.binary.version, "v2.8.4");
  assert.equal(ctrl.server?.state, "live");
  assert.equal(ctrl.server?.ready, true);
  assert.ok(files.has("/app/data/Caddyfile"), "Caddyfile must be written before starting");

  // Adding a local route while server is live should write Caddyfile and trigger hot reload
  ctrl.fields.domain.set_value("api.localhost");
  ctrl.fields.upstream.set_value("4000");
  ctrl.addRoute(cx);
  await flush();
  assert.equal(store.get(caddy.ROUTES_KEY).length, 1);
  assert.match(files.get("/app/data/Caddyfile"), /api\.localhost/);
  assert.ok(execCalls.some(([, args]) => args?.[0] === "reload"), "Adding a route while running must hot-reload Caddy");

  // Adding a remote machine route auto-generates domain (if omitted), starts SSH tunnel, and proxies to local tunnel port
  ctrl.selectMachine("gpu-box", cx);
  ctrl.fields.domain.set_value("");
  ctrl.fields.upstream.set_value("3000");
  ctrl.addRoute(cx);
  await flush();
  assert.equal(store.get(caddy.ROUTES_KEY).length, 2);
  const remoteRoute = store.get(caddy.ROUTES_KEY)[1];
  assert.equal(remoteRoute.domain, "gpu-box-3000.localhost");
  assert.equal(remoteRoute.machine, "gpu-box");
  assert.equal(remoteRoute.tunnelPort, 21000);
  assert.equal(liveTunnels.length, 1, "Remote route must automatically start an SSH tunnel when Caddy is running");
  assert.match(files.get("/app/data/Caddyfile"), /gpu-box-3000\.localhost \{\n  tls internal\n  reverse_proxy 127\.0\.0\.1:21000\n\}/);

  // Stop server also tears down remote tunnels
  ctrl.act("stop", cx);
  await flush();
  assert.equal(ctrl.server, null);
  assert.equal(liveTunnels.length, 0, "Stopping Caddy must stop managed SSH tunnels");
  console.log("✓ Caddy reverse proxy & HTTPS mod (auto-download, remote machine SSH tunnel, Caddyfile, lifecycle & hot-reload) validated");
}

fs.rmSync(tempDir, { recursive: true, force: true });
console.log("All tests passed!");

