/** Projects over several repos, with fake sessions, sandboxes and merges. The
 * main one is a/web; what happens in the others is logged with their name. */
import { beforeEach, describe, expect, test } from "bun:test";
import type { ProjectChecks } from "@atelier/spec";
import type { ProjectsContainer } from "./container.ts";
import type {
  CoordinatorActions,
  CoordinatorContext,
} from "./coordinator/contract.ts";
import { createHarness, useProjectsDatabase } from "./projects.test-support.ts";
import type { PullRequestState } from "./pull-requests.ts";

const OWNER = { ownerId: "owner", orgId: "org" };
const WEB = "https://github.com/a/web";
const API = "https://github.com/a/api";
const DOCS = "https://github.com/a/docs";
const CHECKS: ProjectChecks = {
  commands: ["web test"],
  others: [{ repo: "a/api", setup: "make", commands: ["api test"] }],
};

type Turn = (a: CoordinatorActions) => Promise<unknown>;

let h: ReturnType<typeof createHarness>;
let server: ProjectsContainer;
let id: string;
let script: Turn[];
let contexts: CoordinatorContext[];
/** By repo; a missing one can't be read. */
let pulls: Map<string, PullRequestState>;
let found: string[];
/** Each search for a pull request. */
let looks: string[];

beforeEach(async () => {
  useProjectsDatabase();
  script = [];
  contexts = [];
  pulls = new Map();
  found = [];
  looks = [];
  h = createHarness({
    coordinator: async (context, actions) => {
      contexts.push(context);
      await script.shift()?.(actions);
      return { outcome: "stopped", costUsd: null };
    },
    pullRequests: {
      find: async ({ repoUrl }) => {
        looks.push(repoUrl);
        return found.includes(repoUrl)
          ? { url: `${repoUrl}/pull/1`, number: 1 }
          : undefined;
      },
      read: async ({ url }) => pulls.get(url.replace("/pull/1", "")),
    },
  });
  h.sandboxes.others = [
    { url: API, dir: "/home/dev/api", branch: "main" },
    { url: DOCS, dir: "/home/dev/docs" },
  ];
  server = h.boot();
});

const settled = () => server.supervisor.settled();
const last = () => h.tasks.started.at(-1)?.taskId ?? "";
const project = () => {
  const found = server.projects.get(id);
  if (!found) throw new Error("no project");
  return found;
};
const detail = () => server.projects.detail(project());

async function launch(autonomy: "low" | "medium" = "low") {
  id = server.projects.launch(
    { prompt: "Do", autonomy, repoUrl: WEB },
    OWNER,
  ).id;
  await settled();
}

async function endTurn(taskId = last()) {
  h.tasks.set(taskId, { state: "idle" });
  await settled();
}

async function run(turn: Turn) {
  script.push(turn);
  server.projects.message(project(), { text: "go on" }, "owner");
  await settled();
}

async function refusal(turn: Turn): Promise<string> {
  let message = "";
  await run(async (a) => {
    message = await turn(a).then(() => "not refused", String);
  });
  return message;
}

const build = (repo?: string): Turn => {
  const title = repo ?? "web";
  return (a) => a.startSession({ role: "build", title, prompt: "x", repo });
};

async function approve() {
  const item = server.inbox.open().find((i) => i.kind === "review");
  if (!item) throw new Error("no brief");
  const { revision } = item;
  server.inbox.answer(item, { revision, answer: { kind: "approve" } }, "owner");
  await settled();
}

/** Launched, with `checks` approved. */
async function approved(checks = CHECKS) {
  await launch();
  script.push((a) => a.updateBrief({ brief: "Do", proposedChecks: checks }));
  await endTurn();
  await approve();
}

/** A builder of the repo ended its turn, and its work is merged. */
async function merged(repo?: string) {
  await run(build(repo));
  await endTurn();
}

async function poll() {
  h.clock.now += 3 * 60_000;
  await server.supervisor.tick();
  await settled();
}

const pull = (
  repoUrl: string,
  state: "open" | "merged",
  mergedAt = "2999-01-01T00:00:00Z",
): PullRequestState => ({
  url: `${repoUrl}/pull/1`,
  number: 1,
  state,
  checks: "passing",
  mergedAt: state === "merged" ? mergedAt : null,
});

