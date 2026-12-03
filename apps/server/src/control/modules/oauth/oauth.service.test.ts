import { beforeEach, describe, expect, test } from "bun:test";
import { useTestDatabase } from "../../../runtime/test-database.ts";
import { NotFoundError } from "../../../shared/errors.ts";
import { sha256Hex } from "./oauth.helpers.ts";
import { createOAuthKit, pkcePair, TEST_BASE } from "./oauth.test-support.ts";
import { OAuthError } from "./oauth-error.ts";

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const CIMD_ID = "https://app.example.com/oauth/client.json";

let kit: ReturnType<typeof createOAuthKit>;

beforeEach(() => {
  useTestDatabase();
  kit = createOAuthKit();
});

function oauthError(run: () => unknown): OAuthError {
  try {
    run();
  } catch (error) {
    if (error instanceof OAuthError) return error;
    throw error;
  }
  throw new Error("expected an OAuthError");
}

const authorizeParams = (
  clientId: string,
  extra: Record<string, string> = {},
) => {
  const pkce = pkcePair();
  return {
    response_type: "code",
    client_id: clientId,
    code_challenge: pkce.challenge,
    code_challenge_method: "S256",
    ...extra,
  };
};

describe("registerClient", () => {
  test("registers a public client and echoes the metadata", () => {
    const response = kit.service.registerClient({
      redirect_uris: ["http://127.0.0.1/cb", "https://app.example.com/cb"],
      client_name: "  My App  ",
      client_uri: "https://app.example.com",
      logo_uri: "https://app.example.com/logo.png",
      application_type: "web",
      software_id: "app",
      software_version: "1.2",
      scope: "mcp",
    });
    expect(response.client_id).toMatch(/^atlc_[a-z0-9]{24}$/);
    expect(response).toMatchObject({
      client_name: "My App",
      redirect_uris: ["http://127.0.0.1/cb", "https://app.example.com/cb"],
      client_uri: "https://app.example.com",
      logo_uri: "https://app.example.com/logo.png",
      application_type: "web",
      software_id: "app",
      software_version: "1.2",
      scope: "mcp",
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    });
    expect(typeof response.client_id_issued_at).toBe("number");
    expect(response).not.toHaveProperty("client_secret");
  });

  test("defaults, unknown fields ignored, auth method forced to none", () => {
    const response = kit.service.registerClient({
      redirect_uris: ["http://localhost:8080/cb"],
      token_endpoint_auth_method: "client_secret_post",
      jwks_uri: "https://x.example/jwks",
      contacts: ["a@b.c"],
      something_new: { nested: true },
    });
    expect(response).toMatchObject({
      client_name: "Unnamed app",
      application_type: "native",
      token_endpoint_auth_method: "none",
    });
    expect(response).not.toHaveProperty("something_new");
    expect(response).not.toHaveProperty("client_secret");
  });

  test("redirect_uris are required, 1 to 10, and follow the rules", () => {
    const code = (body: unknown) =>
      oauthError(() => kit.service.registerClient(body)).code;
    expect(code({})).toBe("invalid_redirect_uri");
    expect(code({ redirect_uris: [] })).toBe("invalid_redirect_uri");
    expect(code({ redirect_uris: "http://localhost/cb" })).toBe(
      "invalid_redirect_uri",
    );
    expect(
      code({
        redirect_uris: Array.from(
          { length: 11 },
          (_, i) => `https://a.example/${i}`,
        ),
      }),
    ).toBe("invalid_redirect_uri");
    expect(code({ redirect_uris: ["http://example.com/cb"] })).toBe(
      "invalid_redirect_uri",
    );
    expect(code({ redirect_uris: ["cursor://x/cb"] })).toBe(
      "invalid_redirect_uri",
    );
    expect(code({ redirect_uris: ["https://a.example/cb#f"] })).toBe(
      "invalid_redirect_uri",
    );
    expect(code({ redirect_uris: ["https://a.example/cb", 3] })).toBe(
      "invalid_redirect_uri",
    );
  });

  test("a body that is not an object is invalid metadata", () => {
    for (const body of [null, "x", [], 3]) {
      expect(oauthError(() => kit.service.registerClient(body)).code).toBe(
        "invalid_client_metadata",
      );
    }
  });

  test("grant and response types are filtered; an empty result is invalid", () => {
    const uris = ["https://a.example/cb"];
    expect(
      kit.service.registerClient({
        redirect_uris: uris,
        grant_types: ["authorization_code", "client_credentials"],
        response_types: ["code", "token"],
      }),
    ).toMatchObject({
      grant_types: ["authorization_code"],
      response_types: ["code"],
    });
    for (const extra of [
      { grant_types: ["client_credentials"] },
      { grant_types: [] },
      { response_types: ["token"] },
    ]) {
      expect(
        oauthError(() =>
          kit.service.registerClient({ redirect_uris: uris, ...extra }),
        ).code,
      ).toBe("invalid_client_metadata");
    }
  });

  test("logo and client URIs that are not https are dropped, the name is capped", () => {
    const response = kit.service.registerClient({
      redirect_uris: ["https://a.example/cb"],
      client_name: "x".repeat(300),
      client_uri: "javascript:alert(1)",
      logo_uri: "http://a.example/logo.png",
    });
    expect((response.client_name as string).length).toBe(100);
    expect(response).not.toHaveProperty("client_uri");
    expect(response).not.toHaveProperty("logo_uri");
  });
});

