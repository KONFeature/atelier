/**
 * Where a coordinated project stands: its sessions, those not started yet
 * included, and what was merged and checked. Read from its events, so there is
 * nothing else to keep in step.
 */
import { posix } from "node:path";
import {
  type InboxAnswer,
  OPEN_PULL_REQUEST,
  type ProjectChecks,
  type ProjectNote,
  type ProjectSessionView,
  type RepoChecks,
  repoKey,
  repoShortName,
  type TaskRole,
} from "@atelier/spec";
import type {
  ProjectTasks,
  TaskSnapshot,
  TaskState,
} from "../sessions/index.ts";
import { branchName, type Standing } from "./integration.ts";
import type { Project, ProjectEvent, ProjectStore } from "./project.store.ts";
import { isPullOf } from "./pull-requests.ts";
import { isBusy } from "./status.ts";

/** The event that asks for a session: it is started from there. */
export const requestKey = (taskId: string) => `session:${taskId}`;
export const startedKey = (taskId: string) => `started:${taskId}`;
/** The end of a session that never started. */
export const neverStartedKey = (taskId: string) => `ended:${taskId}:0`;

/** `data` of a request event. */
export interface SessionRequest extends Record<string, unknown> {
  role: Exclude<TaskRole, "solo">;
  title: string;
  /** The coordinator's own words: the rest is added when it starts. */
  text: string;
  /** Names its branch and worktree; explorers use the main checkout. */
  builder?: number;
  /** Where it works, when not in the main repo: the URL of a `Checkout`. */
  repo?: string;
}

/** A clone next to the main repo. All of it was read before any agent ran:
 * nothing git says there later can be trusted. */
export interface Checkout {
  url: string;
  /** Absolute. */
  dir: string;
  branch?: string;
  head: string;
}

/** `data` of an `integration` event about a session: the outcome for what it
 * had done by the end of `turn`. */
export interface IntegrationRecord extends Record<string, unknown> {
  state:
    | "merged"
    | "conflict"
    | "check_failed"
    | "uncommitted"
    | "environment"
    /** The coordinator stopped it, or a mission's round left it out. */
    | "dropped";
  turn: number;
  /** Nothing more happens by itself. */
  givenUp?: true;
  /** Merged before, and nothing new since. */
  unchanged?: true;
  /** `uncommitted`: it changed nothing at all. */
  empty?: true;
  /** `merged`: the project branch after it, the checks it had to pass, and
   * those left out because they failed before. */
  head?: string;
  /** `merged`: where the project branch was before. */
  onto?: string;
  checks?: RepoChecks;
  /** Those of the other repos, run next to them. */
  setups?: string[];
  skipped?: string[];
  /** Where the other repos of the sandbox stood during these checks. */
  beside?: Standing[];
  foreignTests?: string[];
  /** In a mission's measured round: its number, what the measure printed, and
   * why the work is left out, in fixed words. */
  round?: number;
  value?: number;
  reason?: string;
  text: string;
}

/** `data` of an `integration` event about the project branch itself. */
export interface CheckRun extends Record<string, unknown> {
  state: "checked";
  /** Absent for the main one. */
  repo?: string;
  checks: RepoChecks;
  /** Those of the other repos, run next to them. */
  setups?: string[];
  /** Absent with an `error`: they could not run. */
  head?: string;
  /** Where the other repos of the sandbox stood. */
  beside?: Standing[];
  failing: string[];
  error?: string;
  /** To know what fails before anyone is blamed, or for `finish`. */
  reason: "baseline" | "requested";
  /** Those of another repo were asked for as well, and still have to run. */
  checksFollow?: true;
  text: string;
}

export interface ProjectSession {
  taskId: string;
  /** Of the event that asked for it. */
  seq: number;
  title: string;
  role: TaskRole;
  builder?: number;
  branch?: string;
  /** Absent for the main one. */
  repo?: string;
  /** What was asked of it at first. */
  prompt: string;
  state: TaskState;
  error?: string;
  /** Absent before it starts and once deleted. */
  task?: TaskSnapshot;
  /** Asked for, not started. */
  pending: boolean;
  deleted: boolean;
  /** Oldest first. */
  integrations: (IntegrationRecord & { seq: number })[];
  /** A merge about to move the project branch when the server last wrote of
   * it: the record it gets if the branch holds it. */
  landing?: Landing;
  createdAt: string;
}

