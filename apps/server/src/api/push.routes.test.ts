import { beforeAll, describe, expect, test } from "bun:test";
import { Elysia } from "elysia";

process.env.ATELIER_SERVER_MODE = "production";
process.env.ATELIER_GITHUB_CLIENT_ID = "client-id";
process.env.ATELIER_GITHUB_CLIENT_SECRET = "client-secret";

let call: (
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: object,
) => Promise<Response>;
let session: Record<string, string>;
let apiKey: string;
const calls: unknown[][] = [];

const SUBSCRIPTION = {
  endpoint: "https://fcm.googleapis.com/a",
  keys: { p256dh: "p", auth: "a" },
};

beforeAll(async () => {
  const { useTestDatabase } = await import("../runtime/test-database.ts");
  useTestDatabase();
  const { createControlContainer, signJwt } = await import(
    "../control/index.ts"
  );
  const { dashboardUrl } = await import("../shared/lib/config.ts");
  const { createPushRoutes } = await import("./push.routes.ts");
  const control = createControlContainer();
  control.userService.upsertFromLogin("u", "u", "u@x.test", "", "gho_x");
  const jwt = await signJwt({
    id: "u",
    username: "u",
    avatarUrl: "",
    email: "u@x.test",
  });
  session = {
    cookie: `sandbox_token=${jwt}`,
    origin: new URL(dashboardUrl).origin,
  };
  apiKey = control.apiKeyService.create("u", "k").rawKey;
  const routes = createPushRoutes({
    control,
    push: {
      publicKey: async () => "public",
      subscribe: async (...args: unknown[]) => void calls.push(args),
      unsubscribe: (...args: unknown[]) => void calls.push(args),
    } as never,
  });
  const app = new Elysia()
    .onError(({ error, set }) => {
      set.status = (error as { statusCode?: number }).statusCode ?? 500;
      return "";
    })
    .use(routes);
  call = (method, path, headers, body) =>
    app.handle(
      new Request(`${dashboardUrl}/api/push${path}`, {
        method,
        headers: { ...headers, "content-type": "application/json" },
        body: body && JSON.stringify(body),
      }),
    );
});

describe("push routes", () => {
  test("serves the public key to any signed-in caller", async () => {
    const response = await call("GET", "/key", {
      authorization: `Bearer ${apiKey}`,
    });
    expect(await response.json()).toEqual({ publicKey: "public" });
    expect((await call("GET", "/key", {})).status).toBe(401);
  });

  test("lets a browser session subscribe and unsubscribe", async () => {
    calls.length = 0;
    const added = await call("POST", "/subscriptions", session, SUBSCRIPTION);
    const removed = await call("DELETE", "/subscriptions", session, {
      endpoint: SUBSCRIPTION.endpoint,
    });
    expect([added.status, removed.status]).toEqual([204, 204]);
    expect(calls).toEqual([
      ["u", SUBSCRIPTION],
      ["u", SUBSCRIPTION.endpoint],
    ]);
  });

  test.each(["POST", "DELETE"])("refuses %s without one", async (method) => {
    calls.length = 0;
    const origin = session.origin as string;
    for (const headers of [
      { authorization: `Bearer ${apiKey}` },
      { ...session, authorization: `Bearer ${apiKey}` },
      { cookie: `sandbox_token=${apiKey}`, origin },
      { ...session, origin: "https://evil.test" },
    ] as Record<string, string>[]) {
      const response = await call(
        method,
        "/subscriptions",
        headers,
        SUBSCRIPTION,
      );
      expect(response.status).toBeOneOf([401, 403]);
    }
    expect(calls).toHaveLength(0);
  });
});
