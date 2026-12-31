/** A sandbox restarting under a turn: the real task service under the real
 * projects, over a stubbed agent and fake sandboxes. */
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  test,
} from "bun:test";
import type { ProjectsContainer } from "../projects/container.ts";
import { createHarness } from "../projects/projects.test-support.ts";
import { AgentTaskService } from "../sessions/task.service.ts";
import { makeFake, SANDBOX } from "../sessions/task.test-support.ts";
import { ConflictError } from "../shared/errors.ts";

const OWNER = { ownerId: "owner", orgId: "org" };

let fake: ReturnType<typeof makeFake>;
let h: ReturnType<typeof createHarness>;
let server: ProjectsContainer;
let tasks: AgentTaskService;
/** The new VM has its config, so acp runs. */
let configured: boolean;
let id: string;

/** A server process over the same database and agent. */
async function boot() {
  const { openSession } = fake.deps.dispatch;
  tasks = new AgentTaskService({
    ...fake.deps,
    projectMayRun: (projectId) => server.projects.mayRun(projectId),
    dispatch: {
      ...fake.deps.dispatch,
      openSession: async (input) => {
        if (!configured) throw new ConflictError("acp isn't running");
        return openSession(input);
      },
    },
  });
  h = createHarness({ tasks });
  h.sandboxes.states.set(SANDBOX, { kind: "ready" });
  server = h.boot();
  await settle();
}

beforeEach(async () => {
  fake = makeFake({ annotations: { "atelier.dev/harness": "pi" } });
  configured = true;
  await boot();
  id = server.projects.launch(
    { prompt: "Fix it", autonomy: "medium" },
    OWNER,
  ).id;
  await settle();
});

afterEach(() => setSystemTime());

async function settle() {
  for (let i = 0; i < 3; i++) {
    await Bun.sleep(5);
    await server?.supervisor.settled();
  }
}

const session = () => tasks.snapshots({ projectId: id })[0];
function project() {
  const found = server.projects.get(id);
  if (!found) throw new Error("no project");
  return found;
}
const events = () => server.projects.detail(project()).events;
const items = () => server.inbox.open();
const restartPrompts = () =>
  fake.prompts.filter((p) => p.text.includes("sandbox restarted"));

function runCommand(command: string) {
  fake.update({
    sessionUpdate: "tool_call",
    toolCallId: command,
    title: "bash",
    kind: "execute",
    status: "in_progress",
    rawInput: { command },
  });
}

/** The VM is replaced under the running turn. */
async function replaceVm() {
  runCommand("bun run\ntypecheck");
  configured = false;
  fake.state.restarted = true;
  fake.dropConnection();
  fake.prompts.shift()?.reject(new Error("agent process (acp) stopped"));
  await settle();
}

/** Time passes: what failed is tried again. */
async function later(ms = 30_000) {
  setSystemTime(new Date(Date.now() + ms));
  h.clock.now = Date.now();
  await server.supervisor.tick();
  await settle();
}

async function ready() {
  configured = true;
  fake.state.restarted = false;
  await later();
}

async function interrupt() {
  await replaceVm();
  await ready();
}

