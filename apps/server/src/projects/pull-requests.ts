/**
 * A session's pull request: found by `gh` in its sandbox, read from GitHub
 * with the owner's token. The sandbox is agent-controlled, so its answer only
 * counts when it names the project's own repository.
 */
import { type PullRequestView, repoKey } from "@atelier/spec";

const FIND_TIMEOUT_MS = 20_000;
const FIND_OUTPUT_BYTES = 4_096;
const BODY_CHARS = 10_000;
const MAX_COMMENTS = 50;
const TRUSTED = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

interface PullRequestRef {
  owner: string;
  repo: string;
  number: number;
}

/** A comment as GitHub reports it, before the trust and size rules. */
interface GitHubComment {
  id: string;
  author: string;
  association: string;
  bot: boolean;
  body: string;
  path?: string;
  line?: number;
  createdAt: string;
}

export interface PullRequestState extends PullRequestView {
  mergedAt: string | null;
}

/** Both methods answer undefined when GitHub can't be read. */
export interface PullRequestReader {
  read(
    ownerId: string,
    ref: PullRequestRef,
  ): Promise<PullRequestState | undefined>;
  comments(
    ownerId: string,
    ref: PullRequestRef,
    since?: string,
  ): Promise<GitHubComment[] | undefined>;
}

export type SandboxExec = (
  sandboxId: string,
  request: {
    command: string;
    cwd: string;
    timeoutMs: number;
    user: "dev";
  },
) => Promise<{ exitCode: number; stdout: string }>;

export interface PullRequestComment {
  id: string;
  author: string;
  trusted: boolean;
  body: string;
  path?: string;
  line?: number;
  createdAt: string;
}

const NAME = "(?!\\.{1,2}(?:[/]|$))[A-Za-z0-9_.-]{1,100}";
const PR_URL = new RegExp(
  `^https://github\\.com/(${NAME})/(${NAME})/pull/([1-9]\\d{0,9})$`,
  "i",
);
const REPO_URL = new RegExp(
  `^(?:https://(?:[^/@\\s]+@)?github\\.com/|ssh://git@github\\.com/|git@github\\.com:)(${NAME})/(${NAME}?)(?:\\.git)?/?$`,
  "i",
);

function parsePullRequestUrl(url: string): PullRequestRef | undefined {
  const [, owner, repo, number] = PR_URL.exec(url) ?? [];
  if (!owner || !repo) return undefined;
  return { owner, repo, number: Number(number) };
}

/** Whether the pull request at `url` is one of the repo. */
export function isPullOf(url: string, repoUrl: string): boolean {
  return repoKey(url.replace(/\/pull\/\d+$/, "")) === repoKey(repoUrl);
}

function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

export class PullRequests {
  constructor(
    private readonly exec: SandboxExec,
    private readonly github: PullRequestReader,
  ) {}

  async find(input: {
    sandboxId: string;
    cwd: string;
    repoUrl: string;
    branch: string;
  }): Promise<{ url: string; number: number } | undefined> {
    const [, owner, repo] = REPO_URL.exec(input.repoUrl) ?? [];
    // `gh pr view 12` means pull request 12, not a branch called "12".
    if (!owner || !repo || /^#?\d*$/.test(input.branch)) return undefined;
    try {
      const { stdout } = await this.exec(input.sandboxId, {
        command: `gh pr view --json url,number -- ${shellQuote(input.branch)} | head -c ${FIND_OUTPUT_BYTES}`,
        cwd: input.cwd,
        timeoutMs: FIND_TIMEOUT_MS,
        user: "dev",
      });
      const found = JSON.parse(stdout) as { url?: unknown; number?: unknown };
      if (typeof found.url !== "string") return undefined;
      const ref = parsePullRequestUrl(found.url);
      if (
        !ref ||
        ref.number !== found.number ||
        ref.owner.toLowerCase() !== owner.toLowerCase() ||
        ref.repo.toLowerCase() !== repo.toLowerCase()
      ) {
        return undefined;
      }
      return { url: found.url, number: ref.number };
    } catch {
      // No pull request (empty output), or a sandbox that can't run it.
      return undefined;
    }
  }

  async read(input: {
    ownerId: string;
    url: string;
  }): Promise<PullRequestState | undefined> {
    const ref = parsePullRequestUrl(input.url);
    return ref && this.github.read(input.ownerId, ref);
  }

  /** Oldest first, created at or after `since`: dedupe by id. Goes over 50
   * rather than split a timestamp, so the last one can be the next `since`. */
  async comments(input: {
    ownerId: string;
    url: string;
    since?: string;
  }): Promise<PullRequestComment[]> {
    const ref = parsePullRequestUrl(input.url);
    if (!ref) return [];
    const all = await this.github.comments(input.ownerId, ref, input.since);
    const since = input.since ? Date.parse(input.since) : 0;
    const sorted = (all ?? [])
      .filter((c) => Date.parse(c.createdAt) >= since)
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    const times = sorted.map((c) => Date.parse(c.createdAt));
    // 50 or more already at `since`: reach the next timestamp to move on.
    const next = times.findIndex((time) => time > since);
    const last = times[Math.max(MAX_COMMENTS - 1, next)] ?? Infinity;
    return sorted
      .filter((c) => Date.parse(c.createdAt) <= last)
      .map(({ association, bot, body, ...comment }) => ({
        ...comment,
        trusted: !bot && TRUSTED.has(association),
        body: body.slice(0, BODY_CHARS),
      }));
  }
}
