import { describe, expect, test } from "bun:test";
import { Atelier } from "./atelier.ts";

interface Recorded {
  url: string;
  headers: Record<string, string>;
  body: {
    id?: number;
    method: string;
    // biome-ignore lint/suspicious/noExplicitAny: parsed request, read freely
    params?: Record<string, any>;
  };
}

type Responder = (request: Recorded) => Response;

const MODERN = "2026-07-28";
const LEGACY = "2025-06-18";
const TASKS = "io.modelcontextprotocol/tasks";

/** A JSON response. */
function json(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    ...init,
    headers: { "content-type": "application/json", ...init.headers },
  });
}

/** A JSON-RPC success answering whatever request it is given. */
function rpcResult(result: unknown): Responder {
  return (request) => json({ jsonrpc: "2.0", id: request.body.id, result });
}

/** A 200 `server/discover` answer listing `versions`. */
function discovers(...versions: string[]): Responder {
  return rpcResult({ supportedVersions: versions });
}

/** A tool result carrying `data` as structured content. */
function toolData(data: unknown): Responder {
  return rpcResult({ structuredContent: data });
}

/** An HTTP failure with a plain-text body. */
function status(code: number, text = ""): Responder {
  return () => new Response(text, { status: code });
}

/** A dropped connection. */
const networkError: Responder = () => {
  throw new TypeError("fetch failed");
};

/** A scripted server: each method answers from its responders in order (the
 * last one again past the end); a method without one fails the test. Every
 * request is recorded with its parsed body. */
function fakeServer(script: Record<string, Responder | Responder[]>) {
  const requests: Recorded[] = [];
  const served: Record<string, number> = {};
  const fetchFake = async (
    input: Parameters<typeof fetch>[0],
    init?: RequestInit,
  ): Promise<Response> => {
    const request: Recorded = {
      url: String(input),
      headers: init?.headers as Record<string, string>,
      body: JSON.parse(String(init?.body)),
    };
    requests.push(request);
    const method = request.body.method;
    const responders = script[method];
    if (!responders) throw new Error(`unscripted request: ${method}`);
    const list = Array.isArray(responders) ? responders : [responders];
    const index = served[method] ?? 0;
    served[method] = index + 1;
    const responder = list[Math.min(index, list.length - 1)];
    if (!responder) throw new Error(`no responder for ${method}`);
    return responder(request);
  };
  return {
    requests,
    fetch: fetchFake as unknown as typeof fetch,
    /** The methods requested, in order. */
    methods: () => requests.map((r) => r.body.method),
    /** The requests for one method. */
    of: (method: string) => requests.filter((r) => r.body.method === method),
  };
}

/** A client on the scripted server, retry waits cut to nothing; `logs` gets
 * its log lines. */
function clientOn(server: ReturnType<typeof fakeServer>) {
  const logs: string[] = [];
  const client = new Atelier(
    "http://atelier.test/mcp",
    "secret-key",
    { name: "test-action", log: (message) => logs.push(message) },
    { fetch: server.fetch, retryDelaysMs: [0, 0, 0] },
  );
  return { client, logs };
}

/** A 2026-07-28 server whose `tools/call` answers `call`. */
function modernServer(
  call: Responder | Responder[],
  extra: Record<string, Responder | Responder[]> = {},
) {
  return fakeServer({
    "server/discover": discovers(MODERN),
    "tools/call": call,
    ...extra,
  });
}

/** A 2025-06-18 server: `server/discover` answers 400, `initialize` hands out
 * the session `sess-1`, and `tools/call` answers `call`. */
function legacyServer(
  call: Responder | Responder[],
  extra: Record<string, Responder | Responder[]> = {},
) {
  return fakeServer({
    "server/discover": status(400, "Missing session ID"),
    initialize: (request) =>
      json(
        { jsonrpc: "2.0", id: request.body.id, result: {} },
        { headers: { "mcp-session-id": "sess-1" } },
      ),
    "notifications/initialized": status(202),
    "tools/call": call,
    ...extra,
  });
}

