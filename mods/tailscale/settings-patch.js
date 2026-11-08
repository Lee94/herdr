export function patchPortForwardSettings(source) {
  if (source.includes('id: "port-forward"')) return source;
  let patched = source;
  for (const [pattern, replacement] of [
    [/from "herdr";\r?\n/, (match) => `${match}import { PortForwardController } from "./port-forward.js";\n`],
    [/\{\s*id:\s*"machines",\s*title:\s*"Machines",\s*icon:\s*"server"\s*\},/, (match) => `${match}\n  { id: "port-forward", title: "端口转发", icon: "server" },`],
    [/this\.machineNotice\s*=\s*null;/, (match) => `${match}\n    this.portForward = new PortForwardController(this, cx, true);`],
    [/this\.handle\.focus\(\);\r?\n(?:\s*if \(s\.id === "[^"]+"\)[^\r\n]+\r?\n)*\s*if \(s\.id === "machines"\)/, (match) => match.replace('if (s.id === "machines")', 'if (s.id === "port-forward") this.portForward.refresh(cx, true);\n              if (s.id === "machines")')],
    [/: this\.section === "machines"\r?\n\s*\? this\.machines\(t\)/, (match) => `${match}\n                      : this.section === "port-forward"\n                        ? this.portForward.render()`],
  ]) {
    const next = patched.replace(pattern, replacement);
    if (next === patched) throw new Error("无法添加端口转发标签：Herdr Settings 结构已变化。");
    patched = next;
  }
  return patched;
}

export function patchCaddySettings(source) {
  if (source.includes('id: "caddy"')) return source;
  let patched = source;
  for (const [pattern, replacement] of [
    [/from "herdr";\r?\n/, (match) => `${match}import { CaddyController } from "./caddy-panel.js";\n`],
    [/\{\s*id:\s*"machines",\s*title:\s*"Machines",\s*icon:\s*"server"\s*\},(?:\r?\n\s*\{\s*id:\s*"port-forward",\s*title:\s*"端口转发",\s*icon:\s*"server"\s*\},)?/, (match) => `${match}\n  { id: "caddy", title: "Caddy 反代", icon: "shield" },`],
    [/this\.machineNotice\s*=\s*null;/, (match) => `${match}\n    this.caddy = new CaddyController(this, cx, true);`],
    [/this\.handle\.focus\(\);\r?\n(?:\s*if \(s\.id === "[^"]+"\)[^\r\n]+\r?\n)*\s*if \(s\.id === "machines"\)/, (match) => match.replace('if (s.id === "machines")', 'if (s.id === "caddy") this.caddy.refresh(cx, true);\n              if (s.id === "machines")')],
    [/: this\.section === "machines"\r?\n\s*\? this\.machines\(t\)/, (match) => `${match}\n                      : this.section === "caddy"\n                        ? this.caddy.render()`],
  ]) {
    const next = patched.replace(pattern, replacement);
    if (next === patched) throw new Error("无法添加 Caddy 反代标签：Herdr Settings 结构已变化。");
    patched = next;
  }
  return patched;
}
