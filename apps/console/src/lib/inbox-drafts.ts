/** What the person wrote on inbox items, in memory until it is sent or
 * discarded: it outlives the page, a refused answer and the item itself. */
import type { InboxItemView, QuestionAnswer } from "@atelier/spec";
import { useSyncExternalStore } from "react";

export interface InboxDraft {
  /** The version the person is answering. */
  item: InboxItemView;
  /** A reply in words, or the comment on a review. */
  text?: string;
  /** A question's own fields. */
  values?: QuestionAnswer;
  /** A review's picked option. */
  optionId?: string;
  /** Comments on parts of a review's document. */
  comments?: { key: number; quote: string; text: string }[];
}

let drafts: ReadonlyMap<string, InboxDraft> = new Map();
const listeners = new Set<() => void>();

function replace(next: ReadonlyMap<string, InboxDraft>) {
  drafts = next;
  for (const listener of listeners) listener();
}

export function getInboxDrafts(): ReadonlyMap<string, InboxDraft> {
  return drafts;
}

export function updateInboxDraft(
  item: InboxItemView,
  patch: Omit<InboxDraft, "item">,
): void {
  replace(
    new Map(drafts).set(item.id, { ...drafts.get(item.id), ...patch, item }),
  );
}

export function clearInboxDraft(id: string): void {
  const next = new Map(drafts);
  if (next.delete(id)) replace(next);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useInboxDrafts(): ReadonlyMap<string, InboxDraft> {
  return useSyncExternalStore(subscribe, getInboxDrafts);
}

/** Whether there is typed text to lose. A picked option isn't. */
export function hasUnsentText({
  item,
  text,
  values,
  comments,
}: InboxDraft): boolean {
  if (text?.trim() || comments?.some((c) => c.text.trim())) return true;
  return (item.details.fields ?? []).some((field) => {
    const value = values?.[field.key];
    if (typeof value !== "string" || !value.trim()) return false;
    // Beside options, only a value none of them holds was typed.
    return (
      field.type === "text" || !field.options?.some((o) => o.value === value)
    );
  });
}

/** The items to show, plus those that left the list with unsent text: as
 * they are in `open`, else closed. Newest first, like the server's list, so a
 * row keeps its place while someone types in it. */
export function withUnsent(
  shown: InboxItemView[],
  candidates: Iterable<InboxDraft>,
  open: readonly InboxItemView[] = [],
): InboxItemView[] {
  const kept = [...candidates]
    .filter(
      (draft) =>
        hasUnsentText(draft) && !shown.some(({ id }) => id === draft.item.id),
    )
    .map(
      ({ item }): InboxItemView =>
        open.find(({ id }) => id === item.id) ?? {
          ...item,
          status: "resolved",
        },
    );
  if (kept.length === 0) return shown;
  return [...shown, ...kept].sort((a, b) =>
    b.createdAt.localeCompare(a.createdAt),
  );
}
