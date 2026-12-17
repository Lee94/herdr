import { randomUUID } from "node:crypto";
import http from "node:http";

const SUPPORTED_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const DEFAULT_VERSION = "2025-06-18";
const MAX_BODY_BYTES = 4 * 1024 * 1024;

function jsonRpcError(id, code, message, data = undefined) {
  const err = { code, message };
  if (data !== undefined) err.data = data;
  return { jsonrpc: "2.0", id: id ?? null, error: err };
}

function jsonRpcResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function isAllowedOrigin(origin) {
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    return parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "::1" || parsed.hostname === "[::1]";
  } catch {
    return false;
  }
}

async function readBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error("请求体超过限制。"), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export function createMcpServer({ name = "herdr-mcp", version = "0.1.0", instructions = "", tools = [] }) {
  const toolMap = new Map();
  for (const tool of tools) {
    toolMap.set(tool.name, tool);
  }

  const toolDefinitions = tools.map(({ name: toolName, title, description, inputSchema, annotations }) => ({
    name: toolName,
    ...(title ? { title } : {}),
    description,
    inputSchema,
    ...(annotations ? { annotations } : {}),
  }));

  async function handleOne(message) {
    if (!message || typeof message !== "object" || message.jsonrpc !== "2.0") {
      return jsonRpcError(message?.id ?? null, -32600, "Invalid Request: expected JSON-RPC 2.0 object.");
    }

    const { id, method, params } = message;
    const isNotification = id === undefined;

    if (typeof method !== "string") {
      // Client response to server request or malformed message
      return isNotification ? null : jsonRpcError(id, -32600, "Invalid Request: missing method.");
    }

    if (method === "notifications/initialized" || method === "notifications/cancelled" || method.startsWith("notifications/")) {
      return null;
    }

    if (method === "initialize") {
      const requested = typeof params?.protocolVersion === "string" ? params.protocolVersion : DEFAULT_VERSION;
      const protocolVersion = SUPPORTED_VERSIONS.includes(requested) ? requested : DEFAULT_VERSION;
      const result = {
        protocolVersion,
        capabilities: {
          tools: { listChanged: false },
        },
        serverInfo: { name, version },
        ...(instructions ? { instructions } : {}),
      };
      return isNotification ? null : jsonRpcResult(id, result);
    }

    if (method === "ping") {
      return isNotification ? null : jsonRpcResult(id, {});
    }

    if (method === "tools/list") {
      return isNotification ? null : jsonRpcResult(id, { tools: toolDefinitions });
    }

    if (method === "tools/call") {
      const toolName = params?.name;
      const toolArgs = params?.arguments ?? {};
      if (typeof toolName !== "string" || !toolName) {
        return isNotification ? null : jsonRpcError(id, -32602, "Invalid params: missing tool name.");
      }
      if (toolArgs === null || typeof toolArgs !== "object" || Array.isArray(toolArgs)) {
        return isNotification ? null : jsonRpcError(id, -32602, "Invalid params: arguments must be an object.");
      }
      const tool = toolMap.get(toolName);
      if (!tool) {
        return isNotification ? null : jsonRpcError(id, -32602, `Unknown tool: ${toolName}`);
      }
      try {
        const result = await tool.execute(toolArgs);
        return isNotification ? null : jsonRpcResult(id, result);
      } catch (error) {
        const text = String(error?.message ?? error);
        return isNotification ? null : jsonRpcResult(id, {
          content: [{ type: "text", text }],
          isError: true,
        });
      }
    }

    if (method === "resources/list") {
      return isNotification ? null : jsonRpcResult(id, { resources: [] });
    }

    if (method === "prompts/list") {
      return isNotification ? null : jsonRpcResult(id, { prompts: [] });
    }

    return isNotification ? null : jsonRpcError(id, -32601, `Method not found: ${method}`);
  }

  async function handleMessage(payload) {
    if (Array.isArray(payload)) {
      if (!payload.length) return jsonRpcError(null, -32600, "Invalid Request: empty batch.");
      const replies = [];
      for (const item of payload) {
        const reply = await handleOne(item);
        if (reply !== null) replies.push(reply);
      }
      return replies.length ? replies : null;
    }
    return handleOne(payload);
  }

  return { name, version, tools: toolDefinitions, handleMessage };
}