describe("startAuthorization", () => {
  test("a valid request waits for consent", async () => {
    const clientId = kit.registerClient();
    const result = await kit.service.startAuthorization(
      authorizeParams(clientId),
      TEST_BASE,
    );
    expect(result.kind).toBe("consent");
    if (result.kind !== "consent") return;
    expect(result.requestId).toMatch(/^[a-z0-9]{32}$/);
    const view = kit.service.getConsentView(result.requestId);
    expect(view).toMatchObject({
      id: result.requestId,
      client: {
        id: clientId,
        name: "Unnamed app",
        kind: "dynamic",
        host: null,
      },
      redirect: {
        uri: "http://127.0.0.1/callback",
        host: "127.0.0.1",
        loopback: true,
      },
      scopes: [{ name: "mcp" }],
      resource: TEST_BASE,
    });
  });

  test("an unknown or missing client is fatal", async () => {
    for (const client_id of [undefined, "atlc_nope", "http://x.example/c"]) {
      const result = await kit.service.startAuthorization(
        { ...authorizeParams("x"), client_id },
        TEST_BASE,
      );
      expect(result).toMatchObject({ kind: "fatal", error: "invalid_client" });
    }
  });

  test("loopback redirect URIs match on any port, including localhost", async () => {
    const localhost = kit.registerClient("http://localhost/callback");
    const ip = kit.registerClient("http://127.0.0.1:1111/cb");
    const v6 = kit.registerClient("http://[::1]/cb");
    for (const [clientId, uri] of [
      [localhost, "http://localhost:54012/callback"],
      [ip, "http://127.0.0.1:9999/cb"],
      [v6, "http://[::1]:7/cb"],
    ] as const) {
      const result = await kit.service.startAuthorization(
        authorizeParams(clientId, { redirect_uri: uri }),
        TEST_BASE,
      );
      expect(result.kind).toBe("consent");
      if (result.kind === "consent") {
        expect(kit.service.getConsentView(result.requestId)?.redirect.uri).toBe(
          uri,
        );
      }
    }
  });

  test("a different loopback path, host or an https mismatch is fatal", async () => {
    const localhost = kit.registerClient("http://localhost/callback");
    const web = kit.service.registerClient({
      redirect_uris: ["https://app.example.com/cb"],
    }).client_id as string;
    for (const [clientId, uri] of [
      [localhost, "http://localhost:1/other"],
      [localhost, "http://127.0.0.1:1/callback"],
      [web, "https://app.example.com:8443/cb"],
      [web, "https://app.example.com/cb/"],
      [web, "https://evil.example.com/cb"],
    ] as const) {
      expect(
        await kit.service.startAuthorization(
          authorizeParams(clientId, { redirect_uri: uri }),
          TEST_BASE,
        ),
      ).toMatchObject({ kind: "fatal", error: "invalid_redirect_uri" });
    }
  });

  test("an omitted redirect_uri needs exactly one registered", async () => {
    const one = kit.registerClient("https://app.example.com/cb");
    const two = kit.service.registerClient({
      redirect_uris: ["https://a.example/cb", "https://b.example/cb"],
    }).client_id as string;
    const used = await kit.service.startAuthorization(
      authorizeParams(one),
      TEST_BASE,
    );
    expect(used.kind).toBe("consent");
    if (used.kind === "consent") {
      expect(kit.service.getConsentView(used.requestId)?.redirect.uri).toBe(
        "https://app.example.com/cb",
      );
    }
    expect(
      await kit.service.startAuthorization(authorizeParams(two), TEST_BASE),
    ).toMatchObject({
      kind: "fatal",
      error: "invalid_redirect_uri",
    });
  });

  test("protocol errors go back to the client with state and iss", async () => {
    const clientId = kit.registerClient("https://app.example.com/cb?tenant=a");
    const cases: [Record<string, string | undefined>, string][] = [
      [{ response_type: "token" }, "unsupported_response_type"],
      [{ response_type: undefined }, "unsupported_response_type"],
      [{ code_challenge: undefined }, "invalid_request"],
      [{ code_challenge: "short" }, "invalid_request"],
      [{ code_challenge_method: "plain" }, "invalid_request"],
      [{ code_challenge_method: undefined }, "invalid_request"],
      [{ resource: "https://other.example.com/mcp" }, "invalid_target"],
      [{ resource: `${TEST_BASE}/v1` }, "invalid_target"],
      [
        { resource: [`${TEST_BASE}/mcp`, TEST_BASE] as never },
        "invalid_target",
      ],
    ];
    for (const [override, error] of cases) {
      const result = await kit.service.startAuthorization(
        { ...authorizeParams(clientId, { state: "st 1" }), ...override },
        TEST_BASE,
      );
      expect(result.kind).toBe("client-error");
      if (result.kind !== "client-error") continue;
      expect(result.error).toBe(error);
      const url = new URL(result.redirectTo);
      expect(url.origin + url.pathname).toBe("https://app.example.com/cb");
      expect(url.searchParams.get("tenant")).toBe("a");
      expect(url.searchParams.get("error")).toBe(error);
      expect(url.searchParams.get("error_description")).toBeTruthy();
      expect(url.searchParams.get("state")).toBe("st 1");
      expect(url.searchParams.get("iss")).toBe(TEST_BASE);
    }
  });

  test("a client error without state omits it; a repeated resource is fine", async () => {
    const clientId = kit.registerClient();
    const result = await kit.service.startAuthorization(
      { ...authorizeParams(clientId), response_type: "token" },
      TEST_BASE,
    );
    if (result.kind !== "client-error")
      throw new Error("expected client-error");
    expect(new URL(result.redirectTo).searchParams.has("state")).toBe(false);
    const repeated = await kit.service.startAuthorization(
      {
        ...authorizeParams(clientId),
        resource: [`${TEST_BASE}/mcp`, `${TEST_BASE}/mcp/`],
      },
      TEST_BASE,
    );
    expect(repeated.kind).toBe("consent");
  });

  test("scope and resource defaults", async () => {
    const clientId = kit.registerClient();
    const scopeOf = async (extra: Record<string, string>) => {
      const result = await kit.service.startAuthorization(
        authorizeParams(clientId, extra),
        TEST_BASE,
      );
      if (result.kind !== "consent") throw new Error(JSON.stringify(result));
      return kit.service
        .getConsentView(result.requestId)
        ?.scopes.map((s) => s.name);
    };
    expect(await scopeOf({})).toEqual(["mcp"]);
    expect(await scopeOf({ resource: TEST_BASE })).toEqual(["full"]);
    expect(await scopeOf({ resource: `${TEST_BASE}/mcp` })).toEqual(["mcp"]);
    expect(await scopeOf({ resource: `${TEST_BASE}/mcp/admin` })).toEqual([
      "full",
    ]);
    expect(await scopeOf({ scope: "openid offline_access" })).toEqual(["mcp"]);
    expect(await scopeOf({ scope: "mcp full" })).toEqual(["full"]);
    expect(
      await scopeOf({ scope: "full", resource: `${TEST_BASE}/mcp` }),
    ).toEqual(["full"]);
  });

  test("the pending request expires after 10 minutes", async () => {
    const clientId = kit.registerClient();
    const result = await kit.service.startAuthorization(
      authorizeParams(clientId),
      TEST_BASE,
    );
    if (result.kind !== "consent") throw new Error("expected consent");
    kit.clock.advance(10 * MIN + 1);
    expect(kit.service.getConsentView(result.requestId)).toBeUndefined();
    expect(() =>
      kit.service.decide(result.requestId, "alice", true, TEST_BASE),
    ).toThrow(NotFoundError);
  });
});

