import { useQuery } from "@tanstack/react-query";
import { useEffect } from "react";
import { inboxListQuery } from "@/api/queries/inbox";
import { syncDevice } from "@/api/queries/push";
import { useInboxEvents } from "@/hooks/use-inbox-events";

const BASE_TITLE = document.title;

/** Mounted once for a signed-in user: live inbox updates, the count in the
 * tab title, and this device's notifications. */
export function InboxEffects() {
  useInboxEvents();
  const { data } = useQuery(inboxListQuery("mine"));
  const count = data?.length ?? 0;

  useEffect(() => {
    document.title = count > 0 ? `(${count}) ${BASE_TITLE}` : BASE_TITLE;
    return () => {
      document.title = BASE_TITLE;
    };
  }, [count]);

  useEffect(() => {
    syncDevice().catch(() => undefined);
  }, []);

  return null;
}
