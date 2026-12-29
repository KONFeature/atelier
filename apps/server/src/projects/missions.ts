/**
 * Missions: a coordinated project that repeats. Code starts each round, and
 * with a measure it alone decides what the round leaves on the project branch.
 * The state is read from the events, `next_run_at` aside, so a restart finds
 * it again.
 */
import {
  type MissionRoundView,
  PROJECT_LIMITS,
  type ProjectMission,
} from "@atelier/spec";
import type { ProjectTasks } from "../sessions/index.ts";
import { ConflictError } from "../shared/errors.ts";
import { nextCron, validateCron } from "../shared/lib/cron.ts";
import type { CoordinatorContext } from "./coordinator/contract.ts";
import type { Hints } from "./hints.ts";
import type { InboxService } from "./inbox.service.ts";
import type { InboxStore, NewItem } from "./inbox.store.ts";
import { type Gate, isBetter } from "./integration.ts";
import { commandList, lastWords, projectItem, resultKey } from "./items.ts";
import {
  type Project,
  type ProjectEvent,
  type ProjectStore,
  transaction,
} from "./project.store.ts";
import {
  isSettled,
  neverStartedKey,
  type ProjectSession,
  type Roster,
  readRoster,
} from "./roster.ts";
import { spent } from "./status.ts";

const SUPERVISOR = { kind: "supervisor" } as const;
const MINUTE_MS = 60_000;
/** Later than that, a time was missed: the server was down, or work went on. */
const LATE_MS = 5 * MINUTE_MS;
/** Of the budget, for the rounds of a measured mission: the rest pays for the
 * review and the pull request. */
const ROUNDS_SHARE = 0.8;

interface Round {
  number: number;
  /** Of its `trigger`. */
  seq: number;
  /** In force until it ends, whatever a person changes meanwhile. */
  mission: ProjectMission;
  best?: number;
  head?: string;
  view: MissionRoundView;
}

export interface MissionState {
  /** What a person set last. */
  mission?: ProjectMission;
  setAt: number;
  /** Of that mission, or of the last one once removed. */
  rounds: MissionRoundView[];
  /** Under way. */
  round?: Round;
  /** The number to beat, and the project branch it was measured on. */
  best?: number;
  head?: string;
  baselineFailed: boolean;
  /** When code said it was over. */
  overAt?: number;
  /** Since then, a person spoke: it is an ordinary project again, where what
   * they ask for is built. */
  finished: boolean;
  /** Rounds that ended, as events. */
  past: { from: number; to: number }[];
}

const sameMeasure = (a: ProjectMission, b: ProjectMission) =>
  a.measure?.command === b.measure?.command &&
  a.measure?.better === b.measure?.better;

/** A person wrote or answered; to dismiss an item says nothing. */
const isSpoken = ({ kind, actor, data }: ProjectEvent) =>
  actor.kind === "user" && (kind === "message" || data.answer !== undefined);

export function readMission(
  projectId: string,
  projects: ProjectStore,
): MissionState {
  const state: MissionState = {
    setAt: 0,
    rounds: [],
    baselineFailed: false,
    finished: false,
    past: [],
  };
  const isSet = ({ data }: ProjectEvent) => data.mission !== undefined;
  const first = projects
    .eventsOf(projectId, { kinds: ["decision"] })
    .find(isSet);
  if (!first) return state;
  const events = projects.eventsOf(projectId, {
    kinds: [
      "approved",
      "decision",
      "trigger",
      "integration",
      "attempt_result",
      "lifecycle",
      "message",
    ],
    after: first.seq - 1,
  });
  for (const event of events) {
    const { kind, seq, data, at } = event;
    const { round } = state;
    if (kind === "decision" && isSet(event)) {
      const mission = (data.mission ?? undefined) as ProjectMission | undefined;
      const same =
        mission && state.mission && sameMeasure(mission, state.mission);
      if (mission && !same) state.rounds = [];
      // Once wrapped up, other work may have landed: it is measured again.
      if (mission && (!same || state.finished)) {
        state.best = undefined;
        state.head = undefined;
      }
      Object.assign(state, {
        mission,
        setAt: seq,
        baselineFailed: false,
        overAt: undefined,
        finished: false,
      });
    } else if (kind === "trigger") {
      const view = { number: data.number as number, startedAt: at };
      state.rounds.push(view);
      state.round = {
        number: view.number,
        seq,
        mission: data.mission as ProjectMission,
        best: data.best as number | undefined,
        head: data.head as string | undefined,
        view,
      };
    } else if (kind === "integration" && data.state === "merged") {
      if (!round || typeof data.value !== "number") continue;
      const now = { best: data.value, head: data.head as string };
      Object.assign(round, now);
      if (state.rounds.includes(round.view)) Object.assign(state, now);
    } else if (kind === "attempt_result") {
      const { title, value, outcome, reason } = data as Partial<
        Omit<MissionRoundView, "startedAt">
      >;
      const end = {
        ...(title && { title }),
        ...(value !== undefined && { value }),
        outcome,
        ...(reason && { reason }),
        endedAt: at,
      };
      if (data.number === 0) {
        state.rounds = [
          { number: 0, startedAt: at, ...end },
          ...state.rounds.filter((r) => r.number > 0),
        ];
        state.best = value;
        state.head = data.head as string | undefined;
        state.baselineFailed = value === undefined;
      } else if (round) {
        Object.assign(round.view, end);
        state.past.push({ from: round.seq, to: seq });
        state.round = undefined;
      }
    } else if (kind === "lifecycle" && data.missionOver) {
      state.overAt = seq;
    } else if (state.overAt !== undefined) {
      // Not by the coordinator's own finish, or it could lift its own limits.
      state.finished ||= isSpoken(event);
    }
  }
  return state;
}

