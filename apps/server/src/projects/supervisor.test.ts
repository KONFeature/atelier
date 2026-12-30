/** Projects from launch to deletion, over fake sessions and sandboxes. */
import { beforeEach, describe, expect, test } from "bun:test";
import type { CreateProjectRequest } from "@atelier/spec";
import { ConflictError, ValidationError } from "../shared/errors.ts";
import type { ProjectsContainer } from "./container.ts";
import { InboxStore } from "./inbox.store.ts";
import { ProjectStore } from "./project.store.ts";
import { createHarness, useProjectsDatabase } from "./projects.test-support.ts";
import type { PullRequestState } from "./pull-requests.ts";

const OWNER = { ownerId: "owner", orgId: "org" };
const PNG = Buffer.from("png bytes").toString("base64");

let h: ReturnType<typeof createHarness>;
let server: ProjectsContainer;

beforeEach(() => {
  useProjectsDatabase();
  h = createHarness();
  server = h.boot();
});

async function launch(input: Partial<CreateProjectRequest> = {}) {
  const { id } = server.projects.launch(
    { prompt: "# Fix the login\nIt fails.", autonomy: "medium", ...input },
    OWNER,
  );
  await server.supervisor.settled();
  return id;
}

function project(id: string) {
  const found = server.projects.get(id);
  if (!found) throw new Error("no project");
  return found;
}

const detail = (id: string) => server.projects.detail(project(id));

/** The session of the last started project. */
function session(): string {
  const last = h.tasks.started.at(-1);
  if (!last) throw new Error("nothing started");
  return last.taskId;
}

async function set(patch: Parameters<typeof h.tasks.set>[1]) {
  h.tasks.set(session(), patch);
  await server.supervisor.settled();
}

function openItem() {
  const [item, ...others] = server.inbox.open();
  if (!item || others.length > 0) throw new Error("expected one open item");
  return item;
}

describe("launch", () => {
  test("creates the sandbox, writes the files and starts one session", async () => {
    const id = await launch({
      attachments: [
        { name: "../../a b.PNG", mediaType: "image/png", content: PNG },
      ],
    });
    expect(h.tasks.started).toHaveLength(1);
    expect(h.tasks.started[0]).toMatchObject({
      projectId: id,
      ownerId: "owner",
      sandboxId: "sbx-1",
      role: "solo",
      cwd: "/home/dev/repo",
      title: "Fix the login",
    });
    const [file] = h.sandboxes.files;
    expect(file?.content).toBe(PNG);
    expect(file?.path).toMatch(
      /^\/home\/dev\/\.atelier\/attachments\/att_[a-z0-9]+\.png$/,
    );
    const prompt = h.tasks.started[0]?.prompt ?? "";
    expect(prompt).toContain(file?.path ?? "missing");
    expect(prompt).toContain("End each turn with a short report");
    expect(detail(id).status).toBe("running");
  });

  test("without a model, low is one session told to propose first", async () => {
    const { mode } = server.projects.launch(
      { prompt: "x", autonomy: "low" },
      OWNER,
    );
    await server.supervisor.settled();
    expect(mode).toBe("solo");
    expect(h.tasks.started.at(-1)?.prompt).toContain("change no file yet");
  });

  test("credentials in the repo URL are refused, and not repeated", async () => {
    const error = await launch({ repoUrl: "https://me:SECRET@x.test/o/r" })
      .then(() => undefined)
      .catch((err) => err);
    expect(error).toBeInstanceOf(ValidationError);
    expect(error.message).not.toContain("SECRET");
    expect(server.projects.list({})).toEqual([]);
  });

  test("waits for the sandbox, then starts", async () => {
    h.sandboxes.initial = { kind: "starting" };
    const id = await launch();
    expect(h.tasks.started).toHaveLength(0);
    expect(detail(id).status).toBe("starting");
    h.sandboxes.states.set("sbx-1", { kind: "ready" });
    await server.supervisor.tick();
    expect(h.tasks.started).toHaveLength(1);
  });

  test("a sandbox that failed fails the project, with one item", async () => {
    h.sandboxes.initial = { kind: "failed", error: "no such image" };
    const id = await launch();
    await server.supervisor.tick();
    expect(detail(id)).toMatchObject({
      status: "failed",
      error: "no such image",
    });
    expect(openItem()).toMatchObject({ kind: "failure", projectId: id });
    expect(h.pushes).toHaveLength(1);
  });

  test("a refused start fails at once, a flaky one after two minutes", async () => {
    h.tasks.startError = new Error("agent not ready");
    const id = await launch();
    h.clock.now += 60_000;
    await server.supervisor.tick();
    expect(detail(id).status).toBe("starting");
    h.clock.now += 61_000;
    await server.supervisor.tick();
    expect(detail(id).status).toBe("failed");
    h.tasks.startError = new ValidationError("no");
    expect(detail(await launch()).status).toBe("failed");
  });

  test("one project's error doesn't stop the others", async () => {
    h.sandboxes.initial = { kind: "starting" };
    const broken = await launch();
    const ok = await launch();
    h.sandboxes.states.set("sbx-1", { kind: "ready" });
    h.sandboxes.states.set("sbx-2", { kind: "ready" });
    const { prepare } = h.sandboxes;
    h.sandboxes.prepare = async (id, files) => {
      if (id === "sbx-1") throw new Error("agent down");
      return prepare.call(h.sandboxes, id, files);
    };
    await server.supervisor.tick();
    await server.supervisor.settled();
    expect(detail(broken).status).toBe("starting");
    expect(detail(ok).status).toBe("running");
  });

  test("an owner who left the org starts nothing", async () => {
    h.formerMembers.add("owner");
    const id = await launch();
    expect(h.sandboxes.created).toBe(0);
    expect(detail(id).status).toBe("failed");
    expect(h.pushes).toEqual([]);
  });

  test("an owner who left while the sandbox came up starts nothing", async () => {
    h.sandboxes.prepare = async () => void h.formerMembers.add("owner");
    const id = await launch();
    expect(h.tasks.started).toEqual([]);
    expect(detail(id).status).toBe("failed");
  });
});