interface Landing {
  seq: number;
  head: string;
  record: IntegrationRecord;
}

/** What happened to the project branch of one repo. */
interface RepoState {
  /** Where it began; absent until it is opened. */
  base?: string;
  /** The commits of a solo session come before `base`. */
  adopted?: boolean;
  /** Where an adopted one was before the session worked, when known: what
   * already failed is measured there. */
  before?: string;
  /** The project branch after its last merge. */
  merged?: { head: string; at: string };
  /** Merges made `onto` another commit than the one the server `left`. */
  strays: { onto: string; left: string }[];
  checkRuns: (CheckRun & { seq: number })[];
  /** `finish` waits for a run on the current head. */
  checkRequested: boolean;
}

export interface Roster {
  /** The first one is the one the person launched. */
  sessions: ProjectSession[];
  /** The other repos of the sandbox, in the project or not. */
  checkouts: Checkout[];
  /** Those a solo session left on another branch, with commits. */
  moved: string[];
  /** By the URL of a pull request that is merged or closed, since when. */
  pullsDone: Map<string, string>;
  /** By the URL of their checkout, undefined for the main one. */
  repos: Map<string | undefined, RepoState>;
  /** A person approved a brief, this one or an earlier one. */
  approvedOnce: boolean;
  /** Of briefs approved or sent back, the last was sent back. */
  sentBack: boolean;
}

export function repoOf({ repos }: Roster, repo?: string): RepoState {
  const known = repos.get(repo);
  if (known) return known;
  const state: RepoState = {
    strays: [],
    checkRuns: [],
    checkRequested: false,
  };
  repos.set(repo, state);
  return state;
}

export function readRoster(
  project: Project,
  { projects, tasks }: { projects: ProjectStore; tasks: ProjectTasks },
): Roster {
  const roster: Roster = {
    sessions: [],
    checkouts: [],
    moved: [],
    pullsDone: new Map(),
    repos: new Map(),
    approvedOnce: false,
    sentBack: false,
  };
  const byId = new Map<string, ProjectSession>();
  const add = (
    event: ProjectEvent,
    taskId: string,
    data: Pick<SessionRequest, "title" | "text" | "builder" | "repo"> & {
      role: TaskRole;
    },
  ) => {
    const task = tasks.snapshot(taskId);
    const session: ProjectSession = {
      taskId,
      seq: event.seq,
      title: task?.title ?? data.title,
      role: data.role,
      ...(data.builder && {
        builder: data.builder,
        branch: branchName(project.id, data.builder),
      }),
      ...(data.repo && { repo: data.repo }),
      prompt: data.text,
      state: task?.state ?? "opening",
      ...(task?.lastError && { error: task.lastError }),
      ...(task && { task }),
      pending: !task,
      deleted: false,
      integrations: [],
      createdAt: task?.createdAt ?? event.at,
    };
    byId.set(taskId, session);
    roster.sessions.push(session);
  };
  const events = projects.eventsOf(project.id, {
    kinds: [
      "created",
      "approved",
      "decision",
      "message",
      "session_started",
      "session_ended",
      "integration",
      "pull_request",
    ],
  });
  for (const event of events) {
    const { kind, taskId, key, data } = event;
    const session = taskId ? byId.get(taskId) : undefined;
    if (kind === "created" && taskId) {
      const { title, prompt } = project;
      const role = project.mode === "solo" ? "solo" : "explore";
      add(event, taskId, { role, title, text: prompt });
    } else if (kind === "pull_request") {
      if (data.state === "merged") {
        roster.pullsDone.set(String(data.url), String(data.mergedAt));
      }
    } else if (kind === "message" && taskId && key === requestKey(taskId)) {
      add(event, taskId, data as SessionRequest);
    } else if (kind === "approved" && event.actor.kind === "user") {
      roster.approvedOnce = true;
      roster.sentBack = false;
    } else if (
      kind === "decision" &&
      (data.answer as InboxAnswer | undefined)?.kind === "revise"
    ) {
      roster.sentBack = true;
    } else if (kind === "integration") {
      if (session) {
        const { seq } = event;
        if (data.state === "merging") {
          const record = { ...data, state: "merged" } as IntegrationRecord;
          const { head } = record;
          // Without one, the last never moved the branch.
          session.landing = head ? { seq, head, record } : undefined;
          continue;
        }
        const record = data as IntegrationRecord;
        session.integrations.push({ ...record, seq });
        const { state, head, onto } = record;
        if (state === "merged" && head) {
          for (const s of roster.sessions) {
            if (s.repo === session.repo) s.landing = undefined;
          }
          const repo = repoOf(roster, session.repo);
          const left = repo.merged?.head ?? repo.base;
          if (onto && left && onto !== left) repo.strays.push({ onto, left });
          repo.merged = { head, at: event.at };
        }
        continue;
      }
      if (data.state === "pull_closed") {
        roster.pullsDone.set(String(data.url), event.at);
        continue;
      }
      if (data.state === "checkouts") {
        roster.checkouts = data.repos as Checkout[];
        continue;
      }
      if (data.state === "moved") {
        roster.moved = data.repos as string[];
        continue;
      }
      const repo = repoOf(roster, data.repo as string | undefined);
      if (data.state === "base") {
        repo.base = String(data.head);
        repo.adopted = data.adopted === true;
        if (repo.adopted && !data.repo && project.startCommit) {
          repo.before = project.startCommit;
        }
      } else if (data.state === "check_requested") repo.checkRequested = true;
      else if (data.state === "checked") {
        const run = data as CheckRun;
        repo.checkRuns.push({ ...run, seq: event.seq });
        if (run.reason === "requested") repo.checkRequested = false;
      }
    } else if (session?.pending && key) {
      const never = key === neverStartedKey(session.taskId);
      if (!never && key !== startedKey(session.taskId)) continue;
      session.pending = false;
      session.deleted = !never;
      session.state = never ? (data.state as TaskState) : "failed";
      session.error = never
        ? (data.error as string | undefined)
        : "The agent was deleted.";
    }
  }
  return roster;
}

