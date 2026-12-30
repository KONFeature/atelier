/**
 * Projects, their attachments and their event log. Methods never open a
 * transaction: writes that belong together are grouped with `transaction`.
 */
import type {
  Actor,
  Autonomy,
  ProjectEventKind,
  ProjectLifecycle,
  ProjectMode,
} from "@atelier/spec";
import { and, desc, eq, gt, inArray, isNotNull, max, sql } from "drizzle-orm";
import { getDatabase } from "../shared/lib/db.ts";
import {
  inboxItems,
  projectAttachments,
  projectEvents,
  projects,
} from "./db/schema.ts";

type Row = typeof projects.$inferSelect;

export interface Project extends Row {
  mode: ProjectMode;
  autonomy: Autonomy;
  lifecycle: ProjectLifecycle;
}

export type Attachment = typeof projectAttachments.$inferSelect;

export interface NewEvent {
  kind: ProjectEventKind;
  actor: Actor;
  taskId?: string;
  data?: Record<string, unknown>;
  /** A second event with the same key is not written. */
  key?: string;
}

export interface ProjectEvent {
  seq: number;
  projectId: string;
  kind: ProjectEventKind;
  actor: Actor;
  taskId: string | null;
  data: Record<string, unknown>;
  key: string | null;
  at: string;
}

type EventRow = typeof projectEvents.$inferSelect;

function toEvent(row: EventRow): ProjectEvent {
  return {
    ...row,
    kind: row.kind as ProjectEventKind,
    actor: JSON.parse(row.actor) as Actor,
    data: JSON.parse(row.data) as Record<string, unknown>,
  };
}

/** Group writes in one SQLite transaction: synchronous, not nestable. */
export function transaction<T>(fn: () => T): T {
  return getDatabase().transaction(() => fn());
}

export class ProjectStore {
  insert(project: Project, attachments: Attachment[]): void {
    const db = getDatabase();
    db.insert(projects).values(project).run();
    if (attachments.length > 0) {
      db.insert(projectAttachments).values(attachments).run();
    }
  }

  get(id: string): Project | undefined {
    return getDatabase()
      .select()
      .from(projects)
      .where(eq(projects.id, id))
      .get() as Project | undefined;
  }

  /** Newest first. */
  list(filter: { ownerId?: string; lifecycle?: ProjectLifecycle }): Project[] {
    return getDatabase()
      .select()
      .from(projects)
      .where(
        and(
          filter.ownerId ? eq(projects.ownerId, filter.ownerId) : undefined,
          filter.lifecycle
            ? eq(projects.lifecycle, filter.lifecycle)
            : undefined,
        ),
      )
      .orderBy(desc(projects.createdAt))
      .all() as Project[];
  }