// ── what a person sets ──────────────────────────────────────────────────────

/** Throws unless the project can have this mission. */
export function assertMission(
  project: Project,
  { trigger }: ProjectMission,
): void {
  if (!project.approvedAt && !project.brief) {
    throw new ConflictError("A mission needs a brief: wait for the first one");
  }
  if (project.lifecycle === "failed") {
    throw new ConflictError(project.error ?? "This project failed");
  }
  if (trigger.kind !== "cron") return;
  const minutes = PROJECT_LIMITS.missionMinMinutes;
  validateCron(
    "The schedule",
    trigger.expression,
    minutes * MINUTE_MS,
    `every ${minutes} minutes`,
  );
}

/** For use in a transaction. The next step takes the baseline and plans the
 * first round, once the brief is approved. */
export function storeMission(
  projects: ProjectStore,
  projectId: string,
  mission: ProjectMission | null,
  userId: string,
): void {
  projects.addEvent(projectId, {
    kind: "decision",
    actor: { kind: "user", userId },
    data: {
      title: mission ? "Set the mission" : "Removed the mission",
      mission,
    },
  });
  projects.update(projectId, {
    mission: mission && JSON.stringify(mission),
    nextRunAt: null,
    ...(mission && { lifecycle: "active" }),
  });
}

/** The item about a measure that gives no number. */
export const measureKey = (projectId: string) => `measure:${projectId}`;
/** The item about a round whose session could not start. */
export const roundKey = (projectId: string) => `round:${projectId}`;
/** The item about the end of a mission without a measure. */
export const missionKey = (projectId: string) => `mission:${projectId}`;

// ── rules ───────────────────────────────────────────────────────────────────

/** Only measured work may land on the project branch. */
function isGuarded({ mission, round, best, finished }: MissionState): boolean {
  if (round) return round.mission.measure !== undefined;
  return mission?.measure !== undefined && best !== undefined && !finished;
}

const isOf = (round: Round, session: ProjectSession) => session.seq > round.seq;

/** Every try to start it failed. */
const neverStarted = ({ task, state, deleted }: ProjectSession) =>
  !task && state === "failed" && !deleted;

export function isPast(
  { past }: MissionState,
  { seq, builder }: ProjectSession,
): boolean {
  return (
    builder !== undefined && past.some(({ from, to }) => seq > from && seq < to)
  );
}

/** Why nothing this session does can be merged any more, or undefined. */
export function closedBecause(
  state: MissionState,
  session: ProjectSession,
): string | undefined {
  if (isPast(state, session)) {
    return "The round of this session is over, and its files are gone: write to the coordinator instead";
  }
  const inRound = state.round && isOf(state.round, session);
  return session.role === "build" && isGuarded(state) && !inRound
    ? "Only the build session of a round works on the project branch while the mission goes on"
    : undefined;
}

/** For a person who writes to one session. */
export function assertOpen(
  project: Project,
  taskId: string,
  deps: { projects: ProjectStore; tasks: ProjectTasks },
): void {
  if (project.mode !== "coordinated") return;
  const state = readMission(project.id, deps.projects);
  if (!state.setAt) return;
  const session = readRoster(project, deps).sessions.find(
    (s) => s.taskId === taskId,
  );
  const closed = session && closedBecause(state, session);
  if (closed) throw new ConflictError(closed);
}

