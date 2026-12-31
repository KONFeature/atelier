import { useQuery } from "@tanstack/react-query";
import { projectCapabilitiesQuery } from "@/api/queries/projects";

/** The domain sandbox pages live under, undefined until known. */
export function useSandboxDomain(): string | undefined {
  return useQuery(projectCapabilitiesQuery()).data?.sandboxDomain;
}