describe("a turn cut short by a restart", () => {
  test("is told to go on once the sandbox is back, and nobody else hears", async () => {
    await replaceVm();
    expect(fake.prompts).toEqual([]);
    expect(items()).toEqual([]);
    await later();
    expect(fake.prompts).toEqual([]);

    await ready();
    await later();
    expect(fake.prompts).toHaveLength(1);
    const text = fake.prompts[0]?.text ?? "";
    expect(text).toContain("sandbox restarted");
    expect(text).toContain("    bun run typecheck");
    expect(text).toContain("8 GB");
    // Its first turn: the conversation may not have been kept.
    expect(text).toContain("Your task was:\n\nFix it");
    expect(items()).toEqual([]);
    expect(h.pushes).toEqual([]);
    expect(events().filter((e) => e.data.restart)).toHaveLength(1);
    expect(events().filter((e) => e.kind === "session_ended")).toEqual([]);
  });

  test("reaches the person the third time in a row", async () => {
    await interrupt();
    expect(restartPrompts()).toHaveLength(1);
    expect(restartPrompts()[0]?.text).toContain("Your task was");
    expect(items()).toEqual([]);
    await interrupt();
    expect(restartPrompts()).toHaveLength(1);
    expect(restartPrompts()[0]?.text).not.toContain("Your task was");
    await interrupt();
    expect(fake.prompts).toEqual([]);
    const [item] = items();
    expect(item?.kind).toBe("failure");
    expect(item?.body).toStartWith(
      "The sandbox restarted 3 times while the agent worked. It was running:\n\n    bun run typecheck",
    );
    expect(item?.body).toEndWith("agent process (acp) stopped");
    expect(h.pushes).toHaveLength(1);
  });

  test.each(["a turn that ends normally", "a person's message"])(
    "%s starts the count again",
    async (how) => {
      await interrupt();
      await interrupt();
      if (how === "a person's message") {
        server.projects.message(project(), { text: "x" }, "o");
        await settle();
      }
      fake.finish();
      await settle();
      server.projects.message(project(), { text: "y" }, "o");
      await settle();
      await interrupt();
      expect(restartPrompts()).toHaveLength(1);
      expect(items()).toEqual([]);
    },
  );

  test("a person who wrote meanwhile is all the agent hears", async () => {
    await replaceVm();
    server.projects.message(project(), { text: "stop that" }, "o");
    await settle();
    await ready();
    await later();
    expect(fake.prompts.map((p) => p.text)).toEqual(["stop that"]);
    expect(items()).toEqual([]);
  });

  test("a message written during the turn goes on its own", async () => {
    server.projects.message(project(), { text: "also" }, "o");
    await settle();
    await interrupt();
    expect(fake.prompts).toHaveLength(1);
    expect(fake.prompts[0]?.text).toContain("also");
    expect(restartPrompts()).toEqual([]);
  });

  test.each(["stopped", "over budget", "the owner left"])(
    "%s: nothing automatic",
    async (why) => {
      if (why === "stopped") {
        await server.projects.stop(project(), "owner");
      } else if (why === "the owner left") {
        h.formerMembers.add("owner");
      } else {
        server.projects.update(project(), { budgetUsd: 1 }, "owner");
        await settle();
        // Heard of only when the turn ends.
        fake.update({
          sessionUpdate: "usage_update",
          cost: { amount: 2, currency: "USD" },
          size: 1,
          used: 1,
        });
      }
      await settle();
      if (fake.prompts.length > 0) await interrupt();
      await later();
      expect(fake.prompts).toEqual([]);
      expect(events().filter((e) => e.data.restart)).toEqual([]);
    },
  );

  test("an agent's own error fails as before", async () => {
    fake.prompts.shift()?.reject(new Error("model overloaded"));
    await settle();
    expect(session()?.state).toBe("failed");
    expect(session()?.interrupted).toBeUndefined();
    expect(items()[0]?.body).toBe("model overloaded");
  });

  test("a sandbox that stopped fails as before", async () => {
    fake.state.status = "paused";
    await replaceVm();
    expect(items()[0]?.kind).toBe("failure");
    expect(session()?.interrupted).toBeUndefined();
  });

  test("reads as running while it is repaired", async () => {
    await replaceVm();
    expect(server.projects.summary(project()).status).toBe("running");
    expect(server.projects.detail(project()).sessions[0]?.state).toBe(
      "recovering",
    );
  });

  test("a person's pause stands, and they hear of it at the limit", async () => {
    await replaceVm();
    configured = true;
    fake.state.status = "paused";
    await later();
    expect(fake.state.status).toBe("paused");
    expect(fake.prompts).toEqual([]);
    expect(items()).toEqual([]);
    await later(16 * 60_000);
    expect(items()[0]?.kind).toBe("failure");
    expect(fake.state.status).toBe("paused");
    expect(fake.prompts).toEqual([]);
  });

  test.each(["the same server", "a restarted server"])(
    "16 minutes later, %s prompts nothing and the failure stays",
    async (which) => {
      await replaceVm();
      if (which === "a restarted server") await boot();
      await later(16 * 60_000);
      const [item] = items();
      expect(item?.kind).toBe("failure");
      await ready();
      await later();
      expect(fake.prompts).toEqual([]);
      expect(items().map((i) => i.id)).toEqual([item?.id ?? ""]);
      expect(session()?.queuedMessages).toBe(0);
    },
  );

  test("a sandbox paused after the failure is left alone", async () => {
    await replaceVm();
    await later(16 * 60_000);
    configured = true;
    fake.state.status = "paused";
    await later();
    expect(fake.state.status).toBe("paused");
    expect(fake.prompts).toEqual([]);
    expect(items()).toHaveLength(1);
  });
});

test("a person's message still wakes a paused sandbox", async () => {
  await replaceVm();
  configured = true;
  fake.state.status = "paused";
  server.projects.message(project(), { text: "go on" }, "o");
  await settle();
  expect(fake.state.status).toBe("running");
  expect(fake.prompts.map((p) => p.text)).toEqual(["go on"]);
});

describe("one message per interrupted turn, across server restarts", () => {
  /** What the restarted server finds for the turn that was running. */
  async function restartServer() {
    fake.prompts.length = 0;
    await boot();
    await later();
  }

  test("found gone when the server comes back", async () => {
    runCommand("make");
    fake.state.recovery = { gone: "acp restarted", interrupted: true };
    await restartServer();
    expect(restartPrompts()).toHaveLength(1);
    expect(restartPrompts()[0]?.text).toContain("    make");
    expect(items()).toEqual([]);
  });

  test("restarted while the message waits for the sandbox", async () => {
    await replaceVm();
    await restartServer();
    expect(fake.prompts).toEqual([]);
    expect(items()).toEqual([]);
    await ready();
    await later();
    expect(restartPrompts()).toHaveLength(1);
  });

  test("restarted after the message was sent", async () => {
    await interrupt();
    expect(restartPrompts()).toHaveLength(1);
    await restartServer();
    await later();
    // The turn is picked up, not prompted again.
    expect(fake.prompts).toEqual([]);
    expect(session()?.state).toBe("running");
  });
});
