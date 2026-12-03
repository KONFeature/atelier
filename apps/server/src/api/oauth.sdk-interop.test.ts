/**
 * Interop: the official MCP TypeScript SDK client against Atelier's OAuth
 * server, over a real socket in production mode. The SDK's own discovery,
 * registration, PKCE, token and refresh code runs unmodified; only the
 * browser is played by the test (follow `/oauth/authorize`, approve on the
 * consent API with a console session cookie).
 */
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setSystemTime,
  test,
} from "bun:test";
import {
  auth,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
} from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { Elysia } from "elysia";
import type { ControlContainer } from "../control/index.ts";
import type { ServerContainer } from "./container.ts";

process.env.ATELIER_SERVER_MODE = "production";
process.env.ATELIER_DEFAULT_ORG = "sdk-interop-team";
process.env.ATELIER_GITHUB_CLIENT_ID = "client-id";
process.env.ATELIER_GITHUB_CLIENT_SECRET = "client-secret";

const REDIRECT_URL = "http://127.0.0.1:54012/callback";
const CIMD_URL = "https://client.example/oauth/client.json";

let server: ReturnType<typeof Bun.serve>;
let control: ControlContainer;
let base: string;
let mcpUrl: URL;
let sessionCookie: string;
/** What the fake network serves for client metadata documents. */
const documents = new Map<string, string>();

/** A free port, found before the config is read: the issuer is the
 * dashboard URL and must name the listener. */
function freePort(): number {
  const probe = Bun.serve({ port: 0, fetch: () => new Response("") });
  const port = probe.port as number;
  probe.stop(true);
  return port;
}

beforeAll(async () => {
  const port = freePort();
  process.env.ATELIER_DASHBOARD_DOMAIN = `localhost:${port}`;
  const { useTestDatabase } = await import("../runtime/test-database.ts");
  useTestDatabase();
  const { createControlContainer, signJwt } = await import(
    "../control/index.ts"
  );
  const config = await import("../shared/lib/config.ts");
  base = config.dashboardUrl;
  mcpUrl = new URL(`${base}/mcp`);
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
  control.userService.upsertFromLogin(
    "alice",
    "alice",
    "alice@x.test",
    "",
    "gho_x",
  );
  control.defaultOrg.joinDefaultOrg("alice");
  sessionCookie = `sandbox_token=${await signJwt({
    id: "alice",
    username: "alice",
    avatarUrl: "",
    email: "alice@x.test",
  })}`;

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
  const app = createApp(container) as unknown as Elysia;
  server = Bun.serve({
    port,
    hostname: "127.0.0.1",
    fetch: (request) => app.fetch(request),
  });
});

afterAll(() => {
  setSystemTime();
  server.stop(true);
});

/** Every request the SDK made, in order, with its form or JSON body. */
const sdkRequests: { url: string; method: string; body: string }[] = [];

const recordingFetch: FetchLike = async (url, init) => {
  const body = init?.body;
  sdkRequests.push({
    url: String(url),
    method: init?.method ?? "GET",
    body: body === undefined || body === null ? "" : String(body),
  });
  return fetch(url, init);
};

/** The requests to `path` the SDK sent, as parsed form/JSON bodies. */
function sent(path: string): Record<string, string>[] {
  return sdkRequests
    .filter((r) => new URL(r.url).pathname === path && r.method === "POST")
    .map((r) =>
      r.body.startsWith("{")
        ? (JSON.parse(r.body) as Record<string, string>)
        : Object.fromEntries(new URLSearchParams(r.body)),
    );
}

/** An in-memory provider; `redirectToAuthorization` captures the URL. */
class MemoryProvider implements OAuthClientProvider {
  authorizationUrl?: URL;
  discovery?: OAuthDiscoveryState;
  stateValue = crypto.randomUUID();
  private information?: OAuthClientInformationMixed;
  private stored?: OAuthTokens;
  private verifier?: string;

  constructor(readonly clientMetadataUrl?: string) {}

