/**
 * Warm pools end to end (`warm-pools.test-support.ts`): the reconciler
 * boots, replaces and destroys warm sandboxes, a spawn of the recipe claims
 * one, and the leak controls hold.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  canonicalJson,
  type PrebuildSpec,
  SANDBOX_ORG_ANNOTATION,
  type SandboxSpec,
} from "@atelier/spec";

// Production rules (a service account is never an admin), the admins being
// the owners of the default org. Set before anything loads the config.
process.env.ATELIER_SERVER_MODE = "production";
process.env.ATELIER_DEFAULT_ORG = "wp-admins";

const stores = await import("../../runtime/store.ts");
const { useTestDatabase } = await import("../../runtime/test-database.ts");
const { WarmPools, warmKey, warmPoolId } = await import("./warm-pools.ts");
const { createJobAccess } = await import("../job-access.ts");
const { IMAGE, RECIPE, warmPoolHarness } = await import(
  "./warm-pools.test-support.ts"
);

let dataDir: string;
beforeAll(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "atelier-warm-pools-"));
  process.env.DATA_DIR = dataDir;
});
afterAll(async () => {
  await rm(dataDir, { recursive: true, force: true });
});
beforeEach(() => useTestDatabase());

const DAY = 24 * 60 * 60_000;
/** Past the reuse of a pool's recipe lookup (`LOOKUP_TTL_MS`). */
const LOOKUP_TTL = 3 * 60_000;
const setup = warmPoolHarness;

