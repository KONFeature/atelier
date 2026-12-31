import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { projectCapabilitiesQuery } from "@/api/queries/projects";
import {
  pushStateQuery,
  useDisablePush,
  useEnablePush,
} from "@/api/queries/push";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";

export const Route = createFileRoute("/settings/notifications")({
  component: NotificationsPage,
});

function NotificationsPage() {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Notifications on this device</CardTitle>
        <CardDescription className="max-w-[65ch]">
          Get told when a mission needs an answer, finishes or fails. A
          notification never shows what the agent wrote.
        </CardDescription>
      </CardHeader>
      <CardContent className="text-sm">
        <DeviceSetting />
      </CardContent>
    </Card>
  );
}

function DeviceSetting() {
  const { data: capabilities } = useQuery(projectCapabilitiesQuery());
  const { data: state } = useQuery(pushStateQuery());
  const enable = useEnablePush();
  const disable = useDisablePush();

  if (state === "on") {
    return (
      <Button
        variant="outline"
        size="touch"
        loading={disable.isPending}
        onClick={() => disable.mutate()}
      >
        Turn off notifications
      </Button>
    );
  }
  if (capabilities && !capabilities.push) {
    return <p>This server can't send notifications.</p>;
  }
  switch (state) {
    case undefined:
      return <Skeleton className="h-11 w-48 sm:h-9" />;
    case "unsupported":
      return <p>This browser doesn't support push notifications.</p>;
    case "blocked":
      return (
        <p>
          Notifications are blocked for this site. Allow them in your browser's
          site settings, then reload this page.
        </p>
      );
    case "needs-install":
      return (
        <div className="space-y-2">
          <p>
            On iPhone and iPad, Atelier has to be on your Home Screen first:
          </p>
          <ol className="list-decimal space-y-1 pl-5">
            <li>In Safari, tap Share, then Add to Home Screen.</li>
            <li>Open Atelier from the Home Screen.</li>
            <li>Come back to this page and turn notifications on.</li>
          </ol>
        </div>
      );
    case "off":
      return (
        <Button
          size="touch"
          loading={enable.isPending}
          onClick={() => enable.mutate()}
        >
          Turn on notifications
        </Button>
      );
  }
}
