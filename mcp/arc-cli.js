import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export function resolveFolderPath(rawPath, machine = null, homeDir = os.homedir()) {
  const value = String(rawPath ?? "").trim();
  if (!value) throw new Error("文件夹路径不能为空。");
  if (machine) {
    if (!/^(?:~(?:[/\\]|$)|[/\\]|[a-z]:[/\\])/i.test(value)) {
      throw new Error(`远程路径需要使用绝对路径或 ~/路径：${value}`);
    }
    return value;
  }
  if (value === "~") return homeDir;
  if (value.startsWith("~/")) return path.resolve(path.join(homeDir, value.slice(2)));
  return path.resolve(value);
}

export class ArcSidebarClient {
  constructor({
    appBin = "herdr-app",
    appHome = process.env.HERDR_APP_HOME || path.join(os.homedir(), ".config/herdr-app"),
    env = process.env,
    claimTimeoutMs = 15_000,
    timeoutMs = 660_000,
    pollIntervalMs = 80,
  } = {}) {
    this.appBin = appBin;
    this.appHome = appHome;
    this.env = env;
    this.claimTimeoutMs = claimTimeoutMs;
    this.timeoutMs = timeoutMs;
    this.pollIntervalMs = pollIntervalMs;
  }

  async call(request, { timeoutMs = this.timeoutMs, claimTimeoutMs = this.claimTimeoutMs } = {}) {
    const parent = path.join(this.appHome, "data/arc-cli");
    await fs.mkdir(parent, { recursive: true, mode: 0o700 });
    const id = randomUUID();
    const dir = path.join(parent, id);
    await fs.mkdir(dir, { mode: 0o700 });
    const resultFile = path.join(dir, "result");
    const startedFile = path.join(dir, "started");
    try {
      await fs.writeFile(path.join(dir, "request"), JSON.stringify(request), { mode: 0o600 });
      try {
        await execFileAsync(this.appBin, ["do", `arc-sidebar.workspace-cli-${id}`], {
          env: this.env,
          timeout: 15_000,
        });
      } catch (error) {
        const msg = String(error?.stderr || error?.stdout || error?.message || "").trim();
        throw new Error(`通知 Arc 侧边栏失败：${msg || "请确认 Herdr 桌面窗口已打开"}`);
      }

      const start = Date.now();
      for (;;) {
        try {
          const text = await fs.readFile(resultFile, "utf8");
          const reply = JSON.parse(text);
          if (reply.error) throw new Error(String(reply.error));
          return reply.value;
        } catch (error) {
          if (error?.code !== "ENOENT") throw error;
        }

        const elapsed = Date.now() - start;
        if (elapsed > claimTimeoutMs) {
          let claimed = false;
          try {
            await fs.access(startedFile);
            claimed = true;
          } catch {}
          if (!claimed) {
            throw new Error("Arc 侧边栏未接收请求。请确认已运行 npm run install:app 安装最新 mod 且当前布局为 arc。");
          }
        }
        if (elapsed > timeoutMs) {
          throw new Error("等待 Arc 侧边栏响应超时。请通过工作区列表确认操作状态。");
        }
        await sleep(this.pollIntervalMs);
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
}