/** The latest end of a session that says what a quick task's checkout held. */
export function lastWork(
  projects: ProjectStore,
  projectId: string,
  after?: number,
): ProjectEvent | undefined {
  const first = projects.soloTaskId(projectId);
  return (
    projects
      .eventsOf(projectId, { kinds: ["session_ended"], after })
      // An explorer's is only there when it was read.
      .filter((e) => e.taskId === first || e.data.work !== undefined)
      .at(-1)
  );
}

/** Explorers' first reports that count as something moving, until something
 * else does: new ones would else start over for ever. */
const MOVING_REPORTS = 2;

/** The coordinator's latest messages in a row that left the work as it was,
 * and what the turns they started cost. A person's word starts over. */
export function unchangedSends(projects: ProjectStore, projectId: string) {
  let count = 0;
  let sent = 0;
  let work: unknown;
  /** Held since the person last spoke: going back to it is no progress. */
  let seen: Set<unknown> | undefined;
  let cost = 0;
  let from = 0;
  const events = projects.eventsOf(projectId, {
    kinds: ["message", "decision", "session_ended", "note"],
  });
  const first = projects.soloTaskId(projectId);
  const reported = new Set<string>();
  let moving = 0;
  for (const { kind, actor, taskId, data } of events) {
    if (actor.kind === "user") {
      count = 0;
      sent = 0;
      moving = 0;
      seen = undefined;
    } else if (kind === "session_ended" && taskId !== first) {
      if (data.state === "idle" && taskId && !reported.has(taskId)) {
        reported.add(taskId);
        if (moving++ < MOVING_REPORTS) {
          count = 0;
          sent = 0;
        }
      }
    } else if (kind === "session_ended") {
      // Work that can't be read says nothing either way.
      if (data.work !== undefined) {
        seen ??= new Set([work]);
        const unchanged = seen.has(data.work);
        seen.add(data.work);
        count = unchanged ? count + sent : 0;
        if (!unchanged) moving = 0;
        work = data.work;
      }
      sent = 0;
      cost = Number(data.costUsd ?? cost);
      if (count === 0) from = cost;
    } else if (actor.kind === "coordinator" && taskId && !data.report) {
      // A note with a `questionId` is an answer given to the session.
      // Whether a message to the session moved anything shows when its turn
      // ends; explorers and answers can go round without one.
      if (taskId === first && !data.questionId) sent++;
      else count++;
    }
  }
  return { count, costUsd: count ? cost - from : 0 };
}