  get redirectUrl() {
    return REDIRECT_URL;
  }
  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: "SDK Interop",
      redirect_uris: [REDIRECT_URL],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
  }
  state() {
    return this.stateValue;
  }
  clientInformation() {
    return this.information;
  }
  saveClientInformation(information: OAuthClientInformationMixed) {
    this.information = information;
  }
  tokens() {
    return this.stored;
  }
  saveTokens(tokens: OAuthTokens) {
    this.stored = tokens;
  }
  redirectToAuthorization(url: URL) {
    this.authorizationUrl = url;
  }
  saveCodeVerifier(verifier: string) {
    this.verifier = verifier;
  }
  codeVerifier() {
    if (!this.verifier) throw new Error("no code verifier saved");
    return this.verifier;
  }
  saveDiscoveryState(state: OAuthDiscoveryState) {
    this.discovery = state;
  }
  discoveryState() {
    return this.discovery;
  }
}

function newTransport(provider: OAuthClientProvider) {
  return new StreamableHTTPClientTransport(mcpUrl, {
    authProvider: provider,
    fetch: recordingFetch,
  });
}

/** The browser: follow `/oauth/authorize` to the console, read the request,
 * approve it as alice, and return where the console sends the user next. */
async function approveInConsole(authorizationUrl: URL): Promise<URL> {
  const authorize = await fetch(authorizationUrl, { redirect: "manual" });
  expect(authorize.status).toBe(302);
  const connect = new URL(authorize.headers.get("location") ?? "");
  expect(`${connect.origin}${connect.pathname}`).toBe(`${base}/connect`);
  const requestId = connect.searchParams.get("request");
  expect(requestId).toBeTruthy();

  const view = await fetch(`${base}/api/oauth/requests/${requestId}`, {
    headers: { cookie: sessionCookie },
  });
  expect(view.status).toBe(200);
  const decision = await fetch(
    `${base}/api/oauth/requests/${requestId}/decision`,
    {
      method: "POST",
      headers: {
        cookie: sessionCookie,
        origin: new URL(base).origin,
        "content-type": "application/json",
      },
      body: JSON.stringify({ approve: true }),
    },
  );
  expect(decision.status).toBe(200);
  const { redirectTo } = (await decision.json()) as { redirectTo: string };
  return new URL(redirectTo);
}

/** Connect with no tokens (the SDK discovers from the 401 and asks for
 * authorization), approve, hand the code back, and connect for real. */
async function signInThroughSdk(provider: MemoryProvider): Promise<Client> {
  const first = new Client({ name: "sdk-interop", version: "0" });
  await expect(first.connect(newTransport(provider))).rejects.toThrow(
    /unauthorized/i,
  );
  const authorizationUrl = provider.authorizationUrl as URL;
  expect(authorizationUrl).toBeInstanceOf(URL);
  const redirected = await approveInConsole(authorizationUrl);
  expect(redirected.searchParams.get("state")).toBe(provider.stateValue);
  expect(redirected.searchParams.get("iss")).toBe(base);

  const finisher = newTransport(provider);
  await finisher.finishAuth(redirected.searchParams.get("code") as string);

  const client = new Client({ name: "sdk-interop", version: "0" });
  await client.connect(newTransport(provider));
  return client;
}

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

