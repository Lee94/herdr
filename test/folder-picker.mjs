import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  LIST_SCRIPT,
  dirTarget,
  displayPath,
  hitSegments,
  defaultWorkspaceName,
  matchName,
  normFolder,
  parentInput,
  parseListing,
  projectAliases,
  rankFolders,
  rankRecents,
  splitPathQuery,
} from "../mods/arc-sidebar/folder-picker.js";

// Reading what is typed.
assert.deepEqual(splitPathQuery(""), { dir: "", query: "" });
assert.deepEqual(splitPathQuery("her"), { dir: "", query: "her" });
assert.deepEqual(splitPathQuery("~"), { dir: "~/", query: "" });
assert.deepEqual(splitPathQuery("~/"), { dir: "~/", query: "" });
assert.deepEqual(splitPathQuery("~/Code/her"), { dir: "~/Code/", query: "her" });
assert.deepEqual(splitPathQuery("/"), { dir: "/", query: "" });

assert.equal(dirTarget(""), "~");
assert.equal(dirTarget("~/"), "~");
assert.equal(dirTarget("~/Code/"), "~/Code");
assert.equal(dirTarget("Code/"), "~/Code");
assert.equal(dirTarget("/"), "/");
assert.equal(dirTarget("/Users/fay/"), "/Users/fay");
assert.equal(dirTarget("C:\\"), "C:\\");

assert.equal(displayPath("/Users/fay", "/Users/fay"), "~");
assert.equal(displayPath("/Users/fay/Code", "/Users/fay"), "~/Code");
assert.equal(displayPath("/Users/fayx", "/Users/fay"), "/Users/fayx");
assert.equal(displayPath("/Volumes/x", ""), "/Volumes/x");

// Going up a level from a path that ends in a separator.
assert.equal(parentInput("~/Code/herdr/", "/Users/fay"), "~/Code/");
assert.equal(parentInput("~/Code/", "/Users/fay"), "~/");
assert.equal(parentInput("~/", "/Users/fay"), "/Users/");
assert.equal(parentInput("/Users/", "/Users/fay"), "/");
assert.equal(parentInput("/", "/Users/fay"), null);
assert.equal(parentInput("~/Code", "/Users/fay"), null);
assert.equal(parentInput("Code/", "/Users/fay"), "~/");

// Matching names.
assert.deepEqual(matchName("Code", ""), { score: 0, hits: [] });
assert.deepEqual(matchName("Code", "code"), { score: 0, hits: [0, 1, 2, 3] });
assert.deepEqual(matchName("Code", "co"), { score: 1, hits: [0, 1] });
assert.deepEqual(matchName("arc-sidebar", "side"), { score: 2, hits: [4, 5, 6, 7] });
assert.deepEqual(matchName("DataGripProjects", "proj"), { score: 2, hits: [8, 9, 10, 11] });
assert.deepEqual(matchName("workspace", "space"), { score: 3, hits: [4, 5, 6, 7, 8] });
assert.deepEqual(matchName("Downloads", "dwn"), { score: 4, hits: [0, 2, 3] });
assert.equal(matchName("Music", "xyz"), null);

const entries = [
  { name: "Documents" },
  { name: "Code" },
  { name: ".config" },
  { name: "Downloads" },
  { name: "BaoCode" },
];
assert.deepEqual(rankFolders(entries, "").map((e) => e.name), ["BaoCode", "Code", "Documents", "Downloads"]);
assert.deepEqual(rankFolders(entries, "", true).map((e) => e.name), ["BaoCode", "Code", "Documents", "Downloads", ".config"]);
assert.deepEqual(rankFolders(entries, "co").map((e) => e.name), ["Code", "BaoCode"]);
assert.deepEqual(rankFolders(entries, ".c").map((e) => e.name), [".config"]);
assert.deepEqual(rankFolders(entries, "do").map((e) => e.name), ["Documents", "Downloads"]);

const recents = [
  { path: "/Users/fay/Code/herdr", name: "herdr", display: "~/Code/herdr" },
  { path: "/Users/fay/Work/fx-data", name: "fx-data", display: "~/Work/fx-data" },
];
assert.deepEqual(rankRecents(recents, "").map((r) => r.name), ["herdr", "fx-data"]);
assert.deepEqual(rankRecents(recents, "data").map((r) => r.name), ["fx-data"]);
assert.deepEqual(rankRecents(recents, "work").map((r) => r.name), ["fx-data"]);