describe("Atelier era detection", () => {
  test("a server listing 2026-07-28 is spoken to without a session", async () => {
    const server = modernServer(toolData({ ok: true }));
    const { client } = clientOn(server);
    expect(await client.call("whoami", {})).toEqual({ ok: true });
    expect(server.methods()).toEqual(["server/discover", "tools/call"]);
    for (const request of server.requests)
      expect(request.headers["Mcp-Session-Id"]).toBeUndefined();
  });

  test("a server not listing 2026-07-28 is spoken to in the legacy revision", async () => {
    const server = legacyServer(toolData({ ok: true }), {
      "server/discover": discovers("2025-06-18"),
    });
    const { client } = clientOn(server);
    expect(await client.call("whoami", {})).toEqual({ ok: true });
    expect(server.methods()).toEqual([
      "server/discover",
      "initialize",
      "notifications/initialized",
      "tools/call",
    ]);
  });

  test("a 400 to server/discover means a legacy server", async () => {
    const server = legacyServer(toolData({ ok: true }));
    const { client } = clientOn(server);
    expect(await client.call("whoami", {})).toEqual({ ok: true });
    expect(server.of("initialize")).toHaveLength(1);
  });

  test("a 401 to server/discover throws without falling back to legacy", async () => {
    const server = legacyServer(toolData({}), {
      "server/discover": status(401, "bad key"),
    });
    const { client } = clientOn(server);
    await expect(client.call("whoami", {})).rejects.toThrow(
      /HTTP 401.*bad key/,
    );
    expect(server.methods()).toEqual(["server/discover"]);
  });

  test("a 403 to server/discover throws without falling back to legacy", async () => {
    const server = legacyServer(toolData({}), {
      "server/discover": status(403, "forbidden"),
    });
    const { client } = clientOn(server);
    await expect(client.call("whoami", {})).rejects.toThrow(/HTTP 403/);
    expect(server.methods()).toEqual(["server/discover"]);
  });

  test("a 5xx to server/discover throws and the era is discovered again", async () => {
    const server = modernServer(toolData({ ok: true }), {
      "server/discover": [status(503), discovers(MODERN)],
    });
    const { client } = clientOn(server);
    // send_prompt is not retried, so the failure surfaces.
    await expect(client.call("send_prompt", {})).rejects.toThrow(/503/);
    expect(await client.call("send_prompt", {})).toEqual({ ok: true });
    expect(server.of("server/discover")).toHaveLength(2);
    expect(server.of("tools/call")).toHaveLength(1);
  });

  test("a network error on server/discover throws and the era is discovered again", async () => {
    const server = modernServer(toolData({ ok: true }), {
      "server/discover": [networkError, discovers(MODERN)],
    });
    const { client } = clientOn(server);
    await expect(client.call("send_prompt", {})).rejects.toThrow(
      "fetch failed",
    );
    expect(await client.call("send_prompt", {})).toEqual({ ok: true });
    expect(server.of("server/discover")).toHaveLength(2);
  });

  test("server/discover is sent once for any number of calls", async () => {
    const server = modernServer(toolData({ ok: true }), {
      "tasks/get": rpcResult({ taskId: "t1", status: "working" }),
    });
    const { client } = clientOn(server);
    await client.call("whoami", {});
    await client.call("whoami", {});
    await client.getTask("t1");
    expect(server.of("server/discover")).toHaveLength(1);
  });
});

