import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { buildRemoteConnectCommand } from "./tailscale.mjs";

export const PLUGIN_ID = "herdr.tailscale";

/**
 * Resolve the active `herdr` binary path, prioritizing `HERDR_BIN_PATH`.
 */
export function resolveHerdrBin() {
  if (process.env.HERDR_BIN_PATH && fs.existsSync(process.env.HERDR_BIN_PATH)) {
    return process.env.HERDR_BIN_PATH;
  }

  if (process.platform === "win32") {
    const home = os.homedir();
    const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    const candidates = [
      path.join(home, ".herdr", "packages", "standalone", "current", "herdr.exe"),
      path.join(localAppData, "Programs", "Herdr", "bin", "herdr.exe"),
      path.join(localAppData, "Programs", "herdr-core", "herdr-core.exe")
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
    return "herdr.exe";
  }

  const unixCandidates = [
    path.join(os.homedir(), ".local", "bin", "herdr"),
    path.join(os.homedir(), ".herdr", "packages", "standalone", "current", "herdr"),
    "/usr/local/bin/herdr"
  ];
  for (const candidate of unixCandidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return "herdr";
}

/**
 * Parse `HERDR_PLUGIN_CONTEXT_JSON` and fallback environment variables injected by Herdr.
 */
export function getPluginContext() {
  let ctx = {};
  if (process.env.HERDR_PLUGIN_CONTEXT_JSON) {
    try {
      ctx = JSON.parse(process.env.HERDR_PLUGIN_CONTEXT_JSON);
    } catch {
      ctx = {};
    }
  }

  return {
    inHerdr:
      process.env.HERDR_ENV === "1" ||
      Boolean(process.env.HERDR_SOCKET_PATH) ||
      Boolean(process.env.HERDR_PLUGIN_CONTEXT_JSON),
    workspaceId: ctx.workspace_id || process.env.HERDR_WORKSPACE_ID || null,
    workspaceLabel: ctx.workspace_label || null,
    workspaceCwd: ctx.workspace_cwd || null,
    tabId: ctx.tab_id || process.env.HERDR_TAB_ID || null,
    tabLabel: ctx.tab_label || null,
    focusedPaneId: ctx.focused_pane_id || process.env.HERDR_PANE_ID || null,
    focusedPaneCwd: ctx.focused_pane_cwd || process.cwd(),
    selectedText: ctx.selected_text || null,
    clickedUrl: ctx.clicked_url || process.env.HERDR_PLUGIN_CLICKED_URL || null,
    linkHandlerId: ctx.link_handler_id || process.env.HERDR_PLUGIN_LINK_HANDLER_ID || null,
    actionId: process.env.HERDR_PLUGIN_ACTION_ID || null,
    entrypointId: process.env.HERDR_PLUGIN_ENTRYPOINT_ID || null,
    event: process.env.HERDR_PLUGIN_EVENT || null
  };
}

/**
 * Execute a `herdr` CLI command and parse any JSON output.
 */
export function runHerdr(args, options = {}) {
  const bin = resolveHerdrBin();
  const res = spawnSync(bin, args, {
    encoding: "utf8",
    timeout: options.timeoutMs ?? 20000,
    windowsHide: true
  });

  const stdout = (res.stdout || "").trim();
  const stderr = (res.stderr || "").trim();
  let json = null;
  if (stdout.startsWith("{") || stdout.startsWith("[")) {
    try {
      json = JSON.parse(stdout);
    } catch {
      json = null;
    }
  }

  return {
    ok: res.status === 0 && !res.error,
    status: res.status,
    stdout,
    stderr,
    json,
    error: res.error ? res.error.message : null,
    bin
  };
}

/**
 * Show a toast notification in Herdr.
 */
export function notifyHerdr(title, body = "", options = {}) {
  const args = ["notification", "show", title];
  if (body) {
    args.push("--body", body);
  }
  if (options.position) {
    args.push("--position", options.position);
  }
  if (options.sound) {
    args.push("--sound", options.sound);
  }
  return runHerdr(args);
}

/**
 * Open a plugin-owned pane (e.g., `dashboard` popup or `peers` split).
 */
export function openPluginPane(entrypoint = "dashboard", options = {}) {
  const ctx = getPluginContext();
  const args = [
    "plugin",
    "pane",
    "open",
    "--plugin",
    PLUGIN_ID,
    "--entrypoint",
    entrypoint
  ];

  if (options.placement && ["overlay", "split", "tab", "zoomed"].includes(options.placement)) {
    args.push("--placement", options.placement);
  }
  if (options.placement === "split" && (options.targetPane || ctx.focusedPaneId)) {
    args.push("--target-pane", options.targetPane || ctx.focusedPaneId);
    if (options.direction) {
      args.push("--direction", options.direction);
    }
  }
  if (options.focus !== false) {
    args.push("--focus");
  }
  return runHerdr(args);
}

/**
 * List saved SSH machines in Herdr (`herdr machine list --json`).
 */
export function listHerdrMachines() {
  const res = runHerdr(["machine", "list", "--json"]);
  if (!res.ok) {
    return { ok: false, machines: [], error: res.stderr || res.error };
  }
  const raw = res.json?.result?.machines || res.json?.machines || res.json || [];
  return {
    ok: true,
    machines: Array.isArray(raw) ? raw : []
  };
}

/**
 * Check status of saved Herdr machines (`herdr machine status [label] --json`).
 */
export function getHerdrMachineStatus(labelOrId = "") {
  const args = ["machine", "status"];
  if (labelOrId) args.push(labelOrId);
  args.push("--json");
  const res = runHerdr(args, { timeoutMs: 25000 });
  return {
    ok: res.ok,
    data: res.json?.result || res.json || null,
    stdout: res.stdout,
    stderr: res.stderr
  };
}

/**
 * Add a Tailscale host as a saved Herdr SSH machine (`herdr machine add <target> --label <label>`).
 */
export function addHerdrMachine(sshTarget, label = "", remoteSession = "default") {
  const args = ["machine", "add"];
  if (label) {
    args.push("--label", label);
  }
  if (remoteSession) {
    args.push("--remote-session", remoteSession);
  }
  args.push(sshTarget);
  return runHerdr(args, { timeoutMs: 35000 });
}

/**
 * Remove a saved Herdr SSH machine (`herdr machine remove <label-or-id>`).
 */
export function removeHerdrMachine(labelOrId) {
  return runHerdr(["machine", "remove", labelOrId]);
}

/**
 * Open a new Herdr terminal surface (split pane, tab, or workspace) and launch a remote Tailscale connection inside it.
 */
export function openRemoteHostInHerdr({
  target,
  label = "",
  placement = "split-right", // "split-right" | "split-down" | "tab" | "workspace"
  mode = "ssh", // "ssh" | "tailscale-ssh" | "herdr-remote"
  password = "",
  remoteCommand = "",
  remoteSession = "",
  focus = true
}) {
  const ctx = getPluginContext();
  const herdrBin = resolveHerdrBin();
  const connectCmd = buildRemoteConnectCommand({
    target,
    mode,
    password,
    remoteCommand,
    remoteSession,
    herdrBin
  });
  const displayLabel = label || `ts:${target}`;

  let targetPaneId = null;

  if (placement === "workspace") {
    const wsRes = runHerdr([
      "workspace",
      "create",
      "--label",
      displayLabel,
      focus ? "--focus" : "--no-focus"
    ]);
    if (!wsRes.ok) {
      return { ok: false, error: wsRes.stderr || wsRes.error || "Failed to create workspace" };
    }
    targetPaneId =
      wsRes.json?.result?.root_pane?.pane_id ||
      wsRes.json?.result?.root_pane ||
      wsRes.json?.root_pane?.pane_id ||
      null;
  } else if (placement === "tab") {
    const tabArgs = ["tab", "create", "--label", displayLabel];
    if (ctx.workspaceId) {
      tabArgs.push("--workspace", ctx.workspaceId);
    }
    tabArgs.push(focus ? "--focus" : "--no-focus");
    const tabRes = runHerdr(tabArgs);
    if (!tabRes.ok) {
      return { ok: false, error: tabRes.stderr || tabRes.error || "Failed to create tab" };
    }
    targetPaneId =
      tabRes.json?.result?.root_pane?.pane_id ||
      tabRes.json?.result?.root_pane ||
      tabRes.json?.root_pane?.pane_id ||
      null;
  } else {
    const direction = placement === "split-down" ? "down" : "right";
    const splitArgs = ["pane", "split", "--direction", direction];
    if (ctx.focusedPaneId) {
      splitArgs.push("--pane", ctx.focusedPaneId);
    } else {
      splitArgs.push("--current");
    }
    splitArgs.push(focus ? "--focus" : "--no-focus");
    let splitRes = runHerdr(splitArgs);
    if (!splitRes.ok && ctx.focusedPaneId) {
      // Fallback without explicit --pane if caller was a popup pane that just closed
      splitRes = runHerdr([
        "pane",
        "split",
        "--direction",
        direction,
        focus ? "--focus" : "--no-focus"
      ]);
    }
    if (!splitRes.ok) {
      return { ok: false, error: splitRes.stderr || splitRes.error || "Failed to split pane" };
    }
    targetPaneId =
      splitRes.json?.result?.pane?.pane_id ||
      splitRes.json?.result?.pane ||
      splitRes.json?.pane?.pane_id ||
      null;
  }

  if (!targetPaneId) {
    return {
      ok: false,
      error: "Created surface in Herdr, but could not determine target pane ID"
    };
  }

  // Set pane title for easy identification in Herdr
  runHerdr(["pane", "rename", targetPaneId, displayLabel]);

  // Run the SSH / Tailscale SSH / Herdr Remote command in the newly created pane
  const runRes = runHerdr(["pane", "run", targetPaneId, connectCmd]);
  return {
    ok: runRes.ok,
    paneId: targetPaneId,
    command: connectCmd,
    label: displayLabel,
    error: runRes.ok ? null : runRes.stderr || runRes.error
  };
}
