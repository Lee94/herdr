import { spawnSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getStateDir } from "./state.mjs";

/**
 * Locate the `tailscale` CLI executable across Windows, macOS, and Linux.
 */
export function resolveTailscaleBin() {
  if (process.env.TAILSCALE_BIN_PATH && fs.existsSync(process.env.TAILSCALE_BIN_PATH)) {
    return process.env.TAILSCALE_BIN_PATH;
  }

  if (process.platform === "win32") {
    const candidates = [
      path.join(process.env.ProgramFiles || "C:\\Program Files", "Tailscale", "tailscale.exe"),
      path.join(
        process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)",
        "Tailscale",
        "tailscale.exe"
      ),
      path.join(process.env.LOCALAPPDATA || "", "Tailscale", "tailscale.exe")
    ];
    for (const candidate of candidates) {
      if (candidate && fs.existsSync(candidate)) {
        return candidate;
      }
    }
    return "tailscale.exe";
  }

  if (process.platform === "darwin") {
    const macAppCli = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";
    if (fs.existsSync(macAppCli)) {
      return macAppCli;
    }
  }

  return "tailscale";
}

export function runTailscale(args, options = {}) {
  const bin = resolveTailscaleBin();
  const res = spawnSync(bin, args, {
    encoding: "utf8",
    timeout: options.timeoutMs ?? 15000,
    windowsHide: true
  });
  return {
    ok: res.status === 0 && !res.error,
    status: res.status,
    stdout: (res.stdout || "").trim(),
    stderr: (res.stderr || "").trim(),
    error: res.error ? res.error.message : null,
    bin
  };
}

/**
 * Normalize raw `tailscale status --json` payload into a clean, sorted structure.
 */
export function parseTailscaleStatusJson(rawJson, favorites = []) {
  const data = typeof rawJson === "string" ? JSON.parse(rawJson) : rawJson;
  const backendState = data?.BackendState || "Unknown";
  const authUrl = data?.AuthURL || "";
  const magicDnsSuffix = data?.MagicDNSSuffix || data?.CurrentTailnet?.MagicDNSSuffix || "";
  const tailnetName =
    data?.CurrentTailnet?.Name || data?.MagicDNSSuffix || "Tailnet";
  const magicDnsEnabled = Boolean(data?.CurrentTailnet?.MagicDNSEnabled ?? magicDnsSuffix);
  const version = data?.Version || "";
  const health = Array.isArray(data?.Health) ? data.Health : [];

  const normalizeNode = (node, idKey = "") => {
    if (!node) return null;
    const ips = Array.isArray(node.TailscaleIPs) ? node.TailscaleIPs : [];
    const ipv4 = ips.find((ip) => !ip.includes(":")) || ips[0] || "";
    const ipv6 = ips.find((ip) => ip.includes(":")) || "";
    const dnsName = (node.DNSName || "").replace(/\.$/, "");
    const shortDns =
      magicDnsSuffix && dnsName.endsWith(`.${magicDnsSuffix}`)
        ? dnsName.slice(0, -(magicDnsSuffix.length + 1))
        : dnsName.split(".")[0] || "";
    const hostName = node.HostName || shortDns || ipv4 || idKey;
    const sshEnabled =
      Array.isArray(node.sshHostKeys) && node.sshHostKeys.length > 0;
    const tags = Array.isArray(node.Tags) ? node.Tags : [];
    const isDirect = Boolean(node.CurAddr);
    const relay = node.Relay || "";

    return {
      id: String(node.ID || idKey || hostName),
      publicKey: idKey || node.PublicKey || "",
      hostName,
      dnsName,
      shortName: shortDns || hostName,
      ipv4,
      ipv6,
      ips,
      os: node.OS || "unknown",
      online: Boolean(node.Online),
      active: Boolean(node.Active),
      exitNode: Boolean(node.ExitNode),
      exitNodeOption: Boolean(node.ExitNodeOption),
      sshEnabled,
      tags,
      curAddr: node.CurAddr || "",
      relay,
      connectionMode: isDirect ? `direct (${node.CurAddr})` : relay ? `relay:${relay}` : "idle",
      rxBytes: Number(node.RxBytes || 0),
      txBytes: Number(node.TxBytes || 0),
      lastSeen: node.LastSeen || null,
      userId: node.UserID || null
    };
  };

  const selfNode = normalizeNode(data?.Self, data?.Self?.PublicKey || "self");
  const rawPeers = data?.Peer && typeof data.Peer === "object" ? data.Peer : {};
  const peers = Object.entries(rawPeers)
    .map(([pubKey, peerObj]) => normalizeNode(peerObj, pubKey))
    .filter(Boolean);

  // Sort: favorites first -> online first -> active first -> SSH enabled first -> alphabetical
  peers.sort((a, b) => {
    const aFav = favorites.some((f) => [a.dnsName, a.hostName, a.ipv4, a.id].includes(f));
    const bFav = favorites.some((f) => [b.dnsName, b.hostName, b.ipv4, b.id].includes(f));
    if (aFav !== bFav) return aFav ? -1 : 1;
    if (a.online !== b.online) return a.online ? -1 : 1;
    if (a.active !== b.active) return a.active ? -1 : 1;
    if (a.sshEnabled !== b.sshEnabled) return a.sshEnabled ? -1 : 1;
    return a.hostName.localeCompare(b.hostName);
  });

  return {
    ok: true,
    backendState,
    connected: backendState === "Running",
    needsLogin: backendState === "NeedsLogin",
    stopped: backendState === "Stopped",
    authUrl,
    version,
    tailnetName,
    magicDnsSuffix,
    magicDnsEnabled,
    health,
    self: selfNode,
    peers,
    onlinePeersCount: peers.filter((p) => p.online).length,
    totalPeersCount: peers.length
  };
}

