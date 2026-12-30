import { describe, expect, test } from "bun:test";
import { parseReviewFile } from "./github-review.ts";
import { type EarlierReview, listedFiles } from "./prompt.ts";
import { auditedPaths, securityPrompt } from "./security.ts";

const HEAD = "1111111111111111111111111111111111111111";
const MODELS = ["p/m-1", "q/m-2"];

const prompt = (
  scope: "diff" | "delta" = "diff",
  options: { delta?: EarlierReview["delta"]; maxMinors?: number } = {},
) =>
  securityPrompt({
    repository: "o/r",
    number: 1,
    title: "t",
    description: "",
    mergeBase: "2222222222222222222222222222222222222222",
    head: HEAD,
    commits: [],
    totalCommits: 0,
    cwd: "/home/dev/r",
    minutes: 20,
    diffDir: "/home/dev/diff",
    diffSummary: "diff: 1 files",
    ...(options.delta
      ? {
          earlier: {
            head: HEAD,
            delta: options.delta,
            open: [],
            dismissed: [],
            conversation: [],
          },
        }
      : {}),
    subagents: false,
    instructions: [],
    models: MODELS,
    scope,
    maxMinors: options.maxMinors ?? 3,
    output: "/home/dev/security.json",
  });

describe("which changes trigger the audit", () => {
  const audited = (patterns: string[], ...names: string[]) =>
    auditedPaths(
      patterns,
      names.map((filename) => ({ filename, additions: 1, deletions: 0 })),
    );

  test("without patterns, any changed file, and nothing changed none", () => {
    expect(audited([], "README.md")).toBe(true);
    expect(audited([])).toBe(false);
  });

  test("any one matching file, dot directories included", () => {
    expect(audited(["src/**"], "docs/a.md", "src/a/b.ts")).toBe(true);
    expect(audited(["src/**"], "docs/a.md")).toBe(false);
    expect(audited(["**/*.yml"], ".github/workflows/ci.yml")).toBe(true);
    expect(audited([".github/**"], ".github/workflows/ci.yml")).toBe(true);
  });

  test("the last pattern matching a file wins", () => {
    const patterns = ["src/**", "!src/**/*.test.ts", "src/auth/**"];
    expect(audited(patterns, "src/a.test.ts")).toBe(false);
    expect(audited(patterns, "src/auth/a.test.ts")).toBe(true);
    expect(audited(patterns, "src/a.test.ts", "src/a.ts")).toBe(true);
    expect(audited(["!src/**", "src/**"], "src/a.ts")).toBe(true);
    expect(audited(["!docs/**"], "src/a.ts")).toBe(false);
  });

  test("a renamed file matches by either path", () => {
    const moved = listedFiles("R\t+0 -0\tlib/a.ts\t(was src/auth/a.ts)");
    expect(auditedPaths(["src/auth/**"], moved)).toBe(true);
    expect(auditedPaths(["lib/**"], moved)).toBe(true);
    expect(auditedPaths(["docs/**"], moved)).toBe(false);
  });
});

test("every model audits from one task file, in one call, in 70% of the time", () => {
  const task =
    "Read /home/dev/security-task.md in full first: it is your task.";
  expect(prompt()).toContain(
    `subagent({ async: false, timeoutMs: 840000, tasks: [{ agent: "reviewer", model: "p/m-1", task: "${task}" }, { agent: "reviewer", model: "q/m-2", task: "${task}" }] })`,
  );
});

test("reads the repository's security documents as they were before the PR", () => {
  expect(prompt()).toContain(
    "as it was at the merge base (`git show 2222222222222222222222222222222222222222:<path>`)",
  );
});

test("copying the output template claims no model's audit", () => {
  const template = JSON.parse(
    prompt()
      .split("nothing else in that file:\n\n")[1]
      ?.split("\n\n- `models`")[0] ?? "",
  );
  const [{ previous: _previous, ...finding }] = template.findings;
  finding.severity = "major";
  const parse = (found: object) => () =>
    parseReviewFile(
      JSON.stringify({ ...template, previous: [], findings: [found] }),
      "/home/dev/r",
      new Set(),
      "security",
      MODELS,
    );
  expect(parse(finding)).toThrow("findings[0].foundBy");
  expect(parse({ ...finding, foundBy: [] })).toThrow("`models`");
  expect(prompt()).toContain("among `p/m-1`, `q/m-2`.");
});

describe("a later review", () => {
  test("rules on the earlier findings, audits what changed, and reports no new minor one", () => {
    const text = prompt("delta", { delta: "written", maxMinors: 0 });
    expect(text).toContain("rule on each of its open findings at the head");
    expect(text).toContain(
      "audit what changed since (`/home/dev/diff/delta/`) in depth",
    );
    expect(text).toContain("Keep no new minor finding");
  });

  test("audits the whole PR when no audit covers the earlier one's head", () => {
    const text = prompt("diff", { delta: "written", maxMinors: 0 });
    expect(text).toContain("then audit the whole PR");
    expect(text).toContain("Point it to its patches in `/home/dev/diff/diff/`");
  });
});

test("keeps a pre-existing flaw's exploitation out of what may be public", () => {
  expect(prompt()).toContain("in which file, not how to exploit it");
});