/** The coordinator's starts and messages since something last moved in a
 * planned project, and what the turns since cost. */
export function idleSends(projects: ProjectStore, projectId: string) {
  let count = 0;
  let costUsd = 0;
  const roles = new Map<string, unknown>();
  const works = new Map<string, unknown>();
  /** By builder, what it held since the last merge or word of the person. */
  const seen = new Map<string, Set<unknown>>();
  const costs = new Map<string, number>();
  const reported = new Set<string>();
  let moving = 0;
  /** Counted, by the session whose turn hasn't ended yet. */
  const sends = new Map<string, number>();
  /** Work was given up: changing it again is no progress until a merge. */
  let stuck = false;
  const events = projects.eventsOf(projectId, {
    kinds: [
      "message",
      "decision",
      "approved",
      "session_started",
      "session_ended",
      "integration",
      "attempt_result",
      "note",
    ],
  });
  for (const { kind, actor, taskId, data } of events) {
    let moved =
      actor.kind === "user" ||
      (kind === "integration" && data.state === "merged" && !data.unchanged) ||
      (kind === "attempt_result" && data.outcome === "kept");
    if (moved) {
      stuck = false;
      moving = 0;
      seen.clear();
    } else if (kind === "integration" && data.givenUp) {
      stuck ||= data.state !== "dropped";
    }
    if (kind === "session_started" && taskId) {
      roles.set(taskId, data.role);
      works.set(taskId, data.work);
    } else if (
      actor.kind === "coordinator" &&
      (kind === "message" || kind === "note")
    ) {
      if (taskId && !data.report) {
        count++;
        sends.set(taskId, (sends.get(taskId) ?? 0) + 1);
      }
    } else if (kind === "session_ended" && actor.kind === "agent" && taskId) {
      const cost = Number(data.costUsd ?? costs.get(taskId) ?? 0);
      costUsd += cost - (costs.get(taskId) ?? 0);
      costs.set(taskId, cost);
      if (roles.get(taskId) === "build") {
        // Work that can't be read says nothing either way.
        if (data.work === undefined) {
          count -= sends.get(taskId) ?? 0;
        } else {
          const past = seen.get(taskId) ?? new Set([works.get(taskId)]);
          moved = !stuck && !past.has(data.work);
          seen.set(taskId, past.add(data.work));
          works.set(taskId, data.work);
          if (moved) moving = 0;
        }
        sends.delete(taskId);
      } else if (roles.get(taskId) === "explore" && data.state === "idle") {
        moved = !reported.has(taskId) && moving++ < MOVING_REPORTS;
        reported.add(taskId);
      }
    }
    if (moved) {
      count = 0;
      costUsd = 0;
      sends.clear();
    }
  }
  return { count, costUsd: count ? costUsd : 0 };
}

/** What a person wrote in an event, without what an agent put before them. */
function ownWords({ data }: ProjectEvent): string[] {
  const answer = data.answer as InboxAnswer | undefined;
  switch (answer?.kind) {
    case undefined:
      return typeof data.text === "string" ? [data.text] : [];
    case "message":
      return [answer.text];
    case "approve":
      return answer.note ? [answer.note] : [];
    case "revise":
      return answer.comments.map(({ text }) => text);
    case "fields": {
      const fields = data.fields as {
        key: string;
        options?: { value: string }[];
      }[];
      return fields.flatMap(({ key, options = [] }) =>
        [answer.values[key]]
          .flat()
          .filter((value) => typeof value === "string")
          .filter((value) => value && !options.some((o) => o.value === value)),
      );
    }
  }
}

/** What people said since the brief in force was written: it isn't in it. */
export function wordsSinceBrief(
  projects: ProjectStore,
  projectId: string,
): string[] {
  const events = projects.eventsOf(projectId, {
    kinds: ["message", "decision", "approved", "brief"],
  });
  const approved = events.map((e) => e.kind).lastIndexOf("approved");
  // No person read such a brief: nothing they said is known to be in it.
  const unread = events[approved]?.actor.kind === "coordinator";
  // One sent again for its checks alone has the same text.
  const from = events
    .map((e) => e.kind === "brief" && e.data.rewritten === true)
    .lastIndexOf(true, approved);
  const words = events
    .slice(unread ? 0 : Math.max(from, 0))
    .filter((e) => e.actor.kind === "user")
    .flatMap(ownWords);
  const request = unread ? projects.get(projectId)?.prompt : undefined;
  return request ? [request, ...words] : words;
}

