/**
 * The session cookie is `SameSite=None`, so any site can make the browser send
 * it: writes and WebSocket upgrades must come from the console's own origin.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Elysia } from "elysia";
import type { ControlContainer } from "../control/index.ts";
import { config, dashboardUrl } from "../shared/lib/config.ts";

const CONSOLE = new URL(dashboardUrl).origin;
const EVIL = "https://evil.test";
const COOKIE = { cookie: "sandbox_token=jwt" };

let previousMode: typeof config.server.mode;
let app: Elysia;
let ran = 0;

beforeAll(async () => {
  previousMode = config.server.mode;
  config.server.mode = "production";
  const { createAuthPlugin } = await import("./auth.plugin.ts");
  const { apiErrorHandler } = await import("./error-handler.ts");
  const control = {
    authService: { resolveToken: async () => ({ id: "alice" }) },
  } as unknown as ControlContainer;
  const handler = () => {
    ran++;
    return "ok";
  };
  app = new Elysia()
    .use(apiErrorHandler)
    .use(createAuthPlugin(control))
    .get("/x", handler)
    .post("/x", handler)
    .delete("/x", handler) as unknown as Elysia;
});

afterAll(() => {
  config.server.mode = previousMode;
});

async function status(method: string, headers: Record<string, string>) {
  ran = 0;
  const res = await app.handle(
    new Request("http://localhost/x", { method, headers }),
  );
  return { status: res.status, ran };
}

const REFUSED = { status: 403, ran: 0 };
const ALLOWED = { status: 200, ran: 1 };

describe("cookie-authenticated requests", () => {
  test.each([
    "application/json",
    "application/x-www-form-urlencoded",
    "multipart/form-data; boundary=x",
    "text/plain",
  ])("a %s write from another site is refused", async (type) => {
    const headers = { ...COOKIE, origin: EVIL, "content-type": type };
    expect(await status("POST", headers)).toEqual(REFUSED);
  });

  test("a write without a body, an opaque or a missing origin is refused", async () => {
    expect(await status("DELETE", { ...COOKIE, origin: EVIL })).toEqual(
      REFUSED,
    );
    expect(await status("POST", { ...COOKIE, origin: "null" })).toEqual(
      REFUSED,
    );
    expect(await status("POST", COOKIE)).toEqual(REFUSED);
  });

  test("a WebSocket upgrade from another site is refused", async () => {
    const upgrade = { ...COOKIE, upgrade: "websocket" };
    expect(await status("GET", { ...upgrade, origin: EVIL })).toEqual(REFUSED);
    expect(await status("GET", { ...upgrade, origin: CONSOLE })).toEqual(
      ALLOWED,
    );
  });

  test("the console's writes and plain reads pass", async () => {
    expect(await status("POST", { ...COOKIE, origin: CONSOLE })).toEqual(
      ALLOWED,
    );
    expect(await status("GET", COOKIE)).toEqual(ALLOWED);
  });
});

test("an Authorization header does not excuse the cookie", async () => {
  const headers = { ...COOKIE, authorization: "Basic x", origin: EVIL };
  expect(await status("POST", headers)).toEqual(REFUSED);
  expect(await status("GET", { ...headers, upgrade: "websocket" })).toEqual(
    REFUSED,
  );
});

test("a bearer token is not bound to an origin", async () => {
  const headers = { authorization: "Bearer key", origin: EVIL };
  expect(await status("POST", headers)).toEqual(ALLOWED);
});

test("local mode: another site is refused, a script without origin passes", async () => {
  config.server.mode = "local";
  try {
    expect(await status("POST", { origin: EVIL })).toEqual(REFUSED);
    expect(await status("POST", {})).toEqual(ALLOWED);
  } finally {
    config.server.mode = "production";
  }
});