/** Asked to, the coordinator finishes, once more when checks had to run. */
async function finish() {
  const turn: Turn = (a) => a.finish({ outcome: "Done" });
  script.push(turn, turn);
  server.projects.message(project(), { text: "finish" }, "owner");
  await settled();
  script = [];
}

const result = () =>
  server.inbox.open().find((i) => i.kind === "result")?.details;

test("only a person's approval puts a repo in force, as they saw it", async () => {
  await launch();
  expect(h.tasks.started[0]?.prompt).toContain("a/api in /home/dev/api");
  script.push((a) =>
    a.updateBrief({ brief: "Do", proposedChecks: { commands: ["x"] } }),
  );
  await endTurn();
  await approve();
  expect(await refusal(build("a/api"))).toContain("not in the project yet");
  await run((a) => a.updateBrief({ proposedChecks: CHECKS }));
  expect(await refusal(build("a/api"))).toContain("needs an approved brief");
  expect(detail().checks).toEqual({ commands: ["x"] });
  expect(detail().otherRepos).toBeUndefined();
  // Its checks ran where the checkout was at launch.
  expect(h.integration.calls).toContain("api: open at api0");
  expect(h.integration.calls).toContain("api: check api0: api test");
  await approve();
  const others = [{ repo: API, setup: "make", commands: ["api test"] }];
  expect(detail()).toMatchObject({ checks: { others }, otherRepos: 1 });

  await run(build("a/api"));
  expect(h.integration.calls.at(-1)).toBe("api: prepare 1 make");
  expect(h.tasks.started.at(-1)?.prompt).toContain("the repository a/api");
  expect(detail().sessions.at(-1)?.repoUrl).toBe(API);
  expect(
    h.integration.calls.filter((c) => c.startsWith("api: open")),
  ).toHaveLength(1);
  expect(contexts.at(-1)?.repos).toMatchObject([
    { name: "a/web", inProject: true },
    { name: "a/api", inProject: true, merged: false, baseBranch: "main" },
    { name: "a/docs", inProject: false },
  ]);
});

test("a repo that is unknown, doubled, the main one or in use is refused", async () => {
  await approved();
  const other = (repo: string, ...commands: string[]) => ({ repo, commands });
  const propose = (...others: ReturnType<typeof other>[]) =>
    refusal((a) => a.updateBrief({ proposedChecks: { commands: [], others } }));
  expect(await propose(other("a/none"))).toContain("no repo a/none");
  expect(await propose(other("a/api"), other(`${API}.git`))).toContain("twice");
  expect(await propose(other("a/web"))).toContain("main repo");
  expect(await propose(other("a/api", "a\u200bb"))).toContain("invisible");
  expect(await refusal(build("a/none"))).toContain("no repo a/none");

  // An explorer reads any of them, and keeps none in the project.
  await run((a) =>
    a.startSession({ role: "explore", title: "E", prompt: "x", repo: DOCS }),
  );
  expect(h.tasks.started.at(-1)?.cwd).toBe("/home/dev/docs");
  await endTurn();
  await run(build("a/api"));
  expect(await propose(other("a/docs"))).toContain("a/api can't be left out");
  const patch = (checks: ProjectChecks) =>
    server.projects.update(project(), { checks }, "owner");
  expect(() => patch({ commands: [] })).toThrow("a/api can't be left out");
  expect(() => patch({ commands: [], others: [other("a/none")] })).toThrow(
    "no repo a/none",
  );
  patch({ commands: [], others: [other("A/API"), other("a/docs")] });
  expect(detail().checks?.others).toEqual([other(API), other(DOCS)]);
});

test("a fix in one repo doesn't hold back a merge in another", async () => {
  await approved();
  await run(async (a) => {
    for (const repo of ["a/api", undefined, "a/api"]) await build(repo)(a);
  });
  const [api, web, api2] = h.tasks.started.slice(-3).map((t) => t.taskId);
  h.integration.merges.push({ outcome: "conflict", files: ["a.ts"] });
  await endTurn(api);
  await endTurn(api2);
  await endTurn(web);
  expect(detail().sessions.map((s) => s.integration)).toEqual([
    undefined,
    "conflict",
    "merged",
    "waiting",
  ]);
  expect(h.integration.calls).toContain("api: merge 1: api test");
  expect(h.integration.calls).toContain("merge 2: web test");
});

