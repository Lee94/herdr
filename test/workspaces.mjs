import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { agentArguments, branchMenu, createGitClient, createWorkspaceClient, workspaceForSpace, workspaceContainsPath } from "../mods/arc-sidebar/workspaces.js";
import { workspaceBackend } from "../mods/arc-sidebar/workspace-backend.js";
import { defaultWorkspaceName, dirTarget, displayPath, normFolder, projectAliases } from "../mods/arc-sidebar/folder-picker.js";

const execute = promisify(execFile);
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "herdr-workspaces-")));
const env = { ...process.env, GIT_AUTHOR_NAME: "Workspace Test", GIT_AUTHOR_EMAIL: "workspace@example.test", GIT_COMMITTER_NAME: "Workspace Test", GIT_COMMITTER_EMAIL: "workspace@example.test" };
const exec = async (command, args, options = {}) => {
  try {
    const result = await execute(command, args, { cwd: options.cwd, env, maxBuffer: 8 * 1024 * 1024, timeout: 30000 });
    return { ...result, code: 0 };
  } catch (error) {
    if (error.code === "ENOENT") throw error;
    return { code: error.code, stdout: error.stdout, stderr: error.stderr };
  }
};
const operate = createWorkspaceClient(exec);
const gitClient = createGitClient(exec, temp);
const git = async (folder, ...args) => {
  const result = await exec("git", ["-C", folder, ...args]);
  assert.equal(result.code, 0, result.stderr);
  return result.stdout.trim();
};
const read = (ws) => JSON.parse(fs.readFileSync(path.join(ws.rootPath, ".herdr-workspace.json"), "utf8"));
const save = (ws) => fs.writeFileSync(path.join(ws.rootPath, ".herdr-workspace.json"), JSON.stringify(ws));
const storagePath = path.join(temp, "task folders");
const project = (sourcePath, alias) => ({ sourcePath, alias });

