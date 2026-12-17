import { workspaceBackend } from "./workspace-backend.js";

export function createWorkspaceClient(exec) {
  const interpreters = new Map();
  return async (action, data, machine = null) => {
    let interpreter = interpreters.get(machine);
    if (!interpreter) {
      for (const candidate of [["python3"], ["python"], ["py", "-3"]]) {
        let result;
        try {
          result = await exec(candidate[0], [...candidate.slice(1), "--version"], { on: machine });
        } catch {
          continue;
        }
        if (result.code === 0 && /^Python 3\./.test((result.stdout || result.stderr || "").trim())) {
          interpreter = candidate;
          interpreters.set(machine, candidate);
          break;
        }
      }
    }
    if (!interpreter) throw new Error("这台机器需要 Python 3。请安装后重试。");
    const result = await exec(interpreter[0], [
      ...interpreter.slice(1), "-I", "-c", workspaceBackend,
      JSON.stringify({ ...data, machine, action }),
    ], { on: machine });
    let response;
    try {
      response = JSON.parse(result.stdout);
    } catch {
      throw new Error((result.stderr || result.stdout || "工作区操作没有返回结果").trim());
    }
    if (result.code !== 0 || response.error) throw new Error(response.error || result.stderr || "工作区操作失败");
    return response.workspace;
  };
}

// A Herdr display name may differ from the OpenSSH destination, including its user and port.
export function antigravitySshTarget(machines, name) {
  const machine = machines.find((item) => item.name === name);
  return machine && !machine.via ? machine.target || null : null;
}

export async function openAntigravityProject(operate, path, machine, target) {
  if (!machine) return operate("open-antigravity", { path });
  if (!target) throw new Error("找不到这台机器的 SSH 连接地址。");
  const project = await operate("prepare-antigravity-project", { path }, machine);
  await operate("open-antigravity-ssh", { target });
  return project;
}

