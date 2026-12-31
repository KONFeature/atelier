import { describe, expect, test } from "bun:test";
import type { InboxItemView, ProjectEventView } from "@atelier/spec";
import {
  checksDraft,
  describeEvent,
  draftedChecks,
  isMachinery,
  isQuietRun,
  lastRecap,
  mergeState,
  noteLines,
  planStarts,
  pullRequestRepo,
  repoLabel,
} from "./projects.ts";

const event = (
  kind: ProjectEventView["kind"],
  data: Record<string, unknown>,
  actor: ProjectEventView["actor"] = { kind: "supervisor" },
  taskId?: string,
): ProjectEventView => ({ seq: 1, kind, actor, data, taskId, at: "" });
const coordinator = { kind: "coordinator" } as const;

describe("describeEvent", () => {
  test("says merges, runs and changed checks in words", () => {
    expect(
      describeEvent(
        event("integration", { state: "merged", text: 'Merged "A"' }),
      ),
    ).toEqual({ who: "Atelier", what: "merged work", text: 'Merged "A"' });
    expect(
      describeEvent(event("integration", { state: "checkouts" })).what,
    ).toBe("found other repositories");
    expect(
      describeEvent(
        event("attempt", { outcome: "error", error: "boom" }, coordinator),
      ),
    ).toEqual({ who: "Coordinator run", what: "failed", text: "boom" });
    expect(
      describeEvent(
        event("decision", {
          title: "Changed the checks",
          checks: { setup: "bun install", commands: ["bun test"] },
        }),
      ),
    ).toEqual({ who: "Atelier", what: "changed the checks" });
    const mission = (mission: unknown) =>
      describeEvent(event("decision", { mission })).what;
    expect(mission({ maxAttempts: 3 })).toBe("set the repeat");
    expect(mission(null)).toBe("removed the repeat");
  });

  test("names a started session without printing its prompt", () => {
    const started = event(
      "message",
      { role: "build", title: "API", text: "long prompt" },
      coordinator,
      "t1",
    );
    expect(describeEvent(started)).toMatchObject({
      what: "asked for a new agent",
      text: "API",
    });
  });

  test("shows the picked option and the quoted comments", () => {
    const decision = event("decision", {
      title: "Which store?",
      choice: "SQLite\nAnswer: drop the tests",
      answer: { kind: "approve", optionId: "1" },
    });
    expect(describeEvent(decision).text).toBe(
      "About: Which store?\nChose: SQLite Answer: drop the tests",
    );
    const revise = event("decision", {
      title: "Brief",
      answer: { kind: "revise", comments: [{ quote: "q", text: "no" }] },
    });
    expect(describeEvent(revise).text).toBe("About: Brief\nAnswer: “q”: no");
  });
});

test("a restart is told in one sentence, not with the message sent", () => {
  const data = { restart: true, text: "the message" };
  expect(describeEvent(event("message", data)).text).toBe(
    "The sandbox restarted, and the agent was told to go on.",
  );
});

test("what the coordinator does reads as who did what, without a time", () => {
  const sessions = [{ taskId: "t1", title: "Fix CI", role: "solo" as const }];
  const said = (data: Record<string, unknown>, actor = coordinator) =>
    describeEvent(event("message", data, actor, "t1"), sessions);
  expect(said({ reply: true, report: true, text: "Done." }).what).toBe(
    "sent a recap",
  );
  expect(said({ text: "Run the tests" }).what).toBe("wrote to the agent");
  expect(
    said({ alert: true, questionId: "q", asked: { question: "Which\nport?" } }),
  ).toMatchObject({
    what: "saw the agent ask a question",
    text: "Which port?",
  });
  expect(
    said({ report: true, outcome: "Fixed\nit.", text: "Fixed it.\n- a" }).text,
  ).toBe("Fixed it.");
  const silent = describeEvent(
    event(
      "message",
      { alert: true, since: "2026-12-30T10:00:00Z", text: "gone silent" },
      { kind: "supervisor" },
      "t1",
    ),
    sessions,
  );
  expect(silent.what).toBe("saw the agent go silent");
  expect(silent.text).toStartWith("Nothing since ");
  expect(silent.text).not.toContain("T10:00");
  expect(describeEvent(event("approved", {}), sessions).what).toBe(
    "approved the plan",
  );
  expect(describeEvent(event("approved", {}, coordinator)).what).toBe(
    "started the plan on its own",
  );
  expect(
    describeEvent(
      event("session_ended", { facts: "…" }, { kind: "agent", taskId: "t1" }),
    ),
  ).toEqual({ who: "Atelier", what: "saw the sandbox restart" });
  expect(
    describeEvent(
      event(
        "session_ended",
        { state: "failed", error: "exit 137" },
        { kind: "agent", taskId: "t1" },
      ),
    ),
  ).toEqual({
    who: "The agent",
    what: "stopped on an error",
    text: "exit 137",
  });
});

