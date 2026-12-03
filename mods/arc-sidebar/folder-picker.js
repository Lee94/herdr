// The folder picker's logic, apart from drawing it: reading what is typed,
// matching folder names and parsing a directory listing. Imports nothing from
// herdr, so node can test it.
//
// One field holds both the path and the search, as in Zed's path prompt: the
// part up to the last separator names the folder listed, the rest filters it.

export const LIST_LIMIT = 400;

// Lists the folders in one directory, on this computer or a machine. Prints the
// resolved path, then the directory's own marks, then NUL-separated records,
// all fields split by US: "name<US>git<US>workspace". The Git mark is empty for
// a plain folder, "+branch" for a repository on a branch, and "+" for one whose
// HEAD is detached or unreadable; the workspace mark is "w" for the root of a
// multi-folder workspace. Only shell built-ins run per folder. Exits 2 when the
// folder is not there, and 1 when it is but cannot be listed.
export const LIST_SCRIPT = [
  'target="$1"',
  'case "$target" in',
  '  ""|"~") target="$HOME" ;;',
  '  "~/"*) target="$HOME/${target#"~/"}" ;;',
  "esac",
  '[ -d "$target" ] || exit 2',
  'cd -- "$target" 2>/dev/null || exit 1',
  "mark() {",
  '  m=""',
  '  w=""',
  '  [ -f "$1/.herdr-workspace.json" ] && w="w"',
  '  g="$1/.git"',
  '  [ -e "$g" ] || return 0',
  '  if [ -f "$g" ]; then',
  '    line=""',
  '    IFS= read -r line < "$g"',
  '    g="${line#gitdir: }"',
  '    case "$g" in /*) ;; *) g="$1/$g" ;; esac',
  "  fi",
  '  head=""',
  '  [ -r "$g/HEAD" ] && IFS= read -r head < "$g/HEAD"',
  '  case "$head" in',
  '    "ref: refs/heads/"*) m="+${head#ref: refs/heads/}" ;;',
  '    *) m="+" ;;',
  "  esac",
  "}",
  "pwd",
  "mark .",
  "printf '%s\\037%s\\n' \"$m\" \"$w\"",
  "n=0",
  "for p in * .[!.]* ..?*; do",
  '  [ -d "$p" ] || continue',
  '  [ "$p" = ".git" ] && continue',
  '  mark "$p"',
  "  printf '%s\\037%s\\037%s\\0' \"$p\" \"$m\" \"$w\"",
  "  n=$((n+1))",
  `  [ "$n" -ge ${LIST_LIMIT} ] && break`,
  "done",
].join("\n");

function marks(mark, workspace) {
  const text = String(mark ?? "");
  const git = text.startsWith("+");
  return { git, branch: git ? text.slice(1) : "", ws: workspace === "w" };
}

export function parseListing(stdout, fallbackPath = "") {
  const out = String(stdout ?? "");
  const first = out.indexOf("\n");
  const second = first >= 0 ? out.indexOf("\n", first + 1) : -1;
  const path = (first >= 0 ? out.slice(0, first) : out).trim() || fallbackPath;
  const [selfMark, selfWs] = (first >= 0 && second >= 0 ? out.slice(first + 1, second) : "").split("\x1f");
  const rest = second >= 0 ? out.slice(second + 1) : "";
  const entries = rest
    .split("\0")
    .filter(Boolean)
    .map((record) => {
      // Marks are read from the end: a ref name can't hold US, a folder name might.
      const fields = record.split("\x1f");
      const workspace = fields.length >= 3 ? fields.pop() : "";
      const mark = fields.length >= 2 ? fields.pop() : "";
      return { name: fields.join("\x1f"), ...marks(mark, workspace) };
    });
  return { path, ...marks(selfMark, selfWs), entries };
}

function winPath(machine, path) {
  if (/^[A-Za-z]:[\\/]/.test(path ?? "")) return true;
  return machine == null && !String(path ?? "").startsWith("/") && !String(path ?? "").startsWith("~");
}