/** A `note` event's data, without what code keeps beside it. */
export function noteOf({ data }: Pick<ProjectEvent, "data">): ProjectNote {
  const { note, title, detail } = data as unknown as ProjectNote;
  return { note, title, ...(detail && { detail }) };
}

/** What was decided without the person since they last spoke, and after
 * `since`. Asking for the pull request is not about any of it, and changing
 * the checks or the mission says nothing of it. */
export function decisionsSince(
  projects: ProjectStore,
  projectId: string,
  since = 0,
): ProjectNote[] {
  const spoke = projects
    .eventsOf(projectId, { kinds: ["message", "decision", "approved"] })
    .filter(
      (e) =>
        e.actor.kind === "user" &&
        !(e.kind === "decision" && (e.data.checks || "mission" in e.data)) &&
        ownWords(e).join() !== OPEN_PULL_REQUEST,
    );
  const after = Math.max(spoke.at(-1)?.seq ?? 0, since);
  return projects
    .eventsOf(projectId, { kinds: ["note"], after })
    .filter((e) => e.data.note === "decision")
    .map(noteOf);
}

/** Asked for, but nobody builds or reviews before a person approved. */
export function awaitsApproval(
  project: Pick<Project, "approvedAt">,
  { pending, role }: ProjectSession,
): boolean {
  return pending && role !== "explore" && !project.approvedAt;
}

/** For use in a transaction: a quick task's approved brief no longer holds. */
export function withdrawApproval(
  projects: ProjectStore,
  projectId: string,
  actor: ProjectEvent["actor"],
): void {
  projects.update(projectId, { approvedAt: null });
  projects.addEvent(projectId, {
    kind: "lifecycle",
    actor,
    data: {
      withdrawn: true,
      text: "Withdrew the approval of the plan: the work goes on as before",
    },
  });
}

/** For use in a transaction. Sessions not started yet were asked for in a plan
 * that stops here; the first one starts the project again. */
export function storeStop(
  project: Project,
  userId: string,
  deps: { projects: ProjectStore; tasks: ProjectTasks },
): void {
  const { projects } = deps;
  const { id, mode } = project;
  const actor = { kind: "user", userId } as const;
  if (!projects.update(id, { lifecycle: "stopped" }, ["active"])) return;
  projects.addEvent(id, {
    kind: "lifecycle",
    actor,
    data: { lifecycle: "stopped" },
  });
  if (mode !== "coordinated" && projects.get(id)?.approvedAt) {
    withdrawApproval(projects, id, actor);
  }
  for (const { taskId, pending } of readRoster(project, deps).sessions.slice(
    1,
  )) {
    if (!pending) continue;
    projects.addEvent(id, {
      kind: "session_ended",
      actor,
      taskId,
      data: { state: "cancelled" },
      key: neverStartedKey(taskId),
    });
  }
}

export function checksOf(project: Pick<Project, "checks">): ProjectChecks {
  return project.checks
    ? (JSON.parse(project.checks) as ProjectChecks)
    : { commands: [] };
}

export function sameChecks(a?: ProjectChecks, b?: ProjectChecks): boolean {
  return Bun.deepEquals(a, b);
}

/** The URLs of the project's pull requests, the latest of each repo. */
export function pullsOf(project: Pick<Project, "pullRequests">): string[] {
  return project.pullRequests
    ? (JSON.parse(project.pullRequests) as string[])
    : [];
}

/** Whether a repo holds merged work that no known pull request carries. */
export function hasUnopenedWork(project: Project, roster: Roster): boolean {
  const pulls = pullsOf(project);
  const main = repoOf(roster);
  // An adopted session may have committed nothing.
  const untouched = !main.merged && main.base === project.startCommit;
  return [...changedRepos(roster)].some((repo) => {
    if (repo === undefined && untouched) return false;
    const url = repo ?? project.repoUrl ?? "";
    const at = Date.parse(repoOf(roster, repo).merged?.at ?? "");
    // One that is over carries nothing merged since.
    return !pulls.some(
      (pull) =>
        isPullOf(pull, url) &&
        !(Date.parse(roster.pullsDone.get(pull) ?? "") < at),
    );
  });
}

