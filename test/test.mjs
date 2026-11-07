import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import {
  parseTailscaleStatusJson,
  formatSshTarget,
  buildRemoteConnectCommand,
  parseTailscaleUri
} from "../src/tailscale.mjs";
import {
  loadConfig,
  saveConfig,
  getPeerSshUser,
  setPeerSshUser,
  getPeerSshPassword,
  setPeerSshPassword,
  getPeerSshMode,
  setPeerSshMode,
  toggleFavoritePeer,
  isFavoritePeer
} from "../src/state.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

// Isolate test config/state directories
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-tailscale-test-"));
process.env.HERDR_PLUGIN_CONFIG_DIR = path.join(tempDir, "config");
process.env.HERDR_PLUGIN_STATE_DIR = path.join(tempDir, "state");

console.log("Running herdr-tailscale test suite...");

// 1. Validate herdr-plugin.toml manifest structure
{
  const manifestPath = path.join(rootDir, "herdr-plugin.toml");
  assert.ok(fs.existsSync(manifestPath), "herdr-plugin.toml must exist");
  const content = fs.readFileSync(manifestPath, "utf8");
  assert.match(content, /^id\s*=\s*"herdr\.tailscale"/m);
  assert.match(content, /^name\s*=\s*"Tailscale Remote Manager"/m);
  assert.match(content, /^version\s*=\s*"0\.1\.0"/m);
  assert.match(content, /^min_herdr_version\s*=\s*"0\.9\.0"/m);
  assert.match(content, /\[\[panes\]\]/m);
  assert.match(content, /\[\[actions\]\]/m);
  assert.match(content, /\[\[startup\]\]/m);
  assert.match(content, /\[\[link_handlers\]\]/m);
  console.log("✓ herdr-plugin.toml manifest validated");
}

// 2. Validate Tailscale status JSON parsing and sorting
{
  const sampleStatus = {
    Version: "1.104.5",
    BackendState: "Running",
    MagicDNSSuffix: "tail1234.ts.net",
    CurrentTailnet: {
      Name: "dev@example.com",
      MagicDNSSuffix: "tail1234.ts.net",
      MagicDNSEnabled: true
    },
    Self: {
      ID: "n1",
      PublicKey: "nodekey:self",
      HostName: "win-workstation",
      DNSName: "win-workstation.tail1234.ts.net.",
      OS: "windows",
      TailscaleIPs: ["100.101.102.1", "fd7a:115c:a1e0::1"],
      Online: true
    },
    Peer: {
      "nodekey:offline": {
        ID: "n2",
        HostName: "nas-backup",
        DNSName: "nas-backup.tail1234.ts.net.",
        OS: "linux",
        TailscaleIPs: ["100.101.102.50"],
        Online: false,
        Active: false
      },
      "nodekey:gpu": {
        ID: "n3",
        HostName: "gpu-devbox",
        DNSName: "gpu-devbox.tail1234.ts.net.",
        OS: "linux",
        TailscaleIPs: ["100.101.102.10", "fd7a:115c:a1e0::10"],
        Online: true,
        Active: true,
        CurAddr: "203.0.113.10:41641",
        sshHostKeys: ["ssh-ed25519 AAAAC3NzaC..."]
      }
    }
  };

  const parsed = parseTailscaleStatusJson(sampleStatus);
  assert.equal(parsed.connected, true);
  assert.equal(parsed.self.ipv4, "100.101.102.1");
  assert.equal(parsed.self.shortName, "win-workstation");
  assert.equal(parsed.onlinePeersCount, 1);
  assert.equal(parsed.totalPeersCount, 2);
  // Online GPU peer should be sorted first
  assert.equal(parsed.peers[0].shortName, "gpu-devbox");
  assert.equal(parsed.peers[0].sshEnabled, true);
  assert.equal(parsed.peers[1].shortName, "nas-backup");
  console.log("✓ Tailscale status JSON parser & peer sorting validated");
}

