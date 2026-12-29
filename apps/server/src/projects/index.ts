/** The projects module's public interface: projects, the inbox, the
 * supervisor, push and pull requests. Sandboxes, access and encryption are
 * injected by api/. */
export {
  createProjectsContainer,
  type ProjectsContainer,
} from "./container.ts";
export { createCoordinator } from "./coordinator/index.ts";
export type { Hint } from "./hints.ts";
export type { InboxItem } from "./inbox.store.ts";
export { ProjectIntegration } from "./integration.ts";
export type { Project } from "./project.store.ts";
export { PullRequests } from "./pull-requests.ts";
export { PushService } from "./push/push.service.ts";
export type { ProjectSandboxes, ProjectSandboxState } from "./sandboxes.ts";