/** The repos `checks` cover, the main one first. */
export function reposOf({ others = [] }: ProjectChecks) {
  return [undefined, ...others.map((other) => other.repo)];
}

/** The commands of one repo; none for a repo that `checks` doesn't cover. */
export function repoChecks(checks: ProjectChecks, repo?: string): RepoChecks {
  const { setup, commands }: RepoChecks =
    repo === undefined
      ? checks
      : (checks.others?.find((other) => other.repo === repo) ?? {
          commands: [],
        });
  return { ...(setup && { setup }), commands };
}

/** `owner/name`, or the URL when that fits another repo of the sandbox too. */
export function repoName(
  { repoUrl }: Pick<Project, "repoUrl">,
  { checkouts }: Pick<Roster, "checkouts">,
  repo?: string,
): string {
  const main = repoUrl ?? "";
  const url = repo ?? main;
  const short = (u: string) => repoShortName(u).toLowerCase();
  const fits = [main, ...checkouts.map((c) => c.url)].filter(
    (u) => short(u) === short(url),
  );
  return fits.length > 1 ? url : repoShortName(url);
}

/** ` of owner/name`, unless `checks` only cover the main repo. */
export function ofRepo(
  project: Pick<Project, "repoUrl">,
  roster: Roster,
  checks: ProjectChecks,
  repo?: string,
): string {
  return repo || checks.others ? ` of ${repoName(project, roster, repo)}` : "";
}

/** The main checkout of each repo, and the folder it has next to the worktrees
 * unless its name is taken there. */
export function repoDirs({
  sessions,
  checkouts,
}: Roster): { repo?: string; dir: string; folder?: string }[] {
  const taken = new Set(["", "merge"]);
  return [
    { dir: sessions[0]?.task?.cwd ?? "" },
    ...checkouts.map(({ url, dir }) => ({ repo: url, dir })),
  ].map((at) => {
    const folder = posix.basename(at.dir);
    if (/^\d+$/.test(folder) || taken.has(folder)) return at;
    taken.add(folder);
    return { ...at, folder };
  });
}

/** The first event about the project branch of a repo: where it began. */
export function baseEvent(
  projectId: string,
  head: string,
  {
    repo,
    name,
    adopted,
  }: {
    repo?: string;
    /** Of `repo`. */
    name?: string;
    /** It holds the commits of a solo session. */
    adopted?: true;
  } = {},
) {
  return {
    kind: "integration",
    actor: { kind: "supervisor" },
    data: {
      state: "base",
      head,
      ...(adopted && { adopted }),
      ...(repo && { repo }),
      text: `Created the project branch${name ? ` of ${name}` : ""}`,
    },
    key: `base:${projectId}${repo ? `:${repoKey(repo)}` : ""}`,
  } satisfies Partial<ProjectEvent>;
}

// ── merging ─────────────────────────────────────────────────────────────────

/** A failed merge went back to it, and its answer isn't there yet: nobody else
 * is merged meanwhile. */
export function isFixing({ task, integrations }: ProjectSession): boolean {
  const last = integrations.at(-1);
  return (
    task !== undefined &&
    (last?.state === "conflict" || last?.state === "check_failed") &&
    !last.givenUp &&
    (isBusy(task) || task.turnCount === last.turn)
  );
}

/** Nothing of it waits to be merged, or ever will. */
export function isSettled({ task, integrations }: ProjectSession): boolean {
  const last = integrations.at(-1);
  if (!task) return true;
  return (
    last?.turn === task.turnCount &&
    (last.state === "merged" || last.givenUp === true)
  );
}

/** Whether its merge moved the project branch has to be read before anything
 * else happens there, unless it was given up since. */
export function isLanding(session: ProjectSession): boolean {
  const { task, landing, integrations } = session;
  const last = integrations.at(-1);
  return (
    task !== undefined &&
    landing !== undefined &&
    !(last?.givenUp && last.seq > landing.seq)
  );
}

/** Its last work isn't merged, and nothing more happens by itself. */
export function isGivenUp({ task, integrations }: ProjectSession): boolean {
  const last = integrations.at(-1);
  return (
    task !== undefined && last?.givenUp === true && last.turn >= task.turnCount
  );
}

