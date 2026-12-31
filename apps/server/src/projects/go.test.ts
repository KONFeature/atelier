/** Quick tasks on a server with a coordinator model. */
import { beforeEach, describe, expect, test } from "bun:test";
import { OPEN_PULL_REQUEST } from "@atelier/spec";
import type { TaskSnapshot } from "../sessions/index.ts";
import { ConflictError } from "../shared/errors.ts";
import type { ProjectsContainer } from "./container.ts";
import type {
  CoordinatorActions,
  CoordinatorContext,
  CoordinatorRun,
  RunCoordinator,
} from "./coordinator/contract.ts";
import { ProjectStore } from "./project.store.ts";
import { createHarness, useProjectsDatabase } from "./projects.test-support.ts";

type Turn = (
  actions: CoordinatorActions,
  signal: AbortSignal,
) => Promise<unknown>;

let h: ReturnType<typeof createHarness>;
let server: ProjectsContainer;
let turns: Turn[];
let runs: CoordinatorContext[];

const coordinator: RunCoordinator = async (context, actions, signal) => {
  runs.push(context);
  const result = await turns.shift()?.(actions, signal);
  return (result as CoordinatorRun) ?? { outcome: "stopped", costUsd: 0.01 };
};

beforeEach(() => {
  useProjectsDatabase();
  turns = [];
  runs = [];
  h = createHarness({ coordinator });
  server = h.boot();
});

const settled = () => server.supervisor.settled();

function project(id: string) {
  const found = server.projects.get(id);
  if (!found) throw new Error("no project");
  return found;
}

const detail = (id: string) => server.projects.detail(project(id));

async function launch(budgetUsd?: number) {
  const { id } = server.projects.launch(
    { prompt: "Fix the login", autonomy: "medium", budgetUsd },
    { ownerId: "owner", orgId: "org" },
  );
  await settled();
  const taskId = h.tasks.started.at(-1)?.taskId ?? "";
  return { id, taskId };
}

async function set(taskId: string, patch: Partial<TaskSnapshot>) {
  h.tasks.set(taskId, patch);
  await settled();
}

const MAIN_DIR = "/home/dev/repo";

/** `work` is what the folder holds then; null when it can't be read. */
function endTurn(
  taskId: string,
  lastReply = "Done.",
  work: string | null = "a1",
) {
  if (work === null) h.integration.work.delete(MAIN_DIR);
  else h.integration.work.set(MAIN_DIR, work);
  return set(taskId, { state: "idle", lastReply });
}

function openItem() {
  const [item] = items();
  if (!item) throw new Error("no item");
  return item;
}

/** One run that tries `act`, and keeps what was refused. */
function attempt(
  refused: string[],
  act: (actions: CoordinatorActions) => Promise<unknown>,
): Turn {
  return async (actions) => {
    await act(actions).catch((err: Error) => refused.push(err.message));
    return { outcome: "ended", costUsd: 0 };
  };
}

const fail: Turn = async () => ({ outcome: "error", costUsd: null });

function reply(text: string) {
  const item = openItem();
  server.inbox.answer(
    item,
    { revision: item.revision, answer: { kind: "message", text } },
    "owner",
  );
  return settled();
}

/** For a run that hangs: it never settles. */
async function endHanging(taskId: string) {
  h.tasks.set(taskId, { state: "idle", lastReply: "Done." });
  await Bun.sleep(5);
}

async function later(ms: number) {
  h.clock.now += ms;
  await server.supervisor.tick();
  await settled();
}

const hang: Turn = (_actions, signal) =>
  new Promise((resolve) =>
    signal.addEventListener("abort", () =>
      resolve({ outcome: "aborted", costUsd: null }),
    ),
  );

const send =
  (taskId: string, text = "Go on"): Turn =>
  async (actions) => {
    await actions.messageSession({ sessionId: taskId, text });
    return { outcome: "ended", costUsd: 0.01 };
  };

const report =
  (questions?: { question: string; options?: string[] }[]): Turn =>
  async (actions) => {
    await actions.report({ outcome: "Fixed it.", questions });
    return { outcome: "ended", costUsd: 0.01 };
  };

