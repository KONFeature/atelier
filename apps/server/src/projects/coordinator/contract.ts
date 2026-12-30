/**
 * The seam between the coordinator's model loop and the project it runs. The
 * loop knows no project, org or owner id: `CoordinatorActions` are bound to
 * one project and enforce every rule themselves.
 */
import type {
  Autonomy,
  MissionRoundView,
  ProjectChecks,
  ProjectMission,
  ProjectNote,
  ProjectPhase,
  TaskRole,
} from "@atelier/spec";
import type { TaskState } from "../../sessions/index.ts";
import type { ProjectEvent } from "../project.store.ts";

/** Set by the deployment only: a sandbox can read any secret of its org. */
export interface CoordinatorSettings {
  baseUrl: string;
  api: "anthropic-messages" | "openai-completions" | "openai-responses";
  model: string;
  apiKey: string;
  /** Dollars per million tokens. Without them the cost of a run is unknown. */
  prices?: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
  };
}

/** What a run knows, rebuilt from the database each time. */
export interface CoordinatorContext {
  /** A quick task: one session, followed. With the loop's facts. */
  go?: {
    /** Your messages in a row that changed nothing, and what they cost. */
    unchanged: number;
    costUsd: number;
  };
  /** A planned project: your starts and messages in a row since anything
   * moved, and what the turns since cost. */
  idle?: { unchanged: number; costUsd: number };
  autonomy: Autonomy;
  /** What the person asked for. */
  prompt: string;
  brief: string;
  plan: string;
  phase: ProjectPhase;
  /** `brief` and `checks` are in force. */
  approved: boolean;
  checks?: ProjectChecks;
  /** Until the coordinator wrapped it up. */
  mission?: Pick<ProjectMission, "measure" | "maxAttempts"> & {
    /** Under way. */
    round?: number;
    /** The number to beat. */
    best?: number;
    over: boolean;
    /** Oldest first, all of them. */
    rounds: MissionRoundView[];
  };
  /** Oldest first. Those after `cursor` are new since the last run. */
  events: ProjectEvent[];
  cursor: number;
  sessions: CoordinatorSession[];
  /** Those of the sandbox, the main one first; absent when it is alone. */
  repos?: CoordinatorRepo[];
  /** What a person still has to answer, by title. */
  waitingOn: string[];
  budgetUsd: number | null;
  spentUsd: number | null;
}

interface CoordinatorRepo {
  /** `owner/name`. */
  name: string;
  dir: string;
  /** What its pull request goes to, when known. */
  baseBranch?: string;
  /** A person let the project change it. */
  inProject: boolean;
  merged: boolean;
  pullRequest?: string;
}

interface CoordinatorSession {
  sessionId: string;
  role: TaskRole;
  title: string;
  /** `owner/name`, when it isn't the main one. */
  repo?: string;
  state: TaskState;
  /** Builders: where their work stands. */
  integration?: string;
  /** Untrusted agent text: its last report. */
  lastReply: string;
  /** It works or its work isn't merged: shown however old it is. */
  inPlay?: boolean;
}

/** What a person reads of the work: one sentence, a few points, and the long
 * version for who wants it. */
export interface Recap {
  outcome: string;
  points?: string[];
  /** Markdown. */
  deepDive?: string;
}

/** `text` goes to the model. A refusal is thrown, and its message goes too. */
export interface ActionResult {
  text: string;
  /** The run stops here: the project now waits for a person. */
  ends?: boolean;
}

export interface CoordinatorActions {
  startSession(input: {
    role: "explore" | "build" | "review";
    title: string;
    /** Not for a review: code writes it. */
    prompt?: string;
    /** `owner/name` or a URL; the main one without. */
    repo?: string;
  }): Promise<ActionResult>;
  messageSession(input: {
    sessionId: string;
    text: string;
  }): Promise<ActionResult>;
  stopSession(input: { sessionId: string }): Promise<ActionResult>;
  readSession(input: { sessionId: string }): Promise<ActionResult>;
  answerSession(input: {
    questionId: string;
    answer: string;
  }): Promise<ActionResult>;
  askHuman(input: {
    question: string;
    /** Markdown: a proposal to read before choosing. */
    document?: string;
    options?: { label: string; recommended?: boolean }[];
  }): Promise<ActionResult>;
  /** A new brief or new checks need a person's approval; the plan doesn't. */
  updateBrief(input: {
    brief?: string;
    plan?: string;
    proposedChecks?: ProjectChecks;
  }): Promise<ActionResult>;
  note(input: ProjectNote): Promise<ActionResult>;
  finish(input: Recap): Promise<ActionResult>;
  report(
    input: Recap & {
      questions?: { question: string; options?: string[] }[];
    },
  ): Promise<ActionResult>;
}

export interface CoordinatorRun {
  outcome: "ended" | "stopped" | "turn_cap" | "aborted" | "error";
  costUsd: number | null;
  /** Its closing words, when it `stopped`: a person who asked reads them. */
  said?: string;
  error?: string;
}

/** Never rejects. */
export type RunCoordinator = (
  context: CoordinatorContext,
  actions: CoordinatorActions,
  signal: AbortSignal,
) => Promise<CoordinatorRun>;