describe("a launch killed at any point ends with one sandbox and one session", () => {
  /** A write that never happened: the process died inside the call. */
  const dead = () => new Promise<never>(() => {});

  async function restarted() {
    server = h.boot();
    await server.supervisor.tick();
    await server.supervisor.settled();
  }

  function start() {
    return server.projects.launch(
      {
        prompt: "x",
        autonomy: "medium",
        attachments: [{ name: "a", mediaType: "a/b", content: PNG }],
      },
      OWNER,
    ).id;
  }

  test("before the sandbox create", async () => {
    const { ensure } = h.sandboxes;
    h.sandboxes.ensure = dead;
    const id = start();
    await Bun.sleep(1);
    h.sandboxes.ensure = ensure;
    await restarted();
    expect(h.sandboxes.created).toBe(1);
    expect(detail(id).status).toBe("running");
  });

  test("after the create, before its id is stored", async () => {
    const { ensure } = h.sandboxes;
    h.sandboxes.ensure = async (p) => {
      await ensure.call(h.sandboxes, p);
      return dead();
    };
    const id = start();
    await Bun.sleep(1);
    h.sandboxes.ensure = ensure;
    expect(project(id).sandboxId).toBeNull();
    await restarted();
    expect(h.sandboxes.created).toBe(1);
    expect(detail(id).sandboxId).toBe("sbx-1");
  });

  test("while the sandbox was being created", async () => {
    h.sandboxes.initial = { kind: "starting" };
    const id = start();
    await server.supervisor.settled();
    h.sandboxes.states.set("sbx-1", { kind: "interrupted" });
    h.sandboxes.initial = { kind: "ready" };
    await restarted();
    await server.supervisor.tick();
    expect(h.sandboxes.destroyed).toEqual(["sbx-1"]);
    expect(detail(id)).toMatchObject({ sandboxId: "sbx-2", status: "running" });
  });

  test("while the attachments were written", async () => {
    const { prepare } = h.sandboxes;
    h.sandboxes.prepare = async (id, files) => {
      await prepare.call(h.sandboxes, id, files);
      return dead();
    };
    start();
    await Bun.sleep(1);
    h.sandboxes.prepare = prepare;
    await restarted();
    const [first, second] = h.sandboxes.files;
    expect(second).toEqual(first as NonNullable<typeof first>);
    expect(h.tasks.started).toHaveLength(1);
  });

  test("after the session started", async () => {
    const { start: startTask } = h.tasks;
    h.tasks.start = async (input) => {
      await startTask.call(h.tasks, input);
      return dead();
    };
    const id = start();
    await Bun.sleep(1);
    h.tasks.start = startTask;
    await restarted();
    expect(h.tasks.started).toHaveLength(1);
    expect(detail(id).events.map((e) => e.kind)).toEqual([
      "created",
      "session_started",
    ]);
  });
});

