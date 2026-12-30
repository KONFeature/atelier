/**
 * Persistence for agent tasks (`agent_tasks`, sessions/db/schema.ts). The
 * service keeps live state (open session, transcript) in memory and writes
 * the durable part through this store, so a restart brings tasks back parked.
 * Also a task's questions (`task_questions`) and the messages still to reach
 * it (`task_messages`); both go with their task.
 */
import type {
  Actor,
  QuestionAnswer,
  QuestionField,
  TaskRole,
} from "@atelier/spec";
import {
  and,
  asc,
  desc,
  eq,
  getTableColumns,
  gt,
  inArray,
  isNull,
  lt,
  notInArray,
  type SQL,
  sql,
} from "drizzle-orm";
import { getDatabase } from "../shared/lib/db.ts";
import { agentTasks, taskMessages, taskQuestions } from "./db/schema.ts";
import type {
  MessageInput,
  TaskFilter,
  TaskQuestion,
} from "./project-tasks.ts";

/** A task's status. `closed` is never stored: closing deletes the row. */
export type StoredTaskStatus =
  | "running"
  | "idle"
  | "incomplete"
  | "failed"
  | "cancelled";

/** What a restarted server needs to pick a running turn up again. */
export interface PendingTurn {
  /** The wire id of the `session/prompt` request still to be answered. */
  requestId: string;
  /** The acp process run it was sent to. */
  run?: { pid: number; startedAt: string };
  startedAt: string;
  /** The command it runs now. */
  command?: { id: string; text: string };
}

/** Git state of the sandbox's working directory at the end of a turn. Every
 * field is best effort: absent when git said nothing. */
export interface TaskResult {
  branch?: string;
  headSha?: string;
  /** Commits ahead of the branch's upstream. */
  commitsAhead?: number;
  /** `git diff --shortstat HEAD`: uncommitted changes. */
  diffStat?: string;
  capturedAt: string;
}

export interface StoredTask {
  id: string;
  ownerId: string;
  sandboxId: string;
  sessionId: string;
  cwd: string;
  harness: string;
  status: StoredTaskStatus;
  title: string;
  source: "mcp" | "console" | "project";
  turnCount: number;
  lastPrompt: string;
  lastReply: string;
  lastError?: string;
  result?: TaskResult;
  createdAt: string;
  updatedAt: string;
  projectId?: string;
  role?: TaskRole;
  branch?: string;
  lastActivityAt?: string;
  costUsd?: number;
  pendingTurn?: PendingTurn;
  held?: boolean;
  /** Turns in a row a restart cut short. */
  restarts?: number;
  /** The last turn was one of them. */
  interrupted?: { command?: string; at: string };
}

export interface StoredQuestion extends TaskQuestion {
  /** The turn waits for an answer until then. */
  holdUntil: string;
  answer?: QuestionAnswer;
}

export interface StoredMessage extends MessageInput {
  createdAt: string;
  deliveredAt?: string;
}

export interface TaskListFilter {
  ownerId?: string;
  projectId?: string;
  /** Only tasks of these sandboxes. */
  sandboxIds?: string[];
  status?: StoredTaskStatus;
  limit?: number;
}

export interface TaskStore {
  upsert(task: StoredTask): void;
  get(id: string): StoredTask | undefined;
  /** Newest first. */
  list(filter: TaskListFilter): StoredTask[];
  delete(id: string): void;
  /** Forget tasks last touched before `beforeIso`, except a project's, and
   * the questions and messages that old whose task is gone. */
  deleteUpdatedBefore(beforeIso: string): void;

  addQuestion(question: StoredQuestion): void;
  getQuestion(id: string): StoredQuestion | undefined;
  /** Those still to be answered, oldest first. */
  openQuestions(filter: TaskFilter & { taskId?: string }): StoredQuestion[];
  /** Release a question the turn waits on, or withdraw an open one; false
   * when it isn't any more. */
  endHold(id: string, status: "released" | "withdrawn"): boolean;
  /** Record the answer to an open question, with the message that carries it
   * when it can't go back in the turn. False when it isn't open any more. */
  answerQuestion(
    id: string,
    answer: QuestionAnswer,
    actor: Actor,
    message?: MessageInput,
  ): boolean;

  /** False when a message with this id exists. */
  addMessage(message: MessageInput): boolean;
  getMessage(id: string): StoredMessage | undefined;
  /** Undelivered messages, oldest first. */
  queuedMessages(taskId?: string): StoredMessage[];
  markDelivered(id: string, turn: number): void;
  /** The turn never reached the agent: its messages are to be sent again.
   * False when it had none. */
  requeueMessages(taskId: string, turn: number): boolean;
  /** Queue again what was added to a turn after its start, which the agent may
   * not have read. */
  requeueSteered(taskId: string, turn: number, startedAt: string): void;
}

const MAYBE_READ =
  "(Sent before your last turn was cut short. Skip it if you already handled it.)\n";

type Row = typeof agentTasks.$inferSelect;

