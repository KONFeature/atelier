/** A planned project: the person hears of it when it is done, for a big
 * decision, or when it can't go on. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ProjectsContainer } from "./container.ts";
import { buildContext } from "./coordinator/context.ts";
import type {
  CoordinatorActions,
  CoordinatorContext,
  RunCoordinator,
} from "./coordinator/contract.ts";
import { InboxStore } from "./inbox.store.ts";
import { brokenChecksId, projectItem } from "./items.ts";
import { ProjectStore } from "./project.store.ts";
import { createHarness, useProjectsDatabase } from "./projects.test-support.ts";
import { idleSends } from "./roster.ts";

type Turn = (actions: CoordinatorActions) => Promise<unknown>;

const OWNER = { ownerId: "owner", orgId: "org" };

let h: ReturnType<typeof createHarness>;
let server: ProjectsContainer;
let script: Turn[];
let contexts: CoordinatorContext[];
let refused: string[];

const coordinator: RunCoordinator = async (context, actions) => {
  contexts.push(context);
  await script
    .shift()?.(actions)
    .catch((err: Error) => refused.push(err.message));
  return { outcome: "stopped", costUsd: 0.01 };
};

beforeEach(() => {
  useProjectsDatabase();
  script = [];
  contexts = [];
  refused = [];
  h = createHarness({ coordinator });
  server = h.boot();
});

// Nothing is ever pushed or listed by accident.
afterEach(() => expect(script).toEqual([]));

const settled = () => server.supervisor.settled();

function project(id: string) {
  const found = server.projects.get(id);
  if (!found) throw new Error("no project");
  return found;
}

async function restart() {
  server = h.boot();
  await settled();
}

async function set(taskId: string, patch: Parameters<typeof h.tasks.set>[1]) {
  h.tasks.set(taskId, patch);
  await settled();
}

const endTurn = (taskId: string, lastReply = "Done.") =>
  set(taskId, { state: "idle", lastReply });

async function later(minutes: number, times = 1) {
  for (let i = 0; i < times; i++) {
    h.clock.now += minutes * 60_000;
    await server.supervisor.tick();
    await settled();
  }
}

async function say(id: string) {
  server.projects.message(project(id), { text: "go on" }, "owner");
  await settled();
}

const items = () => server.inbox.open();
const stalled = () => items().filter((i) => i.dedupeKey.startsWith("stalled:"));
const alerts = () =>
  contexts.filter((c) => c.events.at(-1)?.data.alert === true);
const texts = () => contexts.at(-1)?.events.map((e) => e.data.text) ?? [];

/** The person hears of it once, after the coordinator had another run. */
function expectStalledOnly() {
  expect(items()).toMatchObject([
    { title: expect.stringContaining("Nothing") },
  ]);
  expect(contexts.at(-1)?.events.at(-1)?.data.wrapUp).toBe(true);
  expect(h.pushes).toHaveLength(1);
}

/** Launched, with the first session at work. */
async function plan() {
  const { id } = server.projects.launch(
    { prompt: "Add billing", autonomy: "low", repoUrl: "https://x.test/a/b" },
    OWNER,
  );
  await settled();
  const explorer = h.tasks.started.at(-1)?.taskId ?? "";
  return { id, explorer };
}

const BUILDER_DIR = "/worktrees/1";

/** One build session at work, under an approved brief. */
async function building() {
  const { id, explorer } = await plan();
  script.push((a) =>
    a.updateBrief({
      brief: "# Bill",
      proposedChecks: { commands: ["bun test"] },
    }),
  );
  await endTurn(explorer);
  const review = items().find((i) => i.kind === "review");
  if (!review) throw new Error("no brief");
  server.inbox.answer(
    review,
    { revision: review.revision, answer: { kind: "approve" } },
    "owner",
  );
  await settled();
  h.integration.work.set(BUILDER_DIR, "w0");
  script.push((a) =>
    a.startSession({ role: "build", title: "B1", prompt: "Build" }),
  );
  await say(id);
  const builder = h.tasks.started.at(-1)?.taskId ?? "";
  h.pushes.length = 0;
  return { id, explorer, builder };
}

const send =
  (sessionId: string): Turn =>
  (a) =>
    a.messageSession({ sessionId, text: "Go on" });

const sent = () =>
  h.tasks.delivered.filter((m) => m.actor.kind === "coordinator").length;

/** Each turn is merged, and the next one asked for. */
async function turns(builder: string, work: (n: number) => string, n: number) {
  for (let i = 1; i <= n; i++) {
    script.push(send(builder));
    h.integration.work.set(BUILDER_DIR, work(i));
    await endTurn(builder);
  }
}

