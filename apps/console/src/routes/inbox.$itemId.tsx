import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { currentUserQuery } from "@/api/queries/auth";
import { inboxItemQuery } from "@/api/queries/inbox";
import { InboxItem } from "@/components/inbox/inbox-item";
import { Skeleton } from "@/components/ui/skeleton";

/** Where a notification lands: one item, open, even once it is closed. */
export const Route = createFileRoute("/inbox/$itemId")({
  component: InboxItemPage,
});

const CLOSED = {
  answered: "This was answered.",
  dismissed: "This was dismissed.",
  resolved: "This closed on its own: nothing is needed anymore.",
} as const;

function InboxItemPage() {
  const { itemId } = Route.useParams();
  const { data: user } = useQuery(currentUserQuery());
  const { data: item, error } = useQuery(inboxItemQuery(itemId));

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <Link
        to="/"
        className="inline-flex min-h-11 items-center text-sm text-muted-foreground underline pointer-fine:min-h-0"
      >
        Inbox
      </Link>
      {item ? (
        <>
          {item.status === "open" ? null : (
            <p className="rounded-lg border border-dashed px-4 py-3 text-sm text-muted-foreground">
              {CLOSED[item.status]}
            </p>
          )}
          <InboxItem
            key={item.id}
            item={item}
            mine={item.ownerId === user?.id}
            defaultExpanded
          />
        </>
      ) : error ? (
        <p className="rounded-lg border border-destructive/50 p-4 text-sm">
          This item couldn't load: {error.message}
        </p>
      ) : (
        <Skeleton className="h-40 w-full" />
      )}
    </div>
  );
}
