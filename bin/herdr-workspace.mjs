#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

const usage = `用法：herdr-workspace <命令> [参数] [--machine 机器]
  list                                 列出这台机器的多目录工作区
  create 目录... [--name 名称]          创建链接工作区
  create 目录... --branch 分支          为各仓库创建工作树
  copy 工作区 --branch 分支             用已有项目清单创建工作树副本
  import 根目录                        将已有工作区加入侧边栏
  show 工作区                          检查项目并输出状态
  add 工作区 目录...                    添加文件夹
  remove 工作区 项目别名                移除文件夹
  rename 工作区 新名称                  重命名
  repair 工作区 项目别名 新路径          修复目录链接
  retry 工作区                         继续未完成的创建操作
  terminal 工作区 [--agent claude]      打开终端或启动已安装的 Agent
  forget 工作区                        从侧边栏移除，保留磁盘内容
  delete 工作区 --yes                  清理磁盘上的工作区并从侧边栏移除

工作区可用 ID、完整根路径或唯一名称指定。默认机器是本机。
create 和 copy 接受 --name、--storage；工作树支持按项目指定 --base 别名=分支（可重复）。
远程目录请传绝对路径或带引号的 '~/路径'。结果为 JSON。需要 Herdr 正运行 Arc 侧边栏。`;
const string = { type: "string" };
const options = { machine: string, name: string, storage: string, branch: string, agent: string,
  base: { ...string, multiple: true }, yes: { type: "boolean" } };
const specs = {
  list: [0, 0], create: [1, Infinity, "name", "storage", "branch", "base"],
  copy: [1, 1, "branch", "name", "storage", "base"], import: [1, 1], show: [1, 1],
  add: [2, Infinity, "base"], remove: [2, 2], rename: [2, 2], repair: [3, 3], retry: [1, 1],
  terminal: [1, 1, "agent"], forget: [1, 1], delete: [1, 1, "yes"],
};

function requestFrom(args) {
  const { values, positionals: [action, ...argsLeft] } = parseArgs({ args, options, allowPositionals: true });
  if (!Object.hasOwn(specs, action)) throw new Error("未知命令。用 --help 查看用法。");
  const [min, max, ...allowed] = specs[action];
  if (argsLeft.length < min || argsLeft.length > max) throw new Error(action + " 参数数量错误。用 --help 查看用法。");
  for (const key of Object.keys(values)) {
    if (key !== "machine" && !allowed.includes(key)) throw new Error(action + " 不接受 --" + key);
    if (typeof values[key] === "string" && !values[key].trim()) throw new Error("--" + key + " 不能为空。");
  }
  if (action === "delete" && !values.yes) throw new Error("删除工作区目录需要 --yes。");
  if (action === "copy" && !values.branch) throw new Error("copy 需要 --branch。");
  if (action === "create" && values.base && !values.branch) throw new Error("--base 需要 --branch。");
  const bases = Object.create(null);
  for (const spec of values.base ?? []) {
    const at = spec.indexOf("=");
    if (at < 1 || at === spec.length - 1) throw new Error("--base 的格式为 别名=分支。");
    bases[spec.slice(0, at)] = spec.slice(at + 1);
  }
  const folder = p => {
    if (values.machine) {
      if (!/^(?:~[/\\]|[/\\]|[a-z]:[/\\])/i.test(p)) throw new Error("远程路径需要使用绝对路径或 ~/路径。");
      return p;
    }
    return path.resolve(p.startsWith("~/") ? path.join(homedir(), p.slice(2)) : p);
  };
  const [target, arg, newPath] = argsLeft;
  const folders = action === "create" ? argsLeft : action === "add" ? argsLeft.slice(1) : action === "repair" ? [newPath] : [];
  return { action, machine: values.machine ?? null, target: action === "import" ? folder(target) : target,
    name: action === "rename" ? arg : values.name, branch: values.branch, bases, alias: arg,
    agent: values.agent, folders: folders.map(folder), storagePath: values.storage && folder(values.storage),
    origin: "agent" };
}

async function execute(request) {
  const appHome = process.env.HERDR_APP_HOME || path.join(homedir(), ".config/herdr-app");
  const parent = path.join(appHome, "data/arc-cli");
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const id = randomUUID();
  const dir = path.join(parent, id);
  mkdirSync(dir, { mode: 0o700 });
  try {
    writeFileSync(path.join(dir, "request"), JSON.stringify(request), { mode: 0o600 });
    const command = ["do", "arc-sidebar.workspace-cli-" + id];
    execFileSync("herdr-app", command, { stdio: ["ignore", "ignore", "pipe"] });
    const start = Date.now();
    while (!existsSync(path.join(dir, "result"))) {
      const started = existsSync(path.join(dir, "started"));
      if (!started && Date.now() - start > 15000) throw new Error("Arc 侧边栏未接收请求。请确认已安装新版 mod 并已加载 Arc 布局。");
      if (Date.now() - start > 660000) throw new Error("等待结果超时。请用 list 和 show 检查操作结果后再重试。");
      await sleep(80);
    }
    const reply = JSON.parse(readFileSync(path.join(dir, "result"), "utf8"));
    if (reply.error) throw new Error(reply.error);
    console.log(JSON.stringify(reply.value, null, 2));
    if (reply.value?.status && reply.value.status !== "ready") process.exitCode = 2;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

try {
  const args = process.argv.slice(2);
  if (!args.length || args.includes("--help") || args.includes("-h")) console.log(usage);
  else await execute(requestFrom(args));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