const items = () => server.inbox.open();

describe("a quick task with a coordinator", () => {
  test("sends the session on, then reports, with the cost counted", async () => {
    const { id, taskId } = await launch();
    turns.push(send(taskId, "Test it"), report());
    await endTurn(taskId, "Changed it, untested.");
    expect(h.tasks.delivered).toMatchObject([
      { text: "Test it", actor: { kind: "coordinator" } },
    ]);
    expect(items()).toEqual([]);
    expect(h.pushes).toEqual([]);
    expect(runs[0]?.sessions[0]?.role).toBe("solo");
    expect(runs[0]?.go).toEqual({ unchanged: 0, costUsd: 0 });
    await endTurn(taskId, "Tested.");
    expect(items()).toMatchObject([
      {
        id: `itm_${taskId}_2_result`,
        kind: "result",
        taskId,
        body: "Fixed it.",
        details: { agentMessage: "Tested.", costUsd: 0.02 },
      },
    ]);
    expect(h.pushes).toHaveLength(1);
    expect(detail(id).costUsd).toBe(0.02);
  });

  test("answers to its questions go straight to the session", async () => {
    const { taskId } = await launch();
    turns.push(report([{ question: "Which?", options: ["A (recommended)"] }]));
    await endTurn(taskId);
    const [item] = items();
    if (!item) throw new Error("no item");
    expect(item).toMatchObject({ kind: "question", details: { report: true } });
    const key = item.details.fields?.[0]?.key ?? "";
    const value = item.details.fields?.[0]?.options?.[0]?.value ?? "";
    const { revision } = item;
    server.inbox.answer(
      item,
      { revision, answer: { kind: "fields", values: { [key]: value } } },
      "owner",
    );
    await settled();
    expect(h.tasks.delivered[0]?.text).toContain("the coordinator asked");
    expect(h.tasks.delivered[0]?.text).toContain('Answer: "A (recommended)"');
    expect(runs).toHaveLength(1);
  });

  test("the pull request click starts no run and reaches the session", async () => {
    const { taskId } = await launch();
    turns.push(report());
    await endTurn(taskId);
    await reply(OPEN_PULL_REQUEST);
    expect(h.tasks.delivered.map((m) => m.text)).toEqual([OPEN_PULL_REQUEST]);
    expect(runs).toHaveLength(1);
  });

  test("a free reply takes along the recap the session never saw", async () => {
    const { taskId } = await launch();
    turns.push(report([{ question: "Add a test too?" }]));
    await endTurn(taskId, "May I delete the users table?");
    await reply("Yes please");
    const [sent] = h.tasks.delivered;
    expect(sent?.text).toContain("a summary that you didn't see");
    expect(sent?.text).toMatch(
      /<(coordinator-\w+)>\nFixed it\.\n- Add a test too\?\n<\/\1>/,
    );
    expect(sent?.text).toEndWith("The person's reply:\n\nYes please");
    // As a restart finds it again.
    server = h.boot();
    await settled();
    expect(h.tasks.delivered).toHaveLength(1);
  });
});