test("finish waits for the checks of every changed repo, and names them", async () => {
  await approved();
  await merged();
  await merged("a/api");
  h.integration.head = 7;
  h.integration.heads.set("/home/dev/api", 8);
  h.integration.failing = ["api test"];
  const calls = h.integration.calls.length;
  let second = "";
  const runs = contexts.length;
  script.push(
    (a) => a.finish({ outcome: "Done" }),
    async (a) => {
      second = await a.finish({ outcome: "Done" }).then((r) => r.text, String);
    },
  );
  server.projects.message(project(), { text: "finish" }, "owner");
  await settled();
  expect(h.integration.calls.slice(calls)).toEqual([
    "check c7: web test",
    "api: check api8: api test",
  ]);
  expect(second).toContain("The project branch of a/api fails: api test");
  // Asked, both checks done, then one more run to wrap up.
  expect(contexts.length - runs).toBe(3);
});

test("checks that can't run in a repo end in an item that names it", async () => {
  await approved();
  await merged("a/api");
  h.integration.heads.set("/home/dev/api", 8);
  h.integration.checkProjectBranch = async () => {
    throw new Error("no space");
  };
  await run((a) => a.finish({ outcome: "Done" }));
  // The first time, only the coordinator hears of it; it asks again.
  script.push((a) => a.finish({ outcome: "Done" }));
  for (let i = 0; i < 8; i++) await poll();
  const item = server.inbox.open().find((i) => i.dedupeKey === `checks:${id}`);
  expect(item?.body).toContain("The checks of a/api could not run");
  expect(item?.body).toContain("no space");
  const failed = detail().events.filter((e) => e.data.error);
  expect(failed.map((e) => e.data)).toContainEqual(
    expect.objectContaining({
      repo: API,
      text: expect.stringContaining("The checks of a/api could not run"),
    }),
  );
});

test("a review covers one repo, and shows the changes of the others", async () => {
  await approved();
  await merged();
  const review: Turn = (a) =>
    a.startSession({ role: "review", title: "R", repo: "a/api" });
  expect(await refusal(review)).toContain("nothing to review");
  await merged("a/api");
  await run(review);
  const prompt = h.tasks.started.at(-1)?.prompt ?? "";
  expect(prompt).toContain(
    `The whole change: git --no-replace-objects -c core.commitGraph=false diff --no-relative --no-ext-diff --no-textconv --ignore-submodules=none --text api0 refs/heads/atelier/${id}/main`,
  );
  expect(prompt).toContain("- a/web: git -C '../repo' ");
  expect(prompt).toContain("Change nothing in the other repositories");
  expect(prompt).toContain("- api test");
  expect(prompt).not.toContain("web test");
});

test("a measured mission leaves the other repos alone", async () => {
  await approved();
  await merged("a/api");
  h.integration.measures.push(10);
  script.push(build());
  const measure = { command: "size", better: "lower" as const };
  const trigger = { kind: "after-run" as const, delayMinutes: 15 };
  server.projects.update(
    project(),
    { mission: { trigger, measure, maxAttempts: 2 } },
    "owner",
  );
  await settled();
  expect(h.tasks.started.at(-1)?.title).toBe("web");
  expect(await refusal(build("a/api"))).toContain("only covers the main repo");
});

test("a round removes its worktrees in the repo that owns them", async () => {
  await approved();
  script.push(async (a) => {
    await build("a/api")(a);
    await build()(a);
  });
  const trigger = { kind: "after-run" as const, delayMinutes: 15 };
  server.projects.update(
    project(),
    { mission: { trigger, maxAttempts: 2 } },
    "owner",
  );
  await settled();
  const [api, web] = h.tasks.started.slice(-2);
  await endTurn(api?.taskId);
  await endTurn(web?.taskId);
  await finish();
  expect(h.integration.calls.filter((c) => c.includes("remove"))).toEqual([
    "api: remove 1",
    "remove 2",
  ]);
});