describe("warm pools", () => {
  test("a recipe has no pool by default: no warm sandbox", async () => {
    const h = setup();
    await h.bake(h.admin);
    await h.warm.reconcile();
    await h.warm.settled();
    expect(h.rows()).toEqual([]);
    expect(
      h.warm.decorate(h.runtime.listPrebuilds(), h.admin.id)[0]?.warmPool,
    ).toBe(undefined);
  });

  test("size 2 boots two warm sandboxes: unowned, unreachable, hidden", async () => {
    const h = setup();
    const { ref } = await h.bake(h.admin);
    await h.setPool(ref, 2);

    expect(h.rows()).toHaveLength(2);
    const member = h.person("member", h.team, "member");
    const agent = h.bot("agent");
    for (const id of h.warmIds()) {
      expect(h.runtime.getStatus(id)).toBe("running");
      const labels = h.runtime.getLabels(id);
      expect(labels?.metadata["atelier.dev/owner-id"]).toBeUndefined();
      expect(labels?.metadata["atelier.dev/warm-pool"]).toBe(
        warmPoolId(RECIPE),
      );
      // It runs in the pool's org (its secrets), yet nobody reaches it.
      expect(labels?.annotations["atelier.dev/org-id"]).toBe(h.team);
      for (const user of [h.admin, member, agent]) {
        expect(h.control.canAccessSandbox(user.id, labels ?? {})).toBe(false);
      }
      expect(await h.ops.findNamed(agent.id, id)).toBeUndefined();
      expect(h.control.warmPoolService.warmIds().has(id)).toBe(true);
    }
    expect(
      h.warm.decorate(h.runtime.listPrebuilds(), h.admin.id)[0]?.warmPool,
    ).toEqual({
      size: 2,
      target: 2,
      ready: 2,
      booting: 0,
      orgId: h.team,
    });
  });

  test("a spawn of the recipe claims a warm sandbox, then the pool refills", async () => {
    const h = setup();
    const agent = h.bot("agent");
    const { ref } = await h.bake(agent);
    await h.setPool(ref, 2);
    const before = h.warmIds();
    h.pushed.length = 0;
    h.written.length = 0;

    const job = await h.ops.startCreate(
      agent,
      h.request({ annotations: { "atelier.dev/name": "script-1" } }),
    );
    const id = job.metadata?.sandboxId as string;
    // The job's sandbox is the claimed one, already running.
    expect(before).toContain(id);
    expect(job.metadata?.warmPool).toBe(warmPoolId(RECIPE));
    expect(h.runtime.getStatus(id)).toBe("running");
    expect((await h.settledJob(job.id)).status).toBe("succeeded");

    // Now the agent's: owner stamped everywhere access reads it.
    const labels = h.runtime.getLabels(id);
    expect(labels?.metadata).toEqual({
      session: "s1",
      "atelier.dev/owner-id": agent.id,
    });
    expect(labels?.annotations).toMatchObject({
      "atelier.dev/name": "script-1",
      "atelier.dev/owner-kind": "service",
      "atelier.dev/org-id": h.team,
    });
    expect(h.control.canAccessSandbox(agent.id, labels ?? {})).toBe(true);
    expect(h.control.canAccessSandbox(h.bot("other").id, labels ?? {})).toBe(
      false,
    );
    expect((await h.ops.findNamed(agent.id, "script-1"))?.id).toBe(id);
    // Its config and files were pushed for the claimer.
    expect(h.pushed.map((p) => p.id)).toContain(id);
    expect(h.written.some((w) => w.id === id)).toBe(true);
    expect(h.control.warmPoolService.warmIds().has(id)).toBe(false);

    // Refilled to two, without the claimed one.
    await h.warm.settled();
    expect(h.rows()).toHaveLength(2);
    expect(h.warmIds()).not.toContain(id);
  });

  test("the claimer sees their claim job, not the warm boot's", async () => {
    const h = setup();
    const agent = h.bot("agent");
    const { ref } = await h.bake(agent);
    await h.setPool(ref, 1);
    const claim = await h.ops.startCreate(agent, h.request());
    const id = claim.metadata?.sandboxId as string;
    const boot = h.jobs
      .list()
      .find((j) => j.metadata?.sandboxId === id && j.id !== claim.id);
    if (!boot) throw new Error("no warm boot job");
    const access = createJobAccess({ runtime: h.runtime, control: h.control });
    expect(access.canSee(agent.id, claim)).toBe(true);
    expect(access.canSee(agent.id, boot)).toBe(false);
    expect(access.canCancel(agent.id, boot)).toBe(false);
    expect(access.canSee(h.admin.id, boot)).toBe(true);
    await h.warm.settled();
  });

  test("another spec (resources, a toolbox) boots cold", async () => {
    const h = setup();
    const agent = h.bot("agent");
    const { ref } = await h.bake(agent);
    await h.setPool(ref, 1);
    const [warmId] = h.warmIds();

    const job = await h.ops.startCreate(
      agent,
      h.request({ resources: { vcpus: 3 } }),
    );
    expect(job.metadata?.warmPool).toBeUndefined();
    expect(job.metadata?.sandboxId).not.toBe(warmId);
    expect((await h.settledJob(job.id)).status).toBe("succeeded");

    const box = h.toolboxes.create(h.admin.id, `org:${h.team}`, {
      slug: "extra",
      description: "explicit only",
      build: [],
      paths: [],
      files: [{ path: "/home/dev/.extra", content: "x" }],
      autoInject: false,
    });
    await h.warm.settled();
    const picked = await h.ops.startCreate(
      h.admin,
      h.request({ toolboxes: [`tb/${box.id}`], orgId: h.team }),
    );
    expect(picked.metadata?.warmPool).toBeUndefined();
    await h.settledJob(picked.id);
    expect(h.warmIds()).toEqual([warmId as string]);
  });

  test("an identical spec in another org misses the pool without resolving", async () => {
    const h = setup();
    const { ref } = await h.bake(h.admin);
    await h.setPool(ref, 1);
    const [warmId] = h.warmIds();
    const other = h.control.organizationService.create("Other", "wp-other");
    const user = h.person("both", h.team, "member");
    h.control.orgMemberService.addMember(other.id, user.id, "member");
    let checked = 0;
    const hasReady = h.warm.hasReady.bind(h.warm);
    h.warm.hasReady = (poolId) => {
      checked++;
      return hasReady(poolId);
    };

    for (const extra of [
      { orgId: other.id },
      { orgId: h.team, resources: { vcpus: 7 } },
      { orgId: h.team, resources: { diskGb: 20 } },
      { orgId: h.team, toolboxes: ["tb/none"] },
    ]) {
      const job = await h.ops.startCreate(user, h.request(extra));
      expect(job.metadata?.warmPool).toBeUndefined();
      expect((await h.settledJob(job.id)).status).toBe("succeeded");
    }
    expect(checked).toBe(0);
    expect(h.warmIds()).toEqual([warmId as string]);

    // The pool's own org claims it.
    const hit = await h.ops.startCreate(user, h.request({ orgId: h.team }));
    expect(hit.metadata?.sandboxId).toBe(warmId);
    await h.warm.settled();
  });

  test("a miss after resolving boots cold from that spec, not resolving again", async () => {
    const h = setup();
    const agent = h.bot("agent");
    const { ref } = await h.bake(agent);
    await h.setPool(ref, 1);
    let lookups = 0;
    const cached = h.runtime.cachedPrebuild.bind(h.runtime);
    h.runtime.cachedPrebuild = (spec, options) => {
      lookups++;
      return cached(spec, options);
    };

    // Its env is another warm key: resolved, then a miss.
    const job = await h.ops.startCreate(
      agent,
      h.request({ env: { MODE: "cold" } }),
    );
    expect(job.metadata?.warmPool).toBeUndefined();
    expect((await h.settledJob(job.id)).status).toBe("succeeded");
    expect(lookups).toBe(1);
    const id = job.metadata?.sandboxId as string;
    expect(new stores.DrizzleSandboxStore().get(id)?.spec.env).toMatchObject({
      MODE: "cold",
    });
    await h.warm.settled();
  });

  test("a re-bake replaces the stale warm sandboxes", async () => {
    const h = setup();
    const recipe: PrebuildSpec = {
      source: { image: IMAGE },
      repos: [{ url: "https://github.com/acme/app", clonePath: "app" }],
    };
    const { ref } = await h.bake(h.admin, recipe);
    await h.setPool(ref, 1);
    const [stale] = h.warmIds();

    // A push: the recipe's snapshot is stale, the reconciler bakes it.
    h.head.value = "2".repeat(40);
    h.clock.now += LOOKUP_TTL;
    await h.warm.reconcile();
    const bake = h.jobs
      .list()
      .find((j) => j.kind === "prebuild" && j.metadata?.warmPool);
    expect(bake).toBeDefined();
    // The stale one stays (claimable) while the bake runs; nothing boots.
    await h.warm.settled();
    expect(h.warmIds()).toEqual([stale as string]);
    expect(h.runtime.getStatus(stale as string)).toBe("running");
    expect((await h.settledJob(bake?.id as string)).status).toBe("succeeded");

    await h.warm.reconcile();
    await h.warm.settled();
    const [fresh] = h.warmIds();
    expect(h.warmIds()).toHaveLength(1);
    expect(fresh).not.toBe(stale);
    expect(h.runtime.getStatus(stale as string)).toBeUndefined();
    const freshSource = (await h.runtime.get(fresh as string)).bootedFrom?.ref;
    expect(freshSource).not.toBe(ref);
  });

  test("the stale warm sandbox stays until its replacement is ready", async () => {
    const h = setup();
    const recipe: PrebuildSpec = {
      source: { image: IMAGE },
      repos: [{ url: "https://github.com/acme/app", clonePath: "app" }],
    };
    const { ref } = await h.bake(h.admin, recipe);
    await h.setPool(ref, 1);
    const [stale] = h.warmIds();
    h.head.value = "2".repeat(40);
    h.clock.now += LOOKUP_TTL;
    await h.warm.reconcile();
    const bake = h.jobs.list().find((j) => j.kind === "prebuild");
    await h.settledJob(bake?.id as string);

    // The replacement cannot boot: the old one is not given up.
    const create = h.runtime.create.bind(h.runtime);
    h.runtime.create = async () => {
      throw new Error("no capacity");
    };
    await h.warm.reconcile();
    await h.warm.settled();
    expect(h.warmIds()).toEqual([stale as string]);
    expect(h.runtime.getStatus(stale as string)).toBe("running");

    h.runtime.create = create;
    h.clock.now += 60 * 60_000;
    await h.warm.reconcile();
    await h.warm.settled();
    expect(h.warmIds()).toHaveLength(1);
    expect(h.warmIds()).not.toContain(stale as string);
    expect(h.runtime.getStatus(stale as string)).toBeUndefined();
  });

  const addNote = (h: ReturnType<typeof setup>) =>
    h.toolboxes.create(h.admin.id, `org:${h.team}`, {
      slug: "notes",
      description: "a note",
      build: [],
      paths: [],
      files: [{ path: "/home/dev/.note", content: "hi" }],
    });

  test("the old warm sandbox serves while its replacement boots, then goes", async () => {
    const h = setup();
    const { ref } = await h.bake(h.admin);
    await h.setPool(ref, 1);
    const [old] = h.warmIds();
    const create = h.runtime.create.bind(h.runtime);
    let release = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    h.runtime.create = async (spec, opts) => {
      await gate;
      return create(spec, opts);
    };

    addNote(h);
    await h.warm.reconcile();
    expect(h.warmIds()).toHaveLength(2);
    expect(h.runtime.getStatus(old as string)).toBe("running");

    release();
    await h.warm.settled();
    expect(h.warmIds()).toHaveLength(1);
    expect(h.warmIds()).not.toContain(old as string);
    expect(h.runtime.getStatus(old as string)).toBeUndefined();
  });

  test("boots that stopped on the new key give up the old warm sandbox", async () => {
    const h = setup();
    const { ref } = await h.bake(h.admin);
    await h.setPool(ref, 1);
    const [old] = h.warmIds();
    h.runtime.create = async () => {
      throw new Error("no capacity");
    };
    const pass = async () => {
      h.clock.now += 3 * 60 * 60_000;
      await h.warm.reconcile();
      await h.warm.settled();
    };

    addNote(h);
    await pass();
    // Retrying: the old one is kept.
    expect(h.warmIds()).toEqual([old as string]);
    for (let i = 0; i < 5; i++) await pass();
    expect(h.warmIds()).toEqual([]);
    expect(h.runtime.getStatus(old as string)).toBeUndefined();
  });

  const REPO_RECIPE: PrebuildSpec = {
    source: { image: IMAGE },
    repos: [{ url: "https://github.com/acme/app", clonePath: "app" }],
  };
  const rebakes = (h: ReturnType<typeof setup>) =>
    h.jobs.list().filter((j) => j.kind === "prebuild" && j.metadata?.warmPool);

  test("a repo HEAD that does not resolve holds the pool: no re-bake, nothing destroyed", async () => {
    const h = setup();
    const { ref } = await h.bake(h.admin, REPO_RECIPE);
    await h.setPool(ref, 1);
    const kept = h.warmIds();

    h.head.value = "";
    h.clock.now += LOOKUP_TTL;
    await h.warm.reconcile();
    await h.warm.settled();
    expect(rebakes(h)).toEqual([]);
    expect(h.warmIds()).toEqual(kept);
    expect(h.runtime.getStatus(kept[0] as string)).toBe("running");
  });

  test("a failed re-bake backs off before the next", async () => {
    const h = setup();
    const { ref } = await h.bake(h.admin, REPO_RECIPE);
    await h.setPool(ref, 1);
    const [stale] = h.warmIds();
    const bake = h.runtime.prebuild.bind(h.runtime);
    h.runtime.prebuild = async () => {
      throw new Error("build failed");
    };

    h.head.value = "2".repeat(40);
    h.clock.now += LOOKUP_TTL;
    await h.warm.reconcile();
    const [first] = rebakes(h);
    expect((await h.settledJob(first?.id as string)).status).toBe("failed");
    await h.warm.settled();
    expect(h.warmIds()).toEqual([stale as string]);

    // Past the 15-minute interval, but one failure doubles it.
    h.clock.now += 16 * 60_000;
    await h.warm.reconcile();
    expect(rebakes(h)).toHaveLength(1);

    h.clock.now += 15 * 60_000;
    h.runtime.prebuild = bake;
    await h.warm.reconcile();
    expect(rebakes(h)).toHaveLength(2);
    const [second] = rebakes(h);
    expect((await h.settledJob(second?.id as string)).status).toBe("succeeded");
    await h.warm.reconcile();
    await h.warm.settled();
    expect(h.warmIds()).toHaveLength(1);
    expect(h.warmIds()).not.toContain(stale as string);
  });

  test("with prebuild.gitTracking off, a stale recipe is not re-baked and its warm sandboxes stay", async () => {
    const h = setup();
    const { ref } = await h.bake(h.admin, REPO_RECIPE);
    await h.setPool(ref, 1);
    const [stale] = h.warmIds();
    h.control.serverConfigService.set("prebuild.gitTracking", false);

    h.head.value = "2".repeat(40);
    h.clock.now += LOOKUP_TTL;
    await h.warm.reconcile();
    await h.warm.settled();
    expect(rebakes(h)).toEqual([]);
    expect(h.warmIds()).toEqual([stale as string]);
    expect(h.runtime.getStatus(stale as string)).toBe("running");
  });

  test("a re-bake job carries the recipe's labels, never server-owned keys", async () => {
    const h = setup();
    const recipe: PrebuildSpec = {
      ...REPO_RECIPE,
      metadata: { workspace: "app", owner: "u-mallory", sandboxId: "sb-x" },
    };
    const { ref } = await h.bake(h.admin, recipe);
    await h.setPool(ref, 1);
    h.head.value = "2".repeat(40);
    h.clock.now += LOOKUP_TTL;
    await h.warm.reconcile();
    const [job] = rebakes(h);
    expect(job?.metadata).toEqual({
      workspace: "app",
      warmPool: warmPoolId(recipe),
    });
    await h.settledJob(job?.id as string);
    await h.warm.settled();
  });

  test("the per-minute pass reuses a pool's recipe lookup for a few minutes", async () => {
    const h = setup();
    const { ref } = await h.bake(h.admin, REPO_RECIPE);
    await h.setPool(ref, 1);
    const asked = h.head.calls;
    for (let i = 0; i < 3; i++) await h.warm.reconcile();
    expect(h.head.calls).toBe(asked);

    h.clock.now += LOOKUP_TTL;
    await h.warm.reconcile();
    expect(h.head.calls).toBe(asked + 1);
    await h.warm.settled();
  });

  test("a pass with no pool and no warm sandbox lists nothing", async () => {
    const h = setup();
    await h.bake(h.admin);
    let listed = 0;
    const list = h.runtime.listPrebuilds.bind(h.runtime);
    h.runtime.listPrebuilds = (viewer) => {
      listed++;
      return list(viewer);
    };
    await h.warm.reconcile();
    expect(listed).toBe(0);
  });

  test("a toolbox change replaces the stale warm sandboxes", async () => {
    const h = setup();
    const { ref } = await h.bake(h.admin);
    await h.setPool(ref, 1);
    const [stale] = h.warmIds();

    // Every spawn in the org now gets this toolbox's file.
    h.toolboxes.create(h.admin.id, `org:${h.team}`, {
      slug: "notes",
      description: "a note",
      build: [],
      paths: [],
      files: [{ path: "/home/dev/.note", content: "hi" }],
    });
    await h.warm.settled();
    const [fresh] = h.warmIds();
    expect(h.warmIds()).toHaveLength(1);
    expect(fresh).not.toBe(stale);
    expect(h.runtime.getStatus(stale as string)).toBeUndefined();
  });

  test("an auto-inject toolbox cannot make the warm sandboxes privileged", async () => {
    const h = setup();
    const { ref } = await h.bake(h.admin);
    const box = h.toolboxes.create(h.admin.id, `org:${h.team}`, {
      slug: "open",
      description: "an open sandbox",
      build: [],
      paths: [],
    });
    await h.setPool(ref, 1);
    const [plain] = h.warmIds();
    const store = new stores.DrizzleSandboxStore();
    expect(store.get(plain as string)?.spec.security).toBeUndefined();

    // Security applies only where a spawn picks the toolbox: refused on an
    // auto-inject one, so the warm sandbox stays as it was.
    expect(() =>
      h.toolboxes.update(h.admin.id, box.id, {
        security: { privileged: true },
      }),
    ).toThrow("cannot be auto-injected");
    await h.warm.settled();
    expect(h.warmIds()).toEqual([plain as string]);
  });

  test("a spawn picking a security toolbox misses the pool", async () => {
    const h = setup();
    const { ref } = await h.bake(h.admin);
    await h.setPool(ref, 1);
    const [warmId] = h.warmIds();
    const box = h.toolboxes.create(h.admin.id, `org:${h.team}`, {
      slug: "security",
      description: "an open sandbox",
      build: [],
      paths: [],
      autoInject: false,
      security: { privileged: true, egress: "internet" },
    });
    await h.warm.settled();

    const job = await h.ops.startCreate(
      h.admin,
      h.request({ toolboxes: [`tb/${box.id}`], orgId: h.team }),
    );
    expect(job.metadata?.warmPool).toBeUndefined();
    expect(job.metadata?.sandboxId).not.toBe(warmId);
    await h.settledJob(job.id);
    const store = new stores.DrizzleSandboxStore();
    expect(store.get(job.metadata?.sandboxId as string)?.spec.security).toEqual(
      { privileged: true, egress: "internet" },
    );
    expect(h.warmIds()).toEqual([warmId as string]);
  });

  test("a spawn asking for its own security misses the pool", async () => {
    const h = setup();
    const { ref } = await h.bake(h.admin);
    await h.setPool(ref, 1);
    const [warmId] = h.warmIds();

    const job = await h.ops.startCreate(
      h.admin,
      h.request({ orgId: h.team, security: { egress: "internet" } }),
    );
    expect(job.metadata?.warmPool).toBeUndefined();
    expect(job.metadata?.sandboxId).not.toBe(warmId);
    await h.settledJob(job.id);
    expect(h.warmIds()).toEqual([warmId as string]);
  });

  test("failed warm boots back off, then stop until the warm key changes", async () => {
    const h = setup();
    const { ref } = await h.bake(h.admin);
    const poolId = warmPoolId(RECIPE);
    const create = h.runtime.create.bind(h.runtime);
    let boots = 0;
    h.runtime.create = async () => {
      boots++;
      throw new Error("no capacity");
    };
    const pass = async () => {
      await h.warm.reconcile();
      await h.warm.settled();
    };

    await h.setPool(ref, 1);
    expect(boots).toBe(1);
    expect(h.rows()).toEqual([]);
    expect(h.warm.status(poolId).bootFailures).toEqual({
      count: 1,
      retryAt: new Date(h.clock.now + 5 * 60_000).toISOString(),
    });
    await pass();
    expect(boots).toBe(1);

    // 5, 10, 20, 40 minutes between them.
    for (const [wait, count] of [
      [5, 2],
      [10, 3],
      [20, 4],
      [40, 5],
    ] as const) {
      h.clock.now += (wait - 1) * 60_000;
      await pass();
      expect(boots).toBe(count - 1);
      h.clock.now += 60_000;
      await pass();
      expect(boots).toBe(count);
    }
    // Five in a row: stopped.
    expect(h.warm.status(poolId).bootFailures).toEqual({ count: 5 });
    h.clock.now += 24 * 60 * 60_000;
    await pass();
    expect(boots).toBe(5);

    // A toolbox change moves the warm key: it tries again.
    h.runtime.create = create;
    h.toolboxes.create(h.admin.id, `org:${h.team}`, {
      slug: "notes",
      description: "a note",
      build: [],
      paths: [],
      files: [{ path: "/home/dev/.note", content: "hi" }],
    });
    await pass();
    expect(h.rows()).toHaveLength(1);
    expect(h.warm.status(poolId).bootFailures).toBeUndefined();
  });

  test("another size restarts a pool whose boots stopped", async () => {
    const h = setup();
    const { ref } = await h.bake(h.admin);
    const poolId = warmPoolId(RECIPE);
    const create = h.runtime.create.bind(h.runtime);
    h.runtime.create = async () => {
      throw new Error("no capacity");
    };
    await h.setPool(ref, 1);
    for (let i = 0; i < 5; i++) {
      h.clock.now += 2 * 60 * 60_000;
      await h.warm.reconcile();
      await h.warm.settled();
    }
    expect(h.warm.status(poolId).bootFailures).toEqual({ count: 5 });

    // The operator fixed the cause: set the pool again (to 0, then back).
    h.runtime.create = create;
    await h.setPool(ref, 0);
    await h.setPool(ref, 1);
    expect(h.warm.status(poolId).bootFailures).toBeUndefined();
    expect(h.rows()).toHaveLength(1);
  });

  test("a warm sandbox destroyed mid-boot is destroyed once its boot ends", async () => {
    const h = setup();
    const { ref } = await h.bake(h.admin);
    const create = h.runtime.create.bind(h.runtime);
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.runtime.create = async (spec, options) => {
      await gate;
      return create(spec, options);
    };

    h.warm.setPool(h.admin.id, ref, { size: 1, orgId: h.team });
    await h.warm.reconcile();
    expect(h.rows()).toHaveLength(1);
    // Emptied while its VM is still being created: the row stays until then.
    h.warm.setPool(h.admin.id, ref, { size: 0 });
    await h.warm.reconcile();
    expect(h.rows()).toHaveLength(1);

    release();
    await h.warm.settled();
    expect(h.control.warmPoolService.listSandboxes()).toEqual([]);
    const warm = h.runtime
      .list()
      .filter((s) => s.metadata["atelier.dev/warm-pool"] !== undefined);
    expect(warm).toEqual([]);
  });

  test("size 0 destroys the pool's warm sandboxes", async () => {
    const h = setup();
    const { ref } = await h.bake(h.admin);
    await h.setPool(ref, 2);
    const ids = h.warmIds();
    await h.setPool(ref, 0);
    expect(h.rows()).toEqual([]);
    for (const id of ids) expect(h.runtime.getStatus(id)).toBeUndefined();
  });

  test("a failed hand-over whose destroy failed too is cleaned up by the next pass", async () => {
    const h = setup();
    const agent = h.bot("agent");
    const { ref } = await h.bake(agent);
    await h.setPool(ref, 1);
    const [warmId] = h.warmIds() as [string];
    h.runtime.handOver = async () => {
      throw new Error("agent unreachable");
    };
    const destroy = h.runtime.destroy.bind(h.runtime);
    let failDestroy = true;
    h.runtime.destroy = async (id) => {
      if (failDestroy) throw new Error("backend down");
      return destroy(id);
    };

    const job = await h.ops.startCreate(agent, h.request());
    expect(job.metadata?.sandboxId).not.toBe(warmId);
    await h.settledJob(job.id);
    await h.warm.settled();
    // Left `claiming`, maybe with some of the claimer's files.
    const row = h.control.warmPoolService
      .listSandboxes()
      .find((s) => s.sandboxId === warmId);
    expect(row?.state).toBe("claiming");

    failDestroy = false;
    await h.warm.reconcile();
    await h.warm.settled();
    expect(h.runtime.getStatus(warmId)).toBeUndefined();
    expect(
      h.control.warmPoolService
        .listSandboxes()
        .some((s) => s.sandboxId === warmId),
    ).toBe(false);
  });

  test("a deleted recipe takes its pool setting along", async () => {
    const h = setup();
    const { ref } = await h.bake(h.admin);
    await h.setPool(ref, 1);
    // A warm sandbox boots from it: the pool goes to 0 before the delete.
    await h.setPool(ref, 0);
    await h.runtime.deletePrebuild(ref);
    await h.warm.reconcile();
    expect(h.control.warmPoolService.listSettings()).toEqual([]);
  });

  test("a deleted recipe's pool leaves no failed boots behind", async () => {
    const h = setup();
    const { ref } = await h.bake(h.admin);
    const poolId = warmPoolId(RECIPE);
    h.runtime.create = async () => {
      throw new Error("no capacity");
    };
    await h.setPool(ref, 1);
    expect(h.warm.status(poolId).bootFailures?.count).toBe(1);
    // No warm sandbox boots from it: deleted with its pool still set.
    await h.runtime.deletePrebuild(ref);
    await h.warm.reconcile();
    expect(h.control.warmPoolService.listSettings()).toEqual([]);
    expect(h.warm.status(poolId).bootFailures).toBeUndefined();
  });

  test("a restart adopts the running ones and cleans up the rest", async () => {
    const h = setup();
    const { ref } = await h.bake(h.admin);
    await h.setPool(ref, 3);
    const [kept, died, halfClaimed] = h.warmIds() as [string, string, string];
    // Its boot died with the server (`reconcileOnStartup` parks it in error).
    new stores.DrizzleSandboxStore().update(died, { status: "error" });
    // A claim was under way: it may hold some of the claimer's files.
    h.control.warmPoolService.markClaiming(halfClaimed);

    const restarted = new WarmPools({
      runtime: h.runtime,
      control: h.control,
      jobs: h.jobs,
      toolboxes: h.toolboxes,
    });
    await restarted.adopt();
    await restarted.settled();

    expect(h.runtime.getStatus(kept)).toBe("running");
    expect(h.runtime.getStatus(died)).toBeUndefined();
    expect(h.runtime.getStatus(halfClaimed)).toBeUndefined();
    expect(h.warmIds()).toContain(kept);
    expect(h.rows()).toHaveLength(3);
  });

  test("a restart destroys a stray warm sandbox, never an owned one", async () => {
    const h = setup();
    const agent = h.bot("agent");
    const spec = {
      source: { image: IMAGE },
      resources: { vcpus: 1, memoryMb: 512 },
    };
    const stray = await h.runtime.create({
      ...spec,
      metadata: { "atelier.dev/warm-pool": "p1" },
    });
    const owned = await h.runtime.create({
      ...spec,
      metadata: {
        "atelier.dev/warm-pool": "p1",
        "atelier.dev/owner-id": agent.id,
      },
    });

    const restarted = new WarmPools({
      runtime: h.runtime,
      control: h.control,
      jobs: h.jobs,
      toolboxes: h.toolboxes,
    });
    await restarted.adopt();
    await restarted.settled();
    expect(h.runtime.getStatus(stray.id)).toBeUndefined();
    expect(h.runtime.getStatus(owned.id)).toBe("running");
  });

  test("a claim that finished before the restart stays its owner's", async () => {
    const h = setup();
    const agent = h.bot("agent");
    const { ref } = await h.bake(agent);
    await h.setPool(ref, 1);
    const [id] = h.warmIds() as [string];
    h.control.warmPoolService.markClaiming(id);
    // The hand-over stored the claimer's spec; the row was not dropped yet.
    const stored = new stores.DrizzleSandboxStore().get(id)?.spec;
    if (!stored) throw new Error("no warm sandbox");
    await h.runtime.handOver(id, {
      ...stored,
      metadata: { "atelier.dev/owner-id": agent.id },
    });

    const restarted = new WarmPools({
      runtime: h.runtime,
      control: h.control,
      jobs: h.jobs,
      toolboxes: h.toolboxes,
    });
    await restarted.adopt();
    await restarted.settled();
    expect(h.runtime.getStatus(id)).toBe("running");
    expect(h.control.warmPoolService.warmIds().has(id)).toBe(false);
  });

  test("a pool unused for prebuild.warmPoolIdleDays empties until a spawn", async () => {
    const h = setup();
    const agent = h.bot("agent");
    const { ref } = await h.bake(agent);
    await h.setPool(ref, 2);
    expect(h.rows()).toHaveLength(2);

    h.clock.now += 8 * DAY;
    await h.warm.reconcile();
    await h.warm.settled();
    expect(h.rows()).toEqual([]);

    // A cold spawn of the recipe makes it used again.
    const job = await h.ops.startCreate(agent, h.request());
    expect(job.metadata?.warmPool).toBeUndefined();
    await h.settledJob(job.id);
    await h.warm.reconcile();
    await h.warm.settled();
    expect(h.rows()).toHaveLength(2);
  });

  test("a pool set on the injected clock fills, however far it is from real time", async () => {
    const h = setup();
    const { ref } = await h.bake(h.admin);
    h.clock.now += 30 * DAY;
    await h.setPool(ref, 1);
    expect(h.rows()).toHaveLength(1);
    expect(h.rows()[0]?.createdAt).toBe(new Date(h.clock.now).toISOString());
  });

  test("prebuild.warmPoolMaxTotal caps every pool together", async () => {
    const h = setup();
    const a = await h.bake(h.admin);
    const b = await h.bake(h.admin, { ...RECIPE, build: ["make"] });
    h.control.serverConfigService.set("prebuild.warmPoolMaxTotal", 3);
    await h.setPool(a.ref, 3);
    await h.setPool(b.ref, 3);
    expect(h.rows()).toHaveLength(3);
    const poolB = warmPoolId({ ...RECIPE, build: ["make"] });
    // The second pool got what the first left of the cap.
    expect(h.rows().filter((s) => s.poolId === poolB).length).toBe(0);
    h.control.serverConfigService.set("prebuild.warmPoolMaxTotal", 4);
    await h.warm.reconcile();
    await h.warm.settled();
    expect(h.rows().filter((s) => s.poolId === poolB).length).toBe(1);
  });

  test("a non-admin creator's declared size is capped by prebuild.warmPoolDeclaredMax", async () => {
    const h = setup();
    const creator = h.bot("creator");
    const job = await h.ops.startCreate(
      creator,
      h.request({ prebuild: { ...RECIPE, warmPool: 3 } }),
    );
    expect((await h.settledJob(job.id)).status).toBe("succeeded");
    await h.warm.settled();
    const poolId = warmPoolId(RECIPE);
    expect(h.control.warmPoolService.getSetting(poolId)?.size).toBe(3);
    expect(h.rows()).toHaveLength(1);
    expect(h.warm.status(poolId)).toMatchObject({ size: 3, target: 1 });

    h.control.serverConfigService.set("prebuild.warmPoolDeclaredMax", 2);
    await h.warm.reconcile();
    await h.warm.settled();
    expect(h.rows()).toHaveLength(2);

    // An admin's own pool is not capped.
    const b = await h.bake(h.admin, { ...RECIPE, build: ["make"] });
    await h.setPool(b.ref, 3);
    const poolB = warmPoolId({ ...RECIPE, build: ["make"] });
    expect(h.warm.status(poolB).target).toBe(3);
  });

  test("at prebuild.warmPoolMaxTotal, admin-set pools come first", async () => {
    const h = setup();
    h.control.serverConfigService.set("prebuild.warmPoolMaxTotal", 2);
    const creator = h.bot("creator");
    const job = await h.ops.startCreate(
      creator,
      h.request({ prebuild: { ...RECIPE, warmPool: 1 } }),
    );
    expect((await h.settledJob(job.id)).status).toBe("succeeded");
    await h.warm.settled();
    const declared = warmPoolId(RECIPE);
    expect(h.rows().map((s) => s.poolId)).toEqual([declared]);

    const recipeB = { ...RECIPE, build: ["make"] };
    const b = await h.bake(h.admin, recipeB);
    await h.setPool(b.ref, 2);
    await h.warm.reconcile();
    await h.warm.settled();
    const poolB = warmPoolId(recipeB);
    expect(h.rows().map((s) => s.poolId)).toEqual([poolB, poolB]);

    // Room again: the declared pool gets its share back.
    h.control.serverConfigService.set("prebuild.warmPoolMaxTotal", 3);
    await h.warm.reconcile();
    await h.warm.settled();
    expect(h.rows().filter((s) => s.poolId === declared)).toHaveLength(1);
  });

  test("a pool whose boots stopped leaves its share of the cap to the others", async () => {
    const h = setup();
    h.control.serverConfigService.set("prebuild.warmPoolMaxTotal", 2);
    const recipeA = { ...RECIPE, build: ["make"] };
    const poolA = warmPoolId(recipeA);
    const a = await h.bake(h.admin, recipeA);
    const create = h.runtime.create.bind(h.runtime);
    h.runtime.create = async (spec, options) => {
      if (spec.metadata?.["atelier.dev/warm-pool"] === poolA) {
        throw new Error("no capacity");
      }
      return create(spec, options);
    };
    // The admin pool wants the whole cap, and every boot of it fails.
    await h.setPool(a.ref, 2);
    for (let i = 0; i < 5; i++) {
      h.clock.now += 2 * 60 * 60_000;
      await h.warm.reconcile();
      await h.warm.settled();
    }
    // Stopped: no retry until its warm key changes.
    const failures = h.warm.status(poolA).bootFailures;
    expect(failures?.count).toBeGreaterThanOrEqual(5);
    expect(failures?.retryAt).toBeUndefined();

    const creator = h.bot("creator");
    const job = await h.ops.startCreate(
      creator,
      h.request({ prebuild: { ...RECIPE, warmPool: 1 } }),
    );
    expect((await h.settledJob(job.id)).status).toBe("succeeded");
    await h.warm.reconcile();
    await h.warm.settled();
    expect(h.rows().map((s) => s.poolId)).toEqual([warmPoolId(RECIPE)]);
  });

  test("a pool backing off after a failed boot leaves its share to the others", async () => {
    const h = setup();
    h.control.serverConfigService.set("prebuild.warmPoolMaxTotal", 2);
    const recipeA = { ...RECIPE, build: ["make"] };
    const poolA = warmPoolId(recipeA);
    const a = await h.bake(h.admin, recipeA);
    const create = h.runtime.create.bind(h.runtime);
    h.runtime.create = async (spec, options) => {
      if (spec.metadata?.["atelier.dev/warm-pool"] === poolA) {
        throw new Error("no capacity");
      }
      return create(spec, options);
    };
    await h.setPool(a.ref, 2);
    expect(h.warm.status(poolA).bootFailures?.count).toBeGreaterThan(0);

    const creator = h.bot("creator");
    const job = await h.ops.startCreate(
      creator,
      h.request({ prebuild: { ...RECIPE, warmPool: 1 } }),
    );
    expect((await h.settledJob(job.id)).status).toBe("succeeded");
    await h.warm.reconcile();
    await h.warm.settled();
    expect(h.rows().map((s) => s.poolId)).toEqual([warmPoolId(RECIPE)]);
  });

  test("lowering prebuild.warmPoolMaxTotal destroys the newest warm sandboxes", async () => {
    const h = setup();
    const { ref } = await h.bake(h.admin);
    await h.setPool(ref, 2);
    const before = h.rows();

    h.control.serverConfigService.set("prebuild.warmPoolMaxTotal", 1);
    await h.warm.reconcile();
    await h.warm.settled();
    const [kept] = h.rows();
    expect(h.rows()).toHaveLength(1);
    const [gone] = before.filter((s) => s.sandboxId !== kept?.sandboxId);
    expect(h.runtime.getStatus(gone?.sandboxId as string)).toBeUndefined();
    // The newest went.
    expect((kept?.createdAt ?? "") <= (gone?.createdAt ?? "")).toBe(true);
  });

  test("a lowered cap spares a healthy warm sandbox over one destroyed after its boot", async () => {
    const h = setup();
    const { ref } = await h.bake(h.admin);
    const create = h.runtime.create.bind(h.runtime);
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let first = true;
    h.runtime.create = async (spec, options) => {
      if (first) {
        first = false;
        await gate;
      }
      return create(spec, options);
    };
    h.warm.setPool(h.admin.id, ref, { size: 1, orgId: h.team });
    await h.warm.reconcile();
    const [doomed] = h.warmIds() as [string];

    // A toolbox change moves the warm key mid-boot: the booting one is
    // destroyed after its boot, a fresh (newer) one boots meanwhile.
    h.clock.now += 1000;
    h.toolboxes.create(h.admin.id, `org:${h.team}`, {
      slug: "notes",
      description: "a note",
      build: [],
      paths: [],
      files: [{ path: "/home/dev/.note", content: "hi" }],
    });
    await h.warm.reconcile();
    let healthy: string | undefined;
    for (let i = 0; i < 400 && !healthy; i++) {
      healthy = h
        .warmIds()
        .find((id) => id !== doomed && h.runtime.getStatus(id) === "running");
      if (!healthy) await Bun.sleep(5);
    }
    if (!healthy) throw new Error("no fresh warm sandbox");

    h.control.serverConfigService.set("prebuild.warmPoolMaxTotal", 1);
    await h.warm.reconcile();
    release();
    await h.warm.settled();
    expect(h.runtime.getStatus(doomed)).toBeUndefined();
    expect(h.runtime.getStatus(healthy)).toBe("running");
    expect(h.warmIds()).toEqual([healthy]);
  });

  test("prebuild.warmPoolMaxTotal 0 empties every pool and spawns boot cold", async () => {
    const h = setup();
    const agent = h.bot("agent");
    const { ref } = await h.bake(agent);
    await h.setPool(ref, 2);
    const ids = h.warmIds();

    h.control.serverConfigService.set("prebuild.warmPoolMaxTotal", 0);
    await h.warm.reconcile();
    await h.warm.settled();
    expect(h.control.warmPoolService.listSandboxes()).toEqual([]);
    for (const id of ids) expect(h.runtime.getStatus(id)).toBeUndefined();
    expect(h.warm.hasReady(warmPoolId(RECIPE))).toBe(false);

    const job = await h.ops.startCreate(agent, h.request());
    expect(job.metadata?.warmPool).toBeUndefined();
    expect((await h.settledJob(job.id)).status).toBe("succeeded");
    await h.warm.settled();
    expect(h.control.warmPoolService.listSandboxes()).toEqual([]);
  });

  test("an admin sets a pool only in an org they are a member of", async () => {
    const h = setup();
    const { ref } = await h.bake(h.admin);
    const other = h.control.organizationService.create("Other", "wp-other");
    // Explicit: another org's secrets would boot in its warm sandboxes.
    expect(() =>
      h.warm.setPool(h.admin.id, ref, { size: 1, orgId: other.id }),
    ).toThrow("Only a member of organization");
    expect(h.control.warmPoolService.getSetting(warmPoolId(RECIPE))).toBe(
      undefined,
    );

    // Inherited: the pool's org stays, so its setter must be in it too.
    await h.setPool(ref, 1);
    const admin2 = h.person("root2", h.adminsOrg, "owner");
    expect(() => h.warm.setPool(admin2.id, ref, { size: 2 })).toThrow(
      "Only a member of organization",
    );
    expect(
      h.control.warmPoolService.getSetting(warmPoolId(RECIPE)),
    ).toMatchObject({ size: 1, orgId: h.team });
    await h.warm.settled();
  });

  test("any admin empties a pool, even in an org they are not in", async () => {
    const h = setup();
    const { ref } = await h.bake(h.admin);
    await h.setPool(ref, 1);
    const admin2 = h.person("root2", h.adminsOrg, "owner");
    // The console sends the pool's org along.
    h.warm.setPool(admin2.id, ref, { size: 0, orgId: h.team });
    expect(
      h.control.warmPoolService.getSetting(warmPoolId(RECIPE)),
    ).toMatchObject({ size: 0, orgId: h.team, updatedBy: admin2.id });
    h.warm.setPool(admin2.id, ref, { size: 0 });
    await h.warm.settled();
    expect(h.rows()).toEqual([]);
    // Still not a size above 0.
    expect(() => h.warm.setPool(admin2.id, ref, { size: 1 })).toThrow(
      "Only a member of organization",
    );
    await h.runtime.deletePrebuild(ref);
  });

  test("a setter removed from the pool's org loses the pool", async () => {
    const h = setup();
    const creator = h.bot("creator");
    const job = await h.ops.startCreate(
      creator,
      h.request({ prebuild: { ...RECIPE, warmPool: 1 } }),
    );
    expect((await h.settledJob(job.id)).status).toBe("succeeded");
    await h.warm.settled();
    const ids = h.warmIds();
    expect(ids).toHaveLength(1);

    h.control.orgMemberService.removeUnchecked(h.team, creator.id);
    await h.warm.reconcile();
    await h.warm.settled();
    expect(h.rows()).toEqual([]);
    for (const id of ids) expect(h.runtime.getStatus(id)).toBeUndefined();
    expect(h.warm.status(warmPoolId(RECIPE))).toMatchObject({
      size: 1,
      target: 0,
    });
  });

  test("a declared warmPool is saved for the recipe's creator or an admin only", async () => {
    const h = setup();
    const creator = h.bot("creator");
    const poolId = warmPoolId(RECIPE);

    // The creator's first spawn bakes the recipe and saves its pool.
    const first = await h.ops.startCreate(
      creator,
      h.request({ prebuild: { ...RECIPE, warmPool: 1 } }),
    );
    expect((await h.settledJob(first.id)).status).toBe("succeeded");
    expect(h.control.warmPoolService.getSetting(poolId)).toMatchObject({
      size: 1,
      orgId: h.team,
      updatedBy: creator.id,
    });

    // Anyone else's value is ignored, not an error.
    const other = await h.ops.startCreate(
      h.bot("other"),
      h.request({ prebuild: { ...RECIPE, warmPool: 3 } }),
    );
    expect((await h.settledJob(other.id)).status).toBe("succeeded");
    expect(h.control.warmPoolService.getSetting(poolId)?.size).toBe(1);

    // An admin's explicit bake saves it.
    const bake = h.ops.startPrebuild(h.admin, { ...RECIPE, warmPool: 2 });
    expect((await h.settledJob(bake.id)).status).toBe("succeeded");
    expect(h.control.warmPoolService.getSetting(poolId)?.size).toBe(2);
    await h.warm.settled();
  });

  for (const [label, extra] of [
    ["a warm hit", {}],
    ["a cold miss", { resources: { vcpus: 3 } }],
  ] as const) {
    test(`same-name creates during a claim get one sandbox (${label})`, async () => {
      const h = setup();
      const agent = h.bot("agent");
      const { ref } = await h.bake(agent);
      await h.setPool(ref, 1);
      const named = h.request({
        ...extra,
        annotations: { "atelier.dev/name": "script-1" },
      });

      const first = h.ops.startCreate(agent, named);
      // Before the first create has a job: the retry and a lookup join it.
      const [a, b, found] = await Promise.all([
        first,
        h.ops.startCreate(agent, named),
        h.ops.findNamed(agent.id, "script-1"),
      ]);
      expect(b.id).toBe(a.id);
      expect(found?.id).toBe(a.metadata?.sandboxId);
      expect(found?.jobId).toBe(a.id);
      expect((await h.settledJob(a.id)).status).toBe("succeeded");
      const named1 = h.runtime
        .list()
        .filter((s) => s.annotations?.["atelier.dev/name"] === "script-1");
      expect(named1.map((s) => s.id)).toEqual([
        a.metadata?.sandboxId as string,
      ]);
      await h.warm.settled();
    });
  }

  test("a declared warmPool never overrides an admin's pool, nor flips its org", async () => {
    const h = setup();
    const creator = h.bot("creator");
    const poolId = warmPoolId(RECIPE);
    const other = h.control.organizationService.create("Other", "wp-other");
    h.control.orgMemberService.addMember(other.id, creator.id, "member");

    // Declared from the team org first, then spawned from the other one.
    for (const orgId of [h.team, other.id]) {
      const job = await h.ops.startCreate(
        creator,
        h.request({ orgId, prebuild: { ...RECIPE, warmPool: 1 } }),
      );
      expect((await h.settledJob(job.id)).status).toBe("succeeded");
      expect(h.control.warmPoolService.getSetting(poolId)?.orgId).toBe(h.team);
    }

    // An admin sets it: the creator's declared value no longer applies.
    const ref = h.runtime.listPrebuilds()[0]?.ref as string;
    await h.setPool(ref, 2);
    const job = await h.ops.startCreate(
      creator,
      h.request({ orgId: other.id, prebuild: { ...RECIPE, warmPool: 1 } }),
    );
    expect((await h.settledJob(job.id)).status).toBe("succeeded");
    expect(h.control.warmPoolService.getSetting(poolId)).toMatchObject({
      size: 2,
      orgId: h.team,
      updatedBy: h.admin.id,
    });
    await h.warm.settled();
  });

  /** A service account owning the default org: a server admin. */
  const adminBot = (h: ReturnType<typeof setup>, name: string) => {
    const bot = h.bot(name, h.adminsOrg, "owner");
    expect(h.control.defaultOrg.isServerAdmin(bot.id)).toBe(true);
    return bot;
  };

  test("an admin service account's declaration never overrides a human admin's pool", async () => {
    const h = setup();
    const bot = adminBot(h, "ops");
    const { ref } = await h.bake(h.admin);
    await h.setPool(ref, 1);
    const poolId = warmPoolId(RECIPE);

    const job = await h.ops.startCreate(
      bot,
      h.request({ prebuild: { ...RECIPE, warmPool: 3 } }),
    );
    expect((await h.settledJob(job.id)).status).toBe("succeeded");
    expect(h.control.warmPoolService.getSetting(poolId)).toMatchObject({
      size: 1,
      orgId: h.team,
      updatedBy: h.admin.id,
    });
    await h.warm.settled();
  });

  test("an admin service account's own declared pool is capped and comes after admin pools", async () => {
    const h = setup();
    const bot = adminBot(h, "ops");
    h.control.serverConfigService.set("prebuild.warmPoolMaxTotal", 2);
    const job = await h.ops.startCreate(
      bot,
      h.request({ prebuild: { ...RECIPE, warmPool: 3 } }),
    );
    expect((await h.settledJob(job.id)).status).toBe("succeeded");
    await h.warm.settled();
    const declared = warmPoolId(RECIPE);
    expect(h.control.warmPoolService.getSetting(declared)).toMatchObject({
      size: 3,
      updatedBy: bot.id,
    });
    expect(h.warm.status(declared)).toMatchObject({ size: 3, target: 1 });
    expect(h.rows().map((s) => s.poolId)).toEqual([declared]);

    // A human admin's pool takes the cap first.
    const recipeB = { ...RECIPE, build: ["make"] };
    const b = await h.bake(h.admin, recipeB);
    await h.setPool(b.ref, 2);
    await h.warm.reconcile();
    await h.warm.settled();
    const poolB = warmPoolId(recipeB);
    expect(h.rows().map((s) => s.poolId)).toEqual([poolB, poolB]);
  });

  test("concurrent spawns never claim the same warm sandbox", async () => {
    const h = setup();
    const agent = h.bot("agent");
    const { ref } = await h.bake(agent);
    await h.setPool(ref, 1);
    const [warmId] = h.warmIds();

    const jobs = await Promise.all([
      h.ops.startCreate(agent, h.request()),
      h.ops.startCreate(agent, h.request()),
    ]);
    const claimed = jobs.filter((j) => j.metadata?.warmPool);
    expect(claimed).toHaveLength(1);
    expect(claimed[0]?.metadata?.sandboxId).toBe(warmId);
    const ids = jobs.map((j) => j.metadata?.sandboxId);
    expect(new Set(ids).size).toBe(2);
    for (const job of jobs) {
      expect((await h.settledJob(job.id)).status).toBe("succeeded");
    }
    await h.warm.settled();
  });
});

