import {
  type Autonomy,
  type InboxAnswer,
  type InboxItemView,
  type InboxKind,
  type ProjectChecks,
  type ProjectDetail,
  type ProjectEventView,
  type ProjectNote,
  type ProjectSessionView,
  type ProjectStatus,
  type ProjectSummary,
  type RepoChecks,
  repoShortName,
  type TaskRole,
} from "@atelier/spec";
import type { BadgeVariant } from "@/components/ui/badge";
import { formatDateTime, formatRelativeTime } from "./formatters.ts";

interface Presentation {
  label: string;
  variant: BadgeVariant;
}

export const PROJECT_STATUS: Record<ProjectStatus, Presentation> = {
  starting: { label: "Starting", variant: "info" },
  running: { label: "Running", variant: "info" },
  waiting: { label: "Waiting for an answer", variant: "warning" },
  scheduled: { label: "Scheduled", variant: "neutral" },
  idle: { label: "Idle", variant: "neutral" },
  done: { label: "Done", variant: "success" },
  failed: { label: "Failed", variant: "danger" },
  stopped: { label: "Stopped", variant: "neutral" },
};

export const SESSION_STATE: Record<ProjectSessionView["state"], Presentation> =
  {
    opening: { label: "Starting", variant: "info" },
    recovering: { label: "Reconnecting", variant: "info" },
    running: { label: "Running", variant: "info" },
    blocked: { label: "Waiting for an answer", variant: "warning" },
    idle: { label: "Finished its turn", variant: "success" },
    incomplete: { label: "Stopped early", variant: "warning" },
    failed: { label: "Failed", variant: "danger" },
    cancelled: { label: "Cancelled", variant: "neutral" },
  };

const NEEDS: Record<InboxKind, Presentation> = {
  failure: { label: "Problem", variant: "danger" },
  question: { label: "Question for you", variant: "warning" },
  review: { label: "To approve", variant: "warning" },
  result: { label: "Result to read", variant: "success" },
};

/** A waiting project says what it waits for. */
export function projectBadge(
  {
    status,
    needs,
    ownerId,
    mode,
  }: Pick<ProjectSummary, "status" | "needs" | "ownerId" | "mode">,
  userId: string | undefined,
): Presentation {
  if (status !== "waiting" || !needs) return PROJECT_STATUS[status];
  // All a quick task has to approve is a plan.
  if (needs === "review" && mode === "solo") {
    return { label: "Plan to approve", variant: "warning" };
  }
  return needs === "question" && ownerId !== userId
    ? { ...NEEDS.question, label: "Question" }
    : NEEDS[needs];
}

/** What an open item of this session already shows. */
export function heldByItem(
  { taskId, role }: Pick<ProjectSessionView, "taskId" | "role">,
  open: Pick<InboxItemView, "taskId" | "kind" | "details">[],
): { reply: boolean; error: boolean } {
  const own = open.filter((i) => i.taskId === taskId);
  return {
    reply:
      own.some((i) => i.kind === "result" || i.details.report) ||
      // A quick task's plan folds its agent's message, and has no session.
      open.some(
        (i) =>
          i.details.agentMessage !== undefined &&
          (i.taskId === taskId || (!i.taskId && role === "solo")),
      ),
    error: own.some(
      (i) => i.details.why === "error" || i.details.why === "launch",
    ),
  };
}

export function sessionBadge(
  { taskId, state }: Pick<ProjectSessionView, "taskId" | "state">,
  open: Pick<InboxItemView, "taskId" | "kind">[],
): Presentation {
  return open.some((i) => i.taskId === taskId && i.kind === "question")
    ? { label: "Waiting for answers", variant: "warning" }
    : SESSION_STATE[state];
}

/** A turn is under way, so its last reply is an earlier one. */
export function isSessionBusy(state: ProjectSessionView["state"]): boolean {
  return ["opening", "recovering", "running", "blocked"].includes(state);
}

const QUIET_MINUTES = 5;

/** When a session last did something: a running one that is quiet says so. */
export function activityLabel(
  {
    state,
    lastActivityAt,
  }: Pick<ProjectSessionView, "state" | "lastActivityAt">,
  now: number,
): string {
  const quiet = Math.floor((now - Date.parse(lastActivityAt)) / 60_000);
  if (state !== "running" || !(quiet >= QUIET_MINUTES)) {
    return `active ${formatRelativeTime(lastActivityAt)}`;
  }
  return `No activity for ${quiet < 60 ? `${quiet} min` : `${Math.floor(quiet / 60)} h`}`;
}

