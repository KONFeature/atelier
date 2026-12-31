import type { QueryClient } from "@tanstack/react-query";
import { useQuery } from "@tanstack/react-query";
import {
  createRootRouteWithContext,
  Link,
  Outlet,
  useRouterState,
} from "@tanstack/react-router";
import { Boxes, Inbox, Library, Rocket, Settings } from "lucide-react";
import { Toaster } from "sonner";
import { api } from "@/api/client";
import { currentUserQuery } from "@/api/queries/auth";
import { inboxListQuery } from "@/api/queries/inbox";
import { removeDeviceForLogout } from "@/api/queries/push";
import { AccountControls } from "@/components/account-controls";
import { InboxEffects } from "@/components/inbox/inbox-effects";
import { JobsIndicator } from "@/components/jobs-indicator";
import { LoginPage } from "@/components/login-page";
import { TaskInboxEffects } from "@/components/task-inbox/inbox-effects";
import { useJobEvents } from "@/hooks/use-job-events";
import { useNotificationClicks } from "@/hooks/use-notification-clicks";
import { clearLaunchDraft } from "@/lib/launch-draft";

export const Route = createRootRouteWithContext<{
  queryClient: QueryClient;
}>()({
  component: RootLayout,
});

const NAV_ITEMS = [
  { to: "/", label: "Home", icon: Inbox, exact: true },
  { to: "/sandboxes", label: "Sandboxes", icon: Boxes, exact: false },
  { to: "/spawn", label: "Spawn", icon: Rocket, exact: true },
  { to: "/library", label: "Library", icon: Library, exact: false },
  { to: "/settings", label: "Settings", icon: Settings, exact: false },
] as const;

/** Count of inbox items waiting on the user. */
function InboxBadge() {
  const { data } = useQuery(inboxListQuery("mine"));
  if (!data?.length) return null;
  return (
    <span
      className="absolute top-1 left-[calc(50%+0.25rem)] min-w-5 rounded-full bg-primary px-1.5 text-center text-xs font-medium text-primary-foreground sm:static"
      role="status"
      aria-label={`${data.length} inbox items need you`}
    >
      {data.length > 99 ? "99+" : data.length}
    </span>
  );
}

function RootLayout() {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const { data: user, isPending } = useQuery(currentUserQuery());
  // Global job-queue SSE — only connects once authenticated (the feed is
  // behind auth). Called unconditionally to satisfy the rules of hooks.
  useJobEvents(!!user);
  useNotificationClicks();

  if (isPending) {
    return (
      <div className="flex min-h-dvh items-center justify-center bg-background">
        <div className="size-6 animate-spin rounded-full border-2 border-muted border-t-foreground" />
      </div>
    );
  }

  if (!user) {
    return (
      <>
        <LoginPage />
        <Toaster richColors position="top-right" />
      </>
    );
  }

  // The consent page is a focused card, not part of the app chrome.
  if (pathname === "/connect") {
    return (
      <>
        <Outlet />
        <Toaster richColors position="top-right" />
      </>
    );
  }

  async function handleLogout() {
    try {
      await removeDeviceForLogout();
      await api.auth.logout.post();
    } finally {
      await clearLaunchDraft();
      // A fresh page drops everything in memory, and `replace` keeps the old
      // one out of the Back button's reach.
      window.location.replace("/");
    }
  }

  return (
    <div className="flex min-h-dvh flex-col bg-background text-foreground">
      <header className="sticky top-0 z-10 flex items-center justify-between border-b bg-background py-1.5 pt-[max(0.375rem,env(safe-area-inset-top))] pr-[max(1rem,env(safe-area-inset-right))] pl-[max(1rem,env(safe-area-inset-left))] sm:bg-background/95 sm:py-3 sm:backdrop-blur">
        <span className="mr-4 font-semibold">Atelier</span>
        {/* A tab bar under the thumb on a phone, inline from `sm` up. The
         * header's blur waits for `sm` too: it would pin the bar to it. */}
        <nav className="fixed inset-x-0 bottom-0 z-10 flex border-t bg-background pr-[env(safe-area-inset-right)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] sm:static sm:mr-auto sm:items-center sm:gap-1 sm:border-0 sm:bg-transparent sm:p-0">
          {NAV_ITEMS.map((item) => (
            <Link
              key={item.to}
              to={item.to}
              className="relative flex h-14 min-w-0 flex-1 flex-col items-center justify-center gap-1 text-[0.6875rem] text-muted-foreground transition-colors hover:text-foreground sm:h-auto sm:flex-none sm:flex-row sm:gap-2 sm:rounded-md sm:px-3 sm:py-1.5 sm:text-sm sm:hover:bg-muted [&.active]:text-foreground sm:[&.active]:bg-muted"
              activeOptions={{ exact: item.exact }}
              title={item.label}
            >
              <item.icon className="size-5 shrink-0 sm:size-4" />
              {item.label}
              {item.to === "/" ? <InboxBadge /> : null}
            </Link>
          ))}
        </nav>
        <div className="flex items-center gap-1 sm:gap-3">
          <JobsIndicator />
          <AccountControls username={user.username} onLogout={handleLogout} />
        </div>
      </header>
      <InboxEffects />
      <TaskInboxEffects />
      <main className="flex-1 p-4 pr-[max(1rem,env(safe-area-inset-right))] pb-[calc(5rem+env(safe-area-inset-bottom))] pl-[max(1rem,env(safe-area-inset-left))] sm:pb-[max(1rem,env(safe-area-inset-bottom))]">
        <Outlet />
      </main>
      <Toaster richColors position="top-right" />
    </div>
  );
}
