/**
 * Runs the coordinator: when something it has not seen happened, one run at a
 * time per project. A run a crash cut short moved no cursor, so it starts
 * again with the same events.
 */
import type { ProjectTasks } from "../sessions/index.ts";
import { createChildLogger } from "../shared/lib/logger.ts";
import type {
  CoordinatorActions,
  CoordinatorContext,
  CoordinatorRun,
  RunCoordinator,
} from "./coordinator/contract.ts";
import type { Hints } from "./hints.ts";
import type { InboxService } from "./inbox.service.ts";
import type { InboxStore } from "./inbox.store.ts";
import { brokenChecksId, projectItem } from "./items.ts";
import {
  isBetweenRounds,
  lastStart,
  missionContext,
  readMission,
  startsWork,
} from "./missions.ts";
import {
  type Project,
  type ProjectEvent,
  type ProjectStore,
  transaction,
} from "./project.store.ts";
import { isPullOf } from "./pull-requests.ts";
import { isRecovering } from "./restarts.ts";
import {
  changedRepos,
  checksOf,
  idleSends,
  integrationView,
  isSettled,
  pullsOf,
  type Roster,
  readRoster,
  repoName,
  reposOf,
  unchangedSends,
} from "./roster.ts";
import { isBusy, spent } from "./status.ts";

const log = createChildLogger("coordinator-wakes");

/** Runs in a row without a word from a person or a new round, when a budget
 * can't see what they cost. */
const MAX_RUNS = 40;
const MAX_ERRORS = 3;
const RETRY_MS = 30_000;
const CONTEXT_EVENTS = 400;
const ERROR_CHARS = 1_000;
const SAID_CHARS = 4_000;

export interface WakesDeps {
  tasks: ProjectTasks;
  projects: ProjectStore;
  inboxStore: InboxStore;
  inbox: InboxService;
  coordinator?: RunCoordinator;
  /** Bound to one project, and to what the run saw: `since`. */
  actions: (
    projectId: string,
    since: number,
    signal: AbortSignal,
  ) => CoordinatorActions;
  merging: (projectId: string) => string | undefined;
  wake: (projectId: string) => Promise<void>;
  hints: Hints;
  inOrg: (orgId: string, userId: string) => boolean;
  now: () => number;
}

/** A quick task's coordinator hears of turns ending, of an explorer that
 * couldn't start, and of what a person answers to it: the rest of what they
 * say goes to the session. */
const wakesGo = ({ kind, actor, taskId, data }: ProjectEvent) =>
  data.alert === true ||
  (kind === "session_ended" &&
    (data.wake === true || actor.kind === "supervisor")) ||
  (kind === "decision" && actor.kind === "user" && taskId === null);

/** Whether the coordinator has to hear of it. */
function wakes(event: ProjectEvent): boolean {
  const { kind, actor, taskId, data } = event;
  // Its own too: at high autonomy it puts the first plan in force itself.
  if (kind === "approved") return true;
  if (actor.kind === "coordinator") return false;
  if (data.alert === true || startsWork(event)) return true;
  // Code follows both: a mission that was set, and what became of its rounds.
  if (data.mission !== undefined || data.round !== undefined) return false;
  // The merge of a build wakes it, with more to say.
  if (kind === "session_ended") return !data.mergeFollows;
  if (kind === "integration") {
    return (
      data.state === "merged" ||
      data.givenUp === true ||
      (data.state === "checked" &&
        data.reason === "requested" &&
        !data.checksFollow)
    );
  }
  return (
    actor.kind === "user" &&
    (kind === "decision" || (kind === "message" && taskId === null))
  );
}

function reposContext(
  project: Project,
  roster: Roster,
): CoordinatorContext["repos"] {
  const inForce = reposOf(checksOf(project));
  const changed = changedRepos(roster);
  const describe = (
    url: string,
    dir: string,
    baseBranch: string | null | undefined,
    repo?: string,
  ) => {
    const pullRequest = pullsOf(project).find((pull) => isPullOf(pull, url));
    return {
      name: repoName(project, roster, repo),
      dir,
      ...(baseBranch && { baseBranch }),
      inProject: inForce.includes(repo),
      merged: changed.has(repo),
      ...(pullRequest && { pullRequest }),
    };
  };
  const cwd = roster.sessions[0]?.task?.cwd ?? "";
  return [
    describe(project.repoUrl ?? "", cwd, project.baseBranch),
    ...roster.checkouts.map((c) => describe(c.url, c.dir, c.branch, c.url)),
  ];
}

