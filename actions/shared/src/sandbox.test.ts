import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import type { McpTask } from "./atelier.ts";
import { deadlineIn, redact, sandboxes } from "./sandbox.ts";

/** Atelier's task calls as a 2025-era server answers them: `get_task` from
 * `turns` in order (the last one again past the end); every call recorded. */
function fakeAtelier(
  turns: { status: string; turn: Record<string, unknown> }[],
) {
  const calls: [string, Record<string, unknown>][] = [];
  let polls = 0;
  async function call<T>(
    tool: string,
    args: Record<string, unknown>,
  ): Promise<T> {
    calls.push([tool, args]);
    if (tool === "send_prompt")
      return { taskId: "t1", status: "running", turn: {} } as T;
    if (tool === "get_task") {
      const answer = turns[Math.min(polls, turns.length - 1)];
      polls += 1;
      return { taskId: "t1", ...answer } as T;
    }
    return {} as T;
  }
  return {
    calls,
    call,
    start: async <T>(tool: string, args: Record<string, unknown>) => ({
      data: await call<T>(tool, args),
    }),
    getTask: async (): Promise<McpTask> => {
      throw new Error("no MCP task on a 2025-era server");
    },
    cancelTask: async () => {},
  };
}

/** A 2026-07-28 server running the turn as the MCP task `t1.0`, whose
 * states `tasks/get` answers in order (the last one again past the end). */
function fakeTaskAtelier(states: Partial<McpTask>[]) {
  const calls: [string, Record<string, unknown>][] = [];
  let polls = 0;
  return {
    calls,
    call: async <T>(tool: string, args: Record<string, unknown>) => {
      calls.push([tool, args]);
      return {} as T;
    },
    start: async (tool: string, args: Record<string, unknown>) => {
      calls.push([tool, args]);
      return { task: { taskId: "t1.0", status: "working" as const } };
    },
    getTask: async (taskId: string): Promise<McpTask> => {
      calls.push(["tasks/get", { taskId }]);
      const state = states[Math.min(polls, states.length - 1)];
      polls += 1;
      return { taskId, status: "working", ...state };
    },
    cancelTask: async (taskId: string) => {
      calls.push(["tasks/cancel", { taskId }]);
    },
  };
}

/** A finished turn's result as the task carries it. */
function turnResult(task: Record<string, unknown>, isError = false) {
  return {
    content: [{ type: "text", text: JSON.stringify(task) }],
    ...(isError ? { isError } : { structuredContent: task }),
  };
}
const quiet = { log: () => {}, warn: () => {} };
const target = { sandboxId: "s1", cwd: "/home/dev/r" };

describe("an agent's turn", () => {
  test("that shows no tool call and no reply in time is cancelled, its agent taken for dead", async () => {
    const atelier = fakeAtelier([{ status: "running", turn: {} }]);
    const { runTurn } = sandboxes(atelier, quiet, "", {
      startTimeoutMs: 0,
      pollSeconds: 0,
    });
    await expect(
      runTurn(target, "review", deadlineIn(40), "improvements agent"),
    ).rejects.toThrow("the improvements agent never started");
    expect(atelier.calls.at(-1)).toEqual([
      "manage_task",
      { taskId: "t1", action: "cancel" },
    ]);
  });

  test("that started runs on past that, until it ends", async () => {
    const atelier = fakeAtelier([
      {
        status: "running",
        turn: { toolCalls: [{ title: "ls", status: "completed" }] },
      },
      { status: "running", turn: { toolCalls: [] } },
      { status: "idle", turn: { reply: "done" } },
    ]);
    const { runTurn } = sandboxes(atelier, quiet, "", {
      startTimeoutMs: 0,
      pollSeconds: 0,
    });
    const task = await runTurn(target, "review", deadlineIn(40));
    expect(task.turn.reply).toBe("done");
    expect(atelier.calls.map(([tool]) => tool)).not.toContain("manage_task");
  });
});

