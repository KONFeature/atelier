import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { Loader2, Plug, Trash2 } from "lucide-react";
import { useState } from "react";
import {
  type OAuthGrant,
  oauthGrantsQuery,
  useRevokeOAuthGrant,
} from "@/api/queries/oauth";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { Skeleton } from "@/components/ui/skeleton";
import { formatRelativeTime } from "@/lib/formatters";

export const Route = createFileRoute("/settings/connected-apps")({
  component: ConnectedAppsPage,
});

function ConnectedAppsPage() {
  const {
    data: grants,
    isPending,
    isError,
    error,
  } = useQuery(oauthGrantsQuery());

  if (isPending) return <Skeleton className="h-16 w-full" />;
  if (isError) {
    return (
      <p className="text-sm text-destructive">
        {error instanceof Error ? error.message : "Failed to load"}
      </p>
    );
  }
  if (grants.length === 0) {
    return (
      <EmptyState
        icon={Plug}
        title="No connected apps"
        description={`Apps you connect with OAuth (MCP clients like Claude Code or Cursor, integrations like herdr) appear here. Connect one by pointing it at ${window.location.origin}/mcp.`}
      />
    );
  }
  return (
    <ul className="space-y-2">
      {grants.map((grant) => (
        <li key={grant.id}>
          <GrantRow grant={grant} />
        </li>
      ))}
    </ul>
  );
}

function GrantRow({ grant }: { grant: OAuthGrant }) {
  const revoke = useRevokeOAuthGrant();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const { client } = grant;

  return (
    <Card>
      <CardContent className="flex flex-col gap-2 p-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="truncate font-medium">{client.name}</span>
          {client.kind === "metadata_document" ? (
            <Badge variant="success">Verified: {client.host}</Badge>
          ) : (
            <Badge variant="warning">Unverified</Badge>
          )}
          <Badge variant={grant.scope === "mcp" ? "info" : "secondary"}>
            {grant.scope === "mcp" ? "MCP only" : "Full access"}
          </Badge>
          <span className="text-xs text-muted-foreground">
            connected {formatRelativeTime(grant.createdAt)}
          </span>
          <span className="text-xs text-muted-foreground">
            ·{" "}
            {grant.lastUsedAt
              ? `used ${formatRelativeTime(grant.lastUsedAt)}`
              : "never used"}
          </span>
        </div>
        <Button
          variant="outline"
          size="sm"
          disabled={revoke.isPending}
          onClick={() => setConfirmOpen(true)}
          aria-label={`Revoke access for ${client.name}`}
        >
          {revoke.isPending ? <Loader2 className="animate-spin" /> : <Trash2 />}
          Revoke
        </Button>
      </CardContent>
      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title="Revoke access?"
        confirmLabel="Revoke"
        description={
          <>
            <span className="font-medium">{client.name}</span> will stop working
            until you connect it again.
          </>
        }
        onConfirm={() => revoke.mutateAsync(grant.id)}
      />
    </Card>
  );
}
