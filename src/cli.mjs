#!/usr/bin/env node
import {
  getTailscaleStatus,
  tailscaleUp,
  tailscaleDown,
  tailscalePing,
  formatSshTarget,
  parseTailscaleUri,
  resolveTailscaleBin
} from "./tailscale.mjs";
import {
  getPluginContext,
  openPluginPane,
  openRemoteHostInHerdr,
  notifyHerdr,
  listHerdrMachines,
  addHerdrMachine,
  getHerdrMachineStatus,
  resolveHerdrBin
} from "./herdr.mjs";
import {
  loadConfig,
  saveConfig,
  loadState,
  saveState,
  getPeerSshUser,
  setPeerSshUser,
  getPeerSshPassword,
  setPeerSshPassword,
  getPeerSshMode,
  setPeerSshMode,
  getConfigDir,
  getStateDir
} from "./state.mjs";
import { runTui } from "./tui.mjs";

export function parseArgs(argv) {
  const firstIsScript =
    Boolean(argv[1]) &&
    (/\.[cm]?js$/i.test(argv[1]) || argv[1].includes("herdr-tailscale"));
  const args = firstIsScript ? argv.slice(2) : argv.slice(1);
  while (args[0] === "--") {
    args.shift();
  }
  const positional = [];
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq > 0) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const next = args[i + 1];
        if (next && !next.startsWith("--")) {
          flags[a.slice(2)] = next;
          i++;
        } else {
          flags[a.slice(2)] = true;
        }
      }
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

async function handleStartup() {
  const config = loadConfig();
  const status = getTailscaleStatus(config.favorites);

  saveState({
    lastStatusSummary: {
      checkedAt: new Date().toISOString(),
      backendState: status.backendState,
      selfIp: status.self?.ipv4 || null,
      onlinePeersCount: status.onlinePeersCount,
      totalPeersCount: status.totalPeersCount
    }
  });

  if (config.notifyOnStartup) {
    if (status.connected) {
      notifyHerdr(
        "Tailscale Connected",
        `${status.self?.shortName || "Local"} (${status.self?.ipv4 || "no-ip"}) • ${status.onlinePeersCount}/${status.totalPeersCount} peers online`
      );
    } else if (status.needsLogin) {
      notifyHerdr(
        "Tailscale Login Required",
        "Run Tailscale: Connect or open the Tailscale Remote Manager."
      );
    }
  }
}