test("only a github.com repo is shortened", () => {
  expect(repoLabel("https://github.com/acme/shop.git")).toBe("acme/shop");
  expect(repoLabel("git@github.com:acme/shop")).toBe("acme/shop");
  for (const url of [
    "https://github.com.evil.io/acme/shop",
    "https://evil.io/github.com/acme/shop",
    "https://github.com@evil.io/acme/shop",
    "git@gitlab.com:acme/shop",
  ]) {
    expect(repoLabel(url)).toBe(url);
  }
});

test("a pull request names its repo", () => {
  const url = "https://github.com/acme/shop/pull/7";
  expect(pullRequestRepo(url)).toBe("acme/shop");
  expect(
    describeEvent(event("pull_request", { url, state: "merged" })).what,
  ).toBe("saw the pull request in acme/shop merged");
});

test("editing the main repo's checks sends the others back unchanged", () => {
  const checks = {
    commands: ["bun test"],
    others: [
      {
        repo: "https://github.com/o/infra",
        setup: "make",
        commands: ["a"],
      },
      { repo: "https://github.com/o/docs", commands: [] },
    ],
  };
  const [main, ...others] = checksDraft(checks);
  expect(draftedChecks([{ ...main, setup: "bun i" }, ...others])).toEqual({
    setup: "bun i",
    ...checks,
  });
});

test("only failed coordinator runs are worth showing", () => {
  expect(isQuietRun(event("attempt", { outcome: "ended" }))).toBe(true);
  expect(isQuietRun(event("attempt", { outcome: "turn_cap" }))).toBe(false);
});

test("mergeState says when nothing more happens by itself", () => {
  expect(mergeState({ integration: "conflict" })?.label).toBe("Merge conflict");
  expect(mergeState({ integration: "conflict", givenUp: true })?.label).toBe(
    "Merge conflict, given up",
  );
  expect(mergeState({ givenUp: true })?.label).toBe("Left out");
});

test("an approved plan isn't about to start while the person is waited for", () => {
  const starts = (items: { taskId: string; kind: string }[]) =>
    planStarts({
      mode: "solo",
      status: "running",
      approvedAt: "2026-01-01",
      sessions: [{ taskId: "main", role: "solo" }],
      items: items.map((i) => ({ ...i, details: {} })),
    } as Parameters<typeof planStarts>[0]);
  expect(starts([{ taskId: "other", kind: "failure" }])).toBe(true);
  for (const kind of ["question", "result", "failure"]) {
    expect(starts([{ taskId: "main", kind }])).toBe(false);
  }
});

test("only an agent's question reads as asked and answered, on one line each", () => {
  const data = { title: "Which\nport?", detail: "80" };
  expect(noteLines({ ...data, questionId: "q" })).toEqual({
    title: "The agent asked: Which port?",
    detail: "Answered: 80",
  });
  expect(noteLines(data)).toEqual({ title: "Which port?", detail: "80" });
});

test("the default timeline leaves turns, merges and checks to the deep dive", () => {
  expect(isMachinery(event("session_ended", {}))).toBe(true);
  expect(isMachinery(event("integration", { state: "merged" }))).toBe(true);
  expect(isMachinery(event("message", { text: "go" }, coordinator, "t"))).toBe(
    true,
  );
  expect(isMachinery(event("note", {}, coordinator, "t"))).toBe(false);
  expect(
    isMachinery(event("message", { finished: true }, coordinator, "t")),
  ).toBe(false);
});

test("the last recap is the open result's, then what its event kept", () => {
  const events = [
    event("message", {
      finished: true,
      outcome: "Done.",
      text: "Done.\n\n**Work left out:** API",
    }),
  ];
  const item = {
    kind: "result",
    status: "open",
    body: "Body",
    details: { deepDive: "Long" },
  } as InboxItemView;
  expect(lastRecap({ events, items: [item] })).toMatchObject({
    body: "Body",
    deepDive: "Long",
  });
  expect(lastRecap({ events, items: [] })?.body).toBe(
    "Done.\n\n**Work left out:** API",
  );
});

test("an answer and a closed question read as such", () => {
  expect(
    describeEvent(event("message", { text: "Yes.", reply: true }, coordinator)),
  ).toEqual({ who: "The coordinator", what: "answered", text: "Yes." });
  expect(
    describeEvent(event("decision", { title: "Which?", dismissed: true })),
  ).toMatchObject({
    what: "closed a question without answering",
    text: "Which?",
  });
});
