#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { patchPortForwardSettings, patchCaddySettings } from "./mods/tailscale/settings-patch.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appHome = process.env.HERDR_APP_HOME || path.join(os.homedir(), ".config", "herdr-app");
const srcModDir = path.join(__dirname, "mods", "tailscale");
const retiredSyncDir = path.join(appHome, "mods", "tailscale-sync");
const settingsDir = path.join(appHome, "frame", "settings");
const skipNames = new Set(["gpui-kit.d.ts"]);
const shippedLayouts = new Set(["main.json", "terminals.json", "win98.json"]);

function copyFile(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}

function copyTree(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    if (skipNames.has(ent.name)) continue;
    const from = path.join(src, ent.name);
    const to = path.join(dst, ent.name);
    if (ent.isDirectory()) copyTree(from, to);
    else if (ent.isFile()) copyFile(from, to);
  }
}

function installModsAndLayouts() {
  const modsRoot = path.join(__dirname, "mods");
  for (const ent of fs.readdirSync(modsRoot, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const dst = path.join(appHome, "mods", ent.name);
    copyTree(path.join(modsRoot, ent.name), dst);
    console.log(`✓ Installed mod ${ent.name} to ${dst}`);
  }

  const layoutsRoot = path.join(__dirname, "layouts");
  if (!fs.existsSync(layoutsRoot)) return;
  for (const ent of fs.readdirSync(layoutsRoot, { withFileTypes: true })) {
    if (!ent.isFile() || !ent.name.endsWith(".json")) continue;
    if (shippedLayouts.has(ent.name)) {
      console.log(`· skipped shipped layout ${ent.name}`);
      continue;
    }
    const dst = path.join(appHome, "layouts", ent.name);
    copyFile(path.join(layoutsRoot, ent.name), dst);
    console.log(`✓ Installed layout ${ent.name} to ${dst}`);
  }
}

function retargetSyncWindow() {
  const windowsPath = path.join(appHome, "windows.json");
  if (!fs.existsSync(windowsPath)) return;
  let data;
  try {
    data = JSON.parse(fs.readFileSync(windowsPath, "utf8"));
  } catch {
    return;
  }
  const kept = data.kept;
  if (!kept || typeof kept !== "object") return;
  let changed = false;
  for (const layout of Object.values(kept)) {
    if (!layout || typeof layout !== "object") continue;
    for (const [key, spec] of Object.entries(layout)) {
      if (!spec || spec.mod !== "tailscale-sync") continue;
      layout[key] = {
        ...spec,
        mod: "tailscale",
        props: { ...(spec.props ?? {}), sync: true },
        kind: "window",
        frame: spec.frame ?? "none",
        key: spec.key ?? key,
        keep: true,
      };
      changed = true;
    }
  }
  if (changed) fs.writeFileSync(windowsPath, `${JSON.stringify(data, null, 2)}\n`);
}

export function installToHerdrApp() {
  installModsAndLayouts();
  fs.rmSync(retiredSyncDir, { recursive: true, force: true });
  retargetSyncWindow();

  if (fs.existsSync(settingsDir)) {
    copyFile(path.join(srcModDir, "tailscale.svg"), path.join(settingsDir, "tailscale.svg"));
    copyFile(path.join(srcModDir, "panel.js"), path.join(settingsDir, "panel.js"));
    const forwardModDir = path.join(__dirname, "mods", "port-forward");
    copyFile(path.join(forwardModDir, "panel.js"), path.join(settingsDir, "port-forward.js"));
    copyFile(path.join(forwardModDir, "forward.js"), path.join(settingsDir, "forward.js"));
    const caddyModDir = path.join(__dirname, "mods", "caddy");
    copyFile(path.join(caddyModDir, "panel.js"), path.join(settingsDir, "caddy-panel.js"));
    copyFile(path.join(caddyModDir, "caddy.js"), path.join(settingsDir, "caddy.js"));

    const settingsMainPath = path.join(settingsDir, "main.js");
    if (fs.existsSync(settingsMainPath)) {
      let src = fs.readFileSync(settingsMainPath, "utf8");
      if (!src.includes('id: "tailscale"')) {
        src = src.replace(
          /from "herdr";\r?\n/,
          (m) => `${m}import { TailscaleController } from "./panel.js";\n`,
        );
        src = src.replace(
          /\{\s*id:\s*"machines",\s*title:\s*"Machines",\s*icon:\s*"server"\s*\},/,
          `{ id: "machines", title: "Machines", icon: "server" },\n  { id: "tailscale", title: "Tailscale", icon: "tailscale" },`,
        );
        src = src.replace(
          /this\.machineNotice\s*=\s*null;/,
          `this.machineNotice = null;\n    this.ts = new TailscaleController(this, cx);`,
        );
        src = src.replace(
          /if \(this\.section === "machines"\) await this\.loadMachines\(\);/,
          `if (this.section === "machines") await this.loadMachines();\n      if (this.section === "tailscale") await Promise.all([this.ts.refresh(), this.loadMachines()]);`,
        );
        src = src.replace(
          /if \(s\.id === "machines"\) cx\.spawn\(async \(cx\) => \{ await this\.loadMachines\(\); cx\.notify\(\); \}\);/,
          `if (s.id === "machines") cx.spawn(async (cx) => { await this.loadMachines(); cx.notify(); });\n              if (s.id === "tailscale") cx.spawn(async (cx) => { await Promise.all([this.ts.refresh(), this.loadMachines()]); cx.notify(); });`,
        );
        src = src.replace(
          /: this\.section === "machines"\r?\n\s*\? this\.machines\(t\)/,
          (m) => `${m}\n                      : this.section === "tailscale"\n                        ? this.ts.render(t, cx)`,
        );
        fs.writeFileSync(settingsMainPath, src, "utf8");
      }
      let patched = patchPortForwardSettings(src);
      patched = patchCaddySettings(patched);
      if (patched !== src) fs.writeFileSync(settingsMainPath, patched, "utf8");
      console.log(`✓ Patched Settings with Tailscale, port forwarding, and Caddy tabs at ${settingsMainPath}`);
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  installToHerdrApp();
}
