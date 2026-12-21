/**
 * The warm pool test harness: the real control container, RuntimeService
 * over the runtime test doubles (an agent that records the config and files
 * it is sent), JobService, ToolboxOps, WarmPools and SandboxOps, wired as
 * the container wires them, plus the default org (its owners are the server
 * admins) and a team org for the agents. Import it dynamically, after
 * setting `ATELIER_SERVER_MODE` and `ATELIER_DEFAULT_ORG=wp-admins`, and
 * call `useTestDatabase()` before each harness.
 */
import type {
  CreateSandboxRequest,
  JobRecord,
  PrebuildSpec,
} from "@atelier/spec";
import {
  type ControlContainer,
  createControlContainer,
} from "../../control/index.ts";
import type { FileWrite } from "../../runtime/agent/agent.types.ts";
import type { AgentConfig } from "../../runtime/agent-config.ts";
import { JobService, RuntimeService } from "../../runtime/index.ts";
import {
  FakeAgentClient,
  fakeRuntimeDeps,
} from "../../runtime/runtime.test-support.ts";
import * as stores from "../../runtime/store.ts";
import { type SandboxActor, SandboxOps } from "./sandbox-ops.ts";
import { ToolboxOps } from "./toolbox-ops.ts";
import { WarmPools } from "./warm-pools.ts";

export const IMAGE = "registry.test/base:1";
/** A repo-less recipe, as an agent's scripting sandbox declares it. */
export const RECIPE: PrebuildSpec = {
  source: { image: IMAGE },
  files: [{ path: "/home/dev/lib/run.py", content: "print('hi')" }],
  build: ["pip install requests"],
};

/** A fresh harness on the current test database. */
export function warmPoolHarness() {
  const control: ControlContainer = createControlContainer();
  const agent = new FakeAgentClient();
  const pushed: { id: string; config: AgentConfig }[] = [];
  const written: { id: string; files: FileWrite[] }[] = [];
  agent.putConfig = async (id, config) => {
    pushed.push({ id, config });
  };
  agent.writeFiles = async (id, files) => {
    written.push({ id, files });
    return { results: files.map((f) => ({ path: f.path, success: true })) };
  };
  /** The remote HEAD every repo resolves to (`""`: none), and how many
   * times one was asked for. */
  const head = { value: "1".repeat(40), calls: 0 };
  const runtime = new RuntimeService({
    ...fakeRuntimeDeps(),
    agent,
    remoteHead: async () => {
      head.calls++;
      return head.value;
    },
    sandboxes: new stores.DrizzleSandboxStore(),
    snapshots: new stores.DrizzleSnapshotStore(),
    toolsets: new stores.DrizzleToolsetStore(),
    sandboxToolsetRefs: new stores.DrizzleSandboxToolsetRefStore(),
    resolveBootSpec: (spec) => control.resolveBootSpec(spec),
  });
  const jobs = new JobService();
  const clock = { now: Date.now() };
  const toolboxes = new ToolboxOps({
    runtime,
    control,
    jobs,
    onToolboxesChanged: () => void warm.reconcile(),
  });
  const warm = new WarmPools({
    runtime,
    control,
    jobs,
    toolboxes,
    now: () => clock.now,
  });
  const ops = new SandboxOps({
    runtime,
    control,
    jobs,
    toolboxes,
    idle: { setKeepAwake: () => undefined },
    warmPools: warm,
  });

  // The default org (its owners are the server admins) and the team org
  // the agents run in.
  const adminsOrg = control.organizationService.create("Admins", "wp-admins");
  const team = control.organizationService.create("Team", "wp-team").id;
  const person = (name: string, orgId: string, role: "owner" | "member") => {
    const user = control.userService.upsertFromLogin(
      `u-${name}`,
      name,
      `${name}@x.test`,
      "",
    );
    control.orgMemberService.addMember(orgId, user.id, role);
    return actor(user.id);
  };
  const actor = (id: string): SandboxActor => {
    const user = control.userService.getByIdOrThrow(id);
    return {
      id: user.id,
      username: user.username,
      email: user.email ?? "",
      kind: user.kind,
    };
  };
  const admin = person("root", adminsOrg.id, "owner");
  control.orgMemberService.addMember(team, admin.id, "member");
  /** A service account with `role` (default: member) in `orgId` (default:
   * the team org); an owner of the default org is a server admin. */
  const bot = (
    name: string,
    orgId: string = team,
    role: "owner" | "member" = "member",
  ) => actor(control.serviceAccountService.create({ name, orgId, role }).id);

  /** The warm sandboxes, booting or ready. */
  const rows = () =>
    control.warmPoolService.listSandboxes().filter((s) => s.state === "warm");
  const warmIds = () => rows().map((s) => s.sandboxId);

  async function bake(by: SandboxActor, recipe: PrebuildSpec = RECIPE) {
    return runtime.prebuild(recipe, { createdBy: by.id });
  }

  /** Set the recipe's pool as an admin and wait for it to fill. */
  async function setPool(ref: string, size: number) {
    warm.setPool(admin.id, ref, { size, orgId: team });
    await warm.settled();
  }

  async function settledJob(id: string): Promise<JobRecord> {
    for (let i = 0; i < 400; i++) {
      const job = jobs.get(id);
      if (job.status !== "queued" && job.status !== "running") return job;
      await Bun.sleep(5);
    }
    throw new Error(`job ${id} did not settle`);
  }

  /** What an agent's service account sends: an inline repo-less recipe. */
  const request = (
    extra: Partial<CreateSandboxRequest> = {},
  ): CreateSandboxRequest => ({
    source: { image: IMAGE },
    prebuild: RECIPE,
    metadata: { session: "s1" },
    ...extra,
  });

  return {
    control,
    runtime,
    agent,
    jobs,
    warm,
    ops,
    toolboxes,
    team,
    adminsOrg: adminsOrg.id,
    admin,
    bot,
    person,
    rows,
    warmIds,
    bake,
    setPool,
    settledJob,
    request,
    pushed,
    written,
    clock,
    head,
  };
}
