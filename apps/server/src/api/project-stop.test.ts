/** Stopping sessions of a coordinated project over the real task service, whose
 * cancel queues again what the agent may not have read. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { ProjectsContainer } from "../projects/container.ts";
import type { CoordinatorActions } from "../projects/coordinator/contract.ts";
import { createHarness } from "../projects/projects.test-support.ts";
import { AgentTaskService } from "../sessions/task.service.ts";
import { makeFake, OWNER } from "../sessions/task.test-support.ts";

type Turn = (actions: CoordinatorActions) => Promise<{ text: string }>;

let fake: ReturnType<typeof makeFake>;
let h: ReturnType<typeof createHarness>;
let server: ProjectsContainer;
let tasks: AgentTaskService;
/** The sandbox can't be reached. */
let down: boolean;
let script: Turn[];
/** What the coordinator's last action told it. */
let told: string;
let id: string;
let builder: string;

const project = () => {
  const found = server.projects.get(id);
  if (!found) throw new Error("no project");
  return found;
};

async function until(condition: () => boolean) {
  const end = Date.now() + 3_000;
  while (!condition() && Date.now() < end) await Bun.sleep(5);
  expect(condition()).toBe(true);
}

/** Time for what must not happen. */
async function quiet() {
  for (let i = 0; i < 6; i++) {
    await Bun.sleep(5);
    await server.supervisor.settled();
  }
}

/** A person's word to the coordinator, and what it does with it. */
async function say(text: string, turn: Turn) {
  told = "";
  script.push(turn);
  server.projects.message(project(), { text }, OWNER);
  await until(() => told !== "");
  await quiet();
}

const now = () => {
  const { state, turnCount, queuedMessages } = tasks.snapshot(builder) ?? {};
  return { state, turnCount, queuedMessages };
};

const merges = () => h.integration.calls.filter((c) => c.startsWith("merge"));

/** A builder at work, with an unread message of the coordinator. */
beforeEach(async () => {
  fake = makeFake();
  script = [];
  down = false;
  tasks = new AgentTaskService({
    ...fake.deps,
    ensureRunning: async () => {
      if (down) throw new Error("no node");
    },
    projectMayRun: (projectId) => server.projects.mayRun(projectId),
  });
  h = createHarness({
    tasks,
    coordinator: async (_context, actions) => {
      const result = await script.shift()?.(actions).catch(String);
      if (result) told = typeof result === "string" ? result : result.text;
      return { outcome: "stopped", costUsd: null };
    },
  });
  server = h.boot();
  id = server.projects.launch(
    { prompt: "p", autonomy: "low", repoUrl: "https://github.com/a/b" },
    { ownerId: OWNER, orgId: "org" },
  ).id;
  await until(() => fake.prompts.length === 1);
  script.push((a) => a.updateBrief({ brief: "B" }));
  fake.prompts[0]?.resolve("end_turn");
  await until(() => server.inbox.open().some((i) => i.kind === "review"));
  await server.supervisor.settled();
  const [brief] = server.inbox.open();
  if (!brief) throw new Error("no brief");
  script.push((a) =>
    a.startSession({ role: "build", title: "B1", prompt: "build" }),
  );
  const { revision } = brief;
  server.inbox.answer(brief, { revision, answer: { kind: "approve" } }, OWNER);
  await until(() => fake.prompts.length === 2);
  builder =
    tasks.snapshots({ projectId: id }).find((t) => t.role === "build")
      ?.taskId ?? "";
  await say("use tabs", (a) =>
    a.messageSession({ sessionId: builder, text: "use tabs" }),
  );
  expect(fake.steered).toHaveLength(1);
});

afterEach(() => tasks.closeAll());

test("a session the coordinator stops stays stopped, and unmerged", async () => {
  await say("drop B1", (a) => a.stopSession({ sessionId: builder }));
  expect(now()).toEqual({
    state: "cancelled",
    turnCount: 1,
    queuedMessages: 0,
  });
  expect(told).not.toContain("unread");
  expect(merges()).toEqual([]);
});

test("a person's unread message is kept, and the coordinator told", async () => {
  server.projects.message(
    project(),
    { text: "mind the dates", taskId: builder },
    OWNER,
  );
  await until(() => fake.steered.length === 2);
  await say("drop B1", (a) => a.stopSession({ sessionId: builder }));
  expect(now()).toEqual({
    state: "cancelled",
    turnCount: 1,
    queuedMessages: 1,
  });
  expect(told).toContain("still unread");
  await say("finish", (a) => a.finish({ outcome: "ok" }));
  expect(told).toContain("has an unread message");
  // At once: nothing is on its way.
  expect(server.inbox.open()[0]?.body).toContain("stopped before it read");
  await say("go on", (a) =>
    a.messageSession({ sessionId: builder, text: "continue" }),
  );
  await until(() => fake.prompts.length === 3);
  expect(fake.prompts[2]?.text).toContain("mind the dates");
  expect(fake.prompts[2]?.text).toContain("continue");
  expect(fake.prompts[2]?.text).not.toContain("use tabs");
});

