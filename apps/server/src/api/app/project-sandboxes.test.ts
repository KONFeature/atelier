import { describe, expect, test } from "bun:test";
import type { CreateSandboxRequest, PrebuildRecord } from "@atelier/spec";
import type { Project } from "../../projects/index.ts";
import {
  createProjectSandboxes,
  type ProjectSandboxesDeps,
} from "./project-sandboxes.ts";

const REPO = "https://github.com/acme/shop";
const project = (patch: Partial<Project> = {}) =>
  ({
    id: "prj_1",
    ownerId: "owner",
    orgId: "org",
    repoUrl: REPO,
    baseBranch: null,
    ...patch,
  }) as Project;

const prebuild = (
  ref: string,
  source: object,
  branch?: string,
  clonePath = "code/shop",
) =>
  ({
    ref,
    spec: {
      source,
      repos: [{ url: REPO, clonePath, ...(branch && { branch }) }],
    },
  }) as unknown as PrebuildRecord;

function setup(input: {
  prebuilds?: PrebuildRecord[];
  found?: string;
  status?: string;
  failure?: string;
  sandbox?: { repos?: object[]; annotations?: Record<string, string> };
  bootedFrom?: string;
  harness?: string;
}) {
  const requests: CreateSandboxRequest[] = [];
  const written: { path: string }[] = [];
  const deps = {
    runtime: {
      defaultImage: () => "base",
      listPrebuilds: () => input.prebuilds ?? [],
      getStatus: () => input.status,
      getLabels: () => ({
        annotations: { "atelier.dev/harness": input.harness },
      }),
      list: () => [{ id: "sbx", ...input.sandbox }],
      get: async () => ({ bootedFrom: { ref: input.bootedFrom } }),
    },
    control: { userService: { getById: (id: string) => ({ id }) } },
    sandboxOps: {
      findNamed: async () => input.found && { id: input.found },
      startCreate: async (_user: unknown, request: CreateSandboxRequest) => {
        requests.push(request);
        return { metadata: { sandboxId: "new" } };
      },
      ensureRunning: async () => {},
      patchFiles: async (_id: string, files: { path: string }[]) => {
        written.push(...files);
        return { results: files.map((f) => ({ ...f, success: true })) };
      },
      pendingCreate: () => undefined,
      failedCreate: () => input.failure && { error: input.failure },
    },
  } as unknown as ProjectSandboxesDeps;
  return { sandboxes: createProjectSandboxes(deps), requests, written };
}

describe("a project's sandbox", () => {
  test("is found again by the project's name", async () => {
    const { sandboxes, requests } = setup({ found: "old" });
    expect(await sandboxes.ensure(project())).toBe("old");
    expect(requests).toEqual([]);
  });

  test("clones the repo at boot when it has no prebuild", async () => {
    const { sandboxes, requests } = setup({});
    expect(await sandboxes.ensure(project({ baseBranch: "dev" }))).toBe("new");
    expect(requests).toEqual([
      {
        source: { image: "base" },
        repo: { url: REPO, branch: "dev", bake: false },
        annotations: { "atelier.dev/name": "prj_1" },
        orgId: "org",
      },
    ]);
  });

  test("uses a prebuild made on another image, or chained on another one", async () => {
    const onImage = setup({ prebuilds: [prebuild("p", { image: "custom" })] });
    await onImage.sandboxes.ensure(project());
    expect(onImage.requests[0]).toMatchObject({
      source: { image: "custom" },
      repo: { url: REPO, bake: false },
    });
    const chained = setup({ prebuilds: [prebuild("p", { snapshot: "q" })] });
    await chained.sandboxes.ensure(project());
    expect(chained.requests[0]?.source).toEqual({ snapshot: "p" });
    expect(chained.requests[0]?.repo).toBeUndefined();
  });

  test.each([
    [{ status: "running" }, "ready"],
    [{ status: "paused" }, "ready"],
    [{ status: "creating" }, "starting"],
    [{ status: "error", failure: "no image" }, "failed"],
    [{ failure: "no image" }, "failed"],
    [
      {
        status: "error",
        failure: "Interrupted by a server restart (rebooted).",
      },
      "interrupted",
    ],
    [{}, "gone"],
  ])("state of %j", (input, kind) => {
    const state = setup(input).sandboxes.state("owner", "sbx");
    expect(state.kind).toBe(kind as typeof state.kind);
  });

  test("gives pi its question tool, and refuses another agent", async () => {
    const pi = setup({ harness: "pi" });
    await pi.sandboxes.prepare("sbx", []);
    expect(pi.written.map((f) => f.path)).toEqual([
      "/home/dev/.pi/agent/extensions/atelier-ask.ts",
    ]);
    const other = setup({ harness: "opencode" });
    await expect(other.sandboxes.prepare("sbx", [])).rejects.toThrow(
      /only work with the pi agent, and this sandbox runs opencode/,
    );
  });

  test("a session runs in the clone, and never on the wrong tree", async () => {
    const cwd = (input: Parameters<typeof setup>[0], patch = {}) =>
      setup(input).sandboxes.cwd("sbx", project(patch));
    expect(await cwd({}, { repoUrl: null })).toBe("/home/dev");
    const cloned = { annotations: { "atelier.dev/checkout": `${REPO}#dev` } };
    expect(await cwd({ sandbox: cloned }, { baseBranch: "dev" })).toBe(
      "/home/dev/shop",
    );
    const prebuilds = [prebuild("p", { image: "base" })];
    const booted = { sandbox: { repos: [{ url: REPO }] }, bootedFrom: "p" };
    expect(await cwd({ prebuilds, ...booted })).toBe("/home/dev/code/shop");
    const full = prebuild("p", { image: "base" }, undefined, "/home/dev/web");
    expect(await cwd({ prebuilds: [full], ...booted })).toBe("/home/dev/web");
    await expect(cwd({})).rejects.toThrow("Could not clone");
    await expect(
      cwd({ prebuilds, ...booted }, { baseBranch: "dev" }),
    ).rejects.toThrow("Could not check out dev");
  });
});