// The key one folder is known by on a machine: no trailing separator, and
// Windows paths in lower case with backslashes.
export function normFolder(machine, path) {
  let p = String(path ?? "").trim();
  if (!p) return "~";
  if (winPath(machine, p)) {
    p = p.replace(/\//g, "\\");
    if (p.length > 3) p = p.replace(/\\+$/, "");
    return p.toLowerCase();
  }
  if (p.length > 1) p = p.replace(/\/+$/, "");
  return p;
}

const isWinDrive = (p) => /^[A-Za-z]:([\\/]|$)/.test(p);
const endsWithSep = (p) => /[\\/]$/.test(p);
const sepOf = (p) => (String(p ?? "").includes("\\") && !String(p ?? "").includes("/") ? "\\" : "/");

export function baseName(path) {
  const parts = String(path ?? "").replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? "";
}

export function parentDirOf(path) {
  const raw = String(path ?? "").trim();
  if (!raw || raw === "/" || raw === "~") return null;
  if (/^[A-Za-z]:\\?$/.test(raw)) return null;
  if (/^[A-Za-z]:[\\/]/.test(raw)) {
    const clean = raw.replace(/[\\/]+$/, "");
    const idx = Math.max(clean.lastIndexOf("\\"), clean.lastIndexOf("/"));
    if (idx <= 2) return `${clean.slice(0, 2)}\\`;
    return clean.slice(0, idx);
  }
  const clean = raw.replace(/\/+$/, "");
  const idx = clean.lastIndexOf("/");
  if (idx < 0) return null;
  if (idx === 0) return "/";
  return clean.slice(0, idx);
}

export function joinDirPath(base, name) {
  const raw = String(base ?? "").trim();
  if (!raw || raw === "/") return `/${name}`;
  if (/^[A-Za-z]:[\\/]?$/.test(raw)) return `${raw.slice(0, 2)}\\${name}`;
  const sep = raw.includes("\\") ? "\\" : "/";
  return `${raw.replace(/[\\/]+$/, "")}${sep}${name}`;
}

// "~/Code/her" → { dir: "~/Code/", query: "her" }. Text without a separator is a
// search, except "~" alone, which is the home folder.
export function splitPathQuery(text) {
  const s = String(text ?? "");
  if (s === "~") return { dir: "~/", query: "" };
  const at = Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\"));
  if (at < 0) return { dir: "", query: s };
  return { dir: s.slice(0, at + 1), query: s.slice(at + 1) };
}

// The folder a typed directory part names, as the listing script takes it.
// A relative one is under the home folder.
export function dirTarget(dir) {
  let d = String(dir ?? "").trim();
  if (!d) return "~";
  if (!d.startsWith("/") && !d.startsWith("~") && !isWinDrive(d)) d = `~/${d}`;
  if (/^[A-Za-z]:[\\/]*$/.test(d)) return `${d.slice(0, 2)}\\`;
  return d.replace(/[\\/]+$/, "") || "/";
}

// "/Users/fay/Code" → "~/Code" when home is "/Users/fay".
export function displayPath(path, home) {
  const p = String(path ?? "");
  const h = String(home ?? "").replace(/[\\/]+$/, "");
  if (!h) return p;
  if (p === h) return "~";
  if (p.startsWith(`${h}/`) || p.startsWith(`${h}\\`)) return `~${p.slice(h.length)}`;
  return p;
}

// The text one level up from a path that ends in a separator: "~/Code/" → "~/",
// "~/" → the folder holding home. Null at the top.
export function parentInput(text, home) {
  const s = String(text ?? "");
  if (!endsWithSep(s)) return null;
  const sep = sepOf(s);
  const target = dirTarget(s);
  let parent;
  if (target === "~") {
    const h = String(home ?? "");
    parent = h ? parentDirOf(h) : null;
    if (parent) parent = displayPath(parent, h);
  } else {
    parent = parentDirOf(target);
  }
  if (!parent) return null;
  return endsWithSep(parent) ? parent : `${parent}${sep}`;
}

const range = (from, to) => Array.from({ length: Math.max(0, to - from) }, (_, i) => from + i);

// Lower score is better: 0 exact, 1 prefix, 2 at a word start, 3 anywhere,
// 4 the letters in order. Null when the name doesn't match.
export function matchName(name, query) {
  const q = String(query ?? "").toLowerCase();
  if (!q) return { score: 0, hits: [] };
  const raw = String(name ?? "");
  const n = raw.toLowerCase();
  if (n.startsWith(q)) return { score: n === q ? 0 : 1, hits: range(0, q.length) };
  let first = -1;
  for (let i = n.indexOf(q); i >= 0; i = n.indexOf(q, i + 1)) {
    if (first < 0) first = i;
    const before = raw[i - 1];
    const wordStart = /[-_. ]/.test(before) || (/[a-z0-9]/.test(before) && /[A-Z]/.test(raw[i]));
    if (wordStart) return { score: 2, hits: range(i, i + q.length) };
  }
  if (first >= 0) return { score: 3, hits: range(first, first + q.length) };
  const hits = [];
  let j = 0;
  for (let i = 0; i < n.length && j < q.length; i++) {
    if (n[i] === q[j]) {
      hits.push(i);
      j++;
    }
  }
  return j === q.length ? { score: 4, hits } : null;
}

// Folders of one listing that match the query, best first. Names starting with
// "." stay out unless asked for, or the query itself starts with ".".
export function rankFolders(entries, query, showHidden = false) {
  const q = String(query ?? "");
  const withHidden = showHidden || q.startsWith(".");
  const out = [];
  for (const entry of entries ?? []) {
    const hidden = entry.name.startsWith(".");
    if (hidden && !withHidden) continue;
    const m = matchName(entry.name, q);
    if (!m) continue;
    out.push({ ...entry, hidden, score: m.score, hits: m.hits });
  }
  return out.sort((a, b) => a.score - b.score || Number(a.hidden) - Number(b.hidden) || a.name.localeCompare(b.name));
}

// Recent folders keep their order; a query keeps those whose name matches, then
// those whose shown path contains it.
export function rankRecents(items, query) {
  const q = String(query ?? "");
  if (!q) return (items ?? []).map((item) => ({ ...item, score: 0, hits: [] }));
  const out = [];
  for (const item of items ?? []) {
    const m = matchName(item.name, q);
    if (m) out.push({ ...item, score: m.score, hits: m.hits });
    else if (String(item.display ?? item.path).toLowerCase().includes(q.toLowerCase())) out.push({ ...item, score: 5, hits: [] });
  }
  return out.sort((a, b) => a.score - b.score);
}

// Splits a name into runs that did and didn't match, for drawing the matches.
export function hitSegments(text, hits) {
  const set = new Set(hits ?? []);
  const segments = [];
  const s = String(text ?? "");
  for (let i = 0; i < s.length; i++) {
    const hit = set.has(i);
    const last = segments[segments.length - 1];
    if (last && last.hit === hit) last.text += s[i];
    else segments.push({ text: s[i], hit });
  }
  return segments;
}

// ---- Projects of a multi-folder workspace ------------------------------

// Names the workspace backend refuses for a project's entry (workspace-backend.js).
const RESERVED_ALIASES = new Set(["agents.md", "claude.md", ".herdr-workspace.json", ".herdr-workspace-lock"]);

function cleanAlias(name) {
  const alias = String(name ?? "")
    .replace(/[\\/<>:"|?*\x00-\x1f]/g, "-")
    .trim()
    .replace(/[. ]+$/, "");
  if (!alias || RESERVED_ALIASES.has(alias.toLowerCase())) return "";
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(alias)) return "";
  return alias;
}

// The entry each project gets in the workspace: its own name if it has one,
// else its folder's. A name taken already gets the parent folder in front
// ("api-web"), then a number ("web-2").
export function projectAliases(items) {
  const used = new Set();
  return (items ?? []).map((item) => {
    const path = typeof item === "string" ? item : item?.path;
    const given = typeof item === "string" ? "" : item?.alias;
    const base = cleanAlias(given) || cleanAlias(baseName(path)) || "project";
    let alias = base;
    if (used.has(alias.toLowerCase())) {
      const parent = cleanAlias(baseName(parentDirOf(path) ?? ""));
      if (parent) alias = `${parent}-${base}`;
      for (let n = 2; used.has(alias.toLowerCase()); n++) alias = `${base}-${n}`;
    }
    used.add(alias.toLowerCase());
    return alias;
  });
}

// "web + api", or "web + api + docs 等 5 个" for a longer list.
export function defaultWorkspaceName(aliases) {
  const list = (aliases ?? []).filter(Boolean);
  const head = list.slice(0, 3).join(" + ");
  return list.length > 3 ? `${head} 等 ${list.length} 个` : head;
}
