/** What is computed from a project's sessions rather than stored. */
import type { ProjectStatus } from "@atelier/spec";
import type {
  ProjectTasks,
  TaskSnapshot,
  TaskState,
} from "../sessions/index.ts";
import { ConflictError } from "../shared/errors.ts";
import type { Project } from "./project.store.ts";

const BUSY: TaskState[] = ["opening", "recovering", "running", "blocked"];

/** A turn is in flight. */
export function isBusy(task: Pick<TaskSnapshot, "state">): boolean {
  return BUSY.includes(task.state);
}

/** Dollars spent so far; null when no session reported any. */
export function spent(
  project: Pick<Project, "coordinatorCostUsd">,
  sessions: Pick<TaskSnapshot, "costUsd">[],
): number | null {
  const known = sessions.flatMap((s) => s.costUsd ?? []);
  if (known.length === 0 && project.coordinatorCostUsd === 0) return null;
  return known.reduce((sum, cost) => sum + cost, project.coordinatorCostUsd);
}

export function isOverBudget(
  project: Pick<Project, "budgetUsd" | "coordinatorCostUsd">,
  sessions: Pick<TaskSnapshot, "costUsd">[],
): boolean {
  return (
    project.budgetUsd !== null &&
    (spent(project, sessions) ?? 0) >= project.budgetUsd
  );
}

/** Throws unless a session of the project may start another turn. */
export function assertCanWork(
  project: Project,
  tasks: Pick<ProjectTasks, "snapshots">,
  inOrg: (orgId: string, userId: string) => boolean,
): void {
  if (project.lifecycle === "failed") {
    throw new ConflictError(project.error ?? "This project failed");
  }
  if (!inOrg(project.orgId, project.ownerId)) {
    throw new ConflictError(
      "The project's owner is no longer in the organization",
    );
  }
  if (isOverBudget(project, tasks.snapshots({ projectId: project.id }))) {
    throw new ConflictError("The budget is spent: raise it to continue");
  }
}

export function projectStatus(
  project: Project,
  sessions: Pick<TaskSnapshot, "state">[],
  openItems: number,
  /** The coordinator runs, or code merges or checks. */
  working = false,
  /** A mission's next round has a time. */
  scheduled = false,
): ProjectStatus {
  if (project.lifecycle !== "active") return project.lifecycle;
  if (sessions.length === 0) return "starting";
  if (working || sessions.some((s) => isBusy(s) && s.state !== "blocked")) {
    return "running";
  }
  return openItems > 0 || sessions.some((s) => s.state === "blocked")
    ? "waiting"
    : scheduled
      ? "scheduled"
      : "idle";
}