describe("the agent's own report shows when", () => {
  const own = { kind: "result" as const, body: "Done." };

  test("the model hangs past 5 minutes, also after a restart", async () => {
    const { id, taskId } = await launch();
    turns.push(hang, hang);
    await endHanging(taskId);
    expect(items()).toEqual([]);
    expect(detail(id).status).toBe("running");
    // The process dies with its run.
    server = h.boot();
    await Bun.sleep(5);
    expect(items()).toEqual([]);
    h.clock.now += 4 * 60_000;
    await server.supervisor.tick();
    await Bun.sleep(5);
    expect(items()).toEqual([]);
    h.clock.now += 61_000;
    await server.supervisor.tick();
    await Bun.sleep(5);
    expect(items()).toMatchObject([own]);
  });

  test("it failed three times, and says why in a field", async () => {
    const { taskId } = await launch();
    turns.push(fail, fail, fail);
    await endTurn(taskId);
    expect(items()).toEqual([]);
    await later(31_000);
    expect(items()).toEqual([]);
    await later(121_000);
    expect(runs).toHaveLength(3);
    expect(items()).toMatchObject([
      { body: "Done.", details: { ownReport: "coordinator_failed" } },
    ]);
  });

  test("the budget is spent", async () => {
    const { taskId } = await launch(1);
    await set(taskId, { state: "idle", lastReply: "Done.", costUsd: 2 });
    expect(runs).toEqual([]);
    expect(items()).toMatchObject([
      { ...own, details: { ownReport: "budget" } },
    ]);
  });

  test("a person stops the project", async () => {
    const { id, taskId } = await launch();
    turns.push(hang);
    await endHanging(taskId);
    await server.projects.stop(project(id), "owner");
    await settled();
    expect(items()).toMatchObject([own]);
  });

  test("the run does nothing", async () => {
    const { taskId } = await launch();
    await endTurn(taskId);
    expect(runs).toHaveLength(1);
    expect(items()).toMatchObject([own]);
  });

  test("the server comes back without a model", async () => {
    const { id, taskId } = await launch();
    turns.push(hang);
    await endHanging(taskId);
    server.supervisor.coordinated.abort(id);
    server = h.boot({ coordinator: undefined });
    await server.supervisor.tick();
    await settled();
    expect(items()).toMatchObject([own]);
  });
});

test("turns that have their item already wake nobody", async () => {
  server = h.boot({ coordinator: undefined });
  const { taskId } = await launch();
  await endTurn(taskId);
  server = h.boot();
  await server.supervisor.tick();
  await settled();
  expect(runs).toEqual([]);
  expect(items()).toHaveLength(1);
});

describe("once the agent's own report was shown", () => {
  /** The model is down for longer than a report is held. */
  async function down(...then: ((taskId: string) => Turn)[]) {
    const { id, taskId } = await launch();
    turns.push(fail, ...then.map((turn) => turn(taskId)));
    await endTurn(taskId);
    await later(5 * 60_000 + 10_000);
    return { id, taskId };
  }

  test("a report is refused, a message still goes and closes it", async () => {
    const refused: string[] = [];
    await down((taskId) =>
      attempt(refused, async (a) => {
        await a.report({ outcome: "Late." }).catch((err: Error) => {
          refused.push(err.message);
        });
        await a.messageSession({ sessionId: taskId, text: "Go on" });
      }),
    );
    expect(refused).toEqual(["The person already has the agent's own report"]);
    expect(h.tasks.delivered.map((m) => m.text)).toEqual(["Go on"]);
    expect(items()).toEqual([]);
  });

  test.each([
    ["dismissed", () => server.inbox.dismiss(openItem(), "owner")],
    ["claimed", () => server.inbox.claim(openItem(), "other")],
  ])("nothing is sent once a person %s it", async (_, act) => {
    const { taskId } = await launch();
    turns.push(fail);
    await endTurn(taskId);
    // The retry comes after the report was shown and taken.
    h.clock.now += 5 * 60_000 + 10_000;
    server.supervisor.coordinated.abort("none");
    const refused: string[] = [];
    let release = () => {};
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    turns.push(async (actions) => {
      await waiting;
      return attempt(refused, (a) =>
        a.messageSession({ sessionId: taskId, text: "Go on" }),
      )(actions, new AbortController().signal);
    });
    await server.supervisor.tick();
    await Bun.sleep(5);
    act();
    release();
    await settled();
    expect(refused).toEqual(["The person took this over: send nothing more"]);
    expect(h.tasks.delivered).toEqual([]);
  });

  test("a raised budget lets the due run go on", async () => {
    const { id, taskId } = await launch(1);
    h.tasks.set(taskId, { costUsd: 2 });
    await endTurn(taskId);
    expect(openItem().details.ownReport).toBe("budget");
    turns.push(send(taskId));
    server.projects.update(project(id), { budgetUsd: 10 }, "owner");
    await later(10_000);
    expect(h.tasks.delivered).toHaveLength(1);
    expect(items()).toEqual([]);
  });
});