/** Nothing of it is ever merged: asked to commit, then given up. */
async function neverMerged(
  builder: string,
  work: (n: number) => string,
  n: number,
) {
  h.integration.builders.set(1, { outcome: "dirty", files: ["a.ts"] });
  for (let i = 1; i <= n; i++) {
    h.integration.work.set(BUILDER_DIR, work(i));
    script.push(send(builder));
    await endTurn(builder);
    // The second failure of a pair wakes it.
    if (script.length > 0) await endTurn(builder);
    if (refused.length > 0) return;
  }
}

test("60 runs while the work advances: no item, nothing refused", async () => {
  const { builder } = await building();
  const before = contexts.length;
  await turns(builder, (n) => `w${n}`, 30);
  await restart();
  await turns(builder, (n) => `x${n}`, 30);
  expect(contexts.length - before).toBe(60);
  expect(sent()).toBe(60);
  expect(refused).toEqual([]);
  expect(items()).toEqual([]);
  expect(h.pushes).toEqual([]);
});

test("a builder's turn that can't be read neither resets the count nor adds to it", async () => {
  const { id } = await building();
  const store = new ProjectStore();
  const actor = { kind: "agent", taskId: "b" } as const;
  const event = (kind: "message" | "session_ended", work?: string) =>
    store.addEvent(id, {
      kind,
      actor: kind === "message" ? { kind: "coordinator" } : actor,
      taskId: "b",
      data: { work },
    });
  store.addEvent(id, {
    kind: "session_started",
    actor,
    taskId: "b",
    data: { role: "build", work: "w" },
  });
  const before = idleSends(store, id).count;
  const after = (work?: string) => {
    event("message");
    event("session_ended", work);
    return idleSends(store, id).count - before;
  };
  expect(after("w")).toBe(1);
  expect(after()).toBe(1);
  expect(after("w")).toBe(2);
  expect(after("x")).toBe(-before);
  // Back to what it held is no progress, until something merges.
  expect(after("w")).toBe(1 - before);
  store.addEvent(id, {
    kind: "integration",
    actor: { kind: "supervisor" },
    data: { state: "merged" },
  });
  expect(after("x")).toBe(-before);
});

describe("a silent session", () => {
  test("the coordinator is woken after 15 minutes, then 45", async () => {
    const { builder } = await building();
    h.tasks.set(builder, { command: "bun test --watch" });
    await later(16);
    await later(1, 3);
    await restart();
    expect(alerts()).toHaveLength(1);
    const context = alerts()[0];
    if (!context) throw new Error("no alert");
    expect(buildContext(context).history.at(-1)).toMatch(
      /<agent_text event="\d+">\n\{"runningCommand":"bun test --watch"\}/,
    );
    await later(20);
    expect(alerts()).toHaveLength(1);
    await later(7);
    await restart();
    expect(alerts()).toHaveLength(2);
    await later(50);
    expect(alerts()).toHaveLength(2);
    await later(20);
    expect(alerts()).toHaveLength(3);
    // Silent is not stuck: nobody is told.
    expect(items()).toEqual([]);
    expect(h.pushes).toEqual([]);
  });

  test("one nobody acts on is the person's, once, until it speaks", async () => {
    const { builder } = await building();
    await later(60, 3);
    expect(items()).toEqual([]);
    await later(60);
    expect(items()).toMatchObject([
      { title: "Nothing is happening: B1", dedupeKey: `silence:${builder}` },
    ]);
    expect(h.pushes).toHaveLength(1);
    await restart();
    await later(60, 7 * 24);
    expect(items()).toHaveLength(1);
    expect(h.pushes).toHaveLength(1);
    // Its answer goes to the coordinator.
    const [item] = items();
    if (!item) throw new Error("no item");
    const text = { kind: "message" as const, text: "stop it" };
    server.inbox.answer(item, { revision: 1, answer: text }, "owner");
    await settled();
    expect(JSON.stringify(contexts.at(-1)?.events)).toContain("stop it");
    expect(sent()).toBe(0);
    await later(60);
    expect(items()).toEqual([]);
    expect(h.pushes).toHaveLength(1);
  });

  test("the item goes when the session ends", async () => {
    const { builder } = await building();
    await later(240);
    expect(items()).toHaveLength(1);
    await endTurn(builder);
    expect(items().filter((i) => i.dedupeKey.startsWith("silence:"))).toEqual(
      [],
    );
  });

  test("the next silence is told again", async () => {
    const { builder } = await building();
    await later(16);
    const lastActivityAt = new Date(h.clock.now).toISOString();
    await set(builder, { lastActivityAt });
    await later(16);
    expect(alerts()).toHaveLength(2);
  });
});

