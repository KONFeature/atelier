import { describe, expect, test } from "bun:test";
import { parseGitResult } from "./task-result.ts";

const AT = "2026-11-05T10:00:00.000Z";

describe("parseGitResult", () => {
  test("reads every probe", () => {
    const out = [
      "branch=feat/x",
      "head=abc123",
      "ahead=2",
      "diff=3 files changed, 10 insertions(+), 1 deletion(-)",
      "new=       2",
    ].join("\n");
    expect(parseGitResult(out, AT)).toEqual({
      branch: "feat/x",
      headSha: "abc123",
      commitsAhead: 2,
      diffStat: "3 files changed, 10 insertions(+), 1 deletion(-), 2 new files",
      capturedAt: AT,
    });
  });

  test("a clean branch without upstream drops the empty probes", () => {
    expect(
      parseGitResult("branch=main\nhead=abc\nahead=\ndiff=\nnew=0\n", AT),
    ).toEqual({ branch: "main", headSha: "abc", capturedAt: AT });
  });

  test("a value the sandbox made huge is cut", () => {
    const out = `branch=${"b".repeat(5_000)}\nhead=abc`;
    expect(parseGitResult(out, AT)?.branch).toHaveLength(1_000);
  });

  test("outside a repo there is no result", () => {
    expect(parseGitResult("", AT)).toBeUndefined();
  });
});
