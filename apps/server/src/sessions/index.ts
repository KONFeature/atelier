/**
 * The sessions module's public interface. BOUNDARY RULE (docs/archive/design.md §3.1):
 * sessions/ talks to sandboxes only through the runtime API (attach + files),
 * never a private channel — and must not import control/.
 */

export { AgentDispatch } from "./acp/agent-dispatch.ts";
export type {
  Delivery,
  Interruption,
  MessageInput,
  ProjectTasks,
  StartTaskInput,
  TaskFilter,
  TaskQuestion,
  TaskSnapshot,
  TaskState,
} from "./project-tasks.ts";
export { RESTART_KEY, RESTART_WAIT_MS } from "./project-tasks.ts";
export { SessionService } from "./session.service.ts";
export { AgentTaskService, wrapCoordinator } from "./task.service.ts";
export { DrizzleTaskStore } from "./task.store.ts";
export { listedFields } from "./task-questions.ts";
export { TerminalService } from "./terminal.service.ts";
