/**
 * Inbox items. An item's id names what it is about (a question, the end of one
 * turn), so the same fact never makes a second item, even once dismissed.
 */
import type {
  InboxAnswer,
  InboxDetails,
  InboxKind,
  InboxStatus,
} from "@atelier/spec";
import { and, desc, eq, gt } from "drizzle-orm";
import { getDatabase } from "../shared/lib/db.ts";
import { inboxItems } from "./db/schema.ts";

type Row = typeof inboxItems.$inferSelect;

export interface InboxItem extends Omit<Row, "details" | "answer"> {
  kind: InboxKind;
  status: InboxStatus;
  details: InboxDetails;
  answer: InboxAnswer | null;
}

export type NewItem = Pick<
  InboxItem,
  | "id"
  | "orgId"
  | "ownerId"
  | "projectId"
  | "taskId"
  | "questionId"
  | "kind"
  | "dedupeKey"
  | "title"
  | "body"
  | "details"
>;

function toItem(row: Row): InboxItem {
  return {
    ...row,
    kind: row.kind as InboxKind,
    status: row.status as InboxStatus,
    details: JSON.parse(row.details) as InboxDetails,
    answer: row.answer ? (JSON.parse(row.answer) as InboxAnswer) : null,
  };
}

/** What a person decides on. Cost and pull request state move by themselves:
 * a change there must not refuse an answer being written. */
function decisive(item: Pick<InboxItem, "title" | "body" | "details">) {
  const {
    costUsd: _cost,
    pullRequests: _prs,
    missingPullRequests: _missing,
    offerPullRequest: _offer,
    ...details
  } = item.details;
  return JSON.stringify([item.title, item.body, details]);
}

export class InboxStore {
  get(id: string): InboxItem | undefined {
    const row = getDatabase()
      .select()
      .from(inboxItems)
      .where(eq(inboxItems.id, id))
      .get();
    return row && toItem(row);
  }

  /** Newest first. */
  open(
    filter: { ownerId?: string; projectId?: string; taskId?: string } = {},
  ): InboxItem[] {
    return getDatabase()
      .select()
      .from(inboxItems)
      .where(
        and(
          eq(inboxItems.status, "open"),
          filter.ownerId ? eq(inboxItems.ownerId, filter.ownerId) : undefined,
          filter.projectId
            ? eq(inboxItems.projectId, filter.projectId)
            : undefined,
          filter.taskId ? eq(inboxItems.taskId, filter.taskId) : undefined,
        ),
      )
      .orderBy(desc(inboxItems.createdAt))
      .all()
      .map(toItem);
  }

  answeredSince(since: string): InboxItem[] {
    return getDatabase()
      .select()
      .from(inboxItems)
      .where(
        and(eq(inboxItems.status, "answered"), gt(inboxItems.updatedAt, since)),
      )
      .orderBy(inboxItems.updatedAt)
      .all()
      .map(toItem);
  }

  /** Create the item, or update it while it is open. A closed one stays
   * closed. An older open item with the same dedupe key is resolved. */
  put(item: NewItem): "created" | "updated" | "unchanged" {
    const existing = this.get(item.id);
    const now = new Date().toISOString();
    if (!existing) {
      getDatabase()
        .update(inboxItems)
        .set({ status: "resolved", updatedAt: now })
        .where(
          and(
            eq(inboxItems.dedupeKey, item.dedupeKey),
            eq(inboxItems.status, "open"),
          ),
        )
        .run();
      getDatabase()
        .insert(inboxItems)
        .values({
          ...item,
          details: JSON.stringify(item.details),
          status: "open",
          createdAt: now,
          updatedAt: now,
        })
        .run();
      return "created";
    }
    if (existing.status !== "open") return "unchanged";
    // Who writes the item anew doesn't know them; an empty list clears.
    const missing =
      item.details.missingPullRequests ?? existing.details.missingPullRequests;
    const details: InboxDetails = {
      ...item.details,
      ...(existing.details.pullRequests && !item.details.pullRequests
        ? { pullRequests: existing.details.pullRequests }
        : {}),
      missingPullRequests: missing?.length ? missing : undefined,
    };
    const next = { title: item.title, body: item.body, details };
    const changed = decisive(existing) !== decisive(next);
    if (
      !changed &&
      Bun.deepEquals(
        existing.details,
        JSON.parse(JSON.stringify(details)) as InboxDetails,
      )
    ) {
      return "unchanged";
    }
    getDatabase()
      .update(inboxItems)
      .set({
        kind: item.kind,
        title: item.title,
        body: item.body,
        details: JSON.stringify(details),
        revision: existing.revision + (changed ? 1 : 0),
        updatedAt: now,
      })
      .where(eq(inboxItems.id, item.id))
      .run();
    return "updated";
  }

  /** Close an open item. False when it was closed already, or its revision
   * is not `revision`: one caller wins. */
  close(
    id: string,
    status: Exclude<InboxStatus, "open">,
    by: { userId?: string; answer?: InboxAnswer; revision?: number } = {},
  ): boolean {
    return (
      getDatabase()
        .update(inboxItems)
        .set({
          status,
          answer: by.answer ? JSON.stringify(by.answer) : null,
          answeredBy: by.userId ?? null,
          updatedAt: new Date().toISOString(),
        })
        .where(
          and(
            eq(inboxItems.id, id),
            eq(inboxItems.status, "open"),
            by.revision === undefined
              ? undefined
              : eq(inboxItems.revision, by.revision),
          ),
        )
        .returning({ id: inboxItems.id })
        .all().length > 0
    );
  }

  /** Give an open item to `to`, if it still waits on `from`. */
  claim(id: string, from: string, to: string): boolean {
    return (
      getDatabase()
        .update(inboxItems)
        .set({ ownerId: to, updatedAt: new Date().toISOString() })
        .where(
          and(
            eq(inboxItems.id, id),
            eq(inboxItems.status, "open"),
            eq(inboxItems.ownerId, from),
          ),
        )
        .returning({ id: inboxItems.id })
        .all().length > 0
    );
  }
}
