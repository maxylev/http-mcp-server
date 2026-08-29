#!/usr/bin/env node
"use strict";

const http = require("http");
const crypto = require("crypto");

const PORT = Number(process.env.PORT) || 8456;
const HOST = process.env.HOST || "127.0.0.1";
const PROTOCOL_VERSION = "2026-07-28";
const SUPPORTED_VERSIONS = [
  "2026-07-28",
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
];
const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";
const DEFAULT_TASK_TTL_MS = 60 * 60 * 1000;
const DEFAULT_POLL_INTERVAL_MS = 100;
const MAX_TASK_DELAY_MS = 60 * 1000;

const TOOLS = [
  {
    name: "thx_echo",
    description: "Echoes the given text back",
    inputSchema: {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
    },
  },
  {
    name: "thx_add",
    description: "Sums the given numbers",
    inputSchema: {
      type: "object",
      properties: {
        numbers: {
          type: "array",
          items: { type: "number" },
          minItems: 1,
        },
      },
      required: ["numbers"],
    },
  },
  {
    name: "thx_upper",
    description: "Uppercases the given text",
    inputSchema: {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
    },
  },
  {
    name: "thx_time",
    description: "Returns the current UTC time as an ISO 8601 timestamp",
    inputSchema: { type: "object" },
  },
  {
    name: "thx_slow_echo",
    description:
      "Echoes the given text after a delay. Runs as an MCP task: the call returns a task handle, " +
      "the client polls tasks/get until the task is completed. Set requireApproval to pause for " +
      "an elicitation before echoing.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string" },
        delayMs: {
          type: "number",
          minimum: 0,
          maximum: MAX_TASK_DELAY_MS,
          default: 500,
        },
        requireApproval: { type: "boolean", default: false },
      },
      required: ["text"],
    },
  },
];

function serverInfo() {
  return {
    name: "http-mcp-server",
    version: require("./package.json").version,
  };
}

