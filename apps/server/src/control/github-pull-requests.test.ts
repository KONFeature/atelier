import { describe, expect, test } from "bun:test";
import { GitHubPullRequests } from "./github-pull-requests.ts";

const REF = { owner: "acme", repo: "app", number: 7 };

type Routes = Record<string, unknown>;

/** Answers by the path's last segment, and records path + token. */
function setup(routes: Routes, token: string | undefined = "tok") {
  const calls: { path: string; auth: string | null }[] = [];
  const github = new GitHubPullRequests(
    { token: async (id) => (id === "u" ? token : undefined) },
    async (input, init) => {
      const { pathname } = new URL(input);
      calls.push({
        path: pathname,
        auth: new Headers(init?.headers).get("authorization"),
      });
      const body = routes[pathname.split("/").at(-1) as string];
      return body instanceof Response
        ? (body.clone() as Response)
        : Response.json(body);
    },
  );
  return { github, calls };
}

const pull = (state = "open", merged = false) => ({
  html_url: "https://github.com/acme/app/pull/7",
  state,
  merged,
  merged_at: merged ? "2026-01-02T00:00:00Z" : null,
  head: { sha: "abc" },
});

const routes = (
  runs: [string, string | null][] = [],
  status = { state: "pending", total_count: 0 },
): Routes => ({
  "7": pull(),
  "check-runs": {
    check_runs: runs.map(([status, conclusion]) => ({ status, conclusion })),
  },
  status,
});

describe("GitHubPullRequests.read", () => {
  test("combines check runs and statuses", async () => {
    const cases = [
      [routes(), "none"],
      [routes([["completed", "skipped"]]), "passing"],
      [routes([["in_progress", null]]), "pending"],
      [
        routes([
          ["queued", null],
          ["completed", "timed_out"],
        ]),
        "failing",
      ],
      [
        routes([["completed", "success"]], {
          state: "failure",
          total_count: 1,
        }),
        "failing",
      ],
    ] as const;
    for (const [given, checks] of cases) {
      const { github } = setup(given);
      expect(await github.read("u", REF)).toMatchObject({
        state: "open",
        checks,
      });
    }
  });

  test("reports merged, and uses only the owner's token", async () => {
    const { github, calls } = setup({
      ...routes(),
      "7": pull("closed", true),
    });
    expect(await github.read("u", REF)).toMatchObject({
      state: "merged",
      mergedAt: "2026-01-02T00:00:00Z",
    });
    expect(calls.every((c) => c.auth === "Bearer tok")).toBe(true);
    const before = calls.length;
    expect(await github.read("someone-else", REF)).toBeUndefined();
    expect(calls).toHaveLength(before);
  });

  test("keeps state and merged when checks are forbidden", async () => {
    const denied = new Response("", { status: 403 });
    const failed = { state: "failure", total_count: 1 };
    const cases = [
      [{ "check-runs": denied }, "unknown"],
      [{ status: new Response("", { status: 404 }) }, "unknown"],
      [{ "check-runs": denied, status: denied }, "unknown"],
      [{ "check-runs": denied, status: failed }, "failing"],
      [{ "check-runs": new Response("", { status: 429 }) }, undefined],
    ] as const;
    for (const [override, checks] of cases) {
      const { github } = setup({
        ...routes([["completed", "success"]]),
        "7": pull("closed", true),
        ...override,
      });
      const view = await github.read("u", REF);
      expect(view?.checks).toBe(checks);
      expect(view?.state).toBe(checks && "merged");
    }
  });

  test("is undefined on rate limits, errors and junk", async () => {
    for (const response of [
      new Response("", {
        status: 403,
        headers: { "x-ratelimit-remaining": "0" },
      }),
      new Response("", { status: 429 }),
      new Response("", { status: 404 }),
      new Response("<html>"),
    ]) {
      const { github } = setup({ "7": response });
      expect(await github.read("u", REF)).toBeUndefined();
      expect(await github.comments("u", REF)).toBeUndefined();
    }
  });
});

describe("GitHubPullRequests.comments", () => {
  test("merges reviews, inline and conversation comments", async () => {
    const user = { login: "ann", type: "User" };
    const base = { user, author_association: "MEMBER" };
    const inline = {
      ...base,
      id: 2,
      body: "nit",
      path: "a.ts",
      line: null,
      original_line: 4,
      pull_request_review_id: 1,
      created_at: "2026-01-01T00:00:00Z",
    };
    const issue = {
      ...base,
      user: { login: "ci", type: "Bot" },
      id: 3,
      body: "hi",
      created_at: "2026-01-03T00:00:00Z",
    };
    const { github } = setup({
      reviews: [
        {
          ...base,
          id: 1,
          body: "fix",
          submitted_at: "2026-01-02T00:00:00Z",
        },
        { ...base, id: 4, body: "", submitted_at: "2026-01-02T00:00:00Z" },
      ],
      // Both comment endpoints end in `comments`: route by id below.
      comments: [inline],
    });
    const got = await github.comments("u", REF);
    expect(got?.slice(0, 2)).toMatchObject([
      { id: "review:1", body: "fix", bot: false },
      {
        id: "review_comment:2",
        path: "a.ts",
        line: 4,
        createdAt: "2026-01-02T00:00:00Z",
      },
    ]);
    const bot = setup({ reviews: [], comments: [issue] });
    expect((await bot.github.comments("u", REF))?.at(-1)).toMatchObject({
      id: "issue_comment:3",
      bot: true,
    });
  });
});
