/**
 * `SandboxOps.startCreate` with an inline `prebuild` recipe that clones no repo
 * (a base image, files and build steps: an agent's scripts environment, as
 * `create_sandbox` passes it), over the real RuntimeService and the runtime
 * test doubles. The first create bakes the recipe and boots from its
 * snapshot; the next one with the same recipe boots from that snapshot
 * without baking again.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import type { CreateSandboxRequest, PrebuildSpec } from "@atelier/spec";
import type { ControlContainer } from "../../control/index.ts";
import type { ExecResult } from "../../runtime/agent/agent.types.ts";
import type { JobService, RuntimeService } from "../../runtime/index.ts";
import type { SandboxActor, SandboxOps } from "./sandbox-ops.ts";

let control: ControlContainer;
let runtime: RuntimeService;
let ops: SandboxOps;
let jobs: JobService;
/** Commands the agent ran, across build pods and sandboxes. */
const commands: string[] = [];
/** Snapshots taken: one per bake. */
const snapshotsTaken: string[] = [];

beforeAll(async () => {
  const { useTestDatabase } = await import("../../runtime/test-database.ts");
  useTestDatabase();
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
  jobs = new JobService();
  const toolboxes = new ToolboxOps({ runtime, control, jobs });
  ops = new SandboxOps({
    runtime,
    control,
    jobs,
    toolboxes,
    idle: { setKeepAwake: () => undefined },
  });
});

/** A service account in its own org, as `/mcp` resolves one. */
let accounts = 0;
function serviceAccount(): SandboxActor {
  const n = ++accounts;
  const org = control.organizationService.create(
    "Scripts",
    `inline-scripts-${n}`,
  );
  const sa = control.serviceAccountService.create({
    name: `scripts-bot-${n}`,
    orgId: org.id,
  });
  return {
    id: sa.id,
    username: sa.username,
    email: `${sa.name}@service-accounts.invalid`,
    kind: "service",
  };
}

/** `startCreate`, awaited: the created sandbox's id once its job succeeded. */
async function create(
  user: SandboxActor,
  request: CreateSandboxRequest,
): Promise<{ id: string }> {
  const job = await ops.startCreate(user, request);
  for (let i = 0; i < 400; i++) {
    const settled = jobs.get(job.id);
    if (settled.status === "succeeded") {
      return { id: settled.metadata?.sandboxId as string };
    }
    if (settled.status !== "queued" && settled.status !== "running") {
      throw new Error(`job ${job.id} ${settled.status}: ${settled.error}`);
    }
    await Bun.sleep(5);
  }
  throw new Error(`job ${job.id} did not settle`);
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

describe("SandboxOps.startCreate with a repo-less inline prebuild", () => {
  test("bakes the recipe once, boots from it, and reuses it on the next create", async () => {
    const user = serviceAccount();
    const request = {
      source: { image: "registry.test/base:1" },
      prebuild: recipe,
    };

    const first = await create(user, request);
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

    const second = await create(user, request);
    expect(second.id).not.toBe(first.id);
    expect(snapshotsTaken).toHaveLength(1);
    expect(runtime.listPrebuilds()).toHaveLength(1);
    expect(commands.filter((c) => c.includes(BUILD_STEP))).toHaveLength(1);
    expect(runtime.getStatus(second.id)).toBe("running");
    expect((await runtime.get(second.id)).bootedFrom?.ref).toBe(ref);
  });
});

describe("SandboxOps.startCreate with `repo` and an inline prebuild", () => {
  const url = "https://github.com/acme/app";
  const multi: PrebuildSpec = {
    source: { image: "registry.test/base:1" },
    repos: [
      { url, clonePath: "app", branch: "main" },
      { url: "https://github.com/acme/lib", clonePath: "lib" },
    ],
  };

  test("boots cold from the recipe, switched to the branch", async () => {
    const before = commands.length;
    const { id } = await create(serviceAccount(), {
      source: { image: "registry.test/base:1" },
      prebuild: multi,
      repo: { url, branch: "feature/x" },
    });
    expect(runtime.getStatus(id)).toBe("running");
    expect(
      commands
        .slice(before)
        .some((c) => c.includes("git checkout") && c.includes("feature/x")),
    ).toBe(true);
  });

  test("is refused when the recipe does not clone the repo", async () => {
    await expect(
      ops.startCreate(serviceAccount(), {
        source: { image: "registry.test/base:1" },
        prebuild: recipe,
        repo: { url, branch: "feature/x" },
      }),
    ).rejects.toThrow("clone that repo");
  });
});