assert.deepEqual(hitSegments("BaoCode", [3, 4]), [
  { text: "Bao", hit: false },
  { text: "Co", hit: true },
  { text: "de", hit: false },
]);

// A record split by US, read from the end; older two-field records still parse.
assert.deepEqual(parseListing("/x\n+main\x1f\nodd\x1fname\x1f+dev\x1fw\0old\x1f+\0").entries, [
  { name: "odd\x1fname", git: true, branch: "dev", ws: true },
  { name: "old", git: true, branch: "", ws: false },
]);

// Folder keys.
assert.equal(normFolder(null, "/Users/fay/Code/"), "/Users/fay/Code");
assert.equal(normFolder("ubuntu", "~/code/"), "~/code");
assert.equal(normFolder(null, "C:/Users/Fay/"), "c:\\users\\fay");

// Projects of a multi-folder workspace: named after their folders, never twice.
assert.deepEqual(projectAliases(["/a/web", "/b/api"]), ["web", "api"]);
assert.deepEqual(projectAliases(["/a/web", "/b/web", "/c/b/web"]), ["web", "b-web", "web-2"]);
assert.deepEqual(projectAliases(["/a/Web", "/b/web"]), ["Web", "b-web"]);
assert.deepEqual(projectAliases([{ path: "/a/web", alias: "front" }, "/b/web"]), ["front", "web"]);
assert.deepEqual(projectAliases(["/x/AGENTS.md", "/y/con", "/z/a:b", "/w/foo. ", "/"]), ["project", "y-project", "a-b", "foo", "project-2"]);
assert.equal(defaultWorkspaceName(["web", "api"]), "web + api");
assert.equal(defaultWorkspaceName(["a", "b", "c", "d", "e"]), "a + b + c 等 5 个");
assert.equal(defaultWorkspaceName([]), "");

// The listing script, run on a real folder.
const root = fs.mkdtempSync(path.join(os.tmpdir(), "arc-folder-picker-"));
try {
  const mk = (rel) => fs.mkdirSync(path.join(root, rel), { recursive: true });
  const write = (rel, text) => fs.writeFileSync(path.join(root, rel), text);
  mk("home/repo/.git");
  write("home/repo/.git/HEAD", "ref: refs/heads/main\n");
  mk("home/repo/.git/worktrees/wt");
  write("home/repo/.git/worktrees/wt/HEAD", "ref: refs/heads/feature/x\n");
  mk("home/wt");
  write("home/wt/.git", "gitdir: ../repo/.git/worktrees/wt\n");
  mk("home/detached/.git");
  write("home/detached/.git/HEAD", "3f2a1b9c0d\n");
  mk("home/plain");
  mk("home/task");
  write("home/task/.herdr-workspace.json", "{}\n");
  mk("home/my dir");
  mk("home/.hidden");
  write("home/file.txt", "not a folder\n");
  const home = fs.realpathSync(path.join(root, "home"));
  const list = (target) =>
    parseListing(execFileSync("sh", ["-c", LIST_SCRIPT, "arc-dirs", target], { env: { ...process.env, HOME: home } }).toString("utf8"));

  const top = list("~");
  assert.equal(top.path, home);
  assert.equal(top.git, false);
  const byName = Object.fromEntries(top.entries.map((e) => [e.name, e]));
  assert.deepEqual(Object.keys(byName).sort(), [".hidden", "detached", "my dir", "plain", "repo", "task", "wt"]);
  assert.deepEqual(byName.repo, { name: "repo", git: true, branch: "main", ws: false });
  assert.deepEqual(byName.wt, { name: "wt", git: true, branch: "feature/x", ws: false });
  assert.deepEqual(byName.detached, { name: "detached", git: true, branch: "", ws: false });
  assert.deepEqual(byName.plain, { name: "plain", git: false, branch: "", ws: false });
  assert.deepEqual(byName.task, { name: "task", git: false, branch: "", ws: true });

  const repo = list("~/repo");
  assert.equal(repo.path, path.join(home, "repo"));
  assert.equal(repo.git, true);
  assert.equal(repo.branch, "main");
  assert.equal(repo.ws, false);
  assert.equal(list("~/task").ws, true);
  assert.deepEqual(repo.entries, []);

  assert.equal(list(path.join(home, "my dir")).path, path.join(home, "my dir"));
  // A folder that is not there is told apart from one that cannot be listed.
  assert.throws(() => list("~/missing"), (error) => error.status === 2);
  assert.throws(() => list(path.join(home, "file.txt")), (error) => error.status === 2);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

console.log("folder-picker tests passed");
