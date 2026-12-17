// Templates of multi-folder workspaces, kept in the shared store ("arc.templates")
// so every copy of the mod sees them. A template keeps what makes up the
// workspace — the folders with their aliases, link or worktree mode, and each
// worktree's base branch — but not the name, the new branch name or the storage
// folder: each new workspace gives those its own.
// No herdr import: test/workspaces.mjs exercises this file in node.

export const TEMPLATES_KEY = "arc.templates";

function text(value) {
  return typeof value === "string" ? value.trim() : "";
}

function hash(value) {
  let h = 2166136261;
  for (let i = 0; i < value.length; i++) h = Math.imul(h ^ value.charCodeAt(i), 16777619);
  return (h >>> 0).toString(36);
}

export function newTemplateId() {
  return `tpl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

// One saved template, or null when it lacks what a template needs. Older or
// hand-edited entries without an id get a stable one from their name.
export function normalizeTemplate(raw, index = 0) {
  if (!raw || typeof raw !== "object") return null;
  const name = text(raw.name);
  const mode = raw.mode === "worktree" ? "worktree" : raw.mode === "link" ? "link" : null;
  if (!name || !mode) return null;
  const projects = (Array.isArray(raw.projects) ? raw.projects : []).map((project) => {
    if (!project || typeof project !== "object") return null;
    const sourcePath = text(project.sourcePath);
    if (!sourcePath) return null;
    const alias = text(project.alias);
    const base = text(project.base);
    return {
      sourcePath,
      ...(alias ? { alias } : {}),
      ...(mode === "worktree" && base ? { base } : {}),
    };
  }).filter(Boolean);
  if (!projects.length) return null;
  const machine = raw.machine ? String(raw.machine) : null;
  return {
    id: text(raw.id) || `tpl-${machine ?? "local"}-${hash(`${name}:${index}`)}`,
    machine,
    name,
    mode,
    projects,
  };
}

// The templates in a shared value, in their saved order.
export function readTemplates(raw) {
  return (Array.isArray(raw) ? raw : []).map((item, index) => normalizeTemplate(item, index)).filter(Boolean);
}

export function templatesFor(raw, machine) {
  return readTemplates(raw).filter((template) => (template.machine ?? null) === (machine ?? null));
}

// A workspace's configuration as a template. A worktree workspace keeps the
// branch each worktree started from (not the branch it is on, which a new
// workspace must choose anew).
export function templateFromWorkspace(workspace, name) {
  const mode = workspace?.mode === "worktree" ? "worktree" : "link";
  const projects = (workspace?.projects ?? []).filter((project) => project?.sourcePath).map((project) => ({
    sourcePath: project.sourcePath,
    ...(project.alias ? { alias: project.alias } : {}),
    ...(mode === "worktree" && project.base ? { base: project.base } : {}),
  }));
  return {
    id: newTemplateId(),
    machine: workspace?.machine ?? null,
    name: text(name),
    mode,
    projects,
  };
}

// Saves `template`, replacing a template of the same machine and name (its id
// stays, so anything that points at it still does).
export function upsertTemplate(raw, template) {
  const templates = readTemplates(raw);
  const at = templates.findIndex((item) =>
    (item.machine ?? null) === (template.machine ?? null) && item.name === template.name);
  if (at >= 0) {
    templates[at] = { ...template, id: templates[at].id };
    return templates;
  }
  return [...templates, template];
}

export function withoutTemplate(raw, id) {
  return readTemplates(raw).filter((template) => template.id !== id);
}