function toRow({ restarts, interrupted, ...task }: StoredTask): Row {
  // Kept with the pending turn, so without a column of their own.
  const turn = { ...task.pendingTurn, restarts, interrupted };
  return {
    ...task,
    lastError: task.lastError ?? null,
    result: task.result ? JSON.stringify(task.result) : null,
    projectId: task.projectId ?? null,
    role: task.role ?? null,
    branch: task.branch ?? null,
    lastActivityAt: task.lastActivityAt ?? null,
    costUsd: task.costUsd ?? null,
    pendingTurn:
      task.pendingTurn || restarts !== undefined || interrupted
        ? JSON.stringify(turn)
        : null,
    held: task.held ?? false,
  };
}

function fromRow(row: Row): StoredTask {
  const {
    lastError,
    result,
    status,
    source,
    projectId,
    role,
    branch,
    lastActivityAt,
    costUsd,
    pendingTurn,
    held,
    ...rest
  } = row;
  return {
    ...rest,
    status: status as StoredTaskStatus,
    source: source as StoredTask["source"],
    ...(lastError !== null && { lastError }),
    ...(result !== null && { result: JSON.parse(result) as TaskResult }),
    ...(projectId !== null && { projectId }),
    ...(role !== null && { role: role as TaskRole }),
    ...(branch !== null && { branch }),
    ...(lastActivityAt !== null && { lastActivityAt }),
    ...(costUsd !== null && { costUsd }),
    ...(held && { held }),
    ...(pendingTurn !== null && fromTurnColumn(pendingTurn)),
  };
}

function fromTurnColumn(
  column: string,
): Pick<StoredTask, "pendingTurn" | "restarts" | "interrupted"> {
  const { restarts, interrupted, ...turn } = JSON.parse(column) as Pick<
    StoredTask,
    "restarts" | "interrupted"
  > &
    Partial<PendingTurn>;
  return {
    ...(turn.requestId && { pendingTurn: turn as PendingTurn }),
    ...(restarts !== undefined && { restarts }),
    ...(interrupted && { interrupted }),
  };
}

const OPEN = ["holding", "released"];

function toQuestion(row: typeof taskQuestions.$inferSelect): StoredQuestion {
  return {
    questionId: row.id,
    taskId: row.taskId,
    turn: row.turn,
    text: row.text,
    fields: JSON.parse(row.fields) as QuestionField[],
    status: row.status as StoredQuestion["status"],
    askedAt: row.askedAt,
    holdUntil: row.holdUntil ?? row.askedAt,
    // Kept in the id, which a restart and a replayed dialog find again.
    ...(row.id.startsWith("ask_") && { askHuman: true as const }),
    ...(row.answer !== null && {
      answer: JSON.parse(row.answer) as QuestionAnswer,
    }),
  };
}

function toMessage(row: typeof taskMessages.$inferSelect): StoredMessage {
  return {
    messageId: row.id,
    taskId: row.taskId,
    text: row.text,
    actor: JSON.parse(row.actor) as Actor,
    trust: row.trust as StoredMessage["trust"],
    createdAt: row.createdAt,
    ...(row.deliveredAt !== null && { deliveredAt: row.deliveredAt }),
  };
}

export class DrizzleTaskStore implements TaskStore {
  upsert(task: StoredTask): void {
    const row = toRow(task);
    getDatabase()
      .insert(agentTasks)
      .values(row)
      .onConflictDoUpdate({ target: agentTasks.id, set: row })
      .run();
  }

  get(id: string): StoredTask | undefined {
    const row = getDatabase()
      .select()
      .from(agentTasks)
      .where(eq(agentTasks.id, id))
      .get();
    return row && fromRow(row);
  }

  list(filter: TaskListFilter): StoredTask[] {
    if (filter.sandboxIds?.length === 0) return [];
    const conditions: SQL[] = [];
    if (filter.ownerId) conditions.push(eq(agentTasks.ownerId, filter.ownerId));
    if (filter.projectId) {
      conditions.push(eq(agentTasks.projectId, filter.projectId));
    }
    if (filter.sandboxIds) {
      conditions.push(inArray(agentTasks.sandboxId, filter.sandboxIds));
    }
    if (filter.status) conditions.push(eq(agentTasks.status, filter.status));
    const query = getDatabase()
      .select()
      .from(agentTasks)
      .where(and(...conditions))
      .orderBy(desc(agentTasks.createdAt));
    return (filter.limit === undefined ? query : query.limit(filter.limit))
      .all()
      .map(fromRow);
  }

  delete(id: string): void {
    getDatabase().transaction((tx) => {
      tx.delete(agentTasks).where(eq(agentTasks.id, id)).run();
      tx.delete(taskQuestions).where(eq(taskQuestions.taskId, id)).run();
      tx.delete(taskMessages).where(eq(taskMessages.taskId, id)).run();
    });
  }

