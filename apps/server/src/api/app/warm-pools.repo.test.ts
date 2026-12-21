/**
 * A spawn with `repo` on an inline multi-repo recipe with a warm pool claims
 * a warm sandbox, then checks the branch out in it before its job settles.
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
async function pooled() {
  const h = warmPoolHarness();
  const agent = h.bot("agent");
  const { ref } = await h.bake(agent, RECIPE);
  await h.setPool(ref, 1);
  const commands: { id: string; command: string }[] = [];
  const fail = { checkout: false };
  const hold: { gate?: Promise<void> } = {};
  h.agent.exec = async (id, command) => {
    commands.push({ id, command });
    if (command.includes("git checkout")) await hold.gate;
    return fail.checkout && command.includes("git checkout")
      ? { exitCode: 1, stdout: "", stderr: "fatal: no such branch\n" }
      : { exitCode: 0, stdout: "", stderr: "" };
  };
  const setupJobs = () =>
    h.jobs.list().filter((j) => j.kind === "sandbox-setup");
  return { h, agent, commands, fail, hold, setupJobs };
}

describe("a repo spawn of a recipe with a warm pool", () => {
  test("on the baked branch: a plain claim", async () => {
    const { h, agent, commands, setupJobs } = await pooled();
    const [warm] = h.warmIds();

    const job = await h.ops.startCreate(
      agent,
      h.request({ prebuild: RECIPE, repo: { url: APP, branch: "main" } }),
    );
    expect(job.metadata?.sandboxId).toBe(warm as string);
    expect(job.metadata?.warmPool).toBe(warmPoolId(RECIPE));
    expect((await h.settledJob(job.id)).status).toBe("succeeded");
    expect(commands.filter((c) => c.command.includes("git checkout"))).toEqual(
      [],
    );
    expect(setupJobs()).toEqual([]);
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
