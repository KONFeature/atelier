import { describe, expect, test } from "bun:test";
import type { InboxDetails, QuestionField } from "@atelier/spec";
import {
  answerValues,
  checksLabel,
  costLabel,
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
  const pr = (
    checks: "passing" | "none" | "unknown",
  ): InboxDetails["pullRequest"] => ({
    url: "https://github.com/o/r/pull/1",
    number: 1,
    state: "open",
    checks,
  });

  test("CI wins over the sandbox's own result", () => {
    expect(
      checksLabel({ pullRequest: pr("passing"), checksPassed: false })?.text,
    ).toBe("CI passed");
  });

  test("says when checks only ran in the sandbox, never as a success", () => {
    for (const details of [
      { checksPassed: true },
      { checksPassed: true, pullRequest: pr("none") },
    ]) {
      const label = checksLabel(details);
      expect(label?.text).toContain("only in the sandbox");
      expect(label?.variant).not.toBe("success");
    }
  });

  test("unreadable checks never read as passed", () => {
    expect(
      checksLabel({ pullRequest: pr("unknown"), checksPassed: true })?.text,
    ).toBe("CI checks not readable");
  });

  test("says when a pull request has no checks at all", () => {
    expect(checksLabel({ pullRequest: pr("none") })?.text).toBe(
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

test("ownPath keeps same-origin paths only", () => {
  const origin = "https://console.dev";
  expect(ownPath("/inbox/1?a=1", origin)).toBe("/inbox/1?a=1");
  expect(ownPath("//evil.dev/x", origin)).toBeUndefined();
  expect(ownPath("https://evil.dev", origin)).toBeUndefined();
  expect(ownPath("javascript:alert(1)", origin)).toBeUndefined();
  expect(ownPath(undefined, origin)).toBeUndefined();
});