export class Wakes {
  private readonly runs = new Map<
    string,
    { abort: AbortController; done: Promise<void> }
  >();
  /** After an error, until when nothing is tried, unless a person speaks. */
  private readonly paused = new Map<
    string,
    { until: number; person: number }
  >();

  constructor(private readonly deps: WakesDeps) {}

  isRunning(projectId: string): boolean {
    return this.runs.has(projectId);
  }

  /** Something it has not seen waits for it. */
  isDue({ id, mode, coordinatorCursor }: Project): boolean {
    const { projects } = this.deps;
    const due = projects
      .eventsOf(id, { after: coordinatorCursor })
      .filter(mode === "solo" ? wakesGo : wakes);
    // Code starts the rounds of an approved brief. It counts again without a
    // mission, which a person may remove before the first one.
    return (
      due.some((e) => e.kind !== "approved") ||
      (due.length > 0 && !isBetweenRounds(readMission(id, projects)))
    );
  }

  /** Something waits that can't wait for the first session's turn to end: an
   * alert, or the end of an explorer. */
  isUrgent({ id, coordinatorCursor }: Project, first: string): boolean {
    return this.deps.projects
      .eventsOf(id, { after: coordinatorCursor })
      .some(
        (e) =>
          wakesGo(e) &&
          e.taskId !== null &&
          (e.data.alert === true || e.taskId !== first),
      );
  }

  /** It is due and will run, now or after a pause. */
  willRun(project: Project): boolean {
    return this.isDue(project) && this.canRun(project);
  }

  /** Neither its errors nor its count of runs stop it. */
  canRun(project: Project): boolean {
    if (!this.deps.coordinator) return false;
    const person = lastStart(this.deps.projects, project.id);
    const attempts = this.attemptsSince(project.id, person);
    return (
      attempts.length < this.maxRuns(project) &&
      errorsAtEnd(attempts) < MAX_ERRORS
    );
  }

  /** No further run until a person speaks. */
  isOutOfRuns(project: Project): boolean {
    if (this.maxRuns(project) === Number.POSITIVE_INFINITY) return false;
    const person = lastStart(this.deps.projects, project.id);
    const runs = this.attemptsSince(project.id, person).length;
    return runs >= this.maxRuns(project);
  }

  /** No count of runs stops it, unless its budget can't see what they cost. */
  private maxRuns({ id, budgetUsd }: Project): number {
    if (budgetUsd === null) return Number.POSITIVE_INFINITY;
    const last = this.deps.projects.eventsOf(id, { kinds: ["attempt"] }).at(-1);
    return last?.data.costUsd === null ? MAX_RUNS : Number.POSITIVE_INFINITY;
  }

  abort(projectId: string): void {
    this.runs.get(projectId)?.abort.abort();
  }

  async settled(): Promise<void> {
    await Promise.all([...this.runs.values()].map((run) => run.done));
  }

  /** The caller checked that the project may work. */
  kick(project: Project): void {
    const { projects, coordinator } = this.deps;
    const { id } = project;
    if (!coordinator || this.runs.has(id) || !this.isDue(project)) return;
    const person = lastStart(projects, id);
    const paused = this.paused.get(id);
    if (paused?.person === person && paused.until > this.deps.now()) return;
    const attempts = this.attemptsSince(id, person);
    if (errorsAtEnd(attempts) >= MAX_ERRORS) return;
    if (attempts.length >= this.maxRuns(project)) {
      // A quick task shows the agent's own report instead.
      if (project.mode !== "solo") {
        this.askToGoOn(project, person, attempts.length);
      }
      return;
    }
    const abort = new AbortController();
    // Not before it is in `runs`, where Stop finds it.
    const done = Promise.resolve()
      .then(() => this.run(id, coordinator, abort.signal))
      .catch((err) => {
        log.error({ projectId: id, err }, "Coordinator run not recorded");
        this.pause(id, person, 1);
      })
      .then(() => {
        this.runs.delete(id);
        // The page says a run is under way.
        this.deps.hints.emit("projects", project);
        void this.deps.wake(id);
      });
    this.runs.set(id, { abort, done });
  }

