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
