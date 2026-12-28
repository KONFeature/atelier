import type {
  InboxAnswer,
  ProjectEventView,
  ProjectSessionView,
  ProjectStatus,
} from "@atelier/spec";
import type { BadgeVariant } from "@/components/ui/badge";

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

export function isWorking(status: ProjectStatus): boolean {
  return status === "starting" || status === "running";
}

export function isFinished(status: ProjectStatus): boolean {
  return status === "done" || status === "failed" || status === "stopped";
}

const EVENT_LABELS: Record<ProjectEventView["kind"], string> = {
  created: "launched the project",
  message: "wrote",
  brief: "updated the brief",
  approved: "approved the brief",
  decision: "answered",
  session_started: "started a session",
  session_ended: "finished a turn",
  integration: "merged work",
  attempt: "ran an attempt",
  pull_request: "found a pull request",
  budget: "set the budget",
  lifecycle: "changed the project's state",
};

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
      return answer.note ?? "Approved";
    case "revise":
      return answer.comments.map((comment) => comment.text).join("\n");
  }
}

function eventText({ kind, data }: ProjectEventView): string | undefined {
  if (kind === "decision" && data.answer) {
    return `${data.title}\n${answerText(data.answer as InboxAnswer)}`;
  }
  const text = data.text ?? data.error ?? data.title;
  return typeof text === "string" && text ? text : undefined;
}

function eventLabel({ kind, actor, data }: ProjectEventView): string {
  if (kind === "budget" && actor.kind === "supervisor") {
    return "stopped the work: the budget is spent";
  }
  if (kind === "lifecycle" && typeof data.lifecycle === "string") {
    return `marked the project ${data.lifecycle}`;
  }
  if (kind === "pull_request" && data.state === "merged") {
    return "saw the pull request merged";
  }
  return EVENT_LABELS[kind] ?? kind;
}

/** One line of a project's history: who, did what, and what they said. */
export function describeEvent(event: ProjectEventView): {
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
          ? "The coordinator"
          : "Atelier";
  return { who, what: eventLabel(event), text: eventText(event) };
}
