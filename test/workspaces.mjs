import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { antigravitySshTarget, openAntigravityProject, agentArguments, branchMenu, createGitClient, createWorkspaceClient, workspaceForSpace, workspaceContainsPath, worktreeCopy } from "../mods/arc-sidebar/workspaces.js";
import { workspaceCommand } from "../mods/arc-sidebar/workspace-commands.js";
import { workspaceBackend } from "../mods/arc-sidebar/workspace-backend.js";
import { defaultWorkspaceName, dirTarget, displayPath, normFolder, projectAliases } from "../mods/arc-sidebar/folder-picker.js";
import { readTemplates, templateFromWorkspace, templatesFor, upsertTemplate, withoutTemplate } from "../mods/arc-sidebar/templates.js";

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
  const sshMachine = { name: "build", host: "worker", target: "dev@worker:2222", via: false };
  assert.equal(antigravitySshTarget([sshMachine], "build"), sshMachine.target);
  assert.equal(antigravitySshTarget([{ ...sshMachine, via: true }], "build"), null);
  assert.equal(antigravitySshTarget([], "build"), null);
  const launches = [];
  const dispatch = async (...args) => {
    launches.push(args);
    return { name: "远端项目" };
  };
  const remotePath = "/srv/一个 project";
  const remoteProject = await openAntigravityProject(dispatch, remotePath, "build", sshMachine.target);
  assert.equal(remoteProject.name, "远端项目");
  assert.deepEqual(launches.splice(0), [
    ["prepare-antigravity-project", { path: remotePath }, "build"],
    ["open-antigravity-ssh", { target: sshMachine.target }],
  ]);
  await assert.rejects(openAntigravityProject(dispatch, remotePath, "build", null), /SSH/);
  assert.deepEqual(launches, []);
  await openAntigravityProject(dispatch, temp, null, null);
  assert.deepEqual(launches, [["open-antigravity", { path: temp }]]);

  const frontend = path.join(temp, "frontend source");
  const backend = path.join(temp, "backend source");
  for (const folder of [frontend, backend]) {
    fs.mkdirSync(folder);
    await git(folder, "init", "-b", "main");
    fs.writeFileSync(path.join(folder, "file.txt"), "original\n");
    await git(folder, "add", "file.txt");
    await git(folder, "commit", "-m", "initial");
  }
  // CLI requests must use the addressed machine and preserve the UI's terminal checks.
  const cliWorkspaces = new Map();
  let busy = false;
  const cli = (action, args = {}) => workspaceCommand({ action, machine: null, folders: [], bases: {}, ...args }, {
    list: () => [...cliWorkspaces.values()], operate,
    store: {
      save(ws) { cliWorkspaces.set(ws.id, ws); return ws; },
      remove(ws) { cliWorkspaces.delete(ws.id); },
      hasTerminals: () => busy,
    },
  });
  const cliWs = await cli("create", { folders: [frontend], name: "CLI test", storagePath });
  assert.equal(cliWs.status, "ready");
  assert.deepEqual(await cli("list", { machine: "elsewhere" }), []);
  const added = await cli("add", { target: cliWs.id, folders: [backend] });
  busy = true;
  await assert.rejects(cli("remove", { target: cliWs.rootPath, alias: added.projects[1].alias }), /终端/);
  await assert.rejects(cli("delete", { target: cliWs.name }), /终端/);
  busy = false;
  await cli("forget", { target: cliWs.name });
  assert.equal(cliWorkspaces.size, 0);
  assert.equal((await cli("import", { target: cliWs.rootPath })).id, cliWs.id);
  await cli("delete", { target: cliWs.id });
  assert.ok(!fs.existsSync(cliWs.rootPath) && fs.existsSync(frontend));

  // Requests made by an agent mark what they create; a later plain request adds
  // nothing to an old folder.
  const cliAgent = await cli("create", { folders: [frontend], name: "Agent test", storagePath, origin: "agent" });
  assert.equal(cliAgent.origin, "agent");
  assert.equal(cliAgent.projects[0].origin, "agent");
  assert.equal(read(cliAgent).origin, "agent");
  assert.equal(read(cliAgent).projects[0].origin, "agent");
  const addedPlain = await cli("add", { target: cliAgent.id, folders: [backend] });
  assert.equal(addedPlain.projects[1].origin, undefined);
  await cli("delete", { target: cliAgent.id });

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
  // Agents are told to leave branches and worktrees to Herdr, over what a project's own rules say.
  assert.match(rules, /## 禁止的操作[\s\S]*切换分支[\s\S]*git worktree add[\s\S]*\.herdr-workspace\.json/);
  assert.match(rules, /切换分支会同时改变原项目/);
  assert.match(rules, /优先于各项目自身指令文件/);
  // The text is in CLAUDE.md; AGENTS.md is a link to it, not a second copy.
  const claudePath = path.join(linked.rootPath, "CLAUDE.md");
  const agentsPath = path.join(linked.rootPath, "AGENTS.md");
  assert.equal(fs.readlinkSync(agentsPath), "CLAUDE.md");
  assert.equal(fs.lstatSync(claudePath).isSymbolicLink(), false);
  assert.equal(rules, fs.readFileSync(claudePath, "utf8"));
  assert.deepEqual(Object.keys(read(linked).ruleHashes), ["CLAUDE.md"]);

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
  // Older workspaces keep the text (without the forbidden operations) in
  // AGENTS.md, and CLAUDE.md is a link to it or a second copy: inspect turns
  // them over, the text into CLAUDE.md and AGENTS.md into the link.
  const oldText = fs.readFileSync(claudePath, "utf8").split("\n## 禁止的操作")[0];
  const sha = (text) => crypto.createHash("sha256").update(text).digest("hex");
  for (const claude of ["link", "copy"]) {
    fs.unlinkSync(agentsPath);
    fs.unlinkSync(claudePath);
    fs.writeFileSync(agentsPath, oldText);
    if (claude === "link") fs.symlinkSync("AGENTS.md", claudePath);
    else fs.writeFileSync(claudePath, oldText);
    const old = read(linked);
    old.ruleHashes = claude === "link" ? { "AGENTS.md": sha(oldText) } : { "AGENTS.md": sha(oldText), "CLAUDE.md": sha(oldText) };
    save(old);
    linked = await operate("inspect", linked);
    assert.equal(linked.warning, undefined, claude);
    assert.equal(fs.readlinkSync(agentsPath), "CLAUDE.md");
    assert.equal(fs.lstatSync(claudePath).isSymbolicLink(), false);
    assert.match(fs.readFileSync(claudePath, "utf8"), /New name[\s\S]*## 禁止的操作/);
    assert.deepEqual(Object.keys(read(linked).ruleHashes), ["CLAUDE.md"]);
  }
  assert.deepEqual(agentArguments({ run: ["claude"] }, linked), ["claude", "--add-dir", ...linked.projects.map((p) => p.realPath)]);
  const wrapped = { key: "claude", run: ["sh", "-c", '"$@"', "sh", "claude"] };
  assert.deepEqual(agentArguments(wrapped, linked), [...wrapped.run, "--add-dir", ...linked.projects.map(p => p.realPath)]);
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

  // An AGENTS.md the user put in place of the link is kept, and so is a link
  // to anything but CLAUDE.md.
  for (const own of ["file", "link"]) {
    fs.unlinkSync(agentsPath);
    if (own === "file") fs.writeFileSync(agentsPath, "My own notes\n");
    else fs.symlinkSync("README.md", agentsPath);
    linked = await operate("inspect", linked);
    assert.match(linked.warning, /AGENTS\.md 在 Herdr 之外被修改/);
    if (own === "file") assert.equal(fs.readFileSync(agentsPath, "utf8"), "My own notes\n");
    else assert.equal(fs.readlinkSync(agentsPath), "README.md");
    await assert.rejects(() => operate("cleanup", linked), /外部编辑的 AGENTS\.md/);
  }
  fs.unlinkSync(agentsPath);
  fs.symlinkSync("CLAUDE.md", agentsPath);
  linked = await operate("inspect", linked);
  assert.equal(linked.warning, undefined);

  const changedRule = claudePath;
  const generated = fs.readFileSync(changedRule, "utf8");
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
  fs.writeFileSync(changedRule, generated);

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
  const taskRules = fs.readFileSync(path.join(task.rootPath, "AGENTS.md"), "utf8");
  assert.match(taskRules, /## 禁止的操作[\s\S]*各项目须保持在上面列出的分支上/);
  assert.doesNotMatch(taskRules, /切换分支会同时改变原项目/);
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

  // Templates keep the folders, aliases, mode and each worktree's base branch,
  // but neither the workspace's own branch nor anything a new workspace names
  // for itself. A same-named template on the same machine is updated in place.
  const templateSource = {
    machine: "build", mode: "worktree", projects: [
      { alias: "web", sourcePath: "/srv/web", base: "origin/main", branch: "pay" },
      { alias: "api", sourcePath: "/srv/api", base: "main", branch: "pay" },
    ],
  };
  const savedTemplate = templateFromWorkspace(templateSource, "支付模板");
  assert.equal(savedTemplate.machine, "build");
  assert.deepEqual(savedTemplate.projects, [
    { sourcePath: "/srv/web", alias: "web", base: "origin/main" },
    { sourcePath: "/srv/api", alias: "api", base: "main" },
  ]);
  assert.deepEqual(templateFromWorkspace({ mode: "link", projects: templateSource.projects }, "links").projects, [
    { sourcePath: "/srv/web", alias: "web" },
    { sourcePath: "/srv/api", alias: "api" },
  ]);
  const templateList = upsertTemplate([], savedTemplate);
  assert.equal(templatesFor(templateList, "build").length, 1);
  assert.equal(templatesFor(templateList, null).length, 0);
  const updatedTemplates = upsertTemplate(templateList, {
    ...savedTemplate, id: "another", projects: [{ sourcePath: "/srv/web", alias: "web" }],
  });
  assert.equal(updatedTemplates.length, 1);
  assert.equal(updatedTemplates[0].id, savedTemplate.id);
  assert.deepEqual(updatedTemplates[0].projects, [{ sourcePath: "/srv/web", alias: "web" }]);
  assert.equal(withoutTemplate(updatedTemplates, savedTemplate.id).length, 0);
  assert.deepEqual(readTemplates([{ name: "empty", mode: "link", projects: [] }, { name: "bad", mode: "nope", projects: [{ sourcePath: "/a" }] }]), []);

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
    focus() {}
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
  // The template dropdown draws through a Popover; here its trigger and content
  // are elements too, so a test can find them.
  class Popover {
    constructor() { this.nodes = []; }
    static new() { return new Popover(); }
    anchor() { return this; }
    open(on) { this.isOpen = on; return this; }
    on_open_change(callback) { this.onChange = callback; return this; }
    trigger(el) { this.nodes.push(el); return this; }
    content(el) { this.nodes.push(el); return this; }
  }
  const sharedState = {};
  const bindings = {
    div: element, svg: element, v_flex: element, h_flex: element, InputState: State, Popover,
    // dialog-kit.js draws; here a button is its id and, unless disabled, its click.
    dialogButton: (id, _label, action, opts = {}) => element().id(id).when(!opts.disabled, (el) => el.on_click(action)),
    linkButton: (id, _icon, _label, action, opts = {}) => element().id(id).when(!opts.disabled, (el) => el.on_click(action)),
    dialogFooter: (left, right) => element().children([...left, ...right].filter(Boolean)),
    dialogHeader: element, fieldBox: element, busyNote: element,
    exec, closeOverlay: (id) => calls.push({ action: "close", id }), theme: () => ({}),
    shared: (key) => sharedState[key],
    setShared: (key, value) => { sharedState[key] = value; return null; },
    createGitClient, createWorkspaceClient,
    BranchSelect, worktreeSwitch: (id, on, onChange) => element().id(id).on_click((_e, cx) => onChange(!on, cx)),
    FolderPicker, PICKER_ICONS: {}, rememberFolder: (_machine, folder) => remembered.push(folder),
    defaultWorkspaceName, dirTarget, displayPath, normFolder, projectAliases,
    templateFromWorkspace, templatesFor, upsertTemplate, withoutTemplate, TEMPLATES_KEY: "arc.templates",
  };
  const MultiWorkspace = new Function(...Object.keys(bindings), `${uiSource}\nreturn MultiWorkspace;`)(...Object.values(bindings));
  let savedWorkspace;
  const store = {
    save: (ws) => { savedWorkspace = ws; return ws; },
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
  // Enter saves the name, and so does closing the window.
  ui.name.set_value("UI task");
  ui.name.handlers.submit();
  await drain();
  assert.equal(savedWorkspace.name, "UI task");
  ui.name.set_value("UI task 2");
  find(ui.render(), "multi-close").handlers.click();
  await drain();
  assert.equal(savedWorkspace.name, "UI task 2");
  assert.equal(calls.some((call) => call.action === "close" && call.id === "test-dialog"), true);
  const uiLinked = savedWorkspace;
  // Terminals and agents start from the sidebar's "+"; refreshing, saving, task copies and deleting the directory are gone.
  for (const id of ["multi-terminal", "multi-agent-0", "multi-partial", "multi-refresh", "multi-save", "multi-clone", "multi-cleanup"]) {
    assert.equal(find(ui.render(), id), undefined, id);
  }
  // On its own, the manager hands "添加文件夹" to a window of its own, which goes back to it.
  const handOffs = [];
  const windowStore = { ...store, openAdding: (ws) => handOffs.push(["adding", ws.id]), openManager: (ws) => handOffs.push(["manager", ws.id]) };
  const manager = new MultiWorkspace({ machine: null, overlay: "manage-dialog", workspace: uiLinked }, cx, windowStore);
  await drain();
  assert.equal(manager.workspace.status, "ready");
  assert.equal(manager.picker, null);
  find(manager.render(), "multi-add").handlers.click(undefined, cx);
  assert.deepEqual(handOffs, [["adding", uiLinked.id]]);
  assert.equal(manager.adding, false);
  assert.equal(calls.some((call) => call.action === "close" && call.id === "manage-dialog"), true);
  const addingWindow = new MultiWorkspace({ machine: null, overlay: "adding-dialog", workspace: uiLinked, adding: true }, cx, windowStore);
  assert.equal(addingWindow.adding, true);
  assert.ok(addingWindow.picker);
  find(addingWindow.render(), "multi-add-cancel").handlers.click(undefined, cx);
  assert.deepEqual(handOffs.at(-1), ["manager", uiLinked.id]);
  assert.equal(calls.some((call) => call.action === "close" && call.id === "adding-dialog"), true);

  // The manager saves its folders, aliases and mode as a template; a creating
  // form on the same machine ticks them all at once. Saving the same name again
  // updates that template, and deleting it asks first.
  manager.startSavingTemplate(cx);
  assert.ok(manager.templateName);
  manager.templateName.set_value("链接模板");
  find(manager.render(), "multi-template-confirm").handlers.click();
  const savedTemplates = sharedState["arc.templates"];
  assert.equal(savedTemplates.length, 1);
  assert.equal(savedTemplates[0].machine, null);
  assert.equal(savedTemplates[0].mode, "link");
  assert.deepEqual(savedTemplates[0].projects.map((p) => [p.alias, p.sourcePath]), [
    ["frontend source", frontend], ["backend source", backend],
  ]);
  assert.equal(manager.templateName, null);
  assert.match(manager.templateNote, /已保存模板/);
  manager.startSavingTemplate(cx);
  manager.templateName.set_value("链接模板");
  find(manager.render(), "multi-template-confirm").handlers.click();
  assert.equal(sharedState["arc.templates"].length, 1);
  assert.match(manager.templateNote, /已更新模板/);

  const fromTemplate = new MultiWorkspace({ machine: null, overlay: "template-dialog" }, cx, store);
  await drain();
  assert.equal(fromTemplate.templates().length, 1);
  assert.ok(find(fromTemplate.render(), "multi-template-trigger"));
  fromTemplate.applyTemplate(fromTemplate.templates()[0], cx);
  assert.equal(fromTemplate.mode, "link");
  assert.deepEqual(fromTemplate.selected.map((item) => item.alias), ["frontend source", "backend source"]);
  fromTemplate.removeTemplate(fromTemplate.templates()[0], cx);
  assert.equal(fromTemplate.confirmTemplate, sharedState["arc.templates"][0].id);
  fromTemplate.removeTemplate(fromTemplate.templates()[0], cx);
  assert.deepEqual(fromTemplate.templates(), []);
  assert.equal(find(fromTemplate.render(), "multi-template-trigger"), undefined);

  // The root of a workspace, picked in the picker, opens it.
  let restoredUi = new MultiWorkspace({ machine: null, overlay: "restore-dialog" }, cx, store);
  pick(restoredUi, { kind: "child", path: uiLinked.rootPath, ws: true });
  await drain();
  assert.equal(restoredUi.workspace.id, uiLinked.id);
  assert.equal(restoredUi.selected.length, 0);

  // Folders are ticked in the picker of the "多个目录" side and added; Escape goes back to the list.
  const extraRepo = path.join(temp, "extra", "frontend source");
  fs.mkdirSync(extraRepo, { recursive: true });
  await git(extraRepo, "init", "-b", "main");
  fs.writeFileSync(path.join(extraRepo, "file.txt"), "extra\n");
  await git(extraRepo, "add", "file.txt");
  await git(extraRepo, "commit", "-m", "initial");
  find(restoredUi.render(), "multi-add").handlers.click(undefined, cx);
  assert.equal(restoredUi.adding, true);
  restoredUi.render().handlers.keydown({ key: "escape" }, cx);
  assert.equal(restoredUi.adding, false);
  find(restoredUi.render(), "multi-add").handlers.click(undefined, cx);
  // A folder in the workspace already shows ticked and is refused; a new one is named apart from those there.
  assert.equal(restoredUi.picker.opts.checked({ path: frontend }), true);
  assert.equal(restoredUi.picker.opts.checked({ path: extraRepo }), false);
  pick(restoredUi, { kind: "child", path: frontend, git: true });
  assert.match(restoredUi.error, /frontend source 已在这个工作区里/);
  assert.equal(restoredUi.selected.length, 0);
  pick(restoredUi, { kind: "child", path: extraRepo, git: true });
  assert.deepEqual(restoredUi.selectedAliases(), ["extra-frontend source"]);
  find(restoredUi.render(), "multi-add-confirm").handlers.click();
  await drain();
  assert.equal(restoredUi.error, "");
  assert.equal(restoredUi.adding, false);
  const extraLink = restoredUi.workspace.projects[2];
  assert.equal(extraLink.alias, "extra-frontend source");
  assert.equal(fs.realpathSync(extraLink.path), extraRepo);
  assert.match(fs.readFileSync(path.join(uiLinked.rootPath, "AGENTS.md"), "utf8"), /extra-frontend source：/);
  // Deleting asks first, waits for terminals in that folder, and keeps the folder linked to.
  activeTerminals = true;
  find(restoredUi.render(), `multi-delete-${extraLink.alias}`).handlers.click();
  assert.equal(restoredUi.confirmRemove, extraLink.alias);
  find(restoredUi.render(), `multi-remove-confirm-${extraLink.alias}`).handlers.click();
  await drain();
  assert.match(restoredUi.error, /请先关闭在 extra-frontend source 里打开的终端/);
  activeTerminals = false;
  find(restoredUi.render(), `multi-remove-confirm-${extraLink.alias}`).handlers.click();
  await drain();
  assert.equal(restoredUi.error, "");
  assert.deepEqual(restoredUi.workspace.projects.map((p) => p.alias), ["frontend source", "backend source"]);
  assert.equal(fs.existsSync(extraLink.path), false);
  assert.equal(fs.readFileSync(path.join(extraRepo, "file.txt"), "utf8"), "extra\n");
  assert.doesNotMatch(fs.readFileSync(path.join(uiLinked.rootPath, "AGENTS.md"), "utf8"), /extra-frontend source/);

  // A worktree copy (the sidebar's "新建工作树") starts with the workspace's folders ticked, as worktrees;
  // a workspace of links records no base branch, so each repository starts from its default.
  assert.equal(worktreeCopy(uiLinked).some((p) => "base" in p), false);
  restoredUi = new MultiWorkspace({ machine: null, overlay: "task-dialog", projects: worktreeCopy(uiLinked) }, cx, store);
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
  // A worktree copy of a workspace of worktrees starts each repository from the base branch it used.
  const copyUi = new MultiWorkspace({ machine: null, overlay: "copy-dialog", projects: worktreeCopy(restoredUi.workspace) }, cx, store);
  assert.equal(copyUi.mode, "worktree");
  await drain();
  const [frontendCopy, backendCopy] = copyUi.selected.map((item) => copyUi.selectFor(item));
  copyUi.render();
  assert.deepEqual([frontendCopy.look.label, frontendCopy.look.tone], ["frontend-only", "chosen"]);
  assert.deepEqual([backendCopy.look.label, backendCopy.look.tone], ["main", "chosen"]);
  copyUi.storage.set_value(storagePath);
  copyUi.branch.set_value("ui-task-copy");
  find(copyUi.render(), "multi-create").handlers.click();
  await drain();
  assert.equal(copyUi.error, "");
  assert.equal(copyUi.workspace.status, "ready");
  assert.deepEqual(copyUi.workspace.projects.map((p) => p.base), ["frontend-only", "main"]);
  assert.equal(await git(copyUi.workspace.projects[0].path, "branch", "--show-current"), "ui-task-copy");
  await operate("cleanup", copyUi.workspace);
  // A folder added to a workspace of worktrees gets a worktree on the workspace's branch.
  find(restoredUi.render(), "multi-add").handlers.click(undefined, cx);
  pick(restoredUi, { kind: "child", path: extraRepo, git: true });
  await drain();
  find(restoredUi.render(), "multi-add-confirm").handlers.click();
  await drain();
  assert.equal(restoredUi.error, "");
  const extraTree = restoredUi.workspace.projects[2];
  assert.equal(await git(extraTree.path, "branch", "--show-current"), "ui-task");
  // A worktree with changes is kept; a clean one is removed, and its branch stays.
  fs.writeFileSync(path.join(extraTree.path, "file.txt"), "changed\n");
  find(restoredUi.render(), `multi-delete-${extraTree.alias}`).handlers.click();
  find(restoredUi.render(), `multi-remove-confirm-${extraTree.alias}`).handlers.click();
  await drain();
  assert.match(restoredUi.error, /未提交或未跟踪/);
  assert.equal(fs.existsSync(extraTree.path), true);
  await git(extraTree.path, "checkout", "--", "file.txt");
  find(restoredUi.render(), `multi-remove-confirm-${extraTree.alias}`).handlers.click();
  await drain();
  assert.equal(restoredUi.error, "");
  assert.equal(fs.existsSync(extraTree.path), false);
  assert.equal(await git(extraRepo, "branch", "--list", "ui-task"), "ui-task");
  await operate("cleanup", restoredUi.workspace);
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
  await operate("cleanup", defaults.workspace);
  await operate("cleanup", uiLinked);
  console.log("Workspace UI actions: ticking folders, default names, rename on Enter and on close, no terminal, agent or removed buttons, reopening from the picker, adding and deleting folders (links and worktrees) with terminal and uncommitted-change guards, worktree copies keeping each repository's base branch, the worktree switch, per-folder base branches, saving and applying templates, and busy-close passed.");
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
