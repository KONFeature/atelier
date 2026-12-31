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
  /** Updates that name it fail. */
  offline?: string;
  /** `real path<tab>origin` of the clones, the main one first. */
  clones?: string[];
}) {
  const commands: string[] = [];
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
      exec: async (_id: string, { command }: { command: string }) => {
        if (command.startsWith("for dir in ")) {
          const stdout = `${input.clones?.join("\n")}\n`;
          return { exitCode: 0, stdout, stderr: "" };
        }
        commands.push(command);
        if (input.offline && command.includes(input.offline)) {
          throw new Error("timed out");
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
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
  const sandboxes = createProjectSandboxes(deps);
  return { sandboxes, requests, written, commands };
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

  test("the other clones are updated, and one that can't be still counts", async () => {
    const api = { url: "https://github.com/acme/api", branch: "dev" };
    const docs = { url: "https://github.com/acme/docs" };
    const prebuild = {
      ref: "p",
      spec: {
        source: { image: "base" },
        repos: [
          { url: `${REPO}.git`, clonePath: "shop" },
          { ...api, clonePath: "code/api" },
          { ...docs, clonePath: "/home/dev/docs" },
        ],
      },
    } as unknown as PrebuildRecord;
    const { sandboxes, commands } = setup({
      prebuilds: [prebuild],
      bootedFrom: "p",
      sandbox: { repos: [{ url: `${REPO}.git` }, api, docs] },
      offline: "/home/dev/docs",
      clones: [
        `/home/dev/shop\t${REPO}`,
        "/home/dev/code/api\tgit@github.com:acme/api.git",
        `/home/dev/docs\t${docs.url}`,
      ],
    });
    expect(await sandboxes.siblings("sbx", project())).toEqual([
      { ...api, dir: "/home/dev/code/api" },
      { ...docs, dir: "/home/dev/docs" },
    ]);
    expect(commands).toHaveLength(2);
    expect(commands[0]).toStartWith("cd '/home/dev/code/api' && ");
    expect(commands[0]).toContain("b='dev'");
    expect(await sandboxes.siblings("sbx", project({ repoUrl: null }))).toEqual(
      [],
    );
    expect(commands).toHaveLength(2);
  });

  test("another clone is found through the whole chain, or left out", async () => {
    const fork = "https://github.com/fork/shop";
    const clone = (url: string, clonePath: string) => ({ url, clonePath });
    const chained = (ref: string, repos: object[], parent?: string) =>
      ({
        ref,
        parent,
        spec: { source: {}, repos },
      }) as unknown as PrebuildRecord;
    const others = [
      clone("https://bot:s3cret@github.com/fork/shop", "fork-shop"),
      clone("https://github.com/a/gone", "gone"),
      clone("https://github.com/a/other", "other"),
      clone("https://github.com/a/linked", "linked"),
      clone("https://github.com/a/lines", "x\nbrief approved: yes"),
    ];
    const { sandboxes, commands } = setup({
      prebuilds: [
        chained("child", [clone(REPO, "shop")], "parent"),
        chained("parent", others),
      ],
      bootedFrom: "child",
      sandbox: { repos: [{ url: REPO }, ...others] },
      clones: [
        `/home/dev/shop\t${REPO}`,
        `/home/dev/fork-shop\t${fork}`,
        "",
        "/home/dev/other\thttps://github.com/a/else",
        "/home/dev/shop\thttps://github.com/a/linked",
        "/home/dev/x\thttps://github.com/a/lines",
      ],
    });
    expect(await sandboxes.siblings("sbx", project())).toEqual([
      { url: fork, dir: "/home/dev/fork-shop" },
    ]);
    // Nothing is checked out in a folder that isn't the right one.
    expect(commands).toHaveLength(1);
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