/** Why the coordinator can't write to this session, or undefined. */
export function refuseMessage(
  state: MissionState,
  session: ProjectSession,
): string | undefined {
  const last = session.integrations.at(-1);
  const decided =
    state.round?.mission.measure &&
    last?.round === state.round.number &&
    last.turn >= (session.task?.turnCount ?? 0);
  if (isPast(state, session)) {
    return "The round of this session is over, and its files are gone: new work needs another session";
  }
  return (
    closedBecause(state, session) ??
    (decided
      ? "The work of this round is decided: the round ends by itself"
      : undefined)
  );
}

/** Why the coordinator can't start this session, or undefined. */
export function refuseSession(
  state: MissionState,
  { sessions }: Roster,
  role: "explore" | "build" | "review",
  /** Not the main one. */
  repo?: string,
): string | undefined {
  const { round, mission, overAt, finished } = state;
  if (
    repo &&
    role !== "explore" &&
    (round?.mission ?? mission)?.measure &&
    goesOn(state)
  ) {
    return "While the mission goes on, its measure decides what is kept, and it only covers the main repo: no other one is built or reviewed";
  }
  if (round?.mission.measure) {
    if (role === "review") {
      return "Reviews belong to the end of the mission: a round only builds";
    }
    const had = sessions.find(
      (s) =>
        s.role === role &&
        isOf(round, s) &&
        !(role === "explore" && neverStarted(s)),
    );
    if (had) {
      return `A round has one ${role} session, and this one had ${had.taskId}`;
    }
  } else if (role !== "explore" && !round && mission && !finished) {
    if (overAt === undefined) {
      return "The mission works in rounds, which start by themselves: wait for the next trigger";
    }
    if (role === "build" && mission.measure) {
      return "The mission is over, and only measured work is kept: say in your summary what is left to fix, and that the person can ask for it";
    }
  }
  return role !== "review" &&
    mission?.measure &&
    !finished &&
    sessions.length >= PROJECT_LIMITS.sessions - 1
    ? `The project has had ${sessions.length} sessions, and the last one it can have is kept for the review at the end of the mission: message one of them instead`
    : undefined;
}

/** Why the coordinator can't finish now, or undefined. */
export function refuseFinish({
  round,
  mission,
  overAt,
}: MissionState): string | undefined {
  if (round?.mission.measure) {
    return "The round ends by itself once its work is measured, and the mission goes on";
  }
  return !round && mission && overAt === undefined
    ? "The mission goes on, and no round is running: end your run"
    : undefined;
}

/** What the work of a measured round has to beat. */
export function gateOf({ round, best, head }: MissionState): Gate | undefined {
  const { measure } = round?.mission ?? {};
  if (!round || !measure) return undefined;
  const { command, better } = measure;
  // Without them nothing is better, so nothing is merged.
  return {
    command,
    better,
    best: round.best ?? best ?? Number.NaN,
    head: round.head ?? head ?? "",
  };
}

/** Where the project branch has to be before a session starts from it. */
export function startGate(state: MissionState): Gate | undefined {
  const { round, mission, best, head } = state;
  if (round) return gateOf(state);
  if (!isGuarded(state) || !mission?.measure) return undefined;
  const { command, better } = mission.measure;
  return { command, better, best: best ?? Number.NaN, head: head ?? "" };
}

/** It goes on after a merged pull request. */
export function goesOn({ round, mission, overAt }: MissionState): boolean {
  return round !== undefined || (mission !== undefined && overAt === undefined);
}

/** It waits for its next round. */
export function isBetweenRounds(state: MissionState): boolean {
  return state.round === undefined && goesOn(state);
}

/** Since when runs and errors of the coordinator count: a person's last word,
 * or the last time code set it to work. */
export function lastStart(projects: ProjectStore, projectId: string): number {
  const started = projects
    .eventsOf(projectId, { kinds: ["trigger", "lifecycle"] })
    .filter(startsWork)
    .at(-1);
  return Math.max(projects.lastPersonSeq(projectId), started?.seq ?? 0);
}

/** An event in which code sets the coordinator to work. */
export function startsWork({ kind, data }: ProjectEvent): boolean {
  return kind === "trigger" || (kind === "lifecycle" && data.wrapUp === true);
}