export function getTailscaleStatus(favorites = []) {
  const res = runTailscale(["status", "--json"]);
  if (!res.ok && !res.stdout.startsWith("{")) {
    return {
      ok: false,
      backendState: "Unavailable",
      connected: false,
      needsLogin: false,
      stopped: true,
      authUrl: "",
      version: "",
      tailnetName: "",
      magicDnsSuffix: "",
      magicDnsEnabled: false,
      health: [res.stderr || res.error || "Tailscale CLI failed or daemon is not running"],
      self: null,
      peers: [],
      onlinePeersCount: 0,
      totalPeersCount: 0,
      error: res.stderr || res.error || "Unable to query tailscale status"
    };
  }

  try {
    return parseTailscaleStatusJson(res.stdout, favorites);
  } catch (err) {
    return {
      ok: false,
      backendState: "ParseError",
      connected: false,
      needsLogin: false,
      stopped: true,
      authUrl: "",
      version: "",
      tailnetName: "",
      magicDnsSuffix: "",
      magicDnsEnabled: false,
      health: [err.message],
      self: null,
      peers: [],
      onlinePeersCount: 0,
      totalPeersCount: 0,
      error: err.message
    };
  }
}

/**
 * Connect local node to Tailscale (`tailscale up`).
 */
export function tailscaleUp(extraArgs = []) {
  return runTailscale(["up", ...extraArgs], { timeoutMs: 25000 });
}

/**
 * Disconnect local node from Tailscale (`tailscale down`).
 */
export function tailscaleDown() {
  return runTailscale(["down"], { timeoutMs: 15000 });
}

/**
 * Ping a Tailscale peer (`tailscale ping --c 1 <target>`).
 */
export function tailscalePing(target, count = 2) {
  return runTailscale(["ping", `--c=${count}`, "--timeout=4s", target], {
    timeoutMs: 12000
  });
}

/**
 * Resolve the preferred hostname/IP address for connecting to a peer.
 */
export function resolvePeerHost(peer, preferIp = false) {
  if (!peer) return "";
  if (typeof peer === "string") return peer;
  if (preferIp && peer.ipv4) return peer.ipv4;
  return peer.dnsName || peer.shortName || peer.ipv4 || peer.hostName;
}

