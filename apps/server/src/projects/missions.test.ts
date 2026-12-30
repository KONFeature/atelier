/** Missions from one round to the next, over the same fakes as
 * `coordinated.test.ts`. The coordinator follows a script. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  type InboxAnswer,
  PROJECT_LIMITS,
  type ProjectMission,
} from "@atelier/spec";
import { nextCron } from "../shared/lib/cron.ts";
import type { ProjectsContainer } from "./container.ts";
import type {
  CoordinatorActions,
  CoordinatorContext,
  CoordinatorRun,
} from "./coordinator/contract.ts";
import { ProjectStore } from "./project.store.ts";
import { createHarness, useProjectsDatabase } from "./projects.test-support.ts";
import type { PullRequestState } from "./pull-requests.ts";

const OWNER = { ownerId: "owner", orgId: "org" };
const PULL = "https://github.com/a/b/pull/1";
const CHECKS = { commands: ["bun test"] };
const MEASURE = { command: "bun bench", better: "lower" as const };
const MEASURED: ProjectMission = {
  trigger: { kind: "after-run", delayMinutes: 30 },
  measure: MEASURE,
  maxAttempts: 5,
};
const CHORE: ProjectMission = {
  trigger: { kind: "cron", expression: "0 * * * *" },
  maxAttempts: 5,
};

type Turn = (
  actions: CoordinatorActions,
  context: CoordinatorContext,
) => Promise<unknown>;

let h: ReturnType<typeof createHarness>;
let server: ProjectsContainer;
let script: Turn[];
let contexts: CoordinatorContext[];
let thrown: unknown[];
/** How the coordinator closes its runs. */
let said: string | undefined;
let pull: PullRequestState | undefined;
let id: string;
let explorer: string;

beforeEach(async () => {
  useProjectsDatabase();
  script = [];
  contexts = [];
  thrown = [];
  said = undefined;
  pull = undefined;
  h = createHarness({
    coordinator: async (context, actions): Promise<CoordinatorRun> => {
      contexts.push(context);
      try {
        await script.shift()?.(actions, context);
        return { outcome: "stopped", costUsd: 0.1, said };
      } catch (err) {
        thrown.push(err);
        return { outcome: "error", costUsd: null, error: String(err) };
      }
    },
    pullRequests: {
      find: async () => pull && { url: PULL, number: 1 },
      read: async () => pull && { ...pull },
    },
  });
  server = h.boot();
  // A brief a person approved, and nothing left to do.
  await propose();
  await decide({ kind: "approve" });
});

afterEach(() => expect(thrown).toEqual([]));

const settled = () => server.supervisor.settled();

/** A new project, whose first session explores. */
async function launch() {
  id = server.projects.launch(
    { prompt: "Speed it up", start: "plan", repoUrl: "https://github.com/a/b" },
    OWNER,
  ).id;
  await settled();
  explorer = lastTask();
}

/** A new project, whose brief waits for approval. */
async function propose() {
  await launch();
  script.push((a) =>
    a.updateBrief({ brief: "# Faster", proposedChecks: CHECKS }),
  );
  await endTurn(explorer);
}

async function decide(answer: InboxAnswer) {
  const item = items().find((i) => i.kind === "review");
  if (!item) throw new Error("no brief");
  server.inbox.answer(item, { revision: item.revision, answer }, "owner");
  await settled();
}

function project() {
  const found = server.projects.get(id);
  if (!found) throw new Error("no project");
  return found;
}

const detail = () => server.projects.detail(project());
const rounds = () => detail().rounds?.map((r) => [r.number, r.outcome]);
/** Sessions live in real time, so a clock moved ahead finds them silent. */
const items = () =>
  server.inbox
    .open({ projectId: id })
    .filter((i) => !i.dedupeKey.startsWith("silence:"));
const lastTask = () => h.tasks.started.at(-1)?.taskId ?? "";

async function setMission(mission: ProjectMission | null) {
  server.projects.update(project(), { mission }, "owner");
  await settled();
}

async function endTurn(taskId: string, lastReply = "Done.") {
  h.tasks.set(taskId, { state: "idle", lastReply });
  await settled();
}

async function later(minutes: number) {
  h.clock.now += minutes * 60_000;
  await server.supervisor.tick();
  await settled();
}

async function say(text = "go on", taskId?: string) {
  server.projects.message(project(), { text, taskId }, "owner");
  await settled();
}

const build =
  (title: string): Turn =>
  (a) =>
    a.startSession({ role: "build", title, prompt: "Try it" });

const refused = (action: Promise<unknown>) =>
  action.then(
    () => "not refused",
    (err) => String(err.message),
  );

/** A measured mission in its first round, whose builder works. */
async function firstRound(mission: Partial<ProjectMission> = {}) {
  h.integration.measures.push(100);
  script.push(build("Cache it"));
  await setMission({ ...MEASURED, ...mission });
  return lastTask();
}

const finish =
  (summary = "Done"): Turn =>
  (a) =>
    a.finish({ summary });

/** The next round, with what its measure prints. */
async function nextRound(title: string, value?: number) {
  script.push(build(title));
  await later(31);
  h.integration.measures.push(value);
  await endTurn(lastTask());
}