export function missionContext(
  state: MissionState,
): CoordinatorContext["mission"] {
  const { round, rounds, overAt, finished } = state;
  const mission = round?.mission ?? state.mission;
  const over = !round && overAt !== undefined;
  // Without a measure there is nothing to wrap up.
  if (!mission || (over && (finished || !mission.measure))) return undefined;
  return {
    maxAttempts: mission.maxAttempts,
    ...(mission.measure && { measure: mission.measure }),
    ...(round && { round: round.number }),
    best: round?.best ?? state.best,
    over,
    rounds,
  };
}

// ── from one round to the next ──────────────────────────────────────────────

const NO_RESULT = "It ended without a result";

function whyDropped(build?: ProjectSession): string {
  if (!build) return "No build session was started";
  const last = build.integrations.at(-1);
  if (last?.reason) return last.reason;
  switch (last?.givenUp && last.state) {
    case "check_failed":
      return "A check failed";
    case "conflict":
      return "It conflicts with the project branch";
    case "uncommitted":
      return "There was nothing to merge";
    case "environment":
      return "It could not be merged";
    case "dropped":
      return "Its session was stopped";
  }
  // Without a measure, a round may merge its work and still not finish.
  if (last?.state === "merged" && isSettled(build)) return NO_RESULT;
  return build.task
    ? "Its session ended before its work was merged"
    : "Its session never started";
}

function whyOver(
  { mission, best, rounds }: MissionState,
  sessions: number,
  budgetUsd: number | null,
  costUsd: number | null,
): string | undefined {
  if (!mission) return undefined;
  const { measure, maxAttempts } = mission;
  if (
    measure?.target !== undefined &&
    best !== undefined &&
    !isBetter(measure.better, measure.target, best)
  ) {
    return "its target is reached";
  }
  if (roundsDone(rounds) >= maxAttempts) return "its last round is done";
  // One is left for the review of a measured mission.
  if (sessions >= PROJECT_LIMITS.sessions - (measure ? 1 : 0)) {
    return `the project has used its ${PROJECT_LIMITS.sessions} sessions`;
  }
  return measure &&
    budgetUsd !== null &&
    costUsd !== null &&
    costUsd >= budgetUsd * ROUNDS_SHARE
    ? `${ROUNDS_SHARE * 100}% of the budget is spent, and the rest is for the review and the pull request. For more rounds, a person raises the budget, then saves the mission again`
    : undefined;
}

const roundsDone = (rounds: MissionRoundView[]) =>
  rounds.filter((r) => r.number > 0).length;

export interface MissionsDeps {
  tasks: ProjectTasks;
  projects: ProjectStore;
  inbox: InboxService;
  inboxStore: InboxStore;
  hints: Hints;
  now: () => number;
  wake: (projectId: string) => Promise<void>;
  /** Measure the project branch, unless a retry isn't due. */
  measure: (project: Project, state: MissionState) => void;
  removeWorktrees: (project: Project, sessions: ProjectSession[]) => void;
}

export class Missions {
  constructor(private readonly deps: MissionsDeps) {}

  /** Do what comes next. Whether the project needs nobody meanwhile. */
  follow(
    project: Project,
    {
      quiet,
      waits,
    }: {
      /** Nothing is at work, due or waiting for a person. */
      quiet: boolean;
      /** For a person. */
      waits: boolean;
    },
  ): boolean {
    const { projects, tasks, now } = this.deps;
    const state = readMission(project.id, projects);
    const { mission, round } = state;
    if (round) {
      if (quiet) this.endRound(project, round);
      return quiet;
    }
    if (!mission || state.overAt !== undefined) return false;
    const { sessions } = readRoster(project, this.deps);
    const costUsd = spent(project, tasks.snapshots({ projectId: project.id }));
    const over = whyOver(state, sessions.length, project.budgetUsd, costUsd);
    if (over) {
      if (quiet) this.end(project, state, over);
      return quiet;
    }
    if (mission.measure && state.best === undefined) {
      if (state.baselineFailed) return false;
      if (quiet) this.deps.measure(project, state);
      return quiet;
    }
    if (project.nextRunAt === null) {
      return project.approvedAt !== null && this.plan(project, state) && quiet;
    }
    const late = now() - Date.parse(project.nextRunAt);
    if (late < 0) return quiet;
    // The first round after a run has no time of its own to miss.
    const canMiss =
      mission.trigger.kind === "cron" || roundsDone(state.rounds) > 0;
    if (canMiss && (waits || late > LATE_MS)) {
      return this.plan(project, state) && quiet;
    }
    if (quiet) this.startRound(project, state, mission);
    return quiet;
  }

