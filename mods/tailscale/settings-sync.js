import { appHome, openOverlay, readTextFile, writeTextFile } from "herdr";

const SYNC_KEY = "tailscale-settings-sync";

/** Copy this mod's panel into Herdr's settings frame and add the Tailscale section.
 *  Herdr rewrites frame/ on every start, so this has to run again after launch. */
export async function ensureSettingsPatched(cx) {
  const home = appHome();
  const settingsDir = `${home}/frame/settings`;
  const modDir = `${home}/mods/tailscale`;

  const [panelSrc, iconSrc] = await Promise.all([
    readTextFile(`${modDir}/panel.js`),
    readTextFile(`${modDir}/tailscale.svg`),
  ]);
  if (!panelSrc || !iconSrc) return false;

  const existingPanel = await readTextFile(`${settingsDir}/panel.js`);
  if (existingPanel !== panelSrc) {
    await writeTextFile(`${settingsDir}/panel.js`, panelSrc, existingPanel).catch(() => null);
  }

  const existingIcon = await readTextFile(`${settingsDir}/tailscale.svg`);
  if (existingIcon !== iconSrc) {
    await writeTextFile(`${settingsDir}/tailscale.svg`, iconSrc, existingIcon).catch(() => null);
  }

  const mainPath = `${settingsDir}/main.js`;
  const rawMain = await readTextFile(mainPath);
  if (!rawMain || rawMain.includes('id: "tailscale"')) return false;

  if (cx?.sleep) await cx.sleep(50);

  let patched = rawMain;
  patched = patched.replace(
    /from "herdr";\r?\n/,
    (m) => `${m}import { TailscaleController } from "./panel.js";\n`,
  );
  patched = patched.replace(
    /\{\s*id:\s*"machines",\s*title:\s*"Machines",\s*icon:\s*"server"\s*\},/,
    `{ id: "machines", title: "Machines", icon: "server" },\n  { id: "tailscale", title: "Tailscale", icon: "tailscale" },`,
  );
  patched = patched.replace(
    /this\.machineNotice\s*=\s*null;/,
    `this.machineNotice = null;\n    this.ts = new TailscaleController(this, cx);`,
  );
  patched = patched.replace(
    /if \(this\.section === "machines"\) await this\.loadMachines\(\);/,
    `if (this.section === "machines") await this.loadMachines();\n      if (this.section === "tailscale") await Promise.all([this.ts.refresh(), this.loadMachines()]);`,
  );
  patched = patched.replace(
    /if \(s\.id === "machines"\) cx\.spawn\(async \(cx\) => \{ await this\.loadMachines\(\); cx\.notify\(\); \}\);/,
    `if (s.id === "machines") cx.spawn(async (cx) => { await this.loadMachines(); cx.notify(); });\n              if (s.id === "tailscale") cx.spawn(async (cx) => { await Promise.all([this.ts.refresh(), this.loadMachines()]); cx.notify(); });`,
  );
  patched = patched.replace(
    /: this\.section === "machines"\r?\n\s*\? this\.machines\(t\)/,
    (m) => `${m}\n                      : this.section === "tailscale"\n                        ? this.ts.render(t, cx)`,
  );

  if (patched !== rawMain) {
    await writeTextFile(mainPath, patched, rawMain).catch(() => null);
    return true;
  }
  return false;
}

/** A kept, empty window so the settings patch runs on the next start. */
export function openSettingsSync() {
  openOverlay({
    mod: "tailscale",
    props: { sync: true },
    kind: "window",
    frame: "none",
    key: SYNC_KEY,
    keep: true,
    at: { x: 0, y: 0 },
  });
}
