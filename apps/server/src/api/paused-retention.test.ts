import { beforeEach, describe, expect, test } from "bun:test";
import { SANDBOX_KEEP_AWAKE_ANNOTATION, type SandboxSpec } from "@atelier/spec";
import { RuntimeService } from "../runtime/runtime.service.ts";
import { fakeRuntimeDeps } from "../runtime/runtime.test-support.ts";
import * as stores from "../runtime/store.ts";
import { useTestDatabase } from "../runtime/test-database.ts";
import { destroyLongPausedSandboxes } from "./paused-retention.ts";

beforeEach(() => useTestDatabase());

const DAY = 24 * 60 * 60 * 1000;
const SERVICE = { "atelier.dev/owner-kind": "service" };

function specWith(annotations: Record<string, string> = SERVICE): SandboxSpec {
  return {
    source: { image: "registry.test/base:1" },
    resources: { vcpus: 1, memoryMb: 512 },
    annotations,
    metadata: { "atelier.dev/owner-id": "owner1" },
  };
}

function setup(days = 3) {
  const snapshots = new stores.DrizzleSnapshotStore();
  const runtime = new RuntimeService({
    ...fakeRuntimeDeps(),
    sandboxes: new stores.DrizzleSandboxStore(),
    snapshots,
    toolsets: new stores.DrizzleToolsetStore(),
    sandboxToolsetRefs: new stores.DrizzleSandboxToolsetRefStore(),
  });
  const state = { jobActive: new Set<string>(), warm: new Set<string>() };
  const run = (
    ageDays: number,
    configDays = days,
    destroy = (id: string) => runtime.destroy(id),
  ) =>
    destroyLongPausedSandboxes({
      runtime,
      jobs: { hasActiveFor: (id) => state.jobActive.has(id) },
      config: { get: () => configDays } as never,
      warmIds: () => state.warm,
      destroy,
      now: () => Date.now() + ageDays * DAY,
    });
  const ids = () => runtime.list().map((s) => s.id);
  return { runtime, snapshots, state, run, ids };
}

async function paused(
  runtime: RuntimeService,
  id: string,
  annotations?: Record<string, string>,
) {
  await runtime.create(specWith(annotations), { id });
  await runtime.pause(id);
}

describe("destroyLongPausedSandboxes", () => {
  test("destroys a service account's sandbox paused longer than N days", async () => {
    const { runtime, run, ids } = setup();
    await paused(runtime, "sa1");
    expect(await run(4)).toBe(1);
    expect(ids()).toEqual([]);
  });

  test("keeps one paused for less than N days", async () => {
    const { runtime, run, ids } = setup();
    await paused(runtime, "sa1");
    expect(await run(2)).toBe(0);
    expect(ids()).toEqual(["sa1"]);
  });

  test("keeps a person's sandbox however old", async () => {
    const { runtime, run, ids } = setup();
    await paused(runtime, "p1", {});
    expect(await run(3650)).toBe(0);
    expect(ids()).toEqual(["p1"]);
  });

  test("keeps a running sandbox", async () => {
    const { runtime, run, ids } = setup();
    await runtime.create(specWith(), { id: "sa1" });
    expect(await run(100)).toBe(0);
    expect(ids()).toEqual(["sa1"]);
  });

  test("keeps everything when the key is 0", async () => {
    const { runtime, run, ids } = setup();
    await paused(runtime, "sa1");
    expect(await run(3650, 0)).toBe(0);
    expect(ids()).toEqual(["sa1"]);
  });

  test("skips a sandbox with an active job, a keep-awake or a warm one", async () => {
    const { runtime, state, run, ids } = setup();
    await paused(runtime, "job");
    await paused(runtime, "awake", {
      ...SERVICE,
      [SANDBOX_KEEP_AWAKE_ANNOTATION]: "2999-01-01T00:00:00.000Z",
    });
    await paused(runtime, "warm");
    state.jobActive.add("job");
    state.warm.add("warm");
    expect(await run(10)).toBe(0);
    expect(ids().sort()).toEqual(["awake", "job", "warm"]);
  });

  test("skips a sandbox with a pending op", async () => {
    const { runtime, run, ids } = setup();
    await paused(runtime, "sa1");
    const resume = runtime.resume("sa1");
    expect(runtime.hasPendingOp("sa1")).toBe(true);
    expect(await run(10)).toBe(0);
    await resume;
    expect(ids()).toEqual(["sa1"]);
  });

  test("keeps a sandbox resumed and paused again while an earlier destroy ran", async () => {
    const { runtime, snapshots, run, ids } = setup();
    await paused(runtime, "a");
    await paused(runtime, "b");
    const base = Date.now();
    const destroyed = await run(4, 3, async (id) => {
      await runtime.resume("b");
      await runtime.pause("b");
      // A pause 3.5 days after `base`, i.e. within N days of the run's clock.
      for (const s of snapshots.list()) {
        if (s.sandboxId === "b" && s.kind === "pause") {
          snapshots.put({
            ...s,
            createdAt: new Date(base + 3.5 * DAY).toISOString(),
          });
        }
      }
      await runtime.destroy(id);
    });
    expect(destroyed).toBe(1);
    expect(ids()).toEqual(["b"]);
  });

  test("a snapshot another sandbox boots from survives", async () => {
    const { runtime, snapshots, run, ids } = setup();
    await runtime.create(specWith(), { id: "sa1" });
    const snap = await runtime.snapshot("sa1");
    await runtime.create(
      { ...specWith({}), source: { snapshot: snap.ref } },
      { id: "p1" },
    );
    await runtime.pause("sa1");
    expect(await run(10)).toBe(1);
    expect(ids()).toEqual(["p1"]);
    expect(snapshots.get(snap.ref)?.sandboxId).toBe("p1");
  });
});