async function handleAction(actionId, flags) {
  const config = loadConfig();
  const state = loadState();
  const ctx = getPluginContext();

  switch (actionId) {
    case "open-dashboard": {
      const res = openPluginPane("dashboard");
      if (!res.ok) {
        console.error(res.stderr || res.error || "Failed to open dashboard pane");
        process.exitCode = 1;
      }
      return;
    }

    case "open-peers-split": {
      const res = openPluginPane("peers", {
        placement: "split",
        direction: flags.direction || "right"
      });
      if (!res.ok) {
        console.error(res.stderr || res.error || "Failed to open peers split pane");
        process.exitCode = 1;
      }
      return;
    }

    case "tailscale-up": {
      const upRes = tailscaleUp();
      const status = getTailscaleStatus(config.favorites);
      if (upRes.ok && status.connected) {
        const msg = `Connected as ${status.self?.shortName || "node"} (${status.self?.ipv4 || ""}) — ${status.onlinePeersCount} peers online`;
        notifyHerdr("Tailscale Connected", msg);
        console.log(msg);
      } else {
        const err = upRes.stderr || upRes.error || status.authUrl || "Check tailscale status";
        notifyHerdr("Tailscale Up Failed", err);
        console.error(err);
        process.exitCode = 1;
      }
      return;
    }

    case "tailscale-down": {
      const downRes = tailscaleDown();
      if (downRes.ok) {
        notifyHerdr("Tailscale Disconnected", "Local node disconnected from tailnet.");
        console.log("Tailscale disconnected.");
      } else {
        const err = downRes.stderr || downRes.error || "tailscale down failed";
        notifyHerdr("Tailscale Down Failed", err);
        console.error(err);
        process.exitCode = 1;
      }
      return;
    }

    case "quick-connect": {
      // Priority:
      // 1. Clicked URL (`ts://user@host[/mode]`)
      // 2. Selected text in pane (Tailscale IP / hostname / `user@host`)
      // 3. Explicit `--target` flag
      // 4. `state.lastConnectedTarget`
      // 5. First online Tailscale peer
      const rawCandidate =
        flags.target || ctx.clickedUrl || ctx.selectedText || state.lastConnectedTarget || "";
      let parsed = parseTailscaleUri(rawCandidate);
      const status = getTailscaleStatus(config.favorites);
      let matchedPeer = null;

      if (!parsed) {
        const firstOnline = status.peers.find((p) => p.online) || status.peers[0];
        if (firstOnline) {
          matchedPeer = firstOnline;
          const user = getPeerSshUser(firstOnline, config);
          const target = formatSshTarget(firstOnline, user);
          parsed = {
            user,
            host: firstOnline.shortName,
            target,
            mode: getPeerSshMode(firstOnline, config),
            explicitMode: true
          };
        }
      } else {
        matchedPeer =
          status.peers.find(
            (p) =>
              p.ipv4 === parsed.host ||
              p.dnsName === parsed.host ||
              p.shortName === parsed.host ||
              p.hostName === parsed.host
          ) || null;
      }

      if (!parsed || !parsed.target) {
        notifyHerdr(
          "Tailscale Quick Connect",
          "No target found. Opening Tailscale Remote Manager..."
        );
        openPluginPane("dashboard");
        return;
      }

      const placement = flags.placement || config.defaultPlacement || "split-right";
      const mode =
        flags.mode ||
        (parsed.explicitMode ? parsed.mode : null) ||
        (matchedPeer ? getPeerSshMode(matchedPeer, config) : config.sshMode || "ssh");
      const password =
        flags.password !== undefined
          ? String(flags.password)
          : matchedPeer
            ? getPeerSshPassword(matchedPeer, config)
            : getPeerSshPassword({ id: parsed.host, dnsName: parsed.host, ipv4: parsed.host }, config);
      const label = `ts:${parsed.host || parsed.target}`;

      saveState({ lastConnectedTarget: parsed.target });
      const res = openRemoteHostInHerdr({
        target: parsed.target,
        label,
        placement,
        mode,
        password,
        focus: true
      });

      if (res.ok) {
        notifyHerdr(
          "Tailscale Connected",
          `Connected to ${parsed.target} (${mode}) in ${res.paneId}`
        );
      } else {
        notifyHerdr("Tailscale Connection Error", res.error || "Failed to open remote pane");
        console.error(res.error);
        process.exitCode = 1;
      }
      return;
    }

    case "sync-machines": {
      const status = getTailscaleStatus(config.favorites);
      if (!status.connected) {
        notifyHerdr("Tailscale Not Connected", "Connect Tailscale before syncing machines.");
        console.error("Tailscale is not connected.");
        process.exitCode = 1;
        return;
      }

      const healthRes = getHerdrMachineStatus();
      const onlinePeers = status.peers.filter((p) => p.online);
      const msg = `Tailnet online peers: ${onlinePeers.length}/${status.totalPeersCount}. Checked Herdr machines.`;
      notifyHerdr("Tailscale Machine Sync", msg);
      console.log(
        JSON.stringify(
          {
            ok: true,
            onlinePeers: onlinePeers.map((p) => ({
              hostName: p.hostName,
              dnsName: p.dnsName,
              ipv4: p.ipv4,
              sshEnabled: p.sshEnabled
            })),
            machineStatus: healthRes.data
          },
          null,
          2
        )
      );
      return;
    }

    case "status-notify": {
      const status = getTailscaleStatus(config.favorites);
      const title = status.connected
        ? `Tailscale: ${status.self?.ipv4 || "Connected"}`
        : `Tailscale: ${status.backendState}`;
      const body = status.connected
        ? `Tailnet: ${status.tailnetName} • Online peers: ${status.onlinePeersCount}/${status.totalPeersCount}`
        : status.error || "Run Tailscale: Connect (tailscale up)";
      notifyHerdr(title, body);
      console.log(`${title} — ${body}`);
      return;
    }

    default:
      console.error(`Unknown action: ${actionId}`);
      process.exitCode = 1;
  }
}

