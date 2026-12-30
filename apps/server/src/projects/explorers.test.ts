/** Explorers beside the session of a quick task. */
import { beforeEach, describe, expect, test } from "bun:test";
import type { TaskSnapshot } from "../sessions/index.ts";
import type { ProjectsContainer } from "./container.ts";
import type {
  CoordinatorActions,
  CoordinatorContext,
  CoordinatorRun,
  RunCoordinator,
} from "./coordinator/contract.ts";
import { createHarness, useProjectsDatabase } from "./projects.test-support.ts";

type Turn = (actions: CoordinatorActions) => Promise<unknown>;

const MAIN_DIR = "/home/dev/repo";

let h: ReturnType<typeof createHarness>;
let server: ProjectsContainer;
let turns: Turn[];
let runs: CoordinatorContext[];
let refused: string[];

const coordinator: RunCoordinator = async (context, actions) => {
  runs.push(context);
  const result = await turns.shift()?.(actions);
  return (result as CoordinatorRun) ?? { outcome: "stopped", costUsd: 0.01 };
};

beforeEach(() => {
  useProjectsDatabase();
  turns = [];
  runs = [];
  refused = [];
  h = createHarness({ coordinator });
  server = h.boot();
});

const settled = () => server.supervisor.settled();
const items = () => server.inbox.open();
const project = (id: string) => {
  const found = server.projects.get(id);
  if (!found) throw new Error("no project");
  return found;
};
const detail = (id: string) => server.projects.detail(project(id));

const act =
  (...runs: ((actions: CoordinatorActions) => Promise<unknown>)[]): Turn =>
  async (actions) => {
    for (const run of runs) {
      await run(actions).catch((err: Error) => refused.push(err.message));
    }
    return { outcome: "ended", costUsd: 0.01 };
  };
const explore = (title = "Look") => ({
  run: (a: CoordinatorActions) =>
    a.startSession({ role: "explore", title, prompt: "Where is it?" }),
});
const send = (sessionId: string) => (a: CoordinatorActions) =>
  a.messageSession({ sessionId, text: "Go on" });
const report = (outcome: string) => (a: CoordinatorActions) =>
  a.report({ outcome });

async function set(taskId: string, patch: Partial<TaskSnapshot>) {
  h.tasks.set(taskId, patch);
  await settled();
}

async function endTurn(taskId: string, lastReply = "Done.", work = "a1") {
  h.integration.work.set(MAIN_DIR, work);
  await set(taskId, { state: "idle", lastReply });
}

async function later(ms: number) {
  h.clock.now += ms;
  await server.supervisor.tick();
  await settled();
}

/** A quick task whose first turn ended and was sent on, with `count`
 * explorers working beside it. */
async function exploring(count = 1, budgetUsd?: number) {
  const { id } = server.projects.launch(
    {
      prompt: "Fix it",
      autonomy: "medium",
      budgetUsd,
      repoUrl: "https://x.test/o/r",
    },
    { ownerId: "owner", orgId: "org" },
  );
  await settled();
  const first = h.tasks.started[0]?.taskId ?? "";
  turns.push(
    act(
      ...Array.from({ length: count }, (_, i) => explore(`Look ${i}`).run),
      send(first),
    ),
  );
  await endTurn(first);
  const others = h.tasks.started.slice(1).map((s) => s.taskId);
  return { id, first, other: others[0] ?? "", others };
}

