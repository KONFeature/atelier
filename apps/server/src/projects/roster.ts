/**
 * Where a coordinated project stands: its sessions, those not started yet
 * included, and what was merged and checked. Read from its events, so there is
 * nothing else to keep in step.
 */
import type {
  InboxAnswer,
  ProjectChecks,
  ProjectSessionView,
  TaskRole,
} from "@atelier/spec";
import type {
  ProjectTasks,
  TaskSnapshot,
  TaskState,
} from "../sessions/index.ts";
import { branchName } from "./integration.ts";
import type { Project, ProjectEvent, ProjectStore } from "./project.store.ts";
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
  checks?: ProjectChecks;
  skipped?: string[];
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
  checks: ProjectChecks;
  /** Absent with an `error`: they could not run. */
  head?: string;
  failing: string[];
  error?: string;
  /** To know what fails before anyone is blamed, or for `finish`. */
  reason: "baseline" | "requested";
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
  integrations: IntegrationRecord[];
  createdAt: string;
}

export interface Roster {
  /** The first one is the one the person launched. */
  sessions: ProjectSession[];
  /** Where the project branch began. */
  base?: string;
  /** The commits of a solo session come before `base`. */
  adopted?: boolean;
  checkRuns: (CheckRun & { seq: number })[];
  /** `finish` waits for a run on the current head. */
  checkRequested: boolean;
  /** A person approved a brief, this one or an earlier one. */
  approvedOnce: boolean;
}

export function readRoster(
  project: Project,
  { projects, tasks }: { projects: ProjectStore; tasks: ProjectTasks },
): Roster {
  const roster: Roster = {
    sessions: [],
    checkRuns: [],
    checkRequested: false,
    approvedOnce: false,
  };
  const byId = new Map<string, ProjectSession>();
  const add = (event: ProjectEvent, taskId: string, data: SessionRequest) => {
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
      "message",
      "session_started",
      "session_ended",
      "integration",
    ],
  });
  for (const event of events) {
    const { kind, taskId, key, data } = event;
    const session = taskId ? byId.get(taskId) : undefined;
    if (kind === "created" && taskId) {
      const { title, prompt } = project;
      add(event, taskId, { role: "explore", title, text: prompt });
    } else if (kind === "message" && taskId && key === requestKey(taskId)) {
      add(event, taskId, data as SessionRequest);
    } else if (kind === "approved") {
      roster.approvedOnce = true;
    } else if (kind === "integration") {
      if (session) session.integrations.push(data as IntegrationRecord);
      else if (data.state === "base") {
        roster.base = String(data.head);
        roster.adopted = data.adopted === true;
      } else if (data.state === "check_requested") roster.checkRequested = true;
      else if (data.state === "checked") {
        const run = data as CheckRun;
        roster.checkRuns.push({ ...run, seq: event.seq });
        if (run.reason === "requested") roster.checkRequested = false;
      }
    } else if (session?.pending && key) {
      const never = key === neverStartedKey(session.taskId);
      if (!never && key !== startedKey(session.taskId)) continue;
      session.pending = false;
      session.deleted = !never;
      session.state = never ? (data.state as TaskState) : "failed";
      session.error = never
        ? (data.error as string | undefined)
        : "The session was deleted.";
    }
  }
  return roster;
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
  // One sent again for its checks alone has the same text.
  const from = events
    .map((e) => e.kind === "brief" && e.data.rewritten === true)
    .lastIndexOf(true, approved);
  return events
    .slice(Math.max(from, 0))
    .filter((e) => e.actor.kind === "user")
    .flatMap(ownWords);
}

/** Asked for, but nobody builds or reviews before a person approved. */
export function awaitsApproval(
  project: Pick<Project, "approvedAt">,
  { pending, role }: ProjectSession,
): boolean {
  return pending && role !== "explore" && !project.approvedAt;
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
  if (mode !== "coordinated") return;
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

export function baselineOf(
  { checkRuns }: Roster,
  checks: ProjectChecks,
): CheckRun | undefined {
  return checkRuns.find(
    (run) => run.reason === "baseline" && sameChecks(run.checks, checks),
  );
}

/** Checks that already failed before any work: nobody has to fix them. */
export function brokenOnBase(roster: Roster, checks: ProjectChecks): string[] {
  const run = baselineOf(roster, checks);
  return run?.head && run.head === roster.base ? run.failing : [];
}

/** Whether `head` passed `checks`, apart from those that failed on the base. */
export function hasPassed(
  roster: Roster,
  checks: ProjectChecks,
  head: string,
): boolean {
  if (checks.commands.length === 0) return true;
  const broken = new Set(brokenOnBase(roster, checks));
  const passed = (
    at: { head?: string; checks?: ProjectChecks },
    not: string[],
  ) =>
    at.head === head &&
    sameChecks(at.checks, checks) &&
    not.every((command) => broken.has(command));
  return (
    roster.checkRuns.some((run) => passed(run, run.failing)) ||
    roster.sessions.some((s) =>
      s.integrations.some(
        (i) => i.state === "merged" && passed(i, i.skipped ?? []),
      ),
    )
  );
}
