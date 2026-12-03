import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { AlertTriangle, BadgeCheck } from "lucide-react";
import { type ReactNode, useState } from "react";
import { ApiError } from "@/api/queries/error";
import { oauthRequestQuery, useOAuthDecision } from "@/api/queries/oauth";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";

interface ConnectSearch {
  request?: string;
  error?: string;
  error_description?: string;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

export const Route = createFileRoute("/connect")({
  validateSearch: (search: Record<string, unknown>): ConnectSearch => ({
    request: optionalString(search.request),
    error: optionalString(search.error),
    error_description: optionalString(search.error_description),
  }),
  component: ConnectPage,
});

const ERROR_TEXT: Record<string, string> = {
  invalid_client:
    "Atelier doesn't recognize this app, or its details are invalid.",
  invalid_redirect_uri:
    "The address this app asked to return to isn't one it registered.",
  temporarily_unavailable:
    "Atelier couldn't load this app's details right now. Try again in a moment.",
};

/** The description is the server's own text for these codes; for any other
 * code (the URL is attacker-writable) only the generic text shows. */
const MAX_DESCRIPTION_LENGTH = 200;

const EXPIRED_TEXT =
  "This connection request expired or was already used. Start again from the app.";

/** `status` fills a live region that stays mounted from the first render,
 * so a screen reader announces the text when it changes. */
function ConnectShell({
  children,
  status = "",
}: {
  children: ReactNode;
  status?: string;
}) {
  return (
    <div className="flex min-h-dvh items-center justify-center bg-background p-4">
      <Card className="w-full max-w-md">
        <p role="status" className="sr-only">
          {status}
        </p>
        {children}
      </Card>
    </div>
  );
}

function Notice({ title, children }: { title: string; children: ReactNode }) {
  return (
    <ConnectShell>
      <CardHeader>
        <CardTitle className="text-xl">{title}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-2 text-sm text-muted-foreground">
        {children}
      </CardContent>
    </ConnectShell>
  );
}

function ConnectPage() {
  const { request, error, error_description } = Route.useSearch();

  if (error) {
    return (
      <Notice title="Can't connect this app">
        <p role="alert">
          {ERROR_TEXT[error] ?? "The connection request was refused."}
        </p>
        {error_description && error in ERROR_TEXT ? (
          <p className="break-words">
            {error_description.slice(0, MAX_DESCRIPTION_LENGTH)}
          </p>
        ) : null}
      </Notice>
    );
  }
  if (!request) {
    return (
      <Notice title="Nothing to approve">
        <p>{EXPIRED_TEXT}</p>
      </Notice>
    );
  }
  return <ConsentRequest id={request} />;
}

function ConsentRequest({ id }: { id: string }) {
  const { data, isPending, isError, error } = useQuery(oauthRequestQuery(id));
  const decision = useOAuthDecision(id);
  const [finishedFor, setFinishedFor] = useState<string | null>(null);

  if (isPending) {
    return (
      <ConnectShell>
        <CardContent className="space-y-3 p-6" aria-busy="true">
          <Skeleton className="h-6 w-2/3" />
          <Skeleton className="h-20 w-full" />
          <Skeleton className="h-9 w-full" />
        </CardContent>
      </ConnectShell>
    );
  }
  const expired =
    (isError && error instanceof ApiError && error.status === 404) ||
    (decision.error instanceof ApiError && decision.error.status === 404);
  if (expired) {
    return (
      <Notice title="Request expired">
        <p>{EXPIRED_TEXT}</p>
      </Notice>
    );
  }
  if (isError) {
    return (
      <Notice title="Can't load this request">
        <p role="alert">{error.message}</p>
      </Notice>
    );
  }

  const { client, redirect, scopes, resource, user } = data;
  if (finishedFor) {
    const title =
      finishedFor === "approve" ? `Returning to ${client.name}` : "Cancelled";
    return (
      <ConnectShell status={title}>
        <CardHeader>
          <CardTitle className="text-xl">{title}</CardTitle>
        </CardHeader>
        <CardContent className="text-sm text-muted-foreground">
          <p>
            {finishedFor === "approve" ? "Approved. " : "Nothing was shared. "}
            You can close this tab and return to{" "}
            <span className="font-medium text-foreground">{client.name}</span>.
          </p>
        </CardContent>
      </ConnectShell>
    );
  }

  function decide(approve: boolean) {
    decision.mutate(approve, {
      onSuccess: ({ redirectTo }) => {
        setFinishedFor(approve ? "approve" : "deny");
        window.location.assign(redirectTo);
      },
    });
  }

  const logoUri = client.logoUri?.startsWith("https://")
    ? client.logoUri
    : null;
  const submitting = decision.isPending || decision.isSuccess;

  return (
    <ConnectShell>
      <CardHeader className="items-center text-center">
        {logoUri ? (
          <img
            src={logoUri}
            alt=""
            referrerPolicy="no-referrer"
            className="size-12 rounded-md object-contain"
          />
        ) : null}
        <CardTitle className="text-xl">
          Connect {client.name} to Atelier?
        </CardTitle>
        {client.kind === "metadata_document" ? (
          <CardDescription className="flex items-center gap-1">
            <BadgeCheck className="size-4 text-success" aria-hidden="true" />
            Verified domain: <span className="font-mono">{client.host}</span>
          </CardDescription>
        ) : (
          <>
            <Badge variant="warning" className="gap-1 text-left">
              <AlertTriangle className="size-3.5 shrink-0" aria-hidden="true" />
              Unverified app
            </Badge>
            <p className="text-sm text-muted-foreground">
              Atelier can't confirm this app's name. Only continue if you just
              started this connection.
            </p>
          </>
        )}
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        <section aria-labelledby="connect-redirect" className="space-y-1">
          <h2 id="connect-redirect" className="font-medium">
            After you decide
          </h2>
          {redirect.loopback ? (
            <p className="text-muted-foreground">
              You'll return to an app on this computer ({redirect.host}). Only
              continue if it's an app you're running.
            </p>
          ) : (
            <p className="text-muted-foreground">
              You'll be sent to{" "}
              <span className="font-mono">{redirect.host}</span>.
            </p>
          )}
        </section>
        <section aria-labelledby="connect-scopes" className="space-y-1">
          <h2 id="connect-scopes" className="font-medium">
            This app will be able to
          </h2>
          <ul className="space-y-1 text-muted-foreground">
            {scopes.map((scope) => (
              <li key={scope.name}>
                <span className="font-mono text-foreground">{scope.name}</span>{" "}
                – {scope.description}
              </li>
            ))}
          </ul>
        </section>
        <p className="text-muted-foreground">
          Resource: <span className="break-all font-mono">{resource}</span>
        </p>
        <p className="flex items-center gap-2 text-muted-foreground">
          {user.avatarUrl ? (
            <img src={user.avatarUrl} alt="" className="size-5 rounded-full" />
          ) : null}
          <span>
            Signed in as{" "}
            <span className="font-medium text-foreground">{user.username}</span>
          </span>
        </p>
        {decision.isError ? (
          <p role="alert" className="text-destructive">
            {decision.error.message}
          </p>
        ) : null}
      </CardContent>
      <CardFooter className="justify-end gap-2">
        <Button
          variant="outline"
          disabled={submitting}
          onClick={() => decide(false)}
        >
          Cancel
        </Button>
        <Button
          loading={decision.isPending}
          disabled={submitting}
          onClick={() => decide(true)}
        >
          Allow
        </Button>
      </CardFooter>
    </ConnectShell>
  );
}