describe("metadata document clients", () => {
  test("authorize fetches, caches, and reports a verified host", async () => {
    kit.serveClient(CIMD_ID, {}, { "cache-control": "max-age=600" });
    const first = await kit.service.startAuthorization(
      authorizeParams(CIMD_ID, {
        redirect_uri: "http://localhost:54012/callback",
      }),
      TEST_BASE,
    );
    expect(first.kind).toBe("consent");
    if (first.kind === "consent") {
      expect(kit.service.getConsentView(first.requestId)?.client).toMatchObject(
        {
          id: CIMD_ID,
          name: "Test App",
          kind: "metadata_document",
          host: "app.example.com",
        },
      );
    }
    await kit.service.startAuthorization(authorizeParams(CIMD_ID), TEST_BASE);
    expect(kit.fetched).toHaveLength(1);
    kit.clock.advance(10 * MIN + 1);
    await kit.service.startAuthorization(authorizeParams(CIMD_ID), TEST_BASE);
    expect(kit.fetched).toHaveLength(2);
  });

  test("the default cache lifetime is one hour", async () => {
    kit.serveClient(CIMD_ID);
    await kit.service.startAuthorization(authorizeParams(CIMD_ID), TEST_BASE);
    kit.clock.advance(59 * MIN);
    await kit.service.startAuthorization(authorizeParams(CIMD_ID), TEST_BASE);
    expect(kit.fetched).toHaveLength(1);
    kit.clock.advance(2 * MIN);
    await kit.service.startAuthorization(authorizeParams(CIMD_ID), TEST_BASE);
    expect(kit.fetched).toHaveLength(2);
  });

  test("errors are fatal and never cached", async () => {
    const outcome = () =>
      kit.service.startAuthorization(authorizeParams(CIMD_ID), TEST_BASE);
    expect(await outcome()).toMatchObject({
      kind: "fatal",
      error: "invalid_client",
    });
    kit.documents.set(CIMD_ID, { status: 503 });
    expect(await outcome()).toMatchObject({
      kind: "fatal",
      error: "temporarily_unavailable",
    });
    kit.documents.set(CIMD_ID, { body: "{}" });
    expect(await outcome()).toMatchObject({
      kind: "fatal",
      error: "invalid_client",
    });
    expect(kit.fetched).toHaveLength(3);
    expect(kit.repository.getClient(CIMD_ID)).toBeUndefined();
    kit.serveClient(CIMD_ID);
    expect((await outcome()).kind).toBe("consent");
  });

  test("a special-use host never reaches the network", async () => {
    kit.serveClient(CIMD_ID);
    kit.dns.set("app.example.com", ["10.0.0.7"]);
    expect(
      await kit.service.startAuthorization(authorizeParams(CIMD_ID), TEST_BASE),
    ).toMatchObject({ kind: "fatal", error: "invalid_client" });
    expect(kit.fetched).toHaveLength(0);
  });

  test("a client_id equal to the issuer or a resource is refused", async () => {
    for (const id of [
      TEST_BASE,
      `${TEST_BASE}/mcp`,
      `${TEST_BASE}/mcp/admin`,
    ]) {
      kit.serveClient(id);
      expect(
        await kit.service.startAuthorization(authorizeParams(id), TEST_BASE),
      ).toMatchObject({
        kind: "fatal",
        error: "invalid_client",
      });
    }
    expect(kit.fetched).toHaveLength(0);
  });

  test("the redirect_uri must match the document", async () => {
    kit.serveClient(CIMD_ID, { redirect_uris: ["https://app.example.com/cb"] });
    expect(
      await kit.service.startAuthorization(
        authorizeParams(CIMD_ID, {
          redirect_uri: "https://evil.example.com/cb",
        }),
        TEST_BASE,
      ),
    ).toMatchObject({ kind: "fatal", error: "invalid_redirect_uri" });
  });

  test("token endpoints use the cached row and never fetch", async () => {
    kit.serveClient(CIMD_ID);
    const { code, verifier } = await kit.authorize(CIMD_ID);
    const fetchesBefore = kit.fetched.length;
    kit.clock.advance(2 * MIN); // within the code TTL, the cache may be stale
    const tokens = kit.service.exchangeCode(
      { client_id: CIMD_ID, code, code_verifier: verifier },
      TEST_BASE,
    );
    kit.service.refresh(
      { client_id: CIMD_ID, refresh_token: tokens.refresh_token },
      TEST_BASE,
    );
    kit.service.revoke({ token: tokens.access_token, client_id: CIMD_ID });
    expect(kit.fetched).toHaveLength(fetchesBefore);
    const gone = oauthError(() =>
      kit.service.exchangeCode(
        {
          client_id: "https://unknown.example.com/c",
          code,
          code_verifier: verifier,
        },
        TEST_BASE,
      ),
    );
    expect(gone).toMatchObject({ code: "invalid_client", status: 401 });
    expect(kit.fetched).toHaveLength(fetchesBefore);
  });
});

