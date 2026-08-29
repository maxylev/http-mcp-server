"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const { createServer } = require("../index.js");

const PROTOCOL_VERSION = "2026-07-28";

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

function close(server) {
  return new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  });
}

function tasksMeta() {
  return {
    "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
    "io.modelcontextprotocol/clientCapabilities": {
      extensions: { "io.modelcontextprotocol/tasks": {} },
    },
  };
}

function request(port, path, method = "POST", body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data =
      body === undefined
        ? undefined
        : typeof body === "string"
          ? body
          : JSON.stringify(body);
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path,
        method,
        agent: false,
        headers: {
          ...headers,
          ...(data === undefined
            ? {}
            : {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(data),
              }),
        },
      },
      (res) => {
        let raw = "";
        res.on("data", (chunk) => (raw += chunk));
        res.on("end", () => {
          let parsed;
          try {
            parsed = raw ? JSON.parse(raw) : null;
          } catch {
            parsed = raw;
          }
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: parsed,
          });
        });
      },
    );
    req.on("error", reject);
    if (data !== undefined) req.write(data);
    req.end();
  });
}

async function rpcCall(port, method, params, headers = {}) {
  return request(
    port,
    "/mcp",
    "POST",
    { jsonrpc: "2.0", id: 1, method, params },
    headers,
  );
}

async function pollTask(port, taskId, predicate, timeout = 3000) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    const res = await rpcCall(port, "tasks/get", {
      taskId,
      _meta: tasksMeta(),
    });
    last = res.body.result;
    if (predicate(last)) return last;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`poll timeout, last state: ${JSON.stringify(last)}`);
}

async function withServer(fn) {
  const server = createServer();
  const port = await listen(server);
  try {
    return await fn(port);
  } finally {
    await close(server);
  }
}