describe("items", () => {
  test("a turn end makes one item, pushed once, gone when it runs again", async () => {
    const id = await launch();
    await set({
      state: "idle",
      lastReply: "Done.",
      costUsd: 0.5,
      result: { branch: "fix", capturedAt: "" },
    });
    await server.supervisor.tick();
    expect(openItem()).toMatchObject({
      kind: "result",
      title: "Fix the login",
      body: "Done.",
      details: { branch: "fix", costUsd: 0.5 },
    });
    expect(detail(id)).toMatchObject({
      status: "waiting",
      openItems: 1,
      costUsd: 0.5,
    });
    expect(h.pushes).toEqual([
      {
        userIds: ["owner"],
        payload: {
          title: "The agent finished",
          path: `/inbox/${openItem().id}`,
          tag: `result:${id}`,
        },
      },
    ]);
    const first = openItem().id;
    await set({ state: "running", turnCount: 2 });
    expect(server.inbox.open()).toEqual([]);
    expect(server.inbox.get(first)?.status).toBe("resolved");
    await set({ state: "idle" });
    expect(openItem().id).not.toBe(first);
  });

  test("a dismissed item doesn't come back", async () => {
    await launch();
    await set({ state: "idle" });
    server.inbox.dismiss(openItem(), "owner");
    await server.supervisor.tick();
    expect(server.inbox.open()).toEqual([]);
  });

  test.each(["failed", "incomplete"] as const)(
    "a turn that ended %s is a failure",
    async (state) => {
      await launch();
      await set({ state, lastError: "boom", lastReply: "half" });
      expect(openItem().kind).toBe("failure");
      expect(openItem().body).toContain(state === "failed" ? "boom" : "half");
    },
  );

  test("a released question is the only item of its turn", async () => {
    const id = await launch();
    h.tasks.ask(session(), "q1");
    await server.supervisor.settled();
    expect(detail(id).status).toBe("waiting");
    await set({ state: "idle", lastReply: "I asked." });
    expect(openItem()).toMatchObject({
      kind: "question",
      title: "Which one?",
      questionId: "q1",
    });
    // The answer is on its way: the turn that asked has no result to show.
    h.tasks.questions.clear();
    h.tasks.emit(session());
    await server.supervisor.settled();
    expect(server.inbox.open()).toEqual([]);
    await set({ state: "running", turnCount: 2 });
    await set({ state: "idle", lastReply: "Done." });
    expect(openItem()).toMatchObject({ kind: "result", body: "Done." });
    expect(h.pushes).toHaveLength(2);
  });

  test("a dismissed question doesn't hide how its turn ended", async () => {
    await launch();
    h.tasks.ask(session(), "q1");
    await server.supervisor.settled();
    server.inbox.dismiss(openItem(), "owner");
    await set({ state: "idle", lastReply: "Did it anyway." });
    expect(openItem()).toMatchObject({
      kind: "result",
      body: "Did it anyway.",
    });
  });

  test("a question nobody will answer stops counting as open", async () => {
    await launch();
    h.tasks.ask(session(), "q1");
    h.tasks.ask(session(), "q2");
    for (const q of h.tasks.questions.values()) q.status = "released";
    await set({ state: "idle" });
    const [first, second] = server.inbox.open();
    if (!first || !second) throw new Error("no questions");
    server.inbox.dismiss(first, "owner");
    const answer = { kind: "message" as const, text: "neither" };
    server.inbox.answer(second, { revision: 1, answer }, "owner");
    await server.supervisor.settled();
    expect(h.tasks.openQuestions({})).toEqual([]);
  });

  test("a deleted sandbox leaves only the failure", async () => {
    const id = await launch();
    h.tasks.ask(session(), "q1");
    await set({ state: "idle" });
    h.sandboxes.states.delete("sbx-1");
    await server.supervisor.tick();
    expect(openItem()).toMatchObject({ kind: "failure", projectId: id });
  });

  test("an old question doesn't hide a later turn's result", async () => {
    await launch();
    h.tasks.ask(session(), "q1");
    await set({ state: "idle" });
    await set({ state: "running", turnCount: 2 });
    await set({ state: "idle" });
    expect(server.inbox.open().map((i) => i.kind)).toContain("result");
  });

  test("a question answered by a message still gets its turn's result", async () => {
    await launch();
    h.tasks.ask(session(), "q1");
    await server.supervisor.settled();
    const { deliver } = h.tasks;
    // Steered into the turn the question holds.
    h.tasks.deliver = async () => "steered";
    const answer = { kind: "message" as const, text: "neither" };
    server.inbox.answer(openItem(), { revision: 1, answer }, "ann");
    h.tasks.deliver = deliver;
    await set({ state: "idle", lastReply: "Did neither." });
    expect(openItem()).toMatchObject({ kind: "result", body: "Did neither." });
  });

  test("tasks outside projects get items without a push", async () => {
    h.tasks.add({ taskId: "mcp", state: "idle", lastReply: "Hi" });
    await server.supervisor.settled();
    expect(openItem()).toMatchObject({
      kind: "result",
      orgId: "org",
      projectId: null,
      dedupeKey: "result:mcp",
    });
    expect(h.pushes).toEqual([]);
    await h.tasks.forget("mcp");
    await server.supervisor.settled();
    expect(server.inbox.open()).toEqual([]);
  });

  test("an item outside projects closes once its sandbox is gone", async () => {
    h.tasks.add({ taskId: "mcp", state: "idle" });
    await server.supervisor.settled();
    h.sandboxes.states.delete("sbx");
    await server.supervisor.tick();
    expect(server.inbox.open()).toEqual([]);
  });
});