/** The work of the turn just ended is read until `release`. */
function slowHash() {
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reads = 0;
  const read = h.integration.workHash.bind(h.integration);
  h.integration.workHash = async (repo) => {
    reads++;
    await gate;
    return read(repo);
  };
  return { release, reads: () => reads };
}

test("a pause while the work is read stops the project", async () => {
  const { id, taskId } = await launch();
  const hash = slowHash();
  turns.push(send(taskId));
  await endHanging(taskId);
  expect(detail(id).status).toBe("running");
  server.projects.sandboxPaused(project(id).sandboxId ?? "", "owner");
  await Bun.sleep(5);
  hash.release();
  await settled();
  expect(project(id).lifecycle).toBe("stopped");
  expect(h.tasks.delivered).toEqual([]);
});

test("a turn isn't read while its restart is repaired", async () => {
  const { taskId } = await launch();
  const hash = slowHash();
  hash.release();
  h.sandboxes.booting.add(h.tasks.snapshot(taskId)?.sandboxId ?? "");
  const at = new Date(h.clock.now).toISOString();
  await set(taskId, { state: "failed", interrupted: { restarts: 1, at } });
  for (let n = 0; n < 3; n++) await later(10_000);
  expect(hash.reads()).toBe(0);
});

describe("a late message keeps the shown report until its turn starts", () => {
  const ways = {
    "waits in the queue": async () => {
      h.tasks.deliver = async (input) => {
        h.tasks.delivered.push(input);
        h.tasks.set(input.taskId, { queuedMessages: 1 });
        return "queued";
      };
    },
    "keeps failing": async () => {
      h.tasks.deliverError = new Error("down");
    },
    "is refused": async () => {
      h.tasks.deliverError = new ConflictError("no");
    },
  };

  test.each(Object.entries(ways))("when it %s", async (_, way) => {
    const { taskId } = await launch();
    await way();
    turns.push(fail, send(taskId));
    await endTurn(taskId);
    await later(5 * 60_000 + 10_000);
    for (let n = 0; n < 3; n++) await later(20 * 60_000);
    expect(runs.length).toBeGreaterThan(1);
    expect(openItem().body).toBe("Done.");
    expect(h.pushes).toHaveLength(1);
  });

  test("an answer to it still reaches the session", async () => {
    const { taskId } = await launch();
    await ways["waits in the queue"]();
    turns.push(fail, send(taskId));
    await endTurn(taskId);
    await later(5 * 60_000 + 10_000);
    await reply("Stop there");
    expect(h.tasks.delivered.map((m) => m.text)).toEqual([
      "Go on",
      "Stop there",
    ]);
  });
});

test("a refused reply comes back as the person typed it", async () => {
  const { taskId } = await launch();
  turns.push(report());
  await endTurn(taskId);
  h.tasks.deliverError = new ConflictError("Too long");
  await reply("Yes");
  expect(items()).toMatchObject([
    { body: "Too long\n\nYou wrote:\n\nYes", details: { message: "Yes" } },
  ]);
});

test("the agent's questions stay readable under a report", async () => {
  const { taskId } = await launch();
  turns.push(report());
  await endTurn(
    taskId,
    'Half.\n```questions\n[{"question":"Which?","options":["A","B"]}]\n```',
  );
  expect(openItem().details.agentMessage).toBe("Half.\n\n- Which? (A / B)");
});

test("the page says when the coordinator is at work", async () => {
  const { id, taskId } = await launch();
  const run = Promise.withResolvers<void>();
  turns.push(async () => {
    await run.promise;
    return { outcome: "ended", costUsd: 0.01 };
  });
  h.tasks.set(taskId, { state: "idle", lastReply: "Done." });
  await Bun.sleep(20);
  expect(detail(id).deciding).toBe(true);
  run.resolve();
  await settled();
  expect(detail(id).deciding).toBeUndefined();
});

