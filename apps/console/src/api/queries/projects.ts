import type {
  CreateProjectRequest,
  ProjectCapabilities,
  ProjectChecks,
  ProjectDetail,
  ProjectMessageRequest,
  ProjectMission,
  ProjectSummary,
} from "@atelier/spec";
import {
  queryOptions,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { toast } from "sonner";
import { api } from "@/api/client";
import { unwrap } from "./error";
import { queryKeys } from "./keys";

/** `mine`, or everyone's in the orgs the caller belongs to. */
export type Scope = "mine" | "org";

/** The fallback when the event stream is down (`useInboxEvents`). */
export const FALLBACK_POLL_MS = 30_000;

export function projectsListQuery(scope: Scope) {
  return queryOptions({
    queryKey: queryKeys.projects.list(scope),
    queryFn: async (): Promise<ProjectSummary[]> =>
      unwrap(
        await api.api.projects.get({ query: { scope } }),
        "Failed to load projects",
      ),
    refetchInterval: FALLBACK_POLL_MS,
  });
}

export function projectDetailQuery(id: string) {
  return queryOptions({
    queryKey: queryKeys.projects.detail(id),
    queryFn: async (): Promise<ProjectDetail> =>
      unwrap(await api.api.projects({ id }).get(), "Failed to load project"),
    refetchInterval: FALLBACK_POLL_MS,
  });
}

export function projectCapabilitiesQuery() {
  return queryOptions({
    queryKey: queryKeys.projects.capabilities,
    queryFn: async (): Promise<ProjectCapabilities> =>
      unwrap(
        await api.api.projects.capabilities.get(),
        "Failed to load capabilities",
      ),
    staleTime: Number.POSITIVE_INFINITY,
  });
}

export function useCreateProject() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (body: CreateProjectRequest): Promise<ProjectSummary> =>
      unwrap(await api.api.projects.post(body), "Failed to launch"),
    onSuccess: async (project) => {
      // A poll that started before the launch would drop the new row.
      await queryClient.cancelQueries({ queryKey: queryKeys.projects.lists });
      queryClient.setQueriesData<ProjectSummary[]>(
        { queryKey: queryKeys.projects.lists },
        (list) =>
          list && [project, ...list.filter((item) => item.id !== project.id)],
      );
      queryClient.invalidateQueries({ queryKey: queryKeys.projects.lists });
    },
    onError: (error) => toast.error(error.message),
  });
}

export function useSendProjectMessage(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (body: ProjectMessageRequest) => {
      unwrap(
        await api.api.projects({ id }).messages.post(body),
        "Failed to send the message",
      );
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.projects.all });
      toast.success("Message sent");
    },
    onError: (error) => toast.error(error.message),
  });
}

/** `null` removes the limit. */
export function useSetProjectBudget(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (budgetUsd: number | null) => {
      unwrap(
        await api.api.projects({ id }).patch({ budgetUsd }),
        "Failed to change the budget",
      );
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.projects.all });
      toast.success("Budget saved");
    },
    onError: (error) => toast.error(error.message),
  });
}

export function useSetProjectChecks(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (checks: ProjectChecks) => {
      unwrap(
        await api.api.projects({ id }).patch({ checks }),
        "Failed to save the checks",
      );
    },
    onSuccess: () => {
      // An open brief takes the new checks too.
      queryClient.invalidateQueries({ queryKey: queryKeys.inbox.all });
      queryClient.invalidateQueries({ queryKey: queryKeys.projects.all });
      toast.success("Checks saved");
    },
    onError: (error) => toast.error(error.message),
  });
}

/** `null` removes it. A refused save is shown in the form. */
export function useSetProjectMission(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (mission: ProjectMission | null) => {
      unwrap(
        await api.api.projects({ id }).patch({ mission }),
        "Failed to save the settings",
      );
    },
    onSuccess: async (_, mission) => {
      await queryClient.invalidateQueries({
        queryKey: queryKeys.projects.all,
      });
      toast.success(mission ? "Saved" : "Removed");
    },
    onError: (error, mission) => {
      if (!mission) toast.error(error.message);
    },
  });
}

/** Its refusal is shown where it was asked. */
export function usePromoteProject(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async () => {
      unwrap(
        await api.api.projects({ id }).promote.post(),
        "Failed to add a coordinator",
      );
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.inbox.all });
      queryClient.invalidateQueries({ queryKey: queryKeys.projects.all });
      toast.success("It has a coordinator now");
    },
  });
}

export function useStopProject(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async () => {
      unwrap(
        await api.api.projects({ id }).stop.post(),
        "Failed to stop the project",
      );
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.projects.all });
      toast.success("Project stopped");
    },
    onError: (error) => toast.error(error.message),
  });
}

export function useDeleteProject(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async () => {
      unwrap(
        await api.api.projects({ id }).delete(),
        "Failed to delete the project",
      );
    },
    onSuccess: () => {
      queryClient.setQueriesData<ProjectSummary[]>(
        { queryKey: queryKeys.projects.lists },
        (list) => list?.filter((item) => item.id !== id),
      );
      queryClient.invalidateQueries({ queryKey: queryKeys.projects.lists });
      queryClient.invalidateQueries({ queryKey: queryKeys.inbox.all });
      queryClient.invalidateQueries({ queryKey: queryKeys.sandboxes.all });
      toast.success("Project deleted");
    },
    onError: (error) => toast.error(error.message),
  });
}
