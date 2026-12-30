/**
 * Projects and inbox contract: the wire shapes of `/api/projects`,
 * `/api/inbox` and `/api/push`, and the JSON columns behind them.
 */
import { type Static, Type } from "@sinclair/typebox";

// ── limits ───────────────────────────────────────────────────────────────────

export const PROJECT_LIMITS = {
  promptChars: 200_000,
  attachments: 5,
  attachmentBytes: 5 * 1024 * 1024,
  checks: 10,
  commandChars: 1_000,
  /** Besides the one the project was launched on. */
  otherRepos: 7,
  parallelSessions: 3,
  /** Shortest time between two runs of a mission. */
  missionMinMinutes: 15,
  missionMaxAttempts: 40,
} as const;

// ── shared pieces ────────────────────────────────────────────────────────────

/** Who did something. */
export type Actor =
  | { kind: "user"; userId: string }
  | { kind: "agent"; taskId: string }
  | { kind: "coordinator" }
  | { kind: "supervisor" };

export type TaskRole = "solo" | "explore" | "build" | "review";

/** When the coordinator asks the person. `low`: a plan before any code.
 * `medium`: the real decisions. `high`: only what can't be undone. */
export const AutonomySchema = Type.Union([
  Type.Literal("low"),
  Type.Literal("medium"),
  Type.Literal("high"),
]);
export type Autonomy = Static<typeof AutonomySchema>;

/** A `note` event's data: what went on without the person, in short. */
export interface ProjectNote {
  note: "decision" | "progress";
  /** What was asked, or what was achieved. */
  title: string;
  /** What was decided, or how it was achieved. */
  detail?: string;
}

export type ProjectMode = "solo" | "coordinated";
export type ProjectLifecycle = "active" | "done" | "failed" | "stopped";
export type ProjectPhase = "explore" | "decide" | "build" | "review";

/** What a person sees. The last three are the stored lifecycle; the others
 * are computed from the sandbox, the sessions and the open items. */
export type ProjectStatus =
  | "starting"
  | "running"
  | "waiting"
  | "scheduled"
  | "idle"
  | "done"
  | "failed"
  | "stopped";

const repoChecks = {
  /** Run in every new worktree, before an agent starts there. */
  setup: Type.Optional(
    Type.String({ minLength: 1, maxLength: PROJECT_LIMITS.commandChars }),
  ),
  /** All must exit 0 for the work to count as done. */
  commands: Type.Array(
    Type.String({ minLength: 1, maxLength: PROJECT_LIMITS.commandChars }),
    { maxItems: PROJECT_LIMITS.checks },
  ),
};
const RepoChecksSchema = Type.Object(repoChecks);
/** The commands of one repo. */
export type RepoChecks = Static<typeof RepoChecksSchema>;

/** Commands a person approved, and the repos they let the project change. They
 * run in the sandbox. */
export const ProjectChecksSchema = Type.Object({
  ...repoChecks,
  /** Besides the repo the project was launched on. */
  others: Type.Optional(
    Type.Array(
      Type.Object({
        /** Its clone URL. */
        repo: Type.String({ minLength: 1, maxLength: 500 }),
        ...repoChecks,
      }),
      { minItems: 1, maxItems: PROJECT_LIMITS.otherRepos },
    ),
  ),
});
export type ProjectChecks = Static<typeof ProjectChecksSchema>;

export const ProjectMissionSchema = Type.Object({
  trigger: Type.Union([
    Type.Object({
      kind: Type.Literal("cron"),
      expression: Type.String({ minLength: 1, maxLength: 100 }),
    }),
    Type.Object({
      kind: Type.Literal("after-run"),
      delayMinutes: Type.Integer({
        minimum: PROJECT_LIMITS.missionMinMinutes,
      }),
    }),
  ]),
  /** A command printing one number on its last line. */
  measure: Type.Optional(
    Type.Object({
      command: Type.String({
        minLength: 1,
        maxLength: PROJECT_LIMITS.commandChars,
      }),
      better: Type.Union([Type.Literal("lower"), Type.Literal("higher")]),
      target: Type.Optional(Type.Number()),
    }),
  ),
  maxAttempts: Type.Integer({
    minimum: 1,
    maximum: PROJECT_LIMITS.missionMaxAttempts,
  }),
});
export type ProjectMission = Static<typeof ProjectMissionSchema>;