describe("an explorer beside a quick task", () => {
  test("reads only, is told so, and ends without an item", async () => {
    const { id, first, other } = await exploring();
    expect(refused).toEqual([]);
    expect(h.tasks.started[1]).toMatchObject({ role: "explore" });
    expect(h.tasks.started[1]?.prompt).toContain(
      "Another session is editing this checkout",
    );
    server = h.boot();
    await settled();
    expect(detail(id).sessions.map((s) => s.taskId)).toEqual([first, other]);
    await set(other, { state: "idle", lastReply: "It is in auth.ts." });
    expect(items()).toEqual([]);
    expect(h.pushes).toEqual([]);
    // Heard while the first one still works, and its report counts.
    expect(runs.at(-1)?.sessions.map((s) => s.role)).toEqual([
      "solo",
      "explore",
    ]);
    expect(runs.at(-1)?.go?.unchanged).toBe(0);
    expect(h.tasks.started).toHaveLength(2);
  });

  test("outliving the session, holds its report 5 minutes at most, then what it found can still be told", async () => {
    const { first, other } = await exploring();
    await endTurn(first, "Fixed.", "a2");
    server = h.boot();
    await settled();
    await later(4 * 60_000);
    expect(items()).toEqual([]);
    await later(61_000);
    expect(items()).toMatchObject([{ body: "Fixed.", taskId: first }]);
    turns.push(act(report("Fixed, and the explorer found a second bug.")));
    await set(other, { state: "idle", lastReply: "A second bug." });
    expect(refused).toEqual([]);
    expect(items()).toMatchObject([
      {
        body: "Fixed, and the explorer found a second bug.",
        details: { agentMessage: "Fixed." },
      },
    ]);
    expect(h.pushes).toHaveLength(1);
  });

  test("messaged over and over while nothing else moves is refused", async () => {
    const { first, other } = await exploring();
    await endTurn(first, "Stuck.");
    for (let i = 0; i < 40; i++) {
      turns.push(act(send(other)));
      await set(other, { state: "idle", lastReply: `${i}` });
    }
    expect(refused[0]).toContain("changed nothing in the work");
    expect(h.tasks.snapshot(other)?.turnCount).toBeLessThan(13);
    expect(items()).toMatchObject([{ body: "Stuck.", taskId: first }]);
  });

  test.each(["go", "plan"] as const)(
    "after explorer ends by itself in a %s project",
    async (start) => {
      let last = "";
      if (start === "go") last = (await exploring()).other;
      else {
        server.projects.launch(
          { prompt: "Fix it", autonomy: "low", repoUrl: "https://x.test/o/r" },
          { ownerId: "owner", orgId: "org" },
        );
        await settled();
        last = h.tasks.started[0]?.taskId ?? "";
      }
      for (let i = 0; i < 40; i++) {
        turns.push(act(explore().run));
        await set(last, { state: "idle", lastReply: `${i}` });
        last = h.tasks.started.at(-1)?.taskId ?? "";
      }
      expect(refused[0]).toContain("Your last");
      expect(h.tasks.started.length).toBeLessThan(25);
    },
  );

  test.each([
    ["is silent for a plain result", false],
    ["notifies when it adds a question", true],
  ])("a late report %s", async (_, adds) => {
    const { first, other } = await exploring();
    await endTurn(first, "Fixed.", "a2");
    await later(5 * 60_000 + 1000);
    turns.push(
      act((a) =>
        a.report({
          outcome: "Also a second bug.",
          ...(adds && { questions: [{ question: "Fix it too?" }] }),
        }),
      ),
    );
    await set(other, { state: "idle" });
    expect(refused).toEqual([]);
    expect(items()).toMatchObject([{ body: "Also a second bug." }]);
    expect(h.pushes).toHaveLength(adds ? 2 : 1);
  });

  test("a late report never rewrites questions the person may be answering", async () => {
    const { first, other } = await exploring();
    const asked = 'Which?\n```questions\n[{"question":"A or B?"}]\n```';
    await endTurn(first, asked, "a2");
    await later(5 * 60_000 + 1000);
    const before = items();
    expect(before[0]?.details.fields).toHaveLength(1);
    turns.push(act(report("Also a second bug.")));
    await set(other, { state: "idle" });
    expect(refused).toEqual([expect.stringContaining("its own session")]);
    const { body, revision } = before[0] ?? {};
    expect(items()).toMatchObject([{ body, revision }]);
  });

  test("that changed files leaves a waiting brief out of date", async () => {
    server.projects.launch(
      { prompt: "Fix it", autonomy: "medium", repoUrl: "https://x.test/o/r" },
      { ownerId: "owner", orgId: "org" },
    );
    await settled();
    turns.push(
      act(explore().run, (a) => a.updateBrief({ brief: "Two parts." })),
    );
    await endTurn(h.tasks.started[0]?.taskId ?? "");
    h.integration.work.set(MAIN_DIR, "a2");
    await set(h.tasks.started[1]?.taskId ?? "", { state: "idle" });
    expect(JSON.stringify(runs.at(-1)?.events)).toContain(
      "changed while this explorer ran",
    );
    const [brief] = items();
    if (!brief) throw new Error("no brief");
    expect(() =>
      server.inbox.answer(
        brief,
        { revision: brief.revision, answer: { kind: "approve" } },
        "owner",
      ),
    ).toThrow("The work changed");
  });

  test("counts in the budget of the commit asked for before adoption", async () => {
    h.integration.checkout = { outcome: "ready", head: "x" };
    const { id, first, other } = await exploring(1, 1);
    turns.push(act((a) => a.updateBrief({ brief: "Two parts." })));
    await endTurn(first, "Done.", "a2");
    await set(other, { state: "idle" });
    const [brief] = items();
    if (!brief) throw new Error("no brief");
    h.integration.checkout = { outcome: "dirty", files: ["x.ts"] };
    server.inbox.answer(
      brief,
      { revision: brief.revision, answer: { kind: "approve" } },
      "owner",
    );
    await settled();
    h.tasks.set(other, { costUsd: 2 });
    await endTurn(first, "Left it.", "a3");
    expect(items()).toMatchObject([
      { body: expect.stringContaining("Tell the agent what to do") },
    ]);
    expect(project(id).mode).toBe("solo");
  });

  test("that fails wakes the coordinator and makes no item", async () => {
    const { other } = await exploring();
    const before = runs.length;
    await set(other, { state: "failed", lastError: "boom" });
    expect(runs.length).toBe(before + 1);
    expect(items()).toEqual([]);
  });

  test("that can't start is told to the coordinator", async () => {
    const { id } = server.projects.launch(
      { prompt: "Fix it", autonomy: "medium" },
      { ownerId: "owner", orgId: "org" },
    );
    await settled();
    h.tasks.startError = new Error("no room");
    turns.push(act(explore().run));
    await endTurn(h.tasks.started[0]?.taskId ?? "");
    await later(60_000);
    await later(10 * 60_000);
    expect(runs).toHaveLength(2);
    expect(detail(id).sessions.map((s) => s.role)).toEqual(["solo"]);
  });

  test("that is silent is the coordinator's, then the person's", async () => {
    const { first, other } = await exploring();
    const before = runs.length;
    await later(16 * 60_000);
    expect(runs.length).toBeGreaterThan(before);
    expect(items()).toEqual([]);
    h.tasks.set(first, {
      lastActivityAt: new Date(h.clock.now + 4 * 3600_000).toISOString(),
    });
    await later(4 * 3600_000);
    expect(items()).toMatchObject([
      {
        taskId: other,
        title: "Nothing is happening: Look 0",
        body: expect.stringContaining("The main agent goes on without it."),
        details: { why: "silent_explorer" },
      },
    ]);
    expect(h.pushes.map((p) => p.payload.title)).toContain(
      "An agent has gone silent",
    );
  });

  test.each(["Stop", "a pause"])("is cancelled by %s", async (how) => {
    const { id, first, other } = await exploring();
    await endTurn(first, "Fixed.", "a2");
    if (how === "Stop") await server.projects.stop(project(id), "owner");
    else server.projects.sandboxPaused(project(id).sandboxId ?? "", "owner");
    await settled();
    server = h.boot();
    await settled();
    expect(project(id).lifecycle).toBe("stopped");
    expect(h.tasks.snapshot(other)?.state).toBe("cancelled");
    expect(items()).toMatchObject([{ body: "Fixed.", taskId: first }]);
  });

  test("is cancelled once the budget is spent", async () => {
    const { first, other } = await exploring(1, 1);
    await set(other, { costUsd: 2 });
    expect(h.tasks.snapshot(other)?.state).toBe("cancelled");
    expect(h.tasks.snapshot(first)?.state).toBe("cancelled");
    expect(items()).toMatchObject([{ details: { why: "budget" } }]);
  });

  test("asks at the same time as the session: both are answered or shown", async () => {
    const { first, other } = await exploring();
    turns.push(act((a) => a.answerSession({ questionId: "q1", answer: "a" })));
    h.tasks.ask(first, "q1", { askHuman: true });
    h.tasks.ask(other, "q2", { askHuman: true });
    await settled();
    expect(h.tasks.answers.map((a) => a.questionId)).toEqual(["q1"]);
    expect(items()).toMatchObject([{ id: "itm_q2", taskId: other }]);
  });

  test("is kept by the planned project, and doesn't hold it up", async () => {
    h.integration.checkout = { outcome: "ready", head: "adopted" };
    const { id, first, others } = await exploring(2);
    const [ended = "", other = ""] = others;
    turns.push(act((a) => a.updateBrief({ brief: "Two parts." })));
    await endTurn(first, "Committed.", "a2");
    // One that ends after the brief doesn't make it out of date.
    await set(ended, { state: "idle" });
    const [brief] = items();
    if (!brief) throw new Error("no brief");
    server.inbox.answer(
      brief,
      { revision: brief.revision, answer: { kind: "approve" } },
      "owner",
    );
    await settled();
    expect(refused).toEqual([]);
    expect(project(id).mode).toBe("coordinated");
    expect(detail(id).sessions.map((s) => s.taskId)).toContain(other);
    expect(h.tasks.snapshot(other)?.state).toBe("running");
  });

  test("is refused beyond two, and a builder altogether", async () => {
    await exploring(3);
    expect(refused).toEqual([expect.stringContaining("2 explorers at most")]);
    expect(h.tasks.started).toHaveLength(3);
    refused.length = 0;
    turns.push(
      act((a) =>
        a.startSession({ role: "build", title: "Part", prompt: "Do it" }),
      ),
    );
    await set(h.tasks.started[1]?.taskId ?? "", { state: "idle" });
    expect(refused).toEqual([expect.stringContaining("update_brief")]);
  });
});