describe("answers", () => {
  const pick = (value: string) => ({
    kind: "fields" as const,
    values: { pick: value },
  });

  test("two people answer: the first wins", async () => {
    const id = await launch();
    h.tasks.ask(session(), "q1");
    await server.supervisor.settled();
    const item = openItem();
    server.inbox.answer(item, { revision: 1, answer: pick("a") }, "ann");
    expect(() =>
      server.inbox.answer(item, { revision: 1, answer: pick("b") }, "bob"),
    ).toThrow("answered");
    await server.supervisor.settled();
    expect(h.tasks.answers).toEqual([
      {
        questionId: "q1",
        values: { pick: "a" },
        actor: { kind: "user", userId: "ann" },
      },
    ]);
    expect(detail(id).status).toBe("running");
    const decision = detail(id).events.find((e) => e.kind === "decision");
    expect(decision?.data.fields).toEqual([
      { key: "pick", label: "Pick", options: [{ value: "a", label: "A" }] },
    ]);
  });

  test("an invalid answer leaves the item open", async () => {
    await launch();
    h.tasks.ask(session(), "q1");
    await server.supervisor.settled();
    expect(() =>
      server.inbox.answer(openItem(), { revision: 1, answer: pick("") }, "ann"),
    ).toThrow("empty");
    expect(openItem().status).toBe("open");
  });

  test("an answer to an older revision is refused", async () => {
    await launch();
    await set({ state: "idle", lastReply: "One" });
    await set({ lastReply: "Two" });
    const answer = { kind: "message" as const, text: "ok" };
    expect(openItem().revision).toBe(2);
    expect(() =>
      server.inbox.answer(openItem(), { revision: 1, answer }, "ann"),
    ).toThrow("changed");
    server.inbox.answer(openItem(), { revision: 2, answer }, "ann");
    await server.supervisor.settled();
    expect(h.tasks.delivered.map((m) => m.text)).toEqual(["ok"]);
  });

  test("a saved answer survives a restart, and arrives once", async () => {
    await launch();
    await set({ state: "idle" });
    h.tasks.deliverError = new Error("crash");
    server.inbox.answer(
      openItem(),
      { revision: 1, answer: { kind: "message", text: "go on" } },
      "ann",
    );
    await server.supervisor.settled();
    h.tasks.deliverError = undefined;
    server = h.boot();
    await server.supervisor.settled();
    server = h.boot();
    await server.supervisor.settled();
    expect(h.tasks.delivered.map((m) => m.text)).toEqual(["go on"]);
  });

  test("one teammate claims, the next one is refused", async () => {
    await launch();
    await set({ state: "idle" });
    expect(server.inbox.claim(openItem(), "ann").ownerId).toBe("ann");
    expect(() => server.inbox.claim(openItem(), "bob")).toThrow("claimed");
    expect(server.inbox.claim(openItem(), "ann").ownerId).toBe("ann");
    expect(server.inbox.claim(openItem(), "owner").ownerId).toBe("owner");
  });

  test("a refused text comes back to who wrote it, until they close it", async () => {
    await launch();
    await set({ state: "idle" });
    h.tasks.deliverError = new ConflictError("reached 100 turns");
    server.inbox.answer(
      openItem(),
      { revision: 1, answer: { kind: "message", text: "precious" } },
      "ann",
    );
    await server.supervisor.settled();
    await set({ state: "running", turnCount: 2 });
    expect(openItem()).toMatchObject({ kind: "failure", ownerId: "ann" });
    expect(openItem().body).toContain("reached 100 turns");
    expect(openItem().body).toContain("precious");
    server.inbox.dismiss(openItem(), "ann");
    server = h.boot();
    await server.supervisor.settled();
    expect(server.inbox.open()).toEqual([]);
  });

  test("a text that arrived before a restart isn't reported as refused", async () => {
    const id = await launch();
    await set({ state: "idle" });
    server.projects.message(project(id), { text: "last one" }, "ann");
    await server.supervisor.settled();
    expect(h.tasks.delivered).toHaveLength(1);
    h.tasks.deliverError = new ConflictError("reached 100 turns");
    server = h.boot();
    await server.supervisor.settled();
    expect(server.inbox.open()).toEqual([]);
  });

  test("nothing is delivered once the owner left the org", async () => {
    const id = await launch();
    await set({ state: "idle" });
    h.formerMembers.add("owner");
    expect(() =>
      server.projects.message(project(id), { text: "hi" }, "ann"),
    ).toThrow("no longer");
    expect(() =>
      server.inbox.answer(
        openItem(),
        { revision: 1, answer: { kind: "message", text: "hi" } },
        "ann",
      ),
    ).toThrow("no longer");
  });
});