function rawMcp(path: string, token?: string) {
  return fetch(`${base}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(INITIALIZE),
  });
}

const headersOf = (res: Response) => Object.fromEntries(res.headers);

describe("raw response headers", () => {
  test("discovery documents, token preflight and the /mcp challenge", async () => {
    const captured: Record<string, unknown> = {};
    for (const path of [
      "/.well-known/oauth-protected-resource/mcp",
      "/.well-known/oauth-authorization-server",
    ]) {
      const res = await fetch(`${base}${path}`, {
        headers: { origin: "https://evil.example" },
      });
      captured[`GET ${path}`] = { status: res.status, ...headersOf(res) };
    }
    const preflight = await fetch(`${base}/oauth/token`, {
      method: "OPTIONS",
      headers: {
        origin: "https://evil.example",
        "access-control-request-method": "POST",
        "access-control-request-headers": "content-type, mcp-protocol-version",
      },
    });
    captured["OPTIONS /oauth/token"] = {
      status: preflight.status,
      ...headersOf(preflight),
    };
    const challenge = await rawMcp("/mcp");
    captured["POST /mcp (no token)"] = {
      status: challenge.status,
      ...headersOf(challenge),
    };
    if (process.env.OAUTH_INTEROP_DUMP) {
      console.log(JSON.stringify(captured, null, 2));
    }
    expect(challenge.status).toBe(401);
  });
});

describe("the MCP SDK client signs in with a registered client", () => {
  const provider = new MemoryProvider();
  let client: Client;
  let accessToken: string;
  let firstRefreshToken: string;

  test("(1) /mcp 401 and SDK discovery from it", async () => {
    const challenge = await rawMcp("/mcp");
    expect(challenge.status).toBe(401);
    expect(challenge.headers.get("www-authenticate")).toBe(
      `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp", scope="mcp"`,
    );

    const first = new Client({ name: "sdk-interop", version: "0" });
    await expect(first.connect(newTransport(provider))).rejects.toThrow(
      /unauthorized/i,
    );
    const discovery = provider.discovery as OAuthDiscoveryState;
    expect(discovery.resourceMetadata?.resource).toBe(mcpUrl.href);
    expect(discovery.authorizationServerMetadata?.issuer).toBe(base);
    expect(discovery.authorizationServerUrl).toBe(base);
  });

  test("(2) the SDK registered with its default client metadata", () => {
    const registrations = sent("/oauth/register");
    expect(registrations).toHaveLength(1);
    expect(registrations[0]).toMatchObject({
      client_name: "SDK Interop",
      redirect_uris: [REDIRECT_URL],
      token_endpoint_auth_method: "none",
    });
    const information = provider.clientInformation();
    expect(information?.client_id).toBeTruthy();
    expect(information).not.toHaveProperty("client_secret");
  });

  test("(3) the authorization request carries PKCE and the resource", async () => {
    const url = provider.authorizationUrl as URL;
    expect(url.origin + url.pathname).toBe(`${base}/oauth/authorize`);
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("code_challenge")).toBeTruthy();
    expect(url.searchParams.get("resource")).toBe(mcpUrl.href);
    expect(url.searchParams.get("scope")).toBe("mcp");

    // (4) the consent redirect names the issuer
    const redirected = await approveInConsole(url);
    expect(redirected.searchParams.get("state")).toBe(provider.stateValue);
    expect(redirected.searchParams.get("iss")).toBe(base);

    // (3) the token request, with the verifier and the resource, is accepted
    const finisher = newTransport(provider);
    await finisher.finishAuth(redirected.searchParams.get("code") as string);
    const [exchange] = sent("/oauth/token");
    expect(exchange).toMatchObject({
      grant_type: "authorization_code",
      code_verifier: provider.codeVerifier(),
      resource: mcpUrl.href,
    });
    const tokens = provider.tokens() as OAuthTokens;
    expect(tokens.access_token).toMatch(/^ato_/);
    expect(tokens.refresh_token).toMatch(/^atr_/);
    accessToken = tokens.access_token;
    firstRefreshToken = tokens.refresh_token as string;
  });

  test("(5) initialize and tools/list work with the access token", async () => {
    client = new Client({ name: "sdk-interop", version: "0" });
    await client.connect(newTransport(provider));
    const { tools } = await client.listTools();
    expect(tools.length).toBeGreaterThan(0);
    await client.close();
  });

  test("(7) a token the SDK bound to /mcp is not valid on /mcp/admin: 401 invalid_token (audience, per the design)", async () => {
    const res = await rawMcp("/mcp/admin", accessToken);
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(
      `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp/admin", scope="full", error="invalid_token"`,
    );
  });

  test("(7) an mcp-scoped token for the API root, obtained with the SDK, is a 403 insufficient_scope on /mcp/admin", async () => {
    const rootUrl = new URL(base);
    const rooted = new MemoryProvider();
    const options = {
      serverUrl: rootUrl,
      scope: "mcp",
      fetchFn: recordingFetch,
    };
    expect(await auth(rooted, options)).toBe("REDIRECT");
    const authorizationUrl = rooted.authorizationUrl as URL;
    expect(authorizationUrl.searchParams.get("resource")).toBe(base);
    const redirected = await approveInConsole(authorizationUrl);
    expect(
      await auth(rooted, {
        ...options,
        authorizationCode: redirected.searchParams.get("code") as string,
      }),
    ).toBe("AUTHORIZED");
    const tokens = rooted.tokens() as OAuthTokens;
    expect(tokens.scope).toBe("mcp");
    const res = await rawMcp("/mcp/admin", tokens.access_token);
    expect(res.status).toBe(403);
    expect(res.headers.get("www-authenticate")).toBe(
      `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp/admin", scope="full", error="insufficient_scope"`,
    );
  });

  test("(6) SDK refresh rotates; replaying the old token after 30 s revokes the grant", async () => {
    await auth(provider, { serverUrl: mcpUrl, fetchFn: recordingFetch });
    const refresh = sent("/oauth/token").at(-1);
    expect(refresh).toMatchObject({
      grant_type: "refresh_token",
      refresh_token: firstRefreshToken,
    });
    const rotated = provider.tokens() as OAuthTokens;
    expect(rotated.refresh_token).toMatch(/^atr_/);
    expect(rotated.refresh_token).not.toBe(firstRefreshToken);
    expect(rotated.access_token).not.toBe(accessToken);
    expect((await rawMcp("/mcp", rotated.access_token)).status).toBe(200);

    const replay = () =>
      fetch(`${base}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          client_id: provider.clientInformation()?.client_id as string,
          refresh_token: firstRefreshToken,
        }),
      });
    setSystemTime(new Date(Date.now() + 31_000));
    try {
      const replayed = await replay();
      expect(replayed.status).toBe(400);
      expect(((await replayed.json()) as { error: string }).error).toBe(
        "invalid_grant",
      );
    } finally {
      setSystemTime();
    }
    // the theft response: the successor and its access token are dead too
    expect((await rawMcp("/mcp", rotated.access_token)).status).toBe(401);
    const successor = await fetch(`${base}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: provider.clientInformation()?.client_id as string,
        refresh_token: rotated.refresh_token as string,
      }),
    });
    expect(successor.status).toBe(400);
  });
});

