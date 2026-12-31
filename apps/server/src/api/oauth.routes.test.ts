/**
 * The OAuth surface over HTTP, through the real app (CORS and the global
 * error mapping included): discovery, CORS, MCP and API challenges, the
 * authorize/consent/token/refresh/revoke flow, and the refusals around it.
 */
import { beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Elysia } from "elysia";
import type { ControlContainer } from "../control/index.ts";
import type { ServerContainer } from "./container.ts";

process.env.ATELIER_SERVER_MODE = "production";
// Alice joins first and administers the server; Bob is a plain member.
process.env.ATELIER_DEFAULT_ORG = "oauth-routes-team";
process.env.ATELIER_GITHUB_CLIENT_ID = "client-id";
process.env.ATELIER_GITHUB_CLIENT_SECRET = "client-secret";

let app: Elysia;
let control: ControlContainer;
let base: string;
let dashboardOrigin: string;
let jwt: { alice: string; bob: string };
let fullKey: string;
let botKey: string;
/** What the fake network serves for client metadata documents. */
const documents = new Map<string, string>();
let addressCounter = 0;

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

beforeAll(async () => {
  const { useTestDatabase } = await import("../runtime/test-database.ts");
  useTestDatabase();
  const { createControlContainer, signJwt } = await import(
    "../control/index.ts"
  );
  const config = await import("../shared/lib/config.ts");
  base = config.dashboardUrl;
  dashboardOrigin = new URL(base).origin;
  control = createControlContainer({
    cimd: {
      resolve: async () => ["93.184.216.34"],
      fetch: async (url) => {
        const body = documents.get(url);
        return body
          ? new Response(body, {
              headers: { "content-type": "application/json" },
            })
          : new Response("nope", { status: 404 });
      },
    },
  });
  const person = async (id: string) => {
    // A console session needs a stored GitHub token.
    control.userService.upsertFromLogin(id, id, `${id}@x.test`, "", "gho_x");
    control.defaultOrg.joinDefaultOrg(id);
    return signJwt({ id, username: id, avatarUrl: "", email: `${id}@x.test` });
  };
  jwt = { alice: await person("alice"), bob: await person("bob") };
  fullKey = control.apiKeyService.create("alice", "full-key").rawKey;
  const org = control.organizationService.create("Bots", "bots");
  const bot = control.serviceAccountService.create({
    name: "oauth-bot",
    orgId: org.id,
  });
  botKey = control.serviceAccountService.createKey(bot.id, {
    name: "full",
    scope: "full",
  }).rawKey;

  const container = {
    control,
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

beforeEach(() => {
  documents.clear();
});

function call(path: string, init: RequestInit = {}): Promise<Response> {
  return app.handle(new Request(`${base}${path}`, init));
}

function form(
  path: string,
  fields: Record<string, string>,
  headers: Record<string, string> = {},
): Promise<Response> {
  return call(path, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      ...headers,
    },
    body: new URLSearchParams(fields).toString(),
  });
}

function postJson(
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return call(path, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

/** A distinct address per registration so the per-IP limit stays out of the
 * way of other tests. */
function register(
  metadata: unknown,
  address = `93.185.1.${++addressCounter}`,
): Promise<Response> {
  return postJson("/oauth/register", metadata, {
    "x-forwarded-for": address,
  });
}

const pkce = (() => {
  const verifier = "v".repeat(60);
  return {
    verifier,
    challenge: new Bun.CryptoHasher("sha256")
      .update(verifier)
      .digest("base64url"),
  };
})();

const cookieOf = (token: string) => ({ cookie: `sandbox_token=${token}` });
/** The console's origin, read when spread (it is known after setup). */
const sameOrigin = {
  get origin() {
    return dashboardOrigin;
  },
};

async function registerClient(
  redirectUri = "http://127.0.0.1/callback",
): Promise<string> {
  const res = await register({ redirect_uris: [redirectUri] });
  expect(res.status).toBe(201);
  return ((await res.json()) as { client_id: string }).client_id;
}

function authorizeUrl(
  clientId: string,
  extra: Record<string, string> = {},
): string {
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: "http://127.0.0.1:54012/callback",
    state: "st-1",
    code_challenge: pkce.challenge,
    code_challenge_method: "S256",
    ...extra,
  });
  return `/oauth/authorize?${query}`;
}

/** Authorize and return the pending request id the browser is sent to. */
async function startRequest(
  clientId: string,
  extra: Record<string, string> = {},
): Promise<string> {
  const res = await call(authorizeUrl(clientId, extra));
  expect(res.status).toBe(302);
  const location = new URL(res.headers.get("location") ?? "");
  expect(`${location.origin}${location.pathname}`).toBe(`${base}/connect`);
  const id = location.searchParams.get("request");
  expect(id).toBeTruthy();
  return id as string;
}

function decide(
  requestId: string,
  approve: boolean,
  headers: Record<string, string> = { ...cookieOf(jwt.alice), ...sameOrigin },
) {
  return postJson(
    `/api/oauth/requests/${requestId}/decision`,
    { approve },
    headers,
  );
}

/** The whole flow for `client`: a code at the redirect URI. */
async function approvedCode(
  clientId: string,
  extra: Record<string, string> = {},
  session = jwt.alice,
): Promise<string> {
  const requestId = await startRequest(clientId, extra);
  const res = await decide(requestId, true, {
    ...cookieOf(session),
    ...sameOrigin,
  });
  expect(res.status).toBe(200);
  const { redirectTo } = (await res.json()) as { redirectTo: string };
  return new URL(redirectTo).searchParams.get("code") as string;
}

async function tokensFor(
  clientId: string,
  extra: Record<string, string> = {},
  session = jwt.alice,
): Promise<{
  access_token: string;
  refresh_token: string;
  scope: string;
  expires_in: number;
  token_type: string;
}> {
  const code = await approvedCode(clientId, extra, session);
  const res = await form("/oauth/token", {
    grant_type: "authorization_code",
    client_id: clientId,
    code,
    code_verifier: pkce.verifier,
  });
  expect(res.status).toBe(200);
  return res.json() as never;
}

function mcp(path: string, token?: string) {
  return postJson(path, INITIALIZE, {
    accept: "application/json, text/event-stream",
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  });
}

describe("discovery", () => {
  test("authorization server metadata, with the issuer equal to the base URL", async () => {
    const res = await call("/.well-known/oauth-authorization-server");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=300");
    expect(await res.json()).toEqual({
      issuer: base,
      authorization_endpoint: `${base}/oauth/authorize`,
      token_endpoint: `${base}/oauth/token`,
      registration_endpoint: `${base}/oauth/register`,
      revocation_endpoint: `${base}/oauth/revoke`,
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      revocation_endpoint_auth_methods_supported: ["none"],
      scopes_supported: ["mcp", "full"],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    });
  });

  test("the MCP-path aliases answer the same document", async () => {
    const root = await (
      await call("/.well-known/oauth-authorization-server")
    ).json();
    for (const alias of ["/mcp", "/mcp/admin"]) {
      const res = await call(`/.well-known/oauth-authorization-server${alias}`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(root as never);
    }
  });

  test("protected resource metadata for the API and both MCPs", async () => {
    const expected = {
      "": ["full", "Atelier"],
      "/mcp": ["mcp", "Atelier sandbox MCP"],
      "/mcp/admin": ["full", "Atelier admin MCP"],
    } as const;
    for (const [path, [scope, name]] of Object.entries(expected)) {
      const res = await call(`/.well-known/oauth-protected-resource${path}`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        resource: `${base}${path}`,
        authorization_servers: [base],
        scopes_supported: [scope],
        bearer_methods_supported: ["header"],
        resource_name: name,
      });
    }
  });

  test("any origin may read the documents", async () => {
    const res = await call("/.well-known/oauth-protected-resource/mcp", {
      headers: { origin: "https://inspector.example" },
    });
    expect(res.headers.get("access-control-allow-origin")).toBe(
      "https://inspector.example",
    );
  });
});

describe("CORS", () => {
  const preflight = (path: string, origin: string) =>
    call(path, {
      method: "OPTIONS",
      headers: {
        origin,
        "access-control-request-method": "POST",
        "access-control-request-headers":
          "authorization, content-type, mcp-protocol-version",
      },
    });

  test("the token, registration and revocation endpoints accept any origin", async () => {
    for (const path of ["/oauth/token", "/oauth/register", "/oauth/revoke"]) {
      const res = await preflight(path, "https://inspector.example");
      expect(res.status).toBe(204);
      expect(res.headers.get("access-control-allow-origin")).toBe(
        "https://inspector.example",
      );
      const allowed = (
        res.headers.get("access-control-allow-headers") ?? ""
      ).toLowerCase();
      for (const header of [
        "authorization",
        "content-type",
        "mcp-protocol-version",
      ]) {
        expect(allowed).toContain(header);
      }
    }
  });

  test("the API still refuses a foreign origin and accepts the dashboard", async () => {
    const foreign = await preflight("/api/api-keys", "https://evil.example");
    expect(foreign.headers.get("access-control-allow-origin")).toBeNull();
    const own = await preflight("/api/api-keys", dashboardOrigin);
    expect(own.headers.get("access-control-allow-origin")).toBe(
      dashboardOrigin,
    );
  });

  test("the consent API and /oauth/authorize are not cross-origin", async () => {
    for (const path of ["/api/oauth/grants", "/oauth/authorize"]) {
      const res = await preflight(path, "https://evil.example");
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
    }
  });
});

describe("challenges", () => {
  test("/mcp without a token is a 401 naming the resource metadata", async () => {
    const res = await mcp("/mcp");
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(
      `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp", scope="mcp"`,
    );
  });

  test("a rejected token adds invalid_token; the admin MCP asks for full", async () => {
    const res = await mcp("/mcp/admin", "ato_nope");
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(
      `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp/admin", scope="full", error="invalid_token"`,
    );
  });

  test("an mcp-scoped token on /mcp/admin is a 403 insufficient_scope", async () => {
    const clientId = await registerClient();
    const tokens = await tokensFor(clientId, { scope: "mcp" });
    const res = await mcp("/mcp/admin", tokens.access_token);
    expect(res.status).toBe(403);
    expect(res.headers.get("www-authenticate")).toBe(
      `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp/admin", scope="full", error="insufficient_scope"`,
    );
  });

  test("the admin MCP needs a server admin: a plain 403 for anyone else", async () => {
    const clientId = await registerClient();
    const extra = { scope: "full", resource: `${base}/mcp/admin` };
    const member = await tokensFor(clientId, extra, jwt.bob);
    const refused = await mcp("/mcp/admin", member.access_token);
    expect(refused.status).toBe(403);
    expect(refused.headers.get("www-authenticate")).toBeNull();
    const admin = await tokensFor(clientId, extra, jwt.alice);
    expect((await mcp("/mcp/admin", admin.access_token)).status).toBe(200);
  });

  test("an API 401 carries the challenge and keeps its JSON body", async () => {
    const res = await call("/api/api-keys");
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(
      `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"`,
    );
    expect(await res.json()).toEqual({
      error: "UNAUTHORIZED",
      message: "Missing authentication",
    });
  });

  test("an API 401 for a refused credential adds invalid_token", async () => {
    const res = await call("/api/api-keys", {
      headers: { authorization: "Bearer ato_nope" },
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(
      `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource", error="invalid_token"`,
    );
  });

  test("the Bearer scheme is case-insensitive on the API and /mcp", async () => {
    for (const scheme of ["bearer", "BEARER"]) {
      const api = await call("/api/api-keys", {
        headers: { authorization: `${scheme} ${fullKey}` },
      });
      expect(api.status).toBe(200);
      const res = await postJson("/mcp", INITIALIZE, {
        accept: "application/json, text/event-stream",
        authorization: `${scheme} ${fullKey}`,
      });
      expect(res.status).toBe(200);
    }
  });
});

describe("the full flow over HTTP", () => {
  test("register, authorize, consent, token, MCP, refresh, replay, revoke", async () => {
    // register
    const registered = await register({
      redirect_uris: ["http://127.0.0.1/callback"],
      client_name: "Flow App",
      grant_types: ["authorization_code", "refresh_token"],
      token_endpoint_auth_method: "client_secret_basic",
      some_future_field: true,
    });
    expect(registered.status).toBe(201);
    expect(registered.headers.get("cache-control")).toBe("no-store");
    const client = (await registered.json()) as Record<string, unknown>;
    expect(client).toMatchObject({
      client_name: "Flow App",
      token_endpoint_auth_method: "none",
    });
    expect(client).not.toHaveProperty("client_secret");
    const clientId = client.client_id as string;

    // authorize: a pending request, the console takes over
    const requestId = await startRequest(clientId, {
      resource: `${base}/mcp`,
    });

    // consent: read, then approve
    const view = await call(`/api/oauth/requests/${requestId}`, {
      headers: cookieOf(jwt.alice),
    });
    expect(view.status).toBe(200);
    expect(await view.json()).toMatchObject({
      id: requestId,
      client: { id: clientId, name: "Flow App", kind: "dynamic", host: null },
      redirect: {
        uri: "http://127.0.0.1:54012/callback",
        host: "127.0.0.1:54012",
        loopback: true,
      },
      scopes: [{ name: "mcp" }],
      resource: `${base}/mcp`,
      user: { username: "alice", avatarUrl: "" },
    });
    const decision = await decide(requestId, true);
    expect(decision.status).toBe(200);
    const { redirectTo } = (await decision.json()) as { redirectTo: string };
    const redirected = new URL(redirectTo);
    expect(`${redirected.origin}${redirected.pathname}`).toBe(
      "http://127.0.0.1:54012/callback",
    );
    expect(redirected.searchParams.get("state")).toBe("st-1");
    expect(redirected.searchParams.get("iss")).toBe(base);
    const code = redirected.searchParams.get("code") as string;
    // single use: the request is gone
    expect((await decide(requestId, true)).status).toBe(404);

    // token (form body)
    const exchanged = await form("/oauth/token", {
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      code_verifier: pkce.verifier,
      redirect_uri: "http://127.0.0.1:54012/callback",
    });
    expect(exchanged.status).toBe(200);
    expect(exchanged.headers.get("cache-control")).toBe("no-store");
    expect(exchanged.headers.get("pragma")).toBe("no-cache");
    const tokens = (await exchanged.json()) as {
      access_token: string;
      refresh_token: string;
      token_type: string;
      expires_in: number;
      scope: string;
    };
    expect(tokens).toMatchObject({
      token_type: "Bearer",
      expires_in: 3600,
      scope: "mcp",
    });
    expect(tokens.access_token).toMatch(/^ato_/);
    expect(tokens.refresh_token).toMatch(/^atr_/);

    // /mcp initialize with the access token; the API refuses it (audience)
    const init = await mcp("/mcp", tokens.access_token);
    expect(init.status).toBe(200);
    expect(init.headers.get("mcp-session-id")).toBeTruthy();
    const api = await call("/api/api-keys", {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    });
    expect(api.status).toBe(401);

    // refresh rotates
    const refreshed = await form("/oauth/token", {
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: tokens.refresh_token,
    });
    expect(refreshed.status).toBe(200);
    const next = (await refreshed.json()) as typeof tokens;
    expect(next.refresh_token).not.toBe(tokens.refresh_token);
    expect((await mcp("/mcp", next.access_token)).status).toBe(200);

    // replaying the old refresh token (outside the grace window of a
    // concurrent refresh would be the same path; inside it is a plain
    // invalid_grant) never succeeds
    const replay = await form("/oauth/token", {
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: tokens.refresh_token,
    });
    expect(replay.status).toBe(400);
    expect(((await replay.json()) as { error: string }).error).toBe(
      "invalid_grant",
    );

    // revoke the access token, then the refresh token (the whole grant)
    const revokedAccess = await form("/oauth/revoke", {
      token: next.access_token,
      client_id: clientId,
    });
    expect(revokedAccess.status).toBe(200);
    expect(await revokedAccess.json()).toEqual({});
    expect((await mcp("/mcp", next.access_token)).status).toBe(401);

    const revokedGrant = await form("/oauth/revoke", {
      token: next.refresh_token,
      client_id: clientId,
    });
    expect(revokedGrant.status).toBe(200);
    const afterRevoke = await form("/oauth/token", {
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: next.refresh_token,
    });
    expect(afterRevoke.status).toBe(400);
  });

  test("a replayed authorization code revokes the grant it produced", async () => {
    const clientId = await registerClient();
    const code = await approvedCode(clientId);
    const exchange = () =>
      form("/oauth/token", {
        grant_type: "authorization_code",
        client_id: clientId,
        code,
        code_verifier: pkce.verifier,
      });
    const first = await exchange();
    expect(first.status).toBe(200);
    const tokens = (await first.json()) as { access_token: string };
    const second = await exchange();
    expect(second.status).toBe(400);
    expect(((await second.json()) as { error: string }).error).toBe(
      "invalid_grant",
    );
    expect((await mcp("/mcp", tokens.access_token)).status).toBe(401);
  });

  test("a grant with full scope reaches the HTTP API; JSON token bodies work", async () => {
    const clientId = await registerClient();
    const code = await approvedCode(clientId, {
      scope: "full",
      resource: base,
    });
    const res = await postJson("/oauth/token", {
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      code_verifier: pkce.verifier,
    });
    expect(res.status).toBe(200);
    const tokens = (await res.json()) as {
      access_token: string;
      scope: string;
    };
    expect(tokens.scope).toBe("full");
    const api = await call("/api/api-keys", {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    });
    expect(api.status).toBe(200);
  });

  test("denying redirects with access_denied, state and iss", async () => {
    const clientId = await registerClient();
    const requestId = await startRequest(clientId);
    const res = await decide(requestId, false);
    expect(res.status).toBe(200);
    const { redirectTo } = (await res.json()) as { redirectTo: string };
    const url = new URL(redirectTo);
    expect(url.searchParams.get("error")).toBe("access_denied");
    expect(url.searchParams.get("state")).toBe("st-1");
    expect(url.searchParams.get("iss")).toBe(base);
    expect(url.searchParams.has("code")).toBe(false);
  });

  test("a client metadata document client goes through the same flow", async () => {
    const clientId = "https://app.example.com/oauth/client.json";
    documents.set(
      clientId,
      JSON.stringify({
        client_id: clientId,
        client_name: "Doc App",
        redirect_uris: ["http://localhost/callback"],
      }),
    );
    const requestId = await startRequest(clientId, {
      redirect_uri: "http://localhost:3118/callback",
    });
    const view = await call(`/api/oauth/requests/${requestId}`, {
      headers: cookieOf(jwt.alice),
    });
    expect(await view.json()).toMatchObject({
      client: {
        id: clientId,
        name: "Doc App",
        kind: "metadata_document",
        host: "app.example.com",
      },
    });
  });
});

describe("authorize", () => {
  const errorRedirect = async (url: string) => {
    const res = await call(url);
    expect(res.status).toBe(302);
    return new URL(res.headers.get("location") ?? "");
  };

  test("an unknown client is never redirected to its redirect_uri", async () => {
    const location = await errorRedirect(authorizeUrl("atlc_unknown"));
    expect(`${location.origin}${location.pathname}`).toBe(`${base}/connect`);
    expect(location.searchParams.get("error")).toBe("invalid_client");
    expect(location.searchParams.get("error_description")).toBeTruthy();
  });

  test("a redirect_uri that does not match is not redirected to either", async () => {
    const clientId = await registerClient();
    const location = await errorRedirect(
      authorizeUrl(clientId, { redirect_uri: "https://evil.example/cb" }),
    );
    expect(location.origin).toBe(new URL(base).origin);
    expect(location.searchParams.get("error")).toBe("invalid_redirect_uri");
  });

  test("a client with no client_id at all lands on the console error view", async () => {
    const location = await errorRedirect("/oauth/authorize?response_type=code");
    expect(location.pathname).toBe("/connect");
    expect(location.searchParams.get("error")).toBe("invalid_client");
  });

  test("a request problem is reported to the client with state and iss", async () => {
    const clientId = await registerClient();
    const location = await errorRedirect(
      authorizeUrl(clientId, { code_challenge_method: "plain" }),
    );
    expect(`${location.origin}${location.pathname}`).toBe(
      "http://127.0.0.1:54012/callback",
    );
    expect(location.searchParams.get("error")).toBe("invalid_request");
    expect(location.searchParams.get("state")).toBe("st-1");
    expect(location.searchParams.get("iss")).toBe(base);
  });

  test("a resource of another origin is invalid_target, by redirect", async () => {
    const clientId = await registerClient();
    const location = await errorRedirect(
      authorizeUrl(clientId, { resource: "https://other.example/mcp" }),
    );
    expect(location.searchParams.get("error")).toBe("invalid_target");
    expect(location.searchParams.get("iss")).toBe(base);
  });

  test("an address gets 120 authorizations an hour, answered on the console", async () => {
    const clientId = await registerClient();
    const from = (address: string) =>
      call(authorizeUrl(clientId), { headers: { "x-forwarded-for": address } });
    for (let i = 0; i < 120; i++) {
      const res = await from("93.185.4.1");
      expect(new URL(res.headers.get("location") ?? "").pathname).toBe(
        "/connect",
      );
    }
    const limited = await from("93.185.4.1");
    expect(limited.status).toBe(302);
    const location = new URL(limited.headers.get("location") ?? "");
    expect(`${location.origin}${location.pathname}`).toBe(`${base}/connect`);
    expect(location.searchParams.get("error")).toBe("temporarily_unavailable");
    expect(location.searchParams.get("error_description")).toBe(
      "Too many authorization requests",
    );
    expect(location.searchParams.has("request")).toBe(false);
    // another address is unaffected
    const other = await from("93.185.4.2");
    expect(new URL(other.headers.get("location") ?? "").pathname).toBe(
      "/connect",
    );
    expect(
      new URL(other.headers.get("location") ?? "").searchParams.has("request"),
    ).toBe(true);
  });
});

describe("consent API", () => {
  test("the decision is refused without an Origin and with a foreign one", async () => {
    const clientId = await registerClient();
    const requestId = await startRequest(clientId);
    expect((await decide(requestId, true, cookieOf(jwt.alice))).status).toBe(
      403,
    );
    expect(
      (
        await decide(requestId, true, {
          ...cookieOf(jwt.alice),
          origin: "https://evil.example",
        })
      ).status,
    ).toBe(403);
    // refused attempts leave the request pending
    expect((await decide(requestId, true)).status).toBe(200);
  });

  test("a bearer token of any kind is refused, with or without the cookie", async () => {
    const clientId = await registerClient();
    const requestId = await startRequest(clientId);
    const tokens = await tokensFor(clientId, { scope: "full", resource: base });
    for (const token of [fullKey, tokens.access_token, botKey]) {
      const bearer = { authorization: `Bearer ${token}`, ...sameOrigin };
      expect((await decide(requestId, true, bearer)).status).toBe(403);
      expect(
        (await decide(requestId, true, { ...bearer, ...cookieOf(jwt.alice) }))
          .status,
      ).toBe(403);
      const read = await call(`/api/oauth/requests/${requestId}`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(read.status).toBe(403);
    }
    // still pending
    expect((await decide(requestId, true)).status).toBe(200);
  });

  test("no session is a 401, a non-JSON body is a 400", async () => {
    const clientId = await registerClient();
    const requestId = await startRequest(clientId);
    expect((await decide(requestId, true, sameOrigin)).status).toBe(401);
    expect(
      (
        await call(`/api/oauth/requests/${requestId}`, {
          headers: { cookie: "sandbox_token=garbage" },
        })
      ).status,
    ).toBe(401);
    const asForm = await form(
      `/api/oauth/requests/${requestId}/decision`,
      { approve: "true" },
      { ...cookieOf(jwt.alice), ...sameOrigin },
    );
    expect(asForm.status).toBe(400);
    const asText = await call(`/api/oauth/requests/${requestId}/decision`, {
      method: "POST",
      headers: {
        "content-type": "text/plain",
        ...cookieOf(jwt.alice),
        ...sameOrigin,
      },
      body: '{"approve":true}',
    });
    expect(asText.status).toBe(400);
    expect((await decide(requestId, true)).status).toBe(200);
  });

  test("an unknown request is a 404", async () => {
    const res = await call("/api/oauth/requests/nope", {
      headers: cookieOf(jwt.alice),
    });
    expect(res.status).toBe(404);
  });
});

describe("connected apps", () => {
  test("a person lists and revokes their own grants only", async () => {
    const clientId = await registerClient();
    const tokens = await tokensFor(clientId);
    const list = await call("/api/oauth/grants", {
      headers: cookieOf(jwt.alice),
    });
    expect(list.status).toBe(200);
    const grants = (await list.json()) as Array<{
      id: string;
      client: { id: string };
      scope: string;
      resource: string;
      createdAt: string;
      lastUsedAt: string | null;
    }>;
    const grant = grants.find((g) => g.client.id === clientId);
    expect(grant).toMatchObject({ scope: "mcp", resource: base });

    // someone else's grant is a 404; an API key may list (the auth plugin)
    const asBob = await call(`/api/oauth/grants/${grant?.id}`, {
      method: "DELETE",
      headers: { ...cookieOf(jwt.bob), origin: base },
    });
    expect(asBob.status).toBe(404);
    const viaKey = await call("/api/oauth/grants", {
      headers: { authorization: `Bearer ${fullKey}` },
    });
    expect(viaKey.status).toBe(200);

    const removed = await call(`/api/oauth/grants/${grant?.id}`, {
      method: "DELETE",
      headers: { ...cookieOf(jwt.alice), origin: base },
    });
    expect(removed.status).toBe(204);
    expect((await mcp("/mcp", tokens.access_token)).status).toBe(401);
    const after = await call("/api/oauth/grants", {
      headers: cookieOf(jwt.alice),
    });
    const left = (await after.json()) as Array<{ id: string }>;
    expect(left.some((g) => g.id === grant?.id)).toBe(false);
  });

  test("a service account can't manage grants", async () => {
    const res = await call("/api/oauth/grants", {
      headers: { authorization: `Bearer ${botKey}` },
    });
    expect(res.status).toBe(403);
  });
});

describe("token endpoint errors", () => {
  const errorOf = async (res: Response) => {
    expect(res.headers.get("cache-control")).toBe("no-store");
    return (await res.json()) as { error: string; error_description?: string };
  };

  test("a missing or unknown grant_type", async () => {
    const missing = await form("/oauth/token", { client_id: "x" });
    expect(missing.status).toBe(400);
    expect((await errorOf(missing)).error).toBe("invalid_request");
    const unknown = await form("/oauth/token", {
      grant_type: "client_credentials",
      client_id: "x",
    });
    expect(unknown.status).toBe(400);
    expect((await errorOf(unknown)).error).toBe("unsupported_grant_type");
  });

  test("an unknown client is a 401 invalid_client naming Basic", async () => {
    const res = await form("/oauth/token", {
      grant_type: "authorization_code",
      client_id: "atlc_unknown",
      code: "c",
      code_verifier: "v".repeat(50),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("Basic");
    expect((await errorOf(res)).error).toBe("invalid_client");
  });

  test("client authentication (a secret) is refused", async () => {
    const clientId = await registerClient();
    const viaBasic = await form(
      "/oauth/token",
      { grant_type: "refresh_token", refresh_token: "atr_x" },
      { authorization: `Basic ${btoa(`${clientId}:s3cret`)}` },
    );
    expect(viaBasic.status).toBe(401);
    expect((await errorOf(viaBasic)).error).toBe("invalid_client");
    const viaBody = await form("/oauth/token", {
      grant_type: "refresh_token",
      refresh_token: "atr_x",
      client_id: clientId,
      client_secret: "s3cret",
    });
    expect(viaBody.status).toBe(401);
  });

  test("a Basic header without a secret supplies the client_id", async () => {
    const clientId = await registerClient();
    const res = await form(
      "/oauth/token",
      { grant_type: "refresh_token", refresh_token: "atr_unknown" },
      { authorization: `Basic ${btoa(`${clientId}:`)}` },
    );
    expect(res.status).toBe(400);
    expect((await errorOf(res)).error).toBe("invalid_grant");
  });

  test("an unknown code is invalid_grant; an unsupported body type is invalid_request", async () => {
    const clientId = await registerClient();
    const res = await form("/oauth/token", {
      grant_type: "authorization_code",
      client_id: clientId,
      code: "nope",
      code_verifier: "v".repeat(50),
    });
    expect(res.status).toBe(400);
    expect((await errorOf(res)).error).toBe("invalid_grant");
    const text = await call("/oauth/token", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "grant_type=refresh_token",
    });
    expect(text.status).toBe(400);
    expect((await errorOf(text)).error).toBe("invalid_request");
  });

  test("a wrong PKCE verifier is invalid_grant and burns the code", async () => {
    const clientId = await registerClient();
    const code = await approvedCode(clientId);
    const wrong = await form("/oauth/token", {
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      code_verifier: "w".repeat(60),
    });
    expect((await errorOf(wrong)).error).toBe("invalid_grant");
    const right = await form("/oauth/token", {
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      code_verifier: pkce.verifier,
    });
    expect(right.status).toBe(400);
  });
});

describe("registration", () => {
  const errorOf = async (res: Response) =>
    ((await res.json()) as { error: string }).error;

  test("redirect_uris are required and checked", async () => {
    const none = await register({ client_name: "x" });
    expect(none.status).toBe(400);
    expect(await errorOf(none)).toBe("invalid_redirect_uri");
    const plain = await register({ redirect_uris: ["http://example.com/cb"] });
    expect(plain.status).toBe(400);
    expect(await errorOf(plain)).toBe("invalid_redirect_uri");
  });

  test("a body that is not JSON, or too large, is refused", async () => {
    const text = await call("/oauth/register", {
      method: "POST",
      headers: {
        "content-type": "text/plain",
        "x-forwarded-for": "93.185.2.1",
      },
      body: "{}",
    });
    expect(text.status).toBe(400);
    expect(await errorOf(text)).toBe("invalid_client_metadata");
    const broken = await postJson("/oauth/register", "{nope", {
      "x-forwarded-for": "93.185.2.2",
    });
    expect(broken.status).toBe(400);
    const big = await postJson(
      "/oauth/register",
      JSON.stringify({
        redirect_uris: ["http://127.0.0.1/cb"],
        software_version: "x".repeat(20_000),
      }),
      { "x-forwarded-for": "93.185.2.3" },
    );
    expect(big.status).toBe(413);
  });

  test("an address gets 20 registrations an hour", async () => {
    const address = "93.185.3.1";
    for (let i = 0; i < 20; i++) {
      const res = await register(
        { redirect_uris: ["http://127.0.0.1/cb"] },
        address,
      );
      expect(res.status).toBe(201);
    }
    const limited = await register(
      { redirect_uris: ["http://127.0.0.1/cb"] },
      address,
    );
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({
      error: "invalid_request",
      error_description: "Too many registrations",
    });
    // another address is unaffected
    const other = await register(
      { redirect_uris: ["http://127.0.0.1/cb"] },
      "93.185.3.2",
    );
    expect(other.status).toBe(201);
  });

  test("forging X-Forwarded-For entries does not dodge the limit", async () => {
    const edge = "93.185.5.1";
    for (let i = 0; i < 20; i++) {
      const res = await register(
        { redirect_uris: ["http://127.0.0.1/cb"] },
        `7.7.${i}.1, ${edge}, 10.42.0.3`,
      );
      expect(res.status).toBe(201);
    }
    const limited = await register(
      { redirect_uris: ["http://127.0.0.1/cb"] },
      `7.7.99.1, ${edge}, 10.42.0.3`,
    );
    expect(limited.status).toBe(429);
  });
});

describe("revocation", () => {
  test("a missing token is invalid_request; an unknown one is a plain 200", async () => {
    const missing = await form("/oauth/revoke", { client_id: "x" });
    expect(missing.status).toBe(400);
    expect(((await missing.json()) as { error: string }).error).toBe(
      "invalid_request",
    );
    const unknown = await postJson("/oauth/revoke", { token: "atr_unknown" });
    expect(unknown.status).toBe(200);
    expect(await unknown.json()).toEqual({});
  });

  test("another client can't revoke the token", async () => {
    const owner = await registerClient();
    const tokens = await tokensFor(owner);
    const other = await registerClient();
    const res = await form("/oauth/revoke", {
      token: tokens.access_token,
      client_id: other,
    });
    expect(res.status).toBe(200);
    expect((await mcp("/mcp", tokens.access_token)).status).toBe(200);
  });
});

describe("return_to after login", () => {
  const returnCookie = async (returnTo: string) => {
    const res = await call(
      `/auth/github?return_to=${encodeURIComponent(returnTo)}`,
    );
    expect(res.status).toBe(302);
    return res.headers
      .getSetCookie()
      .find((cookie) => cookie.startsWith("auth_return_to="));
  };

  test("a URL on the console's origin is remembered", async () => {
    const target = `${base}/connect?request=abc`;
    const cookie = await returnCookie(target);
    expect(decodeURIComponent(cookie ?? "")).toContain(target);
  });

  test("other origins and userinfo are not", async () => {
    const host = new URL(base).host;
    for (const url of [
      "https://evil.example/connect",
      `https://evil.example@${host}/connect`,
      `javascript:alert(1)//${base}`,
      "//evil.example/connect",
    ]) {
      expect(await returnCookie(url)).toBeUndefined();
    }
  });
});
