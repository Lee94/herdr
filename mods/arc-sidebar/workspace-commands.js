// The same store and target-machine backend that the workspace manager uses.
import { defaultWorkspaceName, normFolder, projectAliases } from "./folder-picker.js";
import { agentArguments, worktreeCopy } from "./workspaces.js";

function projectList(items, existing, bases, origin = "") {
  const aliases = projectAliases([...existing, ...items].map(p => ({ ...p, path: p.sourcePath }))).slice(existing.length);
  for (const alias of Object.keys(bases)) {
    if (!aliases.includes(alias)) throw new Error("基准分支指定了未知项目：" + alias);
  }
  return items.map((item, index) => {
    const alias = aliases[index];
    const base = Object.prototype.hasOwnProperty.call(bases, alias) ? bases[alias] : item.base;
    return { ...item, alias, base: base || "", ...(origin ? { origin } : {}) };
  });
}

function normalizeWorkspace(ws, spacesFor) {
  const kind = ws.kind === "multi" ? "multi" : "single";
  const openSpaceIds = spacesFor ? spacesFor(ws) : (ws.spaceIds ?? []);
  return { ...ws, kind, openSpaceIds };
}

export function findWorkspace(candidates, target, machine) {
  if (typeof target !== "string" || !target.trim()) throw new Error("请指定工作区名称、标识或路径。");
  const matches = candidates.filter((ws) => {
    const norm = normFolder(ws.machine ?? machine, target);
    const ids = ws.kind === "multi"
      ? [ws.id, ws.key, ws.rootPath, ws.path, ws.name]
      : [ws.key, ws.path, ws.name];
    if (ids.includes(target)) return true;
    if (ws.kind !== "multi" && ws.key === norm) return true;
    if (ws.kind !== "multi" && !ws.name && ws.path?.split(/[/\\]/).pop() === target) return true;
    if (ws.kind === "multi" && ws.rootPath && normFolder(ws.machine ?? machine, ws.rootPath) === norm) return true;
    return false;
  });
  if (matches.length !== 1) {
    throw new Error(matches.length
      ? "工作区名称不唯一，请使用 ID、key 或完整目录路径。"
      : "找不到工作区，请检查机器和标识。");
  }
  return matches[0];
}

function matchAgent(list, query) {
  const needle = String(query ?? "").trim().toLowerCase();
  if (!needle) return null;
  return list.find((a) => a.installed && (
    String(a.key ?? "").toLowerCase() === needle || String(a.name ?? "").toLowerCase() === needle
  )) ?? null;
}

