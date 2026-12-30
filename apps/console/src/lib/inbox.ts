/** The inbox's pure logic: what an answer must hold and what a row says. */
import type {
  InboxDetails,
  InboxItemView,
  ProjectDetail,
  QuestionAnswer,
  QuestionField,
} from "@atelier/spec";
import { lexer } from "marked";
import type { BadgeVariant } from "@/components/ui/badge";

/** A recap's lines, each made a paragraph. Code, lists and tables stay. */
export function eachLine(recap: string): string {
  return lexer(recap)
    .map(({ type, raw }) =>
      type === "paragraph" ? raw.replace(/\n\s*(?=\S)/g, "\n\n") : raw,
    )
    .join("");
}

/** The values to send, or undefined while a required one is missing. Keys the
 * question no longer has are dropped. */
export function answerValues(
  fields: readonly QuestionField[],
  values: QuestionAnswer,
): QuestionAnswer | undefined {
  const answer: QuestionAnswer = {};
  for (const field of fields) {
    const value = values[field.key];
    const empty =
      value === undefined ||
      (typeof value === "string" && !value.trim()) ||
      (Array.isArray(value) && value.length === 0);
    if (!empty) answer[field.key] = value;
    else if (field.required) return undefined;
  }
  return Object.keys(answer).length > 0 ? answer : undefined;
}

const WHY = {
  stalled: "Stopped moving",
  budget: "Budget reached",
};

/** Items that read their own way, however the turn went. */
const OWN_WORDS = {
  silent: { label: "No activity", action: "Reply", prefill: "" },
  silent_explorer: { label: "No activity", action: "Reply", prefill: "" },
  adopt: { label: "Plan not started", action: "Reply", prefill: "" },
  runs: { label: "Coordinator paused", action: "Reply", prefill: "Go on." },
  checks: {
    label: "Checks can't run",
    action: "Retry",
    prefill: "Try again.",
  },
};

/** How a failure item reads. One made before items said why is "Failed". */
export function failureWords({
  why,
  message,
  ended,
  agentMessage,
}: InboxDetails) {
  if (why && why in OWN_WORDS) {
    const words = OWN_WORDS[why as keyof typeof OWN_WORDS];
    return { ...words, mild: true, summary: undefined };
  }
  const named = why === "stalled" || why === "budget" ? WHY[why] : undefined;
  const early = ended === "incomplete" ? "Stopped early" : undefined;
  // Nothing broke, or the recap says what did: the person writes.
  const reply =
    why === "stalled" || (!!ended && !message && agentMessage !== undefined);
  return {
    label: named ?? early ?? "Failed",
    mild: !!(named ?? early),
    action: reply ? "Reply" : message ? "Send again" : "Retry",
    /** What the box holds before the person writes. */
    prefill: reply ? "" : (message ?? "Try again."),
    /** The plain sentence above a body that is a raw error. */
    summary:
      why === "launch"
        ? "The mission couldn't start."
        : why === "error"
          ? "The agent stopped on an error."
          : undefined,
  };
}

/** What a closed item of a project says on its own page. */
export function closedText(
  {
    status,
    answeredWith,
    details,
    updatedAt,
  }: Pick<InboxItemView, "status" | "answeredWith" | "details" | "updatedAt">,
  project:
    | Pick<ProjectDetail, "status" | "events" | "approvedAt" | "mode">
    | undefined,
): string | undefined {
  if (status === "open") return undefined;
  if (status === "dismissed") return "This was dismissed.";
  if (status === "resolved") {
    return "This closed on its own: nothing is needed anymore.";
  }
  // Only say the agent works when it does.
  if (project?.status !== "running" && project?.status !== "starting") {
    return "This was answered.";
  }
  if (answeredWith === "revise") {
    // The events are only the latest ones: an old approval may be gone.
    const came =
      (project.approvedAt ?? "") > updatedAt ||
      project.events.some((e) => e.kind === "brief" && e.at > updatedAt);
    return came
      ? "This was answered."
      : "Sent. The new version will arrive in your inbox.";
  }
  if (answeredWith !== "approve" || !details.proposedChecks) {
    return "Sent. The agent goes on from your answer.";
  }
  return project.mode === "solo"
    ? "Approved. The plan is about to start."
    : "Approved. The work starts.";
}

/** What is known about the checks. CI wins over the sandbox, whose result the
 * agent could have made up, so that case says where they ran. */
export function checksLabel(
  details: InboxDetails,
): { text: string; variant: BadgeVariant } | undefined {
  const pulls = details.pullRequests ?? [];
  const worst = (["failing", "pending", "unknown", "passing"] as const).find(
    (state) => pulls.some((pull) => pull.checks === state),
  );
  const without =
    pulls.some((pull) => pull.checks === "none") ||
    details.missingPullRequests !== undefined;
  if (without && (worst === "passing" || worst === "unknown")) {
    return { text: "No CI in some repos", variant: "warning" };
  }
  switch (worst) {
    case "passing":
      return { text: "CI passed", variant: "success" };
    case "failing":
      return { text: "CI failed", variant: "danger" };
    case "pending":
      return { text: "CI running", variant: "info" };
    case "unknown":
      return { text: "CI checks not readable", variant: "warning" };
  }
  if (details.checksPassed === undefined) {
    return pulls.length > 0
      ? { text: "No checks ran", variant: "warning" }
      : undefined;
  }
  return details.checksPassed
    ? { text: "Checks passed, but only in the sandbox", variant: "warning" }
    : { text: "Checks failed in the sandbox", variant: "danger" };
}

/** `$1.24 at list price`, or nothing when no session reported a cost. */
export function costLabel(cost: number | null | undefined): string | undefined {
  if (cost === null || cost === undefined) return undefined;
  return `${cost > 0 && cost < 0.01 ? "<$0.01" : `$${cost.toFixed(2)}`} at list price`;
}

/** The limits of `revise.comments`. */
export const QUOTE_CHARS = 2_000;
/** The server takes 50, and the general comment is one. */
export const MAX_QUOTES = 49;

/** A selection as it is sent: a long one ends with an ellipsis. */
export function quoteOf(selection: string): string {
  return selection.length > QUOTE_CHARS
    ? `${selection.slice(0, QUOTE_CHARS - 1)}…`
    : selection;
}

/** What sending a review back holds: the quoted comments, then the general
 * one. Empty ones are left out. */
export function reviseComments(
  quoted: readonly { quote: string; text: string }[],
  general: string,
): { quote?: string; text: string }[] {
  return [
    ...quoted.map(({ quote, text }) => ({ quote, text: text.trim() })),
    { text: general.trim() },
  ].filter((comment) => comment.text);
}

/** A push may only open one of the console's own pages. */
export function ownPath(path: unknown, origin: string): string | undefined {
  if (typeof path !== "string") return undefined;
  const url = URL.canParse(path, origin) ? new URL(path, origin) : undefined;
  return url?.origin === origin
    ? url.pathname + url.search + url.hash
    : undefined;
}