test("a head that left its base needs its checks, without any merge there", async () => {
  await approved();
  await merged("a/api");
  h.integration.head = 9;
  h.integration.failing = ["web test"];
  await finish();
  expect(h.integration.calls).toContain("check c9: web test");
  expect(result()).toBeUndefined();
});

test("finish passes over a branch that is gone without work, and names one that moved outside the project", async () => {
  await approved();
  await merged();
  h.integration.lost.add("/home/dev/api");
  await finish();
  const body = () =>
    server.inbox.open().find((i) => i.kind === "result")?.body ?? "";
  expect(body()).toBe("Done");

  h.integration.lost.clear();
  server.projects.update(
    project(),
    { checks: { commands: ["web test"] } },
    "owner",
  );
  h.integration.heads.set("/home/dev/api", 8);
  await finish();
  expect(body()).toContain(
    "The mission's branch of a/api is at `api8`, but Atelier left it at `api0`",
  );
  expect(body()).not.toContain("a/web");
});

test("with another setup next to it a repo is checked again, by what failed before its last merge", async () => {
  const withSetup = (setup: string) => ({
    commands: ["web test"],
    others: [{ repo: API, setup, commands: [] }],
  });
  const patch = (setup: string) =>
    server.projects.update(project(), { checks: withSetup(setup) }, "owner");
  const checks = () => h.integration.calls.filter((c) => c.startsWith("check"));
  await approved(withSetup("one"));
  // A proposal that is replaced: its setup breaks the check.
  h.integration.failing = ["web test"];
  await run((a) => a.updateBrief({ proposedChecks: withSetup("bad") }));
  h.integration.failing = [];
  await run((a) => a.updateBrief({ proposedChecks: withSetup("one") }));
  await approve();
  await merged();
  // Too late for another baseline, however often the setup changes.
  for (const setup of ["two", "three"]) {
    patch(setup);
    await merged();
  }
  expect(checks()).toEqual(["check c0: web test", "check c0: web test"]);
  expect(h.integration.calls.at(-1)).toContain("fast-forward");
  expect(h.integration.calls).toContain("merge 3: web test");

  await finish();
  expect(checks()).toHaveLength(2);
  patch("four");
  await finish();
  expect(checks().slice(2)).toEqual(["check c3: web test"]);
  expect(result()?.checksPassed).toBe(true);
  // A failure counts for its setup only, too: this one changes meanwhile.
  patch("five");
  const { integration } = h;
  const works = integration.checkProjectBranch.bind(integration);
  integration.checkProjectBranch = async (repo, own) => {
    integration.checkProjectBranch = works;
    integration.failing = ["web test"];
    const failed = await works(repo, own);
    integration.failing = [];
    patch("six");
    return failed;
  };
  await finish();
  expect(checks().slice(3)).toEqual([
    "check c3: web test",
    "check c3: web test",
  ]);
});

test("a merge recorded by an older server goes on counting, and is no stray", async () => {
  h.sandboxes.others = [];
  await approved({ commands: ["web test"] });
  const calls = h.integration.calls.length;
  h.integration.merges.push({
    outcome: "merged",
    head: "c1",
    // It wrote none.
    onto: undefined as never,
    foreignTests: [],
  });
  await merged();
  await finish();
  await merged();
  await finish();
  const item = server.inbox.open().find((i) => i.kind === "result");
  expect(item?.body).toBe("Done");
  expect(h.integration.calls.slice(calls).join()).not.toContain("check");
});

test("a repo with no place next to the others doesn't keep finish waiting", async () => {
  h.sandboxes.others = [{ url: API, dir: "/home/dev/7" }];
  await approved();
  await merged();
  await merged("a/api");
  await finish();
  expect(result()?.checksPassed).toBe(true);
});

test("checks that passed before another repo's last merge run again, once", async () => {
  await approved();
  await merged();
  await merged("a/api");
  const calls = h.integration.calls.length;
  await finish();
  expect(result()?.checksPassed).toBe(true);
  await finish();
  expect(h.integration.calls.slice(calls)).toEqual(["check c1: web test"]);
});