test("a report can't cover a turn the run never read", async () => {
  const { taskId } = await launch();
  const refused: string[] = [];
  turns.push(
    attempt(refused, async (a) => {
      await a.messageSession({ sessionId: taskId, text: "Test it" });
      h.tasks.set(taskId, { state: "idle", lastReply: "Tests fail." });
      await Bun.sleep(5);
      await a.report({ outcome: "All done." });
    }),
    report(),
  );
  await endTurn(taskId, "Changed it.");
  expect(refused).toEqual([expect.stringContaining("you haven't read")]);
  expect(items()).toMatchObject([
    { body: "Fixed it.", details: { agentMessage: "Tests fail." } },
  ]);
});

test("a turn is reported once", async () => {
  const { id, taskId } = await launch();
  new ProjectStore().addEvent(id, {
    kind: "message",
    actor: { kind: "coordinator" },
    key: `report:${taskId}:1`,
  });
  const refused: string[] = [];
  turns.push(attempt(refused, (a) => a.report({ outcome: "Again." })));
  await endTurn(taskId);
  expect(refused).toEqual(["This turn was reported already"]);
});

test("a turn that stopped short shows it, whatever is reported", async () => {
  const { taskId } = await launch();
  turns.push(report());
  await set(taskId, { state: "incomplete", lastReply: "Half." });
  expect(items()).toMatchObject([
    {
      kind: "failure",
      body: "Fixed it.",
      details: { ended: "incomplete", agentMessage: "Half." },
    },
  ]);
  expect(h.pushes[0]?.payload.title).toBe("The agent needs you");
});

test("a session a person cancelled gets no run until they speak", async () => {
  const { id, taskId } = await launch();
  turns.push(fail, send(taskId), send(taskId));
  await endTurn(taskId);
  server.projects.message(project(id), { text: "Stop that" }, "owner");
  await settled();
  await set(taskId, { state: "cancelled" });
  await later(31_000);
  expect(runs).toHaveLength(1);
  expect(h.tasks.delivered.map((m) => m.text)).toEqual(["Stop that"]);
});

test("an unpriced coordinator under a budget stops at 40 runs", async () => {
  const { taskId } = await launch(1);
  for (let n = 0; n < 45; n++) {
    turns.push(async (actions) => {
      await actions.messageSession({ sessionId: taskId, text: "Go on" });
      return { outcome: "ended", costUsd: null };
    });
    await endTurn(taskId, "Done.", `c${n}`);
  }
  expect(runs).toHaveLength(40);
  expect(items()).toMatchObject([{ details: { ownReport: "runs" } }]);
});

describe("the loop rule", () => {
  async function loop(times: number, work: (n: number) => string | null) {
    const { taskId } = await launch();
    const refused: string[] = [];
    for (let n = 0; n < times; n++) {
      turns.push(
        attempt(refused, (a) =>
          a.messageSession({ sessionId: taskId, text: "Go on" }),
        ),
      );
      await endTurn(taskId, `Still trying, ${n}.`, work(n));
    }
    return { taskId, refused };
  }

  test("refuses after 10 messages that change nothing, until a person writes", async () => {
    const { taskId, refused } = await loop(11, () => "a1");
    expect(h.tasks.delivered).toHaveLength(10);
    expect(refused).toEqual([expect.stringContaining("use report")]);
    expect(runs.at(-1)?.go?.unchanged).toBe(10);
    const id = items()[0]?.projectId ?? "";
    server.projects.message(project(id), { text: "Try again" }, "owner");
    await settled();
    turns.push(send(taskId));
    await endTurn(taskId);
    expect(runs.at(-1)?.go?.unchanged).toBe(0);
    expect(h.tasks.delivered).toHaveLength(12);
  });

  test.each([
    ["advances", (n: number) => `c${n}`],
    ["can't be read", () => null],
  ])("never refuses work that %s", async (_, work) => {
    const { refused } = await loop(30, work);
    expect(refused).toEqual([]);
    expect(h.tasks.delivered).toHaveLength(30);
  });

  test("a turn that can't be read neither resets the count nor adds to it", async () => {
    const { refused } = await loop(15, (n) => (n > 4 && n < 9 ? null : "a1"));
    expect(refused).toEqual([expect.stringContaining("use report")]);
    expect(h.tasks.delivered).toHaveLength(14);
  });

  test("going back to work seen before is no progress", async () => {
    const { refused } = await loop(15, (n) => (n % 2 ? "a1" : "a2"));
    expect(refused.length).toBeGreaterThan(0);
    expect(runs.at(-1)?.go?.unchanged).toBe(10);
  });

  test("work in a repo next to the main one counts", async () => {
    h.sandboxes.others = [
      { url: "https://x.test/o/lib", dir: "/home/dev/lib" },
    ];
    let n = 0;
    const { refused } = await loop(15, () => {
      h.integration.work.set("/home/dev/lib", `l${n++}`);
      return "a1";
    });
    expect(refused).toEqual([]);
  });
});