  /** From now, so a missed time isn't caught up. False when none is left. */
  private plan(project: Project, { mission, rounds }: MissionState): boolean {
    const now = this.deps.now();
    const trigger = mission?.trigger;
    const nextRunAt =
      trigger?.kind === "cron"
        ? nextCron(trigger.expression, new Date(now))
        : new Date(
            roundsDone(rounds) > 0
              ? now + (trigger?.delayMinutes ?? 0) * MINUTE_MS
              : now,
          ).toISOString();
    this.deps.projects.update(project.id, { nextRunAt });
    this.changed(project);
    if (nextRunAt && Date.parse(nextRunAt) <= now) {
      void this.deps.wake(project.id);
    }
    return nextRunAt !== null;
  }

  private startRound(
    project: Project,
    { rounds, best, head, setAt }: MissionState,
    mission: ProjectMission,
  ): void {
    const { projects } = this.deps;
    const { id } = project;
    const number = roundsDone(rounds) + 1;
    transaction(() => {
      projects.addEvent(id, {
        kind: "trigger",
        actor: SUPERVISOR,
        data: {
          number,
          mission,
          ...(mission.measure && { best, head }),
          text: `Round ${number} of ${mission.maxAttempts} starts`,
        },
        key: `trigger:${id}:${setAt}:${number}`,
      });
      projects.update(id, { nextRunAt: null, phase: "build" });
    });
    this.changed(project);
    void this.deps.wake(id);
  }

  private endRound(project: Project, round: Round): void {
    const { projects, inbox, inboxStore, removeWorktrees, wake } = this.deps;
    const { id } = project;
    const { number, seq, mission } = round;
    const own = readRoster(project, this.deps).sessions.filter((s) =>
      isOf(round, s),
    );
    const builds = own.filter((s) => s.role === "build");
    const build = mission.measure ? builds[0] : builds.at(-1);
    const kept = build?.integrations
      .filter((i) => i.state === "merged" && i.value !== undefined)
      .at(-1);
    const value = (kept ?? build?.integrations.at(-1))?.value;
    const finished = projects
      .eventsOf(id, { kinds: ["message"], after: seq })
      .some((e) => e.data.finished === true);
    const reason = build || mission.measure ? whyDropped(build) : NO_RESULT;
    const result: Partial<MissionRoundView> = {
      ...(value !== undefined && { value }),
      ...(kept
        ? { outcome: "kept" }
        : finished && !mission.measure
          ? { outcome: "done" }
          : { outcome: "dropped", reason }),
    };
    // An explorer that couldn't start matters when nothing came after it.
    const mattered = build ? [build] : finished ? [] : own;
    const events = projects.eventsOf(id, { after: seq });
    // A person who spoke since knows of it, and let the mission go on.
    const isNews = ({ taskId }: ProjectSession) => {
      const failed = events.find((e) => e.key === neverStartedKey(taskId));
      return !events.some((e) => isSpoken(e) && e.seq > (failed?.seq ?? 0));
    };
    const unstarted = mattered.find((s) => neverStarted(s) && isNews(s));
    const item = this.roundItem(project, round, result, unstarted);
    const created = transaction(() => {
      for (const session of builds) {
        if (!session.task || isSettled(session)) continue;
        projects.addEvent(id, {
          kind: "integration",
          actor: SUPERVISOR,
          taskId: session.taskId,
          data: {
            state: "dropped",
            turn: session.task.turnCount,
            givenUp: true,
            repo: session.repo,
            round: number,
            text: `Round ${number} is over: the last work of "${session.title}" is not merged`,
          },
        });
      }
      projects.addEvent(id, {
        kind: "attempt_result",
        actor: SUPERVISOR,
        data: {
          number,
          ...(build && { title: build.title }),
          ...result,
          text: [
            `Round ${number}: ${result.outcome}`,
            ...(value === undefined ? [] : [`measured ${value}`]),
            ...(result.reason ? [result.reason] : []),
          ].join(", "),
        },
        key: `round:${id}:${seq}`,
      });
      projects.update(id, { nextRunAt: null });
      return item && inboxStore.put(item) === "created";
    });
    if (item && created) inbox.announce(item);
    this.changed(project);
    const builders = own.filter((s) => s.builder);
    if (builders.length > 0) removeWorktrees(project, builders);
    void wake(id);
  }