/** One input of a question. */
export interface QuestionField {
  /** The key the answer is given under. */
  key: string;
  label: string;
  type: "text" | "boolean" | "select" | "multiselect";
  /** For `select` and `multiselect`. */
  options?: { value: string; label: string }[];
  required?: boolean;
}

/** Field key to value. */
export const QuestionAnswerSchema = Type.Record(
  Type.String({ maxLength: 200 }),
  Type.Union([
    Type.String({ maxLength: 20_000 }),
    Type.Boolean(),
    Type.Array(Type.String({ maxLength: 2_000 }), { maxItems: 50 }),
  ]),
);
export type QuestionAnswer = Static<typeof QuestionAnswerSchema>;

// ── inbox ────────────────────────────────────────────────────────────────────

export type InboxKind = "question" | "review" | "result" | "failure";
export type InboxStatus = "open" | "answered" | "dismissed" | "resolved";

export interface PullRequestView {
  url: string;
  number: number;
  state: "open" | "merged" | "closed";
  /** `unknown`: the owner's token can't read them. */
  checks: "pending" | "passing" | "failing" | "none" | "unknown";
}

/** What the console's button sends to a session. */
export const OPEN_PULL_REQUEST =
  "Commit your work on a new branch, push it and open a pull request.";

/** What an item needs to be handled without opening the sandbox. */
export interface InboxDetails {
  /** `question`: what to fill in. */
  fields?: QuestionField[];
  /** `question`: the turn is over, and the body is its report. */
  report?: true;
  /** Decided without the person since they last spoke. */
  decisions?: ProjectNote[];
  /** The long version of the body, in markdown. */
  deepDive?: string;
  /** A coordinator wrote the body: what the agent itself said, whole. */
  agentMessage?: string;
  /** The body is the agent's own, though a coordinator follows: why. */
  ownReport?: "coordinator_failed" | "budget" | "runs";
  /** The turn didn't end well, whatever the body says. */
  ended?: "failed" | "incomplete";
  /** What the item is about, when that changes what to say. `launch` and
   * `error`: the body is a raw error. `undelivered`: a refused message.
   * `answer`: the coordinator's, on a `result`. */
  why?:
    | "silent"
    | "silent_explorer"
    | "stalled"
    | "budget"
    | "adopt"
    | "answer"
    | "runs"
    | "checks"
    | "launch"
    | "error"
    | "undelivered";
  /** `undelivered`: the refused message, as written. */
  message?: string;
  /** `review` of a brief: written after the person sent one back. */
  afterComments?: true;
  /** `review`: the proposals to pick from. */
  options?: { id: string; label: string; recommended?: boolean }[];
  /** `review` of a brief: the commands approving it puts in force. */
  proposedChecks?: ProjectChecks;
  /** `review` of a brief: a person approved an earlier one. */
  replacesApproved?: boolean;
  branch?: string;
  headSha?: string;
  diffStat?: string;
  /** `result`: there is work that no known pull request carries. */
  offerPullRequest?: true;
  /** One per repo. */
  pullRequests?: PullRequestView[];
  /** URLs of the repos with work and no pull request found, when the project
   * has several. */
  missingPullRequests?: string[];
  /** Checks run in the sandbox: information, never proof. */
  checksPassed?: boolean;
  costUsd?: number | null;
  /** A merge fix changed tests another session wrote. */
  editedOthersTests?: string[];
}

export interface InboxItemView {
  id: string;
  kind: InboxKind;
  status: InboxStatus;
  revision: number;
  title: string;
  /** Markdown written by an agent: untrusted. */
  body: string;
  details: InboxDetails;
  ownerId: string;
  ownerName: string;
  orgId: string;
  projectId?: string;
  projectTitle?: string;
  taskId?: string;
  sandboxId?: string;
  /** The kind of answer it was closed with. */
  answeredWith?: "fields" | "approve" | "revise" | "message";
  createdAt: string;
  updatedAt: string;
}

