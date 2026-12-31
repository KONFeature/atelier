import { beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { useTestDatabase } from "../runtime/test-database.ts";
import { DrizzleTaskStore, type StoredTask } from "./task.store.ts";

const task = (over: Partial<StoredTask> = {}): StoredTask => ({
  id: "tsk_1",
  ownerId: "u1",
  sandboxId: "sbx-1",
  sessionId: "sess-1",
  cwd: "/home/dev",
  harness: "pi",
  status: "idle",
  title: "Fix it",
  source: "mcp",
  turnCount: 1,
  lastPrompt: "Fix it",
  lastReply: "done",
  createdAt: "2026-11-05T10:00:00.000Z",
  updatedAt: "2026-11-05T10:05:00.000Z",
  ...over,
});

describe("DrizzleTaskStore", () => {
  let store: DrizzleTaskStore;
  beforeEach(() => {
    useTestDatabase();
    store = new DrizzleTaskStore();
  });

  test("upsert round-trips and replaces", () => {
    store.upsert(
      task({
        result: { branch: "main", commitsAhead: 0, capturedAt: "t" },
      }),
    );
    store.upsert(task({ status: "failed", lastError: "boom" }));
    expect(store.get("tsk_1")).toMatchObject({
      status: "failed",
      lastError: "boom",
    });
    store.upsert(task({ result: { branch: "main", capturedAt: "t" } }));
    expect(store.get("tsk_1")?.result?.branch).toBe("main");
    expect(store.get("tsk_1")?.lastError).toBeUndefined();
  });

  test("lists newest first with filters", () => {
    store.upsert(task({ id: "a", createdAt: "2026-11-05T09:00:00.000Z" }));
    store.upsert(task({ id: "b", sandboxId: "sbx-2", status: "running" }));
    expect(store.list({}).map((t) => t.id)).toEqual(["b", "a"]);
    expect(store.list({ sandboxIds: ["sbx-1"] }).map((t) => t.id)).toEqual([
      "a",
    ]);
    expect(store.list({ status: "running" }).map((t) => t.id)).toEqual(["b"]);
    expect(store.list({ sandboxIds: [] })).toEqual([]);
    expect(store.list({ limit: 1 })).toHaveLength(1);
  });

  test("prunes stale rows and messages, never a project's or a new one", () => {
    const old = "2026-10-01T00:00:00.000Z";
    store.upsert(task({ id: "recent" }));
    store.upsert(task({ id: "stale", updatedAt: old }));
    store.upsert(task({ id: "session", updatedAt: old, projectId: "p1" }));
    // An opening session has no row yet.
    for (const taskId of ["stale", "session", "opening"]) {
      setSystemTime(
        new Date(taskId === "opening" ? "2026-11-02T00:00:00.000Z" : old),
      );
      store.addMessage({
        messageId: `m-${taskId}`,
        taskId,
        text: "hi",
        actor: { kind: "supervisor" },
        trust: "instruction",
      });
    }

    setSystemTime();
    store.deleteUpdatedBefore("2026-11-01T00:00:00.000Z");

    expect(
      store
        .list({})
        .map((t) => t.id)
        .sort(),
    ).toEqual(["recent", "session"]);
    expect(store.queuedMessages().map((m) => m.messageId)).toEqual([
      "m-session",
      "m-opening",
    ]);
  });
});
