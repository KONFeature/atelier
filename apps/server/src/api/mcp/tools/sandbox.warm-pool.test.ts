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

  test("a same-name call joining a create still claiming answers existing", async () => {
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
    // The first create holds in its hand-over, its job not dispatched yet.
    const handOver = h.runtime.handOver.bind(h.runtime);
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let handingOver = false;
    h.runtime.handOver = async (id, spec) => {
      handingOver = true;
      await gate;
      return handOver(id, spec);
    };
    const first = mcp.call("create_sandbox", args);
    for (let i = 0; i < 400 && !handingOver; i++) await Bun.sleep(5);
    expect(handingOver).toBe(true);

    // The retry's lookup ran before the first create started: it joins
    // through startCreate.
    h.ops.findNamed = async () => undefined;
    const startCreate = h.ops.startCreate.bind(h.ops);
    let joining = false;
    h.ops.startCreate = (user, req) => {
      joining = true;
      return startCreate(user, req);
    };
    const retry = mcp.call("create_sandbox", args);
    for (let i = 0; i < 400 && !joining; i++) await Bun.sleep(5);
    release();
    const [a, b] = await Promise.all([first, retry]);
    expect(a.data).toMatchObject({ id: warmId, status: "running" });
    expect(a.data.existing).toBeUndefined();
    expect(b.data).toMatchObject({
      id: warmId,
      jobId: a.data.jobId,
      existing: true,
    });
    await h.warm.settled();
  });

  test("a service account's declared warmPool: 1 fills its pool, the next call claims", async () => {
    const h = warmPoolHarness();
    // Its own org, an mcp-scope key, not an admin: the recipe's creator.
    const kratos = h.control.organizationService.create("Kratos", "kratos");
    const agent = h.bot("kratos-agent", kratos.id);
    const mcp = await connector(h)(agent);
    const prebuild = {
      ...RECIPE,
      build: [...(RECIPE.build ?? []), "echo kratos"],
      warmPool: 1,
    };
    const create = (session: string) =>
      mcp.call("create_sandbox", {
        name: `kratos-${session}`,
        spec: { source: { image: "dev-base" }, metadata: { session } },
        prebuild,
      });

    // The first call bakes the recipe, boots cold and saves the pool.
    const first = await create("s1");
    expect(first.data.status).toBe("creating");
    expect((await h.settledJob(first.data.jobId)).status).toBe("succeeded");
    expect(
      (await mcp.call("exec", { id: first.data.id, command: "true" })).isError,
    ).toBe(false);
    await h.warm.settled();
    expect(h.rows()).toHaveLength(1);
    const [warmId] = h.warmIds();
    expect(h.runtime.getLabels(warmId as string)?.annotations).toMatchObject({
      "atelier.dev/org-id": kratos.id,
    });

    // The next one takes the warm sandbox and execs on it at once.
    const second = await create("s2");
    expect(second.data).toMatchObject({ id: warmId, status: "running" });
    const ran = await mcp.call("exec", { id: warmId, command: "true" });
    expect(ran.isError).toBe(false);
    expect(h.runtime.getLabels(warmId as string)?.metadata).toEqual({
      session: "s2",
      "atelier.dev/owner-id": agent.id,
    });
    // And the pool refills.
    await h.warm.settled();
    expect(h.rows()).toHaveLength(1);
    expect(h.warmIds()).not.toContain(warmId);
  });
});
