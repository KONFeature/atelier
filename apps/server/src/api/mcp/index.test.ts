/**
 * The MCP endpoints over HTTP: `/mcp` for any authenticated user,
 * `/mcp/admin` for server admins only, and a session id the server does not
 * know (a deploy, an idle eviction) answers 404 so the client re-initializes.
 * A 2026-07-28 client is served per request on the same URLs, no session.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import type { ServerContainer } from "../container.ts";

let dataDir: string;
let handle: (request: Request) => Promise<Response>;

const USERS: Record<string, { id: string; username: string }> = {
  "tok-admin": { id: "admin", username: "admin" },
  "tok-member": { id: "member", username: "member" },
};

beforeAll(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "atelier-mcp-index-"));
  process.env.DATA_DIR = dataDir;
  const { createMcpRoutes } = await import("./index.ts");
  const container = {
    control: {
      authService: {
        resolveToken: async (token?: string) => {
          const user = token ? USERS[token] : undefined;
          if (!user) throw new Error("bad token");
          return user;
        },
      },
      defaultOrg: { isServerAdmin: (id: string) => id === "admin" },
    },
  } as unknown as ServerContainer;
  const app = createMcpRoutes(container);
  handle = (request) => app.handle(request);
});

afterAll(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

const INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "test", version: "0" },
  },
};

function modernClient() {
  return new Client(
    { name: "modern", version: "0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
}

/** The app's own `handle` as the transport's fetch, noting the session id
 * each response carries. */
function recordSessions(ids: (string | null)[]) {
  return async (url: string | URL, init?: RequestInit) => {
    const res = await handle(new Request(String(url), init));
    ids.push(res.headers.get("mcp-session-id"));
    return res;
  };
}

function post(
  path: string,
  token: string,
  body: unknown,
  sessionId?: string,
): Promise<Response> {
  return handle(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(sessionId ? { "mcp-session-id": sessionId } : {}),
      },
      body: JSON.stringify(body),
    }),
  );
}

describe("MCP endpoints", () => {
  test("an unauthenticated request is 401", async () => {
    expect((await post("/mcp", "nope", INITIALIZE)).status).toBe(401);
  });

  test("any user initializes /mcp and gets a session", async () => {
    const res = await post("/mcp", "tok-member", INITIALIZE);
    expect(res.status).toBe(200);
    expect(res.headers.get("mcp-session-id")).toBeTruthy();
  });

  test("an unknown session id is 404, so the client starts a new one", async () => {
    const res = await post(
      "/mcp",
      "tok-member",
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      "evicted-session",
    );
    expect(res.status).toBe(404);
  });

  test("/mcp/admin is 403 for a non-admin and open to a server admin", async () => {
    expect((await post("/mcp/admin", "tok-member", INITIALIZE)).status).toBe(
      403,
    );
    const ok = await post("/mcp/admin", "tok-admin", INITIALIZE);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("mcp-session-id")).toBeTruthy();
  });

  test("a 2026-07-28 client is served per request, without a session", async () => {
    const sessionIds: (string | null)[] = [];
    const client = modernClient();
    await client.connect(
      new StreamableHTTPClientTransport(new URL("http://localhost/mcp"), {
        fetch: recordSessions(sessionIds),
        requestInit: { headers: { authorization: "Bearer tok-member" } },
      }),
    );
    expect(client.getProtocolEra()).toBe("modern");
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toContain("send_prompt");
    expect(client.getServerVersion()?.name).toBe("atelier-server");
    expect(sessionIds.every((id) => id === null)).toBe(true);
    await client.close();
  });

  test("a 2026-07-28 client gets /mcp/admin only as a server admin", async () => {
    const connect = (token: string) =>
      modernClient().connect(
        new StreamableHTTPClientTransport(
          new URL("http://localhost/mcp/admin"),
          {
            fetch: recordSessions([]),
            requestInit: { headers: { authorization: `Bearer ${token}` } },
          },
        ),
      );
    await expect(connect("tok-member")).rejects.toThrow(/403/);
    await connect("tok-admin");
  });

  test("a 2025 client keeps its session: stream, calls and close", async () => {
    const seen: string[] = [];
    const transport = new StreamableHTTPClientTransport(
      new URL("http://localhost/mcp"),
      {
        fetch: async (url: string | URL, init?: RequestInit) => {
          const res = await handle(new Request(String(url), init));
          seen.push(`${init?.method ?? "GET"} ${res.status}`);
          return res;
        },
        requestInit: { headers: { authorization: "Bearer tok-member" } },
      },
    );
    // No version negotiation: the client speaks the 2025 revision.
    const client = new Client({ name: "legacy", version: "0" });
    await client.connect(transport);
    expect(client.getProtocolEra()).toBe("legacy");
    const sessionId = transport.sessionId;
    expect(sessionId).toBeTruthy();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toContain("send_prompt");

    // The bodiless requests of a session (its event stream, its close) reach
    // the session, not the 2026-07-28 handler: the client opened its stream
    // (GET), and a second one is the session's own refusal.
    expect(seen).toContain("GET 200");
    const second = await handle(
      new Request("http://localhost/mcp", {
        headers: {
          authorization: "Bearer tok-member",
          accept: "text/event-stream",
          "mcp-session-id": sessionId ?? "",
          "mcp-protocol-version": "2025-06-18",
        },
      }),
    );
    expect(second.status).toBe(409);

    await transport.terminateSession();
    expect(seen.at(-1)).toBe("DELETE 200");
    const after = await post(
      "/mcp",
      "tok-member",
      { jsonrpc: "2.0", id: 9, method: "tools/list" },
      sessionId,
    );
    expect(after.status).toBe(404);
    await client.close();
  });

  test("another user's session is 401", async () => {
    const init = await post("/mcp", "tok-member", INITIALIZE);
    const sessionId = init.headers.get("mcp-session-id") ?? "";
    const res = await post(
      "/mcp",
      "tok-admin",
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      sessionId,
    );
    expect(res.status).toBe(401);
  });

  test("a /mcp session is unknown on /mcp/admin", async () => {
    const init = await post("/mcp", "tok-admin", INITIALIZE);
    const sessionId = init.headers.get("mcp-session-id") ?? "";
    const res = await post(
      "/mcp/admin",
      "tok-admin",
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      sessionId,
    );
    expect(res.status).toBe(404);
  });
});
