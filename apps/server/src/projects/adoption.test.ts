/** A quick task whose coordinator proposes a brief, and what follows. */
import { beforeEach, describe, expect, test } from "bun:test";
import type { TaskSnapshot } from "../sessions/index.ts";
import { ConflictError } from "../shared/errors.ts";
import type { ProjectsContainer } from "./container.ts";
import type {
  CoordinatorActions,
  CoordinatorContext,
  CoordinatorRun,
  RunCoordinator,
} from "./coordinator/contract.ts";
import { createHarness, useProjectsDatabase } from "./projects.test-support.ts";
import { brokenOnBase, type Roster, repoOf } from "./roster.ts";

type Turn = (actions: CoordinatorActions) => Promise<unknown>;

const MAIN_DIR = "/home/dev/repo";
const REPO = "https://github.com/o/r";
const BRIEF = "Two parts, side by side. Nothing is done yet.";

let h: ReturnType<typeof createHarness>;
let server: ProjectsContainer;
let turns: Turn[];
let runs: CoordinatorContext[];

const coordinator: RunCoordinator = async (context, actions) => {
  runs.push(context);
  const result = await turns.shift()?.(actions);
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

test("a check that failed on the adopted head is still nobody's to fix", () => {
  const checks = { commands: ["lint"] };
  const roster = { repos: new Map(), sessions: [] } as unknown as Roster;
  Object.assign(repoOf(roster), { base: "c1", before: "c0", adopted: true });
  repoOf(roster).checkRuns.push({
    state: "checked",
    reason: "baseline",
    checks,
    head: "c1",
    failing: ["lint"],
    text: "",
    seq: 1,
  });
  expect(brokenOnBase(roster, checks)).toEqual(["lint"]);
});
const items = () => server.inbox.open();
const project = (id: string) => {
  const found = server.projects.get(id);
  if (!found) throw new Error("no project");
  return found;
};
const detail = (id: string) => server.projects.detail(project(id));

function openItem() {
  const [item, ...rest] = items();
  if (!item || rest.length > 0) throw new Error(`${items().length} items`);
  return item;
}

async function launch(repoUrl: string | undefined = REPO, budgetUsd?: number) {
  const { id } = server.projects.launch(
    { prompt: "Build it", autonomy: "medium", repoUrl, budgetUsd },
    { ownerId: "owner", orgId: "org" },
  );
  await settled();
  return { id, taskId: h.tasks.started.at(-1)?.taskId ?? "" };
}

async function set(taskId: string, patch: Partial<TaskSnapshot>) {
  h.tasks.set(taskId, patch);
  await settled();
}

async function endTurn(taskId: string, work = "a1", lastReply = "Done.") {
  h.integration.work.set(MAIN_DIR, work);
  await set(taskId, { state: "idle", lastReply });
}

async function later(ms: number) {
  h.clock.now += ms;
  await server.supervisor.tick();
  await settled();
}

const refused: string[] = [];
beforeEach(() => {
  refused.length = 0;
});

const act =
  (run: (actions: CoordinatorActions) => Promise<unknown>): Turn =>
  async (actions) => {
    await run(actions).catch((err: Error) => refused.push(err.message));
    return { outcome: "ended", costUsd: 0.01 };
  };

const propose = (brief = BRIEF): Turn =>
  act((a) =>
    a.updateBrief({ brief, proposedChecks: { commands: ["bun test"] } }),
  );

async function proposed(repoUrl?: string) {
  const launched = await launch(repoUrl);
  turns.push(propose());
  await endTurn(launched.taskId, "a1", "Explored it.");
  return launched;
}

function answer(
  value: Parameters<typeof server.inbox.answer>[1]["answer"],
  item = openItem(),
) {
  server.inbox.answer(
    item,
    { revision: item.revision, answer: value },
    "owner",
  );
  return settled();
}

const approve = () => answer({ kind: "approve" });
const comment = (text: string) =>
  answer({ kind: "revise", comments: [{ text }] });

const delivered = () => h.tasks.delivered.map((m) => m.text);

describe("a brief of a quick task", () => {
  test("is read instead of the report, and once approved the project is planned", async () => {
    h.integration.checkout = { outcome: "ready", head: "adopted" };
    const { id, taskId } = await proposed();
    expect(openItem()).toMatchObject({
      kind: "review",
      body: BRIEF,
      details: { agentMessage: "Explored it." },
    });
    expect(h.pushes).toHaveLength(1);
    await later(10 * 60_000);
    openItem();
    expect(detail(id).phase).toBeUndefined();

    turns.push(
      act((a) =>
        a.startSession({ role: "build", title: "Part", prompt: "Do it" }),
      ),
    );
    await approve();
    await settled();
    expect(refused).toEqual([]);
    expect(detail(id)).toMatchObject({
      mode: "coordinated",
      phase: "build",
      sessions: [{ taskId, role: "solo" }, { role: "build" }],
    });
    expect(
      detail(id).events.find((e) => e.data.state === "base")?.data,
    ).toMatchObject({ head: "adopted", adopted: true });
    expect(h.integration.calls).toContain("prepare 1");
    expect(detail(id).costUsd).toBeGreaterThan(0);
    expect(items()).toEqual([]);
  });

  test.each(["start", undefined])(
    "once planned, a review covers the agent's own commits, from: %s",
    async (start) => {
      h.integration.start = start
        ? { outcome: "ready", head: start }
        : { outcome: "environment", step: "read checkout", detail: "no" };
      const { taskId } = await launch();
      // What the checkout says once an agent worked there doesn't count.
      h.integration.start = { outcome: "ready", head: "moved" };
      turns.push(propose());
      await endTurn(taskId);
      turns.push(act((a) => a.startSession({ role: "review", title: "R" })));
      await approve();
      await settled();
      expect(refused).toEqual([]);
      const prompt = h.tasks.started.at(-1)?.prompt ?? "";
      expect(prompt).toContain(` --text ${start ?? "c0"} `);
      expect(prompt.includes(" log --format=medium c0")).toBe(!start);
    },
  );

  test("approving twice is refused", async () => {
    await proposed();
    const item = openItem();
    await approve();
    expect(() => answer({ kind: "approve" }, item)).toThrow("answered");
  });

  test("sent back twice, then approved", async () => {
    const { id } = await proposed();
    // Long after the turn: the coordinator gets its time all the same.
    await later(10 * 60_000);
    turns.push(propose("Second"));
    await comment("Smaller");
    expect(openItem()).toMatchObject({ kind: "review", body: "Second" });
    turns.push(propose("Third"));
    await comment("Smaller still");
    expect(openItem().body).toBe("Third");
    expect(delivered()).toEqual([]);
    expect(refused).toEqual([]);
    await approve();
    expect(detail(id)).toMatchObject({ mode: "coordinated", brief: "Third" });
  });

  test("a question gets the coordinator's answer, and the task stays quick", async () => {
    const { id, taskId } = await proposed();
    turns.push(async () => ({
      outcome: "stopped",
      costUsd: 0,
      said: "Because of X.",
    }));
    await answer({ kind: "message", text: "Why two parts?" });
    expect(openItem()).toMatchObject({
      title: "The coordinator answered: Build it",
      body: "Because of X.",
      details: { why: "answer" },
    });
    expect(h.pushes.at(-1)?.payload.title).toBe("The coordinator answered");
    expect(detail(id).mode).toBe("solo");
    expect(delivered()).toEqual([]);
    turns.push(propose("Again"));
    await answer({ kind: "message", text: "Then one" });
    expect(openItem().body).toBe("Again");
    expect(detail(id).mode).toBe("solo");
    h.tasks.set(taskId, { state: "running" });
  });

  test("dismissed, it leaves a working quick task", async () => {
    const { id, taskId } = await proposed();
    server.inbox.dismiss(openItem(), "owner");
    await settled();
    expect(runs).toHaveLength(2);
    expect(detail(id)).toMatchObject({ mode: "solo", status: "waiting" });
    expect(openItem()).toMatchObject({ kind: "result", body: "Explored it." });
    server.projects.message(project(id), { text: "Go on alone" }, "owner");
    await settled();
    expect(delivered()).toEqual(["Go on alone"]);
    await endTurn(taskId, "a2", "All done.");
    expect(openItem().body).toBe("All done.");
  });

  test("sent back to a coordinator that says nothing, leaves the report", async () => {
    const { id } = await proposed();
    await comment("Smaller");
    await later(10 * 60_000);
    expect(openItem()).toMatchObject({ kind: "result", body: "Explored it." });
    expect(detail(id)).toMatchObject({ mode: "solo", status: "waiting" });
  });

  test("replaces a report of the agent's that already showed", async () => {
    const { taskId } = await launch();
    turns.push(async () => ({ outcome: "error", costUsd: null }), propose());
    await endTurn(taskId);
    await later(6 * 60_000);
    expect(openItem().kind).toBe("review");
  });

  test.each([
    [
      "uncommitted work",
      () => {
        h.integration.checkout = { outcome: "dirty", files: ["a.ts"] };
      },
      "uncommitted work in a.ts",
    ],
    ["no repository", () => {}, "no repository"],
  ])("is refused with %s", async (_, arrange, reason) => {
    const { taskId } = await launch(_ === "no repository" ? "" : REPO);
    arrange();
    turns.push(propose());
    await endTurn(taskId);
    expect(refused).toEqual([expect.stringContaining(reason)]);
    expect(openItem().kind).toBe("result");
  });

  test("is refused while the session works, and for a reported turn", async () => {
    const { taskId } = await launch();
    turns.push(
      act(async (a) => {
        await a.messageSession({ sessionId: taskId, text: "Go on" });
        await a.updateBrief({ brief: BRIEF });
      }),
      act(async (a) => {
        await a.report({ outcome: "Done." });
      }),
    );
    await endTurn(taskId);
    expect(refused).toEqual([expect.stringContaining("is working")]);
    await endTurn(taskId);
    expect(openItem().body).toBe("Done.");
  });

  test("survives a message to the session, until the checkout changes", async () => {
    const { id, taskId } = await proposed();
    server.projects.message(project(id), { text: "What is here?" }, "owner");
    await settled();
    // Nothing changed: the brief holds, and shows the last report.
    await endTurn(taskId, "a1", "These files.");
    expect(openItem()).toMatchObject({
      kind: "review",
      details: { agentMessage: "These files." },
    });
    server.projects.message(project(id), { text: "Commit more" }, "owner");
    await settled();
    await endTurn(taskId, "a2");
    expect(() => approve()).toThrow("work changed since this plan");
    turns.push(propose("Rewritten"));
    await comment("Again");
    await approve();
    expect(detail(id).mode).toBe("coordinated");
  });

  test("names a pull request the session opened, and so does the history", async () => {
    const url = `${REPO}/pull/1`;
    server = h.boot({
      pullRequests: {
        find: async ({ branch }) =>
          branch === "fix" ? ({ url } as never) : undefined,
        read: async () => undefined,
      },
    });
    const { id, taskId } = await launch();
    h.tasks.set(taskId, { result: { branch: "fix" } as never });
    turns.push(propose());
    await endTurn(taskId);
    expect(openItem().body).toContain(url);
    await approve();
    expect(detail(id).pullRequests).toBeUndefined();
    expect(detail(id).events.find((e) => e.data.mode)?.data.text).toContain(
      url,
    );
  });

  test("is refused approval once the budget is spent", async () => {
    const { id, taskId } = await launch(REPO, 1);
    turns.push(propose());
    await endTurn(taskId);
    await set(taskId, { costUsd: 2 });
    const brief = items().find((i) => i.kind === "review");
    expect(() => answer({ kind: "approve" }, brief)).toThrow("budget is spent");
    expect(detail(id).approvedAt).toBeUndefined();
  });
});

const dirty = () => {
  h.integration.checkout = { outcome: "dirty", files: ["a.ts"] };
};
const clean = () => {
  h.integration.checkout = { outcome: "ready", head: "c0" };
};

describe("an approved brief", () => {
  const adoptItems = () =>
    items().filter((i) => i.dedupeKey.startsWith("adopt:"));

  const busy = "approve once it has answered";
  const message = (id: string, text: string) => {
    server.projects.message(project(id), { text }, "owner");
    return settled();
  };

  test.each([
    ["works", { state: "running" }],
    ["has a message waiting", { state: "idle", queuedMessages: 1 }],
    ["ended a turn not read yet", { state: "idle", turnCount: 9 }],
  ] as const)("is refused while the session %s", async (_, patch) => {
    const { id, taskId } = await proposed();
    // Without a step: as the person sees it just before.
    h.tasks.listeners.clear();
    h.tasks.set(taskId, patch);
    expect(() => approve()).toThrow(busy);
    expect(detail(id).approvedAt).toBeUndefined();
  });

  test("is refused while a message is on its way", async () => {
    const { id } = await proposed();
    h.tasks.deliverError = new Error("down");
    await message(id, "Is it safe?");
    expect(() => approve()).toThrow(busy);
  });

  const COMMIT_ITEM = "The plan can't start: Build it";
  const STOPPED = "you stopped the agent before it started";

  test.each([
    ["a dirty tree", dirty],
    ["a clean one", clean],
  ])("is not adopted after a cancelled turn, with %s", async (_, tree) => {
    const { id, taskId } = await proposed();
    dirty();
    await approve();
    tree();
    await set(taskId, { state: "cancelled" });
    await later(10_000);
    expect(detail(id)).toMatchObject({ mode: "solo", status: "waiting" });
    expect(openItem()).toMatchObject({
      title: COMMIT_ITEM,
      body: expect.stringContaining(STOPPED),
    });
    clean();
    await answer({ kind: "message", text: "Go on" });
    await endTurn(taskId);
    expect(detail(id).mode).toBe("coordinated");
  });

  const ASKS =
    'Should I?\n```questions\n[{"question": "Commit .env?", "options": ["yes", "no"]}]\n```';

  test.each([
    ["a question in a block", { state: "idle", lastReply: ASKS }, "Should I?"],
    ["a failure", { state: "failed", lastError: "model down" }, "model down"],
  ] as const)("shows %s, and waits for it", async (_, patch, body) => {
    const { id, taskId } = await proposed();
    dirty();
    await approve();
    h.integration.work.set(MAIN_DIR, "a2");
    await set(taskId, patch);
    await later(10 * 60_000);
    expect(openItem().body).toContain(body);
    expect(detail(id).status).toBe("waiting");
    expect(delivered()).toHaveLength(1);
    clean();
    await later(10_000);
    expect(detail(id).mode).toBe("solo");
    await answer({ kind: "message", text: "No, leave it out" });
    await endTurn(taskId, "a3");
    expect(detail(id).mode).toBe("coordinated");
  });

  test("leaves out the reports read with the brief and of the commit", async () => {
    const { taskId } = await proposed();
    dirty();
    await approve();
    expect(h.pushes).toHaveLength(1);
    await endTurn(taskId, "a2", "Committed some.");
    expect(items()).toEqual([]);
    expect(h.pushes).toHaveLength(1);
  });

  const SAID = "All right, I'll leave it there.";

  /** Approved, and written to before the work could be taken over. */
  async function heldByAnswer() {
    const launched = await proposed();
    h.integration.checkout = {
      outcome: "environment",
      step: "adopt checkout",
      detail: "locked",
    };
    await approve();
    await message(launched.id, "No, don't go on");
    await endTurn(launched.taskId, "a2", SAID);
    clean();
    await later(3600_000);
    return launched;
  }

  test("holds after the person's own message, until Done", async () => {
    const { id, taskId } = await heldByAnswer();
    expect(openItem()).toMatchObject({ kind: "result", body: SAID });
    expect(detail(id)).toMatchObject({ mode: "solo", status: "waiting" });
    server = h.boot();
    await later(3600_000);
    expect(detail(id).mode).toBe("solo");
    // Another message holds it again, a reply to the report too.
    await message(id, "Wait");
    await endTurn(taskId, "a3", "Waiting.");
    await later(10_000);
    await answer({ kind: "message", text: "Still waiting?" });
    await endTurn(taskId, "a4", "Yes.");
    await later(10_000);
    expect(openItem().body).toBe("Yes.");
    expect(detail(id).mode).toBe("solo");
    server.inbox.dismiss(openItem(), "owner");
    await settled();
    expect(detail(id).mode).toBe("coordinated");
  });

  test("asks to commit only once the answer is Done, and hides that reply", async () => {
    const { id, taskId } = await heldByAnswer();
    const sent = delivered().length;
    dirty();
    await later(10_000);
    expect(delivered()).toHaveLength(sent);
    server.inbox.dismiss(openItem(), "owner");
    await settled();
    expect(delivered()).toHaveLength(sent + 1);
    await endTurn(taskId, "a3", "Committed some.");
    expect(items()).toEqual([]);
    clean();
    await endTurn(taskId, "a4");
    expect(detail(id).mode).toBe("coordinated");
  });

  test("waiting on the session's question, isn't running nor lost to a pause", async () => {
    const { id, taskId } = await proposed();
    dirty();
    await approve();
    h.tasks.ask(taskId, "q_1");
    clean();
    await endTurn(taskId, "a2", "Asked.");
    expect(detail(id).status).toBe("waiting");
    server.projects.sandboxPaused(project(id).sandboxId ?? "", "owner");
    await settled();
    expect(detail(id).approvedAt).toBeDefined();
  });

  test("says a stopped agent holds the message written meanwhile", async () => {
    const { id, taskId } = await proposed();
    dirty();
    await approve();
    clean();
    await set(taskId, { state: "cancelled", held: true, queuedMessages: 1 });
    await later(10_000);
    expect(openItem()).toMatchObject({
      title: COMMIT_ITEM,
      body: expect.stringContaining(STOPPED),
    });
    expect(detail(id)).toMatchObject({ mode: "solo", status: "waiting" });
  });

  test("is refused with how to get out, while a message is held", async () => {
    const { id, taskId } = await proposed();
    await set(taskId, { state: "cancelled", held: true, queuedMessages: 1 });
    const brief = items().find((i) => i.kind === "review");
    expect(() => answer({ kind: "approve" }, brief)).toThrow(
      "write to it again, then approve",
    );
    expect(detail(id).approvedAt).toBeUndefined();
  });

  test("goes on past a failure the person approved knowing", async () => {
    const { id, taskId } = await launch();
    turns.push(propose());
    await set(taskId, { state: "incomplete", lastReply: "Ran out." });
    await later(600_000);
    const brief = items().find((i) => i.kind === "review");
    expect(items()).toHaveLength(2);
    await answer({ kind: "approve" }, brief);
    await later(10_000);
    expect(detail(id).mode).toBe("coordinated");
    expect(items().filter((i) => i.taskId === taskId)).toEqual([]);
  });

  test("is withdrawn by a Stop while held", async () => {
    const { id } = await heldByAnswer();
    server = h.boot();
    await server.projects.stop(project(id), "owner");
    await later(10_000);
    expect(detail(id)).toMatchObject({ mode: "solo", status: "stopped" });
    expect(detail(id).approvedAt).toBeUndefined();
  });

  test("has the work committed first", async () => {
    const { id, taskId } = await proposed();
    dirty();
    await approve();
    expect(delivered()).toEqual([expect.stringContaining("- a.ts")]);
    expect(detail(id).mode).toBe("solo");
    clean();
    await endTurn(taskId, "a2");
    expect(detail(id).mode).toBe("coordinated");
    expect(delivered()).toHaveLength(1);
    expect(adoptItems()).toEqual([]);
  });

  test("tells the person when two turns didn't commit it", async () => {
    const { id, taskId } = await proposed();
    dirty();
    await approve();
    await later(10_000);
    expect(delivered()).toHaveLength(1);
    await endTurn(taskId);
    expect(delivered()).toHaveLength(2);
    await endTurn(taskId, "a1", "I left .env out.");
    expect(delivered()).toHaveLength(2);
    expect(openItem()).toMatchObject({
      kind: "failure",
      title: "The plan can't start: Build it",
      taskId,
      details: { agentMessage: "I left .env out." },
    });
    server = h.boot();
    await later(10_000);
    openItem();
    expect(detail(id).mode).toBe("solo");
    clean();
    await answer({ kind: "message", text: "Commit it all" });
    expect(delivered().at(-1)).toBe("Commit it all");
    server = h.boot();
    await endTurn(taskId);
    // Without one more click.
    expect(detail(id).mode).toBe("coordinated");
    expect(adoptItems()).toEqual([]);
  });

  test("retries a failing git, then tells", async () => {
    const { id } = await proposed();
    h.integration.checkout = {
      outcome: "environment",
      step: "adopt checkout",
      detail: "locked",
    };
    await approve();
    await later(20_000);
    expect(items()).toEqual([]);
    await later(70_000);
    expect(openItem().body).toContain("locked");
    expect(detail(id).mode).toBe("solo");
  });

  /** The next call never returns, as if the process died in it. */
  function die(target: object, method: string) {
    const holder = target as Record<string, unknown>;
    const was = holder[method];
    holder[method] = () => {
      holder[method] = was;
      return new Promise(() => {});
    };
  }

  test.each([
    ["before the adoption", () => h.sandboxes, "prepare"],
    ["while the branch is pointed", () => h.integration, "adoptCheckout"],
    ["while the other repos are read", () => h.integration, "checkoutHead"],
  ])("survives a restart %s", async (_, target, method) => {
    h.sandboxes.others = [{ url: `${REPO}-lib`, dir: "/home/dev/lib" }];
    const { id } = await proposed();
    die(target(), method);
    const item = openItem();
    server.inbox.answer(
      item,
      { revision: item.revision, answer: { kind: "approve" } },
      "owner",
    );
    await Bun.sleep(5);
    expect(detail(id).mode).toBe("solo");
    server = h.boot();
    await later(10_000);
    expect(detail(id)).toMatchObject({ mode: "coordinated", phase: "build" });
    server = h.boot();
    await later(10_000);
    expect(
      detail(id).events.filter((e) => e.data.mode === "coordinated"),
    ).toHaveLength(1);
  });

  test("survives a restart with the commit asked for", async () => {
    const { id, taskId } = await proposed();
    dirty();
    await approve();
    server = h.boot();
    await later(10_000);
    expect(delivered()).toHaveLength(1);
    clean();
    await endTurn(taskId);
    expect(detail(id).mode).toBe("coordinated");
  });

  test.each(["stop", "pause"])("is withdrawn by a %s", async (how) => {
    const { id, taskId } = await proposed();
    dirty();
    await approve();
    expect(detail(id).status).toBe("running");
    if (how === "stop") await server.projects.stop(project(id), "owner");
    else server.projects.sandboxPaused(project(id).sandboxId ?? "", "owner");
    await settled();
    expect(detail(id).status).not.toBe("running");
    expect(detail(id).approvedAt).toBeUndefined();
    expect(
      detail(id).events.some((e) => String(e.data.text).startsWith("Withdrew")),
    ).toBe(true);
    clean();
    await message(id, "Go on");
    await endTurn(taskId);
    await later(10_000);
    expect(detail(id).mode).toBe("solo");
  });

  test("is withdrawn by dismissing that it can't start", async () => {
    const { id, taskId } = await proposed();
    dirty();
    await approve();
    await endTurn(taskId);
    await endTurn(taskId);
    expect(detail(id).status).toBe("waiting");
    const before = runs.length;
    server.inbox.dismiss(openItem(), "owner");
    await settled();
    expect(runs).toHaveLength(before + 1);
    expect(detail(id).approvedAt).toBeUndefined();
    expect(
      detail(id).events.some((e) => String(e.data.text).startsWith("Withdrew")),
    ).toBe(true);
    clean();
    await later(24 * 3600_000);
    expect(detail(id)).toMatchObject({ mode: "solo", status: "waiting" });
  });

  test("doesn't read as running once its owner left", async () => {
    const { id } = await proposed();
    h.tasks.deliverError = new Error("down");
    dirty();
    await approve();
    expect(detail(id).status).toBe("running");
    h.formerMembers.add("owner");
    expect(detail(id).status).not.toBe("running");
  });

  test("says why when the request to commit is refused", async () => {
    const { id, taskId } = await proposed();
    dirty();
    h.tasks.deliverError = new ConflictError("Too long");
    await approve();
    await later(3600_000);
    expect(detail(id).status).toBe("waiting");
    expect(openItem()).toMatchObject({
      title: COMMIT_ITEM,
      body: expect.stringContaining("Too long"),
    });
    h.tasks.deliverError = undefined;
    clean();
    await answer({ kind: "message", text: "Commit" });
    await endTurn(taskId);
    expect(detail(id).mode).toBe("coordinated");
  });

  test("asks to commit without deleting or giving away anything", async () => {
    await proposed();
    dirty();
    await approve();
    expect(delivered()[0]).toContain(
      "leave secrets out. Don't delete anything",
    );
    expect(delivered()[0]).toContain(".git/info/exclude");
  });

  test("is asked for the budget spent while the brief waits", async () => {
    const { id, taskId } = await launch(REPO, 1);
    turns.push(propose());
    await endTurn(taskId);
    await set(taskId, { costUsd: 2 });
    const budget = () => items().filter((i) => i.details.why === "budget");
    expect(budget()).toMatchObject([
      {
        title: "Budget reached: Build it",
        body: expect.stringMatching(/^It spent/),
      },
    ]);
    server.projects.update(project(id), { budgetUsd: 10 }, "owner");
    await later(10_000);
    expect(budget()).toEqual([]);
  });

  /** A check fails where `fails` says, by the commit it runs on. */
  async function measured(fails: { start: boolean; head: boolean }) {
    h.integration.start = { outcome: "ready", head: "start" };
    h.integration.checkout = { outcome: "ready", head: "c0" };
    const check = h.integration.checkProjectBranch.bind(h.integration);
    h.integration.checkProjectBranch = (repo, checks, at) => {
      const failed = at === "start" ? fails.start : fails.head;
      h.integration.failing = failed ? checks.commands : [];
      return check(repo, checks, at);
    };
    const { id } = await proposed();
    turns.push(
      act((a) =>
        a.startSession({ role: "build", title: "Part", prompt: "Do it" }),
      ),
    );
    await approve();
    await settled();
    const builder = h.tasks.started.at(-1)?.taskId ?? "";
    await set(builder, { state: "idle", lastReply: "Built." });
    return {
      merge: h.integration.calls.find((c) => c.startsWith("merge 1")),
      checks: h.integration.calls.filter((c) => c.startsWith("check")),
      said: detail(id).events.find((e) => e.data.state === "checked")?.data
        .text,
    };
  }

  test.each([
    ["the session broke", { start: false, head: true }],
    ["the session made pass", { start: true, head: false }],
    ["always passed", { start: false, head: false }],
  ])("holds merges to a check %s", async (_, fails) => {
    const { merge, checks, said } = await measured(fails);
    expect(merge).toBe("merge 1: bun test");
    expect(checks[0]).toBe("check start: bun test");
    // Once more only when something failed.
    expect(checks.includes("check c0: bun test")).toBe(fails.start);
    expect(said).toBe("No check that failed before the work began still fails");
  });

  test("waives a check that failed before the work and still does", async () => {
    const { merge, said } = await measured({ start: true, head: true });
    expect(merge).toBe("merge 1: ");
    expect(said).toBe(
      "Checks that failed before the work began and still fail: bun test",
    );
  });
});
