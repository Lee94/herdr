import readline from "node:readline";
import {
  getTailscaleStatus,
  tailscaleUp,
  tailscaleDown,
  tailscalePing,
  formatSshTarget
} from "./tailscale.mjs";
import {
  openRemoteHostInHerdr,
  listHerdrMachines,
  addHerdrMachine,
  removeHerdrMachine,
  notifyHerdr,
  getPluginContext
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
  toggleFavoritePeer,
  isFavoritePeer
} from "./state.mjs";

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  italic: "\x1b[3m",
  inverse: "\x1b[7m",
  clear: "\x1b[2J\x1b[H",
  hideCursor: "\x1b[?25l",
  showCursor: "\x1b[?25h",
  fgCyan: "\x1b[36m",
  fgGreen: "\x1b[32m",
  fgYellow: "\x1b[33m",
  fgRed: "\x1b[31m",
  fgMagenta: "\x1b[35m",
  fgBlue: "\x1b[34m",
  fgGray: "\x1b[90m",
  fgWhite: "\x1b[97m",
  bgSelected: "\x1b[48;5;236m"
};

function pad(str, width) {
  const s = String(str ?? "");
  if (s.length >= width) return s.slice(0, width - 1) + "…";
  return s + " ".repeat(width - s.length);
}

export async function runTui(mode = "dashboard") {
  const compact = mode === "peers";
  let config = loadConfig();
  let state = loadState();
  let tsStatus = getTailscaleStatus(config.favorites);
  let machinesInfo = listHerdrMachines();

  let selectedIndex = 0;
  let filterText = "";
  let inputMode = null; // null | "filter" | "user" | "custom-host"
  let inputBuffer = "";
  let statusBanner = "Ready. Use ↑/↓ to select a Tailscale host, Enter to connect.";
  let statusBannerColor = ANSI.fgCyan;
  let showOffline = true;

  const getFilteredPeers = () => {
    const list = tsStatus.peers || [];
    return list.filter((p) => {
      if (!showOffline && !p.online) return false;
      if (!filterText) return true;
      const q = filterText.toLowerCase();
      return (
        p.hostName.toLowerCase().includes(q) ||
        p.dnsName.toLowerCase().includes(q) ||
        p.ipv4.toLowerCase().includes(q) ||
        p.os.toLowerCase().includes(q) ||
        p.tags.some((t) => t.toLowerCase().includes(q))
      );
    });
  };

  const isMachineSaved = (peer) => {
    if (!peer || !Array.isArray(machinesInfo.machines)) return null;
    return machinesInfo.machines.find((m) => {
      const target = String(m.ssh_target || m.target || m.host || m.label || "");
      return (
        target.includes(peer.ipv4) ||
        (peer.dnsName && target.includes(peer.dnsName)) ||
        (peer.shortName && target.includes(peer.shortName)) ||
        m.label === `ts:${peer.shortName}` ||
        m.label === peer.shortName
      );
    });
  };

  const refreshAll = (msg = "Refreshed Tailscale & Herdr machine status.") => {
    config = loadConfig();
    state = loadState();
    tsStatus = getTailscaleStatus(config.favorites);
    machinesInfo = listHerdrMachines();
    const peers = getFilteredPeers();
    if (selectedIndex >= peers.length) {
      selectedIndex = Math.max(0, peers.length - 1);
    }
    statusBanner = msg;
    statusBannerColor = ANSI.fgCyan;
  };

  const render = () => {
    const cols = process.stdout.columns || 100;
    const rows = process.stdout.rows || 30;
    const peers = getFilteredPeers();
    if (selectedIndex >= peers.length) {
      selectedIndex = Math.max(0, peers.length - 1);
    }
    const selectedPeer = peers[selectedIndex] || null;

    const lines = [];
    const hr = `${ANSI.fgGray}${"─".repeat(Math.max(20, cols - 2))}${ANSI.reset}`;

    // Header
    const stateBadge = tsStatus.connected
      ? `${ANSI.fgGreen}● RUNNING${ANSI.reset}`
      : tsStatus.needsLogin
        ? `${ANSI.fgYellow}● NEEDS LOGIN${ANSI.reset}`
        : `${ANSI.fgRed}○ ${tsStatus.backendState.toUpperCase()}${ANSI.reset}`;

    const selfIp = tsStatus.self?.ipv4 || "no-ip";
    const selfName = tsStatus.self?.shortName || "local";
    const tailnet = tsStatus.tailnetName || "Tailnet";

    lines.push(
      ` ${ANSI.bold}${ANSI.fgCyan}Herdr × Tailscale${ANSI.reset}  ${stateBadge}  ` +
        `${ANSI.dim}Tailnet:${ANSI.reset} ${ANSI.bold}${tailnet}${ANSI.reset}  ` +
        `${ANSI.dim}Self:${ANSI.reset} ${selfName} (${ANSI.fgCyan}${selfIp}${ANSI.reset})  ` +
        `${ANSI.dim}Peers:${ANSI.reset} ${ANSI.fgGreen}${tsStatus.onlinePeersCount}${ANSI.reset}/${tsStatus.totalPeersCount}`
    );

    if (!compact) {
      lines.push(
        ` ${ANSI.dim}SSH Mode:${ANSI.reset} ${ANSI.fgMagenta}${config.sshMode}${ANSI.reset} ${ANSI.dim}[c]${ANSI.reset}  ` +
          `${ANSI.dim}Default Open:${ANSI.reset} ${ANSI.fgMagenta}${config.defaultPlacement}${ANSI.reset} ${ANSI.dim}[o]${ANSI.reset}  ` +
          `${ANSI.dim}Show Offline:${ANSI.reset} ${showOffline ? "ON" : "OFF"} ${ANSI.dim}[v]${ANSI.reset}  ` +
          `${ANSI.dim}Filter:${ANSI.reset} ${filterText ? `${ANSI.fgYellow}${filterText}${ANSI.reset}` : "none"} ${ANSI.dim}[/]${ANSI.reset}`
      );
    }
    lines.push(` ${hr}`);

    // Table Header
    if (compact) {
      lines.push(
        ` ${ANSI.bold}${ANSI.fgGray}${pad("ST", 4)}${pad("HOST", 18)}${pad("IP", 16)}${pad("MODE", 9)}${pad("USER", 10)}${ANSI.reset}`
      );
    } else {
      lines.push(
        ` ${ANSI.bold}${ANSI.fgGray}${pad("ST", 4)}${pad("HOSTNAME", 20)}${pad("TAILSCALE IP", 16)}${pad("OS", 9)}${pad("SSH MODE", 14)}${pad("SSH USER", 13)}${pad("LINK / RELAY", 20)}${pad("HERDR MACHINE", 15)}${ANSI.reset}`
      );
    }

    const reservedRows = compact ? 9 : 14;
    const maxListRows = Math.max(4, rows - reservedRows);
    const startIdx = Math.max(
      0,
      Math.min(
        selectedIndex - Math.floor(maxListRows / 2),
        Math.max(0, peers.length - maxListRows)
      )
    );
    const visiblePeers = peers.slice(startIdx, startIdx + maxListRows);

    if (visiblePeers.length === 0) {
      lines.push(
        `   ${ANSI.fgYellow}${
          tsStatus.connected
            ? "No matching Tailscale peers found."
            : "Tailscale is not connected. Press [U] to run `tailscale up`."
        }${ANSI.reset}`
      );
    } else {
      visiblePeers.forEach((peer, i) => {
        const absIdx = startIdx + i;
        const isSel = absIdx === selectedIndex;
        const fav = isFavoritePeer(peer, config) ? "★" : " ";
        const dot = peer.online
          ? `${ANSI.fgGreen}●${ANSI.reset}`
          : `${ANSI.fgGray}○${ANSI.reset}`;
        const rawUser = getPeerSshUser(peer, config) || "(default)";
        const hasPass = Boolean(getPeerSshPassword(peer, config));
        const user = hasPass ? `${rawUser}*` : rawUser;
        const peerMode = getPeerSshMode(peer, config);
        const savedMachine = isMachineSaved(peer);
        const machineBadge = savedMachine
          ? `${ANSI.fgGreen}✓ ${savedMachine.label || "saved"}${ANSI.reset}`
          : `${ANSI.fgGray}-${ANSI.reset}`;

        const cursor = isSel ? `${ANSI.fgCyan}❯${ANSI.reset}` : " ";
        const rowBg = isSel ? ANSI.bgSelected : "";

        if (compact) {
          const shortMode = peerMode === "tailscale-ssh" ? "ts-ssh" : "openssh";
          lines.push(
            `${cursor}${rowBg}${ dot }${fav} ${pad(peer.shortName, 18)}${pad(peer.ipv4, 16)}${pad(shortMode, 9)}${pad(user, 10)}${ANSI.reset}`
          );
        } else {
          const sshBadge = peer.sshEnabled ? `${peer.os}*` : peer.os;
          const modeLabel = peerMode === "tailscale-ssh" ? "tailscale-ssh" : "openssh";
          lines.push(
            `${cursor}${rowBg} ${dot}${fav} ${pad(peer.shortName, 20)}${pad(peer.ipv4, 16)}${pad(sshBadge, 9)}${pad(modeLabel, 14)}${pad(user, 13)}${pad(peer.connectionMode, 20)}${machineBadge}${ANSI.reset}`
          );
        }
      });
    }

    lines.push(` ${hr}`);

    // Selected Peer Details
    if (!compact && selectedPeer) {
      const targetStr = formatSshTarget(
        selectedPeer,
        getPeerSshUser(selectedPeer, config)
      );
      const selMode = getPeerSshMode(selectedPeer, config);
      const selPass = Boolean(getPeerSshPassword(selectedPeer, config));
      lines.push(
        ` ${ANSI.bold}Selected:${ANSI.reset} ${ANSI.fgCyan}${selectedPeer.dnsName || selectedPeer.hostName}${ANSI.reset} ` +
          `(${selectedPeer.ipv4})  ${ANSI.dim}Target:${ANSI.reset} ${ANSI.fgGreen}${targetStr}${ANSI.reset}  ` +
          `${ANSI.dim}Mode:${ANSI.reset} ${ANSI.fgMagenta}${selMode}${ANSI.reset}  ` +
          `${ANSI.dim}Auth:${ANSI.reset} ${selPass ? `${ANSI.fgYellow}password set${ANSI.reset}` : "key/agent"}  ` +
          `${ANSI.dim}TS-SSH:${ANSI.reset} ${selectedPeer.sshEnabled ? "enabled" : "off"}`
      );
    }

    // Input prompt or Status Banner
    if (inputMode === "filter") {
      lines.push(
        ` ${ANSI.fgYellow}${ANSI.bold}Filter Peers > ${ANSI.reset}${inputBuffer}█  ${ANSI.dim}(Enter to apply, Esc to clear)${ANSI.reset}`
      );
    } else if (inputMode === "user") {
      lines.push(
        ` ${ANSI.fgYellow}${ANSI.bold}SSH User for ${selectedPeer?.shortName || "host"} > ${ANSI.reset}${inputBuffer}█  ${ANSI.dim}(Enter to save, empty for default, Esc to cancel)${ANSI.reset}`
      );
    } else if (inputMode === "password") {
      const masked = "•".repeat(inputBuffer.length);
      lines.push(
        ` ${ANSI.fgYellow}${ANSI.bold}SSH Password for ${selectedPeer?.shortName || "host"} > ${ANSI.reset}${masked}█  ${ANSI.dim}(Enter to save, empty to clear, Esc to cancel)${ANSI.reset}`
      );
    } else if (inputMode === "custom-host") {
      lines.push(
        ` ${ANSI.fgYellow}${ANSI.bold}Connect Custom Target ([user@]host) > ${ANSI.reset}${inputBuffer}█  ${ANSI.dim}(Enter to connect, Esc to cancel)${ANSI.reset}`
      );
    } else {
      lines.push(` ${statusBannerColor}${statusBanner}${ANSI.reset}`);
    }

    // Keybindings Help Footer
    lines.push(` ${hr}`);
    if (compact) {
      lines.push(
        ` ${ANSI.dim}[Enter]${ANSI.reset} Split SSH  ${ANSI.dim}[t]${ANSI.reset} Tab  ${ANSI.dim}[c]${ANSI.reset} Mode  ${ANSI.dim}[u]${ANSI.reset} User  ${ANSI.dim}[x]${ANSI.reset} Pass  ${ANSI.dim}[r]${ANSI.reset} Refresh  ${ANSI.dim}[q]${ANSI.reset} Quit`
      );
    } else {
      lines.push(
        ` ${ANSI.bold}[Enter/s]${ANSI.reset} Split SSH  ${ANSI.bold}[d]${ANSI.reset} Split Down  ${ANSI.bold}[t]${ANSI.reset} New Tab  ${ANSI.bold}[w]${ANSI.reset} New Workspace  ${ANSI.bold}[a]${ANSI.reset} Attach Remote Herdr (--remote)`
      );
      lines.push(
        ` ${ANSI.bold}[c]${ANSI.reset} Host SSH Mode (OpenSSH/TS-SSH)  ${ANSI.bold}[u]${ANSI.reset} Set User  ${ANSI.bold}[x]${ANSI.reset} Set Password  ${ANSI.bold}[m]${ANSI.reset} Machine+  ${ANSI.bold}[f]${ANSI.reset} Star  ${ANSI.bold}[p]${ANSI.reset} Ping  ${ANSI.bold}[g]${ANSI.reset} Custom  ${ANSI.bold}[r]${ANSI.reset} Refresh  ${ANSI.bold}[q]${ANSI.reset} Close`
      );
    }

    process.stdout.write(ANSI.clear + lines.join("\n"));
  };

  const connectSelected = (placementOverride = null, modeOverride = null, customTarget = null) => {
    const peers = getFilteredPeers();
    const peer = customTarget ? null : peers[selectedIndex];
    const target =
      customTarget ||
      (peer ? formatSshTarget(peer, getPeerSshUser(peer, config)) : "");

    if (!target) {
      statusBanner = "No peer selected to connect.";
      statusBannerColor = ANSI.fgRed;
      render();
      return;
    }

    const placement = placementOverride || config.defaultPlacement || "split-right";
    const connectMode = modeOverride || (peer ? getPeerSshMode(peer, config) : config.sshMode || "ssh");
    const password = peer ? getPeerSshPassword(peer, config) : config.defaultSshPassword || "";
    const label = peer
      ? `ts:${peer.shortName}`
      : `ts:${target.split("@").pop()}`;

    statusBanner = `Opening ${target} (${connectMode}${password ? ", password auth" : ""}) in ${placement}...`;
    statusBannerColor = ANSI.fgYellow;
    render();

    saveState({
      lastConnectedTarget: target,
      lastSelectedPeerKey: peer?.dnsName || peer?.ipv4 || target
    });

    const ctx = getPluginContext();
    if (ctx.inHerdr) {
      const res = openRemoteHostInHerdr({
        target,
        label,
        placement,
        mode: connectMode,
        password,
        focus: true
      });
      if (res.ok) {
        notifyHerdr("Tailscale Connected", `Opened ${target} in ${placement} (${res.paneId})`);
        if (!compact) {
          cleanupAndExit(0);
          return;
        }
        statusBanner = `Connected ${target} in pane ${res.paneId}`;
        statusBannerColor = ANSI.fgGreen;
      } else {
        statusBanner = `Herdr pane error: ${res.error}`;
        statusBannerColor = ANSI.fgRed;
      }
    } else {
      statusBanner = `Outside Herdr session — run command: ${connectMode === "tailscale-ssh" ? "tailscale ssh" : "ssh"} ${target}`;
      statusBannerColor = ANSI.fgYellow;
    }
    render();
  };

  const cleanupAndExit = (code = 0) => {
    process.stdout.write(ANSI.showCursor + ANSI.reset + "\n");
    if (process.stdin.isTTY) {
      process.stdin.setRawMode(false);
    }
    process.exit(code);
  };

  if (!process.stdin.isTTY) {
    render();
    return;
  }

  readline.emitKeypressEvents(process.stdin);
  process.stdin.setRawMode(true);
  process.stdout.write(ANSI.hideCursor);
  process.stdout.on("resize", () => render());

  render();

  process.stdin.on("keypress", (str, key) => {
    if (!key) return;
    if (key.ctrl && key.name === "c") {
      cleanupAndExit(0);
      return;
    }

    const peers = getFilteredPeers();
    const selectedPeer = peers[selectedIndex] || null;

    if (inputMode) {
      if (key.name === "escape") {
        if (inputMode === "filter") filterText = "";
        inputMode = null;
        inputBuffer = "";
        render();
        return;
      }
      if (key.name === "return" || key.name === "enter") {
        const val = inputBuffer.trim();
        const finishedMode = inputMode;
        inputMode = null;
        inputBuffer = "";
        if (finishedMode === "filter") {
          filterText = val;
          selectedIndex = 0;
          statusBanner = filterText ? `Filtered by "${filterText}"` : "Filter cleared.";
          statusBannerColor = ANSI.fgCyan;
        } else if (finishedMode === "user" && selectedPeer) {
          config = setPeerSshUser(selectedPeer, val);
          statusBanner = val
            ? `Set SSH user "${val}" for ${selectedPeer.shortName}`
            : `Cleared custom SSH user for ${selectedPeer.shortName}`;
          statusBannerColor = ANSI.fgGreen;
        } else if (finishedMode === "password" && selectedPeer) {
          config = setPeerSshPassword(selectedPeer, val);
          statusBanner = val
            ? `Saved SSH password for ${selectedPeer.shortName}`
            : `Cleared SSH password for ${selectedPeer.shortName}`;
          statusBannerColor = ANSI.fgGreen;
        } else if (finishedMode === "custom-host" && val) {
          connectSelected(null, null, val);
          return;
        }
        render();
        return;
      }
      if (key.name === "backspace") {
        inputBuffer = inputBuffer.slice(0, -1);
        if (inputMode === "filter") {
          filterText = inputBuffer;
          selectedIndex = 0;
        }
        render();
        return;
      }
      if (str && !key.ctrl && !key.meta && str.length === 1 && str >= " ") {
        inputBuffer += str;
        if (inputMode === "filter") {
          filterText = inputBuffer;
          selectedIndex = 0;
        }
        render();
      }
      return;
    }

    // Standard navigation & actions
    switch (key.name) {
      case "q":
      case "escape":
        cleanupAndExit(0);
        break;
      case "up":
      case "k":
        selectedIndex = Math.max(0, selectedIndex - 1);
        render();
        break;
      case "down":
      case "j":
        selectedIndex = Math.min(Math.max(0, peers.length - 1), selectedIndex + 1);
        render();
        break;
      case "return":
      case "enter":
      case "s":
        connectSelected("split-right");
        break;
      case "d":
        if (key.shift) {
          // Shift+D -> tailscale down
          statusBanner = "Running `tailscale down`...";
          statusBannerColor = ANSI.fgYellow;
          render();
          const res = tailscaleDown();
          refreshAll(res.ok ? "Tailscale disconnected." : `tailscale down failed: ${res.stderr || res.error}`);
          render();
        } else {
          connectSelected("split-down");
        }
        break;
      case "t":
        connectSelected("tab");
        break;
      case "w":
        connectSelected("workspace");
        break;
      case "a":
        connectSelected("tab", "herdr-remote");
        break;
      case "u":
        if (key.shift) {
          // Shift+U -> tailscale up
          statusBanner = "Running `tailscale up`...";
          statusBannerColor = ANSI.fgYellow;
          render();
          const res = tailscaleUp();
          refreshAll(res.ok ? "Tailscale is up and running!" : `tailscale up: ${res.stderr || res.error}`);
          render();
        } else if (selectedPeer) {
          inputMode = "user";
          inputBuffer = getPeerSshUser(selectedPeer, config);
          render();
        }
        break;
      case "x":
        if (selectedPeer) {
          inputMode = "password";
          inputBuffer = getPeerSshPassword(selectedPeer, config);
          render();
        }
        break;
      case "c": {
        if (key.shift || !selectedPeer) {
          const nextMode = config.sshMode === "ssh" ? "tailscale-ssh" : "ssh";
          config = saveConfig({ sshMode: nextMode });
          statusBanner = `Switched default SSH mode to: ${nextMode}`;
        } else {
          const curPeerMode = getPeerSshMode(selectedPeer, config);
          const nextPeerMode = curPeerMode === "ssh" ? "tailscale-ssh" : "ssh";
          config = setPeerSshMode(selectedPeer, nextPeerMode);
          statusBanner = `Set SSH mode for ${selectedPeer.shortName} to: ${nextPeerMode}`;
        }
        statusBannerColor = ANSI.fgCyan;
        render();
        break;
      }
      case "o": {
        const placements = ["split-right", "split-down", "tab", "workspace"];
        const idx = (placements.indexOf(config.defaultPlacement) + 1) % placements.length;
        config = saveConfig({ defaultPlacement: placements[idx] });
        statusBanner = `Default open target set to: ${config.defaultPlacement}`;
        statusBannerColor = ANSI.fgCyan;
        render();
        break;
      }
      case "v":
        showOffline = !showOffline;
        selectedIndex = 0;
        statusBanner = showOffline ? "Showing all peers (online + offline)" : "Showing online peers only";
        statusBannerColor = ANSI.fgCyan;
        render();
        break;
      case "f":
        if (selectedPeer) {
          config = toggleFavoritePeer(selectedPeer);
          refreshAll(`Toggled favorite for ${selectedPeer.shortName}`);
          render();
        }
        break;
      case "p":
        if (selectedPeer) {
          statusBanner = `Pinging ${selectedPeer.shortName} (${selectedPeer.ipv4})...`;
          statusBannerColor = ANSI.fgYellow;
          render();
          const pingRes = tailscalePing(selectedPeer.ipv4 || selectedPeer.dnsName, 1);
          const firstLine = (pingRes.stdout || pingRes.stderr || "no response").split(/\r?\n/)[0];
          statusBanner = `Ping ${selectedPeer.shortName}: ${firstLine}`;
          statusBannerColor = pingRes.ok ? ANSI.fgGreen : ANSI.fgRed;
          render();
        }
        break;
      case "m":
        if (selectedPeer) {
          const existing = isMachineSaved(selectedPeer);
          if (existing) {
            const rmKey = existing.id || existing.label || existing.ssh_target;
            statusBanner = `Removing Herdr machine "${rmKey}"...`;
            statusBannerColor = ANSI.fgYellow;
            render();
            const rm = removeHerdrMachine(rmKey);
            refreshAll(
              rm.ok
                ? `Removed Herdr machine ${rmKey}`
                : `Failed to remove machine: ${rm.stderr || rm.error}`
            );
          } else {
            const target = formatSshTarget(
              selectedPeer,
              getPeerSshUser(selectedPeer, config)
            );
            const label = `ts:${selectedPeer.shortName}`;
            statusBanner = `Adding ${target} to Herdr machines as "${label}"...`;
            statusBannerColor = ANSI.fgYellow;
            render();
            const add = addHerdrMachine(target, label);
            refreshAll(
              add.ok
                ? `Added ${target} to Herdr machines as "${label}"!`
                : `herdr machine add: ${add.stderr || add.error}`
            );
          }
          render();
        }
        break;
      case "g":
        inputMode = "custom-host";
        inputBuffer = state.lastConnectedTarget || "";
        render();
        break;
      case "r":
        refreshAll("Refreshed Tailscale & Herdr status.");
        render();
        break;
      default:
        if (str === "/") {
          inputMode = "filter";
          inputBuffer = filterText;
          render();
        }
        break;
    }
  });
}