export const InboxAnswerSchema = Type.Union([
  /** `question`. */
  Type.Object({
    kind: Type.Literal("fields"),
    values: QuestionAnswerSchema,
  }),
  /** `review`: pick an option, or approve when there are none. */
  Type.Object({
    kind: Type.Literal("approve"),
    optionId: Type.Optional(Type.String({ maxLength: 100 })),
    note: Type.Optional(Type.String({ maxLength: 20_000 })),
  }),
  /** `review`: send it back. */
  Type.Object({
    kind: Type.Literal("revise"),
    comments: Type.Array(
      Type.Object({
        quote: Type.Optional(Type.String({ maxLength: 2_000 })),
        text: Type.String({ minLength: 1, maxLength: 20_000 }),
      }),
      { minItems: 1, maxItems: 50 },
    ),
  }),
  /** `result`, `failure`, or any question: say something to the session. */
  Type.Object({
    kind: Type.Literal("message"),
    text: Type.String({ minLength: 1, maxLength: PROJECT_LIMITS.promptChars }),
  }),
]);
export type InboxAnswer = Static<typeof InboxAnswerSchema>;

export const AnswerInboxItemSchema = Type.Object({
  /** The revision the person saw; an older one is a 409. */
  revision: Type.Integer({ minimum: 1 }),
  answer: InboxAnswerSchema,
});
export type AnswerInboxItemRequest = Static<typeof AnswerInboxItemSchema>;

// ── projects ─────────────────────────────────────────────────────────────────

export const CreateProjectSchema = Type.Object({
  prompt: Type.String({
    minLength: 1,
    maxLength: PROJECT_LIMITS.promptChars,
  }),
  title: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
  autonomy: AutonomySchema,
  orgId: Type.Optional(Type.String()),
  repoUrl: Type.Optional(Type.String({ maxLength: 500 })),
  branch: Type.Optional(Type.String({ maxLength: 250 })),
  budgetUsd: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
  attachments: Type.Optional(
    Type.Array(
      Type.Object({
        name: Type.String({ minLength: 1, maxLength: 300 }),
        mediaType: Type.String({ maxLength: 200 }),
        /** Base64. */
        content: Type.String({
          maxLength: Math.ceil((PROJECT_LIMITS.attachmentBytes * 4) / 3) + 4,
        }),
      }),
      { maxItems: PROJECT_LIMITS.attachments },
    ),
  ),
});
export type CreateProjectRequest = Static<typeof CreateProjectSchema>;

/** Settings only a person may change. */
export const UpdateProjectSchema = Type.Object({
  title: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
  checks: Type.Optional(ProjectChecksSchema),
  budgetUsd: Type.Optional(
    Type.Union([Type.Number({ exclusiveMinimum: 0 }), Type.Null()]),
  ),
  mission: Type.Optional(Type.Union([ProjectMissionSchema, Type.Null()])),
  autonomy: Type.Optional(AutonomySchema),
});
export type UpdateProjectRequest = Static<typeof UpdateProjectSchema>;

export const ProjectMessageSchema = Type.Object({
  text: Type.String({ minLength: 1, maxLength: PROJECT_LIMITS.promptChars }),
  /** A session to talk to; the coordinator (or the solo session) without. */
  taskId: Type.Optional(Type.String()),
});
export type ProjectMessageRequest = Static<typeof ProjectMessageSchema>;

export interface ProjectSessionView {
  taskId: string;
  title: string;
  role: TaskRole;
  state:
    | "opening"
    | "recovering"
    | "running"
    | "blocked"
    | "idle"
    | "incomplete"
    | "failed"
    | "cancelled";
  branch?: string;
  /** When it isn't the one the project was launched on. */
  repoUrl?: string;
  /** Builders only. */
  integration?:
    | "waiting"
    | "merging"
    | "merged"
    | "conflict"
    | "check_failed"
    /** Nothing to merge: no commits, uncommitted changes, or another branch. */
    | "uncommitted"
    | "environment";
  /** Its work isn't merged, and won't be by itself. */
  givenUp?: boolean;
  lastReply: string;
  error?: string;
  /** Messages the agent hasn't got yet. */
  queuedMessages: number;
  costUsd: number | null;
  lastActivityAt: string;
  createdAt: string;
}