export function isWorking(status: ProjectStatus): boolean {
  return status === "starting" || status === "running";
}

/** A quick task's approved plan, with nothing for the person to deal with first. */
export function planStarts(
  project: Pick<
    ProjectDetail,
    "mode" | "status" | "approvedAt" | "sessions" | "items"
  >,
): boolean {
  const main = project.sessions.find((s) => s.role === "solo")?.taskId;
  return (
    project.mode === "solo" &&
    !!project.approvedAt &&
    !isFinished(project.status) &&
    !project.items.some(
      (i) =>
        i.details.why === "adopt" ||
        (i.taskId === main &&
          ["question", "result", "failure"].includes(i.kind)),
    )
  );
}

export function isFinished(status: ProjectStatus): boolean {
  return status === "done" || status === "failed" || status === "stopped";
}

export const AUTONOMY: { value: Autonomy; label: string; short: string }[] = [
  {
    value: "low",
    label: "Low: shows you a plan before any code",
    short: "Low autonomy",
  },
  {
    value: "medium",
    label: "Medium: asks for the real decisions",
    short: "Medium autonomy",
  },
  {
    value: "high",
    label: "High: asks only what can't be undone",
    short: "High autonomy",
  },
];

export const ROLES: Record<TaskRole, string> = {
  // Only read on a planned page: the session of an adopted quick task.
  solo: "First",
  explore: "Explore",
  build: "Build",
  review: "Review",
};

const MERGE_STATE: Record<
  NonNullable<ProjectSessionView["integration"]>,
  Presentation
> = {
  waiting: { label: "Waiting to merge", variant: "neutral" },
  merging: { label: "Merging", variant: "info" },
  merged: { label: "Merged", variant: "success" },
  conflict: { label: "Merge conflict", variant: "danger" },
  check_failed: { label: "Checks failed", variant: "danger" },
  uncommitted: { label: "Nothing committed to merge", variant: "warning" },
  environment: { label: "Couldn't merge", variant: "danger" },
};

/** Where a session's work stands. */
export function mergeState({
  integration,
  givenUp,
}: Pick<ProjectSessionView, "integration" | "givenUp">):
  | Presentation
  | undefined {
  if (!integration) {
    return givenUp ? { label: "Left out", variant: "neutral" } : undefined;
  }
  const state = MERGE_STATE[integration];
  return givenUp
    ? { label: `${state.label}, given up`, variant: "danger" }
    : state;
}

const GITHUB_REPO =
  /^(?:https:\/\/|ssh:\/\/git@|git@)github\.com[/:][\w.-]+\/[\w.-]+\/?$/i;

/** `owner/name` for a repo on github.com, else the whole URL: an agent wrote
 * it, and another host must show. */
export function repoLabel(url: string): string {
  return GITHUB_REPO.test(url) ? repoShortName(url) : url;
}

/** The repo a pull request is in, or its URL when that can't be told. */
export function pullRequestRepo(url: string): string {
  const found = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/\d+/i.exec(url);
  return found?.[1] ?? url;
}

/** One repo's checks while a person edits them. */
export interface RepoChecksDraft {
  /** Absent for the repo the project was launched on. */
  repo?: string;
  setup: string;
  commands: { key: number; text: string }[];
}

/** The main repo first, then the others. */
export function checksDraft(
  checks: ProjectChecks | undefined,
): [RepoChecksDraft, ...RepoChecksDraft[]] {
  const draft = (of: RepoChecks | undefined) => ({
    setup: of?.setup ?? "",
    commands: (of?.commands ?? []).map((text, key) => ({ key, text })),
  });
  return [
    draft(checks),
    ...(checks?.others ?? []).map((other) => ({
      repo: other.repo,
      ...draft(other),
    })),
  ];
}

/** What saving the draft sends: blank commands are left out, no repo is. */
export function draftedChecks([main, ...others]: [
  RepoChecksDraft,
  ...RepoChecksDraft[],
]): ProjectChecks {
  const checks = ({ setup, commands }: RepoChecksDraft): RepoChecks => ({
    ...(setup.trim() ? { setup } : {}),
    commands: commands.map((c) => c.text).filter((text) => text.trim()),
  });
  return {
    ...checks(main),
    ...(others.length > 0
      ? {
          others: others.map((other) => ({
            repo: other.repo ?? "",
            ...checks(other),
          })),
        }
      : {}),
  };
}

/** A coordinator run is noise unless it failed. */
export function isQuietRun({ kind, data }: ProjectEventView): boolean {
  return (
    kind === "attempt" &&
    data.outcome !== "error" &&
    data.outcome !== "turn_cap"
  );
}

