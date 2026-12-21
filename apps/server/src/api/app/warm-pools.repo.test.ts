/**
 * A spawn with `repo` on a multi-repo recipe with a warm pool (inline, or the
 * stored prebuild a repo-only spawn resolves to) claims a warm sandbox, even
 * when the repos moved past the recipe's snapshot, then refreshes the repo in
 * it before its job settles; the recipe's setup runs only if the tree changed.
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
import type { PrebuildSpec } from "@atelier/spec";

process.env.ATELIER_SERVER_MODE = "production";
process.env.ATELIER_DEFAULT_ORG = "wp-admins";

const { useTestDatabase } = await import("../../runtime/test-database.ts");
const { warmPoolId } = await import("./warm-pools.ts");
const { IMAGE, warmPoolHarness } = await import("./warm-pools.test-support.ts");

let dataDir: string;
beforeAll(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "atelier-warm-repo-"));
  process.env.DATA_DIR = dataDir;
});
afterAll(async () => {
  await rm(dataDir, { recursive: true, force: true });
});
beforeEach(() => useTestDatabase());

const APP = "https://github.com/acme/app";
const RECIPE: PrebuildSpec = {
  source: { image: IMAGE },
  repos: [
    { url: APP, clonePath: "app", branch: "main" },
    { url: "https://github.com/acme/lib", clonePath: "lib" },
  ],
  build: ["bun install"],
};

/** A harness with a ready pool of one on `RECIPE`, whose agent records the
 * commands run in each sandbox, and can hold the checkout. */
