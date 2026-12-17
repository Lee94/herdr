import { spawn } from "node:child_process";

const BLOCKED_METHODS = new Set(["server.stop", "server.restart"]);
const REPLAYABLE = new Set(["machine.list", "templates.list", "terminal.list", "terminal.get", "terminal.read"]);

function formatRpcError(error) {
  const kind = error?.data?.kind ? `[${error.data.kind}] ` : "";
  const hint = error?.data?.hint ? `（提示：${error.data.hint}）` : "";
  const err = new Error(`${kind}${error?.message || "herdr-core 请求失败"}${hint}`);
  err.rpcCode = error?.code;
  err.kind = error?.data?.kind ?? null;
  err.hint = error?.data?.hint ?? null;
  return err;
}

class Disconnected extends Error {}

// hc connect processes requests sequentially. Lease a connection to one call
// at a time so a wait or a slow remote cannot hold up unrelated requests.
class Connection {
  constructor({ hcBin, session, env }, onClose) {
    const args = ["connect"];
    if (session) args.push("--session", session);
    const child = this.child = spawn(hcBin, args, { stdio: "pipe", env });
    this.onClose = onClose;
    this.nextId = 1;
    this.closed = false;
    this.busy = false;
    this.pending = null;
    this.buffer = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", chunk => this.onData(chunk));
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr = (stderr + chunk).slice(-4096); });
    child.on("error", error => this.close(new Error(`无法启动 ${hcBin} connect：${error.message}`)));
    for (const stream of [child.stdin, child.stdout, child.stderr]) {
      stream.on("error", error => this.close(new Disconnected(error.message)));
    }
    child.once("close", (code, signal) => {
      this.close(new Disconnected(stderr.trim() || `hc connect 已退出（code=${code}, signal=${signal}）`));
    });
  }

  onData(chunk) {
    const lines = (this.buffer + chunk).split("\n");
    this.buffer = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      let message;
      try { message = JSON.parse(line); } catch {
        this.close(new Error("hc connect 返回了无效的 JSON。"));
        return;
      }
      const entry = this.pending;
      if (!entry || message?.id !== entry.id) continue;
      this.pending = null;
      clearTimeout(entry.timer);
      if (message.error) entry.reject(formatRpcError(message.error));
      else entry.resolve(message.result);
    }
  }

  send(method, params, timeoutMs) {
    if (this.closed || !this.child.stdin.writable) throw new Disconnected("herdr-core 连接不可写。");
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.close(new Error(`调用 herdr-core 方法 ${method} 超时（${timeoutMs / 1000} 秒）。`));
      }, timeoutMs);
      this.pending = { id, resolve, reject, timer };
      this.child.stdin.write(payload, error => {
        if (error) this.close(new Disconnected(error.message));
      });
    });
  }

  close(error = new Error("HcClient 已关闭。")) {
    if (this.closed) return;
    this.closed = true;
    this.onClose();
    if (this.pending) {
      clearTimeout(this.pending.timer);
      this.pending.reject(error);
      this.pending = null;
    }
    this.child.stdin.destroy();
    if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill();
  }
}

export class HcClient {
  constructor({ hcBin = "hc", session = null, env = process.env, maxConnections = 16 } = {}) {
    this.options = { hcBin, session, env };
    this.maxConnections = maxConnections;
    this.connections = new Set();
    this.waiters = new Set();
    this.closed = false;
  }

  async #acquire() {
    if (this.closed) throw new Error("HcClient 已关闭。");
    let connection = [...this.connections].find(c => !c.busy);
    if (!connection && this.connections.size >= this.maxConnections) {
      // Absorb short bursts, but never queue a write behind a long wait indefinitely.
      return new Promise((resolve, reject) => {
        const resume = () => {
          clearTimeout(timer);
          this.waiters.delete(resume);
          resolve(this.#acquire());
        };
        const timer = setTimeout(() => {
          this.waiters.delete(resume);
          reject(new Error("herdr-core 连接繁忙，本次请求未发送。"));
        }, 2000);
        this.waiters.add(resume);
      });
    }
    if (!connection) {
      connection = new Connection(this.options, () => this.connections.delete(connection));
      this.connections.add(connection);
    }
    connection.busy = true;
    return connection;
  }

  async ensureConnected() {
    return this.#request(null, {}, 15_000);
  }

  async #request(method, params, timeoutMs) {
    for (let attempt = 0; ; attempt++) {
      const connection = await this.#acquire();
      let dispatched = false;
      try {
        connection.hello ??= await connection.send("hello", { generation: 1 }, 15_000);
        if (!method) return connection.hello;
        const reply = connection.send(method, params, timeoutMs);
        dispatched = true;
        return await reply;
      } catch (error) {
        if (!connection.hello || error instanceof Disconnected) connection.close();
        if (attempt === 0 && error instanceof Disconnected && (!dispatched || REPLAYABLE.has(method))) continue;
        if (dispatched && connection.closed && !REPLAYABLE.has(method) && method !== "terminal.wait") {
          throw new Error(`${error.message} ${method} 执行结果未知，请先查询终端状态，避免重复操作。`, { cause: error });
        }
        throw error;
      } finally {
        connection.busy = false;
        this.waiters.values().next().value?.();
        // Keep one warm connection, release any used for overlapping requests.
        if (!connection.busy && [...this.connections].some(c => c !== connection && !c.busy)) connection.close();
      }
    }
  }

  async call(method, params = {}, { timeoutMs = 60_000 } = {}) {
    if (BLOCKED_METHODS.has(method)) {
      throw new Error(`出于安全限制，MCP 不允许调用全局控制方法：${method}`);
    }
    const waitSeconds = Number.isFinite(params?.timeout) ? params.timeout : 0;
    return this.#request(method, params, Math.max(timeoutMs, waitSeconds > 0 ? (waitSeconds + 15) * 1000 : 0));
  }

  async close() {
    this.closed = true;
    for (const resume of this.waiters) resume();
    for (const connection of this.connections) connection.close();
  }
}
