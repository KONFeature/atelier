/**
 * What projects/ needs from sessions/. `AgentTaskService` implements it. No
 * method checks access: the caller does, and passes who acted.
 */
import type {
  Actor,
  QuestionAnswer,
  QuestionField,
  TaskRole,
} from "@atelier/spec";
import type { TaskResult } from "./task.store.ts";

export type TaskState =
  | "opening"
  /** A turn was running when the server restarted; being picked up. */
  | "recovering"
  | "running"
  /** The turn is held open by a question. */
  | "blocked"
  | "idle"
  /** The turn stopped before its work was done (`max_tokens`, a refusal). */
  | "incomplete"
  | "failed"
  | "cancelled";

/** Starts the id of the message a project sends after a restart. */
export const RESTART_KEY = "message:restart:";
/** An interrupted turn not resumed by then stays failed. */
export const RESTART_WAIT_MS = 15 * 60_000;

/** A turn the sandbox or its agent process restarted under. */
export interface Interruption {
  /** In a row; 0 once a person wrote, whose message then goes on. */
  restarts: number;
  /** Untrusted agent text, one line. */
  command?: string;
  at: string;
}

export interface TaskSnapshot {
  taskId: string;
  projectId?: string;
  ownerId: string;
  sandboxId: string;
  role?: TaskRole;
  branch?: string;
  cwd: string;
  title: string;
  source: "mcp" | "console" | "project";
  state: TaskState;
  /** Turns so far, the current one included. */
  turnCount: number;
  lastReply: string;
  lastError?: string;
  /** With `failed`: the machine cut the turn short. */
  interrupted?: Interruption;
  result?: TaskResult;
  /** With `running`: the command under way, when known. Untrusted agent text,
   * one line. */
  command?: string;
  /** Messages the agent hasn't got yet. */
  queuedMessages: number;
  /** Stopped: they wait for a new one. */
  held?: boolean;
  /** null = the agent didn't report one. */
  costUsd: number | null;
  /** Last update from the agent, of any kind; reads never move it. */
  lastActivityAt: string;
  createdAt: string;
}

export interface StartTaskInput {
  /** Chosen and stored by the caller: the same id never starts twice. */
  taskId: string;
  projectId: string;
  ownerId: string;
  sandboxId: string;
  role: TaskRole;
  /** Must exist in the sandbox. */
  cwd: string;
  branch?: string;
  title: string;
  prompt: string;
}

export interface TaskQuestion {
  questionId: string;
  taskId: string;
  turn: number;
  /** Untrusted agent text. */
  text: string;
  fields: QuestionField[];
  /** `holding`: the turn waits. `released`: it no longer does, and an answer
   * arrives as a message. Both are open. */
  status: "holding" | "released" | "answered" | "withdrawn";
  askedAt: string;
  /** The dialog of a running `ask_human` call: a coordinator may answer it. */
  askHuman?: true;
}

export interface MessageInput {
  /** Idempotency key: a repeat changes nothing. */
  messageId: string;
  taskId: string;
  text: string;
  /** The sender's own words, when `text` holds more: the length limit's. */
  own?: string;
  actor: Actor;
  /** `external` text (a PR comment) is wrapped and marked as data. */
  trust: "instruction" | "external";
}

export type Delivery = "in_turn" | "steered" | "prompted" | "queued";

export interface TaskFilter {
  projectId?: string;
  sandboxId?: string;
}

export interface ProjectTasks {
  /** Pick up the turns a restart interrupted. Call once, after `onChange`
   * listeners are attached. */
  recover(): Promise<void>;
  /** A turn is opening, recovering, running or blocked. For the idle reaper. */
  isBusy(sandboxId: string): boolean;

  /** Resolves once the task is stored and its first turn began. */
  start(input: StartTaskInput): Promise<TaskSnapshot>;
  snapshot(taskId: string): TaskSnapshot | undefined;
  snapshots(filter: TaskFilter): TaskSnapshot[];

  /** Stored first, then sent: steers a running turn, prompts an idle task, or
   * waits for the turn to end or for the project to be allowed to run. Resumes
   * a paused sandbox. A person's message also withdraws a question the turn
   * waits on. */
  deliver(input: MessageInput): Promise<Delivery>;
  /** Retry what is still queued, less often as it keeps failing; safe to call
   * at any time. */
  drain(): Promise<void>;

  /** Throws ConflictError once answered or withdrawn. */
  answer(input: {
    questionId: string;
    values: QuestionAnswer;
    actor: Actor;
  }): Promise<Delivery>;
  openQuestions(filter: TaskFilter): TaskQuestion[];
  /** Nobody will answer it: it no longer counts as open. */
  withdrawQuestion(questionId: string): void;

  /** What is queued, or was sent and not read, is sent next. With `hold` it
   * waits for the next message to the session; `drop` also forgets what no
   * person wrote. */
  cancelTurn(taskId: string, queue?: "hold" | "drop"): Promise<void>;
  /** The only way a project's task is deleted. */
  forget(taskId: string): Promise<void>;

  /** A task or one of its questions changed. A hint, may repeat: read the
   * snapshot. Returns the unsubscribe function. */
  onChange(listener: (taskId: string) => void): () => void;
}