function rpc(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function rpcError(id, code, message, data) {
  return {
    jsonrpc: "2.0",
    id,
    error: { code, message, ...(data !== undefined && { data }) },
  };
}

function completeResult(extra) {
  return {
    resultType: "complete",
    _meta: { "io.modelcontextprotocol/serverInfo": serverInfo() },
    ...extra,
  };
}

function taskResult(task, creation = false) {
  return {
    resultType: creation ? "task" : "complete",
    taskId: task.taskId,
    status: task.status,
    ...(task.statusMessage !== undefined && {
      statusMessage: task.statusMessage,
    }),
    createdAt: task.createdAt,
    lastUpdatedAt: task.lastUpdatedAt,
    ttlMs: task.ttlMs,
    pollIntervalMs: task.pollIntervalMs,
    ...(task.status === "input_required" && {
      inputRequests: task.inputRequests,
    }),
    ...(task.status === "completed" && { result: task.result }),
    ...(task.status === "failed" && { error: task.error }),
  };
}

function decodeMcpName(value) {
  const match = /^=\?base64\?(.+)\?=$/.exec(value);
  if (!match) return value;
  try {
    return Buffer.from(match[1], "base64").toString("utf8");
  } catch {
    return value;
  }
}

function expectedMcpName(msg) {
  const params = msg.params || {};
  switch (msg.method) {
    case "tools/call":
      return params.name;
    case "resources/read":
      return params.uri;
    case "tasks/get":
    case "tasks/update":
    case "tasks/cancel":
      return params.taskId;
    default:
      return undefined;
  }
}

function validateHeaders(headers, msg) {
  const headerVersion = headers["mcp-protocol-version"];
  const headerMethod = headers["mcp-method"];
  const headerName = headers["mcp-name"];
  const meta = msg.params?._meta || {};
  const bodyVersion = meta["io.modelcontextprotocol/protocolVersion"];

  if (headerVersion !== undefined) {
    if (!SUPPORTED_VERSIONS.includes(headerVersion)) {
      return rpcError(msg.id, -32022, "Unsupported protocol version", {
        supported: SUPPORTED_VERSIONS,
        requested: headerVersion,
      });
    }
    if (bodyVersion !== undefined && bodyVersion !== headerVersion) {
      return rpcError(
        msg.id,
        -32020,
        `Header mismatch: MCP-Protocol-Version '${headerVersion}' does not match body value '${bodyVersion}'`,
      );
    }
  }

  if (headerMethod !== undefined && headerMethod !== msg.method) {
    return rpcError(
      msg.id,
      -32020,
      `Header mismatch: Mcp-Method header value '${headerMethod}' does not match body value '${msg.method}'`,
    );
  }

  if (
    headerName !== undefined &&
    decodeMcpName(headerName) !== expectedMcpName(msg)
  ) {
    return rpcError(
      msg.id,
      -32020,
      `Header mismatch: Mcp-Name header value '${headerName}' does not match body value '${expectedMcpName(msg)}'`,
    );
  }

  return null;
}

function clientCapabilities(msg) {
  return (
    msg.params?._meta?.["io.modelcontextprotocol/clientCapabilities"] || {}
  );
}

function hasTasksCapability(msg) {
  return Boolean(clientCapabilities(msg).extensions?.[TASKS_EXTENSION]);
}

function textResult(text, isError = false) {
  return completeResult({ content: [{ type: "text", text }], isError });
}

function callTool(msg) {
  const { name, arguments: args = {} } = msg.params || {};

  switch (name) {
    case "thx_echo":
      return rpc(msg.id, textResult(`echo:${args.text ?? ""}`));
    case "thx_add": {
      const numbers = args.numbers ?? [];
      const sum = numbers.reduce((acc, n) => acc + Number(n), 0);
      return rpc(msg.id, textResult(`sum:${sum}`));
    }
    case "thx_upper":
      return rpc(
        msg.id,
        textResult(`upper:${String(args.text ?? "").toUpperCase()}`),
      );
    case "thx_time":
      return rpc(msg.id, textResult(`time:${new Date().toISOString()}`));
    case "thx_slow_echo":
      return createSlowEchoTask(msg);
    default:
      return rpcError(msg.id, -32602, `unknown tool: ${name}`);
  }
}

function createSlowEchoTask(msg) {
  if (!hasTasksCapability(msg)) {
    return rpcError(msg.id, -32021, "Missing required client capability", {
      requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } },
    });
  }

  const {
    text = "",
    delayMs = 500,
    requireApproval = false,
  } = msg.params?.arguments || {};
  const delay = Math.max(0, Math.min(Number(delayMs) || 0, MAX_TASK_DELAY_MS));

  const task = store.create({
    status: "working",
    statusMessage: `echoing '${text}' in ${delay}ms`,
    ttlMs: DEFAULT_TASK_TTL_MS,
    pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
  });
  task.echoText = text;

  if (requireApproval) {
    task.timer = setTimeout(() => {
      task.moveTo("input_required", {
        statusMessage: "approval required before echoing",
        inputRequests: {
          approval: {
            method: "elicitation/create",
            params: {
              mode: "form",
              message: `Approve echoing: "${text}"`,
              requestedSchema: {
                type: "object",
                properties: { approved: { type: "boolean" } },
                required: ["approved"],
              },
            },
          },
        },
      });
    }, delay);
  } else {
    task.timer = setTimeout(() => {
      task.complete(textResult(`echo:${text}`));
    }, delay);
  }
  task.timer.unref();

  return rpc(msg.id, taskResult(task, true));
}

class TaskRecord {
  constructor(store, seed) {
    this.store = store;
    this.taskId = crypto.randomUUID();
    this.status = seed.status;
    this.statusMessage = seed.statusMessage;
    this.createdAt = new Date().toISOString();
    this.lastUpdatedAt = this.createdAt;
    this.ttlMs = seed.ttlMs;
    this.pollIntervalMs = seed.pollIntervalMs;
    this.inputRequests = {};
    this.responses = {};
    this.result = undefined;
    this.error = undefined;
    this.timer = undefined;
    this.cancelRequested = false;
  }