  ownsSandbox(sandboxId: string): boolean {
    return (
      getDatabase()
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.sandboxId, sandboxId))
        .get() !== undefined
    );
  }

  /** Whether the row was there, in one of the lifecycles of `from`. */
  update(id: string, patch: Partial<Row>, from?: ProjectLifecycle[]): boolean {
    return (
      getDatabase()
        .update(projects)
        .set({ ...patch, updatedAt: new Date().toISOString() })
        .where(
          and(
            eq(projects.id, id),
            from ? inArray(projects.lifecycle, from) : undefined,
          ),
        )
        .returning({ id: projects.id })
        .all().length > 0
    );
  }

  /** The project with everything it owns. */
  delete(id: string): void {
    const db = getDatabase();
    db.delete(projectAttachments)
      .where(eq(projectAttachments.projectId, id))
      .run();
    db.delete(projectEvents).where(eq(projectEvents.projectId, id)).run();
    db.delete(inboxItems).where(eq(inboxItems.projectId, id)).run();
    db.delete(projects).where(eq(projects.id, id)).run();
  }

  attachments(projectId: string): Attachment[] {
    return getDatabase()
      .select()
      .from(projectAttachments)
      .where(eq(projectAttachments.projectId, projectId))
      .orderBy(projectAttachments.id)
      .all();
  }

  /** Forget the bytes once they are in the sandbox, or never will be. */
  dropAttachmentContent(projectId: string): void {
    getDatabase()
      .update(projectAttachments)
      .set({ content: null })
      .where(
        and(
          eq(projectAttachments.projectId, projectId),
          isNotNull(projectAttachments.content),
        ),
      )
      .run();
  }

  /** False when an event with the same key is already there. */
  addEvent(projectId: string, event: NewEvent): boolean {
    return (
      getDatabase()
        .insert(projectEvents)
        .values({
          projectId,
          kind: event.kind,
          actor: JSON.stringify(event.actor),
          taskId: event.taskId ?? null,
          data: JSON.stringify(event.data ?? {}),
          key: event.key ?? null,
          at: new Date().toISOString(),
        })
        .onConflictDoNothing({ target: projectEvents.key })
        .returning({ seq: projectEvents.seq })
        .all().length > 0
    );
  }

  hasEvent(key: string): boolean {
    return this.event(key) !== undefined;
  }

  event(key: string): ProjectEvent | undefined {
    const row = getDatabase()
      .select()
      .from(projectEvents)
      .where(eq(projectEvents.key, key))
      .get();
    return row && toEvent(row);
  }

  /** The latest `limit` events, oldest first, for people and the coordinator:
   * without `merging`, a note of the server to itself. */
  events(projectId: string, limit: number): ProjectEvent[] {
    return getDatabase()
      .select()
      .from(projectEvents)
      .where(
        and(
          eq(projectEvents.projectId, projectId),
          sql`json_extract(${projectEvents.data}, '$.state') is not 'merging'`,
        ),
      )
      .orderBy(desc(projectEvents.seq))
      .limit(limit)
      .all()
      .reverse()
      .map(toEvent);
  }

  lastNote(projectId: string): ProjectEvent | undefined {
    const row = getDatabase()
      .select()
      .from(projectEvents)
      .where(
        and(
          eq(projectEvents.projectId, projectId),
          eq(projectEvents.kind, "note"),
        ),
      )
      .orderBy(desc(projectEvents.seq))
      .limit(1)
      .get();
    return row && toEvent(row);
  }

  /** Oldest first. */
  eventsOf(
    projectId: string,
    { kinds, after = 0 }: { kinds?: ProjectEventKind[]; after?: number },
  ): ProjectEvent[] {
    return getDatabase()
      .select()
      .from(projectEvents)
      .where(
        and(
          eq(projectEvents.projectId, projectId),
          gt(projectEvents.seq, after),
          kinds ? inArray(projectEvents.kind, kinds) : undefined,
        ),
      )
      .orderBy(projectEvents.seq)
      .all()
      .map(toEvent);
  }

  /** The last event a person caused, of any kind or of `kinds`. */
  lastPersonSeq(projectId: string, kinds?: ProjectEventKind[]): number {
    const row = getDatabase()
      .select({ seq: max(projectEvents.seq) })
      .from(projectEvents)
      .where(
        and(
          eq(projectEvents.projectId, projectId),
          sql`json_extract(${projectEvents.actor}, '$.kind') = 'user'`,
          kinds ? inArray(projectEvents.kind, kinds) : undefined,
        ),
      )
      .get();
    return row?.seq ?? 0;
  }

  messagesSince(since: string): ProjectEvent[] {
    return getDatabase()
      .select()
      .from(projectEvents)
      .where(
        and(eq(projectEvents.kind, "message"), gt(projectEvents.at, since)),
      )
      .orderBy(projectEvents.seq)
      .all()
      .map(toEvent);
  }

  /** A person asked for something after `since`. */
  instructedSince(projectId: string, since: string): boolean {
    const row = getDatabase()
      .select({ seq: projectEvents.seq })
      .from(projectEvents)
      .where(
        and(
          eq(projectEvents.projectId, projectId),
          inArray(projectEvents.kind, ["message", "decision", "approved"]),
          sql`json_extract(${projectEvents.actor}, '$.kind') = 'user'`,
          gt(projectEvents.at, since),
        ),
      )
      .get();
    return row !== undefined;
  }

  /** The id chosen at launch for the project's first session. */
  soloTaskId(projectId: string): string {
    const row = getDatabase()
      .select({ taskId: projectEvents.taskId })
      .from(projectEvents)
      .where(
        and(
          eq(projectEvents.projectId, projectId),
          eq(projectEvents.kind, "created"),
        ),
      )
      .get();
    if (!row?.taskId) throw new Error(`Project ${projectId} has no session id`);
    return row.taskId;
  }
}
