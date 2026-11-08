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

export function agentArguments(agent, workspace) {
  const argv = [...agent.run];
  if (workspace.mode !== "link") return argv;
  const paths = workspace.projects.filter((project) => project.status === "ready").map((project) => project.realPath);
  const executable = String(argv[0] ?? "").split(/[\\/]/).pop().replace(/\.(exe|cmd)$/i, "");
  if (executable !== "claude" && paths.length) {
    throw new Error("目前只有 Claude Code 会自动获得链接目标的访问权限。请先打开终端，为这个 Agent 配置目录权限后再启动。");
  }
  if (paths.length) argv.push("--add-dir", ...paths);
  return argv;
}

const branchSlug = (branch) => branch.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "worktree";

export function createGitClient(exec, localHome = "") {
  const git = async (cwd, args, on, timeout) => {
    const result = await exec("git", args, { cwd, on, ...(timeout === undefined ? {} : { timeout }) });
    return { ok: result.code === 0, out: String(result.stdout ?? "").trim(), err: String(result.stderr ?? result.stdout ?? "").trim() };
  };

  const home = async (on) => {
    if (!on && localHome) return String(localHome).replace(/\\/g, "/");
    let result;
    try { result = await exec("sh", ["-c", 'printf %s "$HOME"'], { on }); } catch {}
    if (!result || result.code !== 0 || !String(result.stdout ?? "").trim()) {
      try { result = await exec("powershell.exe", ["-NoProfile", "-Command", "[Console]::Write($HOME)"], { on }); } catch {}
    }
    const value = String(result?.stdout ?? "").trim();
    if (!result || result.code !== 0 || !value) throw new Error("找不到这台机器的主目录。");
    return value.replace(/\\/g, "/");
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
    const refs = [];
    for (const line of listed.out.split("\n").filter(Boolean)) {
      const [refname, , at] = line.split("\t");
      let name = refname;
      let kind = "local";
      if (refname.startsWith("refs/heads/")) name = refname.slice("refs/heads/".length);
      else if (refname.startsWith("refs/remotes/")) {
        name = refname.slice("refs/remotes/".length);
        kind = "remote";
        if (name.endsWith("/HEAD")) continue;
      } else continue;
      refs.push({ name, kind, at: Number(at) || 0 });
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
