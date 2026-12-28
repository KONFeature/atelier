import { useRouter } from "@tanstack/react-router";
import { useEffect } from "react";
import { ownPath } from "@/lib/inbox";

/** Go to the page a tapped notification asks for. Also needed on the login
 * page, which returns to the current address. */
export function useNotificationClicks(): void {
  const router = useRouter();
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type !== "open") return;
      const path = ownPath(event.data.path, window.location.origin);
      if (path) router.history.push(path);
    };
    navigator.serviceWorker.addEventListener("message", onMessage);
    return () =>
      navigator.serviceWorker.removeEventListener("message", onMessage);
  }, [router]);
}