export async function workspaceCommand(request, {
  list,
  store,
  operate,
  terminal,
  git,
  agents,
  spacesFor,
  addSingle,
  renameSingle,
  removeSingle,
  closeSpaces,
  checkFolder,
}) {
  const {
    action,
    target,
    machine = null,
    allMachines = false,
    kind = "all",
    name,
    branch,
    base,
    storagePath,
    folders = [],
    folder,
    bases = {},
    alias,
    agent: agentKey,
    origin = "",
    closeTerminals = false,
  } = request;

  const all = list();
  const byMachine = (ws) => (ws.machine ?? null) === (machine ?? null);

  if (action === "list-all") {
    return all
      .filter((ws) => (allMachines ? true : byMachine(ws)))
      .filter((ws) => kind === "all" || (ws.kind === "multi" ? "multi" : "single") === kind)
      .map((ws) => normalizeWorkspace(ws, spacesFor));
  }

  if (action === "agents") {
    if (!agents) throw new Error("当前环境不支持查询已安装的 Agent。");
    const found = await agents(machine ?? null);
    return {
      machine: machine ?? null,
      agents: found.filter((a) => a.installed && Array.isArray(a.run) && a.run.length > 0)
        .map(({ key, name: agentName, run }) => ({ key, name: agentName, run })),
    };
  }

  if (action === "create-single") {
    const rawFolder = String(folder ?? folders[0] ?? "").trim();
    if (!rawFolder) throw new Error("请提供单目录工作区的文件夹路径。");
    if (base && !branch) throw new Error("指定基准分支时必须同时指定新分支名。");
    if (!addSingle) throw new Error("当前环境不支持创建单目录工作区。");
    if (branch) {
      if (!git) throw new Error("当前环境不支持创建 Git 工作树。");
      const worktree = await git.createWorktree({ folder: rawFolder, branch, base: base || "", on: machine ?? null });
      const saved = addSingle(machine ?? null, worktree.path, name ? String(name).trim() : "", false, origin);
      return {
        ...normalizeWorkspace(saved, spacesFor),
        worktree: { path: worktree.path, branch: worktree.branch, base: worktree.base, repo: worktree.repo?.name ?? "" },
      };
    }
    const resolved = checkFolder ? await checkFolder(rawFolder, machine ?? null) : rawFolder;
    const saved = addSingle(machine ?? null, resolved, name ? String(name).trim() : "", false, origin);
    return normalizeWorkspace(saved, spacesFor);
  }

  if (action === "rename-single") {
    const singles = all.filter((ws) => ws.kind !== "multi" && byMachine(ws));
    const ws = findWorkspace(singles, target, machine ?? null);
    if (!renameSingle) throw new Error("当前环境不支持重命名单目录工作区。");
    const spaceIds = spacesFor ? spacesFor(ws) : [];
    const saved = renameSingle(ws, String(name ?? "").trim(), spaceIds);
    return normalizeWorkspace(saved, spacesFor);
  }

  if (action === "remove-single") {
    const singles = all.filter((ws) => ws.kind !== "multi" && byMachine(ws));
    const ws = findWorkspace(singles, target, machine ?? null);
    const spaceIds = spacesFor ? spacesFor(ws) : [];
    if (spaceIds.length > 0 && !closeTerminals) {
      throw new Error("请先关闭工作区中打开的终端，或启用 close_terminals 一并关闭。");
    }
    if (!removeSingle) throw new Error("当前环境不支持移除单目录工作区。");
    removeSingle(ws, closeTerminals ? spaceIds : []);
    return { kind: "single", key: ws.key, path: ws.path, machine: ws.machine ?? null, closedSpaces: closeTerminals ? spaceIds : [] };
  }

  if (action === "close-terminals") {
    const scoped = all.filter(byMachine);
    const ws = findWorkspace(scoped, target, machine ?? null);
    const spaceIds = spacesFor ? spacesFor(ws) : [];
    if (spaceIds.length > 0 && closeSpaces) closeSpaces(spaceIds);
    return {
      kind: ws.kind === "multi" ? "multi" : "single",
      key: ws.key,
      id: ws.id ?? null,
      path: ws.rootPath ?? ws.path,
      machine: ws.machine ?? null,
      closedSpaces: spaceIds,
    };
  }

  if (action === "prepare-launch") {
    let ws = null;
    if (target) {
      const scoped = all.filter(byMachine);
      ws = findWorkspace(scoped, target, machine ?? null);
      if (ws.kind === "multi" && ws.status !== "ready") {
        throw new Error("请先修复或重试未就绪的工作区。");
      }
    }
    const targetMachine = ws ? (ws.machine ?? null) : (machine ?? null);
    let resolvedAgent = null;
    if (agentKey) {
      if (!agents) throw new Error("当前环境不支持查询已安装的 Agent。");
      const found = matchAgent(await agents(targetMachine), agentKey);
      if (!found) throw new Error("找不到已安装的 Agent：" + agentKey);
      const argv = ws?.kind === "multi" ? agentArguments(found, ws) : [...found.run];
      resolvedAgent = { key: found.key, name: found.name, argv };
    }
    const openSpaceIds = ws && spacesFor ? spacesFor(ws) : [];
    return {
      machine: targetMachine,
      workspace: ws ? normalizeWorkspace(ws, spacesFor) : null,
      path: ws ? (ws.rootPath ?? ws.path) : null,
      customName: ws?.name || "",
      spaceId: openSpaceIds[0] ?? null,
      openSpaceIds,
      agent: resolvedAgent,
    };
  }

  const workspaces = all.filter((ws) => ws.kind === "multi" && byMachine(ws));
  if (action === "list") return workspaces;
  const call = (action, data) => operate(action, data, machine);
  if (action === "import") return store.save(await call("import", { rootPath: target }));

  let ws;
  if (action !== "create") {
    ws = findWorkspace(action === "show" ? all.filter(byMachine) : workspaces, target, machine);
    if (ws.kind !== "multi") return normalizeWorkspace(ws, spacesFor);
  }
  const items = action === "copy" ? worktreeCopy(ws) : folders.map(sourcePath => ({ sourcePath }));
  if (action === "create" || action === "copy") {
    const projects = projectList(items, [], bases, origin);
    const prepared = await call("prepare", { projects, mode: branch ? "worktree" : "link", branch, storagePath, origin,
      name: name || defaultWorkspaceName(projects.map(p => p.alias)) });
    store.save(prepared);
    return store.save(await call("apply", prepared));
  }
  if (action === "terminal") return terminal(ws, agentKey);
  if (action === "forget" || action === "delete") {
    if (store.hasTerminals(ws) || ws.projects.some(p => store.hasTerminals(ws, p))) throw new Error("请先关闭工作区中打开的终端。");
    if (action === "delete") await call("cleanup", ws);
    store.remove(ws);
    return { id: ws.id, rootPath: ws.rootPath, action };
  }
  let result;
  switch (action) {
    case "show": result = await call("inspect", ws); break;
    case "retry": result = await call("apply", ws); break;
    case "rename": result = await call("update", { ...ws, name }); break;
    case "repair": result = await call("repair-link", { ...ws, alias, sourcePath: folders[0] }); break;
    case "add":
      if (ws.mode !== "worktree" && Object.keys(bases).length) throw new Error("链接模式不能指定基准分支。");
      result = await call("add-projects", { ...ws, projects: projectList(items, ws.projects, bases, origin) });
      break;
    case "remove": {
      const project = ws.projects.find(p => p.alias === alias);
      if (!project) throw new Error("找不到项目：" + alias);
      if (store.hasTerminals(ws, project)) throw new Error("请先关闭项目中打开的终端。");
      result = await call("remove-project", { ...ws, alias });
      break;
    }
    default: throw new Error("未知工作区操作：" + action);
  }
  return store.save(result);
}
