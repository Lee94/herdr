import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkWorkspaceGit, syncWorktreeBases, updateWorkspaceGit, worktreeBaseTargets, workspaceGitTargets } from "../mods/arc-sidebar/git-sync.js";

const execute = promisify(execFile);
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "herdr-git-sync-")));
const env = { ...process.env, GIT_AUTHOR_NAME: "Git Sync Test", GIT_AUTHOR_EMAIL: "sync@example.test", GIT_COMMITTER_NAME: "Git Sync Test", GIT_COMMITTER_EMAIL: "sync@example.test" };
const exec = async (command, args, options = {}) => {
  try {
    const result = await execute(command, args, { cwd: options.cwd, env, maxBuffer: 8 * 1024 * 1024, timeout: options.timeout ?? 30000 });
    return { ...result, code: 0 };
  } catch (error) {
    if (error.code === "ENOENT") throw error;
    return { code: error.code ?? 1, stdout: error.stdout, stderr: error.stderr ?? error.message };
  }
};
const git = async (cwd, ...args) => {
  const result = await exec("git", args, { cwd });
  assert.equal(result.code, 0, result.stderr);
  return String(result.stdout ?? "").trim();
};
const write = (folder, name, text) => fs.writeFileSync(path.join(folder, name), text);
const read = (folder, name) => fs.readFileSync(path.join(folder, name), "utf8");
const remoteCommit = async (folder, name, text) => {
  write(folder, name, text);
  await git(folder, "add", name);
  await git(folder, "commit", "-m", `change ${name}`);
  await git(folder, "push", "origin", "main");
};
const remote = path.join(temp, "remote repo.git");
const seed = path.join(temp, "seed");
const work = path.join(temp, "work");
const other = path.join(temp, "other");

