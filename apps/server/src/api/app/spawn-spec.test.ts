/**
 * `composeSpawnSpec` merges the spec's own security request with every
 * applied toolbox's: privileged if any asks, `internet` egress wins over
 * `open`, and a spawn where nothing asks keeps no `security` at all. An
 * auto-inject toolbox's request never applies; one mounted through the spec's
 * explicit toolset ref does.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type SandboxSecurity,
  type SandboxSpec,
  type ToolboxConfig,
  toolboxArtifactName,
} from "@atelier/spec";
import type { ControlContainer } from "../../control/index.ts";
import type * as SpawnSpecModule from "./spawn-spec.ts";
import type * as ToolboxOpsModule from "./toolbox-ops.ts";

let dataDir: string;
let control: ControlContainer;
let mod: typeof SpawnSpecModule;
let ToolboxOps: typeof ToolboxOpsModule.ToolboxOps;

beforeAll(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "atelier-spawn-spec-test-"));
  process.env.DATA_DIR = dataDir;
  process.env.MIGRATIONS_DIR ??= join(import.meta.dir, "../../../drizzle");
  const { initDatabase } = await import("../../control/db/client.ts");
  await initDatabase();
  const { createControlContainer } = await import("../../control/index.ts");
  control = createControlContainer();
  mod = await import("./spawn-spec.ts");
  ({ ToolboxOps } = await import("./toolbox-ops.ts"));
});

afterAll(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

function toolbox(
  slug: string,
  security?: SandboxSecurity,
  autoInject = false,
): ToolboxConfig {
  return {
    id: `tb-${slug}`,
    orgId: "org-1",
    slug,
    description: "d",
    build: [],
    paths: [],
    autoInject,
    refresh: [],
    ...(security ? { security } : {}),
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

const SPEC: SandboxSpec = {
  source: { image: "dev-base" },
  resources: { vcpus: 2, memoryMb: 4096 },
};

/** Compose `spec` with `applied` as the spawn's toolboxes (no builds: the
 * toolboxes have no paths, and an image source reads nothing from the
 * runtime). */
async function compose(
  applied: ToolboxConfig[],
  spec: SandboxSpec = SPEC,
): Promise<SandboxSpec> {
  const { spec: composed } = await mod.composeSpawnSpec(
    {
      runtime: {} as never,
      control,
      toolboxes: { resolveForSpawn: async () => ({ refs: [], applied }) },
    },
    { spec, selectors: [] },
  );
  return composed;
}

describe("composeSpawnSpec security", () => {
  test("absent when neither the spec nor a toolbox asks", async () => {
    const composed = await compose([toolbox("plain")]);
    expect("security" in composed).toBe(false);
  });

  test("the spec's own request passes through untouched", async () => {
    const composed = await compose([toolbox("plain")], {
      ...SPEC,
      security: { egress: "open" },
    });
    expect(composed.security).toEqual({ egress: "open" });
  });

  test("privileged if any toolbox asks", async () => {
    const composed = await compose(
      [toolbox("a"), toolbox("b", { privileged: true })],
      { ...SPEC, security: { privileged: false } },
    );
    expect(composed.security).toEqual({ privileged: true });
  });

  test("internet egress wins over the spec's open egress", async () => {
    const composed = await compose([toolbox("net", { egress: "internet" })], {
      ...SPEC,
      security: { privileged: true, egress: "open" },
    });
    expect(composed.security).toEqual({ privileged: true, egress: "internet" });
  });

  test("toolboxes' requests combine", async () => {
    const composed = await compose([
      toolbox("root", { privileged: true, egress: "open" }),
      toolbox("net", { egress: "internet" }),
    ]);
    expect(composed.security).toEqual({ privileged: true, egress: "internet" });
  });

  test("an auto-inject toolbox's request is ignored", async () => {
    const composed = await compose([
      toolbox("org-wide", { privileged: true, egress: "internet" }, true),
    ]);
    expect("security" in composed).toBe(false);
  });

  test("a toolbox mounted only through its explicit toolset ref applies its security", async () => {
    const org = control.organizationService.create("Sec", "spawn-sec");
    control.userService.upsertFromLogin("sec-u", "sec-u", "s@x.test", "");
    control.orgMemberService.addMember(org.id, "sec-u", "member");
    const security = control.toolboxService.create(org.id, {
      slug: "security",
      description: "d",
      build: [],
      paths: [],
      autoInject: false,
      security: { privileged: true, egress: "internet" },
    });
    const ref = `registry.test:5000/toolsets/${toolboxArtifactName(security)}@sha256:11`;
    // No selector: the toolbox is reached through the spec's toolset alone.
    // It has no paths, so the real resolveForSpawn reads nothing from the
    // runtime.
    const toolboxes = new ToolboxOps({
      control,
      runtime: {},
      jobs: {},
    } as never);
    const { spec: composed } = await mod.composeSpawnSpec(
      { runtime: {} as never, control, toolboxes },
      {
        spec: { ...SPEC, toolsets: [{ ref }] },
        orgId: org.id,
        userId: "sec-u",
        selectors: [],
      },
    );
    expect(composed.security).toEqual({ privileged: true, egress: "internet" });
    expect(composed.toolsets).toEqual([{ ref }]);
  });
});