const EVENT_LABELS: Record<ProjectEventView["kind"], string> = {
  created: "launched the mission",
  message: "wrote",
  brief: "updated the plan",
  approved: "approved the plan",
  decision: "answered",
  note: "noted",
  session_started: "started an agent",
  session_ended: "finished a turn",
  integration: "reported",
  attempt: "ran",
  trigger: "started a round",
  attempt_result: "ended a round",
  pull_request: "found a pull request",
  budget: "set the budget",
  lifecycle: "changed the mission's state",
};

/** History's lines: a session asked for and started is one line, and a
 * coordinator run is noise unless asked for. */
export function historyEvents(
  events: ProjectEventView[],
  runs = false,
): ProjectEventView[] {
  const started = new Set(
    events.flatMap((e) => (e.kind === "session_started" ? [e.taskId] : [])),
  );
  return events.filter(
    (e) =>
      (runs || !isQuietRun(e)) &&
      !(e.kind === "message" && e.data.role && started.has(e.taskId)),
  );
}

/** An event Atelier wrote for the coordinator to read. */
function forCoordinator({ kind, data }: ProjectEventView): boolean {
  return kind === "lifecycle" && data.wrapUp === true && !data.missionOver;
}

/** What a person answered, in words. */
function answerText(answer: InboxAnswer): string {
  switch (answer.kind) {
    case "message":
      return answer.text;
    case "fields":
      return Object.values(answer.values)
        .flat()
        .map((value) =>
          typeof value === "boolean" ? (value ? "Yes" : "No") : value,
        )
        .join(", ");
    case "approve":
      return answer.note ?? "";
    case "revise":
      return answer.comments
        .map(({ quote, text }) => (quote ? `“${quote}”: ${text}` : text))
        .join("\n");
  }
}

function eventText({ kind, data }: ProjectEventView): string | undefined {
  if (data.state === "restored" && typeof data.moved === "string") {
    return `The last one was ${data.moved}. You can still get them back from it.`;
  }
  if (kind === "decision" || kind === "approved") {
    if (data.answer) {
      const answer = answerText(data.answer as InboxAnswer);
      // An agent can have written the title and the choice, not the answer:
      // on one line each, they can't pass for it.
      const line = (text: unknown) => String(text).replace(/\s+/g, " ");
      return [
        data.title && `About: ${line(data.title)}`,
        data.choice && `Chose: ${line(data.choice)}`,
        answer && `Answer: ${answer}`,
      ]
        .filter(Boolean)
        .join("\n");
    }
    // Commands are only shown where hidden characters are made visible.
    if (data.checks) return undefined;
  }
  // A started session's prompt is long and repeats the brief.
  const text = data.role ? data.title : (data.text ?? data.error ?? data.title);
  return typeof text === "string" && text ? text : undefined;
}

const INTEGRATION_LABELS: Record<string, string> = {
  base: "set up the branch",
  checkouts: "found other repositories",
  merged: "merged work",
  conflict: "hit a merge conflict",
  check_failed: "saw a check fail",
  uncommitted: "found nothing to merge",
  environment: "couldn't merge",
  dropped: "left work out",
  restored: "took unmeasured commits off the branch",
  check_requested: "asked for the checks",
  checked: "ran the checks",
};

const RUN_LABELS: Record<string, string> = {
  error: "failed",
  turn_cap: "failed: it took too many steps",
  aborted: "was stopped",
};

