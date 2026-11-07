import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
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
  };

  globalThis.localStorage = {
    getItem: (k) => localStore.get(k) ?? null,
    setItem: (k, v) => { localStore.set(k, String(v)); },
  };

  // Transform ESM imports/exports in mods/arc-sidebar/main.js to run in a Function
  const transformed = modSource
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

  const fn = new Function("__gpuiKit", "__gpuiBase", "__herdr", transformed);
  const RegisteredView = fn(gpuiKitMock, gpuiBaseMock, herdrMock);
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

  mockSpaces = mockSpaces.filter((s) => s.id !== "sp-remote");
  mockPanes = mockPanes.filter((p) => p.terminal !== "term-remote");
  mockFocused = { space: "sp-local", terminal: "term-local" };
  runCalls.length = 0;
  tree = sidebar.render();
  assert.equal(sidebar.picked, "remote", "Closing a terminal must keep the sidebar on that machine");
  assert.ok(collectText(tree).includes("other-remote"), "A remaining workspace on that machine stays listed");
  assert.ok(!collectText(tree).includes("local-app"), "The sidebar must not follow focus onto another machine");
  assert.ok(
    runCalls.some((call) => call.action === "space.select" && call.args.id === "sp-remote-2"),
    "Focus should move to a remaining space on the same machine",
  );

  mockFocused = { space: "sp-remote-2", terminal: "term-remote-2" };
  tree = sidebar.render();
  assert.equal(sidebar.picked, "remote", "Settling on the remaining space stays on that machine");

  mockFocused = { space: "sp-local", terminal: "term-local" };
  tree = sidebar.render();
  assert.equal(sidebar.picked, null, "Focusing a terminal that is still open follows that machine");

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

  console.log("✓ arc-sidebar workspace & terminal separation validated");
}

fs.rmSync(tempDir, { recursive: true, force: true });
console.log("All tests passed!");

