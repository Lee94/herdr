import os from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { createRequestCache } from "./requests.js";
import { findWorkspace } from "../mods/arc-sidebar/workspace-commands.js";
import { describeTerminal, listTerminals, queryTerminal, summarizeTerminal, terminalAddress } from "./terminals.js";
import { resolveFolderPath } from "./arc-cli.js";

function normalizeMachine(machine) {
  if (machine === undefined || machine === null) return null;
  const trimmed = String(machine).trim();
  return trimmed ? trimmed : null;
}

function jsonResult(data) {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
  };
}

function requireString(value, name) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`参数 ${name} 必须是非空字符串。`);
  }
  return value.trim();
}

function validateBases(raw) {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("参数 bases 必须是对象，键为项目别名、值为分支名。");
  }
  const out = Object.create(null);
  for (const [k, v] of Object.entries(raw)) {
    if (!k.trim() || typeof v !== "string" || !v.trim()) {
      throw new Error(`bases 中的条目无效：${k}`);
    }
    out[k.trim()] = v.trim();
  }
  return out;
}

// Terminals started here are labelled in their core, so the sidebar and
// `hc ls` can tell they came from an agent. A failed label never fails a launch.
async function markAgentTerminal(hc, terminal) {
  if (!terminal) return null;
  try {
    await hc.call("terminal.label", { terminal, labels: { "herdr.origin": "agent" } });
    return null;
  } catch (error) {
    return String(error?.message ?? error);
  }
}

async function waitForSpacesClosed(app, spaceIds, maxWaitMs = 5000) {
  if (!spaceIds.length) return;
  const target = new Set(spaceIds);
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    try {
      const listing = await app.ls();
      if (!(listing?.spaces ?? []).some((s) => target.has(s.id))) return;
    } catch {
      return;
    }
    await sleep(150);
  }
}

async function resolveWorkspaceKind(arc, target, machine) {
  const all = await arc.call({ action: "list-all", machine, allMachines: false, kind: "all" });
  return findWorkspace(all, target, machine);
}

const launchProperties = {
  request_id: { type: "string", description: "Unique token for create/send. Reuse only for an identical retry within 5 min." },
  workspace: { type: "string", description: "Workspace ID/key/path/name" },
  machine: { type: "string" },
  folder: { type: "string" },
  space: { type: "string" },
  pane: { type: "string" },
  split: { type: "string", enum: ["right", "down"] },
  agent: { type: "string", description: "Installed agent key/name" },
  argv: { type: "array", items: { type: "string" } },
  task: { type: "string", description: "Initial prompt" },
  tab_name: { type: "string" },
  space_name: { type: "string" },
  terminal_name: { type: "string" },
  focus: { type: "boolean", description: "Default false" },
  new_space: { type: "boolean" },
  headless: { type: "boolean", description: "Run in core only" },
  keep: { type: "boolean" },
  wait: { type: "boolean" },
  timeout: { type: "number", minimum: 1, description: "Seconds (wait default 20)" },
};

