import type { InboxItemView } from "@atelier/spec";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { currentUserQuery } from "@/api/queries/auth";
import { inboxItemQuery } from "@/api/queries/inbox";
import { projectDetailQuery } from "@/api/queries/projects";
import { InboxItem } from "@/components/inbox/inbox-item";
import { Skeleton } from "@/components/ui/skeleton";
import { closedText } from "@/lib/inbox";

/** Where a notification lands: one item, open, even once it is closed. */
export const Route = createFileRoute("/inbox/$itemId")({
  component: InboxItemPage,
});

/** What became of a closed item, and where its mission is. */
function Closed({ item }: { item: InboxItemView }) {
  const { data: project } = useQuery({
    ...projectDetailQuery(item.projectId ?? ""),
    enabled: item.projectId !== undefined,
  });
  return (
    <div className="rounded-lg border border-dashed px-4 py-3 text-sm text-muted-foreground">
      <p>{closedText(item, project)}</p>
      {item.projectId ? (
        <Link
          to="/projects/$projectId"
          params={{ projectId: item.projectId }}
          className="inline-flex min-h-11 items-center font-medium text-foreground underline underline-offset-2 pointer-fine:min-h-0"
        >
          Open the mission
        </Link>
      ) : null}
    </div>
  );
}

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
          {item.status === "open" ? null : <Closed item={item} />}
          <InboxItem
            key={item.id}
            item={item}
            mine={item.ownerId === user?.id}
            defaultExpanded
            showProject={item.status === "open"}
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
