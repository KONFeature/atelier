/**
 * Sessions' table: the durable record of agent tasks. Like `runtime/db`, no FK
 * to any other module's tables — `owner_id` and `sandbox_id` are opaque ids
 * supplied by the caller. Turn transcripts stay in memory; the row keeps what
 * a task inbox needs after a restart (status, last reply, git result).
 */
import {
  index,
  integer,
  real,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core";

export const agentTasks = sqliteTable(
  "agent_tasks",
  {
    id: text("id").primaryKey(),
    ownerId: text("owner_id").notNull(),
    sandboxId: text("sandbox_id").notNull(),
    /** The ACP session id: `session/load` reopens the conversation by it. */
    sessionId: text("session_id").notNull(),
    cwd: text("cwd").notNull(),
    harness: text("harness").notNull(),
    /** running | idle | incomplete | failed | cancelled (a closed task is
     * deleted). */
    status: text("status").notNull(),
    /** The first prompt's first line, truncated. */
    title: text("title").notNull(),
    /** Who dispatched it: `mcp` or `console`. */
    source: text("source").notNull(),
    turnCount: integer("turn_count").notNull(),
    lastPrompt: text("last_prompt").notNull(),
    /** The concluding agent message of the last finished turn (truncated). */
    lastReply: text("last_reply").notNull(),
    lastError: text("last_error"),
    /** JSON `TaskResult`: git state captured at the end of the last turn. */
    result: text("result"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    /** The project this task is a session of; opaque here. Such a task is
     * never pruned. */
    projectId: text("project_id"),
    /** `TaskRole`, only with a project. */
    role: text("role"),
    /** The branch the session commits to, when the server chose one. */
    branch: text("branch"),
    /** Last update from the agent, of any kind; reads never move it. */
    lastActivityAt: text("last_activity_at"),
    /** The agent's running total for the session; null when not reported. */
    costUsd: real("cost_usd"),
    /** JSON `PendingTurn`, only while a turn runs: what a restarted server
     * needs to pick the turn up again. */
    pendingTurn: text("pending_turn"),
    /** Cancelled by a person: queued messages wait for their next one. */
    held: integer("held", { mode: "boolean" }).notNull().default(false),
  },
  (t) => [
    index("idx_agent_tasks_owner").on(t.ownerId),
    index("idx_agent_tasks_sandbox").on(t.sandboxId),
    index("idx_agent_tasks_project").on(t.projectId),
  ],
);

/** A dialog an agent opened for a person (ACP form elicitation). */
export const taskQuestions = sqliteTable(
  "task_questions",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id").notNull(),
    turn: integer("turn").notNull(),
    text: text("text").notNull(),
    /** JSON `QuestionField[]`. */
    fields: text("fields").notNull(),
    /** holding | released | answered | withdrawn. */
    status: text("status").notNull(),
    /** JSON `QuestionAnswer`. */
    answer: text("answer"),
    /** JSON `Actor` who answered. */
    answeredBy: text("answered_by"),
    askedAt: text("asked_at").notNull(),
    holdUntil: text("hold_until"),
    answeredAt: text("answered_at"),
  },
  (t) => [index("idx_task_questions_task").on(t.taskId)],
);

/** Outbox: a message is stored before it is sent, so a crash loses none. */
export const taskMessages = sqliteTable(
  "task_messages",
  {
    /** The caller's idempotency key. */
    id: text("id").primaryKey(),
    taskId: text("task_id").notNull(),
    text: text("text").notNull(),
    /** JSON `Actor`. */
    actor: text("actor").notNull(),
    /** instruction | external. */
    trust: text("trust").notNull(),
    createdAt: text("created_at").notNull(),
    deliveredAt: text("delivered_at"),
    /** The turn that received it. */
    turn: integer("turn"),
  },
  (t) => [index("idx_task_messages_task").on(t.taskId, t.deliveredAt)],
);