  deleteUpdatedBefore(beforeIso: string): void {
    getDatabase().transaction((tx) => {
      tx.delete(agentTasks)
        .where(
          and(
            lt(agentTasks.updatedAt, beforeIso),
            isNull(agentTasks.projectId),
          ),
        )
        .run();
      const kept = tx.select({ id: agentTasks.id }).from(agentTasks);
      tx.delete(taskQuestions)
        .where(
          and(
            lt(taskQuestions.askedAt, beforeIso),
            notInArray(taskQuestions.taskId, kept),
          ),
        )
        .run();
      tx.delete(taskMessages)
        .where(
          and(
            // A session that is still opening has no row yet.
            lt(taskMessages.createdAt, beforeIso),
            notInArray(taskMessages.taskId, kept),
          ),
        )
        .run();
    });
  }

  addQuestion(question: StoredQuestion): void {
    getDatabase()
      .insert(taskQuestions)
      .values({
        id: question.questionId,
        taskId: question.taskId,
        turn: question.turn,
        text: question.text,
        fields: JSON.stringify(question.fields),
        status: question.status,
        askedAt: question.askedAt,
        holdUntil: question.holdUntil,
      })
      .run();
  }

  getQuestion(id: string): StoredQuestion | undefined {
    const row = getDatabase()
      .select()
      .from(taskQuestions)
      .where(eq(taskQuestions.id, id))
      .get();
    return row && toQuestion(row);
  }

  openQuestions(filter: TaskFilter & { taskId?: string }): StoredQuestion[] {
    const conditions: SQL[] = [inArray(taskQuestions.status, OPEN)];
    if (filter.taskId) conditions.push(eq(agentTasks.id, filter.taskId));
    if (filter.projectId) {
      conditions.push(eq(agentTasks.projectId, filter.projectId));
    }
    if (filter.sandboxId) {
      conditions.push(eq(agentTasks.sandboxId, filter.sandboxId));
    }
    return getDatabase()
      .select(getTableColumns(taskQuestions))
      .from(taskQuestions)
      .innerJoin(agentTasks, eq(agentTasks.id, taskQuestions.taskId))
      .where(and(...conditions))
      .orderBy(asc(taskQuestions.askedAt))
      .all()
      .map(toQuestion);
  }

  endHold(id: string, status: "released" | "withdrawn"): boolean {
    const moved = getDatabase()
      .update(taskQuestions)
      .set({ status })
      .where(
        and(
          eq(taskQuestions.id, id),
          inArray(
            taskQuestions.status,
            status === "withdrawn" ? OPEN : ["holding"],
          ),
        ),
      )
      .returning({ id: taskQuestions.id })
      .all();
    return moved.length > 0;
  }

  answerQuestion(
    id: string,
    answer: QuestionAnswer,
    actor: Actor,
    message?: MessageInput,
  ): boolean {
    return getDatabase().transaction((tx) => {
      const won = tx
        .update(taskQuestions)
        .set({
          status: "answered",
          answer: JSON.stringify(answer),
          answeredBy: JSON.stringify(actor),
          answeredAt: new Date().toISOString(),
        })
        .where(
          and(eq(taskQuestions.id, id), inArray(taskQuestions.status, OPEN)),
        )
        .returning({ id: taskQuestions.id })
        .all();
      if (won.length === 0) return false;
      if (message) this.addMessage(message);
      return true;
    });
  }

  addMessage(message: MessageInput): boolean {
    const added = getDatabase()
      .insert(taskMessages)
      .values({
        id: message.messageId,
        taskId: message.taskId,
        text: message.text,
        actor: JSON.stringify(message.actor),
        trust: message.trust,
        createdAt: new Date().toISOString(),
      })
      .onConflictDoNothing()
      .returning({ id: taskMessages.id })
      .all();
    return added.length > 0;
  }

  getMessage(id: string): StoredMessage | undefined {
    const row = getDatabase()
      .select()
      .from(taskMessages)
      .where(eq(taskMessages.id, id))
      .get();
    return row && toMessage(row);
  }

  queuedMessages(taskId?: string): StoredMessage[] {
    return getDatabase()
      .select()
      .from(taskMessages)
      .where(
        and(
          isNull(taskMessages.deliveredAt),
          taskId === undefined ? undefined : eq(taskMessages.taskId, taskId),
        ),
      )
      .orderBy(asc(taskMessages.createdAt), sql`rowid`)
      .all()
      .map(toMessage);
  }

  markDelivered(id: string, turn: number): void {
    getDatabase()
      .update(taskMessages)
      .set({ deliveredAt: new Date().toISOString(), turn })
      .where(eq(taskMessages.id, id))
      .run();
  }

  requeueMessages(taskId: string, turn: number): boolean {
    const requeued = getDatabase()
      .update(taskMessages)
      .set({ deliveredAt: null, turn: null })
      .where(and(eq(taskMessages.taskId, taskId), eq(taskMessages.turn, turn)))
      .returning({ id: taskMessages.id })
      .all();
    return requeued.length > 0;
  }

  requeueSteered(taskId: string, turn: number, startedAt: string): void {
    getDatabase()
      .update(taskMessages)
      .set({
        deliveredAt: null,
        turn: null,
        text: sql`${MAYBE_READ} || ${taskMessages.text}`,
      })
      .where(
        and(
          eq(taskMessages.taskId, taskId),
          eq(taskMessages.turn, turn),
          gt(taskMessages.deliveredAt, startedAt),
        ),
      )
      .run();
  }
}
