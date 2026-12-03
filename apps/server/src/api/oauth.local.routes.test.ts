/**
 * OAuth in local mode: no configured public host, so the issuer is the URL
 * the caller used (through the console's proxy: `X-Forwarded-*`), the
 * documents are never cached, and `/mcp` still works without a token.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import type { Elysia } from "elysia";
import type { ServerContainer } from "./container.ts";

process.env.ATELIER_SERVER_MODE = "local";

let app: Elysia;

beforeAll(async () => {
  const { useTestDatabase } = await import("../runtime/test-database.ts");
  useTestDatabase();
  const { createControlContainer } = await import("../control/index.ts");
  const container = {
    control: createControlContainer(),
    runtime: {},
    jobs: {},
    idle: {},
    sandboxOps: {},
    toolboxOps: {},
    images: {},
    sessions: {},
    terminal: {},
    tasks: {},
    dispatch: {},
    agent: {},
    gitCredentialRefresh: {},
  } as unknown as ServerContainer;
  const { createApp } = await import("./index.ts");
  app = createApp(container) as unknown as Elysia;
});

const viaProxy = {
  "x-forwarded-host": "localhost:5174",
  "x-forwarded-proto": "http",
};

const get = (path: string, headers: Record<string, string> = viaProxy) =>
  app.handle(new Request(`http://127.0.0.1:4000${path}`, { headers }));

describe("local mode", () => {
  test("the issuer is the host the caller used, and is not cached", async () => {
    const res = await get("/.well-known/oauth-authorization-server");
    expect(res.headers.get("cache-control")).toBe("no-store");
    const metadata = (await res.json()) as Record<string, string>;
    expect(metadata.issuer).toBe("http://localhost:5174");
    expect(metadata.token_endpoint).toBe("http://localhost:5174/oauth/token");
  });

  test("the resource metadata names the same base", async () => {
    const res = await get("/.well-known/oauth-protected-resource/mcp");
    expect(await res.json()).toMatchObject({
      resource: "http://localhost:5174/mcp",
      authorization_servers: ["http://localhost:5174"],
    });
  });

  test("an authorize error lands on the console at that host", async () => {
    const res = await get(
      "/oauth/authorize?response_type=code&client_id=atlc_unknown",
    );
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("location") ?? "");
    expect(location.origin).toBe("http://localhost:5174");
    expect(location.pathname).toBe("/connect");
    expect(location.searchParams.get("error")).toBe("invalid_client");
  });

  test("/mcp still initializes without a token", async () => {
    const res = await app.handle(
      new Request("http://127.0.0.1:4000/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "test", version: "0" },
          },
        }),
      }),
    );
    expect(res.status).toBe(200);
  });

  test("login returns to a URL on the console's host, and only there", async () => {
    const login = async (returnTo: string) => {
      const res = await get(
        `/auth/github?return_to=${encodeURIComponent(returnTo)}`,
      );
      expect(res.status).toBe(302);
      return res.headers.get("location");
    };
    const target = "http://localhost:5174/connect?request=abc";
    expect(await login(target)).toBe(target);
    expect(await login("http://127.0.0.1:5174/connect")).toBe("/");
    expect(await login("http://evil.example/connect")).toBe("/");
  });
});
