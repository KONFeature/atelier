import { describe, expect, test } from "bun:test";
import {
  type PullRequestReader,
  PullRequests,
  type SandboxExec,
} from "./pull-requests.ts";

const URL_OK = "https://github.com/Acme/App/pull/7";

const noReader: PullRequestReader = {
  read: async () => undefined,
  comments: async () => undefined,
};

function finder(stdout: string) {
  const commands: string[] = [];
  const exec: SandboxExec = async (_id, request) => {
    commands.push(request.command);
    return { exitCode: 0, stdout };
  };
  const prs = new PullRequests(exec, noReader);
  const find = (repoUrl: string, branch = "atelier/p/main") =>
    prs.find({ sandboxId: "s", cwd: "/w", repoUrl, branch });
  return { commands, find };
}

const answer = (url: string, number = 7) => JSON.stringify({ url, number });

describe("PullRequests.find", () => {
  test("matches https and ssh repo URLs, ignoring case", async () => {
    const { find } = finder(answer(URL_OK));
    for (const repo of [
      "https://github.com/acme/app",
      "https://github.com/acme/app.git",
      "git@github.com:ACME/APP.git",
      "ssh://git@github.com/acme/app.git",
    ]) {
      expect(await find(repo)).toEqual({ url: URL_OK, number: 7 });
    }
  });

  test("refuses any other URL the sandbox answers", async () => {
    for (const url of [
      "https://github.com/acme/other/pull/7",
      "https://github.com/evil/app/pull/7",
      "https://github.com.evil.io/acme/app/pull/7",
      "https://evil.io/github.com/acme/app/pull/7",
      "https://x@github.com/acme/app/pull/7",
      "http://github.com/acme/app/pull/7",
      "https://github.com/acme/app/pull/7/../../../evil/app/pull/7",
      "https://github.com/acme/app/pull/7?x=1",
      "https://github.com/../app/pull/7",
    ]) {
      const { find } = finder(answer(url));
      expect(await find("https://github.com/acme/app")).toBeUndefined();
    }
  });

  test("ignores junk, a mismatched number and non-GitHub repos", async () => {
    const repo = "https://github.com/acme/app";
    expect(await finder("").find(repo)).toBeUndefined();
    expect(await finder("null").find(repo)).toBeUndefined();
    expect(await finder(answer(URL_OK, 8)).find(repo)).toBeUndefined();
    expect(
      await finder(answer(URL_OK)).find("https://gitlab.com/acme/app"),
    ).toBeUndefined();
  });

  test("quotes a hostile branch and keeps it out of gh's flags", async () => {
    const { commands, find } = finder(answer(URL_OK));
    await find("https://github.com/acme/app", "--web';rm -rf /;'$(id)");
    expect(commands[0]).toStartWith(
      "gh pr view --json url,number -- '--web'\\'';rm -rf /;'\\''$(id)' | head",
    );
    expect(await find("https://github.com/acme/app", "12")).toBeUndefined();
    expect(commands).toHaveLength(1);
  });

  test("is undefined when the sandbox cannot run it", async () => {
    const prs = new PullRequests(async () => {
      throw new Error("stopped");
    }, noReader);
    expect(
      await prs.find({
        sandboxId: "s",
        cwd: "/w",
        repoUrl: "https://github.com/acme/app",
        branch: "b",
      }),
    ).toBeUndefined();
  });
});

describe("PullRequests.comments", () => {
  const comment = (i: number, association: string, bot = false) => ({
    id: `issue_comment:${i}`,
    author: "a",
    association,
    bot,
    body: "x".repeat(20_000),
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
  });

  test("applies trust, the caps and since", async () => {
    const all = [
      comment(3, "COLLABORATOR"),
      comment(1, "OWNER"),
      comment(2, "CONTRIBUTOR"),
      comment(4, "MEMBER", true),
      ...Array.from({ length: 60 }, (_, i) => comment(i + 5, "NONE")),
    ];
    const prs = new PullRequests(async () => ({ exitCode: 0, stdout: "" }), {
      ...noReader,
      comments: async () => all,
    });
    const got = await prs.comments({
      ownerId: "u",
      url: URL_OK,
      since: comment(2, "").createdAt,
    });
    expect(got).toHaveLength(50);
    expect(got.slice(0, 3).map((c) => c.trusted)).toEqual([false, true, false]);
    expect(got[0]?.id).toBe("issue_comment:2");
    expect(got[0]?.body).toHaveLength(10_000);
  });

  test("moves past more than 50 comments sharing a timestamp", async () => {
    const tied = Array.from({ length: 60 }, (_, i) => ({
      ...comment(1, "NONE"),
      id: `review_comment:${i}`,
    }));
    const prs = new PullRequests(async () => ({ exitCode: 0, stdout: "" }), {
      ...noReader,
      comments: async () => [...tied, comment(2, "NONE"), comment(3, "NONE")],
    });
    const input = { ownerId: "u", url: URL_OK };
    const first = await prs.comments(input);
    expect(first).toHaveLength(60);
    const second = await prs.comments({
      ...input,
      since: first.at(-1)?.createdAt,
    });
    expect(second.at(-1)?.id).toBe("issue_comment:2");
  });

  test("never reaches GitHub for a URL that is not a pull request", async () => {
    const prs = new PullRequests(async () => ({ exitCode: 0, stdout: "" }), {
      read: () => Promise.reject(new Error("called")),
      comments: () => Promise.reject(new Error("called")),
    });
    const input = { ownerId: "u", url: "https://evil.io/a/b/pull/1" };
    expect(await prs.read(input)).toBeUndefined();
    expect(await prs.comments(input)).toEqual([]);
  });
});
