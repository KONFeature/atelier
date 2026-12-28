/**
 * Pull request reads with the owner's own token. Every failure (no token,
 * rate limit, outage) answers undefined: the caller polls again later.
 */
import type { PullRequestView } from "@atelier/spec";
import { createChildLogger } from "../shared/lib/logger.ts";
import type { GitCredentialService } from "./git-credentials.ts";
import { type FetchLike, githubApiGet } from "./github-api.ts";

const log = createChildLogger("github-pull-requests");

const PER_PAGE = 100;
const MAX_PAGES = 5;
const PASSED = new Set(["success", "neutral", "skipped"]);

interface Ref {
  owner: string;
  repo: string;
  number: number;
}

interface RawComment {
  id: number;
  user: { login: string; type: string } | null;
  author_association: string;
  body: string | null;
  created_at: string;
}

interface RawReviewComment extends RawComment {
  path: string;
  line: number | null;
  original_line: number | null;
  pull_request_review_id: number | null;
}

interface RawReview extends Omit<RawComment, "created_at"> {
  submitted_at?: string | null;
}

class GitHubError extends Error {
  override name = "GitHubError";
  constructor(
    readonly status: number,
    readonly rateLimited: boolean,
  ) {
    super(`GitHub ${status}`);
  }
}

/** A token that may not see checks (an App without the permission). */
function unreadable(err: unknown): undefined {
  if (
    err instanceof GitHubError &&
    !err.rateLimited &&
    (err.status === 403 || err.status === 404)
  ) {
    return undefined;
  }
  throw err;
}

interface RawCheckRun {
  status: string;
  conclusion: string | null;
}

function toComment(kind: string, raw: RawComment | RawReview, at: string) {
  return {
    id: `${kind}:${raw.id}`,
    author: raw.user?.login ?? "ghost",
    association: raw.author_association,
    bot: raw.user?.type !== "User",
    body: raw.body ?? "",
    createdAt: at,
  };
}

export class GitHubPullRequests {
  constructor(
    private readonly credentials: Pick<GitCredentialService, "token">,
    private readonly fetch?: FetchLike,
  ) {}

  read(
    ownerId: string,
    ref: Ref,
  ): Promise<(PullRequestView & { mergedAt: string | null }) | undefined> {
    return this.guard(ownerId, ref, async (get, list) => {
      const repo = `/repos/${ref.owner}/${ref.repo}`;
      const pull = await get<{
        html_url: string;
        state: string;
        merged: boolean;
        merged_at: string | null;
        head: { sha: string };
      }>(`${repo}/pulls/${ref.number}`);
      const commit = `${repo}/commits/${encodeURIComponent(pull.head.sha)}`;
      const [runs, status] = await Promise.all([
        list<RawCheckRun>(`${commit}/check-runs`, "check_runs").catch(
          unreadable,
        ),
        get<{ state: string; total_count: number }>(`${commit}/status`).catch(
          unreadable,
        ),
      ]);
      const states: string[] = (runs ?? []).map((run) =>
        run.status !== "completed"
          ? "pending"
          : PASSED.has(run.conclusion ?? "")
            ? "success"
            : "failure",
      );
      // With no status at all, GitHub still says "pending".
      if (status && status.total_count > 0) states.push(status.state);
      return {
        url: pull.html_url,
        number: ref.number,
        state: pull.merged
          ? "merged"
          : pull.state === "open"
            ? "open"
            : "closed",
        mergedAt: pull.merged_at,
        checks: states.some((s) => s === "failure" || s === "error")
          ? "failing"
          : !runs || !status
            ? "unknown"
            : states.includes("pending")
              ? "pending"
              : states.length > 0
                ? "passing"
                : "none",
      };
    });
  }

  /** Review summaries, inline comments and conversation comments. */
  comments(ownerId: string, ref: Ref, since?: string) {
    return this.guard(ownerId, ref, async (_get, list) => {
      const repo = `/repos/${ref.owner}/${ref.repo}`;
      const from = since ? `?since=${encodeURIComponent(since)}` : "";
      const [reviews, inline, issue] = await Promise.all([
        list<RawReview>(`${repo}/pulls/${ref.number}/reviews`),
        list<RawReviewComment>(
          `${repo}/pulls/${ref.number}/comments?sort=created&direction=desc`,
        ),
        list<RawComment>(`${repo}/issues/${ref.number}/comments${from}`),
      ]);
      // A drafted inline comment keeps its draft date: it appears when its
      // review is submitted.
      const submitted = new Map(reviews.map((r) => [r.id, r.submitted_at]));
      return [
        ...reviews.flatMap((r) =>
          r.body && r.submitted_at
            ? [toComment("review", r, r.submitted_at)]
            : [],
        ),
        ...inline.map((c) => {
          const line = c.line ?? c.original_line;
          const at = submitted.get(c.pull_request_review_id ?? 0);
          return {
            ...toComment("review_comment", c, at ?? c.created_at),
            path: c.path,
            ...(line ? { line } : {}),
          };
        }),
        ...issue.map((c) => toComment("issue_comment", c, c.created_at)),
      ];
    });
  }

  private async guard<T>(
    ownerId: string,
    ref: Ref,
    run: (
      get: <R>(path: string) => Promise<R>,
      list: <R>(path: string, key?: string) => Promise<R[]>,
    ) => Promise<T>,
  ): Promise<T | undefined> {
    const where = `${ref.owner}/${ref.repo}#${ref.number}`;
    try {
      const token = await this.credentials.token(ownerId);
      if (!token) return undefined;
      const get = async <R>(path: string): Promise<R> => {
        const response = await githubApiGet(token, path, this.fetch);
        if (response.ok) return (await response.json()) as R;
        const rateLimited =
          response.status === 429 ||
          (response.status === 403 &&
            (response.headers.get("x-ratelimit-remaining") === "0" ||
              response.headers.has("retry-after")));
        log.warn(
          { status: response.status, path },
          rateLimited ? "GitHub rate limit reached" : "GitHub API error",
        );
        throw new GitHubError(response.status, rateLimited);
      };
      const list = async <R>(path: string, key?: string): Promise<R[]> => {
        const items: R[] = [];
        const query = `${path}${path.includes("?") ? "&" : "?"}per_page=${PER_PAGE}`;
        for (let page = 1; page <= MAX_PAGES; page++) {
          const body = await get<unknown>(`${query}&page=${page}`);
          const batch = (
            key ? (body as Record<string, unknown>)[key] : body
          ) as R[];
          items.push(...batch);
          if (batch.length < PER_PAGE) break;
        }
        return items;
      };
      return await run(get, list);
    } catch (err) {
      log.warn(
        { pullRequest: where, reason: (err as Error).name },
        "could not read the pull request",
      );
      return undefined;
    }
  }
}