describe("decide", () => {
  async function pending(extra: Record<string, string> = {}) {
    const clientId = kit.registerClient("https://app.example.com/cb?tenant=a");
    const result = await kit.service.startAuthorization(
      authorizeParams(clientId, extra),
      TEST_BASE,
    );
    if (result.kind !== "consent") throw new Error("expected consent");
    return { clientId, requestId: result.requestId };
  }

  test("approve answers code, state and iss and keeps the registered query", async () => {
    const { requestId } = await pending({ state: "s&t" });
    const { redirectTo } = kit.service.decide(
      requestId,
      "alice",
      true,
      TEST_BASE,
    );
    const url = new URL(redirectTo);
    expect(url.origin + url.pathname).toBe("https://app.example.com/cb");
    expect(url.searchParams.get("tenant")).toBe("a");
    expect(url.searchParams.get("code")).toMatch(/^[a-z0-9]{43}$/);
    expect(url.searchParams.get("state")).toBe("s&t");
    expect(url.searchParams.get("iss")).toBe(TEST_BASE);
  });

  test("no state from the client means none in the redirect", async () => {
    const { requestId } = await pending();
    const url = new URL(
      kit.service.decide(requestId, "alice", true, TEST_BASE).redirectTo,
    );
    expect(url.searchParams.has("state")).toBe(false);
  });

  test("deny answers access_denied", async () => {
    const { requestId } = await pending({ state: "abc" });
    const url = new URL(
      kit.service.decide(requestId, "alice", false, TEST_BASE).redirectTo,
    );
    expect(url.searchParams.get("error")).toBe("access_denied");
    expect(url.searchParams.get("state")).toBe("abc");
    expect(url.searchParams.get("iss")).toBe(TEST_BASE);
    expect(url.searchParams.has("code")).toBe(false);
  });

  test("a request is single use, whatever the decision", async () => {
    const approved = await pending();
    kit.service.decide(approved.requestId, "alice", true, TEST_BASE);
    expect(() =>
      kit.service.decide(approved.requestId, "alice", true, TEST_BASE),
    ).toThrow(NotFoundError);
    expect(kit.service.getConsentView(approved.requestId)).toBeUndefined();
    const denied = await pending();
    kit.service.decide(denied.requestId, "alice", false, TEST_BASE);
    expect(() =>
      kit.service.decide(denied.requestId, "alice", true, TEST_BASE),
    ).toThrow(NotFoundError);
    expect(() =>
      kit.service.decide("unknown", "alice", true, TEST_BASE),
    ).toThrow(NotFoundError);
  });

  test("only a human can decide, and a refusal leaves the request pending", async () => {
    const { requestId } = await pending();
    expect(() =>
      kit.service.decide(requestId, "sa_bot", true, TEST_BASE),
    ).toThrow("person");
    expect(() =>
      kit.service.decide(requestId, "ghost", true, TEST_BASE),
    ).toThrow("person");
    expect(kit.service.getConsentView(requestId)).toBeDefined();
  });
});

