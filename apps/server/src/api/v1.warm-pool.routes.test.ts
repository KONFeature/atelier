/**
 * A prebuild's warm pool through the real `/v1` routes, over the warm pool
 * harness (`app/warm-pools.test-support.ts`): who may set it, and what
 * `GET /v1/prebuilds` shows of it.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Elysia } from "elysia";
import type { AuthUser } from "../control/index.ts";
import type { SandboxActor } from "./app/sandbox-ops.ts";

process.env.ATELIER_SERVER_MODE = "production";
process.env.ATELIER_DEFAULT_ORG = "wp-admins";

const { useTestDatabase } = await import("../runtime/test-database.ts");
const { warmPoolHarness } = await import("./app/warm-pools.test-support.ts");
const { SandboxError, UnauthorizedError } = await import("../shared/errors.ts");
const { createV1Routes } = await import("./v1.routes.ts");

let dataDir: string;
beforeAll(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "atelier-warm-pool-routes-"));
  process.env.DATA_DIR = dataDir;
});
afterAll(async () => {
  await rm(dataDir, { recursive: true, force: true });
});
beforeEach(() => useTestDatabase());

/** The harness behind the `/v1` routes; `call` authenticates as `user`. */
function routes(h: ReturnType<typeof warmPoolHarness>) {
  const users = new Map<string, AuthUser>();
  const control = {
    ...h.control,
    authService: {
      resolveToken: async (token?: string) => {
        const user = token ? users.get(token) : undefined;
        if (!user) throw new UnauthorizedError();
        return user;
      },
    },
  };
  const container = {
    runtime: h.runtime,
    jobs: h.jobs,
    control,
    sandboxOps: h.ops,
    toolboxOps: h.toolboxes,
    warmPools: h.warm,
  } as unknown as Parameters<typeof createV1Routes>[0];
  const app = new Elysia()
    .onError(({ error, set }) => {
      if (error instanceof SandboxError) {
        set.status = error.statusCode;
        return { error: error.code, message: error.message };
      }
    })
    .use(createV1Routes(container));
  return (
    user: SandboxActor,
    method: string,
    path: string,
    payload?: unknown,
  ): Promise<Response> => {
    const token = `tok-${user.id}`;
    users.set(token, {
      ...user,
      avatarUrl: "",
      scope: user.kind === "service" ? "mcp" : "full",
    });
    return app.handle(
      new Request(`http://localhost${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: payload === undefined ? undefined : JSON.stringify(payload),
      }),
    );
  };
}

describe("PUT /v1/prebuilds/:ref/warm-pool", () => {
  test("an admin sets it in an org they are in; a service account never", async () => {
    const h = warmPoolHarness();
    const call = routes(h);
    const { ref } = await h.bake(h.admin);
    const path = `/v1/prebuilds/${ref}/warm-pool`;

    const set = await call(h.admin, "PUT", path, { size: 1, orgId: h.team });
    expect(set.status).toBe(200);
    expect(await set.json()).toMatchObject({ size: 1, orgId: h.team });

    // A service account owning the default org is a server admin, still no.
    const agent = h.bot("agent");
    const adminsOrg = h.control.defaultOrg.defaultOrgId() ?? "";
    h.control.orgMemberService.addMember(adminsOrg, agent.id, "owner");
    expect(h.control.defaultOrg.isServerAdmin(agent.id)).toBe(true);
    const refused = await call(agent, "PUT", path, { size: 2 });
    expect(refused.status).toBe(403);

    const other = h.control.organizationService.create("Other", "wp-other");
    const foreign = await call(h.admin, "PUT", path, {
      size: 2,
      orgId: other.id,
    });
    expect(foreign.status).toBe(403);
    expect(h.warm.status(h.rows()[0]?.poolId ?? "")).toMatchObject({
      size: 1,
      orgId: h.team,
    });
    await h.warm.settled();
  });
});

describe("GET /v1/prebuilds", () => {
  test("shows the pool to a viewer of the masked recipe, its org to its members only", async () => {
    const h = warmPoolHarness();
    const call = routes(h);
    const { ref } = await h.bake(h.admin);
    await h.setPool(ref, 1);
    const pool = async (user: SandboxActor) => {
      const res = await call(user, "GET", "/v1/prebuilds");
      expect(res.status).toBe(200);
      const records = (await res.json()) as {
        ref: string;
        spec?: { files?: { content: string }[] };
        warmPool?: Record<string, unknown>;
      }[];
      return records.find((r) => r.ref === ref);
    };

    const outsider = h.person(
      "outsider",
      h.control.organizationService.create("Own", "wp-own").id,
      "owner",
    );
    const seen = await pool(outsider);
    // Its file content is masked for them, the pool is still found.
    expect(seen?.spec?.files?.[0]?.content).not.toBe("print('hi')");
    expect(seen?.warmPool).toMatchObject({ size: 1, target: 1, ready: 1 });
    expect(seen?.warmPool?.orgId).toBeUndefined();
    expect(seen?.warmPool?.lastSpawnedAt).toBeUndefined();

    const member = h.person("member", h.team, "member");
    expect((await pool(member))?.warmPool?.orgId).toBe(h.team);
    expect((await pool(h.admin))?.warmPool?.orgId).toBe(h.team);
    await h.warm.settled();
  });
});
