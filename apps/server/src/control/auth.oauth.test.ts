/**
 * `resolveToken` for OAuth access tokens: the audience rule per surface, the
 * scope rule, the user check, and refresh tokens refused as bearers.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { useTestDatabase } from "../runtime/test-database.ts";
import { ForbiddenError, UnauthorizedError } from "../shared/errors.ts";
import { config } from "../shared/lib/config.ts";
import { AuthService, type AuthSurface } from "./auth.ts";
import {
  createOAuthKit,
  TEST_BASE,
} from "./modules/oauth/oauth.test-support.ts";
import type { User } from "./types.ts";

let kit: ReturnType<typeof createOAuthKit>;
let auth: AuthService;

beforeEach(() => {
  useTestDatabase();
  kit = createOAuthKit();
  auth = new AuthService({
    apiKeyService: {} as never,
    oauthService: kit.service,
    userService: { getById: (id) => kit.users.get(id) as User | undefined },
  });
});

const SURFACES: AuthSurface[] = ["http", "mcp", "mcp-admin"];

/** Which surfaces accept an access token, by outcome of `resolveToken`. */
async function accepted(token: string): Promise<AuthSurface[]> {
  const ok: AuthSurface[] = [];
  for (const surface of SURFACES) {
    try {
      await auth.resolveToken(token, surface);
      ok.push(surface);
    } catch {
      // refused on this surface
    }
  }
  return ok;
}

describe("resolveToken with an ato_ token", () => {
  test("resource root with scope full is accepted everywhere", async () => {
    const { tokens } = await kit.issueTokens({
      resource: TEST_BASE,
      scope: "full",
    });
    expect(await accepted(tokens.access_token)).toEqual(SURFACES);
    expect(await auth.resolveToken(tokens.access_token, "http")).toMatchObject({
      id: "alice",
      username: "alice",
      kind: "human",
      scope: "full",
    });
  });

  test("resource mcp is accepted on mcp only", async () => {
    const { tokens } = await kit.issueTokens({ resource: `${TEST_BASE}/mcp` });
    expect(await accepted(tokens.access_token)).toEqual(["mcp"]);
    const wrong = await auth
      .resolveToken(tokens.access_token, "mcp-admin")
      .catch((error) => error);
    expect(wrong).toBeInstanceOf(UnauthorizedError);
  });

  test("resource mcp-admin is accepted on mcp-admin only", async () => {
    const { tokens } = await kit.issueTokens({
      resource: `${TEST_BASE}/mcp/admin`,
    });
    expect(await accepted(tokens.access_token)).toEqual(["mcp-admin"]);
    expect(
      await auth.resolveToken(tokens.access_token, "mcp-admin"),
    ).toMatchObject({ scope: "full" });
  });

  test("an mcp scope on a root resource passes mcp, 403 elsewhere", async () => {
    const { tokens } = await kit.issueTokens();
    expect(await auth.resolveToken(tokens.access_token, "mcp")).toMatchObject({
      scope: "mcp",
    });
    for (const surface of ["http", "mcp-admin"] as const) {
      await expect(
        auth.resolveToken(tokens.access_token, surface),
      ).rejects.toBeInstanceOf(ForbiddenError);
    }
  });

  test("a surface the resource does not cover is 401 before any scope talk", async () => {
    const { tokens } = await kit.issueTokens({ resource: `${TEST_BASE}/mcp` });
    await expect(
      auth.resolveToken(tokens.access_token, "http"),
    ).rejects.toBeInstanceOf(UnauthorizedError);
  });

  test("unknown, expired and revoked tokens are 401", async () => {
    await expect(auth.resolveToken("ato_nope", "mcp")).rejects.toBeInstanceOf(
      UnauthorizedError,
    );
    const { tokens } = await kit.issueTokens({ resource: `${TEST_BASE}/mcp` });
    kit.service.revoke({ token: tokens.access_token });
    await expect(
      auth.resolveToken(tokens.access_token, "mcp"),
    ).rejects.toBeInstanceOf(UnauthorizedError);
    const fresh = await kit.issueTokens({ resource: `${TEST_BASE}/mcp` });
    kit.clock.advance(61 * 60 * 1000);
    await expect(
      auth.resolveToken(fresh.tokens.access_token, "mcp"),
    ).rejects.toBeInstanceOf(UnauthorizedError);
  });

  test("the user must still exist and be human", async () => {
    const { tokens } = await kit.issueTokens({ resource: `${TEST_BASE}/mcp` });
    kit.users.delete("alice");
    await expect(
      auth.resolveToken(tokens.access_token, "mcp"),
    ).rejects.toBeInstanceOf(UnauthorizedError);
  });

  test("works in local mode too", async () => {
    const previous = config.server.mode;
    config.server.mode = "local";
    try {
      const { tokens } = await kit.issueTokens({
        resource: TEST_BASE,
        scope: "full",
      });
      expect((await auth.resolveToken(tokens.access_token, "http")).id).toBe(
        "alice",
      );
      await expect(
        auth.resolveToken("ato_nope", "http"),
      ).rejects.toBeInstanceOf(UnauthorizedError);
    } finally {
      config.server.mode = previous;
    }
  });
});

describe("resolveToken with an atr_ token", () => {
  test("a refresh token is never a bearer", async () => {
    const { tokens } = await kit.issueTokens({
      resource: TEST_BASE,
      scope: "full",
    });
    for (const surface of SURFACES) {
      await expect(
        auth.resolveToken(tokens.refresh_token, surface),
      ).rejects.toBeInstanceOf(UnauthorizedError);
    }
  });
});