  touch() {
    this.lastUpdatedAt = new Date().toISOString();
  }

  moveTo(status, patch = {}) {
    this.status = status;
    Object.assign(this, patch);
    this.touch();
    this.store.pruneIfExpired(this);
  }

  complete(result) {
    if (this.cancelRequested) return this.cancel();
    this.inputRequests = {};
    this.moveTo("completed", { result });
  }

  fail(error) {
    this.moveTo("failed", { error });
  }

  cancel() {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.inputRequests = {};
    this.moveTo("cancelled", { statusMessage: "task cancelled by client" });
  }

  expired() {
    return Date.now() - new Date(this.createdAt).getTime() > this.ttlMs;
  }

  answer(inputResponses = {}) {
    let progressed = false;
    for (const [key, response] of Object.entries(inputResponses)) {
      if (key in this.inputRequests && !(key in this.responses)) {
        this.responses[key] = response;
        progressed = true;
      }
    }
    if (!progressed) return;

    const allAnswered = Object.keys(this.inputRequests).every(
      (k) => k in this.responses,
    );
    if (allAnswered && this.status === "input_required") {
      this.handleResponses();
    }
    this.touch();
  }

  handleResponses() {
    const response = this.responses.approval;
    const approved =
      response?.action === "accept" &&
      response?.content?.input?.approved === true;
    this.inputRequests = {};
    this.responses = {};
    this.moveTo("working", {
      statusMessage: approved ? "approval received, echoing" : "rejected",
    });
    this.timer = setTimeout(() => {
      if (approved) {
        this.complete(textResult(`echo:${this.echoText}`));
      } else {
        this.complete(textResult(`echo rejected for '${this.echoText}'`, true));
      }
    }, 50);
    this.timer.unref();
  }
}

class TaskStore {
  constructor() {
    this.tasks = new Map();
    this.sweep = setInterval(() => this.pruneExpired(), 60 * 1000);
    this.sweep.unref();
  }

  create(seed) {
    const task = new TaskRecord(this, seed);
    this.tasks.set(task.taskId, task);
    return task;
  }

  get(taskId) {
    const task = this.tasks.get(taskId);
    if (!task)
      return {
        error: rpcError(
          null,
          -32602,
          "Failed to retrieve task: Task not found",
        ),
      };
    if (task.expired()) {
      this.pruneIfExpired(task);
      return {
        error: rpcError(
          null,
          -32602,
          "Failed to retrieve task: Task has expired",
        ),
      };
    }
    return { task };
  }

  pruneIfExpired(task) {
    if (task.expired()) {
      if (task.timer !== undefined) clearTimeout(task.timer);
      this.tasks.delete(task.taskId);
    }
  }

  pruneExpired() {
    for (const task of this.tasks.values()) {
      if (task.expired()) this.pruneIfExpired(task);
    }
  }

  dispose() {
    clearInterval(this.sweep);
    for (const task of this.tasks.values()) {
      if (task.timer !== undefined) clearTimeout(task.timer);
    }
    this.tasks.clear();
  }
}

let store;