test("initialize returns protocol version, capabilities and server info", async () => {
  await withServer(async (port) => {
    const res = await rpcCall(port, "initialize", {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers["mcp-protocol-version"], PROTOCOL_VERSION);
    assert.equal(res.body.result.resultType, "complete");
    assert.equal(res.body.result.protocolVersion, PROTOCOL_VERSION);
    assert.deepEqual(res.body.result.capabilities, { tools: {} });
    assert.equal(res.body.result.serverInfo.name, "http-mcp-server");
  });
});

test("server/discover advertises supported versions and the tasks extension", async () => {
  await withServer(async (port) => {
    const res = await rpcCall(port, "server/discover", {});
    assert.equal(res.status, 200);
    assert.equal(res.body.result.resultType, "complete");
    assert.ok(res.body.result.supportedVersions.includes(PROTOCOL_VERSION));
    assert.deepEqual(
      res.body.result.capabilities.extensions["io.modelcontextprotocol/tasks"],
      {},
    );
    assert.ok(res.body.result.instructions);
  });
});

test("tools/list returns all tools", async () => {
  await withServer(async (port) => {
    const res = await rpcCall(port, "tools/list", {});
    const names = res.body.result.tools.map((t) => t.name);
    assert.deepEqual(names, [
      "thx_echo",
      "thx_add",
      "thx_upper",
      "thx_time",
      "thx_slow_echo",
    ]);
  });
});

test("tools/list on /mcp-no-tools returns no tools", async () => {
  await withServer(async (port) => {
    const res = await request(port, "/mcp-no-tools", "POST", {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    });
    assert.deepEqual(res.body.result.tools, []);
  });
});

test("thx_echo echoes the text", async () => {
  await withServer(async (port) => {
    const res = await rpcCall(port, "tools/call", {
      name: "thx_echo",
      arguments: { text: "hello" },
    });
    assert.equal(res.body.result.content[0].text, "echo:hello");
    assert.equal(res.body.result.isError, false);
  });
});

test("thx_add sums numbers", async () => {
  await withServer(async (port) => {
    const res = await rpcCall(port, "tools/call", {
      name: "thx_add",
      arguments: { numbers: [1, 2, 3] },
    });
    assert.equal(res.body.result.content[0].text, "sum:6");
  });
});

test("thx_upper uppercases text", async () => {
  await withServer(async (port) => {
    const res = await rpcCall(port, "tools/call", {
      name: "thx_upper",
      arguments: { text: "hello" },
    });
    assert.equal(res.body.result.content[0].text, "upper:HELLO");
  });
});

test("thx_time returns an ISO 8601 timestamp", async () => {
  await withServer(async (port) => {
    const res = await rpcCall(port, "tools/call", { name: "thx_time" });
    const stamp = res.body.result.content[0].text.replace(/^time:/, "");
    assert.ok(!Number.isNaN(Date.parse(stamp)));
  });
});

test("tools/call with unknown tool returns an error", async () => {
  await withServer(async (port) => {
    const res = await rpcCall(port, "tools/call", { name: "nope" });
    assert.equal(res.body.error.code, -32602);
  });
});

test("thx_slow_echo without the tasks capability returns -32021", async () => {
  await withServer(async (port) => {
    const res = await rpcCall(port, "tools/call", {
      name: "thx_slow_echo",
      arguments: { text: "hi", delayMs: 1 },
    });
    assert.equal(res.body.error.code, -32021);
    assert.deepEqual(res.body.error.data.requiredCapabilities.extensions, {
      "io.modelcontextprotocol/tasks": {},
    });
  });
});

test("thx_slow_echo returns a task handle that completes", async () => {
  await withServer(async (port) => {
    const call = await rpcCall(port, "tools/call", {
      name: "thx_slow_echo",
      arguments: { text: "slow", delayMs: 50 },
      _meta: tasksMeta(),
    });
    assert.equal(call.body.result.resultType, "task");
    assert.equal(call.body.result.status, "working");
    assert.ok(call.body.result.taskId);
    assert.ok(call.body.result.pollIntervalMs > 0);

    const done = await pollTask(
      port,
      call.body.result.taskId,
      (t) => t.status === "completed",
    );
    assert.equal(done.result.content[0].text, "echo:slow");
  });
});

test("tasks/get with unknown taskId returns -32602", async () => {
  await withServer(async (port) => {
    const res = await rpcCall(port, "tasks/get", {
      taskId: "does-not-exist",
      _meta: tasksMeta(),
    });
    assert.equal(res.body.error.code, -32602);
  });
});

test("tasks/get without the tasks capability returns -32021", async () => {
  await withServer(async (port) => {
    const res = await rpcCall(port, "tasks/get", { taskId: "x" });
    assert.equal(res.body.error.code, -32021);
  });
});

test("tasks/cancel cancels a working task", async () => {
  await withServer(async (port) => {
    const call = await rpcCall(port, "tools/call", {
      name: "thx_slow_echo",
      arguments: { text: "never", delayMs: 5000 },
      _meta: tasksMeta(),
    });
    const taskId = call.body.result.taskId;

    const cancelled = await rpcCall(port, "tasks/cancel", {
      taskId,
      _meta: tasksMeta(),
    });
    assert.equal(cancelled.body.result.resultType, "complete");

    const state = await pollTask(port, taskId, (t) => t.status === "cancelled");
    assert.equal(state.status, "cancelled");
  });
});

test("thx_slow_echo with requireApproval waits for input and completes on accept", async () => {
  await withServer(async (port) => {
    const call = await rpcCall(port, "tools/call", {
      name: "thx_slow_echo",
      arguments: { text: "approved", delayMs: 20, requireApproval: true },
      _meta: tasksMeta(),
    });
    const taskId = call.body.result.taskId;

    const waiting = await pollTask(
      port,
      taskId,
      (t) => t.status === "input_required",
    );
    assert.equal(waiting.inputRequests.approval.method, "elicitation/create");
    assert.deepEqual(waiting.inputRequests.approval.params.requestedSchema, {
      type: "object",
      properties: { approved: { type: "boolean" } },
      required: ["approved"],
    });

    const ack = await rpcCall(port, "tasks/update", {
      taskId,
      inputResponses: {
        approval: { action: "accept", content: { input: { approved: true } } },
      },
      _meta: tasksMeta(),
    });
    assert.equal(ack.body.result.resultType, "complete");

    const done = await pollTask(port, taskId, (t) => t.status === "completed");
    assert.equal(done.result.content[0].text, "echo:approved");
    assert.equal(done.result.isError, false);
  });
});

test("thx_slow_echo completes with isError when approval is rejected", async () => {
  await withServer(async (port) => {
    const call = await rpcCall(port, "tools/call", {
      name: "thx_slow_echo",
      arguments: { text: "denied", delayMs: 20, requireApproval: true },
      _meta: tasksMeta(),
    });
    const taskId = call.body.result.taskId;

    await pollTask(port, taskId, (t) => t.status === "input_required");
    await rpcCall(port, "tasks/update", {
      taskId,
      inputResponses: {
        approval: { action: "reject", content: { input: { approved: false } } },
      },
      _meta: tasksMeta(),
    });

    const done = await pollTask(port, taskId, (t) => t.status === "completed");
    assert.equal(done.result.isError, true);
  });
});

test("MCP-Protocol-Version header must be supported", async () => {
  await withServer(async (port) => {
    const res = await rpcCall(
      port,
      "tools/list",
      {},
      { "MCP-Protocol-Version": "1999-01-01" },
    );
    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, -32022);
    assert.ok(res.body.error.data.supported.includes(PROTOCOL_VERSION));
  });
});