async function main() {
  const { positional, flags } = parseArgs(process.argv);
  const cmd = positional[0] || "help";

  switch (cmd) {
    case "pane": {
      const entrypoint = positional[1] || process.env.HERDR_PLUGIN_ENTRYPOINT_ID || "dashboard";
      await runTui(entrypoint);
      break;
    }

    case "action": {
      const actionId = positional[1] || process.env.HERDR_PLUGIN_ACTION_ID || "open-dashboard";
      await handleAction(actionId, flags);
      break;
    }

    case "startup": {
      await handleStartup();
      break;
    }

    case "status": {
      const config = loadConfig();
      const status = getTailscaleStatus(config.favorites);
      if (flags.json) {
        console.log(JSON.stringify(status, null, 2));
      } else {
        console.log(`Backend State : ${status.backendState}`);
        console.log(`Tailnet       : ${status.tailnetName || "-"}`);
        console.log(
          `Self Node     : ${status.self ? `${status.self.hostName} (${status.self.ipv4})` : "-"}`
        );
        console.log(`Peers Online  : ${status.onlinePeersCount} / ${status.totalPeersCount}`);
      }
      break;
    }

    case "peers": {
      const config = loadConfig();
      const status = getTailscaleStatus(config.favorites);
      if (flags.json) {
        console.log(JSON.stringify(status.peers, null, 2));
      } else {
        for (const p of status.peers) {
          const stateStr = p.online ? "ONLINE " : "OFFLINE";
          console.log(
            `${stateStr}  ${p.shortName.padEnd(20)} ${(p.ipv4 || "-").padEnd(16)} ${p.os.padEnd(10)} ${p.dnsName}`
          );
        }
      }
      break;
    }

    case "up": {
      await handleAction("tailscale-up", flags);
      break;
    }

    case "down": {
      await handleAction("tailscale-down", flags);
      break;
    }

    case "connect": {
      const target = positional[1] || flags.target;
      await handleAction("quick-connect", { ...flags, target });
      break;
    }

    case "machine-add": {
      const target = positional[1] || flags.target;
      if (!target) {
        console.error("Usage: herdr-tailscale machine-add <[user@]host> [--label <name>]");
        process.exit(2);
      }
      const label = flags.label || `ts:${target.split("@").pop()}`;
      const res = addHerdrMachine(target, label, flags["remote-session"] || "");
      if (res.ok) {
        console.log(`Added Herdr machine: ${target} (${label})`);
      } else {
        console.error(res.stderr || res.error || "Failed to add Herdr machine");
        process.exit(1);
      }
      break;
    }

    case "ping": {
      const target = positional[1] || flags.target;
      if (!target) {
        console.error("Usage: herdr-tailscale ping <peer-ip-or-host>");
        process.exit(2);
      }
      const res = tailscalePing(target, Number(flags.count || 2));
      console.log(res.stdout || res.stderr || res.error);
      process.exit(res.ok ? 0 : 1);
      break;
    }

    case "config": {
      if (flags.host) {
        const hostPeer = { id: String(flags.host), dnsName: String(flags.host), hostName: String(flags.host) };
        if (flags.user !== undefined) {
          setPeerSshUser(hostPeer, String(flags.user));
        }
        if (flags.password !== undefined) {
          setPeerSshPassword(hostPeer, String(flags.password));
        }
        if (flags.mode !== undefined) {
          setPeerSshMode(hostPeer, String(flags.mode));
        }
      } else {
        if (flags.user !== undefined) {
          saveConfig({ defaultSshUser: String(flags.user) });
        }
        if (flags.password !== undefined) {
          saveConfig({ defaultSshPassword: String(flags.password) });
        }
        if (flags.mode) {
          saveConfig({ sshMode: String(flags.mode) });
        }
        if (flags.placement) {
          saveConfig({ defaultPlacement: String(flags.placement) });
        }
      }
      console.log(JSON.stringify(loadConfig(), null, 2));
      break;
    }

    case "doctor": {
      const tsBin = resolveTailscaleBin();
      const herdrBin = resolveHerdrBin();
      const tsStatus = getTailscaleStatus();
      const machines = listHerdrMachines();
      const report = {
        platform: process.platform,
        nodeVersion: process.version,
        tailscaleBin: tsBin,
        herdrBin,
        configDir: getConfigDir(),
        stateDir: getStateDir(),
        inHerdrSession: getPluginContext().inHerdr,
        tailscale: {
          ok: tsStatus.ok,
          backendState: tsStatus.backendState,
          selfIp: tsStatus.self?.ipv4 || null,
          onlinePeersCount: tsStatus.onlinePeersCount,
          totalPeersCount: tsStatus.totalPeersCount
        },
        herdrMachinesCount: machines.machines.length
      };
      console.log(JSON.stringify(report, null, 2));
      break;
    }

    default: {
      console.log(`herdr-tailscale — Tailscale Remote Manager Mod for Herdr

Usage:
  node src/cli.mjs pane [dashboard|peers]         Launch interactive TUI pane
  node src/cli.mjs action <action-id> [options]   Execute a Herdr plugin action
  node src/cli.mjs status [--json]                Show local Tailscale status
  node src/cli.mjs peers [--json]                 List Tailnet peers
  node src/cli.mjs up                             Run tailscale up + notify Herdr
  node src/cli.mjs down                           Run tailscale down + notify Herdr
  node src/cli.mjs connect <[user@]host>          Open remote host in a Herdr pane
  node src/cli.mjs machine-add <[user@]host>      Register Tailscale host in Herdr machines
  node src/cli.mjs ping <host>                    Ping a Tailscale peer
  node src/cli.mjs config [--user U] [--mode M]   View or update plugin config
  node src/cli.mjs doctor                         Print environment & diagnostic info`);
      break;
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