try {
  assert.deepEqual(workspaceGitTargets({ kind: "multi", machine: "build", projects: [
    { alias: "web", path: "/srv/web", status: "ready" },
    { alias: "broken", path: "/srv/broken", status: "failed" },
  ] }), [{ alias: "web", path: "/srv/web", on: "build" }]);
  assert.deepEqual(workspaceGitTargets({ name: "single", machine: null, path: "/srv/one" }), [
    { alias: "single", path: "/srv/one", on: null },
  ]);
  assert.deepEqual(workspaceGitTargets({ path: "~" }), []);
  assert.deepEqual(worktreeBaseTargets({ kind: "multi", mode: "worktree", machine: "build", projects: [
    { alias: "web", path: "/srv/web", status: "ready", base: "upstream/release" },
    { alias: "broken", path: "/srv/broken", status: "failed", base: "origin/main" },
    { alias: "plain", path: "/srv/plain", status: "ready" },
  ] }), [{ alias: "web", path: "/srv/web", base: "upstream/release", on: "build" }]);
  assert.deepEqual(worktreeBaseTargets({ kind: "multi", mode: "link", projects: [
    { alias: "web", path: "/srv/web", status: "ready", base: "upstream/release" },
  ] }), []);
  assert.deepEqual(worktreeBaseTargets({ kind: "single", path: "/srv/one" }), []);

  fs.mkdirSync(seed);
  await git(temp, "init", "--bare", "-b", "main", remote);
  await git(seed, "init", "-b", "main");
  write(seed, "file.txt", "base\n");
  await git(seed, "add", "file.txt");
  await git(seed, "commit", "-m", "base");
  await git(seed, "remote", "add", "origin", remote);
  await git(seed, "push", "-u", "origin", "main");
  await git(temp, "clone", remote, work);
  await git(temp, "clone", remote, other);

  let single = { kind: "single", machine: null, name: "Work", path: work };
  let status = await checkWorkspaceGit(exec, single);
  assert.equal(status.behind, 0);
  assert.equal(status.repos[0].upstream, "origin/main");

  await remoteCommit(other, "remote.txt", "remote\n");
  status = await checkWorkspaceGit(exec, single);
  assert.equal(status.behind, 1);
  assert.equal(status.repos[0].dirty, false);

  let update = await updateWorkspaceGit(exec, single);
  assert.deepEqual(update.results.map((repo) => [repo.alias, repo.state]), [["Work", "updated"]]);
  assert.equal(read(work, "remote.txt"), "remote\n");
  assert.equal(update.status.behind, 0);

  // Local work stops the update; the same commit is fast-forwarded once the
  // working tree is clean again.
  await remoteCommit(other, "second.txt", "second\n");
  write(work, "file.txt", "local work\n");
  status = await checkWorkspaceGit(exec, single);
  assert.equal(status.behind, 1);
  assert.equal(status.repos[0].dirty, true);
  update = await updateWorkspaceGit(exec, single);
  assert.deepEqual(update.results.map((repo) => [repo.alias, repo.state, repo.message]), [["Work", "skipped", "本地有未提交改动"]]);
  assert.equal(read(work, "file.txt"), "local work\n");
  assert.equal(update.status.behind, 1);

  await git(work, "restore", "file.txt");
  update = await updateWorkspaceGit(exec, single);
  assert.equal(update.results[0].state, "updated");
  assert.equal(read(work, "second.txt"), "second\n");

  // Several repositories: each is checked and updated on its own, and a
  // folder that is not a repository is left out.
  const apiRemote = path.join(temp, "api.git");
  const apiSeed = path.join(temp, "api seed");
  const api = path.join(temp, "api");
  const apiOther = path.join(temp, "api other");
  fs.mkdirSync(apiSeed);
  await git(temp, "init", "--bare", "-b", "main", apiRemote);
  await git(apiSeed, "init", "-b", "main");
  write(apiSeed, "api.txt", "base\n");
  await git(apiSeed, "add", "api.txt");
  await git(apiSeed, "commit", "-m", "base");
  await git(apiSeed, "remote", "add", "origin", apiRemote);
  await git(apiSeed, "push", "-u", "origin", "main");
  await git(temp, "clone", apiRemote, api);
  await git(temp, "clone", apiRemote, apiOther);
  await remoteCommit(other, "third.txt", "third\n");
  await remoteCommit(apiOther, "api-change.txt", "remote\n");
  const plain = path.join(temp, "plain");
  fs.mkdirSync(plain);

  const multi = { kind: "multi", machine: null, name: "Task", projects: [
    { alias: "web", path: work, status: "ready" },
    { alias: "api", path: api, status: "ready" },
    { alias: "docs", path: plain, status: "ready" },
  ] };
  status = await checkWorkspaceGit(exec, multi);
  assert.deepEqual(status.repos.map((repo) => [repo.alias, repo.behind]), [["web", 1], ["api", 1]]);
  assert.equal(status.behind, 2);
  update = await updateWorkspaceGit(exec, multi);
  assert.deepEqual(update.results.map((repo) => [repo.alias, repo.state]), [["web", "updated"], ["api", "updated"]]);
  assert.equal(read(work, "third.txt"), "third\n");
  assert.equal(read(api, "api-change.txt"), "remote\n");
  assert.equal(update.status.behind, 0);

  // A branch with no configured upstream still follows a branch of the same
  // name on the remote, and can be fast-forwarded to it.
  const fallback = path.join(temp, "fallback");
  await git(temp, "clone", remote, fallback);
  await git(fallback, "branch", "--unset-upstream");
  await remoteCommit(other, "fallback.txt", "fallback\n");
  const fallbackWorkspace = { name: "Fallback", path: fallback };
  status = await checkWorkspaceGit(exec, fallbackWorkspace);
  assert.equal(status.repos[0].upstream, "origin/main");
  assert.equal(status.behind, 1);
  update = await updateWorkspaceGit(exec, fallbackWorkspace);
  assert.equal(update.results[0].state, "updated");
  assert.equal(read(fallback, "fallback.txt"), "fallback\n");

  // Local changes: stash restores them after the fast-forward; discard drops
  // them only after the update succeeds.
  const changes = path.join(temp, "changes");
  await git(temp, "clone", remote, changes);
  const changesWorkspace = { name: "Changes", path: changes };
  await remoteCommit(other, "stash-remote.txt", "stash remote\n");
  write(changes, "file.txt", "local stash\n");
  status = await checkWorkspaceGit(exec, changesWorkspace);
  assert.equal(status.dirty, true);
  update = await updateWorkspaceGit(exec, changesWorkspace, { dirty: "stash" });
  assert.deepEqual(update.results.map((repo) => [repo.state, repo.dirtyAction, repo.message]), [["updated", "stash", ""]]);
  assert.equal(read(changes, "stash-remote.txt"), "stash remote\n");
  assert.equal(read(changes, "file.txt"), "local stash\n");
  assert.equal(await git(changes, "stash", "list"), "");

  await remoteCommit(other, "discard-remote.txt", "discard remote\n");
  write(changes, "file.txt", "local discard\n");
  update = await updateWorkspaceGit(exec, changesWorkspace, { dirty: "discard" });
  assert.deepEqual(update.results.map((repo) => [repo.state, repo.dirtyAction, repo.message]), [["updated", "discard", ""]]);
  assert.equal(read(changes, "discard-remote.txt"), "discard remote\n");
  assert.equal(read(changes, "file.txt"), "base\n");
  assert.equal(await git(changes, "status", "--porcelain"), "");
  assert.equal(await git(changes, "stash", "list"), "");

  // A failed fast-forward restores the stash; the local change is not lost.
  const collision = path.join(temp, "collision");
  await git(temp, "clone", remote, collision);
  await remoteCommit(other, "collision.txt", "remote collision\n");
  write(collision, "file.txt", "local collision\n");
  write(collision, "collision.txt", "untracked collision\n");
  update = await updateWorkspaceGit(exec, { name: "Collision", path: collision }, { dirty: "stash" });
  assert.equal(update.results[0].state, "failed");
  assert.equal(read(collision, "file.txt"), "local collision\n");
  assert.equal(read(collision, "collision.txt"), "untracked collision\n");
  assert.equal(await git(collision, "stash", "list"), "");

  // Local commits are rebased onto the remote; the discard choice removes
  // only the uncommitted change.
  const diverged = path.join(temp, "diverged");
  await git(temp, "clone", remote, diverged);
  await remoteCommit(other, "diverged-remote.txt", "remote\n");
  write(diverged, "local-commit.txt", "local commit\n");
  await git(diverged, "add", "local-commit.txt");
  await git(diverged, "commit", "-m", "local commit");
  write(diverged, "file.txt", "local diverged\n");
  update = await updateWorkspaceGit(exec, { name: "Diverged", path: diverged }, { dirty: "discard" });
  assert.deepEqual(update.results.map((repo) => [repo.state, repo.strategy, repo.dirtyAction]), [["updated", "rebase", "discard"]]);
  assert.equal(read(diverged, "diverged-remote.txt"), "remote\n");
  assert.equal(read(diverged, "local-commit.txt"), "local commit\n");
  assert.equal(read(diverged, "file.txt"), "base\n");
  assert.equal(await git(diverged, "status", "--porcelain"), "");
  assert.equal(await git(diverged, "stash", "list"), "");
  assert.equal(await git(diverged, "log", "-1", "--format=%s"), "local commit");

  // "reset" aligns the branch with the remote and drops the local commit;
  // stashing keeps the uncommitted change. "skip" leaves the branch for the
  // dialog to ask about.
  const reset = path.join(temp, "reset");
  await git(temp, "clone", remote, reset);
  await remoteCommit(other, "reset-remote.txt", "remote reset\n");
  write(reset, "local-reset.txt", "local commit\n");
  await git(reset, "add", "local-reset.txt");
  await git(reset, "commit", "-m", "local reset commit");
  write(reset, "file.txt", "local reset dirty\n");
  const resetBefore = await git(reset, "rev-parse", "HEAD");
  update = await updateWorkspaceGit(exec, { name: "Reset", path: reset }, { dirty: "stash", diverged: "skip" });
  assert.deepEqual(update.results.map((repo) => [repo.state, repo.message]), [["skipped", "本地与远端已分叉"]]);
  assert.equal(await git(reset, "rev-parse", "HEAD"), resetBefore);
  assert.equal(read(reset, "file.txt"), "local reset dirty\n");
  update = await updateWorkspaceGit(exec, { name: "Reset", path: reset }, { dirty: "stash", diverged: "reset" });
  assert.deepEqual(update.results.map((repo) => [repo.state, repo.strategy, repo.dirtyAction]), [["updated", "reset", "stash"]]);
  assert.equal(read(reset, "reset-remote.txt"), "remote reset\n");
  assert.equal(fs.existsSync(path.join(reset, "local-reset.txt")), false);
  assert.equal(read(reset, "file.txt"), "local reset dirty\n");
  assert.equal(await git(reset, "stash", "list"), "");
  assert.equal(await git(reset, "rev-parse", "HEAD"), await git(reset, "rev-parse", "origin/main"));

  // A rebase conflict aborts and restores the branch and working tree.
  const conflict = path.join(temp, "conflict");
  await git(temp, "clone", remote, conflict);
  write(conflict, "file.txt", "local conflict\n");
  await git(conflict, "add", "file.txt");
  await git(conflict, "commit", "-m", "local file conflict");
  await remoteCommit(other, "file.txt", "remote conflict\n");
  const conflictHead = await git(conflict, "rev-parse", "HEAD");
  update = await updateWorkspaceGit(exec, { name: "Conflict", path: conflict }, { dirty: "stash" });
  assert.equal(update.results[0].state, "failed");
  assert.match(update.results[0].message, /变基/);
  assert.equal(await git(conflict, "rev-parse", "HEAD"), conflictHead);
  assert.equal(await git(conflict, "status", "--porcelain"), "");
  assert.equal(read(conflict, "file.txt"), "local conflict\n");

  // A repository without an upstream branch never warns, and a non-Git
  // folder produces no repository at all.
  const local = path.join(temp, "local");
  fs.mkdirSync(local);
  await git(local, "init", "-b", "main");
  write(local, "local.txt", "local\n");
  await git(local, "add", "local.txt");
  await git(local, "commit", "-m", "local");
  status = await checkWorkspaceGit(exec, { name: "Local", path: local });
  assert.equal(status.repos.length, 1);
  assert.equal(status.repos[0].upstream, null);
  assert.equal(status.behind, 0);
  update = await updateWorkspaceGit(exec, { name: "Local", path: local });
  assert.deepEqual(update.results, []);
  assert.equal(update.status.behind, 0);

  status = await checkWorkspaceGit(exec, { name: "Plain", path: plain });
  assert.equal(status.repos.length, 0);
  assert.equal(status.behind, 0);
  update = await updateWorkspaceGit(exec, { name: "Plain", path: plain });
  assert.deepEqual(update.results, []);
  assert.equal(update.status.repos.length, 0);

  // A worktree workspace follows the branch each project started from. New
  // commits on that base are fast-forwarded in, or the branch's own commits are
  // rebased onto it; a conflict leaves the branch and the working tree exactly
  // as they were, and the same rebase is not retried or announced twice.
  const wtRemote = path.join(temp, "worktree.git");
  const wtSeed = path.join(temp, "worktree seed");
  const wtRepo = path.join(temp, "worktree repo");
  const wtBase = path.join(temp, "worktree base");
  const wtCopy = path.join(temp, "worktree copy");
  fs.mkdirSync(wtSeed);
  await git(temp, "init", "--bare", "-b", "release", wtRemote);
  await git(wtSeed, "init", "-b", "release");
  write(wtSeed, "shared.txt", "base\n");
  await git(wtSeed, "add", "shared.txt");
  await git(wtSeed, "commit", "-m", "base");
  await git(wtSeed, "remote", "add", "origin", wtRemote);
  await git(wtSeed, "push", "-u", "origin", "release");
  await git(temp, "clone", wtRemote, wtRepo);
  await git(wtRepo, "remote", "add", "upstream", wtRemote);
  await git(wtRepo, "fetch", "upstream");
  await git(wtRepo, "worktree", "add", "-b", "task", wtCopy, "upstream/release");
  await git(temp, "clone", wtRemote, wtBase);

  const worktreeWorkspace = { kind: "multi", machine: null, name: "Task", mode: "worktree", projects: [
    { alias: "web", path: wtCopy, status: "ready", branch: "task", base: "upstream/release" },
  ] };
  const pushBase = async (name, text) => {
    write(wtBase, name, text);
    await git(wtBase, "add", name);
    await git(wtBase, "commit", "-m", `release ${name}`);
    await git(wtBase, "push", "origin", "HEAD:release");
  };
  const attempted = new Map();

  await pushBase("remote.txt", "release 1\n");
  let sync = await syncWorktreeBases(exec, worktreeWorkspace, { attempted });
  assert.deepEqual(sync.results.map((repo) => [repo.state, repo.strategy, repo.merged]), [["updated", "fast-forward", 1]]);
  assert.equal(read(wtCopy, "remote.txt"), "release 1\n");
  assert.equal(await git(wtCopy, "log", "-1", "--format=%s"), "release remote.txt");

  write(wtCopy, "local.txt", "local\n");
  await git(wtCopy, "add", "local.txt");
  await git(wtCopy, "commit", "-m", "local work");
  await pushBase("remote-2.txt", "release 2\n");
  sync = await syncWorktreeBases(exec, worktreeWorkspace, { attempted });
  assert.deepEqual(sync.results.map((repo) => [repo.state, repo.strategy, repo.merged]), [["updated", "rebase", 1]]);
  assert.equal(read(wtCopy, "local.txt"), "local\n");
  assert.equal(read(wtCopy, "remote-2.txt"), "release 2\n");
  const mergedCounts = await git(wtCopy, "rev-list", "--count", "--left-right", "HEAD...upstream/release");
  assert.equal(mergedCounts.split(/\s+/)[1], "0");
  // The local commit sits on top of the new base, with no merge commit.
  assert.equal(await git(wtCopy, "rev-list", "--count", "--merges", "HEAD"), "0");
  assert.equal(await git(wtCopy, "rev-list", "--count", "upstream/release..HEAD"), "1");
  assert.match(await git(wtCopy, "log", "-2", "--format=%s"), /local work/);

  write(wtCopy, "shared.txt", "local conflict\n");
  await git(wtCopy, "add", "shared.txt");
  await git(wtCopy, "commit", "-m", "local conflict");
  await pushBase("shared.txt", "remote conflict\n");
  const beforeConflict = await git(wtCopy, "rev-parse", "HEAD");
  sync = await syncWorktreeBases(exec, worktreeWorkspace, { attempted });
  assert.deepEqual(sync.results.map((repo) => [repo.state, repo.notify]), [["conflict", true]]);
  assert.match(sync.results[0].message, /变基冲突/);
  assert.equal(await git(wtCopy, "rev-parse", "HEAD"), beforeConflict);
  assert.equal(await git(wtCopy, "status", "--porcelain"), "");
  assert.equal(read(wtCopy, "shared.txt"), "local conflict\n");
  assert.equal(await git(wtCopy, "stash", "list"), "");
  sync = await syncWorktreeBases(exec, worktreeWorkspace, { attempted });
  assert.deepEqual(sync.results.map((repo) => [repo.state, repo.notify]), [["conflict", false]]);
  assert.equal(await git(wtCopy, "rev-parse", "HEAD"), beforeConflict);

  // Uncommitted tracked changes hold the update back without touching them.
  write(wtCopy, "local.txt", "uncommitted\n");
  await pushBase("remote-3.txt", "release 3\n");
  sync = await syncWorktreeBases(exec, worktreeWorkspace, { attempted });
  assert.deepEqual(sync.results.map((repo) => [repo.state, repo.message]), [["skipped", "本地有未提交改动"]]);
  assert.equal(await git(wtCopy, "rev-parse", "HEAD"), beforeConflict);
  assert.equal(read(wtCopy, "local.txt"), "uncommitted\n");
  await git(wtCopy, "restore", "local.txt");

  // A working tree that was only dirty is retried once it is clean again.
  sync = await syncWorktreeBases(exec, worktreeWorkspace, { attempted });
  assert.deepEqual(sync.results.map((repo) => [repo.state, repo.notify]), [["conflict", true]]);
  assert.equal(await git(wtCopy, "rev-parse", "HEAD"), beforeConflict);

  // A merge refused by an untracked file is not remembered as a conflict:
  // once the file is gone, the next pass brings the base in.
  const blockedCopy = path.join(temp, "worktree blocked");
  await git(wtRepo, "worktree", "add", "-b", "blocked", blockedCopy, "upstream/release");
  const blockedWorkspace = { ...worktreeWorkspace, projects: [
    { alias: "blocked", path: blockedCopy, status: "ready", base: "upstream/release" },
  ] };
  const blockedAttempted = new Map();
  write(blockedCopy, "blocked.txt", "untracked\n");
  await pushBase("blocked.txt", "release blocked\n");
  sync = await syncWorktreeBases(exec, blockedWorkspace, { attempted: blockedAttempted });
  assert.deepEqual(sync.results.map((repo) => [repo.state, repo.notify]), [["conflict", true]]);
  assert.equal(read(blockedCopy, "blocked.txt"), "untracked\n");
  fs.unlinkSync(path.join(blockedCopy, "blocked.txt"));
  sync = await syncWorktreeBases(exec, blockedWorkspace, { attempted: blockedAttempted });
  assert.deepEqual(sync.results.map((repo) => [repo.state, repo.strategy]), [["updated", "fast-forward"]]);
  assert.equal(read(blockedCopy, "blocked.txt"), "release blocked\n");

  // A rebase already in progress is left alone, not aborted as if this scan
  // had started it.
  const rebasingCopy = path.join(temp, "worktree rebasing");
  await git(wtRepo, "fetch", "upstream");
  await git(wtRepo, "worktree", "add", "-b", "rebasing", rebasingCopy, "upstream/release");
  const rebasingWorkspace = { ...worktreeWorkspace, projects: [
    { alias: "rebasing", path: rebasingCopy, status: "ready", base: "upstream/release" },
  ] };
  write(rebasingCopy, "shared.txt", "local rebasing\n");
  await git(rebasingCopy, "add", "shared.txt");
  await git(rebasingCopy, "commit", "-m", "local rebasing");
  await pushBase("shared.txt", "remote rebasing\n");
  await git(rebasingCopy, "fetch", "upstream");
  const startedRebase = await exec("git", ["rebase", "--quiet", "upstream/release"], { cwd: rebasingCopy, env });
  assert.notEqual(startedRebase.code, 0);
  const rebaseHead = await git(rebasingCopy, "rev-parse", "HEAD");
  assert.equal((await exec("git", ["rev-parse", "--verify", "--quiet", "REBASE_HEAD"], { cwd: rebasingCopy, env })).code, 0);
  sync = await syncWorktreeBases(exec, rebasingWorkspace, { attempted: new Map() });
  assert.deepEqual(sync.results.map((repo) => [repo.state, repo.message]), [["skipped", "仓库正处于变基中"]]);
  assert.equal(await git(rebasingCopy, "rev-parse", "HEAD"), rebaseHead);
  assert.equal((await exec("git", ["rev-parse", "--verify", "--quiet", "REBASE_HEAD"], { cwd: rebasingCopy, env })).code, 0);
  await git(rebasingCopy, "rebase", "--abort");
  assert.equal(await git(rebasingCopy, "status", "--porcelain"), "");

  // A base that cannot be found is a failure, not a guess; nothing changes.
  const missingBase = { ...worktreeWorkspace, projects: [
    { alias: "web", path: wtCopy, status: "ready", base: "upstream/missing" },
  ] };
  sync = await syncWorktreeBases(exec, missingBase, { attempted: new Map() });
  assert.equal(sync.results[0].state, "failed");
  assert.match(sync.results[0].message, /找不到基准分支/);
  assert.equal(await git(wtCopy, "rev-parse", "HEAD"), beforeConflict);

  console.log("Git sync tests passed");
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