test("MCP-Protocol-Version header must match body _meta", async () => {
  await withServer(async (port) => {
    const res = await rpcCall(
      port,
      "tools/list",
      { _meta: tasksMeta() },
      { "MCP-Protocol-Version": "2025-11-25" },
    );
    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, -32020);
  });
});

test("Mcp-Method header must match the body method", async () => {
  await withServer(async (port) => {
    const res = await rpcCall(
      port,
      "tools/list",
      {},
      { "Mcp-Method": "tools/call" },
    );
    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, -32020);
  });
});

test("Mcp-Name header must match the tool name", async () => {
  await withServer(async (port) => {
    const res = await rpcCall(
      port,
      "tools/call",
      { name: "thx_echo", arguments: { text: "x" } },
      { "Mcp-Method": "tools/call", "Mcp-Name": "thx_add" },
    );
    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, -32020);
  });
});

test("Mcp-Name header on tasks/get must match the taskId", async () => {
  await withServer(async (port) => {
    const call = await rpcCall(port, "tools/call", {
      name: "thx_slow_echo",
      arguments: { text: "routed", delayMs: 1000 },
      _meta: tasksMeta(),
    });
    const taskId = call.body.result.taskId;

    const wrong = await rpcCall(
      port,
      "tasks/get",
      { taskId, _meta: tasksMeta() },
      { "Mcp-Method": "tasks/get", "Mcp-Name": "other-task" },
    );
    assert.equal(wrong.status, 400);
    assert.equal(wrong.body.error.code, -32020);

    const ok = await rpcCall(
      port,
      "tasks/get",
      { taskId, _meta: tasksMeta() },
      { "Mcp-Method": "tasks/get", "Mcp-Name": taskId },
    );
    assert.equal(ok.status, 200);
    assert.equal(ok.body.result.taskId, taskId);
  });
});

test("Base64-encoded Mcp-Name is decoded before comparison", async () => {
  await withServer(async (port) => {
    const encoded = `=?base64?${Buffer.from("thx_echo").toString("base64")}?=`;
    const res = await rpcCall(
      port,
      "tools/call",
      { name: "thx_echo", arguments: { text: "x" } },
      { "Mcp-Method": "tools/call", "Mcp-Name": encoded },
    );
    assert.equal(res.status, 200);
    assert.equal(res.body.result.content[0].text, "echo:x");
  });
});

test("requests without new-style headers are accepted (legacy compatibility)", async () => {
  await withServer(async (port) => {
    const res = await rpcCall(port, "initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.result.protocolVersion, "2025-11-25");
  });
});

test("unknown method returns 404 with method not found", async () => {
  await withServer(async (port) => {
    const res = await rpcCall(port, "unknown/method", {});
    assert.equal(res.status, 404);
    assert.equal(res.body.error.code, -32601);
  });
});

test("notifications/initialized is acknowledged with 202", async () => {
  await withServer(async (port) => {
    const res = await rpcCall(port, "notifications/initialized", {});
    assert.equal(res.status, 202);
  });
});

test("malformed JSON returns parse error", async () => {
  await withServer(async (port) => {
    const res = await request(port, "/mcp", "POST", "{not json");
    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, -32700);
  });
});

test("GET returns an SSE stream", async () => {
  await withServer(async (port) => {
    const res = await request(port, "/mcp", "GET");
    assert.equal(res.status, 200);
    assert.match(res.headers["content-type"], /text\/event-stream/);
    assert.match(res.body, /^event: message\ndata: \{\}\n\n$/);
  });
});
