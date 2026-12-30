/** Wires the module from what api/ injects. */
import type { PushPayload } from "@atelier/spec";
import type { ProjectTasks } from "../sessions/index.ts";
import type { RunCoordinator } from "./coordinator/contract.ts";
import { Deliveries } from "./deliveries.ts";
import { Hints } from "./hints.ts";
import { InboxService } from "./inbox.service.ts";
import { InboxStore } from "./inbox.store.ts";
import type { Integration } from "./integration.ts";
import { ProjectService } from "./project.service.ts";
import { ProjectStore } from "./project.store.ts";
import type { PullRequests } from "./pull-requests.ts";
import type { ProjectSandboxes } from "./sandboxes.ts";
import { Supervisor } from "./supervisor.ts";

export interface ProjectsDeps {
  tasks: ProjectTasks;
  sandboxes: ProjectSandboxes;
  pullRequests: Pick<PullRequests, "find" | "read">;
  integration: Integration;
  /** Undefined without a model: there are no coordinated projects then. */
  coordinator?: RunCoordinator;
  /** Whether the user is still in the org ("" is no org). */
  inOrg: (orgId: string, userId: string) => boolean;
  userName: (userId: string) => string;
  notify: (userIds: string[], payload: PushPayload) => Promise<void>;
  now?: () => number;
}

export function createProjectsContainer(input: ProjectsDeps) {
  const deps = {
    ...input,
    projects: new ProjectStore(),
    inboxStore: new InboxStore(),
    hints: new Hints(),
  };
  const deliveries = new Deliveries({
    ...deps,
    inbox: deps.inboxStore,
    onRefused: (delivery, reason) => {
      inbox.undelivered(delivery, reason);
      supervisor.refused(delivery, reason);
    },
  });
  const inbox: InboxService = new InboxService({
    ...deps,
    inbox: deps.inboxStore,
    deliveries,
    wake: (id) => void supervisor.wake(id),
    isWorking: (id) => supervisor.coordinated.isWorking(id),
    isComing: (project) => supervisor.coordinated.isComing(project),
    isDeciding: (project) => supervisor.coordinated.isDeciding(project),
    isOutOfRuns: (project) => supervisor.coordinated.isOutOfRuns(project),
  });
  const supervisor: Supervisor = new Supervisor({ ...deps, inbox, deliveries });
  const projects = new ProjectService({
    ...deps,
    inbox,
    deliveries,
    supervisor,
  });
  return { projects, inbox, supervisor, hints: deps.hints };
}

export type ProjectsContainer = ReturnType<typeof createProjectsContainer>;
