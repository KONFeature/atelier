/** A session's `ask_human`, which the coordinator may answer for the person. */
import { beforeEach, describe, expect, test } from "bun:test";
import type { TaskQuestion } from "../sessions/index.ts";
import type { ProjectsContainer } from "./container.ts";
import { buildContext } from "./coordinator/context.ts";
import type {
  CoordinatorActions,
  CoordinatorContext,
  CoordinatorRun,
  RunCoordinator,
} from "./coordinator/contract.ts";
import { createHarness, useProjectsDatabase } from "./projects.test-support.ts";

type Turn = (
  actions: CoordinatorActions,
  signal: AbortSignal,
) => Promise<unknown>;

let h: ReturnType<typeof createHarness>;
let server: ProjectsContainer;
let turns: Turn[];
let runs: CoordinatorContext[];
let refused: string[];

const coordinator: RunCoordinator = async (context, actions, signal) => {
  runs.push(context);
  const result = await turns.shift()?.(actions, signal);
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

const act =
  (run: (actions: CoordinatorActions) => Promise<unknown>): Turn =>
  async (actions) => {
    await run(actions).catch((err: Error) => refused.push(err.message));
    return { outcome: "ended", costUsd: 0.01 };
  };
const answer = (questionId: string, value = "a") =>
  act((a) => a.answerSession({ questionId, answer: value }));
const fail: Turn = async () => ({ outcome: "error", costUsd: null });
const hang: Turn = (_actions, signal) =>
  new Promise((resolve) =>
    signal.addEventListener("abort", () =>
      resolve({ outcome: "aborted", costUsd: null }),
    ),
  );

async function launch(
  autonomy: "medium" | "low" = "medium",
  budgetUsd?: number,
) {
  const { id } = server.projects.launch(
    {
      prompt: "Fix the login",
      autonomy,
      budgetUsd,
      repoUrl: "https://github.com/o/r",
    },
    { ownerId: "owner", orgId: "org" },
  );
  await settled();
  return { id, taskId: h.tasks.started.at(-1)?.taskId ?? "" };
}

const events = (id: string) => {
  const project = server.projects.get(id);
  if (!project) throw new Error("no project");
  return server.projects.detail(project).events;
};

/** A run may hang: the step is not waited for. */
async function ask(
  taskId: string,
  questionId = "q1",
  patch: Partial<TaskQuestion> = {},
) {
  h.tasks.ask(taskId, questionId, { askHuman: true, ...patch });
  await Bun.sleep(5);
}

async function later(ms: number) {
  h.clock.now += ms;
  await server.supervisor.tick();
  await Bun.sleep(5);
}

describe.each(["medium", "low"] as const)(
  "a question of a %s session",
  (start) => {
    test("is answered within the minute, and nobody hears of it", async () => {
      const { id, taskId } = await launch(start);
      turns.push(answer("q1"));
      await ask(taskId);
      await settled();
      expect(refused).toEqual([]);
      expect(h.tasks.answers).toEqual([
        {
          questionId: "q1",
          values: { pick: "a" },
          actor: { kind: "coordinator" },
        },
      ]);
      expect(items()).toEqual([]);
      expect(h.pushes).toEqual([]);
      // The option's label, not its value.
      expect(events(id).find((e) => e.kind === "note")?.data).toEqual({
        note: "decision",
        title: "Which one? Both work.",
        detail: "A",
        questionId: "q1",
      });
      const prompt = buildContext(runs[0] as CoordinatorContext).history.join(
        "",
      );
      expect(prompt).toMatch(/<agent_text[^>]*>\n.*Which one\?/);
    });

    test("left to the person, shows at once", async () => {
      const { taskId } = await launch(start);
      await ask(taskId);
      await settled();
      expect(items()).toMatchObject([{ kind: "question", taskId }]);
      expect(h.pushes).toHaveLength(1);
    });

    test("shows after 60 seconds when the model hangs, also restarted", async () => {
      const { taskId } = await launch(start);
      turns.push(hang, hang);
      await ask(taskId);
      server = h.boot();
      await Bun.sleep(5);
      await later(50_000);
      expect(items()).toEqual([]);
      await later(11_000);
      expect(items()).toMatchObject([{ kind: "question" }]);
      expect(h.pushes).toHaveLength(1);
    });

    test("shows after 60 seconds when the model errors", async () => {
      const { taskId } = await launch(start);
      turns.push(fail);
      await ask(taskId);
      expect(items()).toEqual([]);
      await later(61_000);
      expect(items()).toMatchObject([{ kind: "question" }]);
    });
  },
);

test("shows at once without a budget left", async () => {
  const { taskId } = await launch("medium", 1);
  h.tasks.set(taskId, { costUsd: 2 });
  await settled();
  await ask(taskId);
  expect(items().filter((i) => i.kind === "question")).toHaveLength(1);
});

test("asked and answered again in one turn ends with the person", async () => {
  const { taskId } = await launch();
  for (let i = 0; i < 15; i++) {
    turns.push(answer(`q${i}`));
    await ask(taskId, `q${i}`);
    await settled();
  }
  expect(h.tasks.answers).toHaveLength(10);
  expect(refused[0]).toContain("changed nothing in the work");
  expect(items().map((i) => i.id)).toContain("itm_q10");
});

test("is refused once shown, even to a run that began before", async () => {
  const { taskId } = await launch();
  let release = () => {};
  turns.push(async (actions) => {
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return answer("q1", "B")(actions, new AbortController().signal);
  });
  await ask(taskId);
  await later(61_000);
  expect(items()).toHaveLength(1);
  release();
  await settled();
  expect(refused).toEqual([expect.stringContaining("leave it to them")]);
  expect(h.tasks.answers).toEqual([]);
  expect(items()).toHaveLength(1);
});

test.each(["answers", "claims", "dismisses"])(
  "is refused once the person %s it",
  async (how) => {
    const { taskId } = await launch();
    let release = () => {};
    turns.push(async (actions) => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return answer("q1")(actions, new AbortController().signal);
    });
    await ask(taskId);
    await later(61_000);
    const [item] = items();
    if (!item) throw new Error("no item");
    if (how === "claims") server.inbox.claim(item, "other");
    else if (how === "dismisses") server.inbox.dismiss(item, "owner");
    else {
      const { revision } = item;
      server.inbox.answer(
        item,
        { revision, answer: { kind: "fields", values: { pick: "b" } } },
        "owner",
      );
    }
    await Bun.sleep(5);
    release();
    await settled();
    expect(refused).toHaveLength(1);
    expect(h.tasks.answers.map((a) => a.actor.kind)).not.toContain(
      "coordinator",
    );
  },
);