function handleRequest(req, res) {
  const path = new URL(req.url, `http://${HOST}:${PORT}`).pathname;
  const noTools = path === "/mcp-no-tools";

  if (req.method === "GET") {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write("event: message\ndata: {}\n\n");
    return res.end();
  }

  if (req.method !== "POST") {
    res.writeHead(405, { "Content-Type": "application/json" });
    return res.end(
      JSON.stringify(rpcError(null, -32600, "method not allowed")),
    );
  }

  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    let msg;
    try {
      msg = JSON.parse(body);
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      return res.end(JSON.stringify(rpcError(null, -32700, "parse error")));
    }

    if (msg.method === "notifications/initialized") {
      res.writeHead(202, { "Content-Type": "application/json" });
      return res.end();
    }

    const headerError = validateHeaders(req.headers, msg);
    if (headerError) {
      res.writeHead(400, { "Content-Type": "application/json" });
      return res.end(JSON.stringify(headerError));
    }

    let response;
    let status = 200;

    if (msg.method === "server/discover") {
      response = rpc(
        msg.id,
        completeResult({
          supportedVersions: SUPPORTED_VERSIONS,
          capabilities: {
            extensions: { [TASKS_EXTENSION]: {} },
            tools: {},
          },
          ttlMs: 0,
          cacheScope: "public",
          instructions:
            "http-mcp-server exposes synchronous echo/arithmetic tools and the thx_slow_echo task tool. " +
            "Clients declaring the io.modelcontextprotocol/tasks extension capability receive a task handle " +
            "for thx_slow_echo and poll tasks/get until completion.",
        }),
      );
    } else if (msg.method === "initialize") {
      response = rpc(
        msg.id,
        completeResult({
          protocolVersion: msg.params?.protocolVersion || PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: serverInfo(),
        }),
      );
    } else if (msg.method === "ping") {
      response = rpc(msg.id, completeResult({}));
    } else if (msg.method === "tools/list") {
      response = rpc(msg.id, completeResult({ tools: noTools ? [] : TOOLS }));
    } else if (msg.method === "tools/call") {
      response = callTool(msg);
    } else if (msg.method === "tasks/get") {
      response = handleTaskGet(msg);
    } else if (msg.method === "tasks/update") {
      response = handleTaskUpdate(msg);
    } else if (msg.method === "tasks/cancel") {
      response = handleTaskCancel(msg);
    } else {
      status = 404;
      response = rpcError(msg.id, -32601, "method not found");
    }

    res.writeHead(status, {
      "Content-Type": "application/json",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
    });
    res.end(JSON.stringify(response));
  });
}

function handleTaskGet(msg) {
  if (!hasTasksCapability(msg)) {
    return rpcError(msg.id, -32021, "Missing required client capability", {
      requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } },
    });
  }
  const { taskId } = msg.params || {};
  if (typeof taskId !== "string" || !taskId) {
    return rpcError(msg.id, -32602, "Invalid params: taskId is required");
  }
  const { task, error } = store.get(taskId);
  return error
    ? rpcError(msg.id, error.error.code, error.error.message)
    : rpc(msg.id, taskResult(task));
}

function handleTaskUpdate(msg) {
  if (!hasTasksCapability(msg)) {
    return rpcError(msg.id, -32021, "Missing required client capability", {
      requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } },
    });
  }
  const { taskId, inputResponses = {} } = msg.params || {};
  if (typeof taskId !== "string" || !taskId) {
    return rpcError(msg.id, -32602, "Invalid params: taskId is required");
  }
  const { task, error } = store.get(taskId);
  if (error) return rpcError(msg.id, error.error.code, error.error.message);
  task.answer(inputResponses);
  return rpc(msg.id, completeResult({}));
}

function handleTaskCancel(msg) {
  if (!hasTasksCapability(msg)) {
    return rpcError(msg.id, -32021, "Missing required client capability", {
      requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } },
    });
  }
  const { taskId } = msg.params || {};
  if (typeof taskId !== "string" || !taskId) {
    return rpcError(msg.id, -32602, "Invalid params: taskId is required");
  }
  const { task, error } = store.get(taskId);
  if (error) return rpcError(msg.id, error.error.code, error.error.message);
  if (!["completed", "failed", "cancelled"].includes(task.status)) {
    task.cancelRequested = true;
    task.cancel();
  }
  return rpc(msg.id, completeResult({}));
}

function createServer() {
  store = new TaskStore();
  const server = http.createServer(handleRequest);
  server.on("close", () => store.dispose());
  return server;
}

if (require.main === module) {
  const server = createServer();
  server.listen(PORT, HOST, () => {
    console.log(`http-mcp-server listening on http://${HOST}:${PORT}/mcp`);
  });
}

module.exports = { createServer, TOOLS, PROTOCOL_VERSION, SUPPORTED_VERSIONS };