export function createHerdrTools({ hc, app, arc, homeDir = os.homedir() }) {
  const once = createRequestCache();
  function launch(args = {}) {
    for (const key of Object.keys(args)) {
      if (!Object.hasOwn(launchProperties, key)) throw new Error(`新建终端不接受 ${key}，初始任务请用 task。`);
    }
    return once("launch", args, () => startTerminal(args));
  }

  async function startTerminal(args) {
    if (args.agent && Array.isArray(args.argv) && args.argv.length) {
      throw new Error("agent 与 argv 不能同时指定，请二选一。");
    }
    let machine = normalizeMachine(args.machine);
    let folder = args.folder ? resolveFolderPath(args.folder, machine, homeDir) : null;
    let argv = Array.isArray(args.argv) && args.argv.length ? args.argv.map(String) : null;
    let agentInfo = null;
    let workspaceInfo = null;
    let spaceId = args.space ? requireString(args.space, "space") : null;
    let spaceName = args.space_name ? String(args.space_name).trim() : "";

    if (args.workspace || args.agent) {
      const prepared = await arc.call({
        action: "prepare-launch",
        machine,
        target: args.workspace ? requireString(args.workspace, "workspace") : undefined,
        agent: args.agent ? requireString(args.agent, "agent") : undefined,
      });
      machine = prepared.machine ?? machine;
      workspaceInfo = prepared.workspace;
      if (!folder && prepared.path) folder = prepared.path;
      if (!spaceId && !args.new_space && prepared.spaceId) spaceId = prepared.spaceId;
      if (!spaceName && prepared.customName) spaceName = prepared.customName;
      if (prepared.agent) {
        agentInfo = { key: prepared.agent.key, name: prepared.agent.name };
        argv = prepared.agent.argv;
      }
    }

    const task = typeof args.task === "string" && args.task.length > 0 ? args.task : null;

    if (args.headless === true) {
      const runArgv = argv ? [...argv] : [];
      if (task) {
        if (!runArgv.length) throw new Error("后台模式提供 task 时必须同时指定 agent 或 argv（或模板名）。");
        runArgv.push(task);
      }
      const runParams = {
        ...(machine ? { on: machine } : {}),
        ...(folder ? { cwd: folder } : {}),
        ...(runArgv.length ? { argv: runArgv } : {}),
        ...(args.terminal_name ? { name: requireString(args.terminal_name, "terminal_name") } : {}),
        labels: { "herdr.origin": "agent" },
        outlive_parent: true,
        no_parent: true,
        keep: args.keep === true,
        wait: args.wait === true,
        ...(args.wait ? { timeout: args.timeout ?? 20 } : {}),
      };
      const created = await hc.call("terminal.run", runParams, { timeoutMs: 75_000 });
      const result = describeTerminal(created);
      if (machine && result.terminal && !result.terminal.includes("/")) {
        result.terminal = terminalAddress(result.terminal, machine);
      }
      return jsonResult({ mode: "headless", folder, agent: agentInfo, argv: runArgv, ...result, machine, agentCreated: true });
    }

    const focus = args.focus === true;
    const tabName = args.tab_name ? String(args.tab_name).trim() : (agentInfo?.name || "");
    let created;

    if (args.split) {
      if (task) throw new Error("split 分屏启动暂不支持 task 参数，请先启动后再用 herdr_terminal(action=send) 发送任务，或不传 split 以新标签页启动。");
      created = await app.doCommand("pane.split", {
        direction: args.split,
        ...(args.pane ? { pane: requireString(args.pane, "pane") } : {}),
        ...(argv ? { argv } : {}),
      });
    } else if (spaceId) {
      created = await app.doCommand("tab.new", {
        space: spaceId,
        focus,
        ...(folder ? { folder } : {}),
        ...(tabName ? { name: tabName } : {}),
        ...(argv ? { argv } : {}),
        ...(task ? { task } : {}),
      });
    } else {
      created = await app.doCommand("space.new", {
        machine: machine ?? "",
        focus,
        ...(folder ? { folder } : {}),
        ...(spaceName ? { name: spaceName } : {}),
        ...(tabName ? { tab: tabName } : {}),
        ...(argv ? { argv } : {}),
        ...(task ? { task } : {}),
      });
    }

    // Creation already succeeded. Never turn a follow-up wait failure into a launch failure.
    let waitResult;
    if (created?.terminal && machine && !created.terminal.includes("/")) {
      created.terminal = terminalAddress(created.terminal, machine);
    }
    const labelError = await markAgentTerminal(hc, created?.terminal);
    if (args.wait === true && created?.terminal) {
      try {
        waitResult = await hc.call("terminal.wait", { terminal: created.terminal, timeout: args.timeout ?? 20 });
      } catch (error) {
        waitResult = { ended: false, error: error.message, hint: "终端已创建，请用 herdr_terminal(action=read) 查询进度。" };
      }
    }

    return jsonResult({
      mode: "window",
      machine,
      folder,
      workspace: workspaceInfo ? { kind: workspaceInfo.kind, key: workspaceInfo.key, id: workspaceInfo.id ?? null, name: workspaceInfo.name } : null,
      agent: agentInfo,
      argv,
      focus,
      ...created,
      agentCreated: !labelError,
      ...(labelError ? { label_error: labelError } : {}),
      ...(waitResult ? { wait: waitResult } : {}),
    });
  }

  return [
    {
      name: "herdr_inspect",
      title: "Inspect Herdr",
      description: "Read Herdr status, spaces, machines, workspaces, installed agents/templates, or terminal info. 查询状态/工作区/Agent/终端。",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: "object",
        properties: {
          what: { type: "string", enum: ["status", "workspaces", "agents", "terminals", "terminal"], description: "Default: status" },
          machine: { type: "string", description: "\"\"=local; omit=all(workspaces)/local(agents)" },
          kind: { type: "string", enum: ["all", "single", "multi"] },
          terminal: { type: "string", description: "Full address, e.g. omarchy/t1p" },
          workspace: { type: "string", description: "Filter what=terminals by workspace" },
          all: { type: "boolean", description: "Include finished" },
          labels: { type: "object", additionalProperties: { type: "string" } },
          include_workspaces: { type: "boolean", description: "Default true" },
          include_terminals: { type: "boolean", description: "Default false" },
        },
        additionalProperties: false,
      },
      async execute(args = {}) {
        const what = args.what || "status";

        if (what === "status") {
          const includeWorkspaces = args.include_workspaces !== false;
          const includeTerminals = args.include_terminals === true;
          const [statusRes, lsRes, machinesRes, terminalsRes] = await Promise.allSettled([
            app.status(),
            app.ls(),
            hc.call("machine.list", {}),
            includeTerminals ? hc.call("terminal.list", { all: false }) : Promise.resolve(null),
          ]);
          const out = {
            window: statusRes.status === "fulfilled"
              ? { running: true, ...statusRes.value }
              : { running: false, error: statusRes.reason?.message || String(statusRes.reason) },
            spaces: lsRes.status === "fulfilled" ? (lsRes.value?.spaces ?? []) : [],
            ...(lsRes.status === "rejected" ? { spaces_error: lsRes.reason.message } : {}),
            machines: machinesRes.status === "fulfilled"
              ? (machinesRes.value?.machines ?? [])
              : { error: machinesRes.reason?.message || String(machinesRes.reason) },
          };
          if (includeTerminals) {
            out.terminals = terminalsRes.status === "fulfilled"
              ? (terminalsRes.value?.terminals ?? []).map(describeTerminal)
              : { error: terminalsRes.reason?.message || String(terminalsRes.reason) };
          }
          if (includeWorkspaces && out.window.running) {
            try {
              out.workspaces = await arc.call({ action: "list-all", allMachines: true, kind: "all" });
            } catch (error) {
              out.workspaces_error = error.message;
            }
          }
          return jsonResult(out);
        }

        if (what === "workspaces") {
          const hasMachine = Object.prototype.hasOwnProperty.call(args, "machine") && args.machine !== undefined && args.machine !== null;
          const machine = hasMachine ? normalizeMachine(args.machine) : null;
          const workspaces = await arc.call({
            action: "list-all",
            machine,
            allMachines: !hasMachine,
            kind: args.kind || "all",
          });
          if (args.include_terminals) {
            const { terminals } = await hc.call("terminal.list", { all: args.all === true });
            const rows = terminals.map(summarizeTerminal);
            for (const ws of workspaces) ws.terminals = rows.filter(t => ws.openSpaceIds?.includes(t.space));
          }
          return jsonResult({ count: workspaces.length, workspaces });
        }

        if (what === "agents") {
          const machine = normalizeMachine(args.machine);
          const [agentsRes, templatesRes] = await Promise.allSettled([
            arc.call({ action: "agents", machine }),
            hc.call("templates.list", {}),
          ]);
          const result = {
            machine,
            agents: agentsRes.status === "fulfilled" ? (agentsRes.value?.agents ?? []) : [],
            templates: templatesRes.status === "fulfilled" ? (templatesRes.value?.templates ?? []) : [],
          };
          if (agentsRes.status === "rejected") result.agents_error = agentsRes.reason?.message || String(agentsRes.reason);
          if (templatesRes.status === "rejected") result.templates_error = templatesRes.reason?.message || String(templatesRes.reason);
          return jsonResult(result);
        }

        if (what === "terminals") {
          return jsonResult(await listTerminals(hc, arc, args));
        }

        if (what === "terminal") {
          return jsonResult(await queryTerminal(hc, "terminal.get", requireString(args.terminal, "terminal"), args.machine));
        }

        throw new Error(`不支持的查询类型：${what}`);
      },
    },

    {
      name: "herdr_workspace",
      title: "Create / Update Workspaces",
      description: "Create, inspect, rename, add folders, repair link, or retry single/multi-folder workspaces (link/worktree/copy/import). 创建/管理工作区（不含删除关闭）。",
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["create", "show", "rename", "add_folders", "repair_link", "retry"] },
          target: { type: "string", description: "ID/key/path/unique name" },
          machine: { type: "string" },
          name: { type: "string" },
          folder: { type: "string", description: "Single-folder path" },
          folders: { type: "array", items: { type: "string" }, description: "Multi-folder paths" },
          branch: { type: "string", description: "Worktree branch" },
          base: { type: "string", description: "Single worktree base" },
          bases: { type: "object", additionalProperties: { type: "string" }, description: "Alias->base map" },
          storage_path: { type: "string" },
          copy_from: { type: "string", description: "Source workspace for worktree copy" },
          import_path: { type: "string", description: "Existing multi root to import" },
          alias: { type: "string", description: "For repair_link" },
          new_path: { type: "string", description: "For repair_link" },
        },
        required: ["action"],
        additionalProperties: false,
      },
      async execute(args = {}) {
        const action = requireString(args.action, "action");
        const machine = normalizeMachine(args.machine);

        if (action === "create") {
          const modes = [
            args.folder ? "single" : null,
            Array.isArray(args.folders) && args.folders.length ? "multi" : null,
            args.copy_from ? "copy" : null,
            args.import_path ? "import" : null,
          ].filter(Boolean);
          if (modes.length !== 1) {
            throw new Error("create 时请在 folder、folders、copy_from、import_path 中提供且仅提供一项。");
          }
          const mode = modes[0];
          const branch = args.branch ? requireString(args.branch, "branch") : undefined;
          const name = args.name !== undefined ? String(args.name).trim() : undefined;

          if (mode === "single") {
            if (args.bases && Object.keys(args.bases).length) throw new Error("单目录工作区请使用 base 而非 bases。");
            const folder = resolveFolderPath(args.folder, machine, homeDir);
            return jsonResult(await arc.call({
              action: "create-single",
              machine,
              folder,
              name,
              branch,
              base: args.base ? String(args.base).trim() : undefined,
              origin: "agent",
            }));
          }

          if (mode === "import") {
            const rootPath = resolveFolderPath(args.import_path, machine, homeDir);
            return jsonResult(await arc.call({ action: "import", machine, target: rootPath }));
          }

          const bases = validateBases(args.bases);
          const storagePath = args.storage_path ? resolveFolderPath(args.storage_path, machine, homeDir) : undefined;

          if (mode === "copy") {
            if (!branch) throw new Error("copy_from 复制工作树副本时必须提供 branch。");
            return jsonResult(await arc.call({
              action: "copy",
              machine,
              target: requireString(args.copy_from, "copy_from"),
              branch,
              name,
              storagePath,
              bases,
              folders: [],
              origin: "agent",
            }));
          }

          if (Object.keys(bases).length && !branch) {
            throw new Error("指定 bases 时必须同时提供 branch（worktree 模式）。");
          }
          const folders = args.folders.map((p) => resolveFolderPath(p, machine, homeDir));
          return jsonResult(await arc.call({ action: "create", machine, folders, name, branch, storagePath, bases, origin: "agent" }));
        }

        const target = requireString(args.target, "target");

        if (action === "show" || action === "retry") {
          return jsonResult(await arc.call({ action, machine, target, folders: [], bases: {} }));
        }
        if (action === "add_folders") {
          if (!Array.isArray(args.folders) || !args.folders.length) {
            throw new Error("add_folders 需要非空的 folders 数组。");
          }
          const folders = args.folders.map((p) => resolveFolderPath(p, machine, homeDir));
          return jsonResult(await arc.call({ action: "add", machine, target, folders, bases: validateBases(args.bases), origin: "agent" }));
        }
        if (action === "repair_link") {
          const alias = requireString(args.alias, "alias");
          const newPath = resolveFolderPath(requireString(args.new_path, "new_path"), machine, homeDir);
          return jsonResult(await arc.call({ action: "repair", machine, target, alias, folders: [newPath], bases: {} }));
        }
        if (action === "rename") {
          const ws = await resolveWorkspaceKind(arc, target, machine);
          const newName = String(args.name ?? "").trim();
          if (ws.kind === "single") {
            return jsonResult(await arc.call({ action: "rename-single", machine, target: ws.key, name: newName }));
          }
          if (!newName) throw new Error("多目录工作区名称不能为空。");
          return jsonResult(await arc.call({ action: "rename", machine, target: ws.id, name: newName, folders: [], bases: {} }));
        }

        throw new Error(`不支持的工作区操作：${action}（关闭或删除请使用 herdr_close）。`);
      },
    },

    {
      name: "herdr_agent_start",
      title: "Start Agent / Terminal",
      description: "Create a terminal, shell or agent. Example: {workspace: 'herdr', agent: 'claude'}. Omit agent for a shell. Returns terminal for read/send. 新建终端或启动 Agent。",
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      inputSchema: {
        type: "object",
        properties: launchProperties,
        additionalProperties: false,
      },
      execute: launch,
    },

    {
      name: "herdr_terminal",
      title: "Interact With Terminal / Agent",
      description: "List terminals (action=list, optional workspace), create a shell/agent (create or new), read/send/keys/interrupt/wait with full terminal address. 列出、新建、读取、控制终端。关闭用 herdr_close。",
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["list", "create", "new", "read", "send", "keys", "interrupt", "wait"] },
          ...launchProperties,
          all: { type: "boolean", description: "Include finished (list)" },
          terminal: { type: "string", description: "Required except list/create/new. Copy terminal verbatim, e.g. omarchy/t1p" },
          lines: { type: "integer", minimum: 0, description: "Default 100 (read)" },
          text: { type: "string", description: "Prompt text (send)" },
          keys: { type: "array", items: { type: "string" }, description: "Key names (keys)" },
          output: { type: "string", description: "Match substring (wait)" },
          wait: { type: "boolean", description: "Wait turn end (send)" },
          force: { type: "boolean", description: "Send if blocked" },
          if_status: { type: "string", enum: ["idle", "working"] },
        },
        required: ["action"],
        additionalProperties: false,
      },
      async execute(args = {}) {
        const action = requireString(args.action, "action");
        if (action === "list") return jsonResult(await listTerminals(hc, arc, args, true));
        if (action === "create" || action === "new") {
          const { action: _, ...options } = args;
          return launch(options);
        }
        if (!["read", "send", "keys", "interrupt", "wait"].includes(action)) {
          throw new Error(`不支持的终端操作：${action}。可用 list/create/read/send/keys/interrupt/wait，关闭请用 herdr_close。`);
        }
        const terminal = terminalAddress(requireString(args.terminal, "terminal"), args.machine);

        if (action === "read") {
          const lines = args.lines === undefined ? 100 : args.lines;
          if (!Number.isInteger(lines) || lines < 0) throw new Error("lines 必须是非负整数。");
          return jsonResult(await queryTerminal(hc, "terminal.read", terminal, args.machine, { lines }));
        }

        if (action === "send") {
          if (typeof args.text !== "string") throw new Error("参数 text 必须是字符串。");
          return once("send", args, async () => jsonResult(await hc.call("terminal.send", {
            terminal,
            text: args.text,
            wait: args.wait === true,
            force: args.force === true,
            ...(args.wait ? { timeout: args.timeout ?? 20 } : {}),
            ...(args.if_status ? { if: args.if_status } : {}),
          })));
        }

        if (action === "keys") {
          if (!Array.isArray(args.keys) || !args.keys.length) throw new Error("keys 必须是非空字符串数组。");
          return jsonResult(await hc.call("terminal.keys", { terminal, keys: args.keys.map(String) }));
        }

        if (action === "interrupt") {
          return jsonResult(await hc.call("terminal.interrupt", {
            terminal,
            ...(args.timeout !== undefined ? { timeout: args.timeout } : {}),
          }));
        }

        return jsonResult(await hc.call("terminal.wait", {
          terminal,
          timeout: args.timeout ?? 20,
          ...(typeof args.output === "string" && args.output.length > 0 ? { output: args.output } : {}),
        }));
      },
    },

    {
      name: "herdr_focus",
      title: "Focus Window Target",
      description: "Focus a terminal, agent, pane, tab, space, or workspace in Herdr. 切换窗口焦点。",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: "object",
        properties: {
          terminal: { type: "string" },
          pane: { type: "string" },
          tab: { type: "string" },
          space: { type: "string" },
          workspace: { type: "string" },
          machine: { type: "string" },
        },
        additionalProperties: false,
      },
      async execute(args = {}) {
        const provided = ["terminal", "pane", "tab", "space", "workspace"].filter((k) => Boolean(args[k]));
        if (provided.length !== 1) {
          throw new Error("请在 terminal、pane、tab、space、workspace 中提供且仅提供一项。");
        }
        const kind = provided[0];
        const value = requireString(args[kind], kind);
        const target = kind === "terminal" ? terminalAddress(value, args.machine) : value;

        if (kind === "space") return jsonResult({ focused: "space", space: target, result: await app.doCommand("space.select", { id: target }) });
        if (kind === "tab") return jsonResult({ focused: "tab", tab: target, result: await app.doCommand("tab.select", { id: target }) });
        if (kind === "pane") return jsonResult({ focused: "pane", pane: target, result: await app.doCommand("pane.focus", { pane: target }) });
        if (kind === "terminal") {
          try {
            return jsonResult({ focused: "terminal", terminal: target, via: "pane.focus", result: await app.doCommand("pane.focus", { terminal: target }) });
          } catch {
            return jsonResult({ focused: "terminal", terminal: target, via: "agent.focus", result: await app.doCommand("agent.focus", { terminal: target }) });
          }
        }

        const ws = await resolveWorkspaceKind(arc, target, normalizeMachine(args.machine));
        const spaceId = ws.openSpaceIds?.[0];
        if (!spaceId) throw new Error("该工作区当前没有打开的空间。请先用 herdr_agent_start 启动终端。");
        return jsonResult({ focused: "workspace", workspace: ws.name || ws.key, space: spaceId, result: await app.doCommand("space.select", { id: spaceId }) });
      },
    },

    {
      name: "herdr_screenshot",
      title: "Window Screenshot",
      description: "Capture Herdr window PNG (optional save_path/crop/max_width). 窗口截图。",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: "object",
        properties: {
          save_path: { type: "string" },
          crop: {
            type: "object",
            properties: {
              x: { type: "integer", minimum: 0 },
              y: { type: "integer", minimum: 0 },
              width: { type: "integer", minimum: 1 },
              height: { type: "integer", minimum: 1 },
            },
            required: ["x", "y", "width", "height"],
            additionalProperties: false,
          },
          max_width: { type: "integer", minimum: 1 },
          include_image: { type: "boolean", description: "Default true" },
        },
        additionalProperties: false,
      },
      async execute(args = {}) {
        const includeImage = args.include_image !== false;
        const shot = await app.shot({
          savePath: args.save_path || null,
          crop: args.crop || null,
          maxWidth: args.max_width ?? null,
          includeImage,
        });
        const content = [
          {
            type: "text",
            text: JSON.stringify({
              width: shot.width,
              height: shot.height,
              bytes: shot.bytes,
              mimeType: shot.mimeType,
              ...(shot.path ? { path: shot.path } : {}),
            }, null, 2),
          },
        ];
        if (includeImage && shot.base64) {
          content.push({ type: "image", data: shot.base64, mimeType: shot.mimeType });
        }
        return { content };
      },
    },

    {
      name: "herdr_close",
      title: "Close / Remove / Delete",
      description: "Destructive actions: kill/close terminal, pane, tab, space, or workspace terminals; remove folder/workspace; delete multi-workspace directory. 关闭终端/移除或删除工作区。",
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
      inputSchema: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["terminal", "workspace_terminals", "workspace_remove_folder", "workspace_remove", "workspace_delete"],
          },
          terminal: { type: "string" },
          pane: { type: "string" },
          tab: { type: "string" },
          space: { type: "string" },
          remove_record: { type: "boolean", description: "For action=terminal" },
          target: { type: "string", description: "Workspace ID/key/path/name" },
          machine: { type: "string" },
          alias: { type: "string", description: "For workspace_remove_folder" },
          close_terminals: { type: "boolean", description: "Close open spaces first" },
          confirm: { type: "boolean", description: "Required true for workspace_delete" },
        },
        required: ["action"],
        additionalProperties: false,
      },
      async execute(args = {}) {
        const action = requireString(args.action, "action");

        if (action === "terminal") {
          const provided = ["terminal", "pane", "tab", "space"].filter((k) => Boolean(args[k]));
          if (provided.length !== 1) throw new Error("action=terminal 时请在 terminal、pane、tab、space 中提供且仅提供一项。");
          const kind = provided[0];
          const value = requireString(args[kind], kind);
          const id = kind === "terminal" ? terminalAddress(value, args.machine) : value;

          if (kind === "pane") return jsonResult({ target_kind: "pane", pane: id, result: await app.doCommand("pane.close", { pane: id }) });
          if (kind === "tab") return jsonResult({ target_kind: "tab", tab: id, result: await app.doCommand("tab.close", { id, confirmed: true }) });
          if (kind === "space") return jsonResult({ target_kind: "space", space: id, result: await app.doCommand("space.close", { id, confirmed: true }) });

          let via = "herdr-app";
          let result;
          try {
            result = await app.doCommand("terminal.kill", { terminal: id });
          } catch (error) {
            if (!/no pane|no such terminal|not found|no terminal|no running|窗口未运行|ENOENT/i.test(error.message)) throw error;
            via = "herdr-core";
            result = await hc.call("terminal.kill", { terminal: id });
          }
          let removed = false;
          if (args.remove_record === true) {
            try {
              await hc.call("terminal.rm", { terminal: id });
              removed = true;
            } catch {}
          }
          return jsonResult({ target_kind: "terminal", terminal: id, via, result, removed });
        }

        const target = requireString(args.target, "target");
        const machine = normalizeMachine(args.machine);

        if (action === "workspace_terminals") {
          return jsonResult(await arc.call({ action: "close-terminals", machine, target }));
        }

        if (action === "workspace_remove_folder") {
          return jsonResult(await arc.call({
            action: "remove",
            machine,
            target,
            alias: requireString(args.alias, "alias"),
            folders: [],
            bases: {},
          }));
        }

        const ws = await resolveWorkspaceKind(arc, target, machine);
        const closeTerminals = args.close_terminals === true;

        if (action === "workspace_remove") {
          if (ws.kind === "single") {
            return jsonResult(await arc.call({ action: "remove-single", machine, target: ws.key, closeTerminals }));
          }
          let closedSpaces = [];
          if (closeTerminals && (ws.openSpaceIds?.length ?? 0) > 0) {
            const closed = await arc.call({ action: "close-terminals", machine, target: ws.id });
            closedSpaces = closed.closedSpaces ?? [];
            await waitForSpacesClosed(app, closedSpaces);
          }
          const res = await arc.call({ action: "forget", machine, target: ws.id, folders: [], bases: {} });
          return jsonResult({ ...res, closedSpaces });
        }

        if (action === "workspace_delete") {
          if (ws.kind !== "multi") {
            throw new Error("workspace_delete 仅用于清理多目录工作区；单目录工作区请使用 action: \"workspace_remove\"（不会删除磁盘原目录）。");
          }
          if (args.confirm !== true) {
            throw new Error("清理磁盘上的多目录工作区目录需要显式传入 confirm: true。");
          }
          let closedSpaces = [];
          if (closeTerminals && (ws.openSpaceIds?.length ?? 0) > 0) {
            const closed = await arc.call({ action: "close-terminals", machine, target: ws.id });
            closedSpaces = closed.closedSpaces ?? [];
            await waitForSpacesClosed(app, closedSpaces);
          }
          const res = await arc.call({ action: "delete", machine, target: ws.id, folders: [], bases: {} });
          return jsonResult({ ...res, closedSpaces });
        }

        throw new Error(`不支持的关闭/删除操作：${action}`);
      },
    },
  ];
}
