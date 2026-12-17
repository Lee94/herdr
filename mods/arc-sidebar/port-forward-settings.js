// Herdr regenerates the Settings entry point at startup. Only edit known sections.
export function patchSettings(source) {
  const edits = [
    ['const SECTIONS = [', 'import { PortForwardController } from "./port-forward-panel.js";\n\nconst SECTIONS = ['],
    ['{ id: "machines", title: "Machines", icon: "server" },', '{ id: "machines", title: "Machines", icon: "server" },\n  { id: "port-forward", title: "端口转发", icon: "server" },'],
    ['this.machineList = null;', 'this.portForward = new PortForwardController(cx, () => this.section === "port-forward");\n    this.machineList = null;'],
    ['if (s.id === "machines")', 'if (s.id === "port-forward") this.portForward.refresh(cx, true);\n              if (s.id === "machines")'],
    [': this.section === "machines"', ': this.section === "port-forward"\n                        ? this.portForward.render()\n                      : this.section === "machines"'],
  ];
  for (const [anchor, replacement] of edits) {
    if (source.includes(replacement)) continue;
    if (!source.includes(anchor)) throw new Error("Herdr Settings 结构已变化，无法添加端口转发设置页。");
    source = source.replace(anchor, replacement);
  }
  return source;
}

export async function installForwardSettings(home, read, write) {
  const frame = home + "/frame/settings/";
  const mod = home + "/mods/port-forward/";
  const main = await read(frame + "main.js");
  if (!main) return; // Herdr creates its bundled files on first launch.
  const patched = patchSettings(main);
  for (const [src, dest] of [["forward.js", "port-forward-logic.js"], ["panel.js", "port-forward-panel.js"]]) {
    const source = await read(mod + src);
    if (source == null) throw new Error("缺少端口转发文件 " + src);
    const content = src === "panel.js" ? source.replace('"./forward.js"', '"./port-forward-logic.js"') : source;
    const existing = await read(frame + dest);
    if (content !== existing) await write(frame + dest, content, existing);
  }
  if (patched !== main) await write(frame + "main.js", patched, main);
}