describe("Atelier on a 2026-07-28 server", () => {
  test("every request carries the protocol, method and tool name headers", async () => {
    const server = modernServer(toolData({}));
    const { client } = clientOn(server);
    await client.call("get_sandbox", { id: "s1" });
    const call = server.of("tools/call")[0];
    expect(call?.url).toBe("http://atelier.test/mcp");
    expect(call?.headers).toMatchObject({
      Authorization: "Bearer secret-key",
      "MCP-Protocol-Version": MODERN,
      "Mcp-Method": "tools/call",
      "Mcp-Name": "get_sandbox",
    });
    expect(call?.body.params?.name).toBe("get_sandbox");
    expect(call?.body.params?.arguments).toEqual({ id: "s1" });
    expect(server.of("server/discover")[0]?.headers).toMatchObject({
      "MCP-Protocol-Version": MODERN,
      "Mcp-Method": "server/discover",
    });
  });

  test("params carry the _meta envelope with protocol version and client info", async () => {
    const server = modernServer(toolData({}));
    const { client } = clientOn(server);
    await client.call("whoami", {});
    const meta = server.of("tools/call")[0]?.body.params?._meta;
    expect(meta["io.modelcontextprotocol/protocolVersion"]).toBe(MODERN);
    expect(meta["io.modelcontextprotocol/clientInfo"]).toEqual({
      name: "test-action",
      version: "1",
    });
  });

  test("call declares no tasks extension", async () => {
    const server = modernServer(toolData({}));
    const { client } = clientOn(server);
    await client.call("whoami", {});
    const meta = server.of("tools/call")[0]?.body.params?._meta;
    expect(meta["io.modelcontextprotocol/clientCapabilities"]).toEqual({});
  });

  test("start declares the tasks extension", async () => {
    const server = modernServer(toolData({}));
    const { client } = clientOn(server);
    await client.start("send_prompt", {});
    const meta = server.of("tools/call")[0]?.body.params?._meta;
    expect(meta["io.modelcontextprotocol/clientCapabilities"]).toEqual({
      extensions: { [TASKS]: {} },
    });
  });

  test("getTask declares the tasks extension and names the task", async () => {
    const server = modernServer([], {
      "tasks/get": rpcResult({ taskId: "t1", status: "working" }),
    });
    const { client } = clientOn(server);
    expect(await client.getTask("t1")).toMatchObject({
      taskId: "t1",
      status: "working",
    });
    const request = server.of("tasks/get")[0];
    expect(request?.headers["Mcp-Method"]).toBe("tasks/get");
    expect(request?.headers["Mcp-Name"]).toBe("t1");
    expect(request?.body.params?.taskId).toBe("t1");
    const meta = request?.body.params?._meta;
    expect(meta["io.modelcontextprotocol/clientCapabilities"]).toEqual({
      extensions: { [TASKS]: {} },
    });
  });

  test("cancelTask declares the tasks extension and names the task", async () => {
    const server = modernServer([], { "tasks/cancel": rpcResult({}) });
    const { client } = clientOn(server);
    await client.cancelTask("t9");
    const request = server.of("tasks/cancel")[0];
    expect(request?.headers["Mcp-Method"]).toBe("tasks/cancel");
    expect(request?.headers["Mcp-Name"]).toBe("t9");
    const meta = request?.body.params?._meta;
    expect(meta["io.modelcontextprotocol/clientCapabilities"]).toEqual({
      extensions: { [TASKS]: {} },
    });
  });

  test("start resolves to a task when the result type is task", async () => {
    const server = modernServer(
      rpcResult({ resultType: "task", taskId: "t1", status: "working" }),
    );
    const { client } = clientOn(server);
    const started = await client.start("send_prompt", {});
    expect(started).toMatchObject({
      task: { taskId: "t1", status: "working" },
    });
    expect("data" in started).toBe(false);
  });

  test("start resolves to the data of a plain result", async () => {
    const server = modernServer(toolData({ answer: 42 }));
    const { client } = clientOn(server);
    const started = await client.start("send_prompt", {});
    expect(started).toEqual({ data: { answer: 42 } });
  });

  test("a non-ok response throws with the JSON-RPC error message of its body", async () => {
    const server = modernServer(() =>
      json(
        { jsonrpc: "2.0", error: { code: -32602, message: "unknown tool" } },
        { status: 400 },
      ),
    );
    const { client } = clientOn(server);
    await expect(client.call("nope", {})).rejects.toThrow(
      "tools/call: HTTP 400: unknown tool",
    );
  });

  test("a non-ok response without a JSON-RPC error throws with its body", async () => {
    const server = modernServer(status(422, "plain refusal"));
    const { client } = clientOn(server);
    await expect(client.call("nope", {})).rejects.toThrow(
      "tools/call: HTTP 422: plain refusal",
    );
  });
});

