// Periodically looks for new commits on the remote branch a workspace folder
// tracks, and fast-forwards it on request. A worktree workspace also follows
// the branch each project started from, rebasing its work onto it. A workspace
// may hold several repositories; each is checked and updated on its own.
//
// The sidebar keeps the results in memory; nothing here waits on a timer.

export const GIT_FETCH_INTERVAL = 5 * 60 * 1000;
const COMMAND_TIMEOUT = 15 * 1000;
const FETCH_TIMEOUT = 2 * 60 * 1000;
const PULL_TIMEOUT = 2 * 60 * 1000;

// The folders of a workspace that stand for a Git repository. A multi-folder
// workspace skips projects that failed or are still being created. A single
// folder is one target, whether it is a repository or not: the check reports
// that it is not one, and no warning is shown.
export function workspaceGitTargets(workspace) {
  if (!workspace) return [];
  const on = workspace.machine ?? null;
  if (workspace.kind === "multi") {
    return (workspace.projects ?? [])
      .filter((project) => project?.status === "ready" && project.path)
      .map((project) => ({ alias: String(project.alias ?? ""), path: project.path, on }));
  }
  if (!workspace.path || workspace.path === "~") return [];
  return [{ alias: String(workspace.name ?? "").trim(), path: workspace.path, on }];
}

// The worktrees of a workspace and the branch each was started from. Only a
// multi-folder workspace in worktree mode records that (`project.base`); a
// linked workspace has no worktree of its own, and a project not finished
// creating is left alone.
export function worktreeBaseTargets(workspace) {
  if (!workspace || workspace.kind !== "multi" || workspace.mode !== "worktree") return [];
  const on = workspace.machine ?? null;
  return (workspace.projects ?? [])
    .filter((project) => project?.status === "ready" && project.path && project.base)
    .map((project) => ({
      alias: String(project.alias ?? ""),
      path: project.path,
      base: String(project.base),
      on,
    }));
}

const homes = new Map();

// An older saved workspace may still say "~/code"; exec does not expand it.
async function localPath(exec, target) {
  const text = String(target.path ?? "");
  if (text !== "~" && !text.startsWith("~/")) return text;
  const key = target.on ?? null;
  if (!homes.has(key)) {
    let home = "";
    try {
      const result = await exec("sh", ["-c", 'printf %s "$HOME"'], { on: target.on });
      if (result?.code === 0) home = String(result.stdout ?? "").trim();
    } catch {}
    if (!home) {
      try {
        const result = await exec("powershell.exe", ["-NoProfile", "-Command", "[Console]::Write($HOME)"], { on: target.on });
        if (result?.code === 0) home = String(result.stdout ?? "").trim();
      } catch {}
    }
    homes.set(key, home);
  }
  const home = homes.get(key);
  return home ? `${home}${text.slice(1)}` : text;
}

async function git(exec, target, args, timeout = COMMAND_TIMEOUT) {
  try {
    const result = await exec("git", args, { cwd: target.path, on: target.on, timeout });
    const out = String(result?.stdout ?? "").trim();
    return { ok: result?.code === 0, out, err: String(result?.stderr ?? "").trim() || out };
  } catch (error) {
    return { ok: false, out: "", err: String(error?.message ?? error).trim() };
  }
}

// The remote a branch is configured to track, else the remote that has a
// branch of the same name. The returned upstream is `remote/branch` unless
// Git already reports one.
async function tracking(exec, target, branch) {
  const upstreamResult = await git(exec, target, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]);
  const configured = await git(exec, target, ["config", "--get", `branch.${branch}.remote`]);
  const configuredRemote = configured.ok && configured.out !== "." ? configured.out : "";
  if (upstreamResult.ok && upstreamResult.out) {
    if (configuredRemote) return { upstream: upstreamResult.out, remote: configuredRemote };
    const remotes = await git(exec, target, ["remote"]);
    const names = remotes.ok ? remotes.out.split("\n").map((name) => name.trim()).filter(Boolean) : [];
    // A remote name may contain a slash, so the longest prefix owns the ref.
    const remote = [...names].sort((a, b) => b.length - a.length)
      .find((name) => upstreamResult.out.startsWith(`${name}/`)) ?? "";
    return { upstream: upstreamResult.out, remote };
  }
  if (!branch) return { upstream: null, remote: "" };
  const remotes = await git(exec, target, ["remote"]);
  const names = remotes.ok ? remotes.out.split("\n").map((name) => name.trim()).filter(Boolean) : [];
  const remote = configuredRemote || (names.includes("origin") ? "origin" : names[0] ?? "");
  if (!remote) return { upstream: null, remote: "" };
  // A worktree's new branch may not be pushed yet, but a branch of the same
  // name on the remote is still the one to ask about.
  const ref = `refs/remotes/${remote}/${branch}`;
  const exists = await git(exec, target, ["show-ref", "--verify", "--quiet", ref]);
  return { upstream: exists.ok ? `${remote}/${branch}` : null, remote };
}

