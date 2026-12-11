/**
 * Interop: the official Tasks requester (`@modelcontextprotocol/ext-tasks`)
 * against Atelier's extension, over a 2026-07-28 connection. The requester
 * gets the task handle, polls `tasks/get` at the advertised interval, and
 * settles on the tool's result, or on `cancelled` after `tasks/cancel`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  Client,
  type ClientExtension,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import {
  createTaskSessionFromClient,
  type RawClientDispatch,
  resultFromTaskOutcome,
} from "@modelcontextprotocol/ext-tasks/client";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { NotFoundError } from "../../shared/errors.ts";
import { text } from "./format.ts";
import {
  type McpTaskState,
  McpTasks,
  TASKS_EXTENSION_ID,
} from "./task-extension.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((fn) => fn()));
});

const URL_ = "http://test.local/mcp";
const CLIENT_INFO = { name: "interop", version: "0" };
const CAPABILITIES = { extensions: { [TASKS_EXTENSION_ID]: {} } };

/** A server whose `bake` tool is the task `fake_1`, finishing on the third
 * `tasks/get`, or cancelled by `tasks/cancel`. */
function serve() {
  let polls = 0;
  let cancelled = false;
  const created = new Date().toISOString();
  const handler = createMcpHandler(
    () => {
      const tasks = new McpTasks(true);
      const server = new McpServer(
        { name: "atelier-server", version: "0" },
        { extensions: [tasks.extension] },
      );
      tasks.addSource({
        owns: (id) => id === "fake_1",
        ttlMs: 60_000,
        pollIntervalMs: 10,
        get: async (id): Promise<McpTaskState> => {
          if (id !== "fake_1") throw new NotFoundError("Task", id);
          const base = { createdAt: created, lastUpdatedAt: created };
          if (cancelled) return { ...base, status: "cancelled" };
          polls++;
          return polls < 4
            ? { ...base, status: "working", statusMessage: `step ${polls}` }
            : { ...base, status: "completed", result: text({ baked: true }) };
        },
        cancel: async () => {
          cancelled = true;
        },
      });
      server.registerTool(
        "bake",
        { inputSchema: z.object({}) },
        async (_args, ctx) =>
          tasks.offered(ctx)
            ? tasks.handle("fake_1", text({ status: "started" }))
            : text({ baked: true }),
      );
      return server;
    },
    { legacy: "reject" },
  );
  cleanups.push(() => handler.close());
  return handler;
}

/** The host's raw request path the requester needs for task wire shapes the
 * SDK client won't send: one JSON-RPC POST with the standard headers. */
function rawDispatchTo(handler: ReturnType<typeof serve>): RawClientDispatch {
  let id = 1_000;
  return async (request) => {
    const { method, params } = request as {
      method: string;
      params: Record<string, unknown>;
    };
    const name = method === "tools/call" ? params.name : params.taskId;
    const res = await handler.fetch(
      new Request(URL_, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": method,
          ...(typeof name === "string" ? { "mcp-name": name } : {}),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: id++, method, params }),
      }),
    );
    const message = (await res.json()) as
      | { error: { code: number; message: string } }
      | { result: Record<string, never> };
    return "error" in message
      ? { kind: "error", error: message.error }
      : { kind: "result", result: message.result };
  };
}

async function session() {
  const handler = serve();
  // Declares the extension, so the connection's envelope carries it.
  const tasksExtension: ClientExtension = {
    id: TASKS_EXTENSION_ID,
    setup: (ctx) => ctx.acceptResultType("tools/call", "task"),
  };
  const client = new Client(CLIENT_INFO, {
    versionNegotiation: { mode: { pin: "2026-07-28" } },
    extensions: [tasksExtension],
  });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(URL_), {
      fetch: (url, init) => handler.fetch(new Request(String(url), init)),
    }),
  );
  const tasks = createTaskSessionFromClient(client, {
    endpointId: "atelier",
    rawDispatch: rawDispatchTo(handler),
    v2RequestFraming: {
      protocolVersion: "2026-07-28",
      clientInfo: CLIENT_INFO,
      clientCapabilities: CAPABILITIES,
    },
  });
  cleanups.push(async () => {
    await tasks.close();
    await client.close();
  });
  return tasks;
}

describe("the ext-tasks requester", () => {
  test("follows a task to the tool's result", async () => {
    const tasks = await session();
    const execution = await tasks.callTool("bake", {});
    const { outcome } = await execution.settle();
    const result = resultFromTaskOutcome(outcome);
    expect(result).toMatchObject({
      content: [{ type: "text", text: '{"baked":true}' }],
      structuredContent: { baked: true },
    });
  });

  test("cancels a task", async () => {
    const tasks = await session();
    const execution = await tasks.callTool("bake", {});
    await execution.cancel();
    const { outcome } = await execution.settle();
    expect(outcome.status).toBe("cancelled");
  });
});
