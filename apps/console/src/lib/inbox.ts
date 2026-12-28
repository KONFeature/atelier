/** The inbox's pure logic: what an answer must hold and what a row says. */
import type {
  InboxDetails,
  QuestionAnswer,
  QuestionField,
} from "@atelier/spec";
import type { BadgeVariant } from "@/components/ui/badge";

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

/** What is known about the checks. CI wins over the sandbox, whose result the
 * agent could have made up, so that case says where they ran. */
export function checksLabel(
  details: InboxDetails,
): { text: string; variant: BadgeVariant } | undefined {
  switch (details.pullRequest?.checks) {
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
    return details.pullRequest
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

/** A push may only open one of the console's own pages. */
export function ownPath(path: unknown, origin: string): string | undefined {
  if (typeof path !== "string") return undefined;
  const url = URL.canParse(path, origin) ? new URL(path, origin) : undefined;
  return url?.origin === origin
    ? url.pathname + url.search + url.hash
    : undefined;
}
