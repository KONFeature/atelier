import {
  type InboxAnswer,
  type InboxItemView,
  type InboxKind,
  type ProjectChecks,
  type ProjectEventView,
  type ProjectPhase,
  type ProjectSessionView,
  type ProjectStatus,
  type ProjectSummary,
  type RepoChecks,
  repoShortName,
  type TaskRole,
} from "@atelier/spec";
import type { BadgeVariant } from "@/components/ui/badge";
import { formatRelativeTime } from "./formatters.ts";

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
  }: Pick<ProjectSummary, "status" | "needs" | "ownerId">,
  userId: string | undefined,
): Presentation {
  if (status !== "waiting" || !needs) return PROJECT_STATUS[status];
  return needs === "question" && ownerId !== userId
    ? { ...NEEDS.question, label: "Question" }
    : NEEDS[needs];
}

/** What an open item of this session already shows. */
export function heldByItem(
  taskId: string,
  open: Pick<InboxItemView, "taskId" | "kind" | "details">[],
): { reply: boolean; error: boolean } {
  const own = open.filter((i) => i.taskId === taskId);
  return {
    reply: own.some((i) => i.kind === "result" || i.details.report),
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

export function isFinished(status: ProjectStatus): boolean {
  return status === "done" || status === "failed" || status === "stopped";
}

export const PHASES: { id: ProjectPhase; label: string }[] = [
  { id: "explore", label: "Explore" },
  { id: "decide", label: "Decide" },
  { id: "build", label: "Build" },
  { id: "review", label: "Review" },
];

export const ROLES: Record<TaskRole, string> = {
  solo: "Session",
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
  created: "launched the project",
  message: "wrote",
  brief: "updated the brief",
  approved: "approved the brief",
  decision: "answered",
  session_started: "started a session",
  session_ended: "finished a turn",
  integration: "reported",
  attempt: "ran",
  trigger: "started a round",
  attempt_result: "ended a round",
  pull_request: "found a pull request",
  budget: "set the budget",
  lifecycle: "changed the project's state",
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
      if (data.finished) return "finished the project";
      if (data.role) return "asked for a new session";
      if (data.reply) return "answered";
      return actor.kind === "coordinator" && !taskId ? "asked" : "wrote";
    case "decision":
      if (data.dismissed) return "closed a question without answering";
      if (data.mission !== undefined) {
        return data.mission ? "set the mission" : "removed the mission";
      }
      return data.answer ? "answered" : "changed the checks";
    case "integration":
      return INTEGRATION_LABELS[String(data.state)] ?? "reported";
    case "attempt":
      return RUN_LABELS[String(data.outcome)] ?? "ran";
    case "session_ended":
      if (data.facts) return "saw the sandbox restart under a session";
      if (data.state === "failed") return "saw a session fail";
      return data.state === "cancelled"
        ? "saw a session cancelled"
        : "finished a turn";
    case "budget":
      if (actor.kind === "supervisor") {
        return "stopped the work: the budget is spent";
      }
      break;
    case "lifecycle":
      if (data.wrapUp && !data.missionOver) {
        return "asked the coordinator to go on";
      }
      if (data.mode === "coordinated") return "gave it a coordinator";
      if (typeof data.lifecycle === "string") {
        return `marked the project ${data.lifecycle}`;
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

/** One line of a project's history: who, did what, and what they said. */
export function describeEvent(
  event: ProjectEventView,
  sessions: Pick<ProjectSessionView, "taskId" | "title">[] = [],
): {
  who: string;
  what: string;
  text?: string;
} {
  const { actor } = event;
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
  const what = eventLabel(event);
  // A person or the coordinator talking to one session: say which.
  const to =
    event.kind === "message" && what === "wrote"
      ? sessions.find((s) => s.taskId === event.taskId)?.title
      : undefined;
  const fixed =
    forCoordinator(event) ||
    event.data.mode ||
    event.kind === "trigger" ||
    event.kind === "attempt_result";
  const text = fixed
    ? undefined
    : event.data.restart
      ? "The sandbox restarted, and the agent was told to go on."
      : eventText(event);
  return { who, what: to ? `wrote to “${to}”` : what, text };
}
