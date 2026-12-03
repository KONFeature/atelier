import { describe, expect, test } from "bun:test";
import {
  assertClientIdUrl,
  CIMD_MAX_BYTES,
  CimdFetcher,
  isSpecialUseAddress,
} from "./cimd-fetcher.ts";
import { OAuthError } from "./oauth-error.ts";

const BASE = "https://atelier.example.com";
const ID = "https://app.example.com/oauth/client.json";

const doc = (fields: Record<string, unknown> = {}) =>
  JSON.stringify({
    client_id: ID,
    client_name: "App",
    redirect_uris: ["http://localhost/callback"],
    ...fields,
  });

function fetcher(
  respond: (url: string, init: RequestInit) => Response | Promise<Response>,
  addresses = ["93.184.216.34"],
) {
  const calls: { url: string; init: RequestInit }[] = [];
  const instance = new CimdFetcher({
    resolve: async () => addresses,
    fetch: async (url, init) => {
      calls.push({ url, init });
      return respond(url, init);
    },
  });
  return { instance, calls };
}

async function failure(promise: Promise<unknown>): Promise<OAuthError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof OAuthError) return error;
    throw error;
  }
  throw new Error("expected a failure");
}

describe("special-use addresses", () => {
  test("IPv4 special-use ranges are refused", () => {
    for (const ip of [
      "0.0.0.0",
      "0.1.2.3",
      "10.0.0.1",
      "100.64.0.1",
      "100.127.255.255",
      "127.0.0.1",
      "169.254.169.254",
      "172.16.0.1",
      "172.31.255.255",
      "192.0.0.1",
      "192.0.2.1",
      "192.168.1.1",
      "198.18.0.1",
      "198.51.100.1",
      "203.0.113.1",
      "224.0.0.1",
      "255.255.255.255",
    ]) {
      expect(isSpecialUseAddress(ip)).toBe(true);
    }
  });

  test("public IPv4 addresses pass", () => {
    for (const ip of ["93.184.216.34", "8.8.8.8", "172.32.0.1", "100.63.0.1"]) {
      expect(isSpecialUseAddress(ip)).toBe(false);
    }
  });

  test("IPv6 special-use ranges are refused", () => {
    for (const ip of [
      "::",
      "::1",
      "fe80::1",
      "fc00::1",
      "fd12:3456::1",
      "ff02::1",
      "2001:db8::1",
      "2001::1",
      "64:ff9b::7f00:1",
      "100::1",
      "2002:7f00:1::",
    ]) {
      expect(isSpecialUseAddress(ip)).toBe(true);
    }
  });

  test("IPv4-mapped IPv6 follows the IPv4 rule", () => {
    expect(isSpecialUseAddress("::ffff:127.0.0.1")).toBe(true);
    expect(isSpecialUseAddress("::ffff:7f00:1")).toBe(true);
    expect(isSpecialUseAddress("::ffff:10.1.2.3")).toBe(true);
    expect(isSpecialUseAddress("::ffff:169.254.169.254")).toBe(true);
    expect(isSpecialUseAddress("::ffff:93.184.216.34")).toBe(false);
  });

  test("public IPv6 passes, garbage is refused", () => {
    expect(isSpecialUseAddress("2606:2800:220:1:248:1893:25c8:1946")).toBe(
      false,
    );
    expect(isSpecialUseAddress("not-an-ip")).toBe(true);
  });
});

describe("client_id URL", () => {
  test("accepts a canonical https URL with a path", () => {
    expect(assertClientIdUrl(ID, BASE).host).toBe("app.example.com");
  });

  test("refuses the rest", () => {
    for (const id of [
      "http://app.example.com/x",
      "https://app.example.com",
      "https://app.example.com/",
      "https://app.example.com/x?y=1",
      "https://app.example.com/x?",
      "https://app.example.com/x#f",
      "https://user@app.example.com/x",
      "https://app.example.com/a/../x",
      "https://app.example.com/a/./x",
      "https://APP.example.com/x",
      "not a url",
    ]) {
      expect(() => assertClientIdUrl(id, BASE)).toThrow(OAuthError);
    }
  });

  test("refuses Atelier's own resources", () => {
    for (const own of [`${BASE}/mcp`, `${BASE}/mcp/admin`, `${BASE}/mcp/`]) {
      expect(() => assertClientIdUrl(own, BASE)).toThrow(OAuthError);
    }
    expect(() => assertClientIdUrl(`${BASE}/`, BASE)).toThrow(OAuthError);
  });
});

