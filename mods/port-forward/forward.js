export const RULES_KEY = "port-forward.rules";

export function machineConnection(machine) {
  if (!machine.via) return { mode: "ssh", target: machine.target ?? "" };
  const match = /^tailscale ssh ([^\s]+)$/.exec(machine.target ?? "");
  return match ? { mode: "tailscale", target: match[1] } : { mode: "ssh", target: "" };
}

function port(value, label) {
  const text = String(value).trim();
  if (!/^\d+$/.test(text) || Number(text) < 1 || Number(text) > 65535) {
    throw new Error(`${label}须为 1–65535 的整数。`);
  }
  return Number(text);
}

export function validateRule(input) {
  if (!input.machine) throw new Error("请选择远端机器。");
  const target = String(input.target ?? "").trim();
  if (!/^(?:[a-zA-Z0-9_][a-zA-Z0-9_.-]*@)?(?:[a-zA-Z0-9_][a-zA-Z0-9_.-]*|\[[a-fA-F0-9:]+\])$/.test(target)) {
    throw new Error("此远端机器的连接配置不支持 SSH 端口转发。");
  }
  const remoteHost = String(input.remoteHost ?? "").trim();
  if (!/^(?:[a-zA-Z0-9_][a-zA-Z0-9_.-]*|\[[a-fA-F0-9:]+\])$/.test(remoteHost)) {
    throw new Error("远端服务地址须为主机名、IPv4 或带方括号的 IPv6 地址。");
  }
  const localPort = port(input.localPort, "本地端口");
  const remotePort = port(input.remotePort, "远端端口");
  if (input.mode !== "ssh" && input.mode !== "tailscale") throw new Error("请选择 SSH 连接方式。");
  return { machine: input.machine ?? "", mode: input.mode, target, localPort, remoteHost, remotePort };
}

export function checkLocalPort(rule, saved) {
  const owner = saved.find((other) => Number(other.localPort) === rule.localPort);
  if (owner) throw new Error(`本地端口 ${rule.localPort} 已分配给 ${owner.machine} → ${owner.remoteHost}:${owner.remotePort}，请选择其他本地端口。`);
}

export function forwardCommand(rule) {
  const options = [
    "-N", "-T",
    "-o", "ExitOnForwardFailure=yes",
    "-o", "PermitLocalCommand=yes",
    "-o", "LocalCommand=echo HERDR_PORT_FORWARD_READY",
    "-o", "ServerAliveInterval=30",
    "-o", "ServerAliveCountMax=3",
    "-o", "ConnectTimeout=10",
    "-o", "ControlMaster=no",
    "-o", "ControlPath=none",
    "-L", `127.0.0.1:${rule.localPort}:${rule.remoteHost}:${rule.remotePort}`,
  ];
  return rule.mode === "tailscale"
    ? ["tailscale", "ssh", rule.target, ...options]
    : ["ssh", ...options, rule.target];
}

export function startArgs(rule) {
  return [
    "run", "--bg", "--json", "--no-parent", "--no-notify",
    "--name", `pf-port-${rule.localPort}`, "--label", "mod=port-forward",
    "--", ...forwardCommand(rule),
  ];
}

export function connectionReady(text) {
  return /(?:^|\n)HERDR_PORT_FORWARD_READY\r?(?:\n|$)/.test(text);
}