function eventLabel(event: ProjectEventView): string {
  const { kind, actor, taskId, data } = event;
  switch (kind) {
    case "trigger":
    case "attempt_result":
      if (typeof data.number === "number") {
        const verb = kind === "trigger" ? "started" : "ended";
        return `${verb} round ${data.number}`;
      }
      break;
    case "message":
      if (data.restart) return "told the agent to go on";
      if (data.finished) return "finished the mission";
      if (data.role) return "asked for a new agent";
      if (data.questionId) return "saw the agent ask a question";
      if (data.report) return "sent a recap";
      if (data.reply) return "answered";
      return actor.kind === "coordinator" && !taskId ? "asked" : "wrote";
    case "approved":
      if (actor.kind === "coordinator") return "started the plan on its own";
      break;
    case "decision":
      if (data.dismissed) {
        return data.why === "adopt"
          ? "gave up on starting the plan"
          : "closed a question without answering";
      }
      if (data.mission !== undefined) {
        return data.mission ? "set the repeat" : "removed the repeat";
      }
      return data.answer ? "answered" : "changed the checks";
    case "integration":
      return INTEGRATION_LABELS[String(data.state)] ?? "reported";
    case "attempt":
      return RUN_LABELS[String(data.outcome)] ?? "ran";
    case "session_started":
      if (data.role === "explore") return "started an explorer";
      if (data.role === "solo") return "started the agent";
      break;
    case "session_ended":
      if (data.facts) return "saw the sandbox restart";
      if (data.state === "failed") {
        return actor.kind === "agent"
          ? "stopped on an error"
          : "saw an agent fail";
      }
      return data.state === "cancelled"
        ? "saw an agent cancelled"
        : "finished a turn";
    case "budget":
      if (actor.kind === "supervisor") {
        return "stopped the work: the budget is spent";
      }
      break;
    case "lifecycle":
      if (typeof data.autonomy === "string") {
        return `set autonomy to ${data.autonomy}`;
      }
      if (data.wrapUp && !data.missionOver) {
        return "asked the coordinator to go on";
      }
      if (data.mode === "coordinated") return "started following the plan";
      if (data.withdrawn) return "withdrew the approval of the plan";
      if (typeof data.lifecycle === "string") {
        return `marked the mission ${data.lifecycle}`;
      }
      break;
    case "pull_request": {
      const where =
        typeof data.url === "string" ? ` in ${pullRequestRepo(data.url)}` : "";
      return data.state === "merged"
        ? `saw the pull request${where} merged`
        : `found a pull request${where}`;
    }
  }
  return EVENT_LABELS[kind] ?? "did something";
}

/** An agent's words on one line, so they can't pass for another line. */
const oneLine = (text: unknown) => String(text).replace(/\s+/g, " ");

/** Events whose stored text is written for the coordinator. */
function ownText(event: ProjectEventView): string | undefined {
  const { kind, data } = event;
  if (data.restart) {
    return "The sandbox restarted, and the agent was told to go on.";
  }
  if (data.withdrawn) return "The work goes on as before.";
  if (kind !== "message") return undefined;
  if (data.asked) {
    return oneLine((data.asked as { question: string }).question);
  }
  // A recap's first sentence says it all; the rest is the deep dive's.
  if (typeof data.outcome === "string") return oneLine(data.outcome);
  return undefined;
}

/** One line of a project's history: who, did what, and what they said. */
export function describeEvent(
  event: ProjectEventView,
  sessions: Pick<ProjectSessionView, "taskId" | "title" | "role">[] = [],
): {
  who: string;
  what: string;
  text?: string;
} {
  // A restart is recorded as the agent's turn ending.
  const actor =
    event.data.facts === undefined
      ? event.actor
      : ({ kind: "supervisor" } as const);
  const who =
    actor.kind === "user"
      ? (event.actorName ?? "Someone")
      : actor.kind === "agent"
        ? "The agent"
        : actor.kind === "coordinator"
          ? event.kind === "attempt"
            ? "Coordinator run"
            : "The coordinator"
          : "Atelier";
  const session = sessions.find((s) => s.taskId === event.taskId);
  const name = !session
    ? undefined
    : session.role === "solo"
      ? "the agent"
      : `“${session.title}”`;
  // The one alert that isn't a question is a silence; its text holds a time.
  const silent =
    event.kind === "message" && !!event.data.alert && !event.data.questionId;
  let what = eventLabel(event);
  // A person or the coordinator talking to one session: say which.
  if (silent) what = `saw ${name ?? "an agent"} go silent`;
  else if (event.kind === "message" && what === "wrote" && name) {
    what = `wrote to ${name}`;
  }
  const fixed =
    forCoordinator(event) ||
    typeof event.data.autonomy === "string" ||
    event.kind === "trigger" ||
    event.kind === "attempt_result";
  const { runningCommand: command, since } = event.data;
  const text = fixed
    ? undefined
    : silent
      ? [
          typeof since === "string" &&
            `Nothing since ${formatDateTime(since)}.`,
          command
            ? `It was running: ${oneLine(command)}`
            : "A long command is silent too.",
        ]
          .filter(Boolean)
          .join(" ")
      : (ownText(event) ?? eventText(event));
  // An agent's words can't pass for another line. A person's keep theirs, and
  // an answer's lines are already made one each.
  const kept =
    actor.kind === "user" ||
    event.kind === "decision" ||
    event.kind === "approved";
  const flat = kept || !text ? text : oneLine(text);
  return { who, what, text: flat };
}

