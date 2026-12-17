import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { promisify } from "node:util";
import { createGitClient, createWorkspaceClient } from "../mods/arc-sidebar/workspaces.js";
import { workspaceCommand } from "../mods/arc-sidebar/workspace-commands.js";
import { normFolder } from "../mods/arc-sidebar/folder-picker.js";
import { HerdrAppClient, parsePngDimensions } from "../mcp/app-client.js";
import { resolveFolderPath } from "../mcp/arc-cli.js";
import { HcClient } from "../mcp/hc-client.js";
import { createMcpServer, startHttpServer, startStdioServer } from "../mcp/protocol.js";
import { createHerdrTools } from "../mcp/tools.js";

const execFileAsync = promisify(execFile);
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "herdr-mcp-test-")));
const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "MCP Test",
  GIT_AUTHOR_EMAIL: "mcp@example.test",
  GIT_COMMITTER_NAME: "MCP Test",
  GIT_COMMITTER_EMAIL: "mcp@example.test",
};

const runExec = async (cmd, args, options = {}) => {
  try {
    const res = await execFileAsync(cmd, args, { cwd: options.cwd, env: gitEnv, maxBuffer: 8 * 1024 * 1024, timeout: 30000 });
    return { ...res, code: 0 };
  } catch (err) {
    if (typeof err.code === "number") return { code: err.code, stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
    throw err;
  }
};

// Minimal valid 1x1 PNG buffer (width=320, height=180 header in IHDR)
function makeFakePng(width = 320, height = 180) {
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

async function testWorkspaceCommandExtensions() {
  const fakeHome = path.join(temp, "home");
  const repoA = path.join(temp, "repo-a");
  const repoB = path.join(temp, "repo-b");
  const storagePath = path.join(temp, "multi-store");
  fs.mkdirSync(fakeHome, { recursive: true });
  for (const dir of [repoA, repoB]) {
    fs.mkdirSync(dir, { recursive: true });
    await runExec("git", ["-C", dir, "init", "-b", "main"]);
    fs.writeFileSync(path.join(dir, "README.md"), `# ${path.basename(dir)}\n`);
    await runExec("git", ["-C", dir, "add", "."]);
    await runExec("git", ["-C", dir, "commit", "-m", "init"]);
  }

  const saved = [];
  const openSpaces = new Map(); // wsKey -> [spaceIds]
  const closedCalls = [];
  const renamedSpaces = [];
  const operate = createWorkspaceClient(runExec);
  const git = createGitClient(runExec, fakeHome);
  const fakeAgents = async () => [
    { key: "claude", name: "Claude Code", installed: true, run: ["claude"] },
    { key: "codex", name: "Codex", installed: true, run: ["codex", "--no-daemon"] },
    { key: "missing", name: "Missing", installed: false, run: ["missing"] },
  ];

  const deps = {
    list: () => saved.map((w) => ({ ...w })),
    store: {
      save(ws) {
        const key = `multi:${ws.id}`;
        const next = { ...ws, key };
        const idx = saved.findIndex((item) => item.key === key && (item.machine ?? null) === (ws.machine ?? null));
        if (idx >= 0) saved[idx] = next;
        else saved.push(next);
        return next;
      },
      remove(ws) {
        const idx = saved.findIndex((item) => item.key === (ws.key ?? `multi:${ws.id}`));
        if (idx >= 0) saved.splice(idx, 1);
      },
      hasTerminals: (ws) => (openSpaces.get(ws.key ?? `multi:${ws.id}`)?.length ?? 0) > 0,
    },
    operate,
    terminal: async () => ({}),
    git,
    agents: fakeAgents,
    spacesFor: (ws) => [...(openSpaces.get(ws.key) ?? [])],
    checkFolder: async (folder) => {
      if (!fs.existsSync(folder)) throw new Error("找不到文件夹：" + folder);
      return fs.realpathSync(folder);
    },
    addSingle: (machine, folderPath, customName, _select, origin = "") => {
      const key = normFolder(machine, folderPath);
      let item = saved.find((w) => (w.machine ?? null) === (machine ?? null) && w.key === key);
      if (!item) {
        item = { key, machine: machine ?? null, path: folderPath, name: customName || "", ...(origin ? { origin } : {}) };
        saved.push(item);
      } else if (customName !== undefined) {
        item.name = customName;
      }
      return { ...item };
    },
    renameSingle: (ws, newName, spaceIds) => {
      const item = saved.find((w) => w.key === ws.key);
      item.name = newName;
      for (const id of spaceIds) renamedSpaces.push({ id, name: newName });
      return { ...item };
    },
    removeSingle: (ws, spaceIds) => {
      const idx = saved.findIndex((w) => w.key === ws.key);
      if (idx >= 0) saved.splice(idx, 1);
      if (spaceIds.length) closedCalls.push(...spaceIds);
    },
    closeSpaces: (spaceIds) => {
      closedCalls.push(...spaceIds);
      for (const [k, ids] of openSpaces.entries()) {
        openSpaces.set(k, ids.filter((id) => !spaceIds.includes(id)));
      }
    },
  };

  // 1. Create single plain workspace
  const single = await workspaceCommand({ action: "create-single", machine: null, folder: repoA, name: "单仓库", origin: "agent" }, deps);
  assert.equal(single.kind, "single");
  assert.equal(single.name, "单仓库");
  assert.equal(single.path, repoA);
  assert.equal(single.origin, "agent");

  // 2. Create single git worktree workspace
  const singleWt = await workspaceCommand({
    action: "create-single",
    machine: null,
    folder: repoA,
    branch: "feat/mcp-single",
    name: "单仓工作树",
    origin: "agent",
  }, deps);
  assert.equal(singleWt.kind, "single");
  assert.equal(singleWt.worktree.branch, "feat/mcp-single");
  assert.equal(singleWt.origin, "agent");
  assert.ok(fs.existsSync(singleWt.path));

  // 3. Create multi link workspace
  const multi = await workspaceCommand({
    action: "create",
    machine: null,
    folders: [repoA, repoB],
    name: "双仓联调",
    storagePath,
    bases: {},
    origin: "agent",
  }, deps);
  assert.equal(multi.status, "ready");
  assert.equal(multi.mode, "link");
  assert.equal(multi.origin, "agent");
  assert.ok(multi.projects.every((project) => project.origin === "agent"));

  // 4. list-all sees both single and multi
  const all = await workspaceCommand({ action: "list-all", allMachines: true, kind: "all" }, deps);
  assert.equal(all.length, 3);
  assert.equal(all.filter((w) => w.kind === "single").length, 2);
  assert.equal(all.filter((w) => w.kind === "multi").length, 1);

  assert.equal((await workspaceCommand({ action: "show", target: single.key }, deps)).kind, "single");
  assert.equal((await workspaceCommand({ action: "show", target: multi.key }, deps)).id, multi.id);

  // 5. agents action returns installed agents only
  const agentList = await workspaceCommand({ action: "agents", machine: null }, deps);
  assert.deepEqual(agentList.agents.map((a) => a.key), ["claude", "codex"]);

  // 6. prepare-launch on multi link workspace appends --add-dir for Claude, rejects Codex
  const claudeLaunch = await workspaceCommand({ action: "prepare-launch", machine: null, target: "双仓联调", agent: "claude" }, deps);
  assert.equal(claudeLaunch.agent.key, "claude");
  assert.ok(claudeLaunch.agent.argv.includes("--add-dir"));
  assert.ok(claudeLaunch.agent.argv.includes(repoA));
  assert.ok(claudeLaunch.agent.argv.includes(repoB));
  await assert.rejects(
    () => workspaceCommand({ action: "prepare-launch", machine: null, target: "双仓联调", agent: "codex" }, deps),
    /Claude Code/,
  );

  // 7. rename-single & remove-single terminal guard + close-terminals
  openSpaces.set(single.key, ["sp-single-1"]);
  await workspaceCommand({ action: "rename-single", machine: null, target: "单仓库", name: "单仓库改名" }, deps);
  assert.deepEqual(renamedSpaces, [{ id: "sp-single-1", name: "单仓库改名" }]);
  await assert.rejects(
    () => workspaceCommand({ action: "remove-single", machine: null, target: "单仓库改名", closeTerminals: false }, deps),
    /关闭工作区中打开的终端/,
  );
  const removedSingle = await workspaceCommand({ action: "remove-single", machine: null, target: "单仓库改名", closeTerminals: true }, deps);
  assert.deepEqual(removedSingle.closedSpaces, ["sp-single-1"]);
  assert.ok(closedCalls.includes("sp-single-1"));

  // Cleanup git worktree created during test
  await runExec("git", ["-C", repoA, "worktree", "remove", "--force", singleWt.path]);
}

async function testHcClientAndAppClientGuards() {
  assert.deepEqual(parsePngDimensions(makeFakePng(640, 480)), { width: 640, height: 480 });
  assert.deepEqual(parsePngDimensions(Buffer.from("not-png")), { width: null, height: null });
  assert.equal(resolveFolderPath("~/demo", "ubuntu", "/Users/test"), "~/demo");
  assert.throws(() => resolveFolderPath("relative/path", "ubuntu", "/Users/test"), /远程路径/);

  // Fake hc executable script (speaks JSON-RPC 2.0 on stdin/stdout)
  const fakeHc = path.join(temp, "fake-hc.mjs");
  fs.writeFileSync(fakeHc, `#!/usr/bin/env node
let buf = "";
process.stdin.on("data", (chunk) => {
  buf += chunk.toString("utf8");
  const lines = buf.split("\\n");
  buf = lines.pop();
  for (const line of lines) {
    if (!line.trim()) continue;
    const req = JSON.parse(line);
    if (req.method === "hello") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { version: "0.1.23", generation: 1 } }) + "\\n");
    } else if (req.method === "terminal.get" && req.params.terminal === "missing") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32000, message: "not found", data: { kind: "not_found", hint: "run hc ls" } } }) + "\\n");
    } else {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { echoed: req.method, params: req.params } }) + "\\n");
    }
  }
});
`, { mode: 0o755 });

  const hc = new HcClient({ hcBin: fakeHc });
  try {
    const [r1, r2] = await Promise.all([
      hc.call("machine.list", {}),
      hc.call("terminal.get", { terminal: "t1" }),
    ]);
    assert.equal(r1.echoed, "machine.list");
    assert.equal(r2.params.terminal, "t1");
    await assert.rejects(() => hc.call("terminal.get", { terminal: "missing" }), /\[not_found\] not found/);
    await assert.rejects(() => hc.call("server.stop", {}), /安全限制/);
  } finally {
    await hc.close();
  }

  const app = new HerdrAppClient({ appBin: "false" });
  await assert.rejects(() => app.doCommand("app.quit", {}), /安全限制/);
  await assert.rejects(() => app.doCommand("window.close", {}), /安全限制/);
}

async function testHcRecovery() {
  const fakeHc = path.join(temp, "unstable-hc.mjs");
  const log = path.join(temp, "requests");
  fs.writeFileSync(fakeHc, `#!/usr/bin/env node
import fs from "node:fs";
import { createInterface } from "node:readline";
const log = process.env.REQUEST_LOG;
for await (const line of createInterface({ input: process.stdin })) {
  const { method, id, params } = JSON.parse(line);
  const first = !fs.existsSync(log);
  if (method !== "hello") fs.appendFileSync(log, method + "\\n");
  if ((method === "terminal.read" && first) || method === "terminal.send") process.exit(2);
  if (method === "terminal.wait") await new Promise(() => {});
  const bytes = Buffer.from(JSON.stringify({ id, result: { method, text: "中文" } }) + "\\n");
  const at = bytes.indexOf("中") + 1;
  process.stdout.write(bytes.subarray(0, at));
  await new Promise(resolve => setTimeout(resolve, 4));
  process.stdout.write(bytes.subarray(at));
}
`, { mode: 0o755 });
  const hc = new HcClient({ hcBin: fakeHc, env: { ...process.env, REQUEST_LOG: log } });
  try {
    assert.equal((await hc.call("terminal.read")).text, "中文");
    await assert.rejects(hc.call("terminal.send"), /执行结果未知/);
    assert.deepEqual(fs.readFileSync(log, "utf8").trim().split("\n"),
      ["terminal.read", "terminal.read", "terminal.send"]);
    const wait = assert.rejects(hc.call("terminal.wait", {}, { timeoutMs: 250 }), /超时/);
    assert.equal((await hc.call("machine.list")).method, "machine.list");
    await wait;
    assert.equal((await hc.call("terminal.get")).method, "terminal.get");
    hc.maxConnections = 2;
    const burst = await Promise.all(Array.from({ length: 10 }, () => hc.call("machine.list")));
    assert.equal(burst.filter(row => row.method === "machine.list").length, 10);
  } finally {
    await hc.close();
  }
}

async function testConcurrentStdio() {
  const input = new PassThrough();
  const output = new PassThrough();
  let release, finish;
  const waiting = new Promise(resolve => { release = resolve; });
  const drained = new Promise(resolve => { finish = resolve; });
  const server = createMcpServer({ tools: [{ name: "hold", execute: () => waiting }] });
  const lines = [];
  output.on("data", chunk => lines.push(JSON.parse(chunk)));
  startStdioServer(server, { input, output, onClose: finish });
  input.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "hold" } }) + "\n");
  const bytes = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: "查询", method: "ping" }) + "\n");
  const at = bytes.indexOf("查") + 1;
  input.write(bytes.subarray(0, at));
  input.end(bytes.subarray(at));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(lines.map(line => line.id), ["查询"]);
  release({ content: [] });
  await drained;
  assert.deepEqual(lines.map(line => line.id), ["查询", 1]);
}

