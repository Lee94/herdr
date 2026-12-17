#!/usr/bin/env node
// Copies every mod under mods/ and every user layout under layouts/ into the Herdr app home.
import fs from "node:fs";
import { installForwardSettings } from "./mods/arc-sidebar/port-forward-settings.js";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appHome = process.env.HERDR_APP_HOME || path.join(os.homedir(), ".config", "herdr-app");
const skipNames = new Set(["gpui-kit.d.ts", ".DS_Store"]);
const shippedLayouts = new Set(["main.json", "terminals.json", "win98.json"]);
const shippedThemes = new Set(["atom-one-dark.json", "win98.json"]);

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

const modsRoot = path.join(__dirname, "mods");
for (const ent of fs.readdirSync(modsRoot, { withFileTypes: true })) {
  if (!ent.isDirectory()) continue;
  const dst = path.join(appHome, "mods", ent.name);
  copyTree(path.join(modsRoot, ent.name), dst);
  console.log(`✓ Installed mod ${ent.name} to ${dst}`);
}

const layoutsRoot = path.join(__dirname, "layouts");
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

const themesRoot = path.join(__dirname, "themes");
if (fs.existsSync(themesRoot)) {
  for (const ent of fs.readdirSync(themesRoot, { withFileTypes: true })) {
    if (!ent.isFile() || !ent.name.endsWith(".json")) continue;
    if (shippedThemes.has(ent.name)) {
      console.log(`· skipped shipped theme ${ent.name}`);
      continue;
    }
    const dst = path.join(appHome, "themes", ent.name);
    copyFile(path.join(themesRoot, ent.name), dst);
    console.log(`✓ Installed theme ${ent.name} to ${dst}`);
  }
}

await installForwardSettings(appHome,
  (file) => fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null,
  (file, content) => fs.writeFileSync(file, content, "utf8"),
);