export function integrationView(
  session: ProjectSession,
  merging: string | undefined,
): ProjectSessionView["integration"] {
  const { task, role, state, integrations } = session;
  if (role !== "build" || !task) return undefined;
  const last = integrations.at(-1);
  const known = last && last.turn >= task.turnCount;
  if (merging === session.taskId && !known) return "merging";
  if (last && (known || isBusy(task))) {
    return last.state === "dropped" ? undefined : last.state;
  }
  return state === "idle" ? "waiting" : undefined;
}

// ── checks ──────────────────────────────────────────────────────────────────

/** The repos whose project branch holds work of the project. */
export function changedRepos(roster: Roster): Set<string | undefined> {
  const changed = new Set(
    roster.sessions
      .filter((s) => s.integrations.some((i) => i.state === "merged"))
      .map((s) => s.repo),
  );
  return repoOf(roster).adopted ? changed.add(undefined) : changed;
}

/** The commands of a run in one repo. */
type RunCommands = Pick<IntegrationRecord, "checks" | "setups">;

/** Those of `repo`, and the setups of the repos that stand next to it. */
export function runCommands(checks: ProjectChecks, repo?: string) {
  const setups = reposOf(checks).flatMap((other) => {
    const { setup } = repoChecks(checks, other);
    return other !== repo && setup ? [`${other ?? ""} ${setup}`] : [];
  });
  return { checks: repoChecks(checks, repo), setups };
}

export function sameCommands(a: RunCommands, b: RunCommands): boolean {
  return (
    sameChecks(a.checks, b.checks) &&
    Bun.deepEquals(a.setups ?? [], b.setups ?? [])
  );
}

/** The latest first. */
function mergesOf({ sessions }: Roster, repo?: string) {
  return sessions
    .filter((s) => s.repo === repo)
    .flatMap((s) => s.integrations.filter((i) => i.state === "merged"))
    .sort((a, b) => b.seq - a.seq);
}

export function baselineOf(
  roster: Roster,
  checks: ProjectChecks,
  repo?: string,
): CheckRun | undefined {
  const { checkRuns } = repoOf(roster, repo);
  const now = runCommands(checks, repo);
  // With work merged, it is too late to know what failed before: the one that
  // counted for the last merge goes on. That merge may have had it from an
  // earlier one.
  const merges = mergesOf(roster, repo).filter((merge) =>
    sameChecks(merge.checks, now.checks),
  );
  for (const commands of [now, ...merges]) {
    const run = checkRuns.find(
      (run) => run.reason === "baseline" && sameCommands(run, commands),
    );
    if (run) return run;
  }
  return undefined;
}

/** Checks that already failed before any work: nobody has to fix them. */
export function brokenOnBase(
  roster: Roster,
  checks: ProjectChecks,
  repo?: string,
): string[] {
  const run = baselineOf(roster, checks, repo);
  const { base, before } = repoOf(roster, repo);
  // An adopted project may have measured on the head it adopted.
  return run?.head && [before, base].includes(run.head) ? run.failing : [];
}

/** Whether checks in `repo` ran next to the other repos at these `heads`. */
export function ranBeside(
  { beside = [] }: { beside?: Standing[] },
  heads: Map<string | undefined, string>,
  repo?: string,
): boolean {
  return [...heads].every(
    ([other, head]) =>
      other === repo ||
      beside.some((at) => at.repo === other && at.head === head),
  );
}

/** Whether the head of `repo` passed `checks` next to the other `heads`, apart
 * from those that failed on the base. */
export function hasPassed(
  roster: Roster,
  all: ProjectChecks,
  head: string,
  heads: Map<string | undefined, string>,
  repo?: string,
): boolean {
  const now = runCommands(all, repo);
  if (now.checks.commands.length === 0) return true;
  const broken = new Set(brokenOnBase(roster, all, repo));
  const passed = (
    at: RunCommands & { head?: string; beside?: Standing[] },
    not: string[],
  ) =>
    at.head === head &&
    ranBeside(at, heads, repo) &&
    sameCommands(at, now) &&
    not.every((command) => broken.has(command));
  return (
    repoOf(roster, repo).checkRuns.some((run) => passed(run, run.failing)) ||
    mergesOf(roster, repo).some((merge) => passed(merge, merge.skipped ?? []))
  );
}