describe("warmKey", () => {
  const spec: SandboxSpec = {
    source: { snapshot: "snap-1" },
    resources: { vcpus: 2, memoryMb: 4096 },
    files: [{ path: "/home/dev/.note", content: "hi" }],
    annotations: { [SANDBOX_ORG_ANNOTATION]: "org-1" },
  };

  test("privileged or internet egress moves the key", () => {
    const plain = warmKey(spec);
    const privileged = warmKey({ ...spec, security: { privileged: true } });
    const internet = warmKey({ ...spec, security: { egress: "internet" } });
    expect(new Set([plain, privileged, internet]).size).toBe(3);
  });

  test("without security the key is the one it was before security existed", () => {
    const before = createHash("sha256")
      .update(
        canonicalJson({
          source: spec.source,
          toolsets: [],
          resources: spec.resources,
          processes: [],
          ports: [],
          hooks: {},
          caches: [],
          env: {},
          files: spec.files,
          org: "org-1",
        }),
      )
      .digest("hex");
    expect(warmKey(spec)).toBe(before);
    expect(warmKey({ ...spec, security: undefined })).toBe(before);
  });

  test("explicit open egress or privileged: false keys like no security", () => {
    const plain = warmKey(spec);
    expect(warmKey({ ...spec, security: { egress: "open" } })).toBe(plain);
    expect(warmKey({ ...spec, security: { privileged: false } })).toBe(plain);
    expect(warmKey({ ...spec, security: {} })).toBe(plain);
    // Only what changes the pod counts.
    expect(
      warmKey({ ...spec, security: { privileged: true, egress: "open" } }),
    ).toBe(warmKey({ ...spec, security: { privileged: true } }));
  });
});