describe("the MCP SDK client signs in with a client ID metadata document", () => {
  test("(8) CIMD: the URL is the client_id, no registration", async () => {
    documents.set(
      CIMD_URL,
      JSON.stringify({
        client_id: CIMD_URL,
        client_name: "SDK CIMD App",
        redirect_uris: [REDIRECT_URL],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    );
    const registrationsBefore = sent("/oauth/register").length;
    const provider = new MemoryProvider(CIMD_URL);
    const client = await signInThroughSdk(provider);
    expect(provider.clientInformation()?.client_id).toBe(CIMD_URL);
    expect(provider.authorizationUrl?.searchParams.get("client_id")).toBe(
      CIMD_URL,
    );
    expect(sent("/oauth/register")).toHaveLength(registrationsBefore);
    expect((await client.listTools()).tools.length).toBeGreaterThan(0);
    await client.close();
  });
});

describe("CORS", () => {
  const preflight = (path: string) =>
    fetch(`${base}${path}`, {
      method: "OPTIONS",
      headers: {
        origin: "https://evil.example",
        "access-control-request-method": "POST",
        "access-control-request-headers": "content-type",
      },
    });

  test("(9) the token endpoint allows any origin, the consent API does not", async () => {
    const token = await preflight("/oauth/token");
    expect(token.headers.get("access-control-allow-origin")).toBe(
      "https://evil.example",
    );
    const grants = await preflight("/api/oauth/grants");
    expect(grants.headers.get("access-control-allow-origin")).toBeNull();
  });
});