describe("Atelier on a legacy server", () => {
  test("it initializes with 2025-06-18 and posts notifications/initialized", async () => {
    const server = legacyServer(toolData({}));
    const { client } = clientOn(server);
    await client.call("whoami", {});
    const init = server.of("initialize")[0];
    expect(init?.headers["MCP-Protocol-Version"]).toBe(LEGACY);
    expect(init?.headers["Mcp-Session-Id"]).toBeUndefined();
    expect(init?.body.params?.protocolVersion).toBe(LEGACY);
    expect(init?.body.params?.clientInfo.name).toBe("test-action");
    const initialized = server.of("notifications/initialized")[0];
    expect(initialized?.headers["Mcp-Session-Id"]).toBe("sess-1");
    expect(initialized?.body.id).toBeUndefined();
  });

  test("the session is sent on every request and reused across calls", async () => {
    const server = legacyServer(toolData({}));
    const { client } = clientOn(server);
    await client.call("whoami", {});
    await client.call("whoami", {});
    expect(server.of("initialize")).toHaveLength(1);
    for (const call of server.of("tools/call")) {
      expect(call.headers["Mcp-Session-Id"]).toBe("sess-1");
      expect(call.headers["MCP-Protocol-Version"]).toBe(LEGACY);
      expect(call.headers["Mcp-Method"]).toBeUndefined();
      expect(call.body.params?._meta).toBeUndefined();
    }
  });

  test("a 404 re-initializes once and resends the request", async () => {
    const sessions = ["sess-1", "sess-2"];
    const server = legacyServer([status(404), toolData({ ok: true })], {
      initialize: (request) =>
        json(
          { jsonrpc: "2.0", id: request.body.id, result: {} },
          { headers: { "mcp-session-id": sessions.shift() ?? "" } },
        ),
    });
    const { client } = clientOn(server);
    expect(await client.call("whoami", {})).toEqual({ ok: true });
    expect(server.of("initialize")).toHaveLength(2);
    const calls = server.of("tools/call");
    expect(calls.map((c) => c.headers["Mcp-Session-Id"])).toEqual([
      "sess-1",
      "sess-2",
    ]);
  });

  test("a second 404 in a row throws instead of looping", async () => {
    const server = legacyServer(status(404, "gone"));
    const { client } = clientOn(server);
    await expect(client.call("send_prompt", {})).rejects.toThrow(/HTTP 404/);
    expect(server.of("tools/call")).toHaveLength(2);
    expect(server.of("initialize")).toHaveLength(2);
  });

  test("a failed handshake clears the session so the next call starts over", async () => {
    const server = legacyServer(toolData({ ok: true }), {
      "notifications/initialized": [status(500), status(202)],
    });
    const { client } = clientOn(server);
    await expect(client.call("send_prompt", {})).rejects.toThrow(
      "notifications/initialized: HTTP 500",
    );
    expect(await client.call("send_prompt", {})).toEqual({ ok: true });
    expect(server.of("initialize")).toHaveLength(2);
    // The new session is used, and the era was not discovered again.
    expect(server.of("server/discover")).toHaveLength(1);
  });

  test("start answers data, never a task", async () => {
    const server = legacyServer(toolData({ answer: 1 }));
    const { client } = clientOn(server);
    expect(await client.start("send_prompt", {})).toEqual({
      data: { answer: 1 },
    });
  });
});