try {
  const frontend = path.join(temp, "frontend source");
  const backend = path.join(temp, "backend source");
  for (const folder of [frontend, backend]) {
    fs.mkdirSync(folder);
    await git(folder, "init", "-b", "main");
    fs.writeFileSync(path.join(folder, "file.txt"), "original\n");
    await git(folder, "add", "file.txt");
    await git(folder, "commit", "-m", "initial");
  }
  const projects = [project(frontend, "frontend"), project(backend, "backend")];
  const prepare = (extra = {}) => operate("prepare", { name: "Payment $(touch nope)", mode: "link", storagePath, projects, ...extra });

  for (const alias of ["..", ".", "AGENTS.md", "claude.MD", ".herdr-workspace.json", "a/b", "a\\b", "CON", "bad\nname"]) {
    await assert.rejects(() => prepare({ projects: [project(frontend, alias)] }), /别名/);
  }
  await assert.rejects(() => prepare({ projects: [project(frontend, "same"), project(backend, "SAME")] }), /别名/);
  await assert.rejects(() => prepare({ storagePath: path.join(frontend, "tasks") }), /不能位于被链接的项目/);
  await assert.rejects(() => prepare({ projects: [project("relative-folder", "web")] }), /绝对路径/);

  let linked = await prepare();
  assert.equal(linked.status, "incomplete");
  linked = await operate("apply", linked);
  assert.equal(linked.status, "ready");
  for (const item of linked.projects) {
    assert.equal(fs.lstatSync(item.path).isSymbolicLink(), true);
    assert.equal(fs.realpathSync(item.path), item.realPath);
  }
  fs.writeFileSync(path.join(linked.projects[0].path, "file.txt"), "edited through link\n");
  assert.equal(fs.readFileSync(path.join(frontend, "file.txt"), "utf8"), "edited through link\n");
  const rules = fs.readFileSync(path.join(linked.rootPath, "AGENTS.md"), "utf8");
  assert.match(rules, /会直接修改原项目/);
  assert.match(rules, /自身适用的指令文件/);
  assert.equal(rules, fs.readFileSync(path.join(linked.rootPath, "CLAUDE.md"), "utf8"));

  linked = await operate("update", { ...linked, name: "New name" });
  assert.match(fs.readFileSync(path.join(linked.rootPath, "CLAUDE.md"), "utf8"), /New name[\s\S]*frontend：\.\/frontend/);
  assert.equal(read(linked).name, "New name");
  // Descriptions are gone: ones an older version saved are dropped, and never written to the rules.
  const legacy = read(linked);
  legacy.description = "Old task";
  legacy.projects[0].description = "Old purpose";
  save(legacy);
  linked = await operate("inspect", linked);
  assert.equal(read(linked).description, undefined);
  assert.equal(read(linked).projects[0].description, undefined);
  assert.doesNotMatch(fs.readFileSync(path.join(linked.rootPath, "AGENTS.md"), "utf8"), /Old|用途/);
  assert.deepEqual(agentArguments({ run: ["claude"] }, linked), ["claude", "--add-dir", ...linked.projects.map((p) => p.realPath)]);
  assert.throws(() => agentArguments({ run: ["unknown-agent"] }, linked), /访问权限/);
  const persisted = { ...linked, spaceIds: ["space-1"] };
  assert.equal(workspaceForSpace({ id: "space-1" }, [persisted], "/elsewhere").id, linked.id);
  assert.equal(workspaceForSpace({ id: "space-2" }, [persisted], linked.rootPath).id, linked.id);
  assert.equal(workspaceForSpace({ id: "space-1", machine: "remote" }, [persisted], linked.rootPath), undefined);
  assert.equal(workspaceForSpace({ id: "child-space" }, [persisted], path.join(linked.rootPath, "frontend")).id, linked.id);
  assert.equal(workspaceContainsPath(persisted, linked.rootPath + "-other"), false);
  assert.equal(workspaceContainsPath({ rootPath: "C:\\Tasks\\Demo" }, "c:/tasks/demo/frontend"), true);

  fs.renameSync(frontend, frontend + " moved");
  linked = await operate("inspect", linked);
  assert.equal(linked.status, "incomplete");
  assert.equal(linked.projects[0].status, "failed");
  await assert.rejects(() => operate("repair-link", { ...linked, alias: "frontend", sourcePath: "" }), /需要源目录/);
  linked = await operate("repair-link", { ...linked, alias: "frontend", sourcePath: frontend + " moved" });
  assert.equal(linked.status, "ready");
  assert.equal(fs.realpathSync(linked.projects[0].path), frontend + " moved");
  fs.renameSync(frontend + " moved", frontend);
  linked = await operate("repair-link", { ...linked, alias: "frontend", sourcePath: frontend });
  linked = await operate("apply", linked);
  assert.equal(linked.status, "ready");

  const changedRule = path.join(linked.rootPath, "CLAUDE.md");
  fs.appendFileSync(changedRule, "User notes\n");
  linked = await operate("inspect", linked);
  assert.equal(linked.status, "ready");
  assert.match(linked.warning, /已保留/);
  assert.match(fs.readFileSync(changedRule, "utf8"), /User notes/);
  const reopened = await operate("import", { rootPath: linked.rootPath });
  assert.equal(reopened.id, linked.id);
  const storageAlias = path.join(temp, "storage-alias");
  fs.symlinkSync(storagePath, storageAlias);
  assert.equal((await operate("import", { rootPath: path.join(storageAlias, path.basename(linked.rootPath)) })).id, linked.id);
  fs.unlinkSync(storageAlias);
  await assert.rejects(() => operate("update", { ...linked, name: "Refused edit" }), /在 Herdr 之外被修改/);
  assert.equal(read(linked).name, "New name");
  await assert.rejects(() => operate("cleanup", linked), /外部编辑/);
  fs.writeFileSync(changedRule, fs.readFileSync(path.join(linked.rootPath, "AGENTS.md")));

  const extra = path.join(linked.rootPath, "user-notes.txt");
  fs.writeFileSync(extra, "keep me");
  await assert.rejects(() => operate("cleanup", linked), /额外文件/);
  fs.unlinkSync(extra);
  const replaced = linked.projects[0];
  fs.unlinkSync(replaced.path);
  fs.mkdirSync(replaced.path);
  await assert.rejects(() => operate("cleanup", linked), /已被替换/);
  fs.rmdirSync(replaced.path);
  fs.symlinkSync(replaced.realPath, replaced.path);
  await operate("cleanup", linked);
  assert.equal(fs.existsSync(linked.rootPath), false);
  assert.equal(fs.readFileSync(path.join(frontend, "file.txt"), "utf8"), "edited through link\n");
  console.log("Symlink workspaces: real edits, permissions, rules, identity, recovery and safe cleanup passed.");

  await assert.rejects(() => prepare({ mode: "worktree", branch: "main", projects: projects.map((p) => ({ ...p, existingBranch: true })) }), /已被其他工作树检出/);
  await assert.rejects(() => prepare({ mode: "worktree", branch: "task", projects: [project(frontend, "a"), project(frontend, "b")] }), /重复添加/);
  const plain = path.join(temp, "plain folder");
  fs.mkdirSync(plain);
  await assert.rejects(() => prepare({ mode: "worktree", branch: "task", projects: [project(plain, "plain")] }), /plain 不是 Git 仓库/);
  let task = await prepare({ mode: "worktree", branch: "payment-v2" });
  task = await operate("apply", task);
  assert.equal(task.status, "ready", JSON.stringify(task.projects));
  for (const item of task.projects) {
    assert.equal(fs.lstatSync(item.path).isSymbolicLink(), false);
    assert.equal(await git(item.path, "branch", "--show-current"), "payment-v2");
    assert.equal(fs.readFileSync(path.join(item.path, "file.txt"), "utf8"), "original\n");
  }
  assert.deepEqual(agentArguments({ run: ["another-agent", "--flag"] }, task), ["another-agent", "--flag"]);
  fs.writeFileSync(path.join(task.projects[0].path, "untracked.txt"), "preserve\n");
  await assert.rejects(() => operate("cleanup", task), /未提交或未跟踪/);
  assert.equal(fs.existsSync(task.projects[1].path), true);
  fs.unlinkSync(path.join(task.projects[0].path, "untracked.txt"));
  await operate("cleanup", task);
  assert.equal(fs.existsSync(task.rootPath), false);
  assert.equal(await git(frontend, "rev-parse", "--verify", "refs/heads/payment-v2"), await git(frontend, "rev-parse", "HEAD"));
  assert.equal(await git(frontend, "branch", "--show-current"), "main");

  await assert.rejects(() => prepare({ mode: "worktree", branch: "payment-v2", projects: projects.map((p) => ({ ...p, existingBranch: false })) }), /分支已存在/);
  // Not said either way, a branch that exists is checked out as it is.
  let existing = await prepare({ mode: "worktree", branch: "payment-v2" });
  assert.deepEqual(existing.projects.map((p) => p.existingBranch), [true, true]);
  existing = await operate("apply", existing);
  assert.equal(existing.status, "ready");
  await operate("cleanup", existing);
  console.log("Batch worktrees: branch validation, isolated contents, existing branches and dirty-worktree protection passed.");

  const solo = path.join(temp, "solo source");
  fs.mkdirSync(solo);
  await git(solo, "init", "-b", "main");
  fs.writeFileSync(path.join(solo, "file.txt"), "base\n");
  await git(solo, "add", "file.txt");
  await git(solo, "commit", "-m", "base");
  const baseCommit = await git(solo, "rev-parse", "HEAD");
  await git(solo, "update-ref", "refs/remotes/origin/main", baseCommit);
  await git(solo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  await git(solo, "checkout", "-b", "feature");
  await git(solo, "config", "branch.feature.remote", "origin");
  await git(solo, "config", "branch.feature.merge", "refs/heads/main");
  fs.writeFileSync(path.join(solo, "file.txt"), "feature\n");
  await git(solo, "commit", "-am", "feature work");
  const featureCommit = await git(solo, "rev-parse", "HEAD");

  const inspected = await gitClient.inspectRepo(solo, null);
  assert.equal(inspected.current, "feature");
  assert.equal(inspected.defaultBase, "origin/main");
  assert.ok(inspected.refs.some((ref) => ref.name === "origin/main" && ref.kind === "remote"));
  // A fork's second remote gets its own group in the base-branch dropdown, after origin.
  await git(solo, "update-ref", "refs/remotes/upstream/main", baseCommit);
  await git(solo, "update-ref", "refs/remotes/upstream/release/1.0", baseCommit);
  await git(solo, "config", "remote.upstream.url", "https://example.test/upstream.git");
  await git(solo, "config", "remote.upstream.fetch", "+refs/heads/*:refs/remotes/upstream/*");
  await git(solo, "config", "remote.origin.url", "https://example.test/origin.git");
  await git(solo, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
  // A folder saved as "~/…" is read from the machine's home folder.
  const forked = await gitClient.inspectRepo(`~/${path.basename(solo)}`, null);
  assert.equal(forked.top, solo);
  assert.equal(forked.upstream, "origin/main");
  assert.equal(forked.refs.find((ref) => ref.name === "upstream/release/1.0").remote, "upstream");
  const menu = branchMenu([forked]);
  assert.deepEqual(menu.map((group) => group.title), ["本地分支", "远端 origin", "远端 upstream"]);
  assert.deepEqual(menu[0].entries.map((entry) => [entry.name, entry.current]), [["feature", 1], ["main", 0]]);
  assert.equal(menu[1].entries[0].name, "origin/main");
  assert.equal(menu[1].entries[0].tracking, 1);
  assert.deepEqual(branchMenu([forked], "RELEASE").map((group) => group.entries.map((entry) => entry.name)), [["upstream/release/1.0"]]);
  assert.deepEqual(branchMenu([forked], "", 1).map((group) => group.more), [1, 0, 1]);
  // With several repositories, a branch says how many have it.
  const other = { current: "main", upstream: "origin/main", refs: [{ name: "main", kind: "local", remote: "", at: 1 }, { name: "origin/main", kind: "remote", remote: "origin", at: 1 }] };
  const both = branchMenu([forked, other]);
  assert.deepEqual(both[0].entries.map((entry) => [entry.name, entry.count]), [["main", 2], ["feature", 1]]);
  assert.equal(both[1].entries[0].tracking, 2);
  await git(solo, "update-ref", "-d", "refs/remotes/upstream/main");
  await git(solo, "update-ref", "-d", "refs/remotes/upstream/release/1.0");
  await git(solo, "config", "--remove-section", "remote.upstream");

  const fromRemote = await gitClient.createWorktree({ folder: solo, branch: "task-from-remote", on: null });
  assert.equal(await git(fromRemote.path, "branch", "--show-current"), "task-from-remote");
  assert.equal(await git(fromRemote.path, "rev-parse", "HEAD"), baseCommit);
  const fromManual = await gitClient.createWorktree({ folder: solo, branch: "task-from-feature", base: "feature", on: null });
  assert.equal(await git(fromManual.path, "rev-parse", "HEAD"), featureCommit);
  console.log("Git worktree defaults: current-branch remote base and manual base selection passed.");

  let partial = await prepare({ mode: "worktree", branch: "partial-task" });
  const occupied = partial.projects[0].path;
  fs.mkdirSync(occupied);
  fs.writeFileSync(path.join(occupied, "keep.txt"), "do not overwrite");
  partial = await operate("apply", partial);
  assert.equal(partial.status, "incomplete");
  assert.equal(partial.projects[0].status, "failed");
  assert.equal(partial.projects[1].status, "ready");
  assert.match(fs.readFileSync(path.join(partial.rootPath, "AGENTS.md"), "utf8"), /frontend：尚未就绪/);
  await assert.rejects(() => operate("cleanup", partial), /没有记录为由本工作区创建/);
  fs.unlinkSync(path.join(occupied, "keep.txt"));
  fs.rmdirSync(occupied);
  partial = await operate("apply", partial);
  assert.equal(partial.status, "ready");
  const interrupted = read(partial);
  interrupted.projects[0].status = "creating";
  interrupted.projects[0].owned = false;
  save(interrupted);
  partial = await operate("apply", partial);
  assert.equal(partial.status, "ready");
  assert.equal(partial.projects[0].owned, true);
  await operate("cleanup", partial);
  console.log("Partial batch failures: preserved successes, retry and interrupted-creation recovery passed.");

  const hook = path.join(frontend, ".git", "hooks", "post-checkout");
  fs.writeFileSync(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  let hookFailure = await prepare({ mode: "worktree", branch: "hook-failure-task" });
  hookFailure = await operate("apply", hookFailure);
  assert.equal(hookFailure.status, "incomplete");
  assert.equal(hookFailure.projects[0].status, "creating");
  assert.equal(fs.existsSync(path.join(hookFailure.projects[0].path, "file.txt")), true);
  assert.equal(hookFailure.projects[1].status, "ready");
  fs.unlinkSync(hook);
  hookFailure = await operate("apply", hookFailure);
  assert.equal(hookFailure.status, "ready");
  await operate("cleanup", hookFailure);
  console.log("A post-checkout hook failure preserves a recoverable worktree and retries successfully.");

  let cleanupFailure = await prepare();
  cleanupFailure = await operate("apply", cleanupFailure);
  const failFinalRemove = `import json, sys\nfrom pathlib import Path\noriginal_rmdir = Path.rmdir\nworkspace_root = json.loads(sys.argv[1])["rootPath"]\ndef fail_rmdir(folder):\n    if str(folder) == workspace_root:\n        raise OSError("simulated directory removal failure")\n    return original_rmdir(folder)\nPath.rmdir = fail_rmdir\n${workspaceBackend}`;
  const failure = await exec("python3", ["-I", "-c", failFinalRemove, JSON.stringify({ ...cleanupFailure, action: "cleanup" })]);
  assert.equal(failure.code, 1);
  assert.match(JSON.parse(failure.stdout).error, /元数据已保留/);
  assert.equal(read(cleanupFailure).status, "cleaning");
  await operate("cleanup", cleanupFailure);
  assert.equal(fs.existsSync(cleanupFailure.rootPath), false);
  console.log("Failed final directory removal retains metadata and can finish on retry.");

  for (const repo of [frontend, backend]) {
    const head = await git(repo, "rev-parse", "HEAD");
    await git(repo, "update-ref", "refs/remotes/origin/main", head);
    await git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    await git(repo, "config", "branch.main.remote", "origin");
    await git(repo, "config", "branch.main.merge", "refs/heads/main");
  }

  const uiSource = fs.readFileSync(new URL("../mods/arc-sidebar/multi-workspace.js", import.meta.url), "utf8")
    .replace(/^import .*;$/gm, "")
    .replace("export class MultiWorkspace", "class MultiWorkspace");
  const pending = [];
  const calls = [];
  let activeTerminals = false;
  const cx = {
    notify() {}, stop_propagation() {}, focus_handle: () => ({ focus() {} }),
    spawn: (callback) => { const task = callback(cx); pending.push(task); return task; },
  };
  const drain = async () => { while (pending.length) await Promise.all(pending.splice(0)); };
  class State {
    constructor({ value }) { this.text = value; this.handlers = {}; }
    static new(value) { return new State(value); }
    value() { return this.text; }
    on(event, callback) { this.handlers[event] = callback; }
    set_value(text) { this.text = text; this.handlers.change?.(); }
  }
  function element() {
    let proxy;
    const node = {
      nodes: [], handlers: {},
      id(value) { this.key = value; return proxy; },
      child(value) { this.nodes.push(value); return proxy; },
      children(values) { this.nodes.push(...values); return proxy; },
      when(condition, callback) { if (condition) callback(proxy); return proxy; },
      on_click(callback) { this.handlers.click = callback; return proxy; },
      on_key_down(callback) { this.handlers.keydown = callback; return proxy; },
    };
    proxy = new Proxy(node, { get: (target, key) => key in target ? target[key] : () => proxy });
    return proxy;
  }
  const find = (node, id) => node?.key === id ? node : (node?.nodes ?? []).map((child) => typeof child === "object" ? find(child, id) : null).find(Boolean);
  // The picker draws and reads keys; here only what it hands the form matters.
  class FolderPicker {
    constructor(_cx, opts) { this.opts = opts; this.text = ""; this.userHome = ""; }
    focus() {}
    key() { return false; }
    setPath(text) { this.text = text; }
    async resolveTyped() { return null; }
    renderSearch() { return element(); }
    renderList() { return element(); }
  }
  const remembered = [];
  // The dropdown draws itself; here only what the form hands it and takes back matters.
  class BranchSelect {
    constructor(_cx, opts) { this.opts = opts; this.open = false; }
    key() { return false; }
    close() { this.open = false; }
    render() { return element(); }
    renderTag(look) { this.look = look; return element(); }
  }
  const bindings = {
    div: element, svg: element, v_flex: element, h_flex: element, Input: { new: element }, InputState: State,
    exec, knownAgents: async () => [{ name: "Claude Code", run: ["claude"], installed: true }],
    run: (action, args) => calls.push({ action, args }),
    closeOverlay: (id) => calls.push({ action: "close", id }), theme: () => ({}),
    agentArguments, createGitClient, createWorkspaceClient,
    BranchSelect, worktreeSwitch: (id, on, onChange) => element().id(id).on_click((_e, cx) => onChange(!on, cx)),
    FolderPicker, PICKER_ICONS: {}, rememberFolder: (_machine, folder) => remembered.push(folder),
    defaultWorkspaceName, dirTarget, displayPath, normFolder, projectAliases,
  };
  const MultiWorkspace = new Function(...Object.keys(bindings), `${uiSource}\nreturn MultiWorkspace;`)(...Object.values(bindings));
  let savedWorkspace;
  const store = {
    save: (ws) => { savedWorkspace = ws; return ws; },
    pending: (ws) => calls.push({ action: "pending", id: ws.id }),
    remove: (ws) => calls.push({ action: "remove", id: ws.id }),
    hasTerminals: () => activeTerminals,
    recents: () => [],
  };
  const ui = new MultiWorkspace({ machine: null, overlay: "test-dialog" }, cx, store);
  await drain();
  const pick = (target, row, event = {}) => target.picker.opts.onPick(row, event, cx);
  ui.storage.set_value(storagePath);
  // The storage folder names itself when it is empty or not made yet.
  assert.equal(ui.picker.opts.emptyNote(dirTarget(`${storagePath}/`)), "还没有多项目工作区");
  assert.equal(ui.picker.opts.emptyNote(`${storagePath}/`), "还没有多项目工作区");
  assert.equal(ui.picker.opts.emptyNote("~"), "");
  // Enter or a click ticks a folder, and again unticks it, however its path is written.
  pick(ui, { kind: "child", path: frontend, git: true });
  pick(ui, { kind: "child", path: backend, git: true }, { click: true });
  pick(ui, { kind: "recent", path: `${backend}/` });
  assert.deepEqual(ui.selected.map((item) => item.path), [frontend]);
  pick(ui, { kind: "recent", path: backend });
  assert.equal(ui.picker.opts.checked({ path: `${frontend}/` }), true);
  assert.equal(ui.picker.opts.checked({ path: temp }), false);
  find(ui.render(), "multi-create").handlers.click();
  assert.equal(ui.busy, true);
  const event = { stopped: false, stop_propagation() { this.stopped = true; } };
  ui.render().handlers.keydown({ key: "escape" }, event);
  assert.equal(event.stopped, true);
  assert.equal(calls.some((call) => call.action === "close"), false);
  await drain();
  assert.equal(ui.error, "");
  assert.equal(savedWorkspace.status, "ready");
  // Without a name the workspace is named after its folders, and each project after its folder.
  assert.equal(savedWorkspace.name, "frontend source + backend source");
  assert.deepEqual(savedWorkspace.projects.map((p) => p.alias), ["frontend source", "backend source"]);
  assert.deepEqual(remembered, [frontend, backend]);
  ui.name.set_value("UI task");
  find(ui.render(), "multi-save").handlers.click();
  await drain();
  assert.equal(savedWorkspace.name, "UI task");
  const uiLinked = savedWorkspace;
  find(ui.render(), "multi-agent-0").handlers.click();
  await drain();
  const launch = calls.find((call) => call.action === "space.new");
  assert.equal(launch.args.folder, uiLinked.rootPath);
  assert.deepEqual(launch.args.argv, ["claude", "--add-dir", frontend, backend]);
  assert.equal(calls.some((call) => call.action === "close"), true);

  // The manager window turns into the picker for a task copy.
  const manager = new MultiWorkspace({ machine: null, overlay: "manage-dialog", workspace: uiLinked }, cx, store);
  await drain();
  assert.equal(manager.workspace.status, "ready");
  assert.equal(manager.picker, null);
  find(manager.render(), "multi-clone").handlers.click();
  assert.equal(manager.workspace, null);
  assert.ok(manager.picker);
  assert.deepEqual(manager.selected.map((item) => item.path), [frontend, backend]);

  // The root of a workspace, picked in the picker, opens it.
  const restoredUi = new MultiWorkspace({ machine: null, overlay: "restore-dialog" }, cx, store);
  pick(restoredUi, { kind: "child", path: uiLinked.rootPath, ws: true });
  await drain();
  assert.equal(restoredUi.workspace.id, uiLinked.id);
  assert.equal(restoredUi.selected.length, 0);
  activeTerminals = true;
  find(restoredUi.render(), "multi-cleanup").handlers.click();
  find(restoredUi.render(), "multi-cleanup").handlers.click();
  await drain();
  assert.match(restoredUi.error, /请先关闭这个工作区/);
  assert.equal(fs.existsSync(uiLinked.rootPath), true);
  activeTerminals = false;
  find(restoredUi.render(), "multi-clone").handlers.click();
  assert.equal(restoredUi.mode, "worktree");
  assert.deepEqual(restoredUi.selected.map((item) => item.alias), ["frontend source", "backend source"]);
  restoredUi.storage.set_value(storagePath);
  find(restoredUi.render(), "multi-create").handlers.click();
  await drain();
  assert.match(restoredUi.error, /新分支名/);
  restoredUi.branch.set_value("ui-task");
  // Each ticked repository's branches are read for the dropdown in its tag, which lists only its own.
  await drain();
  const [frontendSelect, backendSelect] = restoredUi.selected.map((item) => restoredUi.selectFor(item));
  assert.equal(frontendSelect.opts.loading(), false);
  assert.equal(backendSelect.opts.repos().length, 1);
  assert.equal(backendSelect.opts.defaultEntry().detail, "origin/main");
  restoredUi.render();
  assert.deepEqual([frontendSelect.look.label, frontendSelect.look.tone], ["origin/main", "default"]);
  // Each folder's pick is its own.
  await git(frontend, "branch", "frontend-only");
  restoredUi.repos.clear();
  restoredUi.loadRepos();
  await drain();
  frontendSelect.opts.onPick("frontend-only", cx);
  restoredUi.render();
  assert.deepEqual([frontendSelect.look.label, frontendSelect.look.tone], ["frontend-only", "chosen"]);
  assert.equal(backendSelect.look.tone, "default");
  // A branch gone since it was read is refused before anything is made, and its chip says so.
  backendSelect.opts.onPick("frontend-only", cx);
  restoredUi.render();
  assert.equal(backendSelect.look.tone, "missing");
  find(restoredUi.render(), "multi-create").handlers.click();
  await drain();
  assert.match(restoredUi.error, /backend source 没有分支 frontend-only/);
  assert.equal(restoredUi.workspace, null);
  await assert.rejects(() => prepare({ mode: "worktree", branch: "nope", base: "frontend-only" }), /backend 没有分支 frontend-only/);
  backendSelect.opts.onPick("main", cx);
  find(restoredUi.render(), "multi-create").handlers.click();
  await drain();
  assert.equal(restoredUi.error, "");
  assert.equal(restoredUi.workspace.status, "ready");
  assert.equal(await git(restoredUi.workspace.projects[0].path, "branch", "--show-current"), "ui-task");
  assert.deepEqual(restoredUi.workspace.projects.map((p) => p.base), ["frontend-only", "main"]);
  find(restoredUi.render(), "multi-cleanup").handlers.click();
  find(restoredUi.render(), "multi-cleanup").handlers.click();
  await drain();
  assert.equal(restoredUi.error, "");
  assert.equal(fs.existsSync(restoredUi.workspace.rootPath), false);
  // The switch turns worktrees off and on; left to default, each repository starts from its own.
  const defaults = new MultiWorkspace({ machine: null, overlay: "default-dialog" }, cx, store);
  pick(defaults, { kind: "child", path: frontend, git: true });
  pick(defaults, { kind: "child", path: backend, git: true });
  assert.equal(defaults.mode, "link");
  find(defaults.render(), "multi-worktree").handlers.click();
  assert.equal(defaults.mode, "worktree");
  await drain();
  assert.deepEqual(defaults.selected.map((item) => defaults.selectFor(item).opts.repos().length), [1, 1]);
  defaults.storage.set_value(storagePath);
  defaults.branch.set_value("ui-default-task");
  find(defaults.render(), "multi-create").handlers.click();
  await drain();
  assert.equal(defaults.error, "");
  assert.deepEqual(defaults.workspace.projects.map((p) => p.base), ["origin/main", "origin/main"]);
  find(defaults.render(), "multi-cleanup").handlers.click();
  find(defaults.render(), "multi-cleanup").handlers.click();
  await drain();
  assert.equal(defaults.error, "");
  await operate("cleanup", uiLinked);
  console.log("Workspace UI actions: ticking folders, default names, rename, agent argv, reopening from the picker, task copies, the worktree switch, per-folder base branches, busy-close and active-terminal cleanup guards passed.");
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