/**
 * Format an SSH target string (`user@host` or `host`).
 */
export function formatSshTarget(peerOrHost, user = "", preferIp = false) {
  const rawHost = typeof peerOrHost === "string" ? peerOrHost : resolvePeerHost(peerOrHost, preferIp);
  if (!rawHost) return "";
  if (rawHost.includes("@")) return rawHost;
  const cleanUser = (user || "").trim();
  return cleanUser ? `${cleanUser}@${rawHost}` : rawHost;
}

/**
 * Prepare cross-platform SSH_ASKPASS helper and launcher script for password-authenticated SSH connections.
 */
export function prepareSshAskpassLauncher({
  target,
  mode = "ssh",
  password = "",
  remoteCommand = "",
  stateDir = ""
}) {
  const safeId =
    String(target || "host")
      .replace(/[^a-zA-Z0-9_-]/g, "_")
      .slice(0, 48) || "host";
  const dir = stateDir || path.join(getStateDir() || os.tmpdir(), "askpass");
  fs.mkdirSync(dir, { recursive: true });

  if (process.platform === "win32") {
    const passFile = path.join(dir, `ts-pass-${safeId}.txt`);
    const askpassFile = path.join(dir, `ts-askpass-${safeId}.cmd`);
    const launchFile = path.join(dir, `ts-launch-${safeId}.cmd`);

    fs.writeFileSync(passFile, `${password}\r\n`, "utf8");
    fs.writeFileSync(
      askpassFile,
      `@echo off\r\necho "%~1" | findstr /i "yes/no fingerprint" >nul && (echo yes) || (type "${passFile}")\r\n`,
      "utf8"
    );

    const tsBin = resolveTailscaleBin();
    const quotedTs = tsBin.includes(" ") ? `"${tsBin}"` : "tailscale";
    const sshExecLine =
      mode === "tailscale-ssh"
        ? `${quotedTs} ssh %*`
        : `ssh -o StrictHostKeyChecking=accept-new -o PreferredAuthentications=password,keyboard-interactive,publickey %*`;

    fs.writeFileSync(
      launchFile,
      `@echo off\r\nset "SSH_ASKPASS=${askpassFile}"\r\nset "SSH_ASKPASS_REQUIRE=force"\r\nset "DISPLAY=1"\r\n${sshExecLine}\r\n`,
      "utf8"
    );

    const quotedLaunch = launchFile.includes(" ") ? `"${launchFile}"` : launchFile;
    const cmdSuffix = remoteCommand ? ` ${remoteCommand}` : "";
    return {
      passFile,
      askpassFile,
      launchFile,
      command: `cmd.exe /c ${quotedLaunch} ${target}${cmdSuffix}`
    };
  }

  const passFile = path.join(dir, `ts-pass-${safeId}.txt`);
  const askpassFile = path.join(dir, `ts-askpass-${safeId}.sh`);
  const launchFile = path.join(dir, `ts-launch-${safeId}.sh`);

  fs.writeFileSync(passFile, `${password}\n`, { encoding: "utf8", mode: 0o600 });
  fs.writeFileSync(
    askpassFile,
    `#!/bin/sh\ncase "$1" in\n  *yes/no*|*fingerprint*) printf 'yes\\n' ;;\n  *) cat '${passFile.replace(/'/g, "'\\''")}' ;;\nesac\n`,
    { encoding: "utf8", mode: 0o700 }
  );

  const tsBin = resolveTailscaleBin();
  const quotedTs = tsBin.includes(" ") ? `"${tsBin}"` : "tailscale";
  const sshExecLine =
    mode === "tailscale-ssh"
      ? `exec ${quotedTs} ssh "$@"`
      : `exec ssh -o StrictHostKeyChecking=accept-new -o PreferredAuthentications=password,keyboard-interactive,publickey "$@"`;

  fs.writeFileSync(
    launchFile,
    `#!/bin/sh\nexport SSH_ASKPASS='${askpassFile.replace(/'/g, "'\\''")}'\nexport SSH_ASKPASS_REQUIRE=force\nexport DISPLAY="\${DISPLAY:-1}"\n${sshExecLine}\n`,
    { encoding: "utf8", mode: 0o700 }
  );

  try {
    fs.chmodSync(passFile, 0o600);
    fs.chmodSync(askpassFile, 0o700);
    fs.chmodSync(launchFile, 0o700);
  } catch {}

  const quotedLaunch = launchFile.includes(" ") ? `"${launchFile}"` : launchFile;
  const cmdSuffix = remoteCommand ? ` ${remoteCommand}` : "";
  return {
    passFile,
    askpassFile,
    launchFile,
    command: `${quotedLaunch} ${target}${cmdSuffix}`
  };
}

