/**
 * Which registry host a toolset ref gets. Sandboxes pull and push toolsets
 * through `kubernetes.toolsetRegistryUrl` (a toolsets-only proxy on a
 * cluster), falling back to `kubernetes.registryUrl`, and bare local refs
 * when neither is set (local Docker mode). Base images keep `registryUrl`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SandboxSpec } from "@atelier/spec";
import { config } from "../shared/lib/config.ts";
import { qualifyImageName } from "../shared/lib/runtime-config.ts";
import { RuntimeService } from "./runtime.service.ts";
import { FakeAgentClient, fakeRuntimeDeps } from "./runtime.test-support.ts";
import { resolveSpecToolsets, resolveToolsetRef } from "./spec-guards.ts";
import * as stores from "./store.ts";
import { useTestDatabase } from "./test-database.ts";

const REF = `toolsets/pi@sha256:${"a".repeat(64)}`;
const ZOT = "zot.zot.svc:5000";
const PROXY = "atelier-v2-toolsets.atelier-v2-system.svc:5000";

const saved = { ...config.kubernetes };
function useRegistries(registryUrl: string, toolsetRegistryUrl: string) {
  config.kubernetes.registryUrl = registryUrl;
  config.kubernetes.toolsetRegistryUrl = toolsetRegistryUrl;
}

beforeEach(() => useTestDatabase());
afterEach(() => {
  config.kubernetes.registryUrl = saved.registryUrl;
  config.kubernetes.toolsetRegistryUrl = saved.toolsetRegistryUrl;
});

describe("toolset pull refs", () => {
  test("the toolset registry when set, the image registry otherwise", () => {
    useRegistries(ZOT, PROXY);
    expect(resolveToolsetRef(REF)).toBe(`${PROXY}/${REF}`);
    useRegistries(ZOT, "");
    expect(resolveToolsetRef(REF)).toBe(`${ZOT}/${REF}`);
  });

  test("bare local refs when no registry is set (local Docker mode)", () => {
    useRegistries("", "");
    expect(resolveToolsetRef(REF)).toBe(REF);
  });

  test("a spec's toolsets resolve through the toolset registry", () => {
    useRegistries(ZOT, PROXY);
    const spec: SandboxSpec = {
      source: { image: "dev-base" },
      resources: { vcpus: 1, memoryMb: 512 },
      toolsets: [{ ref: REF }],
    };
    expect(resolveSpecToolsets(spec)).toEqual([`${PROXY}/${REF}`]);
  });

  test("base images keep the image registry", () => {
    useRegistries(ZOT, PROXY);
    expect(qualifyImageName("dev-base")).toBe(`${ZOT}/dev-base`);
  });
});

describe("toolset push targets", () => {
  function makeRuntime() {
    const agent = new FakeAgentClient();
    const targets: string[] = [];
    const materialized: string[][] = [];
    const digest = `sha256:${"b".repeat(64)}`;
    agent.buildToolset = async (_id, body) => {
      targets.push(body.target);
      return { digest };
    };
    agent.captureToolset = async (_id, body) => {
      targets.push(body.target);
      return { digest };
    };
    agent.materializeToolsets = async (_id, references) => {
      materialized.push(references);
    };
    // The refresh's fingerprint: an unknown one always captures.
    agent.exec = async () => ({ exitCode: 0, stdout: "", stderr: "" });
    const runtime = new RuntimeService({
      ...fakeRuntimeDeps(),
      agent,
      sandboxes: new stores.DrizzleSandboxStore(),
      snapshots: new stores.DrizzleSnapshotStore(),
      toolsets: new stores.DrizzleToolsetStore(),
      sandboxToolsetRefs: new stores.DrizzleSandboxToolsetRefStore(),
    });
    return { runtime, targets, materialized };
  }

  const source = { image: "registry.test/base:1" };

  test("build, refresh and capture push to the toolset registry", async () => {
    useRegistries(ZOT, PROXY);
    const { runtime, targets, materialized } = makeRuntime();
    await runtime.buildToolset({
      name: "pi",
      source,
      build: ["true"],
      paths: ["~/.local"],
    });
    await runtime.refreshToolset({
      name: "pi",
      source,
      base: { ref: REF },
      steps: ["true"],
      paths: ["~/.local"],
    });
    const { id } = await runtime.create({
      source,
      resources: { vcpus: 1, memoryMb: 512 },
      toolsets: [{ ref: REF }],
    });
    await runtime.captureToolset(id, { name: "pi", paths: ["~/.local"] });

    expect(targets).toHaveLength(3);
    for (const target of targets) {
      expect(target.startsWith(`${PROXY}/toolsets/pi:`)).toBe(true);
    }
    // The refresh pod and the sandbox mount through the proxy too.
    expect(materialized).toContainEqual([`${PROXY}/${REF}`]);
    expect(materialized.flat().every((r) => r.startsWith(PROXY))).toBe(true);
  });

  test("bare targets in local Docker mode", async () => {
    useRegistries("", "");
    const { runtime, targets } = makeRuntime();
    await runtime.buildToolset({
      name: "pi",
      source,
      build: ["true"],
      paths: ["~/.local"],
    });
    expect(targets[0]?.startsWith("toolsets/pi:")).toBe(true);
  });
});
