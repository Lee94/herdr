export const ROUTES_KEY = "caddy.routes";
export const SETTINGS_KEY = "caddy.settings";
export const DEFAULT_ADMIN_PORT = 2019;

export const TLS_MODES = [
  ["internal", "本地自签 HTTPS"],
  ["auto", "自动证书 (ACME/TS)"],
  ["http", "仅 HTTP"],
];

export function machineConnection(machine) {
  if (!machine) return { mode: "local", target: "" };
  if (!machine.via) return { mode: "ssh", target: machine.target ?? "" };
  const match = /^tailscale ssh ([^\s]+)$/.exec(machine.target ?? "");
  return match ? { mode: "tailscale", target: match[1] } : { mode: "ssh", target: "" };
}

function validPort(value, label) {
  const text = String(value).trim();
  if (!/^\d+$/.test(text) || Number(text) < 1 || Number(text) > 65535) {
    throw new Error(`${label}端口须为 1–65535 的整数。`);
  }
  return Number(text);
}

function splitHostPort(address, label, requirePort = false) {
  let host = address;
  let portPart = null;

  if (address.startsWith("[")) {
    const closeIdx = address.indexOf("]");
    if (closeIdx === -1) throw new Error(`${label}的 IPv6 地址缺少右方括号。`);
    host = address.slice(0, closeIdx + 1);
    const rest = address.slice(closeIdx + 1);
    if (rest.startsWith(":")) portPart = rest.slice(1);
    else if (rest !== "") throw new Error(`${label}格式无效。`);
  } else if (address.startsWith(":")) {
    host = "";
    portPart = address.slice(1);
  } else {
    const firstColon = address.indexOf(":");
    const lastColon = address.lastIndexOf(":");
    if (firstColon !== -1 && firstColon !== lastColon) {
      throw new Error(`${label}如果是 IPv6 地址，请使用方括号包裹（如 [::1]:3000）。`);
    }
    if (lastColon !== -1) {
      host = address.slice(0, lastColon);
      portPart = address.slice(lastColon + 1);
    }
  }

  if (requirePort && (portPart === null || portPart === "")) {
    throw new Error(`${label}须包含端口（例如 127.0.0.1:3000）。`);
  }
  const port = portPart !== null ? validPort(portPart, label) : null;
  if (!host && port === null) {
    throw new Error(`${label}不能为空。`);
  }
  if (host && !/^(?:[a-zA-Z0-9_][a-zA-Z0-9_.-]*|\[[a-fA-F0-9:]+\])$/.test(host)) {
    throw new Error(`${label}主机名格式无效。`);
  }
  return { host, port };
}

export function allocateTunnelPort(remotePort, existingRoutes = [], extraPorts = []) {
  const used = new Set();
  for (const r of existingRoutes) {
    if (r?.tunnelPort) used.add(Number(r.tunnelPort));
  }
  for (const p of extraPorts) {
    if (p) used.add(Number(p));
  }
  let candidate = 18000 + (Number(remotePort || 3000) % 10000);
  if (candidate < 10000 || candidate > 60000) candidate = 18080;
  while (used.has(candidate) && candidate < 65000) {
    candidate++;
  }
  return candidate;
}