/**
 * Build the shell command string to run inside a Herdr terminal pane to connect to a remote Tailscale host.
 */
export function buildRemoteConnectCommand({
  target,
  mode = "ssh", // "ssh" | "tailscale-ssh" | "herdr-remote"
  password = "",
  remoteCommand = "",
  remoteSession = "",
  herdrBin = "herdr",
  stateDir = ""
}) {
  const safeTarget = String(target).trim();
  if (!safeTarget) {
    throw new Error("Remote target host is required");
  }

  if (mode === "herdr-remote") {
    const quotedHerdr = herdrBin.includes(" ") ? `"${herdrBin}"` : herdrBin;
    const sessionArg = remoteSession ? ` --session ${remoteSession}` : "";
    return `${quotedHerdr} --remote ${safeTarget}${sessionArg}`;
  }

  if (password) {
    const launcher = prepareSshAskpassLauncher({
      target: safeTarget,
      mode,
      password,
      remoteCommand,
      stateDir
    });
    return launcher.command;
  }

  if (mode === "tailscale-ssh") {
    const tsBin = resolveTailscaleBin();
    const quotedTs = tsBin.includes(" ") ? `"${tsBin}"` : "tailscale";
    return remoteCommand
      ? `${quotedTs} ssh ${safeTarget} ${remoteCommand}`
      : `${quotedTs} ssh ${safeTarget}`;
  }

  return remoteCommand ? `ssh ${safeTarget} ${remoteCommand}` : `ssh ${safeTarget}`;
}

/**
 * Parse a `ts://[user@]host[/action]` URI or plain hostname/IP.
 */
export function parseTailscaleUri(input) {
  const raw = String(input || "").trim();
  if (!raw) return null;
  const uriMatch = raw.match(/^ts:\/\/([^/\s]+)(?:\/([^\s]*))?$/i);
  if (uriMatch) {
    const hostPart = uriMatch[1];
    const subPath = (uriMatch[2] || "").trim();
    const [user, host] = hostPart.includes("@") ? hostPart.split("@", 2) : ["", hostPart];
    return {
      user,
      host,
      target: hostPart,
      mode: subPath === "herdr" ? "herdr-remote" : subPath === "ts-ssh" ? "tailscale-ssh" : "ssh",
      explicitMode: Boolean(subPath)
    };
  }

  // Match Tailscale IPv4 (100.x.y.z), MagicDNS (*.ts.net), or user@host
  const tokenMatch = raw.match(
    /(?:([a-zA-Z0-9._-]+)@)?(100\.(?:\d{1,3}\.){2}\d{1,3}|[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*\.ts\.net|[a-zA-Z0-9._-]+)/
  );
  if (tokenMatch) {
    const user = tokenMatch[1] || "";
    const host = tokenMatch[2];
    return {
      user,
      host,
      target: user ? `${user}@${host}` : host,
      mode: "ssh",
      explicitMode: false
    };
  }
  return null;
}

/**
 * Spawn an interactive child command directly inheriting stdio (fallback when running outside Herdr).
 */
export function spawnInteractive(cmd, args) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: "inherit" });
    child.on("exit", (code) => resolve(code ?? 0));
    child.on("error", () => resolve(1));
  });
}