/** A note in two short lines: what was asked or achieved, then the answer or
 * how. Only an agent's question has a `questionId`. */
export function noteLines(data: Record<string, unknown>): {
  title: string;
  detail?: string;
} {
  const title = oneLine(data.title);
  const detail =
    typeof data.detail === "string" ? oneLine(data.detail) : undefined;
  return data.questionId
    ? {
        title: `The agent asked: ${title}`,
        detail: detail && `Answered: ${detail}`,
      }
    : { title, detail };
}

/** A mission's row has one line for its last note. */
export function noteSummary({ note, title, detail }: ProjectNote): string {
  return oneLine(
    note === "decision" && detail ? `${title} → ${detail}` : title,
  );
}

/** Turns, merges, checks and what the coordinator tells a session: only the
 * deep dive shows them. */
export function isMachinery({
  kind,
  actor,
  taskId,
  data,
}: ProjectEventView): boolean {
  if (
    ["attempt", "session_started", "session_ended", "integration"].includes(
      kind,
    )
  ) {
    return true;
  }
  // An alert is followed by the question's item, or by the note of its answer.
  if (data.restart || data.alert || (kind === "lifecycle" && data.wrapUp)) {
    return true;
  }
  return (
    kind === "message" &&
    actor.kind === "coordinator" &&
    !!taskId &&
    !data.reply &&
    !data.finished
  );
}

/** Newest first, under one heading per day. */
export function byDay(
  events: ProjectEventView[],
  now = new Date(),
): { day: string; events: ProjectEventView[] }[] {
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  const label = (at: Date) =>
    at.toDateString() === now.toDateString()
      ? "Today"
      : at.toDateString() === yesterday.toDateString()
        ? "Yesterday"
        : at.toLocaleDateString(undefined, {
            weekday: "short",
            month: "short",
            day: "numeric",
          });
  const days: { day: string; events: ProjectEventView[] }[] = [];
  for (const event of [...events].reverse()) {
    const day = label(new Date(event.at));
    const last = days.at(-1);
    if (last?.day === day) last.events.push(event);
    else days.push({ day, events: [event] });
  }
  return days;
}

/** The one line under the title when nothing waits for the person. */
export function happening(
  project: Parameters<typeof planStarts>[0] &
    Pick<ProjectDetail, "deciding" | "nextRunAt">,
): string | undefined {
  if (planStarts(project)) {
    return "The plan is set: it's about to start. The agent finishes and commits its work first.";
  }
  const busy = project.sessions.filter((s) => isSessionBusy(s.state)).length;
  switch (project.status) {
    case "starting":
      return "Setting up the sandbox.";
    case "running":
      if (busy > 1) return `${busy} agents are working.`;
      if (busy === 1) return "An agent is working.";
      return project.deciding || project.mode === "coordinated"
        ? "The coordinator is deciding what's next."
        : "Working.";
    case "scheduled":
      return project.nextRunAt
        ? `Next round ${formatDateTime(project.nextRunAt)}.`
        : "Waiting for the next round.";
    case "failed":
      return undefined;
    default:
      return "Nothing needs you.";
  }
}

/** The last recap: the open result's, else its event's text, which keeps the
 * warnings added to the recap. */
export function lastRecap({
  items,
  events,
}: Pick<ProjectDetail, "items" | "events">):
  | { body: string; deepDive?: string; agentMessage?: string }
  | undefined {
  const open = [...items]
    .reverse()
    .find(
      (i) =>
        i.status === "open" &&
        (i.kind === "result" || i.details.report) &&
        i.details.why !== "answer",
    );
  if (open) {
    const { deepDive, agentMessage } = open.details;
    return { body: open.body, deepDive, agentMessage };
  }
  const data = [...events]
    .reverse()
    .find(
      (e) =>
        e.kind === "message" &&
        (e.data.report || e.data.finished) &&
        typeof e.data.outcome === "string",
    )?.data;
  if (!data) return undefined;
  return {
    body: String(data.text),
    deepDive: typeof data.deepDive === "string" ? data.deepDive : undefined,
  };
}

const SEEN = "atelier.seenNote.";

/** The newest note seen on the mission's page, in this browser. */
export function markNoteSeen(projectId: string, seq: number): void {
  try {
    localStorage.setItem(SEEN + projectId, String(seq));
  } catch {
    // Private mode / quota: the dot stays.
  }
}

export function isNoteNew(projectId: string, seq: number): boolean {
  try {
    return seq > Number(localStorage.getItem(SEEN + projectId) ?? 0);
  } catch {
    return false;
  }
}