  private attemptsSince(projectId: string, seq: number): ProjectEvent[] {
    return this.deps.projects.eventsOf(projectId, {
      kinds: ["attempt"],
      after: seq,
    });
  }

  private pause(id: string, person: number, errors: number): void {
    const until = this.deps.now() + RETRY_MS * 4 ** (errors - 1);
    this.paused.set(id, { until, person });
  }

  private async run(
    id: string,
    coordinator: RunCoordinator,
    signal: AbortSignal,
  ): Promise<void> {
    const { projects, actions } = this.deps;
    const project = projects.get(id);
    if (!project || signal.aborted) return;
    const events = projects.events(id, CONTEXT_EVENTS);
    const seen = events.at(-1)?.seq ?? project.coordinatorCursor;
    // What the person wrote is never pushed out before it was read.
    const from = events[0]?.seq ?? 0;
    events.unshift(
      ...projects
        .eventsOf(id, { after: project.coordinatorCursor })
        .filter((e) => e.actor.kind === "user" && e.seq < from),
    );
    const context = this.context(
      project,
      events.filter((e) => e.kind !== "attempt"),
    );
    this.closeOwnItems(id);
    let result: CoordinatorRun;
    try {
      result = await coordinator(context, actions(id, seen, signal), signal);
    } catch (err) {
      result = { outcome: "error", costUsd: null, error: String(err) };
    }
    // What it returned after Stop doesn't count as having dealt with events.
    const outcome = signal.aborted ? "aborted" : result.outcome;
    const failed = outcome === "error" || outcome === "turn_cap";
    const error = failed
      ? (result.error ?? "The run took too many turns.").slice(0, ERROR_CHARS)
      : undefined;
    const said =
      outcome === "stopped" ? result.said?.trim().slice(0, SAID_CHARS) : "";
    const replied =
      Boolean(said) &&
      events.some(
        (e) =>
          e.seq > project.coordinatorCursor &&
          e.actor.kind === "user" &&
          (project.mode === "solo" ? wakesGo : wakes)(e),
      );
    const item = transaction(() => {
      const current = projects.get(id);
      if (!current) return undefined;
      projects.update(id, {
        coordinatorCostUsd: current.coordinatorCostUsd + (result.costUsd ?? 0),
        ...((outcome === "ended" || outcome === "stopped") && {
          coordinatorCursor: seen,
        }),
      });
      if (replied) {
        projects.addEvent(id, {
          kind: "message",
          actor: { kind: "coordinator" },
          data: { text: said, reply: true },
        });
      }
      projects.addEvent(id, {
        kind: "attempt",
        actor: { kind: "coordinator" },
        data: {
          outcome,
          costUsd: result.costUsd,
          ...(error && { error }),
          ...(said && { said }),
          ...(replied && { replied }),
        },
      });
      // A planned project says it once nothing runs; a quick task has no
      // other place for it.
      if (replied && current.mode === "solo") {
        const answer = projectItem(current, {
          id: `itm_${id}_answer_${seen}`,
          kind: "result",
          dedupeKey: `answer:${id}`,
          title: `The coordinator answered: ${current.title}`,
          body: String(said),
          details: { why: "answer" },
        });
        return this.deps.inboxStore.put(answer) === "created"
          ? answer
          : undefined;
      }
      if (!failed) return undefined;
      const person = lastStart(projects, id);
      const errors = errorsAtEnd(this.attemptsSince(id, person));
      this.pause(id, person, errors);
      // A quick task has the agent's report to say it on.
      if (errors < MAX_ERRORS || current.mode === "solo") return undefined;
      const failure = projectItem(current, {
        id: `itm_${id}_errors_${person}`,
        kind: "failure",
        dedupeKey: `errors:${id}`,
        title: `The coordinator failed: ${current.title}`,
        body: `It failed ${errors} times in a row and stopped. Answer to try again.\n\n${error}`,
      });
      return this.deps.inboxStore.put(failure) === "created"
        ? failure
        : undefined;
    });
    if (item) this.deps.inbox.announce(item);
  }