  /** What the person has to hear of a round that ended by itself. */
  private roundItem(
    project: Project,
    { number, seq, mission }: Round,
    { outcome, reason }: Partial<MissionRoundView>,
    unstarted?: ProjectSession,
  ): NewItem | undefined {
    const { id, title } = project;
    // The next one would most likely fail the same way, so it waits.
    if (unstarted) {
      return projectItem(project, {
        id: `itm_${id}_round_${seq}`,
        kind: "failure",
        dedupeKey: roundKey(id),
        title: `Round ${number} could not start its session: ${title}`,
        body: [
          "No other round starts until you answer. Dismiss this to stop the project.",
          "The error:",
          commandList([unstarted.error ?? ""]),
        ].join("\n\n"),
      });
    }
    if (mission.measure || outcome !== "dropped") return undefined;
    const run = this.deps.projects
      .eventsOf(id, { kinds: ["attempt"], after: seq })
      .at(-1);
    return projectItem(project, {
      id: `itm_${id}_round_${seq}`,
      kind: "result",
      dedupeKey: resultKey(id),
      title: `Round ${number} has no result: ${title}`,
      body: [`${reason}.`, ...lastWords(run)].join("\n\n"),
    });
  }

  /** With a measure, the coordinator wraps up; else the last round did. */
  private end(
    project: Project,
    { mission, setAt, rounds }: MissionState,
    why: string,
  ): void {
    const { projects, inbox, inboxStore, wake } = this.deps;
    const { id, title } = project;
    const wrapUp = mission?.measure !== undefined;
    const text = `The mission is over: ${why}`;
    const item: NewItem | undefined = wrapUp
      ? undefined
      : projectItem(project, {
          id: `itm_${id}_mission_${setAt}`,
          kind: "result",
          dedupeKey: missionKey(id),
          title: `The mission is over: ${title}`,
          body: `${text}. It ran ${roundsDone(rounds)} rounds, and no other starts. Change the mission to go on.`,
        });
    transaction(() => {
      projects.addEvent(id, {
        kind: "lifecycle",
        actor: SUPERVISOR,
        data: { missionOver: true, ...(wrapUp && { wrapUp }), text },
        key: `mission:${id}:${setAt}`,
      });
      projects.update(id, {
        nextRunAt: null,
        ...(wrapUp && { phase: "review" }),
      });
      if (item) inboxStore.put(item);
    });
    if (item) inbox.announce(item);
    this.changed(project);
    void wake(id);
  }

  private changed(project: Project): void {
    this.deps.hints.emit("projects", project);
  }
}

/** The number to beat, or why there is none. Dropped when the mission changed
 * during the measure: it is taken again. */
export function storeBaseline(
  deps: Pick<MissionsDeps, "projects" | "inbox" | "inboxStore" | "hints">,
  projectId: string,
  { setAt }: MissionState,
  result: { head?: string; value?: number; output: string; broken?: boolean },
): void {
  const { projects, inbox, inboxStore, hints } = deps;
  const { head, value, output, broken } = result;
  const reason = broken
    ? "The measure could not run"
    : "The measure printed no number";
  const stored = transaction(() => {
    const project = projects.get(projectId);
    const state = readMission(projectId, projects);
    const { measure } = state.mission ?? {};
    if (!project || !measure || state.setAt !== setAt) return undefined;
    projects.addEvent(projectId, {
      kind: "attempt_result",
      actor: SUPERVISOR,
      data: {
        number: 0,
        outcome: "baseline",
        ...(value === undefined ? { reason } : { value, head }),
        text: value === undefined ? reason : `Before the first round: ${value}`,
      },
    });
    if (value !== undefined) return { project };
    const item = projectItem(project, {
      id: `itm_${projectId}_measure_${setAt}`,
      kind: "failure",
      dedupeKey: measureKey(projectId),
      title: `The mission can't start: ${project.title}`,
      body: [
        `${reason}, so no round starts. Its last line has to be one number. Set the mission again to try again.`,
        commandList([measure.command]),
        ...(output ? ["It printed:", commandList([output])] : []),
      ].join("\n\n"),
    });
    const created = inboxStore.put(item) === "created";
    return { project, item: created ? item : undefined };
  });
  if (stored?.item) inbox.announce(stored.item);
  if (stored) hints.emit("projects", stored.project);
}
