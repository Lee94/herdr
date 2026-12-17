#!/usr/bin/env node
import { parseArgs } from "node:util";
import { HerdrAppClient } from "../mcp/app-client.js";
import { ArcSidebarClient } from "../mcp/arc-cli.js";
import { HcClient } from "../mcp/hc-client.js";
import { createMcpServer, startHttpServer, startStdioServer } from "../mcp/protocol.js";
import { createHerdrTools } from "../mcp/tools.js";

const usage = `用法：herdr-mcp [选项]

启动 Herdr MCP（模型上下文协议）服务，供外部 Agent 操控 Herdr 工作区、终端、Agent 与窗口截图。

选项：
  --transport <http|stdio>  传输方式，默认 http
  --stdio                   等同于 --transport stdio
  --host <地址>             HTTP 监听地址，默认 127.0.0.1（或环境变量 HERDR_MCP_HOST）
  --port <端口>             HTTP 监听端口，默认 17420（或环境变量 HERDR_MCP_PORT）
  -h, --help                显示帮助信息

HTTP 端点：
  Streamable HTTP:  http://<host>:<port>/mcp
  Legacy SSE:       http://<host>:<port>/sse
  健康检查:         http://<host>:<port>/health
`;

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    transport: { type: "string" },
    stdio: { type: "boolean" },
    host: { type: "string" },
    port: { type: "string" },
    help: { type: "boolean", short: "h" },
  },
  allowPositionals: false,
});

if (values.help) {
  console.log(usage);
  process.exit(0);
}

const transport = values.stdio ? "stdio" : (values.transport || "http");
if (transport !== "http" && transport !== "stdio") {
  console.error(`不支持的传输方式：${transport}（仅支持 http 或 stdio）`);
  process.exit(1);
}

const hc = new HcClient();
const app = new HerdrAppClient();
const arc = new ArcSidebarClient();
const tools = createHerdrTools({ hc, app, arc });

const server = createMcpServer({
  name: "herdr-mcp",
  version: "0.2.0",
  instructions: "Use herdr_terminal action=list (optional workspace) to find terminals. Copy terminal exactly, including machine/ for remote targets. Create once with herdr_agent_start or herdr_terminal action=create (focus defaults false). For create/send, reuse a unique request_id on identical retries. After a wait timeout, read or wait again without resending. Use herdr_inspect for workspaces and agents, herdr_workspace to manage them, and herdr_close for all closes/removals.",
  tools,
});

let closing = false;

if (transport === "stdio") {
  const stdio = startStdioServer(server, {
    onClose: async () => {
      if (closing) return;
      closing = true;
      await hc.close().catch(() => {});
      process.exit(0);
    },
  });
  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, async () => {
      if (closing) return;
      closing = true;
      stdio.close();
      await hc.close().catch(() => {});
      process.exit(0);
    });
  }
} else {
  const host = values.host || process.env.HERDR_MCP_HOST || "127.0.0.1";
  const rawPort = values.port ?? process.env.HERDR_MCP_PORT ?? "17420";
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error(`无效端口号：${rawPort}`);
    process.exit(1);
  }
  const httpServer = await startHttpServer(server, { host, port });
  console.error(`[herdr-mcp] listening on ${httpServer.url} (sse: ${httpServer.sseUrl}, health: ${httpServer.healthUrl}, pid: ${process.pid})`);

  const shutdown = async () => {
    if (closing) return;
    closing = true;
    await httpServer.close().catch(() => {});
    await hc.close().catch(() => {});
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