  private context(
    project: Project,
    events: ProjectEvent[],
  ): CoordinatorContext {
    const { tasks, projects, inboxStore, merging } = this.deps;
    const { id } = project;
    const roster = readRoster(project, this.deps);
    const { sessions, checkouts } = roster;
    const mission = missionContext(readMission(id, projects));
    const loop = project.mode === "solo" && unchangedSends(projects, id);
    const idle = project.mode !== "solo" && idleSends(projects, id);
    return {
      ...(loop && {
        go: { unchanged: loop.count, costUsd: loop.costUsd },
      }),
      ...(idle && {
        idle: { unchanged: idle.count, costUsd: idle.costUsd },
      }),
      autonomy: project.autonomy,
      prompt: project.prompt,
      brief: project.brief,
      plan: project.plan,
      phase: (project.phase ?? "explore") as CoordinatorContext["phase"],
      approved: project.approvedAt !== null,
      ...(project.checks && { checks: checksOf(project) }),
      ...(mission && { mission }),
      ...(checkouts.length > 0 && { repos: reposContext(project, roster) }),
      events,
      cursor: project.coordinatorCursor,
      sessions: sessions.map((s) => {
        const integration = integrationView(s, merging(id));
        const last = s.integrations.at(-1);
        return {
          sessionId: s.taskId,
          role: s.role,
          title: s.title,
          ...(s.repo && { repo: repoName(project, roster, s.repo) }),
          state: isRecovering(this.deps, project, s.task)
            ? "recovering"
            : s.state,
          ...(integration && {
            integration:
              last?.givenUp && last.state === integration
                ? `${integration}, given up`
                : integration,
          }),
          lastReply: s.task?.lastReply ?? s.error ?? "",
          inPlay:
            s.pending ||
            isBusy(s) ||
            (s.task?.queuedMessages ?? 0) > 0 ||
            (s.role === "build" && !isSettled(s)),
        };
      }),
      waitingOn: inboxStore
        .open({ projectId: id })
        .filter((item) => item.kind !== "result")
        .map((item) => item.title),
      budgetUsd: project.budgetUsd,
      spentUsd: spent(project, tasks.snapshots({ projectId: id })),
    };
  }

  private askToGoOn(project: Project, person: number, runs: number): void {
    const item = projectItem(project, {
      id: `itm_${project.id}_runs_${person}`,
      kind: "failure",
      dedupeKey: `runs:${project.id}`,
      title: `Cost unknown: ${project.title}`,
      details: { why: "runs" },
      body: `The coordinator ran ${runs} times without a word from you. What its runs cost is unknown, so your budget can't hold them, and it stopped. Answer to let it go on, or tell it what to change.`,
    });
    if (transaction(() => this.deps.inboxStore.put(item)) === "created") {
      this.deps.inbox.announce(item);
    }
  }

  /** It runs again, so nothing is left to say about why it had stopped. */
  private closeOwnItems(projectId: string): void {
    const { inbox, projects } = this.deps;
    const checks = brokenChecksId(projectId, lastStart(projects, projectId));
    const closed = transaction(() =>
      inbox.closeOpen(
        { projectId },
        (item) =>
          /^(errors|runs):/.test(item.dedupeKey) ||
          // A person spoke since: `finish` may ask for the checks again.
          (item.dedupeKey === `checks:${projectId}` && item.id !== checks),
      ),
    );
    for (const item of closed) inbox.changed(item);
  }
}

function errorsAtEnd(attempts: ProjectEvent[]): number {
  const worked = ({ data }: ProjectEvent) =>
    data.outcome !== "error" && data.outcome !== "turn_cap";
  const index = [...attempts].reverse().findIndex(worked);
  return index === -1 ? attempts.length : index;
}
