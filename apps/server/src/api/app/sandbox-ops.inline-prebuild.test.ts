/**
 * `SandboxOps.create` with an inline `prebuild` recipe that clones no repo
 * (a base image, files and build steps: an agent's scripts environment, as
 * `create_sandbox` passes it), over the real RuntimeService and the runtime
 * test doubles. The first create bakes the recipe and boots from its
 * snapshot; the next one with the same recipe boots from that snapshot
 * without baking again.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PrebuildSpec } from "@atelier/spec";
import type { ControlContainer } from "../../control/index.ts";
import type { ExecResult } from "../../runtime/agent/agent.types.ts";
import type { RuntimeService } from "../../runtime/index.ts";
import type { SandboxActor, SandboxOps } from "./sandbox-ops.ts";

let dataDir: string;
let control: ControlContainer;
let runtime: RuntimeService;
let ops: SandboxOps;
/** Commands the agent ran, across build pods and sandboxes. */
const commands: string[] = [];
/** Snapshots taken: one per bake. */
const snapshotsTaken: string[] = [];

beforeAll(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "atelier-inline-prebuild-"));
  process.env.DATA_DIR = dataDir;
  process.env.MIGRATIONS_DIR ??= join(import.meta.dir, "../../../drizzle");
  const { initDatabase } = await import("../../control/db/client.ts");
  await initDatabase();
  const { createControlContainer } = await import("../../control/index.ts");
  const { RuntimeService, JobService } = await import("../../runtime/index.ts");
  const stores = await import("../../runtime/store.ts");
  const { FakeAgentClient, FakeBackend, fakeRuntimeDeps } = await import(
    "../../runtime/runtime.test-support.ts"
  );
  const { SandboxOps } = await import("./sandbox-ops.ts");
  const { ToolboxOps } = await import("./toolbox-ops.ts");

  class RecordingAgent extends FakeAgentClient {
    override async exec(id: string, command: string): Promise<ExecResult> {
      commands.push(command);
      return super.exec(id, command);
    }
  }
  const backend = new FakeBackend();
  backend.volumes.snapshot = async (_pvc, ref) => {
    snapshotsTaken.push(ref);
  };
  runtime = new RuntimeService({
    ...fakeRuntimeDeps(),
    agent: new RecordingAgent(),
    backend,
    sandboxes: new stores.DrizzleSandboxStore(),
    snapshots: new stores.DrizzleSnapshotStore(),
    toolsets: new stores.DrizzleToolsetStore(),
    sandboxToolsetRefs: new stores.DrizzleSandboxToolsetRefStore(),
  });
  control = createControlContainer();
  const jobs = new JobService();
  const toolboxes = new ToolboxOps({ runtime, control, jobs });
  ops = new SandboxOps({
    runtime,
    control,
    jobs,
    toolboxes,
    idle: { setKeepAwake: () => undefined },
  });
});

afterAll(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

/** A service account in its own org, as `/mcp` resolves one. */
function serviceAccount(): SandboxActor {
  const org = control.organizationService.create("Scripts", "inline-scripts");
  const sa = control.serviceAccountService.create({
    name: "scripts-bot",
    orgId: org.id,
  });
  return {
    id: sa.id,
    username: sa.username,
    email: `${sa.name}@service-accounts.invalid`,
    kind: "service",
  };
}

const BUILD_STEP = "cd /home/dev/scripts && bun install";

const recipe: PrebuildSpec = {
  source: { image: "registry.test/base:1" },
  files: [
    {
      path: "/home/dev/scripts/package.json",
      content: '{"dependencies":{"viem":"^2"}}',
    },
  ],
  build: [BUILD_STEP],
};

describe("SandboxOps.create with a repo-less inline prebuild", () => {
  test("bakes the recipe once, boots from it, and reuses it on the next create", async () => {
    const user = serviceAccount();
    const request = {
      source: { image: "registry.test/base:1" },
      prebuild: recipe,
    };

    const first = await ops.create(user, request);
    expect(snapshotsTaken).toHaveLength(1);
    expect(commands.filter((c) => c.includes(BUILD_STEP))).toHaveLength(1);
    const baked = runtime.listPrebuilds();
    expect(baked).toHaveLength(1);
    const ref = baked[0]?.ref;
    expect(ref).toBe(snapshotsTaken[0]);
    expect(runtime.getStatus(first.id)).toBe("running");
    expect((await runtime.get(first.id)).bootedFrom).toMatchObject({
      ref,
      kind: "prebuild",
    });

    const second = await ops.create(user, request);
    expect(second.id).not.toBe(first.id);
    expect(snapshotsTaken).toHaveLength(1);
    expect(runtime.listPrebuilds()).toHaveLength(1);
    expect(commands.filter((c) => c.includes(BUILD_STEP))).toHaveLength(1);
    expect(runtime.getStatus(second.id)).toBe("running");
    expect((await runtime.get(second.id)).bootedFrom?.ref).toBe(ref);
  });
});
