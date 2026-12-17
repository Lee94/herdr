import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const execute = promisify(execFile);
const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "herdr-changes-")));
const workspace = path.join(temp, "workspace");
const env = { ...process.env, GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.org", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.org" };
const git = async (cwd, ...args) => (await execute("git", args, { cwd, env })).stdout;
const source = alias => path.join(temp, alias + "-source");
const folder = alias => path.join(workspace, alias);
const projects = ["linked", "tree", "plain"].map(alias => ({ alias, path: folder(alias), sourcePath: source(alias), status: "ready" }));
let space = { id: "remote/space", machine: "remote", folder: workspace, active: true };
const saved = [
  { kind: "multi", machine: null, id: "local", path: workspace, projects: [] },
  { kind: "multi", machine: "remote", id: "multi", path: workspace, projects },
];

// Run the actual panel callbacks. Substitute only the Herdr host and its UI scheduler.
const pending = new Set();
const cx = {
  notify() {},
  spawn(callback) {
    let done = false;
    const task = Promise.resolve().then(() => callback(cx)).finally(() => { done = true; pending.delete(task); });
    pending.add(task);
    return { is_done: () => done };
  },
  sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
};
async function settle() { while (pending.size) await Promise.all([...pending]); }
const host = {
  View: class {},
  shared: () => saved,
  focused: () => ({ space: space.id, pane: "pane", cwd: space.folder }),
  panes: () => [],
  spaces: () => [space],
  window: () => ({ active: true }),
  readTextFile: (file, { on }) => { assert.equal(on, "remote"); return fs.readFile(file, "utf8"); },
  async exec(command, args, { cwd, on }) {
    assert.equal(command, "git");
    assert.equal(on, "remote");
    try { return { code: 0, stdout: await git(cwd, ...args) }; }
    catch (error) { return { code: error.code, stderr: error.stderr }; }
  },
};
const script = (await fs.readFile(new URL("../mods/arc-changes/main.js", import.meta.url), "utf8"))
  .replace(/^import .*;$/gm, "").replace("export default class Changes", "return class Changes");
const Panel = new Function(...Object.keys(host), script)(...Object.values(host));
const panel = new Panel();
panel.input = { set_value() {} };

try {
  await fs.mkdir(workspace);
  for (const alias of ["linked", "tree"]) {
    await fs.mkdir(source(alias));
    await git(source(alias), "init", "-q");
    await fs.writeFile(path.join(source(alias), "same.txt"), "before\n");
    await git(source(alias), "add", ".");
    await git(source(alias), "commit", "-qm", "base");
  }
  await fs.symlink(source("linked"), folder("linked"), "dir");
  await git(source("tree"), "worktree", "add", "-qb", "test-tree", folder("tree"));
  await fs.mkdir(folder("plain"));
  for (const alias of ["linked", "tree"]) await fs.writeFile(path.join(folder(alias), "same.txt"), alias + "\n");
  await fs.writeFile(path.join(folder("tree"), "new.txt"), "untracked\n");

  panel.refresh(cx);
  await settle();
  assert.deepEqual(panel.files.map(f => [f.alias, f.path]), [["linked", "same.txt"], ["tree", "same.txt"], ["tree", "new.txt"]]);
  assert.match(panel.error, /plain/);
  assert.ok(panel.rows.some(row => row.text === "linked"));
  for (const [file, expected] of [["new.txt", "untracked"], ["same.txt", "tree"]]) {
    panel.pick(panel.files.find(f => f.alias === "tree" && f.path === file).id, cx);
    await settle();
    assert.ok(panel.rows.some(row => row.text === expected));
  }
  panel.message = "tree changes only";
  panel.commit(cx);
  await settle();
  assert.equal((await git(folder("tree"), "log", "-1", "--format=%s")).trim(), "tree changes only");
  assert.equal(await git(folder("tree"), "status", "--porcelain"), "");
  assert.equal((await git(source("tree"), "log", "-1", "--format=%s")).trim(), "base");
  assert.match(await git(source("linked"), "status", "--porcelain"), /same.txt/);
  assert.deepEqual(panel.files.map(f => f.alias), ["linked"]);
  assert.equal(panel.context.dirtyAt, 0);

  space = { ...space, id: "another", folder: source("linked") };
  panel.refresh(cx);
  await settle();
  assert.equal(panel.files.length, 1);
  assert.equal(panel.files[0].alias, undefined);
  assert.equal(panel.commitRoot(), source("linked"));
  console.log("Changes panel tests passed");
} finally {
  await fs.rm(temp, { recursive: true, force: true });
}