async function testTerminalRouting() {
  const calls = [];
  const terminals = [
    { address: "omarchy/t1p", labels: { "herdr.space": "sp1" }, status: { app: "codex", state: "idle" } },
    { address: "t2", labels: { "herdr.space": "sp1" } },
  ];
  const hc = {
    async call(method, params) {
      calls.push([method, params]);
      if (method === "terminal.list") return { terminals };
      if (method === "terminal.wait") throw new Error("lost connection");
      if (method === "terminal.run") return { address: "t55" };
      if (params.terminal === "t1p") throw Object.assign(new Error("missing"), { kind: "not_found" });
      return { text: "ok" };
    },
  };
  const arc = {
    async call(req) {
      if (req.action === "list-all") return [
        { name: "remote", machine: "omarchy", openSpaceIds: ["omarchy/sp1"] },
        { name: "herdr", machine: null, openSpaceIds: ["sp1"] },
      ];
      assert.equal(req.action, "prepare-launch");
      return { machine: null, path: "/code/herdr", spaceId: "sp1" };
    },
  };
  const app = {
    async doCommand(command, args) {
      calls.push([command, args]);
      return { terminal: "t3" };
    },
  };
  const server = createMcpServer({ tools: createHerdrTools({ hc, arc, app }) });
  let id = 0;
  async function call(args, name = "herdr_terminal") {
    const { result } = await server.handleMessage({
      jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args },
    });
    const text = result.content[0].text;
    if (result.isError) throw new Error(text);
    return JSON.parse(text);
  }
  assert.deepEqual((await call({ action: "list", workspace: "herdr" })).terminals.map(t => t.terminal), ["t2"]);
  const remote = await call({ action: "list", workspace: "remote" });
  assert.equal(remote.count, 1);
  assert.equal(remote.terminals[0].terminal, "omarchy/t1p");
  assert.equal(remote.terminals[0].agent, "codex");
  assert.equal((await call({ what: "workspaces", include_terminals: true }, "herdr_inspect")).workspaces[0].terminals.length, 1);
  assert.equal((await call({ action: "read", terminal: "t1p" })).terminal, "omarchy/t1p");
  assert.equal((await call({ what: "terminal", terminal: "t1p" }, "herdr_inspect")).terminal, "omarchy/t1p");
  await assert.rejects(call({ action: "read", terminal: "t1p", machine: "" }), /missing/);
  terminals.push({ address: "ubuntu/t1p" });
  await assert.rejects(call({ action: "read", terminal: "t1p" }), /omarchy\/t1p.*ubuntu\/t1p/);
  const send = { action: "send", terminal: "t1p", text: "你好", request_id: "send1" };
  const before = calls.length;
  await assert.rejects(call(send), /missing/);
  await assert.rejects(call(send), /missing/);
  assert.equal(calls.length, before + 1);
  await Promise.all([1, 2].map(() => call({ ...send, machine: "omarchy", request_id: "send2" })));
  assert.equal(calls.length, before + 2);
  assert.equal(calls.at(-1)[1].terminal, "omarchy/t1p");
  await assert.rejects(call({ ...send, terminal: "ubuntu/t1p", machine: "omarchy" }), /不一致/);
  const launch = { workspace: "herdr", request_id: "new1", wait: true };
  const started = await call({ action: "create", ...launch });
  assert.equal(started.terminal, "t3");
  assert.equal(started.wait.error, "lost connection");
  const labelCall = calls.find(([method, params]) => method === "terminal.label" && params.terminal === "t3");
  assert.deepEqual(labelCall?.[1]?.labels, { "herdr.origin": "agent" });
  assert.deepEqual(await call({ action: "new", ...launch }), started);
  assert.deepEqual(await call(launch, "herdr_agent_start"), started);
  assert.equal(calls.filter(([cmd]) => cmd === "tab.new").length, 1);
  await assert.rejects(call({ action: "new", ...launch, task: "different" }), /request_id/);
  const headless = await call({ action: "create", headless: true, machine: "ubuntu" });
  assert.equal(headless.terminal, "ubuntu/t55");
  const runCall = calls.find(([method]) => method === "terminal.run");
  assert.deepEqual(runCall?.[1]?.labels, { "herdr.origin": "agent" });
  await assert.rejects(call({ action: "create", text: "wrong key" }), /task/);
  await assert.rejects(call({ action: "close" }), /herdr_close/);
}