describe("an agent's turn run as an MCP task", () => {
  afterEach(() => {
    setSystemTime();
  });

  test("is polled until it completes, its progress logged once each", async () => {
    const atelier = fakeTaskAtelier([
      { statusMessage: "Read package.json" },
      { statusMessage: "Read package.json" },
      { statusMessage: "Run bun test" },
      {
        status: "completed",
        result: turnResult({
          taskId: "t1",
          status: "idle",
          turn: { reply: "all good" },
        }),
      },
    ]);
    const lines: string[] = [];
    const { runTurn } = sandboxes(
      atelier,
      { log: (line) => lines.push(line), warn: () => {} },
      "",
      { pollSeconds: 0 },
    );
    const task = await runTurn(target, "review", deadlineIn(40), "reviewer");
    // The agent task, for a follow-up turn.
    expect(task).toMatchObject({ taskId: "t1", turn: { reply: "all good" } });
    expect(lines).toEqual([
      "reviewer: Read package.json",
      "reviewer: Run bun test",
      "reviewer done: all good",
    ]);
    expect(atelier.calls.map(([call]) => call)).not.toContain("get_task");
  });

  test("that failed throws with the agent's error", async () => {
    const atelier = fakeTaskAtelier([
      {
        status: "completed",
        result: turnResult(
          { taskId: "t1", status: "failed", turn: { error: "agent crashed" } },
          true,
        ),
      },
    ]);
    const { runTurn } = sandboxes(atelier, quiet, "", { pollSeconds: 0 });
    await expect(runTurn(target, "review", deadlineIn(40))).rejects.toThrow(
      "the agent's task is failed: agent crashed",
    );
  });

  test("that never starts is cancelled, its agent taken for dead", async () => {
    const atelier = fakeTaskAtelier([{}]);
    const { runTurn } = sandboxes(atelier, quiet, "", {
      startTimeoutMs: 0,
      pollSeconds: 0,
    });
    await expect(
      runTurn(target, "review", deadlineIn(40), "reviewer"),
    ).rejects.toThrow("the reviewer never started");
    expect(atelier.calls.at(-1)).toEqual(["tasks/cancel", { taskId: "t1.0" }]);
  });

  test("that started runs on past that, though nothing is in progress", async () => {
    const atelier = fakeTaskAtelier([
      { statusMessage: "Run ls" },
      {},
      {
        status: "completed",
        result: turnResult({
          taskId: "t1",
          status: "idle",
          turn: { reply: "done" },
        }),
      },
    ]);
    // A minute passes between two polls: the second is past the start timeout.
    const getTask = async (taskId: string) => {
      setSystemTime(Date.now() + 60_000);
      return atelier.getTask(taskId);
    };
    const { runTurn } = sandboxes({ ...atelier, getTask }, quiet, "", {
      startTimeoutMs: 90_000,
      pollSeconds: 0,
    });
    const task = await runTurn(target, "review", deadlineIn(40));
    expect(task.turn.reply).toBe("done");
    expect(atelier.calls.map(([call]) => call)).not.toContain("tasks/cancel");
  });

  test("past the deadline is cancelled", async () => {
    const atelier = fakeTaskAtelier([{ statusMessage: "thinking" }]);
    const { runTurn } = sandboxes(atelier, quiet, "", { pollSeconds: 0 });
    await expect(
      runTurn(target, "review", { at: Date.now() - 1, minutes: 40 }),
    ).rejects.toThrow("the agent took longer than 40 minutes");
    expect(atelier.calls.at(-1)).toEqual(["tasks/cancel", { taskId: "t1.0" }]);
  });
});

describe("an exec error", () => {
  test("loses the credentials git or gh could print", () => {
    expect(
      redact(
        "fatal: unable to access 'https://x-access-token:ghs_abcdefghijklmnopqrstuvwxyz0123@github.com/o/r.git/'",
      ),
    ).toBe("fatal: unable to access 'https://***@github.com/o/r.git/'");
    expect(redact(`token ${"github_pat_"}${"A1_".repeat(10)} refused`)).toBe(
      "token *** refused",
    );
    expect(redact("gh: HTTP 404 (https://api.github.com/repos/o/r)")).toBe(
      "gh: HTTP 404 (https://api.github.com/repos/o/r)",
    );
  });
});