describe("set while the brief waits", () => {
  beforeEach(async () => {
    await propose();
    contexts = [];
  });

  test("nothing starts before the approval, then the baseline and round 1", async () => {
    h.integration.measures.push(100);
    await setMission(MEASURED);
    server = h.boot();
    await later(60);
    expect(h.integration.calls.join()).not.toContain("measure");
    expect(contexts).toEqual([]);
    expect(items()).toMatchObject([{ kind: "review" }]);
    expect(detail()).toMatchObject({ status: "waiting", rounds: [] });
    expect(detail().nextRunAt).toBeUndefined();

    // Checks changed meanwhile are approved with the brief.
    const checks = { commands: ["bun lint"] };
    server.projects.update(project(), { checks }, "owner");
    await settled();
    contexts = [];
    script.push(build("Cache it"));
    await decide({ kind: "approve" });
    expect(h.integration.calls).toContain("measure c0: bun bench");
    expect(contexts).toHaveLength(1);
    expect(contexts[0]?.events.at(-1)?.kind).toBe("trigger");
    expect(rounds()).toEqual([
      [0, "baseline"],
      [1, undefined],
    ]);
    h.integration.measures.push(90);
    await endTurn(lastTask());
    expect(h.integration.calls).toContain("merge 1: bun lint");
  });

  test("on a schedule, the approval waits for the next time", async () => {
    await setMission(CHORE);
    await later(90);
    expect(detail().nextRunAt).toBeUndefined();
    await decide({ kind: "approve", note: "Keep the log" });
    expect(contexts).toEqual([]);
    expect(items()).toEqual([]);
    expect(detail().status).toBe("scheduled");
    script.push(finish());
    h.clock.now = Date.parse(detail().nextRunAt ?? "");
    await later(0);
    expect(rounds()).toEqual([[1, "done"]]);
    // The first round hears of what the person said with it.
    const approval = contexts[0]?.events.find((e) => e.kind === "approved");
    expect(approval?.data.answer).toMatchObject({ note: "Keep the log" });
    expect(approval?.seq).toBeGreaterThan(contexts[0]?.cursor ?? 0);
  });

  test("a brief sent back keeps it", async () => {
    await setMission(MEASURED);
    script.push(async (a) => {
      await a.updateBrief({ brief: "# Even faster" });
    });
    await decide({
      kind: "revise",
      comments: [{ quote: "", text: "Say how much" }],
    });
    expect(contexts).toHaveLength(1);
    expect(contexts[0]).toMatchObject({
      approved: false,
      mission: { over: false },
    });
    h.integration.measures.push(100);
    script.push(build("Cache it"));
    await decide({ kind: "approve" });
    expect(rounds()).toHaveLength(2);
  });

  test("set during a run, it doesn't hold back the brief a person asked for", async () => {
    script.push(async (a) => {
      server.projects.update(project(), { mission: MEASURED }, "owner");
      await a.updateBrief({ brief: "# Smaller" });
    });
    await say("Make it smaller instead");
    expect(project().brief).toBe("# Smaller");
    expect(items()).toMatchObject([{ kind: "review" }]);
  });

  test("changed or removed first, the approval follows that", async () => {
    await setMission(MEASURED);
    await setMission(CHORE);
    expect(detail().mission).toEqual(CHORE);
    await setMission(null);
    script.push(build("All of it"));
    await decide({ kind: "approve" });
    expect(contexts.at(-1)?.events.at(-1)?.kind).toBe("approved");
    expect(h.tasks.started.at(-1)?.title).toBe("All of it");
    expect(rounds()).toBeUndefined();
  });

  test("removed before the first round, the approval wakes the coordinator", async () => {
    await setMission(CHORE);
    await decide({ kind: "approve" });
    expect(contexts).toEqual([]);
    script.push(build("All of it"));
    await setMission(null);
    expect(h.tasks.started.at(-1)?.title).toBe("All of it");
  });
});

describe("the pull request at the end", () => {
  test("a missed target ends in one all the same", async () => {
    const measure = { ...MEASURE, target: 50 };
    const builder = await firstRound({ maxAttempts: 1, measure });
    h.integration.measures.push(80);
    script.push((a) => a.startSession({ role: "review", title: "Review" }));
    await endTurn(builder);
    expect(contexts.at(-1)?.mission).toMatchObject({
      over: true,
      best: 80,
      rounds: [{ number: 0, value: 100 }, { outcome: "kept" }],
    });
    script.push((a) =>
      a.messageSession({ sessionId: explorer, text: "Open it: 100 to 80" }),
    );
    await endTurn(lastTask(), "No findings.");
    pull = {
      url: PULL,
      number: 1,
      state: "open",
      checks: "passing",
      mergedAt: null,
    };
    script.push(finish("100 to 80, target 50 not reached"));
    await endTurn(explorer);
    expect(items()).toMatchObject([
      {
        kind: "result",
        body: "100 to 80, target 50 not reached",
        details: { headSha: "c1", pullRequests: [{ number: 1 }] },
      },
    ]);
  });

  test("with nothing kept, it finishes without a review", async () => {
    const builder = await firstRound({ maxAttempts: 1 });
    h.integration.measures.push(200);
    // The first call asks for the checks on the branch.
    script.push(finish("Nothing kept"), finish("Nothing kept"));
    await endTurn(builder);
    expect(items()).toMatchObject([{ kind: "result", body: "Nothing kept" }]);
    expect(h.tasks.started.some((t) => t.role === "review")).toBe(false);
  });

  async function setBudget(budgetUsd: number) {
    server.projects.update(project(), { budgetUsd }, "owner");
    await settled();
  }

  test("80% of the budget ends the rounds, and the rest can be spent", async () => {
    await setBudget(10);
    const builder = await firstRound();
    h.tasks.set(builder, { costUsd: 7 });
    h.integration.measures.push(80);
    await endTurn(builder);
    expect(detail().status).toBe("scheduled");
    script.push(build("Again"));
    await later(31);
    h.tasks.set(lastTask(), { costUsd: 1 });
    h.integration.measures.push(70);
    script.push((a) => a.startSession({ role: "review", title: "Review" }));
    await endTurn(lastTask());
    expect(contexts.at(-1)?.events.at(-1)?.data.text).toContain(
      "80% of the budget is spent",
    );
    expect(rounds()).toHaveLength(3);
    expect(detail()).toMatchObject({ status: "running", phase: "review" });
    h.tasks.set(lastTask(), { costUsd: 1 });
    script.push(finish("100 to 70"));
    await endTurn(lastTask());
    expect(items()).toMatchObject([{ kind: "result", body: "100 to 70" }]);
    // More money alone starts nothing: the mission is saved again for that.
    await setBudget(100);
    expect(detail()).toMatchObject({ missionOver: true });
    await setMission(MEASURED);
    expect(detail().missionOver).toBeUndefined();
    expect(detail().nextRunAt).toBeDefined();
  });

  test("past the whole budget the person is asked, then it wraps up", async () => {
    await setBudget(10);
    const builder = await firstRound();
    h.integration.measures.push(80);
    h.tasks.set(builder, { costUsd: 11 });
    await endTurn(builder);
    expect(items()).toMatchObject([{ dedupeKey: `budget:${id}` }]);
    expect(contexts.at(-1)?.mission?.over).toBe(false);
    await setBudget(12);
    expect(contexts.at(-1)?.mission).toMatchObject({ over: true, best: 80 });
  });

  test("an unknown cost, or no measure, ends nothing", async () => {
    await setBudget(10);
    new ProjectStore().update(id, { coordinatorCostUsd: 0 });
    await firstRound();
    expect(detail().costUsd).toBeCloseTo(0.1);
    expect(rounds()).toHaveLength(2);
    await propose();
    await setBudget(10);
    h.tasks.set(explorer, { costUsd: 9 });
    await decide({ kind: "approve" });
    await setMission(CHORE);
    expect(detail().status).toBe("scheduled");
  });
});

