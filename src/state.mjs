import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const DEFAULT_CONFIG = {
  defaultSshUser: "",
  defaultSshPassword: "",
  sshMode: "ssh", // fallback when a peer does not advertise Tailscale SSH ("ssh" | "tailscale-ssh")
  defaultPlacement: "split-right", // "split-right" | "split-down" | "tab" | "workspace"
  autoSyncMachinesOnStartup: false,
  notifyOnStartup: true,
  hostUsers: {}, // { [peerKeyOrIp]: "ubuntu" }
  hostPasswords: {}, // { [peerKeyOrIp]: "secret" }
  hostSshModes: {}, // { [peerKeyOrIp]: "ssh" | "tailscale-ssh" }
  hostLabels: {}, // { [peerKeyOrIp]: "Prod GPU" }
  favorites: [] // [peerDnsOrIp]
};

const DEFAULT_STATE = {
  lastConnectedTarget: null,
  lastSelectedPeerKey: null,
  syncedMachines: {}, // { [target]: { label, addedAt } }
  lastStatusSummary: null
};

export function getConfigDir() {
  if (process.env.HERDR_PLUGIN_CONFIG_DIR) {
    return process.env.HERDR_PLUGIN_CONFIG_DIR;
  }
  const base =
    process.platform === "win32"
      ? process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming")
      : path.join(os.homedir(), ".config");
  return path.join(base, "herdr", "plugins", "herdr.tailscale");
}

export function getStateDir() {
  if (process.env.HERDR_PLUGIN_STATE_DIR) {
    return process.env.HERDR_PLUGIN_STATE_DIR;
  }
  const base =
    process.platform === "win32"
      ? process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local")
      : path.join(os.homedir(), ".local", "state");
  return path.join(base, "herdr", "plugins", "herdr.tailscale");
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) {
      return structuredClone(fallback);
    }
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    return { ...structuredClone(fallback), ...parsed };
  } catch {
    return structuredClone(fallback);
  }
}

function writeJsonSafe(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmpPath, filePath);
}

export function loadConfig() {
  const filePath = path.join(getConfigDir(), "config.json");
  const cfg = readJsonSafe(filePath, DEFAULT_CONFIG);
  cfg.hostUsers = cfg.hostUsers && typeof cfg.hostUsers === "object" ? cfg.hostUsers : {};
  cfg.hostPasswords =
    cfg.hostPasswords && typeof cfg.hostPasswords === "object" ? cfg.hostPasswords : {};
  cfg.hostSshModes =
    cfg.hostSshModes && typeof cfg.hostSshModes === "object" ? cfg.hostSshModes : {};
  cfg.hostLabels = cfg.hostLabels && typeof cfg.hostLabels === "object" ? cfg.hostLabels : {};
  cfg.favorites = Array.isArray(cfg.favorites) ? cfg.favorites : [];
  return cfg;
}

export function saveConfig(partial) {
  const current = loadConfig();
  const next = { ...current, ...partial };
  const filePath = path.join(getConfigDir(), "config.json");
  writeJsonSafe(filePath, next);
  return next;
}

export function loadState() {
  const filePath = path.join(getStateDir(), "state.json");
  const st = readJsonSafe(filePath, DEFAULT_STATE);
  st.syncedMachines =
    st.syncedMachines && typeof st.syncedMachines === "object" ? st.syncedMachines : {};
  return st;
}

export function saveState(partial) {
  const current = loadState();
  const next = { ...current, ...partial };
  const filePath = path.join(getStateDir(), "state.json");
  writeJsonSafe(filePath, next);
  return next;
}

export function getPeerSshUser(peer, config = loadConfig()) {
  if (!peer) return config.defaultSshUser || "";
  return (
    config.hostUsers[peer.id] ||
    config.hostUsers[peer.dnsName] ||
    config.hostUsers[peer.hostName] ||
    config.hostUsers[peer.shortName] ||
    config.hostUsers[peer.ipv4] ||
    config.defaultSshUser ||
    ""
  );
}

export function setPeerSshUser(peer, user) {
  const config = loadConfig();
  const key = peer.dnsName || peer.hostName || peer.shortName || peer.ipv4 || peer.id;
  if (!key) return config;
  if (user && user.trim()) {
    config.hostUsers[key] = user.trim();
  } else {
    delete config.hostUsers[key];
  }
  return saveConfig({ hostUsers: config.hostUsers });
}

export function getPeerSshPassword(peer, config = loadConfig()) {
  if (!peer) return config.defaultSshPassword || "";
  return (
    config.hostPasswords?.[peer.id] ??
    config.hostPasswords?.[peer.dnsName] ??
    config.hostPasswords?.[peer.hostName] ??
    config.hostPasswords?.[peer.shortName] ??
    config.hostPasswords?.[peer.ipv4] ??
    config.defaultSshPassword ??
    ""
  );
}

export function setPeerSshPassword(peer, password) {
  const config = loadConfig();
  const key = peer.dnsName || peer.hostName || peer.shortName || peer.ipv4 || peer.id;
  if (!key) return config;
  if (password) {
    config.hostPasswords[key] = String(password);
  } else {
    delete config.hostPasswords[key];
    for (const alias of [peer.id, peer.dnsName, peer.hostName, peer.shortName, peer.ipv4]) {
      if (alias) delete config.hostPasswords[alias];
    }
  }
  return saveConfig({ hostPasswords: config.hostPasswords });
}

/**
 * Resolve the SSH mode ("ssh" or "tailscale-ssh") for a specific peer/service.
 * Priority:
 * 1. Explicit per-service override in `config.hostSshModes`
 * 2. If the peer has Tailscale SSH enabled (`peer.sshEnabled === true`), default to `"tailscale-ssh"`
 * 3. Otherwise fallback to `config.sshMode || "ssh"`
 */
export function getPeerSshMode(peer, config = loadConfig()) {
  if (peer) {
    const explicit =
      config.hostSshModes?.[peer.id] ||
      config.hostSshModes?.[peer.dnsName] ||
      config.hostSshModes?.[peer.hostName] ||
      config.hostSshModes?.[peer.shortName] ||
      config.hostSshModes?.[peer.ipv4];
    if (explicit === "ssh" || explicit === "tailscale-ssh") {
      return explicit;
    }
    if (peer.sshEnabled) {
      return "tailscale-ssh";
    }
  }
  return config.sshMode || "ssh";
}

export function setPeerSshMode(peer, mode) {
  const config = loadConfig();
  const key = peer.dnsName || peer.hostName || peer.shortName || peer.ipv4 || peer.id;
  if (!key) return config;
  if (mode === "ssh" || mode === "tailscale-ssh") {
    config.hostSshModes[key] = mode;
  } else {
    delete config.hostSshModes[key];
    for (const alias of [peer.id, peer.dnsName, peer.hostName, peer.shortName, peer.ipv4]) {
      if (alias) delete config.hostSshModes[alias];
    }
  }
  return saveConfig({ hostSshModes: config.hostSshModes });
}

export function toggleFavoritePeer(peer) {
  const config = loadConfig();
  const key = peer.dnsName || peer.hostName || peer.ipv4 || peer.id;
  if (!key) return config;
  const idx = config.favorites.indexOf(key);
  if (idx >= 0) {
    config.favorites.splice(idx, 1);
  } else {
    config.favorites.push(key);
  }
  return saveConfig({ favorites: config.favorites });
}

export function isFavoritePeer(peer, config = loadConfig()) {
  if (!peer) return false;
  const keys = [peer.dnsName, peer.hostName, peer.ipv4, peer.id].filter(Boolean);
  return keys.some((k) => config.favorites.includes(k));
}