describe("questions at the end of a turn", () => {
  const lastReply =
    'Done.\n\n```questions\n[{"question":"Push?","options":["Yes","No"]},{"question":"Name?"}]\n```';

  test("are answered in one message, even after a restart", async () => {
    const id = await launch();
    await set({ state: "idle", lastReply });
    const item = openItem();
    expect(item).toMatchObject({
      kind: "question",
      questionId: null,
      dedupeKey: `result:${id}`,
      body: "Done.",
      details: { report: true },
    });
    h.tasks.deliverError = new Error("crash");
    const answer = { kind: "fields" as const, values: { q1: "Later" } };
    server.inbox.answer(item, { revision: 1, answer }, "ann");
    await server.supervisor.settled();
    h.tasks.deliverError = undefined;
    server = h.boot();
    await server.supervisor.settled();
    expect(h.tasks.delivered.map((m) => m.text)).toEqual([
      'Answers to the questions at the end of your report:\n\nQuestion: "Push?"\nAnswer: Later\n\nNot answered, so not decided. Leave those as they are and don\'t ask again:\n- "Name?"',
    ]);
    const decision = detail(id).events.find((e) => e.kind === "decision");
    expect(decision?.data.fields).toEqual([{ key: "q1", label: "Push?" }]);
  });

  test("show up after a dialog of the same turn timed out", async () => {
    await launch();
    h.tasks.ask(session(), "q1");
    const question = h.tasks.questions.get("q1");
    if (question) question.status = "released";
    await set({ state: "idle", lastReply });
    expect(server.inbox.open().map((i) => i.details.report)).toContain(true);
  });
});

