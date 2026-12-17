import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const BLOCKED_COMMANDS = new Set([
  "app.quit",
  "app.restart",
  "app.update",
  "app.reset",
  "app.download_update",
  "app.update_core",
  "window.close",
]);

export function parsePngDimensions(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 24) return { width: null, height: null };
  // PNG signature: 89 50 4E 47 0D 0A 1A 0A, followed by IHDR chunk
  if (buffer[0] !== 0x89 || buffer[1] !== 0x50 || buffer[2] !== 0x4e || buffer[3] !== 0x47) {
    return { width: null, height: null };
  }
  return {
    width: buffer.readUInt32BE(16),
    height: buffer.readUInt32BE(20),
  };
}

function extractAppError(error, command) {
  const candidates = [error?.stdout, error?.stderr].map((v) => String(v ?? "").trim()).filter(Boolean);
  for (const text of candidates) {
    try {
      const parsed = JSON.parse(text);
      if (parsed?.error) return new Error(String(parsed.error));
    } catch {}
  }
  const combined = candidates.join("\n");
  if (/no running|not running|connect.*sock|no such file.*herdr-app\.sock/i.test(combined)) {
    return new Error(`Herdr 桌面窗口未运行，无法执行 ${command}。请先打开 Herdr 窗口。`);
  }
  return new Error(combined || error?.message || `执行 herdr-app ${command} 失败。`);
}

function expandLocalPath(rawPath, homeDir = os.homedir()) {
  const text = String(rawPath ?? "").trim();
  if (!text) return "";
  if (text === "~") return homeDir;
  if (text.startsWith("~/")) return path.resolve(path.join(homeDir, text.slice(2)));
  return path.resolve(text);
}

export class HerdrAppClient {
  constructor({ appBin = "herdr-app", env = process.env, homeDir = os.homedir() } = {}) {
    this.appBin = appBin;
    this.env = env;
    this.homeDir = homeDir;
  }

  async #run(args, { timeout = 30_000 } = {}) {
    try {
      return await execFileAsync(this.appBin, args, {
        env: this.env,
        timeout,
        maxBuffer: 16 * 1024 * 1024,
      });
    } catch (error) {
      throw extractAppError(error, args.join(" "));
    }
  }

  async status() {
    const { stdout } = await this.#run(["status"]);
    return JSON.parse(stdout);
  }

  async ls() {
    const { stdout } = await this.#run(["ls"]);
    return JSON.parse(stdout);
  }

  async doCommand(command, args = null) {
    if (!command || typeof command !== "string") {
      throw new Error("必须提供合法的 herdr-app 命令名。");
    }
    if (BLOCKED_COMMANDS.has(command)) {
      throw new Error(`出于安全限制，MCP 不允许执行全局破坏命令：${command}`);
    }
    const cliArgs = ["do", command];
    if (args && typeof args === "object" && Object.keys(args).length > 0) {
      cliArgs.push(JSON.stringify(args));
    }
    const { stdout } = await this.#run(cliArgs);
    const trimmed = String(stdout ?? "").trim();
    if (!trimmed) return { ok: true };
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && parsed.error) {
        throw new Error(String(parsed.error));
      }
      return parsed;
    } catch (error) {
      if (error instanceof SyntaxError) return { ok: true, output: trimmed };
      throw error;
    }
  }

  async shot({ savePath = null, crop = null, maxWidth = null, includeImage = true } = {}) {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "herdr-mcp-shot-"));
    const rawFile = path.join(tmpDir, "raw.png");
    let currentFile = rawFile;
    try {
      await this.#run(["shot", rawFile], { timeout: 30_000 });

      if (crop) {
        const { x, y, width, height } = crop;
        if (![x, y, width, height].every((n) => Number.isInteger(n) && n >= 0) || width <= 0 || height <= 0) {
          throw new Error("crop 参数需要非负整数 x、y 以及正整数 width、height（物理像素）。");
        }
        const croppedFile = path.join(tmpDir, "cropped.png");
        try {
          await execFileAsync("magick", [currentFile, "-crop", `${width}x${height}+${x}+${y}`, "+repage", croppedFile], {
            env: this.env,
            timeout: 20_000,
          });
        } catch (error) {
          if (error?.code === "ENOENT") {
            throw new Error("裁剪截图需要本机安装 ImageMagick（magick 命令）。");
          }
          throw new Error(`裁剪截图失败：${error.stderr || error.message}`);
        }
        currentFile = croppedFile;
      }

      if (maxWidth !== null && maxWidth !== undefined) {
        if (!Number.isInteger(maxWidth) || maxWidth <= 0) {
          throw new Error("max_width 必须是正整数。");
        }
        const currentBuf = await fs.readFile(currentFile);
        const dims = parsePngDimensions(currentBuf);
        if (dims.width && dims.width > maxWidth) {
          const resizedFile = path.join(tmpDir, "resized.png");
          if (process.platform === "darwin") {
            await execFileAsync("sips", ["--resampleWidth", String(maxWidth), currentFile, "--out", resizedFile], {
              env: this.env,
              timeout: 20_000,
            });
          } else {
            await execFileAsync("magick", [currentFile, "-resize", `${maxWidth}x`, resizedFile], {
              env: this.env,
              timeout: 20_000,
            });
          }
          currentFile = resizedFile;
        }
      }

      const buffer = await fs.readFile(currentFile);
      const { width, height } = parsePngDimensions(buffer);

      let savedTo = null;
      if (savePath) {
        savedTo = expandLocalPath(savePath, this.homeDir);
        await fs.mkdir(path.dirname(savedTo), { recursive: true });
        await fs.writeFile(savedTo, buffer);
      }

      return {
        width,
        height,
        bytes: buffer.length,
        mimeType: "image/png",
        path: savedTo,
        base64: includeImage ? buffer.toString("base64") : null,
      };
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  }
}