async function pooled(recipe: PrebuildSpec = RECIPE) {
  const h = warmPoolHarness();
  const agent = h.bot("agent");
  const { ref } = await h.bake(agent, recipe);
  await h.setPool(ref, 1);
  const commands: { id: string; command: string }[] = [];
  const fail = { checkout: false, moved: false };
  const hold: { gate?: Promise<void> } = {};
  h.agent.exec = async (id, command) => {
    commands.push({ id, command });
    if (!command.includes("git checkout")) {
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    await hold.gate;
    return fail.checkout
      ? { exitCode: 1, stdout: "", stderr: "fatal: no such branch\n" }
      : {
          exitCode: 0,
          stdout: fail.moved ? "atelier:head-moved\n" : "",
          stderr: "",
        };
  };
  const setupJobs = () =>
    h.jobs.list().filter((j) => j.kind === "sandbox-setup");
  return { h, agent, commands, fail, hold, setupJobs };
}

describe("a repo spawn of a recipe with a warm pool", () => {
  test("on the baked branch: refreshed, no setup while HEAD stays", async () => {
    const { h, agent, commands, setupJobs } = await pooled();
    const [warm] = h.warmIds();

    const job = await h.ops.startCreate(
      agent,
      h.request({ prebuild: RECIPE, repo: { url: APP, branch: "main" } }),
    );
    expect(job.metadata?.sandboxId).toBe(warm as string);
    expect(job.metadata?.warmPool).toBe(warmPoolId(RECIPE));
    expect((await h.settledJob(job.id)).status).toBe("succeeded");
    const checkouts = commands.filter((c) =>
      c.command.includes("git checkout"),
    );
    expect(checkouts).toHaveLength(1);
    expect(checkouts[0]).toMatchObject({ id: warm });
    expect(setupJobs()).toEqual([]);
  });

  test("on the baked branch, HEAD moved: setup dispatched", async () => {
    const { h, agent, fail, setupJobs } = await pooled();
    fail.moved = true;

    const job = await h.ops.startCreate(
      agent,
      h.request({ prebuild: RECIPE, repo: { url: APP } }),
    );
    expect((await h.settledJob(job.id)).status).toBe("succeeded");
    expect(setupJobs()).toHaveLength(1);
  });

  test("a recipe behind its repos still claims, refreshes and sets up", async () => {
    const { h, agent, commands, fail, setupJobs } = await pooled();
    const [warm] = h.warmIds();
    h.head.value = "2".repeat(40);
    fail.moved = true;

    const job = await h.ops.startCreate(
      agent,
      h.request({ prebuild: RECIPE, repo: { url: APP, branch: "main" } }),
    );
    expect(job.metadata?.sandboxId).toBe(warm as string);
    expect((await h.settledJob(job.id)).status).toBe("succeeded");
    expect(
      commands.filter((c) => c.command.includes("git checkout")),
    ).toHaveLength(1);
    expect(setupJobs()).toHaveLength(1);
    // Nothing was baked for the request: the re-bake is the pool's own.
    expect(
      h.jobs
        .list()
        .filter((j) => j.kind === "prebuild" && !j.metadata?.warmPool),
    ).toEqual([]);
  });

  test("a behind recipe without a repo still misses and bakes", async () => {
    const { h, agent } = await pooled();
    const [warm] = h.warmIds();
    h.head.value = "2".repeat(40);

    const job = await h.ops.startCreate(agent, h.request({ prebuild: RECIPE }));
    expect(job.metadata?.warmPool).toBeUndefined();
    expect(job.metadata?.sandboxId).not.toBe(warm as string);
    expect((await h.settledJob(job.id)).status).toBe("succeeded");
    expect(h.runtime.getStatus(warm as string)).toBe("running");
  });

  test("a repo-only spawn claims through the stored prebuild", async () => {
    const { h, agent, commands, fail, setupJobs } = await pooled();
    const [warm] = h.warmIds();

    const same = await h.ops.startCreate(
      agent,
      h.request({
        prebuild: undefined,
        repo: { url: APP, branch: "main" },
      }),
    );
    expect(same.metadata?.sandboxId).toBe(warm as string);
    expect(same.metadata?.warmPool).toBe(warmPoolId(RECIPE));
    expect((await h.settledJob(same.id)).status).toBe("succeeded");
    expect(setupJobs()).toEqual([]);
    await h.warm.settled();

    // Another branch of the repo: the same prebuild, switched.
    const [next] = h.warmIds();
    fail.moved = true;
    const switched = await h.ops.startCreate(
      agent,
      h.request({
        prebuild: undefined,
        repo: { url: APP, branch: "feature/x" },
      }),
    );
    expect(switched.metadata?.sandboxId).toBe(next as string);
    expect((await h.settledJob(switched.id)).status).toBe("succeeded");
    expect(
      commands.some((c) => c.id === next && c.command.includes("feature/x")),
    ).toBe(true);
    expect(setupJobs()).toHaveLength(1);
  });

  test("a recipe without steps restarts dev servers only if the tree changed", async () => {
    const recipe: PrebuildSpec = {
      ...RECIPE,
      build: undefined,
      processes: [{ name: "web", command: "true" }],
    };
    const { h, agent, fail } = await pooled(recipe);
    const [warm] = h.warmIds();
    const get = h.runtime.get.bind(h.runtime);
    let reads = 0;
    h.runtime.get = (id) => {
      if (id === warm) reads++;
      return get(id);
    };

    const same = await h.ops.startCreate(
      agent,
      h.request({ prebuild: recipe, repo: { url: APP, branch: "main" } }),
    );
    expect(same.metadata?.sandboxId).toBe(warm as string);
    expect((await h.settledJob(same.id)).status).toBe("succeeded");
    expect(reads).toBe(0);
    await h.warm.settled();

    const [next] = h.warmIds();
    h.runtime.get = (id) => {
      if (id === next) reads++;
      return get(id);
    };
    fail.moved = true;
    const moved = await h.ops.startCreate(
      agent,
      h.request({ prebuild: recipe, repo: { url: APP, branch: "main" } }),
    );
    expect(moved.metadata?.sandboxId).toBe(next as string);
    expect((await h.settledJob(moved.id)).status).toBe("succeeded");
    expect(reads).toBeGreaterThan(0);
  });

  test("a repo-only spawn that needs a bake is a miss: baked cold, no claim", async () => {
    const { h, agent } = await pooled();
    const [warm] = h.warmIds();
    const before = h.runtime.listPrebuilds().length;

    const job = await h.ops.startCreate(
      agent,
      h.request({
        prebuild: undefined,
        repo: { url: "https://github.com/acme/other" },
      }),
    );
    expect(job.metadata?.warmPool).toBeUndefined();
    expect(job.metadata?.sandboxId).not.toBe(warm as string);
    expect((await h.settledJob(job.id)).status).toBe("succeeded");
    expect(h.runtime.listPrebuilds()).toHaveLength(before + 1);
    expect(h.runtime.getStatus(warm as string)).toBe("running");
  });

  test("a repo-only spawn of a repo with no prebuild boots cold", async () => {
    const { h, agent } = await pooled();
    const [warm] = h.warmIds();

    const job = await h.ops.startCreate(
      agent,
      h.request({
        prebuild: undefined,
        repo: { url: "https://github.com/acme/other", bake: false },
      }),
    );
    expect(job.metadata?.warmPool).toBeUndefined();
    expect((await h.settledJob(job.id)).status).toBe("succeeded");
    expect(h.runtime.getStatus(warm as string)).toBe("running");
  });

  test("the create does not answer while the checkout is held", async () => {
    const { h, agent, commands, hold } = await pooled();
    const [warm] = h.warmIds();
    let release = () => {};
    hold.gate = new Promise<void>((r) => {
      release = r;
    });

    let answered = false;
    const create = h.ops
      .startCreate(
        agent,
        h.request({
          prebuild: RECIPE,
          repo: { url: APP, branch: "feature/x" },
        }),
      )
      .then((job) => {
        answered = true;
        return job;
      });
    for (let i = 0; i < 200; i++) {
      if (commands.some((c) => c.command.includes("git checkout"))) break;
      await Bun.sleep(5);
    }
    await Bun.sleep(30);
    expect(commands.some((c) => c.command.includes("git checkout"))).toBe(true);
    expect(answered).toBe(false);

    release();
    const job = await create;
    expect(job.metadata?.sandboxId).toBe(warm as string);
    expect(h.runtime.getStatus(warm as string)).toBe("running");
  });

  test("on another branch: checked out before the claim answers, setup dispatched", async () => {
    const { h, agent, commands, setupJobs } = await pooled();
    const [warm] = h.warmIds();

    const job = await h.ops.startCreate(
      agent,
      h.request({
        prebuild: RECIPE,
        repo: { url: APP, branch: "feature/x" },
      }),
    );
    expect(job.metadata?.sandboxId).toBe(warm as string);
    const settled = await h.settledJob(job.id);
    expect(settled.status).toBe("succeeded");
    const checkout = commands.find((c) => c.command.includes("git checkout"));
    expect(checkout).toMatchObject({ id: warm });
    expect(checkout?.command).toContain("feature/x");
    expect(settled.result).not.toHaveProperty("warnings");
    expect(setupJobs()).toHaveLength(1);
    expect(setupJobs()[0]?.metadata).toMatchObject({
      sandboxId: warm,
      branch: "feature/x",
    });
  });

  test("a failed checkout is a warning: still claimed, no setup", async () => {
    const { h, agent, fail, setupJobs } = await pooled();
    const [warm] = h.warmIds();
    fail.checkout = true;

    const job = await h.ops.startCreate(
      agent,
      h.request({
        prebuild: RECIPE,
        repo: { url: APP, branch: "feature/x" },
      }),
    );
    const settled = await h.settledJob(job.id);
    expect(settled.status).toBe("succeeded");
    expect(job.metadata?.sandboxId).toBe(warm as string);
    expect(h.runtime.getStatus(warm as string)).toBe("running");
    expect((settled.result as { warnings?: string[] }).warnings?.[0]).toContain(
      "Could not switch acme/app to feature/x",
    );
    expect(setupJobs()).toEqual([]);
  });
});
