/**
 * `create_sandbox` over MCP when the prebuild has a ready warm sandbox (the
 * scripting agent's flow): the claimed sandbox's id comes back, `running`,
 * usable at once, and reachable by its claimer only.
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
import type { AuthUser } from "../../../control/index.ts";
import type { SandboxActor } from "../../app/sandbox-ops.ts";

process.env.ATELIER_SERVER_MODE = "production";
process.env.ATELIER_DEFAULT_ORG = "wp-admins";

const { useTestDatabase } = await import("../../../runtime/test-database.ts");
const { IMAGE, RECIPE, warmPoolHarness } = await import(
  "../../app/warm-pools.test-support.ts"
);
const { registerSandboxTools } = await import("./sandbox.ts");
const { connectMcp, legacyTasks } = await import("./mcp.test-support.ts");

let dataDir: string;
beforeAll(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "atelier-mcp-warm-pool-"));
  process.env.DATA_DIR = dataDir;
});
afterAll(async () => {
  await rm(dataDir, { recursive: true, force: true });
});
beforeEach(() => useTestDatabase());

/** An MCP client of the harness's sandbox tools, as `user` with an
 * mcp-scope key. */
function connector(h: ReturnType<typeof warmPoolHarness>) {
  const container = {
    runtime: h.runtime,
    control: h.control,
    jobs: h.jobs,
    sandboxOps: h.ops,
    idle: { summary: () => undefined },
  } as never;
  return async (user: SandboxActor) => {
    const authUser = { ...user, avatarUrl: "", scope: "mcp" } as AuthUser;
    return connectMcp((server) =>
      registerSandboxTools(server, container, authUser, legacyTasks()),
    );
  };
}

describe("create_sandbox with a warm pool", () => {
  test("answers the claimed id, running, for its claimer only", async () => {
    const h = warmPoolHarness();
    const agent = h.bot("agent");
    const { ref } = await h.bake(agent);
    await h.setPool(ref, 1);
    const [warmId] = h.warmIds();
    const connect = connector(h);
    const mcp = await connect(agent);
    const created = await mcp.call("create_sandbox", {
      spec: { source: { image: IMAGE }, metadata: { session: "s1" } },
      prebuild: RECIPE,
      name: "script-1",
    });
    expect(created.data).toMatchObject({ id: warmId, status: "running" });

    const read = await mcp.call("get_sandbox", { id: warmId });
    expect(read.data).toMatchObject({ id: warmId, status: "running" });
    const ran = await mcp.call("exec", { id: warmId, command: "true" });
    expect(ran.isError).toBe(false);
    // A retry with the same name answers the same sandbox.
    const retry = await mcp.call("create_sandbox", {
      spec: { source: { image: IMAGE } },
      prebuild: RECIPE,
      name: "script-1",
    });
    expect(retry.data).toMatchObject({ id: warmId, existing: true });

    const other = await connect(h.bot("other"));
    const denied = await other.call("get_sandbox", { id: warmId });
    expect(denied.isError).toBe(true);
    await h.warm.settled();
  });

  test("two parallel calls with the same name get one sandbox", async () => {
    const h = warmPoolHarness();
    const agent = h.bot("agent");
    const { ref } = await h.bake(agent);
    await h.setPool(ref, 1);
    const [warmId] = h.warmIds();
    const mcp = await connector(h)(agent);
    const args = {
      spec: { source: { image: IMAGE } },
      prebuild: RECIPE,
      name: "script-1",
    };
    const [a, b] = await Promise.all([
      mcp.call("create_sandbox", args),
      mcp.call("create_sandbox", args),
    ]);
    expect(a.data.id).toBe(warmId);
    expect(b.data.id).toBe(warmId);
    const named = h.runtime
      .list()
      .filter((s) => s.annotations?.["atelier.dev/name"] === "script-1");
    expect(named).toHaveLength(1);
    await h.warm.settled();
  });
});
