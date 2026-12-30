import { beforeEach, describe, expect, test } from "bun:test";
import type { CreateProjectRequest } from "@atelier/spec";
import { InboxStore, type NewItem } from "./inbox.store.ts";
import { checkAnswer, decodeAttachments, titleOf } from "./launch.ts";
import { ProjectStore, transaction } from "./project.store.ts";
import { createHarness, useProjectsDatabase } from "./projects.test-support.ts";

beforeEach(useProjectsDatabase);

const item = (patch: Partial<NewItem> = {}): NewItem => ({
  id: "itm_1",
  orgId: "org",
  ownerId: "owner",
  projectId: null,
  taskId: "t",
  questionId: null,
  kind: "result",
  dedupeKey: "result:t",
  title: "Title",
  body: "Body",
  details: { branch: "main", costUsd: 1 },
  ...patch,
});

describe("inbox store", () => {
  const store = new InboxStore();

  test("a content change bumps the revision, cost and pull request don't", () => {
    expect(store.put(item())).toBe("created");
    expect(store.put(item())).toBe("unchanged");
    expect(store.put(item({ details: { branch: "main", costUsd: 2 } }))).toBe(
      "updated",
    );
    expect(store.get("itm_1")?.revision).toBe(1);
    const pullRequests = [
      {
        url: "https://github.com/a/b/pull/1",
        number: 1,
        state: "open" as const,
        checks: "passing" as const,
      },
    ];
    store.put(item({ details: { branch: "main", costUsd: 2, pullRequests } }));
    // A sync that knows nothing of the pull request keeps it.
    store.put(item({ body: "New", details: { branch: "main", costUsd: 2 } }));
    expect(store.get("itm_1")).toMatchObject({
      revision: 2,
      details: { pullRequests },
    });
  });

  test("an open result that turns out to ask something becomes a question", () => {
    store.put(item());
    store.put(item({ kind: "question", details: { report: true } }));
    expect(store.get("itm_1")).toMatchObject({
      kind: "question",
      revision: 2,
    });
  });

  test("one open item per dedupe key, and a closed one stays closed", () => {
    store.put(item());
    store.put(item({ id: "itm_2" }));
    expect(store.open().map((i) => i.id)).toEqual(["itm_2"]);
    expect(store.close("itm_2", "dismissed")).toBe(true);
    expect(store.put(item({ id: "itm_2", body: "Again" }))).toBe("unchanged");
    expect(store.open()).toEqual([]);
  });

  test("a close names the revision seen, and only one wins", () => {
    store.put(item());
    store.put(item({ body: "New" }));
    expect(store.close("itm_1", "answered", { revision: 1 })).toBe(false);
    expect(store.close("itm_1", "answered", { revision: 2 })).toBe(true);
    expect(store.close("itm_1", "answered", { revision: 2 })).toBe(false);
  });
});

describe("project store", () => {
  test("an event key is written once, and a failed transaction leaves nothing", () => {
    const store = new ProjectStore();
    const event = {
      kind: "budget",
      actor: { kind: "supervisor" },
      key: "k",
    } as const;
    expect(store.addEvent("p", event)).toBe(true);
    expect(store.addEvent("p", event)).toBe(false);
    expect(() =>
      transaction(() => {
        store.addEvent("p", { ...event, key: "other" });
        throw new Error("crash");
      }),
    ).toThrow("crash");
    expect(store.events("p", 10)).toHaveLength(1);
  });

  test("a launch with a bad attachment stores nothing", () => {
    const { projects } = createHarness().boot();
    const launch = (attachments: CreateProjectRequest["attachments"]) =>
      projects.launch(
        { prompt: "x", autonomy: "medium", attachments },
        { ownerId: "owner", orgId: "org" },
      );
    expect(() =>
      launch([{ name: "a", mediaType: "text/plain", content: "not base64!" }]),
    ).toThrow("base64");
    expect(projects.list({})).toEqual([]);
  });
});

describe("launch input", () => {
  test.each([
    ["\n\n# Fix the *login*\nmore", "Fix the *login*"],
    ["---\n- item one", "item one"],
    ["```\n", "fallback"],
  ])("the title of %j", (prompt, title) => {
    expect(titleOf(prompt, "fallback")).toBe(title);
  });

  test("a long title is cut", () => {
    expect(titleOf("x".repeat(500), "")).toHaveLength(80);
  });

  test("attachments over the limit are refused", () => {
    const content = Buffer.alloc(5 * 1024 * 1024 + 1).toString("base64");
    expect(() =>
      decodeAttachments("p", [{ name: "a", mediaType: "a/b", content }]),
    ).toThrow("5 MB");
  });

  test("an answer only holds what the question asked", () => {
    const fields = [
      {
        key: "pick",
        label: "Pick",
        type: "select" as const,
        options: [{ value: "a", label: "A" }],
        required: true,
      },
      { key: "why", label: "Why", type: "text" as const },
    ];
    checkAnswer(fields, { pick: "a", why: "" });
    checkAnswer(fields, { pick: "something else" });
    for (const values of [
      {},
      { pick: "" },
      { why: "because" },
      { pick: true },
      { pick: "a", other: "x" },
    ]) {
      expect(() => checkAnswer(fields, values as never)).toThrow();
    }
  });
});