describe("exchangeCode", () => {
  async function approved(extra: Record<string, string> = {}) {
    const clientId = kit.registerClient();
    const { code, verifier } = await kit.authorize(clientId, extra);
    return { clientId, code, verifier };
  }
  const exchange = (
    p: { clientId: string; code: string; verifier: string },
    extra = {},
  ) =>
    kit.service.exchangeCode(
      {
        client_id: p.clientId,
        code: p.code,
        code_verifier: p.verifier,
        ...extra,
      },
      TEST_BASE,
    );

  test("returns an access and a refresh token bound to a grant", async () => {
    const p = await approved();
    const tokens = exchange(p);
    expect(tokens).toMatchObject({
      token_type: "Bearer",
      expires_in: 3600,
      scope: "mcp",
    });
    expect(tokens.access_token).toMatch(/^ato_[a-z0-9]{43}$/);
    expect(tokens.refresh_token).toMatch(/^atr_[a-z0-9]{43}$/);
    expect(kit.service.validateAccessToken(tokens.access_token)).toMatchObject({
      userId: "alice",
      scope: "mcp",
      resourceClass: "root",
    });
    expect(kit.service.listGrants("alice")).toHaveLength(1);
  });

  test("only hashes are stored", async () => {
    const { tokens } = await kit.issueTokens();
    expect(kit.repository.getToken(tokens.access_token)).toBeUndefined();
    expect(kit.repository.getToken(sha256Hex(tokens.access_token))?.kind).toBe(
      "access",
    );
    expect(kit.repository.getToken(sha256Hex(tokens.refresh_token))?.kind).toBe(
      "refresh",
    );
  });

  test("a code works once; replaying it revokes the grant and its tokens", async () => {
    const p = await approved();
    const tokens = exchange(p);
    expect(oauthError(() => exchange(p)).code).toBe("invalid_grant");
    expect(kit.service.validateAccessToken(tokens.access_token)).toBeNull();
    expect(kit.service.listGrants("alice")).toHaveLength(0);
    expect(
      oauthError(() =>
        kit.service.refresh(
          { client_id: p.clientId, refresh_token: tokens.refresh_token },
          TEST_BASE,
        ),
      ).code,
    ).toBe("invalid_grant");
  });

  test("an expired code is refused", async () => {
    const p = await approved();
    kit.clock.advance(5 * MIN + 1);
    expect(oauthError(() => exchange(p)).code).toBe("invalid_grant");
    expect(kit.service.listGrants("alice")).toHaveLength(0);
  });

  test("an unknown code is invalid_grant", async () => {
    const p = await approved();
    expect(oauthError(() => exchange({ ...p, code: "nope" })).code).toBe(
      "invalid_grant",
    );
  });

  test("each check rejects with invalid_grant", async () => {
    const mismatches: ((p: {
      clientId: string;
      code: string;
      verifier: string;
    }) => unknown)[] = [
      (p) => exchange({ ...p, clientId: kit.registerClient() }),
      (p) => exchange(p, { redirect_uri: "http://127.0.0.1:5001/callback" }),
      (p) => exchange({ ...p, verifier: "b".repeat(43) }),
      (p) => exchange({ ...p, verifier: "short" }),
    ];
    for (const attempt of mismatches) {
      const p = await approved({
        redirect_uri: "http://127.0.0.1:5000/callback",
      });
      expect(oauthError(() => attempt(p)).code).toBe("invalid_grant");
    }
  });

  test("a malformed code_verifier is invalid_grant and does not burn the code", async () => {
    const p = await approved();
    for (const verifier of [
      "short",
      "a".repeat(42),
      "a".repeat(129),
      `${"a".repeat(42)} `,
      `${"a".repeat(42)}/`,
    ]) {
      expect(oauthError(() => exchange({ ...p, verifier })).code).toBe(
        "invalid_grant",
      );
    }
    expect(exchange(p).access_token).toBeDefined();
  });

  test("a missing code_verifier is invalid_request and does not burn the code", async () => {
    const p = await approved();
    expect(
      oauthError(() =>
        kit.service.exchangeCode(
          { client_id: p.clientId, code: p.code },
          TEST_BASE,
        ),
      ).code,
    ).toBe("invalid_request");
    expect(exchange(p).access_token).toBeDefined();
  });

  test("redirect_uri may be absent, or equal", async () => {
    const absent = await approved({
      redirect_uri: "http://127.0.0.1:5000/callback",
    });
    expect(exchange(absent).access_token).toBeDefined();
    const equal = await approved({
      redirect_uri: "http://127.0.0.1:5000/callback",
    });
    expect(
      exchange(equal, { redirect_uri: "http://127.0.0.1:5000/callback" })
        .access_token,
    ).toBeDefined();
  });

  test("missing parameters are invalid_request, an unknown client invalid_client", async () => {
    const p = await approved();
    expect(
      oauthError(() =>
        kit.service.exchangeCode(
          { client_id: p.clientId, code_verifier: p.verifier },
          TEST_BASE,
        ),
      ).code,
    ).toBe("invalid_request");
    expect(
      oauthError(() =>
        kit.service.exchangeCode(
          { client_id: p.clientId, code: p.code },
          TEST_BASE,
        ),
      ).code,
    ).toBe("invalid_request");
    expect(
      oauthError(() =>
        kit.service.exchangeCode(
          { code: p.code, code_verifier: p.verifier },
          TEST_BASE,
        ),
      ).code,
    ).toBe("invalid_request");
    expect(
      oauthError(() => exchange({ ...p, clientId: "atlc_nope" })),
    ).toMatchObject({
      code: "invalid_client",
      status: 401,
    });
  });

  test("a resource must match the authorized class", async () => {
    const p = await approved({ resource: `${TEST_BASE}/mcp` });
    expect(
      oauthError(() => exchange(p, { resource: `${TEST_BASE}/mcp/admin` }))
        .code,
    ).toBe("invalid_target");
    const q = await approved({ resource: `${TEST_BASE}/mcp` });
    expect(
      oauthError(() => exchange(q, { resource: "https://other.example.com" }))
        .code,
    ).toBe("invalid_target");
    const r = await approved({ resource: `${TEST_BASE}/mcp` });
    expect(
      exchange(r, { resource: `${TEST_BASE}/mcp/` }).access_token,
    ).toBeDefined();
  });

  test("the user must still exist and be human", async () => {
    const p = await approved();
    const q = await approved();
    kit.users.delete("alice");
    expect(oauthError(() => exchange(p)).code).toBe("invalid_grant");
    kit.users.set("alice", { id: "alice", kind: "service" });
    expect(oauthError(() => exchange(q)).code).toBe("invalid_grant");
  });
});

