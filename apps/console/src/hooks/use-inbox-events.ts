import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { queryKeys } from "@/api/queries/keys";
import { httpUrl } from "@/lib/api-base";

/** Refetch the inbox and the projects when the server hints they changed.
 * Their queries also poll, which covers a dead stream. */
export function useInboxEvents(): void {
  const queryClient = useQueryClient();
  useEffect(() => {
    const refetch = (resource: "inbox" | "projects") =>
      queryClient.invalidateQueries({ queryKey: queryKeys[resource].all });
    const source = new EventSource(httpUrl("/api/inbox/events"));
    let connected = false;
    source.addEventListener("open", () => {
      // Hints sent while disconnected are lost.
      if (connected) {
        refetch("inbox");
        refetch("projects");
      }
      connected = true;
    });
    source.addEventListener("change", (event) => {
      let hint: { resource?: unknown };
      try {
        hint = JSON.parse(event.data);
      } catch {
        return;
      }
      if (hint?.resource === "inbox" || hint?.resource === "projects") {
        refetch(hint.resource);
      }
    });
    return () => source.close();
  }, [queryClient]);
}
