/**
 * Shared harness for MCP tool tests: a real MCP client/server pair over the
 * in-memory transport, so arguments go through the same zod validation and
 * results through the same `text()` serialization a real client sees.
 * `connectModernMcp` is the same for a 2026-07-28 client, which may use the
 * Tasks extension.
 */
import { expect } from "bun:test";
import { Client } from "@modelcontextprotocol/client";
import {
  createMcpHandler,
  InMemoryTransport,
  McpServer,
} from "@modelcontextprotocol/server";
import { McpTasks, TASKS_EXTENSION_ID } from "../task-extension.ts";

/** The tasks of a 2025-era server: the tools register their sources, and
 * nothing is ever offered as a task. */
export function legacyTasks(): McpTasks {
  return new McpTasks(false);
}

export interface ToolResult {
  isError: boolean;
  /** The parsed JSON payload. */
  data: // biome-ignore lint/suspicious/noExplicitAny: tests poke at arbitrary shapes
  any;
  /** The payload exactly as the client receives it. */
  raw: string;
}

function parseJson(raw: string): ToolResult["data"] {
  try {
    return JSON.parse(raw || "null");
  } catch {
    return undefined;
  }
}

/** A JSON-RPC answer: `result` or `error`, and the HTTP status it came
 * with. */
export interface RpcAnswer {
  status: number;
  // biome-ignore lint/suspicious/noExplicitAny: tests poke at arbitrary shapes
  result?: any;
  error?: { code: number; message: string; data?: unknown };
}

/** The response's JSON-RPC message: the body, or the event stream's first
 * message. */
async function readRpc(res: Response): Promise<RpcAnswer> {
  const body = await res.text();
  const json = res.headers.get("content-type")?.includes("text/event-stream")
    ? body
        .split("\n")
        .find((line) => line.startsWith("data:"))
        ?.slice(5)
    : body;
  return { status: res.status, ...JSON.parse(json || "{}") };
}

/**
 * A 2026-07-28 client of a fresh server per request (`createMcpHandler`,
 * as `/mcp` serves it), framing requests as the SDK's Streamable HTTP client
 * does: the `_meta` envelope, and the `MCP-Protocol-Version`, `Mcp-Method`
 * and `Mcp-Name` headers. The client declares the Tasks extension unless a
 * call says `{ tasks: false }`.
 */
export function connectModernMcp(
  register: (server: McpServer, tasks: McpTasks) => void,
) {
  const handler = createMcpHandler(
    () => {
      const tasks = new McpTasks(true);
      const server = new McpServer(
        { name: "test", version: "0" },
        { extensions: [tasks.extension] },
      );
      register(server, tasks);
      return server;
    },
    { legacy: "reject" },
  );
  let nextId = 1;

  async function rpc(
    method: string,
    params: Record<string, unknown> = {},
    { tasks = true }: { tasks?: boolean } = {},
  ): Promise<RpcAnswer> {
    const name = method === "tools/call" ? params.name : params.taskId;
    const capabilities = tasks
      ? { extensions: { [TASKS_EXTENSION_ID]: {} } }
      : {};
    const res = await handler.fetch(
      new Request("http://test.local/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": method,
          ...(typeof name === "string" ? { "mcp-name": name } : {}),
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: nextId++,
          method,
          params: {
            ...params,
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientInfo": {
                name: "test",
                version: "0",
              },
              "io.modelcontextprotocol/clientCapabilities": capabilities,
            },
          },
        }),
      }),
    );
    return readRpc(res);
  }

  return {
    rpc,
    /** `tools/call`: the task handle as `task`, or the tool's own result. */
    async call(
      name: string,
      args: Record<string, unknown> = {},
      options?: { tasks?: boolean },
    ) {
      const answer = await rpc(
        "tools/call",
        { name, arguments: args },
        options,
      );
      if (answer.error) throw new Error(JSON.stringify(answer.error));
      const { result } = answer;
      if (result.resultType === "task") return { task: result };
      return { result, data: parseJson(result.content?.[0]?.text ?? "") };
    },
    /** `tasks/get` until the task leaves `working`. */
    async settle(taskId: string) {
      for (let i = 0; i < 400; i++) {
        const { result, error } = await rpc("tasks/get", { taskId });
        if (error) throw new Error(JSON.stringify(error));
        if (result.status !== "working") return result;
        await Bun.sleep(5);
      }
      throw new Error(`task ${taskId} is still working`);
    },
    close: () => handler.close(),
  };
}

export async function connectMcp(register: (server: McpServer) => void) {
  const server = new McpServer({ name: "test", version: "0" });
  register(server);
  const client = new Client({ name: "test-client", version: "0" });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  // As a real client does first: the SDK client checks a result's
  // `structuredContent` against the tool's `outputSchema` only for the tools
  // it has listed, so each call below fails on an output its schema refuses.
  await client.listTools();

  return {
    async call(
      name: string,
      args: Record<string, unknown> = {},
    ): Promise<ToolResult> {
      const result = await client.callTool({ name, arguments: args });
      const [block] = result.content as { type: string; text: string }[];
      const raw = block?.text ?? "";
      // Tool results are JSON; the SDK's own input-validation errors (bad
      // enum, wrong type) are plain `MCP error …` text, kept in `raw`.
      const data = parseJson(raw);
      // The structured mirror always carries the same data as the text.
      if (result.structuredContent !== undefined) {
        expect(result.structuredContent).toEqual(data);
      }
      return { isError: result.isError === true, data, raw };
    },
    /** The tools in `tools/list` order (which is part of the contract). */
    async tools() {
      return (await client.listTools()).tools;
    },
    async toolNames(): Promise<string[]> {
      return (await client.listTools()).tools.map((t) => t.name);
    },
    async close() {
      await client.close();
      await server.close();
    },
  };
}
