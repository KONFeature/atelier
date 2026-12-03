import {
  queryOptions,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { toast } from "sonner";
import { api } from "@/api/client";
import { ApiError, unwrap } from "./error";
import { queryKeys } from "./keys";

/** The pending authorization request behind /connect?request=<id>. */
export function oauthRequestQuery(id: string) {
  return queryOptions({
    queryKey: queryKeys.oauth.request(id),
    queryFn: async () => {
      return unwrap(
        await api.api.oauth.requests({ id }).get(),
        "Failed to load the connection request",
      );
    },
    // A 404 means expired or already used: retrying cannot help.
    retry: (count, error) =>
      !(error instanceof ApiError && error.status === 404) && count < 2,
    staleTime: Number.POSITIVE_INFINITY,
    refetchOnWindowFocus: false,
  });
}

/** Approve or deny; resolves with the URL to send the browser to. */
export function useOAuthDecision(id: string) {
  return useMutation({
    mutationFn: async (approve: boolean) => {
      return unwrap(
        await api.api.oauth.requests({ id }).decision.post({ approve }),
        "Failed to submit your decision",
      );
    },
  });
}

async function fetchGrants() {
  return unwrap(
    await api.api.oauth.grants.get(),
    "Failed to load connected apps",
  );
}

export type OAuthGrant = Awaited<ReturnType<typeof fetchGrants>>[number];

export function oauthGrantsQuery() {
  return queryOptions({
    queryKey: queryKeys.oauth.grants,
    queryFn: fetchGrants,
  });
}

export function useRevokeOAuthGrant() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      unwrap(
        await api.api.oauth.grants({ id }).delete(),
        "Failed to revoke access",
      );
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.oauth.grants });
      toast.success("Access revoked");
    },
    onError: (error) => toast.error(error.message),
  });
}