export function validateRoute(input) {
  let rawDomain = String(input?.domain ?? "").trim();
  if (!rawDomain) throw new Error("请填写访问域名或监听地址（例如 api.localhost 或 localhost:8443）。");
  if (/[\s{};#"'\r\n\\]/.test(rawDomain)) {
    throw new Error("访问域名不能包含空格或特殊控制字符。");
  }

  let schemePrefix = "";
  if (/^https?:\/\//i.test(rawDomain)) {
    schemePrefix = rawDomain.slice(0, rawDomain.indexOf("://")).toLowerCase();
    rawDomain = rawDomain.slice(rawDomain.indexOf("://") + 3);
  }
  if (rawDomain.endsWith("/")) rawDomain = rawDomain.slice(0, -1);

  const parsedDomain = splitHostPort(rawDomain, "访问域名", false);
  const domain = parsedDomain.port !== null
    ? `${parsedDomain.host}:${parsedDomain.port}`
    : parsedDomain.host;

  let rawUpstream = String(input?.upstream ?? "").trim();
  if (!rawUpstream) throw new Error("请填写上游目标地址或端口（例如 127.0.0.1:3000 或 3000）。");
  if (/[\s{};#"'\r\n\\]/.test(rawUpstream)) {
    throw new Error("上游地址不能包含空格或特殊控制字符。");
  }
  if (/^\d+$/.test(rawUpstream)) {
    const p = validPort(rawUpstream, "上游");
    rawUpstream = `127.0.0.1:${p}`;
  }

  let upstreamScheme = "";
  let upstreamHostPort = rawUpstream;
  if (/^https?:\/\//i.test(rawUpstream)) {
    upstreamScheme = `${rawUpstream.slice(0, rawUpstream.indexOf("://")).toLowerCase()}://`;
    upstreamHostPort = rawUpstream.slice(rawUpstream.indexOf("://") + 3);
  }
  if (upstreamHostPort.endsWith("/")) upstreamHostPort = upstreamHostPort.slice(0, -1);

  const parsedUpstream = splitHostPort(upstreamHostPort, "上游目标地址", true);
  if (!parsedUpstream.host) {
    throw new Error("上游目标地址须包含主机名或 IP（例如 127.0.0.1:3000）。");
  }
  const upstream = `${upstreamScheme}${parsedUpstream.host}:${parsedUpstream.port}`;

  const tlsMode = input?.tlsMode || (schemePrefix === "http" ? "http" : "internal");
  if (!["internal", "auto", "http"].includes(tlsMode)) {
    throw new Error("请选择有效的 HTTPS / 协议模式。");
  }
  if (tlsMode !== "http" && !parsedDomain.host) {
    throw new Error("启用 HTTPS 时需要指定域名或主机名（如 localhost:8443），不能仅填端口号。");
  }

  const machine = String(input?.machine ?? "").trim();
  let mode = "local";
  let target = "";
  let tunnelPort = null;

  if (machine) {
    target = String(input?.target ?? "").trim();
    if (!/^(?:[a-zA-Z0-9_][a-zA-Z0-9_.-]*@)?(?:[a-zA-Z0-9_][a-zA-Z0-9_.-]*|\[[a-fA-F0-9:]+\])$/.test(target)) {
      throw new Error("此远端机器的连接配置不支持 SSH 隧道反代。");
    }
    mode = input?.mode === "tailscale" ? "tailscale" : "ssh";
    tunnelPort = input?.tunnelPort
      ? validPort(input.tunnelPort, "本地隧道")
      : allocateTunnelPort(parsedUpstream.port, input?.existingRoutes ?? []);
  }

  const note = String(input?.note ?? "").trim();
  return {
    domain,
    upstream,
    upstreamScheme,
    remoteHost: parsedUpstream.host,
    remotePort: parsedUpstream.port,
    machine,
    mode,
    target,
    tunnelPort,
    tlsMode,
    enabled: input?.enabled !== false,
    insecureUpstream: Boolean(input?.insecureUpstream),
    note,
  };
}

export function effectiveUpstream(route) {
  if (route.machine && route.tunnelPort) {
    const scheme = /^https:\/\//i.test(route.upstream) ? "https://" : "";
    return `${scheme}127.0.0.1:${route.tunnelPort}`;
  }
  return route.upstream;
}

export function formatSiteAddress(route) {
  const clean = String(route.domain ?? "").replace(/^https?:\/\//i, "");
  if (route.tlsMode === "http") {
    return `http://${clean}`;
  }
  return clean;
}

export function routeUrl(route) {
  const clean = String(route.domain ?? "").replace(/^https?:\/\//i, "");
  const hostPart = clean.startsWith(":") ? `localhost${clean}` : clean;
  const proto = route.tlsMode === "http" ? "http" : "https";
  return `${proto}://${hostPart}`;
}

export function buildCaddyfile(routes, options = {}) {
  const adminPort = validPort(options.adminPort ?? DEFAULT_ADMIN_PORT, "管理");
  const lines = [
    "# Auto-generated by herdr caddy mod",
    "{",
    `  admin 127.0.0.1:${adminPort}`,
    "}",
    "",
  ];

  const activeRoutes = (Array.isArray(routes) ? routes : []).filter((r) => r && r.enabled !== false);
  for (const raw of activeRoutes) {
    const route = validateRoute(raw);
    const siteAddr = formatSiteAddress(route);
    const targetUpstream = effectiveUpstream(route);
    lines.push(`${siteAddr} {`);
    if (route.tlsMode === "internal") {
      lines.push("  tls internal");
    }
    if (route.insecureUpstream && /^https:\/\//i.test(targetUpstream)) {
      lines.push(`  reverse_proxy ${targetUpstream} {`);
      lines.push("    transport http {");
      lines.push("      tls_insecure_skip_verify");
      lines.push("    }");
      lines.push("  }");
    } else {
      lines.push(`  reverse_proxy ${targetUpstream}`);
    }
    lines.push("}");
    lines.push("");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

export function tunnelCommand(route) {
  const options = [
    "-N", "-T",
    "-o", "ExitOnForwardFailure=yes",
    "-o", "PermitLocalCommand=yes",
    "-o", "LocalCommand=echo HERDR_CADDY_TUNNEL_READY",
    "-o", "ServerAliveInterval=30",
    "-o", "ServerAliveCountMax=3",
    "-o", "ConnectTimeout=10",
    "-o", "ControlMaster=no",
    "-o", "ControlPath=none",
    "-L", `127.0.0.1:${route.tunnelPort}:${route.remoteHost}:${route.remotePort}`,
  ];
  return route.mode === "tailscale"
    ? ["tailscale", "ssh", route.target, ...options]
    : ["ssh", ...options, route.target];
}

export function tunnelStartArgs(route) {
  return [
    "run", "--bg", "--json", "--no-parent", "--no-notify",
    "--name", `ct-${route.id}`, "--label", "mod=caddy-tunnel",
    "--", ...tunnelCommand(route),
  ];
}

export function tunnelReady(text) {
  return /(?:^|\n)HERDR_CADDY_TUNNEL_READY\r?(?:\n|$)/.test(String(text ?? ""));
}

export function resolvePlatformArch(platform = "linux", arch = "x64") {
  const p = String(platform).toLowerCase();
  const a = String(arch).toLowerCase();
  const os = p === "windows" || p === "win32"
    ? "windows"
    : p === "macos" || p === "darwin"
      ? "darwin"
      : "linux";
  const cpu = a === "arm64" || a === "aarch64" ? "arm64" : "amd64";
  return { os, arch: cpu };
}

export function caddyPaths(appHomeDir, platform = "linux") {
  const base = String(appHomeDir || "").replace(/[\\/]+$/, "");
  const isWin = platform === "windows" || platform === "win32";
  const binDir = `${base}/bin`;
  const binPath = `${binDir}/${isWin ? "caddy.exe" : "caddy"}`;
  const dataDir = `${base}/data`;
  const caddyfilePath = `${dataDir}/Caddyfile`;
  return { binDir, binPath, dataDir, caddyfilePath };
}

export function caddyDownloadUrl(platform = "linux", arch = "x64") {
  const { os, arch: cpu } = resolvePlatformArch(platform, arch);
  return `https://caddyserver.com/api/download?os=${os}&arch=${cpu}`;
}

export function downloadCaddyCommand(appHomeDir, platform = "linux", arch = "x64") {
  const { binDir, binPath, dataDir } = caddyPaths(appHomeDir, platform);
  const url = caddyDownloadUrl(platform, arch);
  const isWin = platform === "windows" || platform === "win32";

  if (isWin) {
    const winBinDir = binDir.replace(/\//g, "\\");
    const winDataDir = dataDir.replace(/\//g, "\\");
    const winBinPath = binPath.replace(/\//g, "\\");
    const winTmpPath = `${winBinPath}.tmp`;
    const psScript = [
      "$ErrorActionPreference = 'Stop'",
      `New-Item -ItemType Directory -Force -Path '${winBinDir.replace(/'/g, "''")}' | Out-Null`,
      `New-Item -ItemType Directory -Force -Path '${winDataDir.replace(/'/g, "''")}' | Out-Null`,
      `$tmp = '${winTmpPath.replace(/'/g, "''")}'`,
      `$dst = '${winBinPath.replace(/'/g, "''")}'`,
      `$url = '${url}'`,
      "if (Get-Command curl.exe -ErrorAction SilentlyContinue) {",
      "  & curl.exe -fSL --retry 2 -o $tmp $url",
      "  if ($LASTEXITCODE -ne 0) { throw 'curl.exe 下载 Caddy 失败' }",
      "} else {",
      "  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 -bor [Net.SecurityProtocolType]::Tls13",
      "  Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $tmp",
      "}",
      "& $tmp version | Out-Null",
      "if ($LASTEXITCODE -ne 0) { throw '下载的 Caddy 二进制文件校验失败' }",
      "Move-Item -Force -LiteralPath $tmp -Destination $dst",
      "& $dst version",
    ].join("; ");

    return {
      command: "powershell.exe",
      args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", psScript],
      binPath,
      url,
    };
  }

  const shScript = [
    'export PATH="/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:$HOME/.local/bin:$PATH"',
    'mkdir -p "$1" "$4"',
    'if command -v curl >/dev/null 2>&1; then',
    '  curl -fSL --retry 2 -o "$2.tmp" "$3"',
    'elif [ -x /usr/bin/curl ]; then',
    '  /usr/bin/curl -fSL --retry 2 -o "$2.tmp" "$3"',
    'elif [ -x /opt/homebrew/bin/curl ]; then',
    '  /opt/homebrew/bin/curl -fSL --retry 2 -o "$2.tmp" "$3"',
    'elif [ -x /usr/local/bin/curl ]; then',
    '  /usr/local/bin/curl -fSL --retry 2 -o "$2.tmp" "$3"',
    'elif command -v wget >/dev/null 2>&1; then',
    '  wget -qO "$2.tmp" "$3"',
    'elif [ -x /usr/bin/wget ]; then',
    '  /usr/bin/wget -qO "$2.tmp" "$3"',
    'elif command -v python3 >/dev/null 2>&1; then',
    '  python3 -c "import urllib.request, sys; urllib.request.urlretrieve(sys.argv[1], sys.argv[2])" "$3" "$2.tmp"',
    'elif [ -x /usr/bin/python3 ]; then',
    '  /usr/bin/python3 -c "import urllib.request, sys; urllib.request.urlretrieve(sys.argv[1], sys.argv[2])" "$3" "$2.tmp"',
    'elif [ -x /opt/homebrew/bin/python3 ]; then',
    '  /opt/homebrew/bin/python3 -c "import urllib.request, sys; urllib.request.urlretrieve(sys.argv[1], sys.argv[2])" "$3" "$2.tmp"',
    'elif command -v python >/dev/null 2>&1; then',
    '  python -c "import urllib.request, sys; urllib.request.urlretrieve(sys.argv[1], sys.argv[2])" "$3" "$2.tmp"',
    'elif command -v node >/dev/null 2>&1; then',
    '  node -e \'const [u, d] = [process.argv[1], process.argv[2]]; fetch(u).then(r => { if (!r.ok) throw new Error("HTTP " + r.status); return r.arrayBuffer(); }).then(b => import("fs").then(fs => fs.promises.writeFile(d, Buffer.from(b))))\' "$3" "$2.tmp"',
    'elif [ -x /opt/homebrew/bin/node ]; then',
    '  /opt/homebrew/bin/node -e \'const [u, d] = [process.argv[1], process.argv[2]]; fetch(u).then(r => { if (!r.ok) throw new Error("HTTP " + r.status); return r.arrayBuffer(); }).then(b => import("fs").then(fs => fs.promises.writeFile(d, Buffer.from(b))))\' "$3" "$2.tmp"',
    'elif [ -x /usr/local/bin/node ]; then',
    '  /usr/local/bin/node -e \'const [u, d] = [process.argv[1], process.argv[2]]; fetch(u).then(r => { if (!r.ok) throw new Error("HTTP " + r.status); return r.arrayBuffer(); }).then(b => import("fs").then(fs => fs.promises.writeFile(d, Buffer.from(b))))\' "$3" "$2.tmp"',
    'elif command -v powershell.exe >/dev/null 2>&1; then',
    '  powershell.exe -NoProfile -NonInteractive -Command "Invoke-WebRequest -UseBasicParsing -Uri \'$3\' -OutFile \'$2.tmp\'"',
    'else',
    '  echo "未找到可用下载工具（已尝试 curl、wget、python3、python、node），请安装 curl 或手动下载 Caddy 到 $2" >&2; exit 1',
    'fi',
    'chmod 755 "$2.tmp"',
    '"$2.tmp" version >/dev/null',
    'mv -f "$2.tmp" "$2"',
    '"$2" version',
  ].join(" && ");

  return {
    command: "sh",
    args: ["-c", shScript, "_", binDir, binPath, url, dataDir],
    binPath,
    url,
  };
}

export function startServerArgs(binPath, caddyfilePath) {
  return [
    "run", "--bg", "--json", "--no-parent", "--no-notify",
    "--name", "caddy-server", "--label", "mod=caddy",
    "--", binPath, "run", "--config", caddyfilePath, "--adapter", "caddyfile",
  ];
}

export function reloadServerArgs(caddyfilePath, adminPort = DEFAULT_ADMIN_PORT) {
  return [
    "reload",
    "--config", caddyfilePath,
    "--adapter", "caddyfile",
    "--address", `127.0.0.1:${validPort(adminPort, "管理")}`,
  ];
}

export function parseCaddyVersion(output) {
  const firstLine = String(output ?? "").trim().split(/\r?\n/)[0] ?? "";
  const match = /(v?\d+\.\d+\.\d+(?:-[a-zA-Z0-9.]+)?)/.exec(firstLine);
  return match ? (match[1].startsWith("v") ? match[1] : `v${match[1]}`) : firstLine.trim();
}

export function serverReady(text) {
  return /serving initial configuration|autosaved config|caddy\.HomeDir/i.test(String(text ?? ""));
}