test("a pass that finish asked for is taken again after a merge elsewhere", async () => {
  await approved();
  await merged();
  h.integration.head = 5;
  const calls = h.integration.calls.length;
  const end: Turn = (a) => a.finish({ outcome: "Done" });
  // No word from the person in between: the checks wake the second run.
  script.push(end, build("a/api"));
  server.projects.message(project(), { text: "finish" }, "owner");
  await settled();
  script.push(end, end);
  await endTurn();
  const checks = h.integration.calls.slice(calls);
  expect(checks.filter((c) => c.startsWith("check"))).toEqual([
    "check c5: web test",
    "check c5: web test",
  ]);
  expect(result()?.checksPassed).toBe(true);
});

test("checks that wait for another try hold back their own repo only", async () => {
  await approved();
  await run(async (a) => {
    for (const repo of ["a/api", undefined]) await build(repo)(a);
  });
  const [api, web] = h.tasks.started.slice(-2);
  const others = [{ repo: API, commands: ["api lint"] }];
  const checks = { commands: ["web test"], others };
  server.projects.update(project(), { checks }, "owner");
  const { integration } = h;
  const works = integration.checkProjectBranch.bind(integration);
  integration.checkProjectBranch = async (repo, own) => {
    if (repo.repoDir.endsWith("api")) throw new Error("no space");
    return works(repo, own);
  };
  await endTurn(api?.taskId);
  await endTurn(web?.taskId);
  const states = () => detail().sessions.map((s) => s.integration);
  expect(states()).toEqual([undefined, "waiting", "merged"]);

  // The same for the checks that `finish` asked for.
  integration.checkProjectBranch = works;
  await poll();
  expect(states()).toEqual([undefined, "merged", "merged"]);
  integration.heads.set("/home/dev/api", 8);
  integration.checkProjectBranch = async (repo, own) => {
    if (repo.repoDir.endsWith("api")) throw new Error("no space");
    return works(repo, own);
  };
  await run((a) => a.finish({ outcome: "Done" }));
  await merged();
  expect(states().at(-1)).toBe("merged");
});

test("work that isn't merged is told with its repo", async () => {
  await approved();
  await run(build("a/api"));
  const conflict = { outcome: "conflict" as const, files: ["a.ts"] };
  h.integration.merges.push(conflict, conflict, conflict);
  for (let i = 0; i < 3; i++) await endTurn();
  const given = detail().events.filter((e) => e.data.givenUp);
  expect(given.map((e) => e.data.repo)).toEqual([API]);
  await finish();
  const item = server.inbox.open().find((i) => i.kind === "result");
  expect(item?.body).toContain(
    "**Work left out:** a/api (a/api): conflicts with the mission's branch",
  );
});

test("a name that fits two repos is refused, and both show their URL", async () => {
  const fork = "https://gitlab.example/a/web";
  h.sandboxes.others = [{ url: fork, dir: "/home/dev/fork" }];
  await approved({ commands: [], others: [{ repo: fork, commands: [] }] });
  expect(contexts.at(-1)?.repos?.map((r) => r.name)).toEqual([WEB, fork]);
  expect(await refusal(build("a/web"))).toContain(`${WEB} or ${fork}`);
  await run(build(fork));
  expect(detail().sessions.at(-1)?.repoUrl).toBe(fork);
  expect(h.tasks.started.at(-1)?.prompt).toContain(`the repository ${fork}`);
});