test("a sandbox a person paused gets nothing", async () => {
  const { id, taskId } = await launch();
  turns.push(hang);
  await endHanging(taskId);
  server.projects.sandboxPaused(project(id).sandboxId ?? "", "owner");
  await settled();
  await later(10_000);
  expect(detail(id).status).toBe("stopped");
  expect(runs).toHaveLength(1);
  expect(h.tasks.delivered).toEqual([]);
});

test("a silent session wakes it, and tells nobody", async () => {
  const { taskId } = await launch();
  h.tasks.set(taskId, { command: "bun test" });
  await later(16 * 60_000);
  server = h.boot();
  await later(10_000);
  expect(runs).toHaveLength(1);
  expect(runs[0]?.events.at(-1)?.data.runningCommand).toBe("bun test");
  await later(30 * 60_000);
  expect(runs).toHaveLength(2);
  expect(items()).toEqual([]);
  expect(h.pushes).toEqual([]);
});

test("a session that stays silent is told to the person, who can stop it", async () => {
  const { id, taskId } = await launch();
  await later(4 * 60 * 60_000);
  expect(items()).toMatchObject([
    {
      taskId,
      title: expect.stringContaining("Nothing is happening: "),
      body: expect.stringContaining("Stop it, or leave it"),
      details: { why: "silent" },
    },
  ]);
  expect(h.pushes.map((p) => p.payload.title)).toEqual([
    "The agent has gone silent",
  ]);
  server = h.boot();
  await later(60 * 60_000);
  expect(h.pushes).toHaveLength(1);
  const [item] = items();
  if (!item) throw new Error("no item");
  const answer = { kind: "message" as const, text: "still there?" };
  server.inbox.answer(item, { revision: 1, answer }, "owner");
  await settled();
  expect(h.tasks.delivered.at(-1)).toMatchObject({ taskId });
  const project = server.projects.get(id);
  if (!project) throw new Error("no project");
  expect(server.projects.summary(project).status).toBe("running");
  await server.projects.stop(project, "owner");
  await settled();
  expect(h.tasks.snapshot(taskId)?.state).not.toBe("running");
  expect(items().filter((i) => i.dedupeKey.startsWith("silence:"))).toEqual([]);
});

test("a Stop during a restart repair pushes nothing", async () => {
  const { id, taskId } = await launch();
  h.sandboxes.booting.add(project(id).sandboxId ?? "");
  await set(taskId, {
    state: "failed",
    lastError: "acp restarted",
    interrupted: { restarts: 1, at: new Date(h.clock.now).toISOString() },
  });
  await server.projects.stop(project(id), "owner");
  await settled();
  expect(items()).toMatchObject([{ kind: "failure" }]);
  expect(h.pushes).toEqual([]);
});

test("an interrupted turn wakes it once", async () => {
  const { taskId } = await launch();
  turns.push(send(taskId));
  await set(taskId, {
    state: "failed",
    lastError: "The sandbox stopped during this turn",
    interrupted: { restarts: 1, at: new Date(h.clock.now).toISOString() },
  });
  await later(10_000);
  expect(runs).toHaveLength(1);
  expect(runs[0]?.events.at(-1)?.data.facts).toContain("restarted");
  expect(h.tasks.delivered.map((m) => m.text)).toEqual(["Go on"]);
  expect(items()).toEqual([]);
});