describe("with a measure", () => {
  test("better work is kept, equal, worse and unmeasured work is dropped", async () => {
    const builder = await firstRound();
    expect(h.integration.calls).toContain("measure c0: bun bench");
    expect(detail()).toMatchObject({
      status: "running",
      rounds: [
        { number: 0, outcome: "baseline", value: 100 },
        { number: 1, startedAt: expect.any(String) },
      ],
    });
    expect(detail().nextRunAt).toBeUndefined();
    const runs = contexts.length;

    h.integration.measures.push(80.5);
    await endTurn(builder);
    expect(h.integration.head).toBe(1);
    expect(detail()).toMatchObject({
      status: "scheduled",
      nextRunAt: new Date(h.clock.now + 30 * 60_000).toISOString(),
    });
    // The outcome is code's business: no run was spent on it.
    expect(contexts).toHaveLength(runs);
    expect(items()).toEqual([]);
    expect(h.integration.calls).toContain("remove 1");

    await nextRound("Same", 80.5);
    await nextRound("Slower", 90);
    await nextRound("Broken");
    expect(h.integration.head).toBe(1);
    expect(h.tasks.delivered).toEqual([]);
    expect(detail().rounds?.slice(1)).toMatchObject([
      { title: "Cache it", outcome: "kept", value: 80.5 },
      { outcome: "dropped", value: 80.5, reason: "It is not better" },
      { outcome: "dropped", value: 90, reason: "It is not better" },
      { outcome: "dropped", reason: "The measure printed no number" },
    ]);
    // Each round starts from kept work only.
    expect(h.integration.calls).toContain("restore c1");
    expect(
      h.integration.calls.filter((call) => call.startsWith("prepare")),
    ).toEqual([
      expect.stringMatching(/ from c0$/),
      ...Array(3).fill(expect.stringMatching(/ from c1$/)),
    ]);
    expect(contexts.at(-1)?.mission).toMatchObject({
      round: 4,
      best: 80.5,
      rounds: [{ number: 0 }, {}, {}, {}, { number: 4 }],
    });
  });

  test("a baseline without a number starts nothing, until the mission is set again", async () => {
    await setMission(MEASURED);
    const [item, ...others] = items();
    expect(others).toEqual([]);
    expect(item).toMatchObject({ kind: "failure" });
    expect(item?.body).toContain("no idea");
    expect(item?.body).toContain("bun bench");
    await later(60);
    expect(rounds()).toEqual([[0, "baseline"]]);
    expect(items()).toHaveLength(1);
    // A word isn't enough, and doesn't end in silence.
    await say();
    if (item) server.inbox.dismiss(item, "owner");
    await settled();
    expect(detail().status).toBe("stopped");

    await firstRound();
    expect(rounds()).toEqual([
      [0, "baseline"],
      [1, undefined],
    ]);
    expect(items()).toEqual([]);
  });

  test("the target ends it: a review, a pull request, a result", async () => {
    const builder = await firstRound({ measure: { ...MEASURE, target: 50 } });
    h.integration.measures.push(50);
    const messages: string[] = [];
    script.push(async (a, { mission }) => {
      expect(mission).toMatchObject({ over: true, best: 50 });
      messages.push(
        await refused(
          a.startSession({ role: "build", title: "B", prompt: "x" }),
        ),
      );
      await a.startSession({ role: "review", title: "Review" });
    });
    await endTurn(builder);
    expect(messages).toEqual([expect.stringContaining("only measured work")]);
    expect(h.tasks.started.at(-1)?.role).toBe("review");
    expect(detail()).toMatchObject({ status: "running", phase: "review" });

    script.push((a) => a.finish({ summary: "Twice as fast" }));
    await endTurn(lastTask());
    expect(items()).toMatchObject([
      { kind: "result", body: "Twice as fast", details: { headSha: "c1" } },
    ]);
    await later(120);
    expect(rounds()).toHaveLength(2);

    // Then it is a project like any other, which may build again.
    script.push(build("Fix"));
    await say();
    expect(h.tasks.started.at(-1)?.title).toBe("Fix");
    await endTurn(lastTask());
    expect(h.integration.head).toBe(2);

    // More rounds start from a new measure of what landed since.
    h.integration.measures.push(60);
    script.push(build("More"));
    await setMission({ ...MEASURED, measure: { ...MEASURE, target: 10 } });
    await later(31);
    expect(h.integration.calls).toContain("measure c2: bun bench");
    expect(rounds()).toEqual([
      [0, "baseline"],
      [1, "kept"],
      [2, undefined],
    ]);
  });

  test("the last round ends it, and an unfinished end is told after one more run", async () => {
    const builder = await firstRound({ maxAttempts: 1 });
    h.integration.measures.push(200);
    const runs = contexts.length;
    await endTurn(builder);
    expect(contexts).toHaveLength(runs + 2);
    expect(contexts.at(-1)?.mission?.over).toBe(true);
    expect(contexts.at(-1)?.events.at(-1)?.data.text).toContain("call finish");
    expect(items()).toMatchObject([{ dedupeKey: `stalled:${id}` }]);
    expect(detail().status).toBe("waiting");
    expect(detail().nextRunAt).toBeUndefined();
    server = h.boot();
    await later(10);
    expect(contexts).toHaveLength(runs + 2);
  });

  test("a run that forgets finish gets another one to call it", async () => {
    const builder = await firstRound({ maxAttempts: 1 });
    h.integration.measures.push(80);
    script.push(async () => {}, finish("Faster"));
    await endTurn(builder);
    expect(items()).toMatchObject([{ kind: "result", body: "Faster" }]);
  });

  /** The mission is over, and nothing went on from there. */
  async function ended() {
    const builder = await firstRound({ maxAttempts: 1 });
    h.integration.measures.push(80);
    await endTurn(builder);
    return builder;
  }

  const answer = (text: string) => {
    const [item] = items();
    if (!item) throw new Error("no item");
    server.inbox.answer(
      item,
      { revision: item.revision, answer: { kind: "message", text } },
      "owner",
    );
    return settled();
  };

  test.each([
    ["a message", () => say("Fix the bug")],
    ["an answer", () => answer("Fix the bug")],
    [
      "a message to a session",
      async () => {
        await say("Fix the bug", explorer);
        await endTurn(explorer);
      },
    ],
  ])(
    "what the person asks for after the end is built: %s",
    async (_, speak) => {
      const builder = await ended();
      const messages: string[] = [];
      script.push(async (a) => {
        messages.push(
          await refused(a.messageSession({ sessionId: builder, text: "Fix" })),
        );
        await build("Fix")(a, contexts[0] as CoordinatorContext);
      });
      await speak();
      expect(contexts.at(-1)?.mission).toBeUndefined();
      expect(messages).toEqual([
        expect.stringContaining("round of this session is over"),
      ]);
      expect(h.tasks.started.at(-1)?.title).toBe("Fix");
      script.push(finish("Fixed"));
      await endTurn(lastTask());
      // Merged on top of the kept work, without a measure.
      expect(items()).toMatchObject([
        { kind: "result", body: "Fixed", details: { headSha: "c2" } },
      ]);

      h.integration.measures.push(85);
      await setMission(MEASURED);
      expect(h.integration.calls).toContain("measure c2: bun bench");
      expect(detail().rounds?.[0]).toMatchObject({ number: 0, value: 85 });
    },
  );

  test("a fix built after the end, then no finish: one more run, one result", async () => {
    await ended();
    script.push(build("Fix"));
    await say("Fix the bug");
    script.push((a) =>
      a.messageSession({ sessionId: explorer, text: "Push it" }),
    );
    await endTurn(lastTask());
    expect(h.integration.head).toBe(2);
    const runs = contexts.length;
    said = "The fix is merged and pushed.";
    script.push(async () => {}, finish("Faster, and fixed"));
    await endTurn(explorer);
    expect(contexts).toHaveLength(runs + 2);
    expect(items()).toMatchObject([
      { kind: "result", body: "Faster, and fixed", details: { headSha: "c2" } },
    ]);
    // To remove the mission asks for nothing.
    await setMission(null);
    await later(10);
    expect(contexts).toHaveLength(runs + 2);
    expect(items()).toHaveLength(1);
  });

  test("its own finish doesn't let the coordinator build", async () => {
    await ended();
    let message = "";
    script.push(finish("Faster"), async (a) => {
      message = await refused(
        a.startSession({ role: "build", title: "More", prompt: "x" }),
      );
    });
    // By code, so that nobody has spoken.
    for (const turnCount of [2, 3]) {
      h.tasks.set(explorer, { turnCount });
      await settled();
    }
    expect(message).toContain("The mission is over");
  });

  test("a result from before the end of the mission hides nothing", async () => {
    const builder = await firstRound({ maxAttempts: 1 });
    h.integration.measures.push(80);
    script.push(finish("Faster"));
    await endTurn(builder);
    const runs = contexts.length;
    h.integration.measures.push(80);
    await setMission({ ...MEASURED, measure: { ...MEASURE, target: 90 } });
    expect(contexts).toHaveLength(runs + 2);
    expect(items().map((i) => i.dedupeKey)).toEqual(
      expect.arrayContaining([`result:${id}`, `stalled:${id}`]),
    );
  });

  test("a brief approved after the end is built, a dismissal opens nothing", async () => {
    await ended();
    script.push((a) => a.askHuman({ question: "Fix the bug?" }));
    // By code, so that nobody has spoken yet.
    h.tasks.set(explorer, { turnCount: 2 });
    await settled();
    const [question] = items();
    expect(question).toMatchObject({ kind: "review" });
    const messages: string[] = [];
    script.push(async (a) => {
      messages.push(
        await refused(
          a.startSession({ role: "build", title: "B", prompt: "x" }),
        ),
      );
      await a.updateBrief({ brief: "# Fix" });
    });
    if (question) server.inbox.dismiss(question, "owner");
    await settled();
    expect(messages).toEqual([expect.stringContaining("only measured work")]);
    const [brief] = items();
    if (!brief) throw new Error("no brief");
    script.push(build("Fix"));
    server.inbox.answer(
      brief,
      { revision: brief.revision, answer: { kind: "approve" } },
      "owner",
    );
    await settled();
    expect(h.tasks.started.at(-1)?.title).toBe("Fix");
  });

  test("one build session a round, no review, no finish", async () => {
    const builder = await firstRound();
    const messages: string[] = [];
    const attack: Turn = async (a) => {
      const start = { title: "B", prompt: "x" };
      for (const action of [
        a.startSession({ role: "build", ...start }),
        a.startSession({ role: "review", ...start }),
        a.finish({ summary: "x" }),
        a.messageSession({ sessionId: builder, text: "more" }),
      ]) {
        messages.push(await refused(action));
      }
    };
    script.push(attack);
    await say();
    expect(messages).toEqual([
      expect.stringContaining("one build session"),
      expect.stringContaining("end of the mission"),
      expect.stringContaining("ends by itself"),
      "not refused",
    ]);
    // Nor between two rounds, where the old builder is closed to all.
    h.integration.measures.push(200);
    await endTurn(builder);
    messages.length = 0;
    script.push(attack);
    await say();
    expect(messages).toEqual([
      expect.stringContaining("works in rounds"),
      expect.stringContaining("works in rounds"),
      expect.stringContaining("no round is running"),
      expect.stringContaining("round of this session is over"),
    ]);
    expect(() =>
      server.projects.message(
        project(),
        { text: "x", taskId: builder },
        "owner",
      ),
    ).toThrow("round of this session is over");
    expect(detail().status).toBe("scheduled");
    expect(h.tasks.started).toHaveLength(2);
  });

  test("commits nobody measured are taken off before the end, once", async () => {
    const builder = await firstRound({ maxAttempts: 1 });
    h.integration.measures.push(80);
    script.push((a) =>
      a.startSession({ role: "explore", title: "PR", prompt: "Push it" }),
    );
    await endTurn(builder);
    const pusher = lastTask();
    h.integration.head++;
    const messages: string[] = [];
    script.push(async (a) => {
      messages.push(await refused(a.finish({ summary: "Faster" })));
      await a.messageSession({ sessionId: pusher, text: "Push it again" });
    });
    await endTurn(pusher);
    expect(messages).toEqual([expect.stringContaining("--force-with-lease")]);
    expect(items()).toEqual([]);
    script.push(finish("Faster"));
    await endTurn(pusher);
    expect(items()).toMatchObject([
      { kind: "result", body: "Faster", details: { headSha: "c1" } },
    ]);
  });

  test("a branch that moves right after it was put back isn't accepted", async () => {
    const builder = await firstRound({ maxAttempts: 1 });
    h.integration.measures.push(80);
    const messages: string[] = [];
    const restore = h.integration.restore.bind(h.integration);
    script.push(async (a) => {
      h.integration.restore = async (...args) => {
        const restored = await restore(...args);
        h.integration.head = 2;
        return restored;
      };
      messages.push(await refused(a.finish({ summary: "Faster" })));
    });
    await endTurn(builder);
    expect(messages).toEqual([expect.stringContaining("up to c2")]);
    expect(items().filter((i) => i.kind === "result")).toEqual([]);
  });

  test("commits taken off before the review are told to the coordinator", async () => {
    const builder = await firstRound({ maxAttempts: 1 });
    h.integration.measures.push(80);
    script.push((a) =>
      a.startSession({ role: "explore", title: "PR", prompt: "Push it" }),
    );
    await endTurn(builder);
    h.integration.head++;
    script.push((a) =>
      a.startSession({ role: "review", title: "Review", prompt: "" }),
    );
    await endTurn(lastTask());
    await endTurn(lastTask(), "No findings.");
    const told = contexts
      .at(-1)
      ?.events.filter((e) => e.data.state === "restored");
    expect(told).toMatchObject([
      { data: { moved: "c2", text: expect.stringContaining("up to c2") } },
    ]);
  });

  test("one explorer a round, and ten runs, then the person is asked", async () => {
    const explore = { role: "explore" as const, title: "E", prompt: "x" };
    const messages: string[] = [];
    h.integration.measures.push(100);
    script.push(async (a) => {
      await a.startSession(explore);
      messages.push(await refused(a.startSession(explore)));
    });
    const before = contexts.length;
    await setMission(MEASURED);
    expect(messages).toEqual([expect.stringContaining("one explore session")]);
    const scout = lastTask();
    for (let i = 1; i <= 10; i++) {
      expect(items()).toEqual([]);
      script.push((a) => a.messageSession({ sessionId: scout, text: "more" }));
      await endTurn(scout);
    }
    expect(contexts).toHaveLength(before + 10);
    expect(items()).toMatchObject([{ dedupeKey: `runs:${id}` }]);
    expect(items()[0]?.body).toContain("ran 10 times");
    expect(rounds()?.at(-1)).toEqual([1, undefined]);
  });

  test("work asked for during the baseline is merged, then measured", async () => {
    script.push(build("Before"));
    await say();
    const old = lastTask();
    await endTurn(old);
    let release = (_value: number) => {};
    h.integration.measures.push(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    server.projects.update(project(), { mission: MEASURED }, "owner");
    await Bun.sleep(5);
    server.projects.message(project(), { text: "X", taskId: old }, "owner");
    await Bun.sleep(5);
    release(100);
    await settled();
    expect(rounds()).toEqual([]);
    h.integration.measures.push(90);
    await endTurn(old);
    expect(h.integration.head).toBe(2);
    expect(h.integration.calls).toContain("measure c2: bun bench");
    expect(detail().rounds?.[0]).toMatchObject({ number: 0, value: 90 });
  });

  test("a session that can't start holds the next round, and is told", async () => {
    await brokenSetup();
    // Said before it failed for good, so not about that.
    await say();
    for (let i = 0; i < 4; i++) await later(2);
    expect(rounds()?.at(-1)).toEqual([1, "dropped"]);
    const [item, ...others] = items();
    expect(others).toEqual([]);
    expect(item).toMatchObject({ kind: "failure" });
    expect(item?.body).toContain("setup: registry down");
    await later(31);
    await later(31);
    expect(rounds()).toHaveLength(2);
    h.integration.prepare = undefined;
    if (!item) throw new Error("no item");
    server.inbox.answer(
      item,
      { revision: item.revision, answer: { kind: "message", text: "Fixed" } },
      "owner",
    );
    await settled();
    script.push(build("Again"));
    await later(31);
    expect(rounds()?.at(-1)).toEqual([2, undefined]);
    expect(h.tasks.started.at(-1)?.title).toBe("Again");
  });

  /** The build session of the first round can't start. */
  async function brokenSetup() {
    h.integration.prepare = async () => ({
      outcome: "environment",
      step: "setup",
      detail: "registry down",
    });
    await firstRound();
  }

  test("a person who answered about it isn't asked again", async () => {
    await brokenSetup();
    script.push((a) => a.askHuman({ question: "Is the registry down?" }));
    for (let i = 0; i < 4; i++) await later(2);
    expect(items()).toMatchObject([{ kind: "review" }]);
    expect(rounds()?.at(-1)).toEqual([1, undefined]);
    h.integration.prepare = undefined;
    await answer("Fixed, go on");
    expect(rounds()?.at(-1)).toEqual([1, "dropped"]);
    expect(items()).toEqual([]);
    script.push(build("Again"));
    await later(31);
    expect(h.tasks.started.at(-1)?.title).toBe("Again");
  });

  test("a mission set again or removed closes what held its rounds", async () => {
    await brokenSetup();
    for (let i = 0; i < 4; i++) await later(2);
    const held = () => items().some((i) => i.dedupeKey === `round:${id}`);
    expect(held()).toBe(true);
    h.integration.prepare = undefined;
    script.push(build("Again"));
    await setMission(MEASURED);
    await later(31);
    expect(held()).toBe(false);
    expect(h.tasks.started.at(-1)?.title).toBe("Again");

    h.integration.measures.push(200);
    await endTurn(lastTask());
    await brokenSetup();
    await later(31);
    for (let i = 0; i < 4; i++) await later(2);
    expect(held()).toBe(true);
    await setMission(null);
    expect(held()).toBe(false);
  });

  test("a third failed check drops the round and asks nobody", async () => {
    const builder = await firstRound();
    const failed = {
      outcome: "check_failed" as const,
      command: "bun test",
      exitCode: 1,
      output: "no",
    };
    h.integration.merges.push(failed, failed, failed);
    for (let i = 0; i < 3; i++) await endTurn(builder);
    expect(h.tasks.delivered).toHaveLength(2);
    expect(items()).toEqual([]);
    expect(detail().rounds?.at(-1)).toMatchObject({
      outcome: "dropped",
      reason: "A check failed",
    });
  });

  test("a round nobody builds in, or whose session dies, is dropped", async () => {
    h.integration.measures.push(100);
    await setMission(MEASURED);
    expect(detail().rounds?.at(-1)?.reason).toBe(
      "No build session was started",
    );
    script.push(build("Dies"));
    await later(31);
    h.tasks.set(lastTask(), { state: "failed", lastError: "boom" });
    await settled();
    expect(detail().rounds?.at(-1)).toMatchObject({
      title: "Dies",
      outcome: "dropped",
      reason: "Its session ended before its work was merged",
    });
    script.push(build("Empty"));
    await later(31);
    h.integration.builders.set(2, { outcome: "no_commits", head: "c0" });
    await endTurn(lastTask());
    await endTurn(lastTask());
    expect(detail().rounds?.at(-1)?.reason).toBe("There was nothing to merge");
    expect(items()).toEqual([]);
    expect(detail().status).toBe("scheduled");
  });

  test("a mission removed or changed in a round applies after it", async () => {
    const builder = await firstRound();
    await setMission(null);
    h.integration.measures.push(200);
    await endTurn(builder);
    // Not merged unmeasured.
    expect(h.integration.head).toBe(0);
    expect(rounds()?.at(-1)).toEqual([1, "dropped"]);
    expect(detail().nextRunAt).toBeUndefined();
    expect(items()).toMatchObject([{ dedupeKey: `stalled:${id}` }]);

    const second = await firstRound();
    await setMission(CHORE);
    h.integration.measures.push(200);
    await endTurn(second);
    expect(h.integration.head).toBe(0);
    expect(detail()).toMatchObject({ status: "scheduled", rounds: [] });
  });

  test("the baseline waits for work under way", async () => {
    script.push(build("Before"));
    await say();
    h.integration.measures.push(100);
    await setMission(MEASURED);
    expect(rounds()).toEqual([]);
    await endTurn(lastTask());
    expect(h.integration.calls).toContain("measure c1: bun bench");
    expect(rounds()?.[0]).toEqual([0, "baseline"]);
  });

  function useSessions(count: number) {
    const store = new ProjectStore();
    for (let i = 0; i < count; i++) {
      store.addEvent(id, {
        kind: "message",
        actor: { kind: "coordinator" },
        taskId: `tsk_${i}`,
        data: { role: "explore", title: "E", text: "x" },
        key: `session:tsk_${i}`,
      });
      store.addEvent(id, {
        kind: "session_ended",
        actor: { kind: "coordinator" },
        taskId: `tsk_${i}`,
        data: { state: "cancelled" },
        key: `ended:tsk_${i}:0`,
      });
    }
  }

  test("its rounds end before the sessions of the project run out", async () => {
    useSessions(PROJECT_LIMITS.sessions - 2);
    await setMission(MEASURED);
    expect(rounds()).toEqual([]);
    expect(contexts.at(-1)?.mission?.over).toBe(true);
  });

  test("the last session is kept for the review", async () => {
    // With the first explorer and the builder, one is left.
    useSessions(PROJECT_LIMITS.sessions - 3);
    const builder = await firstRound({ maxAttempts: 1 });
    const explore = { role: "explore" as const, title: "E", prompt: "x" };
    const messages: string[] = [];
    script.push(async (a) => {
      messages.push(await refused(a.startSession(explore)));
    });
    await say();
    h.integration.measures.push(80);
    script.push(async (a) => {
      messages.push(await refused(a.startSession(explore)));
      await a.startSession({ role: "review", title: "Review" });
    });
    await endTurn(builder);
    expect(messages).toEqual(
      Array(2).fill(expect.stringContaining("kept for the review")),
    );
    expect(h.tasks.started.at(-1)?.role).toBe("review");
  });
});

describe("restarts", () => {
  test("in a round: it goes on, once", async () => {
    const builder = await firstRound();
    server = h.boot();
    await settled();
    await later(1);
    expect(rounds()).toHaveLength(2);
    expect(h.tasks.started).toHaveLength(2);
    h.integration.measures.push(90);
    await endTurn(builder);
    expect(rounds()?.at(-1)).toEqual([1, "kept"]);
  });

  test("in a measure: it runs again, against the same number", async () => {
    h.integration.measures.push(() => new Promise(() => {}));
    server.projects.update(project(), { mission: MEASURED }, "owner");
    await Bun.sleep(5);
    expect(detail().status).toBe("running");
    h.integration.measures.push(100);
    script.push(build("Cache it"));
    server = h.boot();
    await settled();
    expect(rounds()).toHaveLength(2);

    h.integration.measures.push(() => new Promise(() => {}));
    h.tasks.set(lastTask(), { state: "idle" });
    await Bun.sleep(5);
    h.integration.measures.push(90);
    server = h.boot();
    await settled();
    expect(detail().rounds?.at(-1)).toMatchObject({
      outcome: "kept",
      value: 90,
    });
  });

  test("a time missed while the server was down is skipped", async () => {
    await setMission(CHORE);
    const missed = detail().nextRunAt ?? "";
    expect(missed).toBe(nextCron("0 * * * *", new Date(h.clock.now)) ?? "");
    h.clock.now = Date.parse(missed) + 20 * 60_000;
    server = h.boot();
    await server.supervisor.tick();
    await settled();
    expect(rounds()).toEqual([]);
    expect(Date.parse(detail().nextRunAt ?? "")).toBe(
      Date.parse(missed) + 60 * 60_000,
    );
    // The one after isn't.
    script.push(finish());
    h.clock.now += 40 * 60_000;
    await server.supervisor.tick();
    await settled();
    expect(rounds()).toEqual([[1, "done"]]);
  });
});

describe("without a measure", () => {
  async function toNextTime() {
    h.clock.now = Date.parse(detail().nextRunAt ?? "");
    await server.supervisor.tick();
    await settled();
  }

  test("each round has its result, and the last one an end", async () => {
    await setMission({ ...CHORE, maxAttempts: 2 });
    expect(detail().status).toBe("scheduled");
    const seen: string[] = [];
    for (const n of [1, 2]) {
      script.push(build(`Update ${n}`));
      await toNextTime();
      // The result of the round before is still there to read.
      expect(items().map((i) => i.body)).toEqual(n === 1 ? [] : ["Round 1"]);
      script.push((a) => a.finish({ summary: `Round ${n}` }));
      await endTurn(lastTask());
      const result = items().find((i) => i.dedupeKey === `result:${id}`);
      expect(result?.body).toBe(`Round ${n}`);
      seen.push(result?.id ?? "");
      if (n === 1) expect(detail().status).toBe("scheduled");
    }
    // Two items, so two pushes.
    expect(new Set(seen).size).toBe(2);
    expect(rounds()).toEqual([
      [1, "done"],
      [2, "done"],
    ]);
    expect(items().map((i) => i.dedupeKey)).toContain(`mission:${id}`);
    for (const item of items()) server.inbox.dismiss(item, "owner");
    await later(120);
    expect(rounds()).toHaveLength(2);
    expect(items()).toEqual([]);
    expect(detail().status).toBe("idle");
  });

  test("its end has an item, so nobody is run for it", async () => {
    await setMission({ ...CHORE, maxAttempts: 1 });
    const runs = contexts.length;
    await toNextTime();
    await later(10);
    expect(rounds()).toEqual([[1, "dropped"]]);
    expect(contexts).toHaveLength(runs + 1);
    expect(items().map((i) => i.dedupeKey)).toEqual(
      expect.arrayContaining([`mission:${id}`, `result:${id}`]),
    );
  });

  test("a mission removed after a round without a result starts nothing", async () => {
    // Busy until the mission is set, so the word before it had no other run.
    script.push(build("First"));
    await say();
    await setMission(CHORE);
    await endTurn(lastTask());
    await toNextTime();
    expect(rounds()).toEqual([[1, "dropped"]]);
    const runs = contexts.length;
    await setMission(null);
    await later(1);
    expect(contexts).toHaveLength(runs);
  });

  test("a mission set by mistake and removed leaves a finished project alone", async () => {
    script.push(finish());
    await say();
    await setMission(CHORE);
    const runs = contexts.length;
    await setMission(null);
    await later(1);
    expect(contexts).toHaveLength(runs);
    expect(items()).toMatchObject([{ kind: "result", body: "Done" }]);
  });

  test("new checks leave a finished project alone", async () => {
    script.push(finish());
    await say();
    const checks = { commands: ["bun lint"] };
    server.projects.update(project(), { checks }, "owner");
    await settled();
    for (let i = 0; i < 2; i++) await later(1);
    expect(items()).toMatchObject([{ kind: "result", body: "Done" }]);
  });

  test("a mission set again closes the item about its end", async () => {
    await setMission({ ...CHORE, maxAttempts: 1 });
    script.push(finish("Updated"));
    await toNextTime();
    const keys = () => items().map((i) => i.dedupeKey);
    expect(keys()).toContain(`mission:${id}`);
    await setMission(CHORE);
    expect(keys()).toEqual([`result:${id}`]);
  });

  test("a round that achieved nothing is told, and holds no other", async () => {
    await setMission(CHORE);
    script.push(build("Dies"));
    await toNextTime();
    h.tasks.set(lastTask(), { state: "failed", lastError: "boom" });
    await settled();
    expect(items()).toMatchObject([
      { kind: "result", dedupeKey: `result:${id}` },
    ]);
    expect(items()[0]?.body).toContain("ended before its work was merged");
    expect(detail().status).toBe("scheduled");

    script.push(build("Merges"));
    await toNextTime();
    await endTurn(lastTask());
    expect(h.integration.head).toBe(1);
    expect(detail().rounds).toMatchObject([
      { outcome: "dropped", title: "Dies" },
      { outcome: "dropped", reason: "It ended without a result" },
    ]);
    // The coordinator says why, and nobody built.
    said = "Nothing\nto update";
    await toNextTime();
    expect(items()).toHaveLength(1);
    expect(items()[0]?.body).toBe(
      "It ended without a result.\n\nThe coordinator's last words:\n\n> Nothing\n> to update",
    );
  });

  test("a sandbox that fails is told, and uses up no round", async () => {
    await setMission(CHORE);
    script.push(finish());
    await toNextTime();
    const sandbox = project().sandboxId ?? "";
    h.sandboxes.states.set(sandbox, { kind: "failed", error: "node is down" });
    // Each time is missed for good, so that no round starts once it is back.
    for (let i = 0; i < 3; i++) await later(70);
    expect(rounds()).toEqual([[1, "done"]]);
    const stalled = () => items().find((i) => i.dedupeKey === `stalled:${id}`);
    expect(stalled()?.body).toContain("node is down");
    h.sandboxes.states.set(sandbox, { kind: "ready" });
    await later(1);
    expect(stalled()).toBeUndefined();
    expect(detail().status).toBe("scheduled");
    // Again before any event.
    h.sandboxes.states.set(sandbox, { kind: "failed", error: "disk is full" });
    await later(1);
    expect(stalled()?.body).toContain("disk is full");
    expect(rounds()).toHaveLength(1);
  });

  test("an explorer that can't start is told, and may be tried again", async () => {
    const explore = { role: "explore" as const, title: "E", prompt: "x" };
    const prepare = h.sandboxes.prepare.bind(h.sandboxes);
    h.integration.measures.push(100);
    script.push((a) => {
      h.sandboxes.prepare = async () => {
        throw new Error("unreachable");
      };
      return a.startSession(explore);
    });
    const again: string[] = [];
    await setMission(MEASURED);
    script.push(async (a) => {
      again.push(await refused(a.startSession(explore)));
    });
    for (let i = 0; i < 8; i++) await later(2);
    expect(again).toEqual(["not refused"]);
    expect(rounds()?.at(-1)).toEqual([1, "dropped"]);
    const told = items().filter((i) => i.dedupeKey === `round:${id}`);
    expect(told).toHaveLength(1);
    expect(told[0]?.body).toContain("The error:");
    expect(told[0]?.body).toContain("unreachable");
    h.sandboxes.prepare = prepare;
    await later(31);
    expect(rounds()).toHaveLength(2);
  });

  test("without a coordinator no round runs, and the person is told", async () => {
    await setMission(CHORE);
    script.push(finish());
    await toNextTime();
    const { tasks, sandboxes, integration, clock } = h;
    server = createHarness({
      tasks,
      sandboxes,
      integration,
      now: () => clock.now,
    }).boot();
    await settled();
    for (let i = 0; i < 3; i++) await later(60);
    expect(rounds()).toEqual([[1, "done"]]);
    expect(
      items().find((i) => i.dedupeKey === `stalled:${id}`)?.body,
    ).toContain("no coordinator model");
  });

  test("a time that comes during a round is skipped", async () => {
    await setMission(CHORE);
    script.push(build("Long"));
    await toNextTime();
    await later(150);
    expect(rounds()).toHaveLength(1);
    script.push(finish());
    await endTurn(lastTask());
    expect(rounds()).toEqual([[1, "done"]]);
    expect(Date.parse(detail().nextRunAt ?? "")).toBeGreaterThan(h.clock.now);
  });

  test("a brief that waits skips times; dismissed, the person is told", async () => {
    await setMission(CHORE);
    script.push((a) => a.updateBrief({ brief: "# Other" }));
    await say();
    const [brief] = items();
    if (!brief) throw new Error("no brief");
    await toNextTime();
    expect(rounds()).toEqual([]);
    expect(Date.parse(detail().nextRunAt ?? "")).toBeGreaterThan(h.clock.now);
    expect(detail().status).toBe("waiting");
    server.inbox.dismiss(brief, "owner");
    await settled();
    expect(items()).toMatchObject([{ dedupeKey: `stalled:${id}` }]);
  });

  test("a spent budget skips times, and a raise brings them back", async () => {
    await setMission(CHORE);
    server.projects.update(project(), { budgetUsd: 0.01 }, "owner");
    await settled();
    expect(items()).toMatchObject([{ dedupeKey: `budget:${id}` }]);
    await toNextTime();
    expect(rounds()).toEqual([]);
    server.projects.update(project(), { budgetUsd: 50 }, "owner");
    await settled();
    expect(items()).toEqual([]);
    expect(detail().status).toBe("scheduled");
    script.push(finish());
    await toNextTime();
    expect(rounds()).toEqual([[1, "done"]]);
  });

  test("stop holds the schedule, a message resumes it", async () => {
    await setMission(CHORE);
    await server.projects.stop(project(), "owner");
    await later(180);
    expect(detail().status).toBe("stopped");
    expect(detail().nextRunAt).toBeUndefined();
    await say();
    expect(detail().status).toBe("scheduled");
    expect(rounds()).toEqual([]);
    expect(Date.parse(detail().nextRunAt ?? "")).toBeGreaterThan(h.clock.now);
  });

  test("a merged pull request closes its result, not the mission", async () => {
    await setMission(CHORE);
    pull = {
      url: PULL,
      number: 1,
      state: "open",
      checks: "passing",
      mergedAt: null,
    };
    script.push((a) => a.finish({ summary: "Updated" }));
    // The first call asks for the checks on the branch.
    script.push((a) => a.finish({ summary: "Updated" }));
    await toNextTime();
    expect(items()).toMatchObject([{ kind: "result" }]);
    const mergedAt = new Date(Date.now() + 60_000).toISOString();
    Object.assign(pull, { state: "merged", mergedAt });
    await later(3);
    expect(items()).toEqual([]);
    expect(detail().status).toBe("scheduled");
  });

  test("an owner who left ends it with an item", async () => {
    await setMission(CHORE);
    h.formerMembers.add("owner");
    await later(1);
    expect(detail().status).toBe("failed");
    expect(items()).toMatchObject([{ kind: "failure" }]);
  });
});

test("a mission needs a brief and times far enough apart", async () => {
  const cron = (expression: string) => () =>
    server.projects.update(
      project(),
      { mission: { ...CHORE, trigger: { kind: "cron", expression } } },
      "owner",
    );
  expect(cron("*/10 * * * *")).toThrow("more than once every 15 minutes");
  expect(cron("nope")).toThrow("invalid The schedule");
  expect(cron("0 0 30 2 *")).toThrow("never fires");
  expect(cron("*/15 * * * *")).not.toThrow();
  await launch();
  expect(cron("@daily")).toThrow("needs a brief");
  const solo = server.projects.launch({ prompt: "x", start: "go" }, OWNER);
  await settled();
  expect(() =>
    server.projects.update(solo, { mission: CHORE }, "owner"),
  ).toThrow("coordinated project");
});