describe("pull requests", () => {
  test("the project is done once all of them are merged", async () => {
    await approved();
    await merged();
    await merged("a/api");
    found = [WEB, API, DOCS];
    pulls = new Map([
      [WEB, pull(WEB, "merged")],
      [API, pull(API, "open")],
    ]);
    await finish();
    // Nothing was merged in the docs, so nobody looks there.
    expect(detail().pullRequests).toEqual([`${WEB}/pull/1`, `${API}/pull/1`]);
    expect(result()?.pullRequests?.map((p) => p.state)).toEqual([
      "merged",
      "open",
    ]);
    pulls.delete(API);
    await poll();
    expect(detail().status).toBe("waiting");
    expect(result()?.pullRequests).toHaveLength(2);
    pulls.set(API, pull(API, "merged"));
    await poll();
    expect(detail().status).toBe("done");
    expect(server.inbox.open()).toEqual([]);
  });

  test("the item for a lost branch goes when the project is done", async () => {
    await approved();
    await merged();
    found = [WEB];
    pulls = new Map([[WEB, pull(WEB, "open")]]);
    await finish();
    h.integration.lost.add("/home/dev/repo");
    script.push((a) => a.finish({ outcome: "Done" }).catch(() => {}));
    server.projects.message(project(), { text: "finish" }, "owner");
    await settled();
    const keys = () => server.inbox.open().map((i) => i.dedupeKey);
    expect(keys()).toContain(`lost:${id}`);
    pulls.set(WEB, pull(WEB, "merged"));
    await poll();
    expect(detail().status).toBe("done");
    expect(keys()).toEqual([]);
  });

  test("a repo with work and no pull request keeps the project open", async () => {
    await approved();
    await merged();
    await merged("a/api");
    found = [WEB];
    pulls = new Map([[WEB, pull(WEB, "merged")]]);
    await finish();
    looks = [];
    for (let i = 0; i < 4; i++) await poll();
    expect(result()?.missingPullRequests).toBeUndefined();
    for (let i = 0; i < 4; i++) await poll();
    expect(looks).toEqual(Array(5).fill(API));
    expect(detail().pullRequests).toEqual([`${WEB}/pull/1`]);
    expect(detail().status).toBe("waiting");
    expect(result()?.missingPullRequests).toEqual([API]);
    // Another turn has it looked for again.
    found = [WEB, API];
    pulls.set(API, pull(API, "open"));
    await finish();
    h.tasks.set(last(), { turnCount: 9 });
    await poll();
    expect(result()?.missingPullRequests).toBeUndefined();
    expect(detail().pullRequests).toHaveLength(2);
  });

  test.each(["before the project", "before more work"])(
    "one merged %s delivers nothing",
    async (when) => {
      await approved();
      await merged();
      await merged("a/api");
      let at = "2001-01-01T00:00:00Z";
      if (when === "before more work") {
        at = new Date().toISOString();
        await Bun.sleep(5);
        await merged("a/api");
      }
      found = [WEB, API];
      pulls = new Map([
        [WEB, pull(WEB, "merged")],
        [API, pull(API, "merged", at)],
      ]);
      await finish();
      for (let i = 0; i < 6; i++) await poll();
      expect(detail().status).toBe("waiting");
      expect(result()?.missingPullRequests).toEqual([API]);
    },
  );

  test("a solo project waits for the one of a repo it left on another branch", async () => {
    await launch("medium");
    h.integration.checkouts.set("/home/dev/api", {
      outcome: "ready",
      head: "moved",
      branch: "fix",
    });
    found = [WEB];
    pulls = new Map([[WEB, pull(WEB, "merged")]]);
    h.tasks.set(last(), {
      state: "idle",
      result: { branch: "work", capturedAt: "" },
    });
    await settled();
    expect(detail().pullRequests).toEqual([`${WEB}/pull/1`]);
    // Known after a restart as well, once the sandbox sleeps.
    h.sandboxes.isRunning = () => false;
    server = h.boot();
    for (let i = 0; i < 6; i++) await poll();
    expect(detail().status).toBe("waiting");
    expect(result()?.missingPullRequests).toEqual([API]);
  });

  test("a solo session's are found where it left the branch, and adoption says what stays out", async () => {
    await launch("medium");
    h.integration.checkouts.set("/home/dev/api", {
      outcome: "ready",
      head: "moved",
      branch: "fix",
    });
    found = [API, DOCS];
    pulls = new Map([[API, pull(API, "open")]]);
    script.push((a) => a.updateBrief({ brief: "Do" }));
    await endTurn();
    expect(detail().pullRequests).toEqual([`${API}/pull/1`]);
    await approve();
    expect(detail().pullRequests).toBeUndefined();
    expect(detail().events.find((e) => e.data.mode)?.data.text).toContain(
      "changed a/api as well",
    );
  });
});
