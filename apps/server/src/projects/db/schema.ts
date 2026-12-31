/**
 * Projects' tables. No FK to any other module's tables: owner, org, sandbox
 * and task ids are opaque ids supplied by the caller. JSON columns hold the
 * types of `@atelier/spec` (`projects.ts`).
 */
import { sql } from "drizzle-orm";
import {
  blob,
  index,
  integer,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

export const projects = sqliteTable(
  "projects",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull(),
    ownerId: text("owner_id").notNull(),
    title: text("title").notNull(),
    prompt: text("prompt").notNull(),
    /** solo | coordinated. */
    mode: text("mode").notNull(),
    /** low | medium | high. */
    autonomy: text("autonomy").notNull().default("medium"),
    /** active | done | failed | stopped. What a person sees is computed. */
    lifecycle: text("lifecycle").notNull(),
    /** explore | decide | build | review; null for solo. */
    phase: text("phase"),
    sandboxId: text("sandbox_id"),
    repoUrl: text("repo_url"),
    baseBranch: text("base_branch"),
    /** The project branch, `atelier/<id>/main`; null until coordinated. */
    branch: text("branch"),
    /** The commit a solo project's session began at; null if unknown. */
    startCommit: text("start_commit"),
    /** Written by the coordinator, Markdown. */
    brief: text("brief").notNull().default(""),
    plan: text("plan").notNull().default(""),
    /** JSON `ProjectChecks`: the setup and check commands in force. */
    checks: text("checks"),
    /** When a person approved the brief and `checks`; null before. */
    approvedAt: text("approved_at"),
    budgetUsd: real("budget_usd"),
    /** Spent outside sessions, by the coordinator. */
    coordinatorCostUsd: real("coordinator_cost_usd").notNull().default(0),
    /** JSON `ProjectMission`. */
    mission: text("mission"),
    nextRunAt: text("next_run_at"),
    /** Last `project_events.seq` the coordinator has seen. */
    coordinatorCursor: integer("coordinator_cursor").notNull().default(0),
    /** JSON `string[]`: the URL of the latest one of each repo. */
    pullRequests: text("pull_requests"),
    error: text("error"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [
    index("idx_projects_owner").on(t.ownerId),
    index("idx_projects_org").on(t.orgId),
    index("idx_projects_lifecycle").on(t.lifecycle),
  ],
);

/** Append-only log of a project. */
export const projectEvents = sqliteTable(
  "project_events",
  {
    seq: integer("seq").primaryKey({ autoIncrement: true }),
    projectId: text("project_id").notNull(),
    kind: text("kind").notNull(),
    /** JSON `Actor`. */
    actor: text("actor").notNull(),
    taskId: text("task_id"),
    data: text("data").notNull(),
    /** Set for an effect that must not happen twice. */
    key: text("key").unique(),
    at: text("at").notNull(),
  },
  (t) => [index("idx_project_events_project").on(t.projectId, t.seq)],
);

export const inboxItems = sqliteTable(
  "inbox_items",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull(),
    /** Who it waits on; claiming changes it. */
    ownerId: text("owner_id").notNull(),
    projectId: text("project_id"),
    taskId: text("task_id"),
    questionId: text("question_id"),
    /** question | review | result | failure. */
    kind: text("kind").notNull(),
    dedupeKey: text("dedupe_key").notNull(),
    title: text("title").notNull(),
    /** Markdown written by an agent: untrusted. */
    body: text("body").notNull(),
    /** JSON `InboxDetails`: fields to answer, git, PR and checks. */
    details: text("details").notNull(),
    /** Bumped when the content changes; an answer names the one it saw. */
    revision: integer("revision").notNull().default(1),
    /** open | answered | dismissed | resolved. */
    status: text("status").notNull(),
    /** JSON `InboxAnswer`. */
    answer: text("answer"),
    answeredBy: text("answered_by"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("idx_inbox_items_open_key")
      .on(t.dedupeKey)
      .where(sql`status = 'open'`),
    index("idx_inbox_items_owner").on(t.ownerId, t.status),
    index("idx_inbox_items_org").on(t.orgId, t.status),
    index("idx_inbox_items_project").on(t.projectId),
  ],
);

/** Files sent with a launch, kept until they are in the sandbox. */
export const projectAttachments = sqliteTable(
  "project_attachments",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    /** As the person named it: display only, never a path. */
    name: text("name").notNull(),
    mediaType: text("media_type").notNull(),
    size: integer("size").notNull(),
    /** Null once written to the sandbox. */
    content: blob("content", { mode: "buffer" }),
  },
  (t) => [index("idx_project_attachments_project").on(t.projectId)],
);

export const pushSubscriptions = sqliteTable(
  "push_subscriptions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    endpoint: text("endpoint").notNull().unique(),
    p256dh: text("p256dh").notNull(),
    auth: text("auth").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (t) => [index("idx_push_subscriptions_user").on(t.userId)],
);

/** The server's one VAPID key pair. */
export const pushKeys = sqliteTable("push_keys", {
  id: integer("id").primaryKey(),
  publicKey: text("public_key").notNull(),
  /** Encrypted JWK. */
  privateKey: text("private_key").notNull(),
});
