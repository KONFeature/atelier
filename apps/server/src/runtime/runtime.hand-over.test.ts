/**
 * `handOver`: a running sandbox takes a new stored spec without booting
 * again (a warm sandbox claimed by a spawn). The resolved config and files
 * are pushed to its agent, the spec and metadata stored; a spec that would
 * need another boot is refused.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import type { SandboxSpec } from "@atelier/spec";
import type { FileWrite } from "./agent/agent.types.ts";
import type { AgentConfig } from "./agent-config.ts";
import { RuntimeService } from "./runtime.service.ts";
import { FakeAgentClient, fakeRuntimeDeps } from "./runtime.test-support.ts";
import * as stores from "./store.ts";
import { useTestDatabase } from "./test-database.ts";

beforeEach(() => useTestDatabase());

const warm: SandboxSpec = {
  source: { image: "registry.test/base:1" },
  resources: { vcpus: 1, memoryMb: 512 },
  processes: [{ name: "web", command: "serve" }],
  env: { MODE: "warm" },
  metadata: { "atelier.dev/warm-pool": "pool-1" },
};

function setup() {
  const agent = new FakeAgentClient();
  const pushed: AgentConfig[] = [];
  const written: FileWrite[][] = [];
  agent.putConfig = async (_id, config) => {
    pushed.push(config);
  };
  agent.writeFiles = async (_id, files) => {
    written.push(files);
    return { results: files.map((f) => ({ path: f.path, success: true })) };
  };
  const runtime = new RuntimeService({
    ...fakeRuntimeDeps(),
    agent,
    sandboxes: new stores.DrizzleSandboxStore(),
    snapshots: new stores.DrizzleSnapshotStore(),
    toolsets: new stores.DrizzleToolsetStore(),
    sandboxToolsetRefs: new stores.DrizzleSandboxToolsetRefStore(),
    // What `resolveBootSpec` adds at every boot: the owner's git files.
    resolveBootSpec: async (spec) =>
      spec.metadata?.["atelier.dev/owner-id"]
        ? {
            ...spec,
            files: [
              ...(spec.files ?? []),
              { path: "/etc/git-credentials", content: "token" },
            ],
          }
        : spec,
  });
  return { runtime, pushed, written };
}

describe("RuntimeService.handOver", () => {
  test("pushes the new config and files, then stores the spec", async () => {
    const { runtime, pushed, written } = setup();
    const { id } = await runtime.create(warm);
    pushed.length = 0;
    written.length = 0;
    const claimed: SandboxSpec = {
      ...warm,
      env: { MODE: "claimed" },
      files: [{ path: "/home/dev/.note", content: "hi" }],
      metadata: { "atelier.dev/owner-id": "u-1", session: "s1" },
      annotations: { "atelier.dev/name": "box" },
    };
    const created = await runtime.handOver(id, claimed);

    expect(created.id).toBe(id);
    expect(pushed).toEqual([
      {
        sandboxId: id,
        env: { MODE: "claimed" },
        processes: [{ name: "web", command: "serve" }],
      },
    ]);
    expect(written[0]?.map((f) => f.path)).toEqual([
      "/home/dev/.note",
      "/etc/git-credentials",
    ]);
    expect(runtime.getLabels(id)).toEqual({
      metadata: { "atelier.dev/owner-id": "u-1", session: "s1" },
      annotations: { "atelier.dev/name": "box" },
    });
    expect(runtime.getStatus(id)).toBe("running");
  });

  test("refuses a spec its boot did not make", async () => {
    const { runtime } = setup();
    const { id } = await runtime.create(warm);
    for (const change of [
      { resources: { vcpus: 2, memoryMb: 512 } },
      { processes: [] },
      { ports: [{ name: "web", port: 3000 }] },
      { source: { image: "registry.test/base:2" } },
      // The pod's privileges and egress label come from its creation.
      { security: { privileged: true } },
      { security: { egress: "internet" } },
    ] satisfies Partial<SandboxSpec>[]) {
      await expect(
        runtime.handOver(id, { ...warm, ...change }),
      ).rejects.toThrow(/booted another/);
    }
    expect(runtime.getLabels(id)?.metadata).toEqual(warm.metadata);
  });

  test("an explicit open egress is the default it booted with", async () => {
    const { runtime } = setup();
    const { id } = await runtime.create(warm);
    await runtime.handOver(id, {
      ...warm,
      security: { privileged: false, egress: "open" },
    });
    expect(runtime.getStatus(id)).toBe("running");
  });

  test("only a running sandbox", async () => {
    const { runtime } = setup();
    const { id } = await runtime.create(warm);
    await runtime.pause(id);
    await expect(runtime.handOver(id, warm)).rejects.toThrow(/paused/);
  });
});
