/**
 * Test kit for the OAuth service: a controllable clock, fake users, a fake
 * network for client metadata documents, and helpers for the common flow
 * (register, authorize, approve, exchange). Call `useTestDatabase()` first.
 */
import type { User } from "../../types.ts";
import { CimdFetcher } from "./cimd-fetcher.ts";
import { OAuthRepository } from "./oauth.repository.ts";
import { OAuthService, type TokenResponse } from "./oauth.service.ts";

export const TEST_BASE = "https://atelier.test";

/** A PKCE pair: S256 challenge of a 43-char verifier. */
export function pkcePair(seed = "a"): { verifier: string; challenge: string } {
  const verifier = seed.repeat(43).slice(0, 43);
  return {
    verifier,
    challenge: new Bun.CryptoHasher("sha256")
      .update(verifier)
      .digest("base64url"),
  };
}

export interface FakeDocument {
  status?: number;
  body?: string;
  headers?: Record<string, string>;
}

export function createOAuthKit() {
  let current = new Date("2026-01-01T00:00:00.000Z");
  const clock = {
    now: () => current,
    advance: (ms: number) => {
      current = new Date(current.getTime() + ms);
    },
  };
  const users = new Map<string, Partial<User>>([
    ["alice", { id: "alice", kind: "human", username: "alice" }],
    ["sa_bot", { id: "sa_bot", kind: "service", username: "bot[bot]" }],
  ]);
  /** Documents served by the fake network, by URL. */
  const documents = new Map<string, FakeDocument>();
  /** Hosts by name (default: one public address). */
  const dns = new Map<string, string[]>();
  const fetched: string[] = [];
  const cimd = new CimdFetcher({
    resolve: async (host) => dns.get(host) ?? ["93.184.216.34"],
    fetch: async (url) => {
      fetched.push(url);
      const doc = documents.get(url);
      if (!doc) return new Response("not found", { status: 404 });
      return new Response(doc.body ?? "", {
        status: doc.status ?? 200,
        headers: doc.headers,
      });
    },
  });
  const repository = new OAuthRepository();
  const service = new OAuthService({
    repository,
    users: { getById: (id) => users.get(id) as User | undefined },
    cimd,
    now: clock.now,
  });

  /** Serve a valid metadata document for `clientId`. */
  function serveClient(
    clientId: string,
    fields: Record<string, unknown> = {},
    headers?: Record<string, string>,
  ) {
    documents.set(clientId, {
      body: JSON.stringify({
        client_id: clientId,
        client_name: "Test App",
        redirect_uris: ["http://localhost/callback"],
        ...fields,
      }),
      headers,
    });
  }

  /** Register a DCR client with one redirect URI. */
  function registerClient(redirectUri = "http://127.0.0.1/callback"): string {
    return service.registerClient({ redirect_uris: [redirectUri] })
      .client_id as string;
  }

  /** Authorize and approve as `userId`; returns the code and PKCE verifier. */
  async function authorize(
    clientId: string,
    extra: Record<string, string> = {},
    userId = "alice",
  ): Promise<{ code: string; verifier: string; redirectTo: string }> {
    const pkce = pkcePair();
    const result = await service.startAuthorization(
      {
        response_type: "code",
        client_id: clientId,
        code_challenge: pkce.challenge,
        code_challenge_method: "S256",
        state: "xyz",
        ...extra,
      },
      TEST_BASE,
    );
    if (result.kind !== "consent") {
      throw new Error(`authorize failed: ${JSON.stringify(result)}`);
    }
    const { redirectTo } = service.decide(
      result.requestId,
      userId,
      true,
      TEST_BASE,
    );
    const code = new URL(redirectTo).searchParams.get("code") as string;
    return { code, verifier: pkce.verifier, redirectTo };
  }

  /** The whole flow for a DCR client: tokens for `alice`. */
  async function issueTokens(
    extra: Record<string, string> = {},
  ): Promise<{ clientId: string; tokens: TokenResponse }> {
    const clientId = registerClient();
    const { code, verifier } = await authorize(clientId, extra);
    const tokens = service.exchangeCode(
      { client_id: clientId, code, code_verifier: verifier },
      TEST_BASE,
    );
    return { clientId, tokens };
  }

  return {
    clock,
    users,
    documents,
    dns,
    fetched,
    repository,
    service,
    serveClient,
    registerClient,
    authorize,
    issueTokens,
  };
}
