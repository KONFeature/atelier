import type { InboxItemView } from "@atelier/spec";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Bell, Check } from "lucide-react";
import { useEffect, useRef } from "react";
import { currentUserQuery } from "@/api/queries/auth";
import { inboxListQuery, useDismissItem } from "@/api/queries/inbox";
import type { Scope } from "@/api/queries/projects";
import { InboxItem } from "@/components/inbox/inbox-item";
import { Button } from "@/components/ui/button";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Skeleton } from "@/components/ui/skeleton";
import { answerValues } from "@/lib/inbox";
import { useInboxDrafts, withUnsent } from "@/lib/inbox-drafts";

const rowSelector = "[data-inbox-id]";

/** j/k move the focus between rows and e is done with the focused one, when
 * `onDone` takes it. Enter is the row's own. The focus is the selection, so
 * there is no state to sync. */
function useInboxKeys(onDone: (id: string) => boolean) {
  const list = useRef<HTMLDivElement>(null);
  const doneRef = useRef(onDone);
  doneRef.current = onDone;

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.metaKey || event.ctrlKey || event.altKey || event.repeat) {
        return;
      }
      const target = event.target as HTMLElement;
      if (
        target.closest("input, textarea, select, [contenteditable]") ||
        document.querySelector("[role=dialog], [role=menu]")
      ) {
        return;
      }
      const rows = [
        ...(list.current?.querySelectorAll<HTMLElement>(rowSelector) ?? []),
      ];
      const current = rows.findIndex((row) => row.contains(target));
      const focus = (index: number) => {
        rows[index]?.focus();
        rows[index]?.scrollIntoView({ block: "nearest" });
      };
      if (event.key === "j") focus(Math.min(current + 1, rows.length - 1));
      else if (event.key === "k") focus(Math.max(current - 1, 0));
      else if (event.key === "e" && current >= 0) {
        const id = rows[current]?.dataset.inboxId;
        if (!id || !doneRef.current(id)) return;
        focus(current + 1 < rows.length ? current + 1 : current - 1);
      } else return;
      event.preventDefault();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  return list;
}

export function InboxSection({
  scope,
  onScopeChange,
}: {
  scope: Scope;
  onScopeChange: (scope: Scope) => void;
}) {
  const { data: user } = useQuery(currentUserQuery());
  const mine = useQuery(inboxListQuery("mine"));
  const org = useQuery(inboxListQuery("org"));
  const dismiss = useDismissItem();
  const drafts = useInboxDrafts();

  const team = org.data?.filter((item) => item.ownerId !== user?.id);
  const query = scope === "mine" ? mine : org;
  // An item under Mine stays there while being written on, even when a
  // teammate claims it.
  const items: InboxItemView[] | undefined =
    scope === "mine"
      ? mine.data && withUnsent(mine.data, drafts.values(), org.data)
      : team &&
        withUnsent(
          team,
          [...drafts.values()].filter(
            (draft) => !mine.data?.some(({ id }) => id === draft.item.id),
          ),
        );
  const list = useInboxKeys((id) => {
    const item = items?.find((candidate) => candidate.id === id);
    // Answers begun on a report's questions aren't dropped by a key.
    const done =
      item?.kind === "result" ||
      (item?.details.report &&
        !answerValues(item.details.fields ?? [], drafts.get(id)?.values ?? {}));
    if (!done || item?.status !== "open" || item.ownerId !== user?.id) {
      return false;
    }
    dismiss.mutate(id);
    return true;
  });
  const count = (list: InboxItemView[] | undefined) =>
    list?.length ? ` ${list.length}` : "";

  return (
    <section className="space-y-3" aria-labelledby="inbox-heading">
      <div className="flex items-center gap-2">
        <h2 id="inbox-heading" className="text-lg font-semibold">
          Inbox
        </h2>
        <SegmentedControl<Scope>
          options={[
            { value: "mine", label: `Mine${count(mine.data)}` },
            { value: "org", label: `Team${count(team)}` },
          ]}
          value={scope}
          onChange={onScopeChange}
          className="ml-auto [&_button]:min-h-11 pointer-fine:[&_button]:min-h-0"
        />
        <Button
          asChild
          variant="ghost"
          size="icon"
          className="size-11 pointer-fine:size-9"
        >
          <Link
            to="/settings/notifications"
            aria-label="Notification settings"
            title="Notification settings"
          >
            <Bell />
          </Link>
        </Button>
      </div>

      {items ? (
        items.length > 0 ? (
          <>
            <div ref={list} className="space-y-2">
              {items.map((item) => (
                <InboxItem
                  key={item.id}
                  item={item}
                  mine={item.ownerId === user?.id}
                />
              ))}
            </div>
            <p className="hidden text-xs text-muted-foreground sm:block">
              <kbd className="font-mono">j</kbd> and{" "}
              <kbd className="font-mono">k</kbd> move,{" "}
              <kbd className="font-mono">Enter</kbd> opens,{" "}
              <kbd className="font-mono">e</kbd> is done with your result
            </p>
          </>
        ) : (
          <p className="flex items-center gap-2 rounded-lg border border-dashed px-4 py-5 text-sm text-muted-foreground">
            <Check className="size-4 shrink-0 text-success" />
            {scope === "mine"
              ? "Nothing needs you."
              : "Nobody on your team is waiting for an answer."}
          </p>
        )
      ) : query.isError ? (
        <p className="rounded-lg border border-destructive/50 p-4 text-sm">
          The inbox couldn't load: {query.error.message}
        </p>
      ) : (
        <Skeleton className="h-24 w-full" />
      )}
    </section>
  );
}