describe("CimdFetcher.fetch", () => {
  test("returns the validated metadata and asks politely", async () => {
    const { instance, calls } = fetcher(() => new Response(doc()));
    const { metadata, ttlMs } = await instance.fetch(ID, BASE);
    expect(metadata.name).toBe("App");
    expect(metadata.redirectUris).toEqual(["http://localhost/callback"]);
    expect(metadata.grantTypes).toEqual([
      "authorization_code",
      "refresh_token",
    ]);
    expect(ttlMs).toBe(60 * 60 * 1000);
    expect(calls).toHaveLength(1);
    const init = calls[0]?.init;
    expect(init?.redirect).toBe("manual");
    expect(init?.method).toBe("GET");
    expect(init?.headers).toEqual({ Accept: "application/json" });
    expect(init?.signal).toBeDefined();
  });

  test("the name falls back to the client_id host", async () => {
    const { instance } = fetcher(
      () =>
        new Response(
          JSON.stringify({
            client_id: ID,
            redirect_uris: ["https://a.example/cb"],
          }),
        ),
    );
    expect((await instance.fetch(ID, BASE)).metadata.name).toBe(
      "app.example.com",
    );
  });

  test("the cache TTL follows max-age, clamped to 5 min .. 24 h", async () => {
    const ttl = async (cacheControl?: string) => {
      const { instance } = fetcher(
        () =>
          new Response(doc(), {
            headers: cacheControl ? { "cache-control": cacheControl } : {},
          }),
      );
      return (await instance.fetch(ID, BASE)).ttlMs;
    };
    expect(await ttl("max-age=600")).toBe(600_000);
    expect(await ttl("public, max-age=5")).toBe(5 * 60 * 1000);
    expect(await ttl("max-age=999999999")).toBe(24 * 60 * 60 * 1000);
    expect(await ttl("no-cache")).toBe(60 * 60 * 1000);
  });

  test("a special-use address is refused before any request", async () => {
    for (const address of [
      "127.0.0.1",
      "10.0.0.5",
      "::1",
      "::ffff:192.168.0.1",
    ]) {
      const { instance, calls } = fetcher(() => new Response(doc()), [address]);
      const error = await failure(instance.fetch(ID, BASE));
      expect(error.code).toBe("invalid_client");
      expect(calls).toHaveLength(0);
    }
  });

  test("one special-use address among public ones is enough to refuse", async () => {
    const { instance, calls } = fetcher(
      () => new Response(doc()),
      ["93.184.216.34", "169.254.169.254"],
    );
    expect((await failure(instance.fetch(ID, BASE))).code).toBe(
      "invalid_client",
    );
    expect(calls).toHaveLength(0);
  });

  test("an IP literal host is checked without resolving", async () => {
    const id = "https://127.0.0.1/client.json";
    const { instance, calls } = fetcher(() => new Response("{}"));
    expect((await failure(instance.fetch(id, BASE))).code).toBe(
      "invalid_client",
    );
    const v6 = "https://[::1]/client.json";
    expect((await failure(instance.fetch(v6, BASE))).code).toBe(
      "invalid_client",
    );
    expect(calls).toHaveLength(0);
  });

  test("DNS: not found is permanent, other failures transient", async () => {
    const lookupFailing = (code: string) =>
      new CimdFetcher({
        resolve: async () => {
          throw Object.assign(new Error(code), { code });
        },
        fetch: async () => new Response(doc()),
      });
    expect(
      (await failure(lookupFailing("ENOTFOUND").fetch(ID, BASE))).code,
    ).toBe("invalid_client");
    const error = await failure(lookupFailing("EAI_AGAIN").fetch(ID, BASE));
    expect(error.code).toBe("temporarily_unavailable");
    expect(error.status).toBe(503);
  });

  test("a redirect is an error, never followed", async () => {
    const { instance, calls } = fetcher(
      () =>
        new Response(null, {
          status: 302,
          headers: { location: "http://127.0.0.1/" },
        }),
    );
    expect((await failure(instance.fetch(ID, BASE))).code).toBe(
      "invalid_client",
    );
    expect(calls).toHaveLength(1);
  });

  test("only 200 is accepted: 4xx permanent, 408/429/5xx transient", async () => {
    const code = async (status: number) => {
      const { instance } = fetcher(() => new Response("x", { status }));
      return (await failure(instance.fetch(ID, BASE))).code;
    };
    expect(await code(404)).toBe("invalid_client");
    expect(await code(204)).toBe("invalid_client");
    expect(await code(500)).toBe("temporarily_unavailable");
    expect(await code(503)).toBe("temporarily_unavailable");
    expect(await code(429)).toBe("temporarily_unavailable");
    expect(await code(408)).toBe("temporarily_unavailable");
  });

  test("a network error or timeout is transient", async () => {
    const { instance } = fetcher(() => {
      throw new Error("connection reset");
    });
    expect((await failure(instance.fetch(ID, BASE))).code).toBe(
      "temporarily_unavailable",
    );
  });

  test("a DNS lookup that never answers times out as transient", async () => {
    const instance = new CimdFetcher({
      resolve: () => new Promise<string[]>(() => {}),
      fetch: async () => new Response(doc()),
      timeoutMs: 20,
    });
    const error = await failure(instance.fetch(ID, BASE));
    expect(error.code).toBe("temporarily_unavailable");
    expect(error.status).toBe(503);
  });

  test("the error text leaves out the upstream status", async () => {
    for (const status of [404, 503]) {
      const { instance } = fetcher(
        () => new Response("secret upstream body", { status }),
      );
      const error = await failure(instance.fetch(ID, BASE));
      expect(error.description).toBe(
        "The app's client metadata document could not be fetched",
      );
      expect(error.description).not.toContain(String(status));
    }
  });

  test("a body over 5 KB is refused, by header and by streaming", async () => {
    const big = doc({ client_name: "x".repeat(CIMD_MAX_BYTES) });
    const streamed = fetcher(() => new Response(big));
    expect((await failure(streamed.instance.fetch(ID, BASE))).code).toBe(
      "invalid_client",
    );
    const declared = fetcher(
      () => new Response(doc(), { headers: { "content-length": "999999" } }),
    );
    expect((await failure(declared.instance.fetch(ID, BASE))).code).toBe(
      "invalid_client",
    );
  });

  test("a document just under the cap is fine", async () => {
    const pad = "x".repeat(CIMD_MAX_BYTES - doc().length - 40);
    const { instance } = fetcher(() => new Response(doc({ software_id: pad })));
    expect((await instance.fetch(ID, BASE)).metadata.name).toBe("App");
  });

  test("invalid documents are permanent errors", async () => {
    const bodies: Record<string, string> = {
      "not json": "<html>",
      "an array": "[]",
      "client_id mismatch": doc({ client_id: "https://evil.example.com/x" }),
      "no client_id": JSON.stringify({
        redirect_uris: ["https://a.example/cb"],
      }),
      "a client_secret": doc({ client_secret: "s3cret" }),
      client_secret_expires_at: doc({ client_secret_expires_at: 0 }),
      "a secret auth method": doc({
        token_endpoint_auth_method: "client_secret_basic",
      }),
      "supported methods without none": doc({
        token_endpoint_auth_methods_supported: ["client_secret_post"],
      }),
      "no redirect_uris": doc({ redirect_uris: undefined }),
      "empty redirect_uris": doc({ redirect_uris: [] }),
      "a bad redirect uri": doc({
        redirect_uris: ["http://evil.example.com/cb"],
      }),
      "a custom scheme": doc({ redirect_uris: ["cursor://app/cb"] }),
      "no usable grant type": doc({ grant_types: ["client_credentials"] }),
      "no usable response type": doc({ response_types: ["token"] }),
    };
    for (const [label, body] of Object.entries(bodies)) {
      const { instance } = fetcher(() => new Response(body));
      const error = await failure(instance.fetch(ID, BASE));
      expect([label, error.code]).toEqual([label, "invalid_client"]);
    }
  });

  test("none and a supported-methods list holding none are accepted", async () => {
    const { instance } = fetcher(
      () =>
        new Response(
          doc({
            token_endpoint_auth_method: "none",
            token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
            grant_types: ["authorization_code", "client_credentials"],
          }),
        ),
    );
    expect((await instance.fetch(ID, BASE)).metadata.grantTypes).toEqual([
      "authorization_code",
    ]);
  });
});
