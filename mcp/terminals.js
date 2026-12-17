import { findWorkspace } from "../mods/arc-sidebar/workspace-commands.js";

export function terminalAddress(value, machine) {
  const target = value.trim();
  if (machine == null) return target;
  const prefix = machine.trim();
  if (!target.includes("/")) return prefix ? `${prefix}/${target}` : target;
  if (target.split("/")[0] !== prefix) throw new Error("terminal 的机器前缀与 machine 不一致。");
  return target;
}

function machineOf(address) {
  return address?.includes("/") ? address.split("/")[0] : null;
}

function spaceOf(row) {
  const id = row.labels?.["herdr.space"];
  return id ? terminalAddress(id, machineOf(row.address) ?? "") : null;
}

export function describeTerminal(row) {
  const terminal = row.address ?? row.terminal ?? row.id;
  return { terminal, machine: machineOf(terminal), ...row, agentCreated: row.labels?.["herdr.origin"] === "agent" };
}

export function summarizeTerminal(row) {
  const { terminal, machine } = describeTerminal(row);
  return {
    terminal, machine, space: spaceOf(row), name: row.name, cwd: row.cwd, state: row.state,
    agent: row.status?.app ?? row.agent ?? row.foreground?.name,
    status: row.status?.state ?? row.status,
    agentCreated: row.labels?.["herdr.origin"] === "agent",
  };
}

export async function listTerminals(hc, arc, args, compact = false) {
  const machine = args.machine?.trim() || null;
  let spaces;
  if (args.workspace != null) {
    const workspaces = await arc.call({ action: "list-all", machine, allMachines: args.machine == null, kind: "all" });
    const ws = findWorkspace(workspaces, args.workspace.trim(), machine);
    spaces = new Set(ws.openSpaceIds);
  }
  const result = await hc.call("terminal.list", {
    all: args.all === true,
    ...(args.labels ? { labels: args.labels } : {}),
  });
  const terminals = result.terminals
    .filter(row => args.machine == null || machineOf(row.address) === machine)
    .filter(row => !spaces || spaces.has(spaceOf(row)))
    .map(compact ? summarizeTerminal : describeTerminal);
  return { ...result, count: terminals.length, terminals };
}

// A bare address is local. Only a missing read may be resolved across machines.
// Never redirect input, interrupts or closes after a lookup failure.
export async function queryTerminal(hc, method, terminal, machine, params = {}) {
  const address = terminalAddress(terminal, machine);
  async function query(target) {
    const result = await hc.call(method, { terminal: target, ...params });
    return { ...result, terminal: result.address ?? target };
  }
  try {
    return await query(address);
  } catch (error) {
    if (error.kind !== "not_found" || machine != null || !/^t[0-9a-z]+$/i.test(address)) throw error;
    const { terminals } = await hc.call("terminal.list", { all: false });
    const matches = terminals.filter(row => row.address?.endsWith("/" + address)).map(row => row.address);
    if (matches.length === 1) return query(matches[0]);
    if (matches.length > 1) throw new Error(`终端地址不唯一，请指定完整地址（${matches.join("、")}）。`);
    throw new Error(`${error.message} 请用 herdr_terminal(action=list) 查询完整地址。`);
  }
}
