/**
 * A turn the sandbox or its agent process restarted under is Atelier's to
 * repair, once the sandbox is back: a session with a coordinator is its
 * coordinator's to tell, another is told to go on. No person hears of it.
 */
import {
  type ProjectTasks,
  RESTART_KEY,
  RESTART_WAIT_MS,
  type TaskSnapshot,
} from "../sessions/index.ts";
import type { Deliveries } from "./deliveries.ts";
import { commandList } from "./items.ts";
import type { Project, ProjectStore } from "./project.store.ts";
import type { ProjectSandboxes } from "./sandboxes.ts";
import { isOverBudget } from "./status.ts";

/** In a row; the next one goes the usual way of a failure. */
export const MAX_RESTARTS = 2;
/** As much of the project's request as surely fits in one prompt. */
const MAX_REQUEST_CHARS = 100_000;

/** The session is to be told to go on, or a person's message will. */
export function isResuming(
  { tasks, inOrg, now = Date.now }: ResumeDeps,
  project: Project,
  task: TaskSnapshot,
): boolean {
  const cut = task.interrupted;
  return (
    cut !== undefined &&
    cut.restarts <= MAX_RESTARTS &&
    !task.held &&
    now() - Date.parse(cut.at) < RESTART_WAIT_MS &&
    project.lifecycle === "active" &&
    inOrg(project.orgId, task.ownerId) &&
    !isOverBudget(project, tasks.snapshots({ projectId: project.id }))
  );
}

interface ResumeDeps {
  tasks: ProjectTasks;
  inOrg: (orgId: string, userId: string) => boolean;
  now?: () => number;
}

/** The key of the event that ends a turn: one per turn. */
export const endedKey = ({ taskId, turnCount }: TaskSnapshot) =>
  `ended:${taskId}:${turnCount}`;

/** Being repaired, and not yet told as ended: it hasn't failed. */
export function isRecovering(
  deps: ResumeDeps & { projects: ProjectStore },
  project: Project,
  task: TaskSnapshot | undefined,
): boolean {
  return (
    task !== undefined &&
    isResuming(deps, project, task) &&
    !deps.projects.hasEvent(endedKey(task))
  );
}

/** Without a coordinator, once per interrupted turn: its event is what `restore`
 * sends again. */
export function resume(
  deps: ResumeDeps & {
    projects: ProjectStore;
    deliveries: Deliveries;
    sandboxes: Pick<ProjectSandboxes, "memoryMb">;
  },
  project: Project,
  task: TaskSnapshot,
): void {
  const { taskId, interrupted, turnCount, sandboxId } = task;
  if (!interrupted?.restarts || !isResuming(deps, project, task)) return;
  const id = `${RESTART_KEY}${taskId}:${turnCount}`;
  const actor = { kind: "supervisor" } as const;
  const memoryMb = deps.sandboxes.memoryMb(sandboxId);
  const { restarts, command } = interrupted;
  // Cut in its first turn, the agent may have kept no conversation.
  const request = turnCount === 1 ? project.prompt : undefined;
  const text = restartMessage(restarts, command, memoryMb, request);
  const isNew = deps.projects.addEvent(project.id, {
    kind: "message",
    actor,
    taskId,
    data: { text, restart: true },
    key: id,
  });
  if (!isNew) return;
  const { id: projectId, orgId } = project;
  void deps.deliveries.send({ id, taskId, projectId, orgId, actor, text });
}

/** With a coordinator, once per interrupted turn and only once its
 * agent runs again: the end of the turn wakes the coordinator. */
export async function reportRestart(
  deps: ResumeDeps & {
    projects: ProjectStore;
    sandboxes: Pick<ProjectSandboxes, "agentRuns" | "memoryMb">;
  },
  projectId: string,
  taskId: string,
  /** For a quick task, which wakes its coordinator: what its work holds. */
  workOf?: (project: Project, task: TaskSnapshot) => Promise<unknown>,
): Promise<void> {
  /** As things stand now: the question to the sandbox takes a while. */
  const due = () => {
    const project = deps.projects.get(projectId);
    const task = deps.tasks.snapshot(taskId);
    return project &&
      task?.interrupted?.restarts &&
      isRecovering(deps, project, task)
      ? { task, cut: task.interrupted }
      : undefined;
  };
  const before = due();
  if (!before || !(await deps.sandboxes.agentRuns(before.task.sandboxId))) {
    return;
  }
  const project = deps.projects.get(projectId);
  const work = project && (await workOf?.(project, before.task));
  const now = due();
  if (!now) return;
  const { task, cut } = now;
  const memoryMb = deps.sandboxes.memoryMb(task.sandboxId);
  deps.projects.addEvent(projectId, {
    kind: "session_ended",
    actor: { kind: "agent", taskId },
    taskId,
    data: {
      state: task.state,
      costUsd: task.costUsd,
      ...(workOf && { wake: true, work }),
      facts:
        `${restartFacts(cut.restarts, memoryMb)} Message the session and it ` +
        `goes on in the same conversation. ${ADVICE}`,
      ...(cut.command && { cutCommand: cut.command }),
    },
    key: endedKey(task),
  });
}

const ADVICE =
  "The same command shouldn't run the same way again, but in smaller parts " +
  "or with less in parallel; look at the state of the files first.";

function restartFacts(restarts: number, memoryMb?: number): string {
  const size = memoryMb ? ` (it has ${+(memoryMb / 1024).toFixed(1)} GB)` : "";
  return (
    `The sandbox restarted during the last turn (${restarts} in a row), which ` +
    "cut it short. Files in the home folder are kept; running processes and " +
    `/tmp are gone. It may have used too much memory for the sandbox${size}.`
  );
}

function restartMessage(
  restarts: number,
  command?: string,
  memoryMb?: number,
  request?: string,
): string {
  return [
    restartFacts(restarts, memoryMb),
    ...(command
      ? [`This command was running:\n\n${commandList([command])}`]
      : []),
    `${ADVICE} Then go on.`,
    ...(request
      ? [`Your task was:\n\n${request.slice(0, MAX_REQUEST_CHARS)}`]
      : []),
  ].join("\n\n");
}

/** Why a session failed, in plain words once it restarted too often. */
export function failureText(task: TaskSnapshot): string | undefined {
  const cut = task.interrupted;
  if (!cut || cut.restarts <= MAX_RESTARTS) return task.lastError;
  const what = `The sandbox restarted ${cut.restarts} times while the agent worked.`;
  return [
    cut.command
      ? `${what} It was running:\n\n${commandList([cut.command])}`
      : what,
    ...(task.lastError ? [task.lastError] : []),
  ].join("\n\n");
}