describe("what a project shows", () => {
  test("needs the most pressing of its open items", async () => {
    const id = await launch();
    expect(detail(id).needs).toBeUndefined();
    await set({ state: "idle", lastReply: "Done." });
    expect(detail(id).needs).toBe("result");
    const store = new InboxStore();
    const add = (kind: "question" | "review" | "failure") => {
      const { id: _, status, ...item } = openItem();
      store.put({ ...item, id: kind, dedupeKey: kind, kind, details: {} });
    };
    add("review");
    // A review without checks to approve is a question.
    expect(detail(id).needs).toBe("question");
    store.close("review", "resolved");
    add("failure");
    expect(detail(id).needs).toBe("failure");
  });

  test("the last reply without its questions block", async () => {
    const id = await launch();
    await set({
      state: "idle",
      lastReply: 'Done.\n\n```questions\n[{"question":"Name?"}]\n```',
    });
    expect(detail(id).sessions[0]?.lastReply).toBe("Done.");
  });
});

describe("open a pull request", () => {
  const offer = () => openItem().details.offerPullRequest;
  const done = { branch: "main", capturedAt: "" };

  test("stays on the project once its result was closed", async () => {
    const id = await launch({ repoUrl: "https://github.com/a/b" });
    await set({ state: "idle", result: { ...done, diffStat: "1 file" } });
    expect(detail(id).offerPullRequest).toBeUndefined();
    server.inbox.dismiss(openItem(), "owner");
    expect(detail(id).offerPullRequest).toBe(true);
    h.tasks.ask(session(), "q1");
    await server.supervisor.settled();
    expect(detail(id).offerPullRequest).toBeUndefined();
  });

  test("is offered for work no known pull request carries", async () => {
    const id = await launch({ repoUrl: "https://github.com/a/b" });
    await set({ state: "idle", result: { ...done, headSha: "start" } });
    expect(offer()).toBeUndefined();
    for (const work of [
      { headSha: "committed" },
      { commitsAhead: 1 },
      { diffStat: "1 new file" },
    ]) {
      await set({ result: { ...done, ...work } });
      expect(offer()).toBe(true);
    }
    const lastReply = '```questions\n[{"question":"Name?"}]\n```';
    await set({ lastReply });
    expect(openItem().details).toMatchObject({
      report: true,
      offerPullRequest: true,
    });
    const { revision } = openItem();
    new ProjectStore().update(id, {
      pullRequests: JSON.stringify(["https://github.com/a/b/pull/1"]),
    });
    await server.supervisor.tick();
    expect(offer()).toBeUndefined();
    expect(openItem().revision).toBe(revision);
  });
});

