import type { InboxAnswer, InboxItemView } from "@atelier/spec";
import {
  type QueryClient,
  queryOptions,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { toast } from "sonner";
import { api } from "@/api/client";
import { clearInboxDraft } from "@/lib/inbox-drafts";
import { ApiError, unwrap } from "./error";
import { queryKeys } from "./keys";
import { FALLBACK_POLL_MS, type Scope } from "./projects";

/** Open items, newest first. */
export function inboxListQuery(scope: Scope) {
  return queryOptions({
    queryKey: queryKeys.inbox.list(scope),
    queryFn: async (): Promise<InboxItemView[]> =>
      unwrap(
        await api.api.inbox.get({ query: { scope } }),
        "Failed to load the inbox",
      ),
    refetchInterval: FALLBACK_POLL_MS,
  });
}

/** One item, whatever its status. */
export function inboxItemQuery(id: string) {
  return queryOptions({
    queryKey: queryKeys.inbox.item(id),
    queryFn: async (): Promise<InboxItemView> =>
      unwrap(await api.api.inbox({ id }).get(), "Failed to load the item"),
    refetchInterval: FALLBACK_POLL_MS,
  });
}

function refresh(queryClient: QueryClient) {
  queryClient.invalidateQueries({ queryKey: queryKeys.inbox.all });
  queryClient.invalidateQueries({ queryKey: queryKeys.projects.all });
}

/** Take a handled item off the lists now, then refetch. */
async function handled(queryClient: QueryClient, id: string) {
  await queryClient.cancelQueries({ queryKey: queryKeys.inbox.lists });
  queryClient.setQueriesData<InboxItemView[]>(
    { queryKey: queryKeys.inbox.lists },
    (items) => items?.filter((item) => item.id !== id),
  );
  refresh(queryClient);
}

export function useAnswerItem() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      id,
      ...body
    }: {
      id: string;
      /** The revision the person was looking at. */
      revision: number;
      answer: InboxAnswer;
    }) => {
      unwrap(await api.api.inbox({ id }).answer.post(body), "Failed to send");
    },
    onSuccess: (_data, { id }) => {
      clearInboxDraft(id);
      toast.success("Sent");
      return handled(queryClient, id);
    },
    onError: (error) => {
      // A 409 means the item moved: show it as it is now.
      refresh(queryClient);
      toast.error(error.message);
    },
  });
}

export function useClaimItem() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id: string): Promise<InboxItemView> =>
      unwrap(await api.api.inbox({ id }).claim.post(), "Failed to claim"),
    onSuccess: () => {
      refresh(queryClient);
      toast.success("Claimed: it's in your inbox now");
    },
    onError: (error) => {
      refresh(queryClient);
      toast.error(
        error instanceof ApiError && error.status === 409
          ? "Someone else claimed or closed this first."
          : error.message,
      );
    },
  });
}

export function useDismissItem() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      unwrap(await api.api.inbox({ id }).dismiss.post(), "Failed to dismiss");
    },
    onSuccess: (_data, id) => handled(queryClient, id),
    onError: (error) => toast.error(error.message),
  });
}
