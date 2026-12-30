/**
 * Hands stored messages and answers to sessions/. What a person said is saved
 * first (an event or an answered item), so a delivery that fails is retried,
 * and one a restart lost is found again. Sessions ignore a repeat.
 */
import {
  type Actor,
  OPEN_PULL_REQUEST,
  type QuestionAnswer,
} from "@atelier/spec";
import { type ProjectTasks, wrapCoordinator } from "../sessions/index.ts";
import { ConflictError, SandboxError } from "../shared/errors.ts";
import { createChildLogger } from "../shared/lib/logger.ts";
import type { InboxItem, InboxStore } from "./inbox.store.ts";
import type { ProjectStore } from "./project.store.ts";
import { answersMessage } from "./questions-block.ts";

const log = createChildLogger("project-deliveries");

/** How far back a restart looks for what wasn't delivered. */
const LOOKBACK_MS = 24 * 60 * 60 * 1000;

export type Delivery = {
  /** The idempotency key. */
  id: string;
  taskId: string;
  projectId: string | null;
  orgId: string;
  actor: Actor;
  /** Queued again at start: it may have arrived before the restart. */
  restored?: true;
} & (
  | {
      text: string;
      /** What the person typed, when `text` holds more. */
      own?: string;
    }
  | { questionId: string; values: QuestionAnswer }
);

export interface DeliveriesDeps {
  tasks: ProjectTasks;
  projects: ProjectStore;
  inbox: InboxStore;
  inOrg: (orgId: string, userId: string) => boolean;
  /** The session will never take it. */
  onRefused: (delivery: Delivery, reason: string) => void;
}

export class Deliveries {
  private readonly pending = new Map<string, Delivery>();
  private readonly inFlight = new Map<string, Promise<void>>();

  constructor(private readonly deps: DeliveriesDeps) {}

  /** Never rejects. */
  send(delivery: Delivery): Promise<void> {
    this.pending.set(delivery.id, delivery);
    const running = this.inFlight.get(delivery.id);
    if (running) return running;
    const run = this.attempt(delivery).finally(() =>
      this.inFlight.delete(delivery.id),
    );
    this.inFlight.set(delivery.id, run);
    return run;
  }

  /** Whether something for this session isn't handed over yet. */
  isPending(taskId: string): boolean {
    return [...this.pending.values()].some((d) => d.taskId === taskId);
  }

  retry(): void {
    for (const delivery of this.pending.values()) void this.send(delivery);
  }

  /** Queue again what an earlier process may not have handed over. */
  restore(): void {
    const since = new Date(Date.now() - LOOKBACK_MS).toISOString();
    for (const event of this.deps.projects.messagesSince(since)) {
      const project = this.deps.projects.get(event.projectId);
      // Under another key it is the first prompt of a session.
      if (!project || !event.taskId || !event.key?.startsWith("message:")) {
        continue;
      }
      this.pending.set(event.key, {
        id: event.key,
        taskId: event.taskId,
        projectId: project.id,
        orgId: project.orgId,
        actor: event.actor,
        restored: true,
        text: String(event.data.text),
      });
    }
    for (const item of this.deps.inbox.answeredSince(since)) {
      const { answer, taskId, questionId, answeredBy } = item;
      if (!answer || !taskId || !answeredBy) continue;
      const base = {
        id: answerId(item.id),
        taskId,
        projectId: item.projectId,
        orgId: item.orgId,
        actor: { kind: "user" as const, userId: answeredBy },
        restored: true as const,
      };
      if (answer.kind === "message") {
        const text = replyText(item, answer.text);
        this.pending.set(base.id, { ...base, text, own: answer.text });
      } else if (answer.kind === "fields" && questionId) {
        this.pending.set(base.id, {
          ...base,
          questionId,
          values: answer.values,
        });
      } else if (answer.kind === "fields" && item.details.report) {
        const text = answersMessage(
          item.details.fields ?? [],
          answer.values,
          item.details.agentMessage !== undefined,
        );
        this.pending.set(base.id, { ...base, text });
      }
    }
  }

  get isBusy(): boolean {
    return this.inFlight.size > 0;
  }

  async settled(): Promise<void> {
    await Promise.all(this.inFlight.values());
  }

  private async attempt(delivery: Delivery): Promise<void> {
    const { tasks, inOrg, onRefused } = this.deps;
    const { id, taskId, actor } = delivery;
    try {
      const task = tasks.snapshot(taskId);
      if (!task) throw new ConflictError("The session no longer exists");
      if (!inOrg(delivery.orgId, task.ownerId)) {
        throw new ConflictError(
          "The session's owner is no longer in the organization",
        );
      }
      if ("text" in delivery) {
        await tasks.deliver({
          messageId: id,
          taskId,
          text: delivery.text,
          own: delivery.own,
          actor,
          trust: "instruction",
        });
      } else {
        const { questionId, values } = delivery;
        await tasks.answer({ questionId, values, actor });
      }
      this.pending.delete(id);
    } catch (err) {
      const refused =
        err instanceof SandboxError &&
        err.statusCode < 500 &&
        err.statusCode !== 429;
      if (refused) this.pending.delete(id);
      // Most likely it arrived before the restart.
      if (refused && delivery.restored) return;
      // A stored message is retried by sessions/ itself (`drain`).
      log.warn({ id, taskId, err, refused }, "Delivery failed");
      if (refused) onRefused(delivery, err.message);
    }
  }
}

/** A person's free reply, as the session gets it: what a coordinator wrote on
 * the item goes along, since the session never saw it. */
export function replyText(item: InboxItem, text: string): string {
  const { agentMessage, fields = [] } = item.details;
  // The button's own words ask the same whatever the item says, and an item
  // saying a plan can't start carries the message without summing it up.
  if (
    agentMessage === undefined ||
    text === OPEN_PULL_REQUEST ||
    item.dedupeKey.startsWith("adopt:")
  ) {
    return text;
  }
  const shown = [item.body, ...fields.map((f) => `- ${f.label}`)].join("\n");
  return [
    "The person replies to a summary that you didn't see.",
    wrapCoordinator(shown),
    `The person's reply:\n\n${text}`,
  ].join("\n\n");
}

export function answerId(itemId: string): string {
  return `answer:${itemId}`;
}