test("after a person's Stop, a word to the coordinator restarts no session", async () => {
  await server.projects.stop(project(), OWNER);
  await say("Forget B1", async () => ({ text: "ok" }));
  await server.supervisor.tick();
  await quiet();
  expect(now()).toMatchObject({ state: "cancelled", turnCount: 1 });
  expect(merges()).toEqual([]);
});

test("Stop on a followed task drops the coordinator's unread message, not the person's", async () => {
  id = server.projects.launch(
    { prompt: "q", autonomy: "medium" },
    { ownerId: OWNER, orgId: "org" },
  ).id;
  await until(() => tasks.snapshots({ projectId: id }).length === 1);
  const taskId = tasks.snapshots({ projectId: id })[0]?.taskId ?? "";
  await until(() => fake.prompts.length === 3);
  const steered = fake.steered.length;
  await tasks.deliver({
    messageId: "message:coordinator",
    taskId,
    text: "go on with X",
    actor: { kind: "coordinator" },
    trust: "instruction",
  });
  server.projects.message(project(), { text: "mind the dates", taskId }, OWNER);
  await until(() => fake.steered.length === steered + 2);
  await server.projects.stop(project(), OWNER);
  await quiet();
  expect(tasks.snapshot(taskId)).toMatchObject({
    state: "cancelled",
    queuedMessages: 1,
  });
  server.projects.message(project(), { text: "go again", taskId }, OWNER);
  await until(() => fake.prompts.length === 4);
  expect(fake.prompts[3]?.text).toContain("mind the dates");
  expect(fake.prompts[3]?.text).not.toContain("go on with X");
});

test("dismissing that nothing happens holds what waits, as Stop does", async () => {
  await say("drop B1", (a) => a.stopSession({ sessionId: builder }));
  down = true;
  fake.state.connection++;
  await say("retry", (a) =>
    a.messageSession({ sessionId: builder, text: "the old thing" }),
  );
  h.clock.now += 16 * 60_000;
  await server.supervisor.tick();
  await quiet();
  const [item] = server.inbox.open();
  expect(item?.body).toContain("can't be delivered");
  if (item) server.inbox.dismiss(item, OWNER);
  await quiet();
  expect(project().lifecycle).toBe("stopped");
  down = false;
  await say("Forget B1", async () => ({ text: "ok" }));
  // Past the wait between two tries.
  const real = Date.now;
  Date.now = () => real() + 3_600_000;
  try {
    await server.supervisor.tick();
    await quiet();
  } finally {
    Date.now = real;
  }
  expect(now()).toEqual({
    state: "cancelled",
    turnCount: 1,
    queuedMessages: 1,
  });
});

test("a stopped reviewer goes on for a person's message only", async () => {
  await say("drop B1", (a) => a.stopSession({ sessionId: builder }));
  await say("review", (a) => a.startSession({ role: "review", title: "R" }));
  await until(() => fake.prompts.length === 3);
  const sessionId =
    tasks.snapshots({ projectId: id }).find((t) => t.role === "review")
      ?.taskId ?? "";
  const wake: Turn = (a) =>
    a.messageSession({ sessionId, text: "report nothing" });
  await say("wake it", wake);
  expect(told).toContain("hears nothing");
  server.projects.message(
    project(),
    { text: "look at the dates", taskId: sessionId },
    OWNER,
  );
  await until(() => fake.steered.length === 2);
  await say("stop it", (a) => a.stopSession({ sessionId }));
  await say("wake it", wake);
  await until(() => fake.prompts.length === 4);
  expect(fake.prompts[3]?.text).toContain("look at the dates");
  expect(fake.prompts[3]?.text).not.toContain("report nothing");
});

test("a session a pause stopped can be left out of the result", async () => {
  tasks.holdRunning("sbx-1");
  server.projects.sandboxPaused("sbx-1", OWNER);
  await until(() => now().state === "cancelled");
  await say("Finish without B1", async (a) => {
    await a.stopSession({ sessionId: builder });
    return a.finish({ outcome: "ok" });
  });
  expect(told).toContain("Finished");
});
