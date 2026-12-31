import { describe, expect, test } from "bun:test";
import type { PullRequestView, QuestionField } from "@atelier/spec";
import {
  answerValues,
  checksLabel,
  closedText,
  costLabel,
  eachLine,
  failureWords,
  ownPath,
  QUOTE_CHARS,
  quoteOf,
  reviseComments,
} from "./inbox.ts";

const field = (
  key: string,
  type: QuestionField["type"],
  required = false,
): QuestionField => ({ key, label: key, type, required });

test("an item made before items said why still reads Failed, with Retry", () => {
  expect(failureWords({})).toEqual({
    label: "Failed",
    mild: false,
    action: "Retry",
    prefill: "Try again.",
    summary: undefined,
  });
});

test("an item reads by what it says it is about", () => {
  expect(failureWords({ why: "silent" }).label).toBe("No activity");
  expect(failureWords({ why: "adopt" }).label).toBe("Plan not started");
  expect(failureWords({ why: "runs" }).action).toBe("Reply");
  expect(failureWords({ why: "checks" }).label).toBe("Checks can't run");
});

test("a turn that stopped early doesn't read as failed", () => {
  expect(failureWords({ ended: "incomplete" }).label).toBe("Stopped early");
  expect(failureWords({ ended: "failed", agentMessage: "…" })).toMatchObject({
    action: "Reply",
    prefill: "",
  });
  expect(failureWords({ ended: "failed" }).action).toBe("Retry");
  expect(eachLine("One.\nTwo.\n\n```\na\nb\n```\n")).toBe(
    "One.\n\nTwo.\n\n```\na\nb\n```\n",
  );
});

test("a refused message is sent again as it was written", () => {
  const words = failureWords({ why: "undelivered", message: "Check Firefox" });
  expect(words.action).toBe("Send again");
  expect(words.prefill).toBe("Check Firefox");
});

test("a review sends quoted comments, then the general one", () => {
  expect(
    reviseComments(
      [
        { quote: "a", text: " no " },
        { quote: "b", text: " " },
      ],
      "overall",
    ),
  ).toEqual([{ quote: "a", text: "no" }, { text: "overall" }]);
});

test("a long quote says it was shortened and fits the limit", () => {
  const quote = quoteOf("x".repeat(QUOTE_CHARS + 1));
  expect(quote).toHaveLength(QUOTE_CHARS);
  expect(quote.endsWith("…")).toBe(true);
});

describe("answerValues", () => {
  test("waits for required fields and drops empty and unknown ones", () => {
    const fields = [field("a", "select", true), field("b", "text")];
    expect(answerValues(fields, { b: "x" })).toBeUndefined();
    expect(answerValues(fields, { a: "1", b: "  ", old: "x" })).toEqual({
      a: "1",
    });
  });

  test("No is an answer, an empty selection isn't", () => {
    expect(answerValues([field("a", "boolean", true)], { a: false })).toEqual({
      a: false,
    });
    expect(
      answerValues([field("a", "multiselect", true)], { a: [] }),
    ).toBeUndefined();
  });

  test("nothing filled in is not an answer", () => {
    expect(answerValues([field("a", "text")], {})).toBeUndefined();
  });
});

describe("checksLabel", () => {
  type Checks = PullRequestView["checks"];
  const prs = (...all: Checks[]): PullRequestView[] =>
    all.map((checks, index) => ({
      url: `https://github.com/o/r${index}/pull/1`,
      number: 1,
      state: "open",
      checks,
    }));

  test("several pull requests read as the worst of them", () => {
    const summed = (...all: Checks[]) =>
      checksLabel({ pullRequests: prs(...all) })?.text;
    expect(summed("passing", "pending", "failing")).toBe("CI failed");
    expect(summed("unknown", "pending", "passing")).toBe("CI running");
    expect(summed("passing", "unknown")).toBe("CI checks not readable");
    expect(summed("passing", "passing")).toBe("CI passed");
    expect(summed("passing", "none")).toBe("No CI in some repos");
    expect(summed("none", "failing")).toBe("CI failed");
    expect(summed("none", "none")).toBe("No checks ran");
    const missingPullRequests = ["https://github.com/o/r1"];
    expect(
      checksLabel({ pullRequests: prs("passing"), missingPullRequests })?.text,
    ).toBe("No CI in some repos");
  });

  test("CI wins over the sandbox's own result", () => {
    expect(
      checksLabel({ pullRequests: prs("passing"), checksPassed: false })?.text,
    ).toBe("CI passed");
  });

  test("says when checks only ran in the sandbox, never as a success", () => {
    for (const details of [
      { checksPassed: true },
      { checksPassed: true, pullRequests: prs("none") },
    ]) {
      const label = checksLabel(details);
      expect(label?.text).toContain("only in the sandbox");
      expect(label?.variant).not.toBe("success");
    }
  });

  test("unreadable checks never read as passed", () => {
    expect(
      checksLabel({ pullRequests: prs("unknown"), checksPassed: true })?.text,
    ).toBe("CI checks not readable");
  });

  test("says when a pull request has no checks at all", () => {
    expect(checksLabel({ pullRequests: prs("none") })?.text).toBe(
      "No checks ran",
    );
    expect(checksLabel({})).toBeUndefined();
  });
});

test("an unknown cost is not zero", () => {
  expect(costLabel(null)).toBeUndefined();
  expect(costLabel(0)).toBe("$0.00 at list price");
  expect(costLabel(0.004)).toBe("<$0.01 at list price");
});

test("a sent-back plan promises a new version only until one came", () => {
  const item = {
    status: "answered" as const,
    answeredWith: "revise" as const,
    details: {},
    updatedAt: "2026-01-02",
  };
  const after = (kinds: "brief"[], approvedAt?: string) =>
    closedText(item, {
      mode: "coordinated",
      approvedAt,
      status: "running",
      events: ["2026-01-01", ...kinds.map(() => "2026-01-03")].map(
        (at, seq) => ({
          seq,
          at,
          kind: kinds[seq - 1] ?? "brief",
          actor: { kind: "supervisor" as const },
          data: {},
        }),
      ),
    });
  expect(after([])).toContain("new version");
  expect(after([], "2026-01-01")).toContain("new version");
  expect(after(["brief"])).toBe("This was answered.");
  expect(after([], "2026-01-03")).toBe("This was answered.");
});

test("ownPath keeps same-origin paths only", () => {
  const origin = "https://console.dev";
  expect(ownPath("/inbox/1?a=1", origin)).toBe("/inbox/1?a=1");
  expect(ownPath("//evil.dev/x", origin)).toBeUndefined();
  expect(ownPath("https://evil.dev", origin)).toBeUndefined();
  expect(ownPath("javascript:alert(1)", origin)).toBeUndefined();
  expect(ownPath(undefined, origin)).toBeUndefined();
});
