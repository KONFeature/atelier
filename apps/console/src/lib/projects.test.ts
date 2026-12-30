import { describe, expect, test } from "bun:test";
import type { ProjectEventView } from "@atelier/spec";
import {
  checksDraft,
  describeEvent,
  draftedChecks,
  isQuietRun,
  mergeState,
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
    expect(mission({ maxAttempts: 3 })).toBe("set the mission");
    expect(mission(null)).toBe("removed the mission");
  });

  test("names a started session without printing its prompt", () => {
    const started = event(
      "message",
      { role: "build", title: "API", text: "long prompt" },
      coordinator,
      "t1",
    );
    expect(describeEvent(started)).toMatchObject({
      what: "asked for a new session",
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