describe("messages, stop, budget, delete", () => {
  test("a message reaches the session with who sent it", async () => {
    const id = await launch();
    await set({ state: "idle" });
    server.projects.message(project(id), { text: "more" }, "ann");
    await server.supervisor.settled();
    expect(h.tasks.delivered[0]).toMatchObject({
      text: "more",
      trust: "instruction",
      actor: { kind: "user", userId: "ann" },
    });
    expect(server.inbox.open()).toEqual([]);
    h.tasks.add({ taskId: "other", projectId: "prj_other" });
    expect(() =>
      server.projects.message(project(id), { text: "x", taskId: "other" }, "a"),
    ).toThrow("not found");
  });

  test("stop cancels the turn, a message starts again", async () => {
    const id = await launch();
    await server.projects.stop(project(id), "ann");
    await server.supervisor.settled();
    expect(h.tasks.snapshot(session())?.state).toBe("cancelled");
    expect(detail(id).status).toBe("stopped");
    expect(server.inbox.open()).toEqual([]);
    server.projects.message(project(id), { text: "again" }, "ann");
    await server.supervisor.settled();
    expect(detail(id).status).toBe("running");
  });

  test("a project stopped while its session starts is cancelled", async () => {
    const { start } = h.tasks;
    h.tasks.start = async (input) => {
      const task = await start.call(h.tasks, input);
      await server.projects.stop(project(input.projectId), "ann");
      h.tasks.set(input.taskId, { state: "running" });
      return task;
    };
    await launch();
    expect(h.tasks.snapshot(session())?.state).toBe("cancelled");
  });

  test("a cancel that didn't take is tried again", async () => {
    const id = await launch();
    const { cancelTurn } = h.tasks;
    h.tasks.cancelTurn = async () => {};
    await server.projects.stop(project(id), "ann");
    await server.supervisor.settled();
    h.tasks.cancelTurn = cancelTurn;
    await server.supervisor.tick();
    expect(h.tasks.snapshot(session())?.state).toBe("cancelled");
  });

  test("stopped before its session, a project says to launch again", async () => {
    h.sandboxes.initial = { kind: "starting" };
    const id = await launch();
    await server.projects.stop(project(id), "ann");
    expect(() =>
      server.projects.message(project(id), { text: "go" }, "ann"),
    ).toThrow("launch it again");
  });

  test("a session that was deleted is never started again", async () => {
    const id = await launch({ budgetUsd: 5 });
    await set({ costUsd: 6 });
    await h.tasks.forget(session());
    await server.supervisor.tick();
    await server.supervisor.settled();
    expect(h.tasks.started).toHaveLength(1);
    expect(detail(id).status).toBe("failed");
    expect(openItem().body).toBe("The agent was deleted.");
  });

  test("a spent budget cancels the turn and asks, once", async () => {
    const id = await launch({ budgetUsd: 1 });
    await set({ costUsd: 0.9 });
    expect(h.tasks.snapshot(session())?.state).toBe("running");
    await set({ costUsd: 1.2 });
    await server.supervisor.tick();
    expect(h.tasks.snapshot(session())?.state).toBe("cancelled");
    expect(openItem()).toMatchObject({ kind: "failure" });
    expect(openItem().body).toContain("$1.20 of $1.00");
    expect(h.pushes).toHaveLength(1);
    expect(() =>
      server.projects.message(project(id), { text: "go" }, "owner"),
    ).toThrow("budget");
    server.projects.update(project(id), { budgetUsd: 5 }, "owner");
    server.projects.message(project(id), { text: "go" }, "owner");
    await server.supervisor.settled();
    expect(detail(id).status).toBe("running");
    expect(server.inbox.open()).toEqual([]);
  });

  test("its sessions may run while it is active and within budget", async () => {
    const id = await launch({ budgetUsd: 1 });
    expect(server.projects.ownsSandbox("sbx-1")).toBe(true);
    expect(server.projects.ownsSandbox("sbx")).toBe(false);
    expect(server.projects.mayRun(id)).toBe(true);
    await set({ costUsd: 1 });
    expect(server.projects.mayRun(id)).toBe(false);
    server.projects.update(project(id), { budgetUsd: 5 }, "owner");
    expect(server.projects.mayRun(id)).toBe(true);
    await server.projects.stop(project(id), "owner");
    expect(server.projects.mayRun(id)).toBe(false);
  });

  test("an unknown cost never counts as spent", async () => {
    const id = await launch({ budgetUsd: 1 });
    await set({ costUsd: null });
    expect(detail(id)).toMatchObject({ status: "running", costUsd: null });
  });

  test("delete removes the session, the sandbox and every row", async () => {
    const id = await launch();
    await set({ state: "idle" });
    await server.projects.delete(project(id), "owner");
    await server.supervisor.settled();
    expect(h.sandboxes.destroyed).toEqual(["sbx-1"]);
    expect(h.tasks.tasks.size).toBe(0);
    expect(server.projects.get(id)).toBeUndefined();
    expect(server.inbox.open()).toEqual([]);
    expect(h.sandboxes.created).toBe(1);
  });

  test("delete finds a sandbox whose id a crash lost", async () => {
    const id = await launch();
    await server.projects.stop(project(id), "owner");
    new ProjectStore().update(id, { sandboxId: null });
    await server.projects.delete(project(id), "owner");
    expect(h.sandboxes.destroyed).toEqual(["sbx-1"]);
  });

  test("delete waits for a sandbox that is still starting", async () => {
    h.sandboxes.initial = { kind: "starting" };
    const id = await launch();
    await expect(server.projects.delete(project(id), "owner")).rejects.toThrow(
      "still starting",
    );
    h.sandboxes.states.set("sbx-1", { kind: "ready" });
    await server.supervisor.tick();
    expect(h.tasks.started).toEqual([]);
    await server.projects.delete(project(id), "owner");
    expect(server.projects.get(id)).toBeUndefined();
  });
});