// 3. Validate SSH / Tailscale SSH / Herdr Remote command generation
{
  const sshCmd = buildRemoteConnectCommand({
    target: "ubuntu@100.101.102.10",
    mode: "ssh"
  });
  assert.equal(sshCmd, "ssh ubuntu@100.101.102.10");

  const remoteCmd = buildRemoteConnectCommand({
    target: "root@gpu-devbox.tail1234.ts.net",
    mode: "herdr-remote",
    remoteSession: "main",
    herdrBin: "herdr"
  });
  assert.equal(
    remoteCmd,
    "herdr --remote root@gpu-devbox.tail1234.ts.net --session main"
  );

  const uri1 = parseTailscaleUri("ts://ubuntu@100.101.102.10/herdr");
  assert.equal(uri1.target, "ubuntu@100.101.102.10");
  assert.equal(uri1.mode, "herdr-remote");

  const uri2 = parseTailscaleUri("devops@build-node.tail1234.ts.net");
  assert.equal(uri2.target, "devops@build-node.tail1234.ts.net");
  assert.equal(uri2.mode, "ssh");
  console.log("✓ Remote connection command builder & URI parser validated");
}

// 4. Validate state & config persistence
{
  saveConfig({ defaultSshUser: "developer" });
  const cfg = loadConfig();
  assert.equal(cfg.defaultSshUser, "developer");

  const mockPeer = {
    id: "n3",
    shortName: "gpu-devbox",
    hostName: "gpu-devbox",
    dnsName: "gpu-devbox.tail1234.ts.net",
    ipv4: "100.101.102.10"
  };
  assert.equal(getPeerSshUser(mockPeer), "developer");
  setPeerSshUser(mockPeer, "ubuntu");
  assert.equal(getPeerSshUser(mockPeer), "ubuntu");
  assert.equal(
    formatSshTarget(mockPeer, getPeerSshUser(mockPeer)),
    "ubuntu@gpu-devbox.tail1234.ts.net"
  );

  assert.equal(isFavoritePeer(mockPeer), false);
  toggleFavoritePeer(mockPeer);
  assert.equal(isFavoritePeer(mockPeer), true);

  // Per-service SSH mode: services with Tailscale SSH enabled default to "tailscale-ssh"
  const tsSshPeer = { ...mockPeer, sshEnabled: true };
  const stdSshPeer = {
    id: "n2",
    shortName: "nas-backup",
    hostName: "nas-backup",
    dnsName: "nas-backup.tail1234.ts.net",
    ipv4: "100.101.102.50",
    sshEnabled: false
  };
  assert.equal(getPeerSshMode(tsSshPeer), "tailscale-ssh");
  assert.equal(getPeerSshMode(stdSshPeer), "ssh");

  // Override per-service SSH mode explicitly
  setPeerSshMode(tsSshPeer, "ssh");
  assert.equal(getPeerSshMode(tsSshPeer), "ssh");
  setPeerSshMode(stdSshPeer, "tailscale-ssh");
  assert.equal(getPeerSshMode(stdSshPeer), "tailscale-ssh");

  // Per-service & default SSH password persistence + askpass command generation
  saveConfig({ defaultSshPassword: "GlobalPass123" });
  assert.equal(getPeerSshPassword(stdSshPeer), "GlobalPass123");
  setPeerSshPassword(tsSshPeer, "GpuSecret#99");
  assert.equal(getPeerSshPassword(tsSshPeer), "GpuSecret#99");

  const passCmd = buildRemoteConnectCommand({
    target: "ubuntu@100.101.102.10",
    mode: "ssh",
    password: getPeerSshPassword(tsSshPeer)
  });
  assert.ok(passCmd.includes("ts-launch-"), "Password SSH command should use generated askpass launcher");
  console.log("✓ Persistent config, per-service SSH mode (TS-SSH default), & password auth validated");
}

fs.rmSync(tempDir, { recursive: true, force: true });
console.log("All tests passed!");