async function testMcpToolsAndTransports() {
  const calls = [];
  const fakePng = makeFakePng(800, 500);
  const openSpaces = [{ id: "sp1", name: "herdr", folder: "/code/herdr", machine: null, active: true, tabs: [] }];

  const mockHc = {
    async call(method, params) {
      calls.push(["hc", method, params]);
      if (method === "machine.list") return { machines: [{ name: "ubuntu", state: "connected" }] };
      if (method === "templates.list") return { templates: [{ name: "reviewer", description: "Code review" }] };
      if (method === "terminal.run") return { terminal: "t99", first_message: { sent: true } };
      if (method === "terminal.list") return { terminals: [{ id: "t99", status: "idle" }] };
      if (method === "terminal.get") return { id: params.terminal, state: "live", status: "idle" };
      if (method === "terminal.read") return { text: "hello from agent\n", incomplete: false };
      if (method === "terminal.send") return { sent: true, status: "idle" };
      if (method === "terminal.keys") return { ok: true };
      if (method === "terminal.interrupt") return { observed: "idle" };
      if (method === "terminal.wait") return { ended: true, status: "idle" };
      if (method === "terminal.kill") return { state: "finished", exit_code: 0 };
      if (method === "terminal.rm") return { removed: true };
      return {};
    },
  };

  const mockApp = {
    async status() {
      calls.push(["app", "status"]);
      return { layout: "arc", space: "sp1", tab: "tb1", focused_pane: "p1", overlays: [], errors: [] };
    },
    async ls() {
      calls.push(["app", "ls"]);
      return { spaces: openSpaces };
    },
    async doCommand(cmd, args) {
      calls.push(["app", cmd, args]);
      if (cmd === "space.new") return { space: "sp-new", tab: "tb-new", pane: "p-new", terminal: "t-new" };
      if (cmd === "tab.new") return { tab: "tb-2", pane: "p-2", terminal: "t-2" };
      if (cmd === "terminal.kill" && args.terminal === "t-headless") throw new Error("no pane");
      return { ok: true };
    },
    async shot({ savePath, includeImage }) {
      calls.push(["app", "shot", { savePath, includeImage }]);
      return {
        width: 800,
        height: 500,
        bytes: fakePng.length,
        mimeType: "image/png",
        path: savePath || null,
        base64: includeImage ? fakePng.toString("base64") : null,
      };
    },
  };

  const mockArc = {
    async call(req) {
      calls.push(["arc", req.action, req]);
      if (req.action === "list-all") {
        return [
          { kind: "single", key: "/code/herdr", path: "/code/herdr", name: "herdr", machine: null, openSpaceIds: ["sp1"] },
          { kind: "multi", id: "m1", key: "multi:m1", rootPath: "/ws/m1", path: "/ws/m1", name: "联调", machine: null, mode: "link", status: "ready", openSpaceIds: [] },
        ];
      }
      if (req.action === "agents") return { machine: req.machine, agents: [{ key: "claude", name: "Claude Code", run: ["claude"] }] };
      if (req.action === "create-single") return { kind: "single", key: req.folder, path: req.folder, name: req.name || "", machine: req.machine };
      if (req.action === "create") return { kind: "multi", id: "m2", key: "multi:m2", rootPath: "/ws/m2", status: "ready", mode: req.branch ? "worktree" : "link" };
      if (req.action === "prepare-launch") {
        return {
          machine: null,
          workspace: { kind: "multi", id: "m1", key: "multi:m1", name: "联调" },
          path: "/ws/m1",
          customName: "联调",
          spaceId: null,
          openSpaceIds: [],
          agent: req.agent ? { key: "claude", name: "Claude Code", argv: ["claude", "--add-dir", "/code/a"] } : null,
        };
      }
      if (req.action === "close-terminals") return { closedSpaces: ["sp1"] };
      if (req.action === "delete") return { id: "m1", rootPath: "/ws/m1", action: "delete" };
      return { ok: true };
    },
  };

  const tools = createHerdrTools({ hc: mockHc, app: mockApp, arc: mockArc, homeDir: "/Users/test" });
  const mcp = createMcpServer({ name: "herdr-mcp", version: "0.1.0", tools });

  // 1. Test stdio transport
  const input = new PassThrough();
  const output = new PassThrough();
  const lines = [];
  output.on("data", (chunk) => {
    for (const line of chunk.toString("utf8").split("\n").filter(Boolean)) lines.push(JSON.parse(line));
  });
  let finish;
  const drained = new Promise(resolve => { finish = resolve; });
  const stdio = startStdioServer(mcp, { input, output, onClose: finish });
  input.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }) + "\n");
  input.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  input.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n");
  input.write(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "herdr_screenshot", arguments: {} } }) + "\n");
  input.end("bad-json\n");
  await drained;
  stdio.close();
  // Concurrent responses are correlated by id, including the null parse-error id.
  lines.sort((a, b) => (a.id ?? Infinity) - (b.id ?? Infinity));

  assert.equal(lines.length, 4);
  assert.equal(lines[0].result.protocolVersion, "2025-06-18");
  assert.equal(lines[1].result.tools.length, 7);
  const byName = new Map(lines[1].result.tools.map((t) => [t.name, t]));
  for (const safe of ["herdr_inspect", "herdr_workspace", "herdr_agent_start", "herdr_terminal", "herdr_focus", "herdr_screenshot"]) {
    assert.equal(byName.get(safe).annotations.destructiveHint, false);
  }
  assert.equal(byName.get("herdr_close").annotations.destructiveHint, true);
  assert.equal(lines[2].result.content.length, 2);
  assert.equal(lines[2].result.content[1].type, "image");
  assert.equal(lines[2].result.content[1].mimeType, "image/png");
  assert.equal(lines[3].error.code, -32700);

  // 2. Test Streamable HTTP + Legacy SSE + Origin guard
  const httpSrv = await startHttpServer(mcp, { host: "127.0.0.1", port: 0 });
  try {
    const health = await fetch(httpSrv.healthUrl).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.tools, 7);

    // Foreign Origin must be rejected with 403
    const evil = await fetch(httpSrv.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    assert.equal(evil.status, 403);

    // Initialize session on /mcp
    const initRes = await fetch(httpSrv.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 10, method: "initialize", params: { protocolVersion: "2025-06-18" } }),
    });
    assert.equal(initRes.status, 200);
    const sessionId = initRes.headers.get("mcp-session-id");
    assert.ok(sessionId);

    const postMcp = async (body, extraHeaders = {}) => {
      const res = await fetch(httpSrv.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Mcp-Session-Id": sessionId, ...extraHeaders },
        body: JSON.stringify(body),
      });
      return { status: res.status, headers: res.headers, text: await res.text() };
    };

    const notif = await postMcp({ jsonrpc: "2.0", method: "notifications/initialized" });
    assert.equal(notif.status, 202);

    const callTool = async (name, args = {}) => {
      const { status, text } = await postMcp({
        jsonrpc: "2.0",
        id: Math.floor(Math.random() * 100000),
        method: "tools/call",
        params: { name, arguments: args },
      });
      assert.equal(status, 200);
      const parsed = JSON.parse(text);
      return parsed.result;
    };

    // Full end-to-end tool flow over Streamable HTTP
    const statusRes = await callTool("herdr_inspect", { what: "status", include_terminals: true });
    assert.ok(!statusRes.isError);
    assert.equal(JSON.parse(statusRes.content[0].text).window.layout, "arc");

    const agentsRes = await callTool("herdr_inspect", { what: "agents" });
    assert.equal(JSON.parse(agentsRes.content[0].text).agents[0].key, "claude");

    const wsListRes = await callTool("herdr_inspect", { what: "workspaces" });
    assert.equal(JSON.parse(wsListRes.content[0].text).count, 2);

    const termListRes = await callTool("herdr_inspect", { what: "terminals" });
    assert.equal(JSON.parse(termListRes.content[0].text).terminals[0].id, "t99");

    const termGetRes = await callTool("herdr_inspect", { what: "terminal", terminal: "t99" });
    assert.equal(JSON.parse(termGetRes.content[0].text).id, "t99");

    const wsCreateRes = await callTool("herdr_workspace", { action: "create", folders: ["/a", "/b"], name: "联调" });
    assert.equal(JSON.parse(wsCreateRes.content[0].text).id, "m2");
    const wsCreateCall = calls.find(([kind, action]) => kind === "arc" && action === "create");
    assert.equal(wsCreateCall?.[2]?.origin, "agent");

    const startRes = await callTool("herdr_agent_start", { workspace: "联调", agent: "claude", task: "总结架构", focus: false });
    const started = JSON.parse(startRes.content[0].text);
    assert.equal(started.terminal, "t-new");
    assert.ok(started.argv.includes("--add-dir"));
    const labelCall = calls.find(([kind, method, params]) => kind === "hc" && method === "terminal.label" && params.terminal === "t-new");
    assert.deepEqual(labelCall?.[2]?.labels, { "herdr.origin": "agent" });

    const headlessRes = await callTool("herdr_agent_start", { folder: "/a", argv: ["claude"], task: "check", headless: true });
    assert.equal(JSON.parse(headlessRes.content[0].text).terminal, "t99");
    const runCall = calls.find(([kind, method]) => kind === "hc" && method === "terminal.run");
    assert.deepEqual(runCall?.[2]?.labels, { "herdr.origin": "agent" });

    const sendRes = await callTool("herdr_terminal", { action: "send", terminal: "t-new", text: "运行测试", wait: true });
    assert.equal(JSON.parse(sendRes.content[0].text).sent, true);

    const keysRes = await callTool("herdr_terminal", { action: "keys", terminal: "t-new", keys: ["enter"] });
    assert.equal(JSON.parse(keysRes.content[0].text).ok, true);

    const intRes = await callTool("herdr_terminal", { action: "interrupt", terminal: "t-new" });
    assert.equal(JSON.parse(intRes.content[0].text).observed, "idle");

    const waitRes = await callTool("herdr_terminal", { action: "wait", terminal: "t-new", timeout: 10 });
    assert.equal(JSON.parse(waitRes.content[0].text).ended, true);

    const readRes = await callTool("herdr_terminal", { action: "read", terminal: "t-new", lines: 50 });
    assert.match(JSON.parse(readRes.content[0].text).text, /hello from agent/);

    const focusRes = await callTool("herdr_focus", { workspace: "herdr" });
    assert.equal(JSON.parse(focusRes.content[0].text).space, "sp1");

    // Non-destructive tools reject close/delete actions
    const wsRejectDel = await callTool("herdr_workspace", { action: "delete", target: "联调" });
    assert.equal(wsRejectDel.isError, true);
    const termRejectClose = await callTool("herdr_terminal", { action: "close", terminal: "t-new" });
    assert.equal(termRejectClose.isError, true);

    // Fallback kill to herdr-core when terminal has no pane (via herdr_close)
    const closeHeadless = await callTool("herdr_close", { action: "terminal", terminal: "t-headless", remove_record: true });
    const closedData = JSON.parse(closeHeadless.content[0].text);
    assert.equal(closedData.via, "herdr-core");
    assert.equal(closedData.removed, true);

    // Delete multi workspace requires confirm: true (via herdr_close)
    const delFail = await callTool("herdr_close", { action: "workspace_delete", target: "联调" });
    assert.equal(delFail.isError, true);
    assert.match(delFail.content[0].text, /confirm: true/);

    const delOk = await callTool("herdr_close", { action: "workspace_delete", target: "联调", confirm: true });
    assert.ok(!delOk.isError);
    assert.equal(JSON.parse(delOk.content[0].text).action, "delete");

    // SSE-only Accept on POST /mcp returns SSE event
    const sseOnly = await postMcp({ jsonrpc: "2.0", id: 77, method: "ping" }, { Accept: "text/event-stream" });
    assert.match(sseOnly.headers.get("content-type"), /text\/event-stream/);
    assert.match(sseOnly.text, /event: message/);

    // DELETE session invalidates subsequent calls with that sessionId
    const delSession = await fetch(httpSrv.url, { method: "DELETE", headers: { "Mcp-Session-Id": sessionId } });
    assert.equal(delSession.status, 204);
    const afterDelete = await postMcp({ jsonrpc: "2.0", id: 78, method: "ping" });
    assert.equal(afterDelete.status, 404);

    // Legacy SSE transport (/sse + /messages)
    await new Promise((resolve, reject) => {
      const req = http.get(httpSrv.sseUrl, (res) => {
        let buf = "";
        let endpointPath = null;
        res.on("data", async (chunk) => {
          buf += chunk.toString("utf8");
          if (!endpointPath) {
            const match = buf.match(/event: endpoint\ndata: ([^\n]+)\n/);
            if (match) {
              endpointPath = match[1];
              const msgUrl = new URL(endpointPath, httpSrv.sseUrl).toString();
              const postRes = await fetch(msgUrl, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ jsonrpc: "2.0", id: 501, method: "ping" }),
              });
              assert.equal(postRes.status, 202);
            }
          }
          const msgMatch = buf.match(/event: message\ndata: ([^\n]+)\n/);
          if (msgMatch) {
            const reply = JSON.parse(msgMatch[1]);
            assert.equal(reply.id, 501);
            assert.deepEqual(reply.result, {});
            req.destroy();
            resolve();
          }
        });
        res.on("error", reject);
      });
      req.on("error", (err) => {
        if (err.code !== "ECONNRESET") reject(err);
      });
    });
  } finally {
    await httpSrv.close();
  }
}

try {
  await testWorkspaceCommandExtensions();
  await testHcClientAndAppClientGuards();
  await testHcRecovery();
  await testConcurrentStdio();
  await testTerminalRouting();
  await testMcpToolsAndTransports();
  console.log("MCP protocol, clients, tools and workspace command tests passed");
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