test("three failed merges wake it with the reason and tell nobody", async () => {
  const { builder } = await building();
  const conflict = { outcome: "conflict" as const, files: ["a.ts"] };
  h.integration.merges.push(conflict, conflict, conflict);
  await endTurn(builder);
  await endTurn(builder);
  await restart();
  const before = contexts.length;
  expect(items()).toEqual([]);
  await endTurn(builder);
  expect(contexts.length).toBeGreaterThan(before);
  expect(texts()).toContain('"B1" conflicts in: a.ts');
  // It did nothing, so the last net catches it.
  expectStalledOnly();
  await restart();
  expect(stalled()).toHaveLength(1);
});

/** Holds every read of a builder's work until called. */
function holdReads() {
  let release = () => {};
  const gate = new Promise<void>((done) => {
    release = done;
  });
  const read = h.integration.workHash.bind(h.integration);
  h.integration.workHash = async (repo) => {
    await gate;
    return read(repo);
  };
  return release;
}

describe("while a builder's work is read", () => {
  test("a pause of the sandbox still stops the project", async () => {
    const { id, builder } = await building();
    const release = holdReads();
    h.tasks.set(builder, { state: "idle", lastReply: "Done." });
    await Bun.sleep(5);
    server.projects.sandboxPaused(project(id).sandboxId ?? "", "owner");
    await Bun.sleep(5);
    release();
    await settled();
    expect(project(id).lifecycle).toBe("stopped");
    expect(h.integration.calls.join()).not.toContain("merge");
  });

  test("a delete doesn't wait for it", async () => {
    const { id, builder } = await building();
    holdReads();
    h.tasks.set(builder, { state: "idle", lastReply: "Done." });
    await Bun.sleep(5);
    await server.projects.delete(project(id), "owner");
    expect(server.projects.get(id)).toBeUndefined();
  }, 1_000);
});

test("a builder that ends during a read is told with its work", async () => {
  const { id, builder } = await building();
  script.push((a) =>
    a.startSession({ role: "build", title: "B2", prompt: "Build" }),
  );
  await say(id);
  const second = h.tasks.started.at(-1)?.taskId ?? "";
  h.integration.work.set("/worktrees/2", "w0");
  const release = holdReads();
  h.tasks.set(builder, { state: "idle", lastReply: "Done." });
  await Bun.sleep(5);
  h.tasks.set(second, { state: "idle", lastReply: "Done." });
  release();
  await settled();
  const ended = new ProjectStore()
    .eventsOf(id, { kinds: ["session_ended"] })
    .filter((e) => e.taskId === second);
  expect(ended.map((e) => e.data.work)).toEqual(["w0"]);
});

test("work given up stays in the result, though stopped since", async () => {
  const { id, builder } = await building();
  const conflict = { outcome: "conflict" as const, files: ["a.ts"] };
  h.integration.merges.push(conflict, conflict, conflict);
  await endTurn(builder);
  await endTurn(builder);
  await endTurn(builder);
  script.push(async (a) => {
    await a.messageSession({ sessionId: builder, text: "Again" });
  });
  await say(id);
  script.push((a) => a.stopSession({ sessionId: builder }));
  await say(id);
  script.push((a) => a.finish({ outcome: "ok" }));
  await say(id);
  expect(items().find((i) => i.kind === "result")?.body).toContain(
    "**Work left out:** B1: conflicts with the mission's branch",
  );
});

describe("checks that can't run", () => {
  const broken = async () =>
    ({ outcome: "environment", step: "setup", detail: "no bun" }) as never;
  const finish: Turn = (a) => a.finish({ outcome: "ok" });

  async function asked() {
    const { id, builder } = await building();
    await endTurn(builder);
    h.integration.head = 7;
    h.integration.checkProjectBranch = broken;
    script.push(finish);
    await say(id);
    h.pushes.length = 0;
    return { id };
  }

  test("go to the coordinator, then to the person", async () => {
    const { id } = await asked();
    // Its repair, then the checks again.
    script.push(finish);
    await later(5, 3);
    expect(texts()).toContain("The checks could not run. setup: no bun");
    await restart();
    await later(5, 5);
    expect(items()).toMatchObject([{ dedupeKey: `checks:${id}` }]);
    expect(h.pushes).toHaveLength(1);
  });

  test("the coordinator does nothing: nothing is happening", async () => {
    await asked();
    await later(5, 3);
    await restart();
    expectStalledOnly();
  });

  test("finish doesn't wait for an answer nobody was asked for", async () => {
    await asked();
    await later(5, 3);
    refused.length = 0;
    script.push(finish);
    await say(items()[0]?.projectId ?? "");
    expect(refused).toEqual([]);
    await later(5, 5);
  });
});