async function inspect(exec, target, { fetch = true } = {}) {
  const folder = await localPath(exec, target);
  const local = { ...target, path: folder };
  const top = await git(exec, local, ["rev-parse", "--show-toplevel"]);
  if (!top.ok) return { ...local, repo: false };
  const branchResult = await git(exec, local, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const branch = branchResult.ok && branchResult.out !== "HEAD" ? branchResult.out : null;
  const { upstream, remote } = branch ? await tracking(exec, local, branch) : { upstream: null, remote: "" };
  let fetchError = "";
  if (fetch && upstream && remote && remote !== ".") {
    const fetched = await git(exec, local, ["fetch", "--quiet", remote], FETCH_TIMEOUT);
    if (!fetched.ok) fetchError = fetched.err || "无法获取远端更新";
  }
  let ahead = 0;
  let behind = 0;
  let error = "";
  if (upstream) {
    const counts = await git(exec, local, ["rev-list", "--count", "--left-right", `HEAD...${upstream}`]);
    if (counts.ok) {
      const [left, right] = counts.out.split(/\s+/).map(Number);
      ahead = Number.isFinite(left) ? left : 0;
      behind = Number.isFinite(right) ? right : 0;
    } else {
      error = counts.err || "无法比较本地与远端";
    }
  }
  let dirty = false;
  if (behind > 0) {
    const status = await git(exec, local, ["status", "--porcelain=v1", "-uno"]);
    dirty = status.ok && Boolean(status.out);
  }
  return { ...local, repo: true, top: top.out, branch, upstream, ahead, behind, dirty, fetchError, error };
}

function summarize(repos) {
  return {
    at: Date.now(),
    repos,
    behind: repos.reduce((total, repo) => total + (repo.behind || 0), 0),
    dirty: repos.some((repo) => repo.behind > 0 && repo.dirty),
    error: repos.find((repo) => repo.error)?.error ?? "",
  };
}

// Fetches each repository once and reports how far its upstream is ahead.
// Non-Git folders are left out, so they never produce a warning.
export async function checkWorkspaceGit(exec, workspace, options = {}) {
  const repos = [];
  for (const target of workspaceGitTargets(workspace)) {
    const info = await inspect(exec, target, options);
    if (info.repo) repos.push(info);
  }
  return summarize(repos);
}

// Fetches again, then fast-forwards every repository that is behind. A
// repository also carrying local commits is rebased onto its upstream, or
// reset to it when `diverged` says "reset"; "skip" leaves it for a choice.
// With local changes, `dirty` decides what happens: "skip" (the default)
// leaves the repository alone, "stash" saves the changes, updates, and restores
// them, and "discard" saves the changes first so a failed update can restore
// them, then drops that stash once the update succeeds. A conflicted rebase is
// aborted and the working tree restored. Results are per repository, so one
// failure does not stop the others.
export async function updateWorkspaceGit(exec, workspace, { dirty = "skip", diverged = "rebase" } = {}) {
  const policy = dirty === "stash" || dirty === "discard" ? dirty : "skip";
  const rebasePolicy = diverged === "reset" ? "reset" : diverged === "skip" ? "skip" : "rebase";
  const results = [];
  const repos = [];
  for (const target of workspaceGitTargets(workspace)) {
    const info = await inspect(exec, target, { fetch: true });
    if (!info.repo) continue;
    if (!info.upstream || info.behind === 0) {
      repos.push(info);
      continue;
    }
    if (info.fetchError) {
      repos.push(info);
      results.push({ ...info, state: "failed", message: info.fetchError });
      continue;
    }
    if (info.dirty && policy === "skip") {
      repos.push(info);
      results.push({ ...info, state: "skipped", message: "本地有未提交改动" });
      continue;
    }
    if (info.ahead > 0 && rebasePolicy === "skip") {
      repos.push(info);
      results.push({ ...info, state: "skipped", message: "本地与远端已分叉" });
      continue;
    }
    // Even a discard goes through a stash first, so a failed merge leaves the
    // work where it was; a successful update drops it.
    let stashCreated = false;
    if (info.dirty) {
      const local = { ...target, path: info.path };
      const before = await git(exec, local, ["rev-parse", "-q", "--verify", "refs/stash"]);
      const saved = await git(exec, local, ["stash", "push", "--quiet", "-m", `herdr: 更新前保存 ${info.alias || "工作区"}`]);
      if (!saved.ok) {
        repos.push(info);
        results.push({ ...info, state: "failed", message: saved.err || "无法贮藏本地改动" });
        continue;
      }
      const after = await git(exec, local, ["rev-parse", "-q", "--verify", "refs/stash"]);
      stashCreated = after.ok && (!before.ok || after.out !== before.out);
    }
    const local = { ...target, path: info.path };
    const restore = async () => {
      if (!stashCreated) return "";
      const restored = await git(exec, local, ["stash", "pop", "--quiet"]);
      return restored.ok ? "" : "；本地改动保留在 git stash";
    };
    // Local commits are kept by rebasing, or dropped by resetting the branch
    // to its upstream. A conflict aborts the rebase and puts the branch and
    // working tree back.
    const rebased = info.ahead > 0 && rebasePolicy === "rebase";
    const reset = info.ahead > 0 && rebasePolicy === "reset";
    if (rebased) {
      const result = await git(exec, local, ["rebase", "--quiet", info.upstream], PULL_TIMEOUT);
      if (!result.ok) {
        let message = `变基到 ${info.upstream} 失败：${result.err || "无法应用本地提交"}`;
        const aborted = await git(exec, local, ["rebase", "--abort"], PULL_TIMEOUT);
        if (!aborted.ok) message += "；无法自动中止变基，请检查仓库";
        message += await restore();
        repos.push(info);
        results.push({ ...info, state: "failed", message });
        continue;
      }
    } else if (reset) {
      const result = await git(exec, local, ["reset", "--hard", "--quiet", info.upstream], PULL_TIMEOUT);
      if (!result.ok) {
        const message = `重置到 ${info.upstream} 失败：${result.err || "无法移动分支"}` + await restore();
        repos.push(info);
        results.push({ ...info, state: "failed", message });
        continue;
      }
    } else {
      const merged = await git(exec, local, ["merge", "--ff-only", "--quiet", info.upstream], PULL_TIMEOUT);
      if (!merged.ok) {
        const message = (merged.err || "无法快进到远端分支") + await restore();
        repos.push(info);
        results.push({ ...info, state: "failed", message });
        continue;
      }
    }
    let dirtyAction = "";
    let message = "";
    if (stashCreated) {
      dirtyAction = policy;
      const settled = await git(exec, local, ["stash", policy === "discard" ? "drop" : "pop", "--quiet"]);
      if (!settled.ok) {
        message = policy === "discard"
          ? "本地改动仍保留在 git stash"
          : "恢复本地改动时发生冲突，改动保留在 git stash";
      }
    }
    const after = await inspect(exec, local, { fetch: false });
    const next = after.repo ? after : { ...info, behind: 0, ahead: 0 };
    repos.push(next);
    results.push({ ...next, state: "updated", dirtyAction, message, strategy: reset ? "reset" : rebased ? "rebase" : "fast-forward" });
  }
  return { results, status: summarize(repos) };
}

// The remote a base ref belongs to. A remote branch is spelled
// `<remote>/<branch>`; the longest remote name owns the ref. A local branch
// base has no remote: its checkout keeps it current, so nothing is fetched.
async function baseRemote(exec, target, base) {
  if (!base || base === "HEAD") return "";
  const remotes = await git(exec, target, ["remote"]);
  if (!remotes.ok) return "";
  const names = remotes.out.split("\n").map((name) => name.trim()).filter(Boolean)
    .sort((a, b) => b.length - a.length);
  return names.find((name) => base.startsWith(`${name}/`)) ?? "";
}

// Reads one worktree against the branch it was started from. Like inspect,
// this fetches the base's remote first; a base that cannot be fetched or
// resolved carries an error, and the caller must leave the repository alone.
async function inspectBase(exec, target, { fetch = true } = {}) {
  const folder = await localPath(exec, target);
  const local = { ...target, path: folder };
  const top = await git(exec, local, ["rev-parse", "--show-toplevel"]);
  if (!top.ok) return { ...local, repo: false };
  const head = await git(exec, local, ["rev-parse", "HEAD"]);
  const branchResult = await git(exec, local, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const branch = branchResult.ok && branchResult.out !== "HEAD" ? branchResult.out : null;
  if (!head.ok || !branch) {
    return {
      ...local, repo: true, head: head.out, branch: null, base: target.base,
      baseCommit: "", ahead: 0, behind: 0, dirty: false, error: "不在任何分支上",
    };
  }
  const remote = await baseRemote(exec, local, target.base);
  let fetchError = "";
  if (fetch && remote) {
    const fetched = await git(exec, local, ["fetch", "--quiet", remote], FETCH_TIMEOUT);
    if (!fetched.ok) fetchError = fetched.err || `无法从 ${remote} 获取更新`;
  }
  const commit = await git(exec, local, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${target.base}^{commit}`]);
  if (!commit.ok) {
    return {
      ...local, repo: true, head: head.out, branch, base: target.base,
      baseCommit: "", ahead: 0, behind: 0, dirty: false, fetchError,
      error: fetchError || `找不到基准分支 ${target.base}`,
    };
  }
  if (fetchError) {
    return {
      ...local, repo: true, head: head.out, branch, base: target.base,
      baseCommit: commit.out, ahead: 0, behind: 0, dirty: false, fetchError, error: fetchError,
    };
  }
  let ahead = 0;
  let behind = 0;
  let error = "";
  const counts = await git(exec, local, ["rev-list", "--count", "--left-right", `HEAD...${target.base}`]);
  if (counts.ok) {
    const [left, right] = counts.out.split(/\s+/).map(Number);
    ahead = Number.isFinite(left) ? left : 0;
    behind = Number.isFinite(right) ? right : 0;
  } else {
    error = counts.err || "无法比较基准分支";
  }
  let dirty = false;
  if (behind > 0) {
    const status = await git(exec, local, ["status", "--porcelain=v1", "-uno"]);
    dirty = status.ok && Boolean(status.out);
  }
  return {
    ...local, repo: true, head: head.out, branch, base: target.base, baseCommit: commit.out,
    ahead, behind, dirty, fetchError: "", error,
  };
}

// Brings the base branch of each worktree up to date without ever asking a
// question: a branch with no commits of its own is fast-forwarded, one with
// local commits is rebased onto the base, and a rebase that conflicts is
// aborted, leaving the branch and the working tree exactly as they were.
// Repositories with tracked local changes, an unfinished merge or rebase, or a
// base that cannot be fetched are skipped untouched. `attempted` remembers a
// conflict (and a failure notice) by the commits it saw, so the next pass
// neither retries the same rebase nor repeats the notice; a new commit on
// either side clears it. Results are per repository, so one repository does not
// stop the others.
export async function syncWorktreeBases(exec, workspace, { attempted = new Map() } = {}) {
  const results = [];
  const repos = [];
  for (const target of worktreeBaseTargets(workspace)) {
    const info = await inspectBase(exec, target);
    if (!info.repo) continue;
    if (info.error) {
      const stamp = `${info.head ?? ""}:${info.baseCommit ?? ""}`;
      const repeated = attempted.get(target.path)?.stamp === stamp;
      // A conflicted rebase detaches HEAD, so inspectBase reports "not on a
      // branch" before the checks below can see it. Leave it alone instead of
      // failing or aborting it.
      const local = { ...target, path: info.path };
      const rebasing = await git(exec, local, ["rev-parse", "--verify", "--quiet", "REBASE_HEAD"]);
      const merging = rebasing.ok ? { ok: false } : await git(exec, local, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"]);
      if (rebasing.ok || merging.ok) {
        if (!repeated) attempted.set(target.path, { stamp, conflict: false });
        repos.push(info);
        results.push({ ...info, state: "skipped", message: rebasing.ok ? "仓库正处于变基中" : "仓库正处于合并中", notify: !repeated });
        continue;
      }
      if (!repeated) attempted.set(target.path, { stamp, conflict: false });
      repos.push(info);
      results.push({ ...info, state: "failed", message: info.error, notify: !repeated });
      continue;
    }
    if (info.behind === 0) {
      attempted.delete(target.path);
      repos.push(info);
      continue;
    }
    const stamp = `${info.head}:${info.baseCommit}`;
    const entry = attempted.get(target.path);
    const repeated = entry?.stamp === stamp;
    const local = { ...target, path: info.path };
    // Aborting another merge or rebase in progress would throw away its
    // resolution. This comes before the dirty check: a stopped merge or rebase
    // shows its conflicted files as local changes.
    const merging = await git(exec, local, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"]);
    if (merging.ok) {
      if (!repeated) attempted.set(target.path, { stamp, conflict: false });
      repos.push(info);
      results.push({ ...info, state: "skipped", message: "仓库正处于合并中", notify: !repeated });
      continue;
    }
    const rebasing = await git(exec, local, ["rev-parse", "--verify", "--quiet", "REBASE_HEAD"]);
    if (rebasing.ok) {
      if (!repeated) attempted.set(target.path, { stamp, conflict: false });
      repos.push(info);
      results.push({ ...info, state: "skipped", message: "仓库正处于变基中", notify: !repeated });
      continue;
    }
    if (info.dirty) {
      if (!repeated) attempted.set(target.path, { stamp, conflict: false });
      repos.push(info);
      results.push({ ...info, state: "skipped", message: "本地有未提交改动", notify: !repeated });
      continue;
    }
    // Only a rebase that failed on these same commits is presumed to fail the
    // same way again; a working tree that was merely dirty is retried.
    if (repeated && entry.conflict) {
      repos.push(info);
      results.push({ ...info, state: "conflict", message: `与 ${info.base} 变基冲突或无法完成，已跳过；工作区未改变`, notify: false });
      continue;
    }
    // A branch with none of its own commits only moves forward; otherwise its
    // commits are replayed on top of the base, so no merge commit is left.
    const strategy = info.ahead > 0 ? "rebase" : "fast-forward";
    const updated = await git(exec, local, strategy === "rebase"
      ? ["rebase", "--quiet", "--", info.base]
      : ["merge", "--ff-only", "--quiet", "--", info.base], PULL_TIMEOUT);
    if (!updated.ok) {
      // A conflicted rebase leaves REBASE_HEAD behind; aborting puts the branch
      // and the working tree back. A rebase refused before it started (an
      // untracked file in the way, a failing hook) has nothing to abort and is
      // tried again on a later pass.
      const inRebase = await git(exec, local, ["rev-parse", "--verify", "--quiet", "REBASE_HEAD"]);
      const aborted = inRebase.ok ? await git(exec, local, ["rebase", "--abort"], PULL_TIMEOUT) : { ok: false, err: "" };
      const after = await git(exec, local, ["rev-parse", "HEAD"]);
      const clean = await git(exec, local, ["status", "--porcelain=v1", "-uno"]);
      const restored = after.ok && after.out === info.head && clean.ok && !clean.out;
      attempted.set(target.path, { stamp, conflict: inRebase.ok || !restored });
      repos.push(info);
      results.push({
        ...info, state: restored ? "conflict" : "failed", strategy, notify: true,
        message: restored
          ? `与 ${info.base} 变基冲突或无法完成，已跳过；工作区未改变`
          : `与 ${info.base} 变基失败，且未能自动恢复；请检查仓库${aborted.ok ? "" : `（${aborted.err || "git rebase --abort 失败"}）`}`,
      });
      continue;
    }
    attempted.delete(target.path);
    const after = await inspectBase(exec, local, { fetch: false });
    const next = after.repo && !after.error ? after : { ...info, behind: 0 };
    repos.push(next);
    results.push({ ...next, state: "updated", strategy, merged: info.behind, message: "", notify: true });
  }
  return { results, repos };
}