describe("refresh", () => {
  const rotate = (clientId: string, refreshToken: string, extra = {}) =>
    kit.service.refresh(
      { client_id: clientId, refresh_token: refreshToken, ...extra },
      TEST_BASE,
    );

  test("rotates: a new pair, a fresh 90 days, the old one rotated", async () => {
    const { clientId, tokens } = await kit.issueTokens();
    kit.clock.advance(HOUR);
    const next = rotate(clientId, tokens.refresh_token);
    expect(next.access_token).not.toBe(tokens.access_token);
    expect(next.refresh_token).not.toBe(tokens.refresh_token);
    expect(next).toMatchObject({
      token_type: "Bearer",
      expires_in: 3600,
      scope: "mcp",
    });
    const old = kit.repository.getToken(sha256Hex(tokens.refresh_token));
    expect(old?.rotatedAt).toBe(kit.clock.now().toISOString());
    expect(old?.replacedBy).toBe(sha256Hex(next.refresh_token));
    kit.clock.advance(89 * DAY);
    expect(rotate(clientId, next.refresh_token).refresh_token).toBeDefined();
  });

  test("a refresh token expires after 90 days", async () => {
    const { clientId, tokens } = await kit.issueTokens();
    kit.clock.advance(90 * DAY + 1);
    expect(oauthError(() => rotate(clientId, tokens.refresh_token)).code).toBe(
      "invalid_grant",
    );
  });

  test("reuse after the grace window revokes the whole grant", async () => {
    const { clientId, tokens } = await kit.issueTokens();
    const next = rotate(clientId, tokens.refresh_token);
    kit.clock.advance(31 * 1000);
    expect(oauthError(() => rotate(clientId, tokens.refresh_token)).code).toBe(
      "invalid_grant",
    );
    expect(kit.service.validateAccessToken(next.access_token)).toBeNull();
    expect(oauthError(() => rotate(clientId, next.refresh_token)).code).toBe(
      "invalid_grant",
    );
    expect(kit.service.listGrants("alice")).toHaveLength(0);
  });

  test("reuse within 30 s of an unused successor is benign", async () => {
    const { clientId, tokens } = await kit.issueTokens();
    const next = rotate(clientId, tokens.refresh_token);
    kit.clock.advance(20 * 1000);
    expect(oauthError(() => rotate(clientId, tokens.refresh_token)).code).toBe(
      "invalid_grant",
    );
    expect(kit.service.listGrants("alice")).toHaveLength(1);
    expect(kit.service.validateAccessToken(next.access_token)).not.toBeNull();
    expect(rotate(clientId, next.refresh_token).refresh_token).toBeDefined();
  });

  test("reuse within 30 s once the successor was rotated revokes", async () => {
    const { clientId, tokens } = await kit.issueTokens();
    const next = rotate(clientId, tokens.refresh_token);
    rotate(clientId, next.refresh_token);
    kit.clock.advance(5 * 1000);
    expect(oauthError(() => rotate(clientId, tokens.refresh_token)).code).toBe(
      "invalid_grant",
    );
    expect(kit.service.listGrants("alice")).toHaveLength(0);
  });

  test("a client mismatch is invalid_grant and revokes nothing", async () => {
    const { tokens } = await kit.issueTokens();
    const other = kit.registerClient();
    expect(oauthError(() => rotate(other, tokens.refresh_token)).code).toBe(
      "invalid_grant",
    );
    expect(kit.service.listGrants("alice")).toHaveLength(1);
  });

  test("unknown tokens, an access token, missing parameters, unknown client", async () => {
    const { clientId, tokens } = await kit.issueTokens();
    expect(oauthError(() => rotate(clientId, "atr_nope")).code).toBe(
      "invalid_grant",
    );
    expect(oauthError(() => rotate(clientId, tokens.access_token)).code).toBe(
      "invalid_grant",
    );
    expect(
      oauthError(() => kit.service.refresh({ client_id: clientId }, TEST_BASE))
        .code,
    ).toBe("invalid_request");
    expect(
      oauthError(() => rotate("atlc_nope", tokens.refresh_token)),
    ).toMatchObject({
      code: "invalid_client",
      status: 401,
    });
  });

  test("scope can be narrowed, never widened", async () => {
    const { clientId, tokens } = await kit.issueTokens({ scope: "full" });
    expect(tokens.scope).toBe("full");
    const narrowed = rotate(clientId, tokens.refresh_token, { scope: "mcp" });
    expect(narrowed.scope).toBe("mcp");
    expect(kit.service.validateAccessToken(narrowed.access_token)?.scope).toBe(
      "mcp",
    );
    // the grant keeps its own scope
    const again = rotate(clientId, narrowed.refresh_token);
    expect(again.scope).toBe("full");
    const widened = await kit.issueTokens({ scope: "mcp" });
    expect(
      oauthError(() =>
        rotate(widened.clientId, widened.tokens.refresh_token, {
          scope: "full",
        }),
      ).code,
    ).toBe("invalid_scope");
    // unknown scope names are ignored
    expect(
      rotate(clientId, again.refresh_token, { scope: "openid" }).scope,
    ).toBe("full");
  });

  test("a resource must match the grant's class", async () => {
    const { clientId, tokens } = await kit.issueTokens({
      resource: `${TEST_BASE}/mcp`,
    });
    expect(
      oauthError(() =>
        rotate(clientId, tokens.refresh_token, { resource: TEST_BASE }),
      ).code,
    ).toBe("invalid_target");
    expect(
      rotate(clientId, tokens.refresh_token, { resource: `${TEST_BASE}/mcp` })
        .access_token,
    ).toBeDefined();
  });

  test("a user who is gone or not human loses the grant", async () => {
    const { clientId, tokens } = await kit.issueTokens();
    kit.users.delete("alice");
    expect(oauthError(() => rotate(clientId, tokens.refresh_token)).code).toBe(
      "invalid_grant",
    );
    kit.users.set("alice", { id: "alice", kind: "human" });
    expect(kit.service.listGrants("alice")).toHaveLength(0);
  });
});