describe("pull request", () => {
  const url = "https://github.com/a/b/pull/1";
  const result = { branch: "fix", capturedAt: "" };
  const merged = { state: "merged", mergedAt: "2999-01-01T00:00:00Z" } as const;
  let pull: PullRequestState;
  let reads: number;
  let duringRead: () => void;

  beforeEach(() => {
    pull = { url, number: 1, state: "open", checks: "passing", mergedAt: null };
    reads = 0;
    duringRead = () => {};
    h = createHarness({
      pullRequests: {
        find: async () => ({ url, number: 1 }),
        read: async () => {
          reads++;
          duringRead();
          return { ...pull };
        },
      },
    });
    server = h.boot();
  });

  const start = () => launch({ repoUrl: "https://github.com/a/b" });

  async function poll() {
    h.clock.now += 3 * 60_000;
    await server.supervisor.tick();
  }

  test("a merge doesn't end a project that went on meanwhile", async () => {
    const id = await start();
    await set({ state: "idle", result });
    Object.assign(pull, merged);
    duringRead = () =>
      h.tasks.set(session(), { state: "running", turnCount: 2 });
    await poll();
    expect(detail(id).status).toBe("running");
  });

  test("a merge waits for the messages still queued", async () => {
    const id = await start();
    Object.assign(pull, merged);
    await set({ state: "idle", result, queuedMessages: 1 });
    expect(detail(id).sessions[0]?.queuedMessages).toBe(1);
    expect(detail(id).status).toBe("waiting");
    await set({ queuedMessages: 0 });
    await poll();
    expect(detail(id).status).toBe("done");
  });

  test("a merge waits for an open question", async () => {
    const id = await start();
    h.tasks.ask(session(), "q1");
    Object.assign(pull, merged);
    await set({ state: "idle", result });
    expect(openItem().kind).toBe("question");
    expect(detail(id).status).toBe("waiting");
    server.inbox.dismiss(openItem(), "owner");
    await poll();
    expect(detail(id).status).toBe("done");
  });

  test("a merge doesn't close the result of what was asked after it", async () => {
    const id = await start();
    await set({ state: "idle", result });
    await Bun.sleep(5);
    Object.assign(pull, merged, { mergedAt: new Date().toISOString() });
    await Bun.sleep(5);
    server.projects.message(project(id), { text: "now the docs" }, "owner");
    await server.supervisor.settled();
    await set({ state: "idle", lastReply: "Docs: I need X." });
    await poll();
    expect(openItem()).toMatchObject({
      kind: "result",
      body: "Docs: I need X.",
    });
    expect(detail(id).status).toBe("waiting");
  });

  test("a merge during a turn leaves the result of that turn open", async () => {
    const id = await start();
    await set({ state: "idle", result });
    server.projects.message(project(id), { text: "now the docs" }, "owner");
    await server.supervisor.settled();
    await Bun.sleep(5);
    Object.assign(pull, merged, { mergedAt: new Date().toISOString() });
    await Bun.sleep(5);
    await set({ state: "idle", lastReply: "Docs: I need X." });
    await poll();
    expect(openItem().body).toBe("Docs: I need X.");
    expect(detail(id).status).toBe("done");
  });

  test("a merge older than the project ends nothing", async () => {
    const id = await start();
    Object.assign(pull, merged, { mergedAt: "2020-01-01T00:00:00Z" });
    await set({ state: "idle", result });
    expect(openItem().kind).toBe("result");
    expect(detail(id).status).toBe("waiting");
  });

  test("isn't read once the owner left the org", async () => {
    await start();
    await set({ state: "idle", result });
    expect(reads).toBe(1);
    h.formerMembers.add("owner");
    await poll();
    expect(reads).toBe(1);
  });

  test("is shown on the item, and its merge ends the project once", async () => {
    const id = await start();
    await set({ state: "idle", result });
    const { mergedAt: _mergedAt, ...shown } = pull;
    expect(openItem().revision).toBe(1);
    expect(openItem().details.pullRequests).toEqual([shown]);
    expect(detail(id).pullRequests).toEqual([url]);
    Object.assign(pull, merged);
    await poll();
    expect(detail(id).status).toBe("done");
    expect(server.inbox.open()).toEqual([]);
    server.projects.message(project(id), { text: "one more" }, "owner");
    await server.supervisor.settled();
    await set({ state: "idle" });
    expect(openItem().kind).toBe("result");
    expect(detail(id).status).toBe("waiting");
  });
});