describe("Atelier responses", () => {
  test("a server-sent event stream yields the message matching the request id", async () => {
    const server = modernServer((request) => {
      const other = {
        jsonrpc: "2.0",
        id: 999,
        result: { structuredContent: 1 },
      };
      const mine = {
        jsonrpc: "2.0",
        id: request.body.id,
        result: { structuredContent: { from: "stream" } },
      };
      const body = [
        `event: message\ndata: ${JSON.stringify(other)}`,
        `event: message\r\ndata: ${JSON.stringify(mine)}`,
        "",
      ].join("\n\n");
      return new Response(body, {
        headers: { "content-type": "text/event-stream" },
      });
    });
    const { client } = clientOn(server);
    expect(await client.call("whoami", {})).toEqual({ from: "stream" });
  });

  test("an event stream without the matching message throws", async () => {
    const server = modernServer(
      () =>
        new Response('data: {"jsonrpc":"2.0","id":999,"result":{}}\n\n', {
          headers: { "content-type": "text/event-stream" },
        }),
    );
    const { client } = clientOn(server);
    await expect(client.call("whoami", {})).rejects.toThrow(
      /no response to request/,
    );
  });

  test("an event stream works on a legacy server too", async () => {
    const server = legacyServer(
      (request) =>
        new Response(
          `data: ${JSON.stringify({
            jsonrpc: "2.0",
            id: request.body.id,
            result: { structuredContent: { legacy: true } },
          })}\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
    const { client } = clientOn(server);
    expect(await client.call("whoami", {})).toEqual({ legacy: true });
  });

  test("call returns the JSON of the text block without structured content", async () => {
    const server = modernServer(
      rpcResult({ content: [{ type: "text", text: '{"n":7}' }] }),
    );
    const { client } = clientOn(server);
    expect(await client.call("whoami", {})).toEqual({ n: 7 });
  });

  test("call prefers structured content over the text block", async () => {
    const server = modernServer(
      rpcResult({
        structuredContent: { n: 1 },
        content: [{ type: "text", text: '{"n":2}' }],
      }),
    );
    const { client } = clientOn(server);
    expect(await client.call("whoami", {})).toEqual({ n: 1 });
  });

  test("an isError result throws with the tool name and its text", async () => {
    const server = modernServer(
      rpcResult({
        isError: true,
        content: [{ type: "text", text: "sandbox not found" }],
      }),
    );
    const { client } = clientOn(server);
    await expect(client.call("get_sandbox", {})).rejects.toThrow(
      "get_sandbox: sandbox not found",
    );
  });

  test("a JSON-RPC error throws with the tool name and its message", async () => {
    const server = modernServer((request) =>
      json({
        jsonrpc: "2.0",
        id: request.body.id,
        error: { code: -32000, message: "boom" },
      }),
    );
    const { client } = clientOn(server);
    await expect(client.call("exec", {})).rejects.toThrow("exec: boom");
  });

  test("a failed getTask throws with the JSON-RPC error message", async () => {
    const server = modernServer([], {
      "tasks/get": (request) =>
        json({
          jsonrpc: "2.0",
          id: request.body.id,
          error: { code: -32001, message: "no such task" },
        }),
    });
    const { client } = clientOn(server);
    await expect(client.getTask("t1")).rejects.toThrow(
      "tasks/get: no such task",
    );
  });
});

describe("Atelier retries", () => {
  test("a retried tool survives network errors and 5xx, waiting between tries", async () => {
    const server = modernServer([
      networkError,
      status(502),
      status(503),
      toolData({ ok: true }),
    ]);
    const { client, logs } = clientOn(server);
    expect(await client.call("get_sandbox", {})).toEqual({ ok: true });
    expect(server.of("tools/call")).toHaveLength(4);
    expect(logs).toHaveLength(3);
    expect(logs[0]).toContain("get_sandbox failed (fetch failed)");
  });

  test("a retried tool gives up after the last delay", async () => {
    const server = modernServer(status(500, "down"));
    const { client } = clientOn(server);
    await expect(client.call("whoami", {})).rejects.toThrow(/HTTP 500/);
    // The first try and one per delay.
    expect(server.of("tools/call")).toHaveLength(4);
  });

  test("the retry delays default to 5, 15 and 30 seconds", async () => {
    const delays: number[] = [];
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((fn: () => void, ms?: number) => {
      delays.push(ms ?? 0);
      return realSetTimeout(fn, 0);
    }) as unknown as typeof setTimeout;
    try {
      const server = modernServer(status(500));
      const client = new Atelier(
        "http://atelier.test/mcp",
        "k",
        { name: "test-action", log: () => {} },
        { fetch: server.fetch },
      );
      await expect(client.call("whoami", {})).rejects.toThrow(/HTTP 500/);
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
    expect(delays.filter((ms) => ms >= 1000)).toEqual([5000, 15000, 30000]);
  });

  test("a 4xx is never retried", async () => {
    const server = modernServer(status(400, "bad"));
    const { client } = clientOn(server);
    await expect(client.call("whoami", {})).rejects.toThrow(/HTTP 400/);
    expect(server.of("tools/call")).toHaveLength(1);
  });

  test("tasks/get and tasks/cancel are retried on 5xx", async () => {
    const server = modernServer([], {
      "tasks/get": [
        status(500),
        rpcResult({ taskId: "t1", status: "working" }),
      ],
      "tasks/cancel": [networkError, rpcResult({})],
    });
    const { client } = clientOn(server);
    expect(await client.getTask("t1")).toMatchObject({ taskId: "t1" });
    await client.cancelTask("t1");
    expect(server.of("tasks/get")).toHaveLength(2);
    expect(server.of("tasks/cancel")).toHaveLength(2);
  });

  test("tools outside the retried set fail on the first network error or 5xx", async () => {
    for (const tool of ["send_prompt", "exec"]) {
      for (const failure of [networkError, status(500)]) {
        const server = modernServer(failure);
        const { client } = clientOn(server);
        await expect(client.call(tool, {})).rejects.toThrow();
        expect(server.of("tools/call")).toHaveLength(1);
      }
    }
  });

  test("a retried tool is retried on a legacy server too", async () => {
    const server = legacyServer([status(500), toolData({ ok: true })]);
    const { client } = clientOn(server);
    expect(await client.call("read_files", {})).toEqual({ ok: true });
    expect(server.of("tools/call")).toHaveLength(2);
  });
});