describe("validateAccessToken", () => {
  test("unknown, refresh, expired and revoked tokens are null", async () => {
    const { tokens } = await kit.issueTokens();
    expect(kit.service.validateAccessToken("ato_nope")).toBeNull();
    expect(kit.service.validateAccessToken(tokens.refresh_token)).toBeNull();
    kit.clock.advance(HOUR + 1);
    expect(kit.service.validateAccessToken(tokens.access_token)).toBeNull();
  });

  test("touches the grant's last_used_at at most every 5 minutes", async () => {
    const { tokens } = await kit.issueTokens();
    const lastUsed = () => kit.service.listGrants("alice")[0]?.lastUsedAt;
    expect(lastUsed()).toBeNull();
    kit.service.validateAccessToken(tokens.access_token);
    const first = lastUsed();
    expect(first).toBe(kit.clock.now().toISOString());
    kit.clock.advance(4 * MIN);
    kit.service.validateAccessToken(tokens.access_token);
    expect(lastUsed()).toBe(first as string);
    kit.clock.advance(2 * MIN);
    kit.service.validateAccessToken(tokens.access_token);
    expect(lastUsed()).toBe(kit.clock.now().toISOString());
  });

  test("reports the resource class of the grant", async () => {
    const { tokens } = await kit.issueTokens({
      resource: `${TEST_BASE}/mcp/admin`,
    });
    expect(kit.service.validateAccessToken(tokens.access_token)).toMatchObject({
      scope: "full",
      resourceClass: "mcp-admin",
    });
  });
});

describe("revoke", () => {
  test("a refresh token revokes the whole grant", async () => {
    const { clientId, tokens } = await kit.issueTokens();
    kit.service.revoke({ token: tokens.refresh_token, client_id: clientId });
    expect(kit.service.validateAccessToken(tokens.access_token)).toBeNull();
    expect(kit.service.listGrants("alice")).toHaveLength(0);
  });

  test("an access token revokes only itself", async () => {
    const { tokens } = await kit.issueTokens();
    kit.service.revoke({
      token: tokens.access_token,
      token_type_hint: "access_token",
    });
    expect(kit.service.validateAccessToken(tokens.access_token)).toBeNull();
    expect(kit.service.listGrants("alice")).toHaveLength(1);
  });

  test("unknown tokens and tokens of another client are a no-op", async () => {
    const { tokens } = await kit.issueTokens();
    const other = kit.registerClient();
    kit.service.revoke({ token: "atr_unknown" });
    kit.service.revoke({ token: tokens.refresh_token, client_id: other });
    kit.service.revoke({ token: tokens.access_token, client_id: other });
    expect(kit.service.validateAccessToken(tokens.access_token)).not.toBeNull();
    expect(kit.service.listGrants("alice")).toHaveLength(1);
  });

  test("a missing token is invalid_request", () => {
    expect(oauthError(() => kit.service.revoke({})).code).toBe(
      "invalid_request",
    );
  });
});