test.each([
  ["a confirmation or a foreign dialog", { askHuman: undefined }],
  ["a released question", { status: "released" as const }],
])("goes straight to the person: %s", async (_, patch) => {
  const { taskId } = await launch();
  turns.push(answer("q1"));
  await ask(taskId, "q1", patch);
  expect(items()).toMatchObject([{ kind: "question" }]);
  expect(runs).toHaveLength(0);
});

test("takes an option, or free text without options", async () => {
  const { taskId } = await launch();
  turns.push(answer("q1", "c"), answer("q2", "Use the second one"));
  await ask(taskId);
  await settled();
  expect(refused[0]).toContain("Answer with one of the options: a | b");
  h.tasks.questions.delete("q1");
  await ask(taskId, "q2", {
    fields: [{ key: "value", label: "Answer", type: "text" }],
  });
  await settled();
  expect(h.tasks.answers[0]?.values).toEqual({ value: "Use the second one" });
});

test("asked during a run is held for the next one", async () => {
  const { taskId } = await launch();
  let release = () => {};
  turns.push(async () => {
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return { outcome: "ended", costUsd: 0 };
  });
  await ask(taskId);
  h.tasks.ask(taskId, "q2", { askHuman: true });
  turns.push(answer("q2"));
  await Bun.sleep(5);
  expect(items()).toEqual([]);
  release();
  await settled();
  expect(h.tasks.answers.map((a) => a.questionId)).toEqual(["q2"]);
  // The first run left q1.
  expect(items().map((i) => i.id)).toEqual(["itm_q1"]);
});
