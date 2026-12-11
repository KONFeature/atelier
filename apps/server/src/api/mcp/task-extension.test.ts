/**
 * The Tasks extension on the wire (SEP-2663, 2026-07-28), with a fake source:
 * when a call may answer a task, what `tasks/get`, `tasks/update` and
 * `tasks/cancel` return, and the errors the extension requires.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import { NotFoundError } from "../../shared/errors.ts";
import { text } from "./format.ts";
import { type McpTaskState, TASKS_EXTENSION_ID } from "./task-extension.ts";
import {
  connectMcp,
  connectModernMcp,
  legacyTasks,
} from "./tools/mcp.test-support.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((fn) => fn()));
});

const CREATED = "2026-12-01T10:00:00.000Z";

/** One slow tool, `bake`, whose work is the fake task `fake_1`. */
function setup() {
  const states = new Map<string, McpTaskState>([
    [
      "fake_1",
      { status: "working", createdAt: CREATED, lastUpdatedAt: CREATED },
    ],
  ]);
  const cancelled: string[] = [];
  const mcp = connectModernMcp((server, tasks) => {
    tasks.addSource({
      owns: (id) => id.startsWith("fake_"),
      ttlMs: 60_000,
      pollIntervalMs: 1_000,
      get: async (id) => {
        const state = states.get(id);
        if (!state) throw new NotFoundError("Task", id);
        return state;
      },
      cancel: async (id) => {
        if (!states.has(id)) throw new NotFoundError("Task", id);
        cancelled.push(id);
      },
    });
    server.registerTool(
      "bake",
      { inputSchema: z.object({}) },
      async (_args, ctx) =>
        tasks.offered(ctx)
          ? tasks.handle("fake_1", text({ status: "started" }))
          : text({ status: "baked" }),
    );
    // A tool that tags its result without asking `offered` first.
    server.registerTool("careless", { inputSchema: z.object({}) }, async () =>
      tasks.handle("fake_1", text({ status: "started" })),
    );
  });
  cleanups.push(() => mcp.close());
  return { ...mcp, states, cancelled };
}

describe("tools/call", () => {
  test("answers a task handle to a client that declared the extension", async () => {
    const { rpc } = setup();
    const { status, result } = await rpc("tools/call", {
      name: "bake",
      arguments: {},
    });
    expect(status).toBe(200);
    expect(result).toEqual({
      resultType: "task",
      taskId: "fake_1",
      status: "working",
      createdAt: CREATED,
      lastUpdatedAt: CREATED,
      ttlMs: 60_000,
      pollIntervalMs: 1_000,
      _meta: expect.any(Object),
    });
    // The handle's marker never reaches the wire.
    expect(result._meta).not.toHaveProperty("dev.atelier/task");
  });

  test("answers the tool's own result to a client that did not", async () => {
    const { call } = setup();
    const answer = await call("bake", {}, { tasks: false });
    expect(answer.data).toEqual({ status: "baked" });
    expect(answer.result.resultType).toBe("complete");
  });

  test("strips a handle meant for a client that did not declare it", async () => {
    const { call } = setup();
    const answer = await call("careless", {}, { tasks: false });
    expect(answer.result.resultType).toBe("complete");
    expect(answer.data).toEqual({ status: "started" });
    expect(answer.result._meta).not.toHaveProperty("dev.atelier/task");
  });

  test("never offers a task on the 2025 era", async () => {
    let offered: boolean | undefined;
    const mcp = await connectMcp((server) => {
      const tasks = legacyTasks();
      server.registerTool("bake", { inputSchema: z.object({}) }, (_a, ctx) => {
        offered = tasks.offered(ctx);
        return text({ status: "baked" });
      });
    });
    cleanups.push(() => mcp.close());
    expect((await mcp.call("bake")).data).toEqual({ status: "baked" });
    expect(offered).toBe(false);
  });

  test("server/discover advertises the extension", async () => {
    const { rpc } = setup();
    const { result } = await rpc("server/discover");
    expect(result.capabilities.extensions).toEqual({
      [TASKS_EXTENSION_ID]: {},
    });
  });
});

describe("tasks/get", () => {
  test("follows the task to its result", async () => {
    const { rpc, states } = setup();
    states.set("fake_1", {
      status: "working",
      statusMessage: "x".repeat(2_000),
      createdAt: CREATED,
      lastUpdatedAt: CREATED,
    });
    const working = await rpc("tasks/get", { taskId: "fake_1" });
    expect(working.result).toMatchObject({
      resultType: "complete",
      taskId: "fake_1",
      status: "working",
    });
    // A long progress line is clipped.
    expect(working.result.statusMessage.length).toBeLessThanOrEqual(500);

    const done = text({ status: "baked" });
    states.set("fake_1", {
      status: "completed",
      createdAt: CREATED,
      lastUpdatedAt: "2026-12-01T10:05:00.000Z",
      result: done,
    });
    const completed = await rpc("tasks/get", { taskId: "fake_1" });
    expect(completed.result).toMatchObject({
      status: "completed",
      lastUpdatedAt: "2026-12-01T10:05:00.000Z",
      result: done,
    });
  });

  test("an unknown task is -32602", async () => {
    const { rpc } = setup();
    for (const taskId of ["fake_2", "other_1"]) {
      const { error } = await rpc("tasks/get", { taskId });
      expect(error?.code).toBe(-32602);
    }
  });

  test("a client that did not declare the extension gets -32021", async () => {
    const { rpc } = setup();
    for (const method of ["tasks/get", "tasks/update", "tasks/cancel"]) {
      const { status, error } = await rpc(
        method,
        { taskId: "fake_1" },
        { tasks: false },
      );
      expect(status).toBe(400);
      expect(error).toMatchObject({
        code: -32021,
        data: {
          requiredCapabilities: { extensions: { [TASKS_EXTENSION_ID]: {} } },
        },
      });
    }
  });
});

describe("tasks/cancel and tasks/update", () => {
  test("cancel acknowledges and asks the source to stop", async () => {
    const { rpc, cancelled } = setup();
    const { result } = await rpc("tasks/cancel", { taskId: "fake_1" });
    expect(result).toMatchObject({ resultType: "complete" });
    expect(cancelled).toEqual(["fake_1"]);
    expect((await rpc("tasks/cancel", { taskId: "fake_9" })).error?.code).toBe(
      -32602,
    );
  });

  test("update acknowledges a known task and ignores its responses", async () => {
    const { rpc } = setup();
    const { result } = await rpc("tasks/update", {
      taskId: "fake_1",
      inputResponses: { name: { action: "accept", content: {} } },
    });
    expect(result).toMatchObject({ resultType: "complete" });
    expect((await rpc("tasks/update", { taskId: "fake_9" })).error?.code).toBe(
      -32602,
    );
  });
});