describe("connected apps", () => {
  test("listGrants is the caller's, newest first, with the client", async () => {
    kit.users.set("bob", { id: "bob", kind: "human" });
    const first = await kit.issueTokens({ scope: "full", resource: TEST_BASE });
    kit.clock.advance(MIN);
    await kit.issueTokens();
    const clientId = kit.registerClient();
    const { code, verifier } = await kit.authorize(clientId, {}, "bob");
    kit.service.exchangeCode(
      { client_id: clientId, code, code_verifier: verifier },
      TEST_BASE,
    );

    const mine = kit.service.listGrants("alice");
    expect(mine).toHaveLength(2);
    expect(
      mine[0]?.createdAt &&
        mine[1]?.createdAt &&
        mine[0].createdAt > mine[1].createdAt,
    ).toBe(true);
    expect(mine[1]).toMatchObject({
      client: { id: first.clientId, kind: "dynamic", host: null },
      scope: "full",
      resource: TEST_BASE,
      lastUsedAt: null,
    });
    expect(kit.service.listGrants("bob")).toHaveLength(1);
    expect(kit.service.listGrants("nobody")).toEqual([]);
  });

  test("revokeGrant deletes the grant and its tokens; others' grants are 404", async () => {
    const { tokens } = await kit.issueTokens();
    const grantId = kit.service.listGrants("alice")[0]?.id as string;
    expect(() => kit.service.revokeGrant(grantId, "bob")).toThrow(
      NotFoundError,
    );
    expect(() => kit.service.revokeGrant("nope", "alice")).toThrow(
      NotFoundError,
    );
    expect(kit.service.listGrants("alice")).toHaveLength(1);
    kit.service.revokeGrant(grantId, "alice");
    expect(kit.service.listGrants("alice")).toHaveLength(0);
    expect(kit.service.validateAccessToken(tokens.access_token)).toBeNull();
    expect(
      kit.repository.getToken(sha256Hex(tokens.refresh_token)),
    ).toBeUndefined();
  });
});

describe("sweep", () => {
  test("deletes expired requests, codes and tokens, keeps live ones", async () => {
    const clientId = kit.registerClient();
    const stale = await kit.service.startAuthorization(
      authorizeParams(clientId),
      TEST_BASE,
    );
    if (stale.kind !== "consent") throw new Error("expected consent");
    await kit.authorize(clientId); // a code, never exchanged
    const { tokens } = await kit.issueTokens();
    kit.clock.advance(HOUR + MIN);
    const live = await kit.service.startAuthorization(
      authorizeParams(clientId),
      TEST_BASE,
    );
    if (live.kind !== "consent") throw new Error("expected consent");

    const counts = kit.service.sweep();
    expect(counts).toMatchObject({ requests: 1, codes: 2 });
    expect(counts.tokens).toBe(1); // the expired access token
    expect(counts.grants).toBe(0);
    expect(kit.service.getConsentView(stale.requestId)).toBeUndefined();
    expect(kit.service.getConsentView(live.requestId)).toBeDefined();
    expect(kit.service.listGrants("alice")).toHaveLength(1);
    expect(
      kit.repository.getToken(sha256Hex(tokens.refresh_token)),
    ).toBeDefined();
  });

  test("deletes grants without a live refresh token, with their tokens", async () => {
    const { clientId, tokens } = await kit.issueTokens();
    const rotated = kit.service.refresh(
      { client_id: clientId, refresh_token: tokens.refresh_token },
      TEST_BASE,
    );
    kit.clock.advance(89 * DAY);
    expect(kit.service.sweep().grants).toBe(0);
    kit.clock.advance(2 * DAY); // the 90 days of the latest refresh token ran out
    const counts = kit.service.sweep();
    expect(counts.grants).toBe(1);
    expect(kit.service.listGrants("alice")).toHaveLength(0);
    expect(
      kit.repository.getToken(sha256Hex(rotated.refresh_token)),
    ).toBeUndefined();
    expect(
      kit.repository.getToken(sha256Hex(rotated.access_token)),
    ).toBeUndefined();
  });

  test("keeps a rotated refresh token until it expires (reuse evidence)", async () => {
    const { clientId, tokens } = await kit.issueTokens();
    kit.service.refresh(
      { client_id: clientId, refresh_token: tokens.refresh_token },
      TEST_BASE,
    );
    kit.clock.advance(DAY);
    kit.service.sweep();
    expect(
      kit.repository.getToken(sha256Hex(tokens.refresh_token))?.rotatedAt,
    ).toBeTruthy();
  });

  test("deletes clients with no grant unused for 30 days, never one with a grant", async () => {
    const unused = kit.registerClient();
    const used = kit.registerClient();
    await kit.authorize(used); // touches last_used_at
    const granted = (await kit.issueTokens()).clientId;
    kit.clock.advance(29 * DAY);
    expect(kit.service.sweep().clients).toBe(0);
    kit.clock.advance(2 * DAY);
    kit.service.sweep();
    expect(kit.repository.getClient(unused)).toBeUndefined();
    expect(kit.repository.getClient(used)).toBeUndefined();
    expect(kit.repository.getClient(granted)).toBeDefined();
  });

  test("deletes idle metadata document clients too, unless they have a grant", async () => {
    const idleId = "https://idle.example.com/client.json";
    kit.serveClient(idleId);
    await kit.authorize(idleId);
    kit.serveClient(CIMD_ID);
    const { code, verifier } = await kit.authorize(CIMD_ID);
    kit.service.exchangeCode(
      { client_id: CIMD_ID, code, code_verifier: verifier },
      TEST_BASE,
    );
    kit.clock.advance(31 * DAY);
    kit.service.sweep();
    expect(kit.repository.getClient(idleId)).toBeUndefined();
    expect(kit.repository.getClient(CIMD_ID)?.kind).toBe("metadata_document");
  });

  test("a client used recently is kept", async () => {
    const clientId = kit.registerClient();
    kit.clock.advance(29 * DAY);
    await kit.authorize(clientId);
    kit.clock.advance(5 * DAY);
    kit.service.sweep();
    expect(kit.repository.getClient(clientId)).toBeDefined();
  });
});
