import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { agentArguments, createGitClient, createWorkspaceClient, workspaceForSpace, workspaceContainsPath } from "../mods/arc-sidebar/workspaces.js";
import { workspaceBackend } from "../mods/arc-sidebar/workspace-backend.js";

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
const project = (sourcePath, alias) => ({ sourcePath, alias, description: `${alias} purpose` });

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

  linked = await operate("update", { ...linked, name: "New name", description: "Task context", purposes: { frontend: "Web UI" } });
  assert.match(fs.readFileSync(path.join(linked.rootPath, "CLAUDE.md"), "utf8"), /New name[\s\S]*Task context[\s\S]*Web UI/);
  assert.equal(read(linked).name, "New name");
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

  let existing = await prepare({ mode: "worktree", branch: "payment-v2", projects: projects.map((p) => ({ ...p, existingBranch: true })) });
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
  const bindings = {
    div: element, v_flex: element, h_flex: element, Input: { new: element }, InputState: State,
    exec, knownAgents: async () => [{ name: "Claude Code", run: ["claude"], installed: true }],
    pickFolder: async () => frontend, run: (action, args) => calls.push({ action, args }),
    closeOverlay: (id) => calls.push({ action: "close", id }), theme: () => ({}),
    agentArguments, createGitClient, createWorkspaceClient,
  };
  const MultiWorkspace = new Function(...Object.keys(bindings), `${uiSource}\nreturn MultiWorkspace;`)(...Object.values(bindings));
  let savedWorkspace;
  const store = {
    save: (ws) => { savedWorkspace = ws; return ws; },
    pending: (ws) => calls.push({ action: "pending", id: ws.id }),
    remove: (ws) => calls.push({ action: "remove", id: ws.id }),
    hasTerminals: () => activeTerminals,
  };
  const ui = new MultiWorkspace({ machine: null, overlay: "test-dialog" }, cx, store);
  await drain();
  ui.name.set_value("UI task");
  ui.storage.set_value(storagePath);
  ui.rows[0].source.set_value(frontend);
  assert.equal(ui.rows[0].alias.value(), "frontend source");
  ui.rows[0].alias.set_value(" web ");
  find(ui.render(), "multi-add-project").handlers.click();
  ui.rows[1].source.set_value(backend);
  ui.rows[1].alias.set_value("api");
  find(ui.render(), "multi-create").handlers.click();
  assert.equal(ui.busy, true);
  const event = { stopped: false, stop_propagation() { this.stopped = true; } };
  ui.render().handlers.keydown({ key: "escape" }, event);
  assert.equal(event.stopped, true);
  assert.equal(calls.some((call) => call.action === "close"), false);
  await drain();
  assert.equal(ui.error, "");
  assert.equal(savedWorkspace.status, "ready");
  assert.equal(savedWorkspace.projects.length, 2);
  ui.rows[0].description.set_value("UI purpose updated");
  find(ui.render(), "multi-save").handlers.click();
  await drain();
  assert.equal(savedWorkspace.projects[0].description, "UI purpose updated");
  const uiLinked = savedWorkspace;
  find(ui.render(), "multi-agent-0").handlers.click();
  await drain();
  const launch = calls.find((call) => call.action === "space.new");
  assert.equal(launch.args.folder, uiLinked.rootPath);
  assert.deepEqual(launch.args.argv, ["claude", "--add-dir", frontend, backend]);
  assert.equal(calls.some((call) => call.action === "close"), true);

  const restoredUi = new MultiWorkspace({ machine: null, overlay: "restore-dialog" }, cx, store);
  restoredUi.restorePath.set_value(uiLinked.rootPath);
  find(restoredUi.render(), "multi-restore").handlers.click();
  await drain();
  assert.equal(restoredUi.workspace.id, uiLinked.id);
  assert.equal(restoredUi.rows[0].alias.value(), "web");
  activeTerminals = true;
  find(restoredUi.render(), "multi-cleanup").handlers.click();
  find(restoredUi.render(), "multi-cleanup").handlers.click();
  await drain();
  assert.match(restoredUi.error, /请先关闭这个工作区/);
  assert.equal(fs.existsSync(uiLinked.rootPath), true);
  activeTerminals = false;
  find(restoredUi.render(), "multi-clone").handlers.click();
  assert.equal(restoredUi.mode, "worktree");
  await drain();
  assert.equal(restoredUi.rows[0].base.value(), "origin/main");
  assert.equal(restoredUi.rows[1].base.value(), "origin/main");
  restoredUi.name.set_value("UI worktree task");
  restoredUi.storage.set_value(storagePath);
  restoredUi.branch.set_value("ui-task");
  find(restoredUi.render(), "multi-create").handlers.click();
  await drain();
  assert.equal(restoredUi.error, "");
  assert.equal(restoredUi.workspace.status, "ready");
  assert.equal(await git(restoredUi.workspace.projects[0].path, "branch", "--show-current"), "ui-task");
  find(restoredUi.render(), "multi-cleanup").handlers.click();
  find(restoredUi.render(), "multi-cleanup").handlers.click();
  await drain();
  assert.equal(restoredUi.error, "");
  assert.equal(fs.existsSync(restoredUi.workspace.rootPath), false);
  await operate("cleanup", uiLinked);
  console.log("Workspace UI actions: create, edit, agent argv, reopen, clone, busy-close and active-terminal cleanup guards passed.");
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