export function startStdioServer(mcpServer, { input = process.stdin, output = process.stdout, onClose = null } = {}) {
  let buffer = "";
  const pending = new Set();

  async function dispatch(line) {
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      return jsonRpcError(null, -32700, "Parse error");
    }
    try {
      return await mcpServer.handleMessage(parsed);
    } catch (error) {
      return jsonRpcError(parsed?.id, -32603, error.message);
    }
  }

  function submit(line) {
    if (!line.trim()) return;
    const request = dispatch(line).then(reply => {
      if (reply === null || output.destroyed) return;
      return new Promise(resolve => output.write(JSON.stringify(reply) + "\n", resolve));
    }).finally(() => pending.delete(request));
    pending.add(request);
  }

  const onData = (chunk) => {
    const lines = (buffer + chunk).split("\n");
    buffer = lines.pop();
    for (const line of lines) submit(line);
  };

  const onEnd = async () => {
    submit(buffer);
    await Promise.allSettled(pending);
    await onClose?.();
  };

  input.setEncoding("utf8");
  input.on("data", onData);
  input.on("end", onEnd);

  return {
    close() {
      input.off("data", onData);
      input.off("end", onEnd);
    },
  };
}

export async function startHttpServer(mcpServer, { host = "127.0.0.1", port = 17420 } = {}) {
  const startedAt = Date.now();
  const streamableSessions = new Map(); // sessionId -> { createdAt, streams: Set<res> }
  const legacySseSessions = new Map(); // sessionId -> { res, heartbeat }

  const server = http.createServer(async (req, res) => {
    const origin = req.headers.origin;
    if (!isAllowedOrigin(origin)) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Forbidden origin" }));
      return;
    }

    const url = new URL(req.url || "/", `http://${req.headers.host || `${host}:${port}`}`);
    const pathname = url.pathname;

    // Health check
    if (pathname === "/health" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        ok: true,
        name: mcpServer.name,
        version: mcpServer.version,
        tools: mcpServer.tools.length,
        pid: process.pid,
        uptimeMs: Date.now() - startedAt,
        endpoints: { mcp: "/mcp", sse: "/sse" },
      }));
      return;
    }

    // Streamable HTTP endpoint: /mcp
    if (pathname === "/mcp") {
      if (req.method === "DELETE") {
        const sessionId = req.headers["mcp-session-id"];
        if (typeof sessionId === "string" && streamableSessions.has(sessionId)) {
          const session = streamableSessions.get(sessionId);
          for (const stream of session.streams) {
            try { stream.end(); } catch {}
          }
          streamableSessions.delete(sessionId);
        }
        res.writeHead(204);
        res.end();
        return;
      }

      if (req.method === "GET") {
        const accept = String(req.headers.accept ?? "");
        if (!accept.includes("text/event-stream")) {
          res.writeHead(405, { "Content-Type": "application/json", Allow: "POST, GET, DELETE" });
          res.end(JSON.stringify({ error: "Method Not Allowed: Accept text/event-stream for GET /mcp" }));
          return;
        }
        const sessionId = typeof req.headers["mcp-session-id"] === "string" ? req.headers["mcp-session-id"] : null;
        if (sessionId && !streamableSessions.has(sessionId)) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Unknown MCP session" }));
          return;
        }
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
          ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}),
        });
        res.write(": connected\n\n");
        const session = sessionId ? streamableSessions.get(sessionId) : null;
        session?.streams.add(res);
        const timer = setInterval(() => {
          try { res.write(": ping\n\n"); } catch {}
        }, 25_000);
        req.on("close", () => {
          clearInterval(timer);
          session?.streams.delete(res);
        });
        return;
      }

      if (req.method === "POST") {
        let rawBody;
        try {
          rawBody = await readBody(req);
        } catch (error) {
          res.writeHead(error.statusCode || 400, { "Content-Type": "application/json" });
          res.end(JSON.stringify(jsonRpcError(null, -32700, error.message)));
          return;
        }

        let payload;
        try {
          payload = JSON.parse(rawBody);
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify(jsonRpcError(null, -32700, "Parse error")));
          return;
        }

        const isInit = !Array.isArray(payload) && payload?.method === "initialize";
        let sessionId = typeof req.headers["mcp-session-id"] === "string" ? req.headers["mcp-session-id"] : null;

        if (!isInit && sessionId && !streamableSessions.has(sessionId)) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify(jsonRpcError(payload?.id ?? null, -32001, "Unknown or expired MCP session. Re-initialize.")));
          return;
        }

        if (isInit) {
          sessionId = randomUUID();
          streamableSessions.set(sessionId, { createdAt: Date.now(), streams: new Set() });
        }

        const reply = await mcpServer.handleMessage(payload);
        const headers = {};
        if (sessionId) headers["Mcp-Session-Id"] = sessionId;

        if (reply === null) {
          res.writeHead(202, headers);
          res.end();
          return;
        }

        const accept = String(req.headers.accept ?? "");
        const prefersOnlySse = accept.includes("text/event-stream") && !accept.includes("application/json") && !accept.includes("*/*");
        if (prefersOnlySse) {
          res.writeHead(200, { ...headers, "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
          res.write(`event: message\ndata: ${JSON.stringify(reply)}\n\n`);
          res.end();
          return;
        }

        res.writeHead(200, { ...headers, "Content-Type": "application/json" });
        res.end(JSON.stringify(reply));
        return;
      }

      res.writeHead(405, { "Content-Type": "application/json", Allow: "POST, GET, DELETE" });
      res.end(JSON.stringify({ error: "Method Not Allowed" }));
      return;
    }

    // Legacy HTTP+SSE compatibility: GET /sse + POST /messages?sessionId=...
    if (pathname === "/sse" && req.method === "GET") {
      const sessionId = randomUUID();
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.write(`event: endpoint\ndata: /messages?sessionId=${sessionId}\n\n`);
      const heartbeat = setInterval(() => {
        try { res.write(": ping\n\n"); } catch {}
      }, 25_000);
      legacySseSessions.set(sessionId, { res, heartbeat });
      req.on("close", () => {
        clearInterval(heartbeat);
        legacySseSessions.delete(sessionId);
      });
      return;
    }

    if (pathname === "/messages" && req.method === "POST") {
      const sessionId = url.searchParams.get("sessionId");
      const session = sessionId ? legacySseSessions.get(sessionId) : null;
      if (!session) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Unknown SSE session" }));
        return;
      }
      let payload;
      try {
        payload = JSON.parse(await readBody(req));
      } catch (error) {
        res.writeHead(error.statusCode || 400, { "Content-Type": "application/json" });
        res.end(JSON.stringify(jsonRpcError(null, -32700, "Parse error")));
        return;
      }
      res.writeHead(202, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ accepted: true }));

      const reply = await mcpServer.handleMessage(payload);
      if (reply !== null && legacySseSessions.has(sessionId)) {
        try {
          session.res.write(`event: message\ndata: ${JSON.stringify(reply)}\n\n`);
        } catch {}
      }
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not Found", endpoints: ["/mcp", "/sse", "/health"] }));
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address();
  const actualPort = typeof address === "object" && address ? address.port : port;

  return {
    host,
    port: actualPort,
    url: `http://${host}:${actualPort}/mcp`,
    sseUrl: `http://${host}:${actualPort}/sse`,
    healthUrl: `http://${host}:${actualPort}/health`,
    async close() {
      for (const session of streamableSessions.values()) {
        for (const stream of session.streams) {
          try { stream.end(); } catch {}
        }
      }
      streamableSessions.clear();
      for (const session of legacySseSessions.values()) {
        clearInterval(session.heartbeat);
        try { session.res.end(); } catch {}
      }
      legacySseSessions.clear();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