export interface ProjectSummary {
  id: string;
  title: string;
  mode: ProjectMode;
  autonomy: Autonomy;
  /** The newest `note` event. */
  lastNote?: ProjectNote & { seq: number; at: string };
  status: ProjectStatus;
  phase?: ProjectPhase;
  orgId: string;
  ownerId: string;
  ownerName: string;
  repoUrl?: string;
  sandboxId?: string;
  openItems: number;
  /** What the most pressing open item asks of the person. */
  needs?: InboxKind;
  /** null when no session reported a cost. */
  costUsd: number | null;
  budgetUsd?: number;
  /** How many repos the checks in force add to the main one. */
  otherRepos?: number;
  /** URLs, one per repo. */
  pullRequests?: string[];
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export type ProjectEventKind =
  | "created"
  /** `data.text`: a person or the coordinator said something. */
  | "message"
  | "brief"
  | "approved"
  | "decision"
  | "session_started"
  | "session_ended"
  | "integration"
  | "attempt"
  /** A mission's round starts. */
  | "trigger"
  /** It is over. */
  | "attempt_result"
  | "pull_request"
  | "budget"
  /** `data` is a `ProjectNote`. */
  | "note"
  | "lifecycle";

export interface ProjectEventView {
  seq: number;
  kind: ProjectEventKind;
  actor: Actor;
  /** For a `user` actor. */
  actorName?: string;
  taskId?: string;
  data: Record<string, unknown>;
  at: string;
}

/** One round of a mission. */
export interface MissionRoundView {
  /** 0 is the measure taken before the first round. */
  number: number;
  /** An agent's words. */
  title?: string;
  /** What the measure printed. */
  value?: number;
  /** Absent while it runs. `done`: finished, in a mission without a measure. */
  outcome?: "baseline" | "kept" | "dropped" | "done";
  /** Why it was dropped, in fixed words. */
  reason?: string;
  startedAt: string;
  endedAt?: string;
}

export interface ProjectDetail extends ProjectSummary {
  prompt: string;
  brief: string;
  plan: string;
  checks?: ProjectChecks;
  approvedAt?: string;
  /** The coordinator put the plan in force, not a person. */
  startedAlone?: true;
  mission?: ProjectMission;
  nextRunAt?: string;
  /** Of the mission, oldest first. */
  rounds?: MissionRoundView[];
  /** No other round starts, unless the mission is saved again. */
  missionOver?: boolean;
  branch?: string;
  /** The branch it was launched on, when not the default one. */
  baseBranch?: string;
  /** The last result's work has no pull request, and nothing is open or under
   * way. */
  offerPullRequest?: true;
  /** A quick task's coordinator is at work, or about to be. */
  deciding?: true;
  sessions: ProjectSessionView[];
  items: InboxItemView[];
  /** The latest 200, oldest first. */
  events: ProjectEventView[];
}

/** What this server can do, so the console hides what it can't. */
export interface ProjectCapabilities {
  /** A coordinator model is configured. */
  coordinated: boolean;
  push: boolean;
  /** Sandbox tools and previews live on its subdomains. */
  sandboxDomain: string;
}

// ── push ─────────────────────────────────────────────────────────────────────

export const PushSubscriptionSchema = Type.Object({
  endpoint: Type.String({ maxLength: 2_000 }),
  keys: Type.Object({
    p256dh: Type.String({ maxLength: 200 }),
    auth: Type.String({ maxLength: 100 }),
  }),
});
export type PushSubscriptionRequest = Static<typeof PushSubscriptionSchema>;

/** The payload of a push: fixed text, never an agent's. */
export interface PushPayload {
  title: string;
  /** Same-origin path to open. */
  path: string;
  /** Replaces an earlier notification with the same tag. */
  tag: string;
}