export function workspaceContainsPath(workspace, folder) {
  const normalize = (value) => {
    const path = String(value ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
    return /^[A-Za-z]:\//.test(path) ? path.toLowerCase() : path;
  };
  const root = normalize(workspace.rootPath ?? workspace.path);
  const path = normalize(folder);
  return Boolean(root && path && (path === root || path.startsWith(`${root}/`)));
}

export function workspaceForSpace(space, workspaces, folder) {
  const candidates = workspaces.filter((ws) => (ws.machine ?? null) === (space.machine ?? null) && ws.kind === "multi");
  return candidates.find((ws) => ws.spaceIds?.includes(space.id))
    ?? candidates.find((ws) => workspaceContainsPath(ws, folder));
}

// The folders a new worktree copy of a multi-folder workspace (the sidebar's
// "新建工作树") starts with: the same repositories, each from the base branch its
// worktree started from. A workspace of links records none, so those start
// from the repository's default.
export function worktreeCopy(workspace) {
  return (workspace?.projects ?? []).filter((project) => project?.sourcePath).map((project) => ({
    alias: project.alias, sourcePath: project.sourcePath, ...(project.base ? { base: project.base } : {}),
  }));
}

export function agentArguments(agent, workspace) {
  const argv = [...agent.run];
  if (workspace.mode !== "link") return argv;
  const paths = workspace.projects.filter((project) => project.status === "ready").map((project) => project.realPath);
  const executable = String(argv[0] ?? "").split(/[\\/]/).pop().replace(/\.(exe|cmd)$/i, "");
  if (agent.key !== "claude" && executable !== "claude" && paths.length) {
    throw new Error("目前只有 Claude Code 会自动获得链接目标的访问权限。请先打开终端，为这个 Agent 配置目录权限后再启动。");
  }
  if (paths.length) argv.push("--add-dir", ...paths);
  return argv;
}

// The base-branch dropdown of a new worktree: local branches, then each remote's
// (origin first, then the rest by name, so a fork's `upstream` has its own group).
// `repos` are inspectRepo results. With several, `count` says how many of them
// have a branch, and `current` / `tracking` how many have it checked out or as
// the current branch's upstream. A group lists at most `limit` branches; `more`
// is how many a narrower query would show.
export function branchMenu(repos, query = "", limit = 100) {
  const entries = new Map();
  for (const repo of repos) {
    for (const ref of repo?.refs ?? []) {
      const key = `${ref.kind}:${ref.name}`;
      let entry = entries.get(key);
      if (!entry) {
        entry = {
          name: ref.name, kind: ref.kind, remote: ref.kind === "remote" ? (ref.remote || ref.name.split("/")[0]) : "",
          at: 0, count: 0, current: 0, tracking: 0,
        };
        entries.set(key, entry);
      }
      entry.count += 1;
      entry.at = Math.max(entry.at, ref.at || 0);
      if (ref.kind === "local" && ref.name === repo.current) entry.current += 1;
      if (ref.kind === "remote" && ref.name === repo.upstream) entry.tracking += 1;
    }
  }
  const needle = String(query ?? "").trim().toLowerCase();
  // First what every repository has checked out or tracks, then what more of them have, then the newest.
  const pinned = (entry) => (entry.current === repos.length || entry.tracking === repos.length ? 1 : 0);
  const list = [...entries.values()]
    .filter((entry) => !needle || entry.name.toLowerCase().includes(needle))
    .sort((a, b) => pinned(b) - pinned(a) || b.count - a.count || b.at - a.at || a.name.localeCompare(b.name));
  const remotes = [...new Set(list.filter((entry) => entry.kind === "remote").map((entry) => entry.remote))]
    .sort((a, b) => Number(b === "origin") - Number(a === "origin") || a.localeCompare(b));
  const groups = [
    { key: "local", title: "本地分支", entries: list.filter((entry) => entry.kind === "local") },
    ...remotes.map((remote) => ({
      key: `remote:${remote}`, title: `远端 ${remote}`,
      entries: list.filter((entry) => entry.kind === "remote" && entry.remote === remote),
    })),
  ];
  return groups.filter((group) => group.entries.length).map((group) => ({
    ...group, entries: group.entries.slice(0, limit), more: Math.max(0, group.entries.length - limit),
  }));
}

const branchSlug = (branch) => branch.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "worktree";

export function createGitClient(exec, localHome = "") {
  const homes = new Map();
  const home = async (on) => {
    if (!on && localHome) return String(localHome).replace(/\\/g, "/");
    if (homes.has(on ?? null)) return homes.get(on ?? null);
    let result;
    try { result = await exec("sh", ["-c", 'printf %s "$HOME"'], { on }); } catch {}
    if (!result || result.code !== 0 || !String(result.stdout ?? "").trim()) {
      try { result = await exec("powershell.exe", ["-NoProfile", "-Command", "[Console]::Write($HOME)"], { on }); } catch {}
    }
    const value = String(result?.stdout ?? "").trim();
    if (!result || result.code !== 0 || !value) throw new Error("找不到这台机器的主目录。");
    homes.set(on ?? null, value.replace(/\\/g, "/"));
    return homes.get(on ?? null);
  };

  // A working directory is not run through a shell, so "~/x" (an older saved folder) is spelled out.
  const git = async (cwd, args, on, timeout) => {
    const text = String(cwd ?? "");
    const dir = text === "~" || text.startsWith("~/") ? `${await home(on)}${text.slice(1)}` : cwd;
    const result = await exec("git", args, { cwd: dir, on, ...(timeout === undefined ? {} : { timeout }) });
    return { ok: result.code === 0, out: String(result.stdout ?? "").trim(), err: String(result.stderr ?? result.stdout ?? "").trim() };
  };

  const repoInfo = async (folder, on) => {
    const top = await git(folder, ["rev-parse", "--show-toplevel"], on);
    const common = await git(folder, ["rev-parse", "--path-format=absolute", "--git-common-dir"], on);
    if (!top.ok || !common.ok) return null;
    const main = common.out.replace(/[/\\]\.git$/, "") || common.out;
    const current = await git(folder, ["symbolic-ref", "--short", "HEAD"], on);
    const upstream = await git(folder, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"], on);
    const remoteHead = await git(folder, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], on);
    return {
      top: top.out,
      main,
      name: main.split(/[\\/]/).filter(Boolean).pop() ?? "repo",
      current: current.ok ? current.out : null,
      upstream: upstream.ok ? upstream.out : null,
      remoteHead: remoteHead.ok ? remoteHead.out : null,
    };
  };

  const baseRefs = async (info, on) => {
    const listed = await git(info.top, ["for-each-ref", "--format=%(refname)%09%(upstream:short)%09%(committerdate:unix)", "refs/heads", "refs/remotes"], on);
    if (!listed.ok) return [];
    // A remote's name can hold a "/", so the longest one a ref starts with owns it.
    const remotes = await git(info.top, ["remote"], on);
    const remoteNames = (remotes.ok ? remotes.out.split("\n") : []).map((name) => name.trim()).filter(Boolean)
      .sort((a, b) => b.length - a.length);
    const refs = [];
    for (const line of listed.out.split("\n").filter(Boolean)) {
      const [refname, , at] = line.split("\t");
      let name = refname;
      let kind = "local";
      let remote = "";
      if (refname.startsWith("refs/heads/")) name = refname.slice("refs/heads/".length);
      else if (refname.startsWith("refs/remotes/")) {
        name = refname.slice("refs/remotes/".length);
        kind = "remote";
        if (name.endsWith("/HEAD")) continue;
        remote = remoteNames.find((candidate) => name.startsWith(`${candidate}/`)) ?? name.split("/")[0];
      } else continue;
      refs.push({ name, kind, remote, at: Number(at) || 0 });
    }
    refs.sort((a, b) => b.at - a.at);
    return refs;
  };

  const inspectRepo = async (folder, on) => {
    const repo = await repoInfo(folder, on);
    if (!repo) return null;
    const refs = await baseRefs(repo, on);
    const defaultBase = repo.upstream || repo.remoteHead || "HEAD";
    const ordered = [...refs].sort((a, b) => Number(b.name === defaultBase) - Number(a.name === defaultBase));
    return { ...repo, refs: ordered, defaultBase };
  };

  const createWorktree = async ({ folder, branch, base = "", on } = {}) => {
    const repo = await repoInfo(folder, on);
    if (!repo) throw new Error("当前文件夹不是 Git 仓库。");
    const name = String(branch ?? "").trim();
    if (!name) throw new Error("请输入新分支名。");
    if (name.startsWith("-")) throw new Error("分支名不能以 - 开头。");
    const valid = await git(repo.top, ["check-ref-format", "--branch", name], on);
    if (!valid.ok) throw new Error(valid.err || "分支名无效。");
    const root = await home(on);
    const path = `${root}/.herdr/worktrees/${repo.name}/${branchSlug(name)}`;
    const exists = await git(repo.main, ["show-ref", "--verify", "--quiet", `refs/heads/${name}`], on);
    const start = exists.ok ? name : (String(base ?? "").trim() || repo.upstream || repo.remoteHead || "HEAD");
    const add = exists.ok
      ? ["worktree", "add", "--", path, name]
      : ["worktree", "add", "-b", name, "--", path, start];
    const added = await git(repo.top, add, on, 600000);
    if (!added.ok) throw new Error(added.err || "git worktree add 失败。");
    return { path, branch: name, base: exists.ok ? name : start, repo };
  };

  return { repoInfo, inspectRepo, createWorktree, home };
}