describe("the hard stop", () => {
  /** One message a run, each run woken by the turn the last one started. */
  async function loop(id: string, explorer: string, n: number) {
    for (let i = 0; i < n; i++) {
      script.push(send(explorer));
      if (h.tasks.snapshot(explorer)?.state === "running") {
        await endTurn(explorer);
      } else await say(id);
    }
  }

  test("refuses the 21st start or send with nothing moved", async () => {
    const { id, explorer } = await plan();
    await endTurn(explorer);
    await loop(id, explorer, 12);
    await restart();
    await loop(id, explorer, 8);
    expect(sent()).toBe(20);
    expect(refused).toEqual([]);
    script.push(async (a) => {
      await send(explorer)(a).catch((e) => refused.push(e.message));
      await a.startSession({ role: "explore", title: "E", prompt: "x" });
    });
    await endTurn(explorer);
    expect(sent()).toBe(20);
    expect(refused).toEqual(
      Array(2).fill(expect.stringContaining("ask_human, or call finish")),
    );
    const context = contexts.at(-1);
    if (!context) throw new Error("no run");
    expect(buildContext(context).state).toContain(
      "moved nothing: 20, which cost $0.00",
    );
    // It did nothing more: the last net.
    expect(stalled()).toHaveLength(1);
    // A word from the person starts the count over.
    script.push(send(explorer));
    await say(id);
    expect(sent()).toBe(21);
  });

  test("a new explorer's report counts as moved", async () => {
    const { id, explorer } = await plan();
    await endTurn(explorer);
    await loop(id, explorer, 19);
    script.push((a) =>
      a.startSession({ role: "explore", title: "E", prompt: "x" }),
    );
    await endTurn(explorer);
    const second = h.tasks.started.at(-1)?.taskId ?? "";
    script.push(send(explorer));
    await endTurn(second);
    for (let i = 0; i < 10; i++) {
      script.push(send(explorer));
      await endTurn(explorer);
    }
    expect(refused).toEqual([]);
    expect(sent()).toBe(30);
  });

  test("counts a builder that changes nothing", async () => {
    const { builder } = await building();
    // Its start is the first of the 20.
    await neverMerged(builder, () => "w0", 20);
    expect(refused[0]).toContain("moved nothing");
    expect(sent()).toBe(19);
  });

  test("counts work that changes but never merges", async () => {
    const { builder } = await building();
    await neverMerged(builder, (n) => `w${n}`, 30);
    expect(refused[0]).toContain("moved nothing");
    expect(sent()).toBeLessThan(25);
  });

  test("a merge ends that", async () => {
    const { builder } = await building();
    await neverMerged(builder, (n) => `w${n}`, 5);
    h.integration.builders.delete(1);
    await turns(builder, (n) => `x${n}`, 30);
    expect(refused).toEqual([]);
  });
});

test("items an earlier version left open are answered or close", async () => {
  const { id, explorer } = await plan();
  const store = new InboxStore();
  const old = (dedupeKey: string, itemId: string, title: string) =>
    store.put(
      projectItem(project(id), {
        id: itemId,
        kind: "failure",
        dedupeKey,
        title,
        body: "Old.",
      }),
    );
  old(`silence:${explorer}`, "old_silence", "Silent for 15 minutes: E");
  old(`runs:${id}`, "old_runs", "Still going: Add billing");
  const person = new ProjectStore().lastPersonSeq(id);
  old(`checks:${id}`, brokenChecksId(id, person), "The checks can't run: x");
  store.put({
    ...projectItem(project(id), {
      id: "old_merge",
      kind: "failure",
      dedupeKey: `failure:${explorer}`,
      title: "Not merged: E",
      body: "Old.",
    }),
    id: `itm_${explorer}_1_failure`,
    taskId: explorer,
  });
  server = h.boot();
  await endTurn(explorer);
  const titles = () => items().map((i) => i.title);
  expect(titles()).not.toContain("Silent for 15 minutes: E");
  expect(titles()).not.toContain("Still going: Add billing");
  // Nothing makes one any more, so nobody is left to answer it.
  expect(titles()).not.toContain("Not merged: E");
  // Answering one may close another: the next run has its own to say.
  for (let n = 0; n < 4; n++) {
    const item = items().find((i) => i.body === "Old.");
    if (!item) break;
    server.inbox.answer(
      item,
      { revision: item.revision, answer: { kind: "message", text: "ok" } },
      "owner",
    );
    await settled();
  }
  expect(items().filter((i) => i.body === "Old.")).toEqual([]);
});
