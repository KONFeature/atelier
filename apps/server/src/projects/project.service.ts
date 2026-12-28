/** What people do with projects, and how projects read. Callers check access. */
import {
  type CreateProjectRequest,
  PROJECT_LIMITS,
  type ProjectDetail,
  type ProjectMessageRequest,
  type ProjectSummary,
  type UpdateProjectRequest,
} from "@atelier/spec";
import type { ProjectTasks, TaskSnapshot } from "../sessions/index.ts";
import {
  ConflictError,
  NotFoundError,
  ValidationError,
} from "../shared/errors.ts";
import { safeNanoid } from "../shared/lib/id.ts";
import type { Deliveries } from "./deliveries.ts";
import type { Hints } from "./hints.ts";
import type { InboxService } from "./inbox.service.ts";
import { decodeAttachments, sessionPrompt, titleOf } from "./launch.ts";
import {
  type Project,
  type ProjectStore,
  transaction,
} from "./project.store.ts";
import type { ProjectSandboxes } from "./sandboxes.ts";
import {
  assertCanWork,
  isBusy,
  isOverBudget,
  projectStatus,
  spent,
} from "./status.ts";
import type { Supervisor } from "./supervisor.ts";

const DETAIL_EVENTS = 200;

export interface ProjectServiceDeps {
  tasks: ProjectTasks;
  projects: ProjectStore;
  inbox: InboxService;
  deliveries: Deliveries;
  sandboxes: Pick<ProjectSandboxes, "find" | "state" | "destroy">;
  supervisor: Pick<Supervisor, "wake" | "exclusive">;
  hints: Hints;
  inOrg: (orgId: string, userId: string) => boolean;
  userName: (userId: string) => string;
}

export class ProjectService {
  constructor(private readonly deps: ProjectServiceDeps) {}

  // ── reads ────────────────────────────────────────────────────────────────

  get(id: string): Project | undefined {
    return this.deps.projects.get(id);
  }

  list(filter: { ownerId?: string }): Project[] {
    return this.deps.projects.list(filter);
  }

  ownsSandbox(sandboxId: string): boolean {
    return this.deps.projects.ownsSandbox(sandboxId);
  }

  /** Whether its sessions may start or continue a turn. */
  mayRun(id: string): boolean {
    const project = this.get(id);
    return (
      project?.lifecycle === "active" &&
      !isOverBudget(project, this.sessions(id))
    );
  }

  summary(project: Project): ProjectSummary {
    return this.summarize(project, this.sessions(project.id));
  }

  detail(project: Project): ProjectDetail {
    const { projects, inbox, userName } = this.deps;
    const sessions = this.sessions(project.id);
    return {
      ...this.summarize(project, sessions),
      prompt: project.prompt,
      brief: project.brief,
      plan: project.plan,
      sessions: sessions.map((s) => ({
        taskId: s.taskId,
        title: s.title,
        role: s.role ?? "solo",
        state: s.state,
        ...(s.branch && { branch: s.branch }),
        lastReply: s.lastReply,
        ...(s.lastError && { error: s.lastError }),
        queuedMessages: s.queuedMessages,
        costUsd: s.costUsd,
        lastActivityAt: s.lastActivityAt,
        createdAt: s.createdAt,
      })),
      items: inbox
        .open({ projectId: project.id })
        .map((item) => inbox.view(item)),
      events: projects.events(project.id, DETAIL_EVENTS).map((e) => ({
        seq: e.seq,
        kind: e.kind,
        actor: e.actor,
        ...(e.actor.kind === "user" && {
          actorName: userName(e.actor.userId),
        }),
        ...(e.taskId && { taskId: e.taskId }),
        data: e.data,
        at: e.at,
      })),
    };
  }

  private sessions(projectId: string): TaskSnapshot[] {
    return this.deps.tasks.snapshots({ projectId });
  }

  private summarize(
    project: Project,
    sessions: TaskSnapshot[],
  ): ProjectSummary {
    const openItems = this.deps.inbox.open({ projectId: project.id }).length;
    return {
      id: project.id,
      title: project.title,
      mode: project.mode,
      status: projectStatus(project, sessions, openItems),
      orgId: project.orgId,
      ownerId: project.ownerId,
      ownerName: this.deps.userName(project.ownerId),
      ...(project.repoUrl && { repoUrl: project.repoUrl }),
      ...(project.sandboxId && { sandboxId: project.sandboxId }),
      openItems,
      costUsd: spent(project, sessions),
      ...(project.budgetUsd !== null && { budgetUsd: project.budgetUsd }),
      ...(project.prUrl && { prUrl: project.prUrl }),
      ...(project.error && { error: project.error }),
      createdAt: project.createdAt,
      updatedAt: project.updatedAt,
    };
  }

  // ── writes ───────────────────────────────────────────────────────────────

  /** Stored at once; the supervisor does the rest. */
  launch(
    input: CreateProjectRequest,
    { ownerId, orgId }: { ownerId: string; orgId: string },
  ): Project {
    if (input.start === "plan") {
      throw new ConflictError("Planning first isn't available on this server");
    }
    if (!input.prompt.trim()) throw new ValidationError("The prompt is empty");
    if (input.branch && !input.repoUrl) {
      throw new ValidationError("A branch needs a repository");
    }
    const repoUrl = input.repoUrl?.trim() || null;
    if (repoUrl && /^https?:/i.test(repoUrl)) {
      const url = URL.parse(repoUrl);
      if (!url || url.username || url.password) {
        throw new ValidationError(
          "The repository must be a valid URL without a username or password",
        );
      }
    }
    const { projects, hints, supervisor } = this.deps;
    const id = `prj_${safeNanoid()}`;
    const now = new Date().toISOString();
    const project: Project = {
      id,
      orgId,
      ownerId,
      title: input.title?.trim() || titleOf(input.prompt, "Untitled project"),
      prompt: input.prompt,
      mode: "solo",
      lifecycle: "active",
      phase: null,
      sandboxId: null,
      repoUrl,
      baseBranch: input.branch?.trim() || null,
      branch: null,
      brief: "",
      plan: "",
      checks: null,
      approvedAt: null,
      budgetUsd: input.budgetUsd ?? null,
      coordinatorCostUsd: 0,
      mission: null,
      nextRunAt: null,
      coordinatorCursor: 0,
      prUrl: null,
      error: null,
      createdAt: now,
      updatedAt: now,
    };
    const attachments = decodeAttachments(id, input.attachments ?? []);
    const { length } = sessionPrompt(project.prompt, attachments);
    if (length > PROJECT_LIMITS.promptChars) {
      throw new ValidationError("The prompt is too long");
    }
    transaction(() => {
      projects.insert(project, attachments);
      projects.addEvent(id, {
        kind: "created",
        actor: { kind: "user", userId: ownerId },
        // Chosen now, so a restarted launch starts the same session.
        taskId: `tsk_${safeNanoid()}`,
      });
    });
    hints.emit("projects", project);
    void supervisor.wake(id);
    return project;
  }

  update(project: Project, patch: UpdateProjectRequest, userId: string): void {
    const { projects, hints } = this.deps;
    if (patch.checks !== undefined || patch.mission !== undefined) {
      throw new ConflictError("Checks and missions need a coordinated project");
    }
    const { title, budgetUsd } = patch;
    transaction(() => {
      projects.update(project.id, {
        ...(title !== undefined && { title }),
        ...(budgetUsd !== undefined && { budgetUsd }),
      });
      if (budgetUsd !== undefined) {
        projects.addEvent(project.id, {
          kind: "budget",
          actor: { kind: "user", userId },
          data: { budgetUsd },
        });
      }
    });
    hints.emit("projects", project);
  }

  message(
    project: Project,
    { text, taskId }: ProjectMessageRequest,
    userId: string,
  ): void {
    const { tasks, projects, deliveries, hints, inOrg } = this.deps;
    const target = tasks.snapshot(taskId ?? projects.soloTaskId(project.id));
    if (taskId && target?.projectId !== project.id) {
      throw new NotFoundError("Session", taskId);
    }
    assertCanWork(project, tasks, inOrg);
    if (!target) {
      throw new ConflictError(
        project.lifecycle === "stopped"
          ? "The project was stopped before its session started: launch it again"
          : "The session hasn't started yet: try again soon",
      );
    }
    const actor = { kind: "user" as const, userId };
    const id = `message:${safeNanoid()}`;
    transaction(() => {
      projects.addEvent(project.id, {
        kind: "message",
        actor,
        taskId: target.taskId,
        data: { text },
        key: id,
      });
      projects.update(project.id, { lifecycle: "active" });
    });
    hints.emit("projects", project);
    void deliveries.send({
      id,
      taskId: target.taskId,
      projectId: project.id,
      orgId: project.orgId,
      actor,
      text,
    });
  }

  async stop(project: Project, userId: string): Promise<void> {
    const { projects, tasks, hints } = this.deps;
    transaction(() => {
      if (!projects.update(project.id, { lifecycle: "stopped" }, ["active"]))
        return;
      projects.addEvent(project.id, {
        kind: "lifecycle",
        actor: { kind: "user", userId },
        data: { lifecycle: "stopped" },
      });
    });
    hints.emit("projects", project);
    await Promise.all(
      this.sessions(project.id)
        .filter(isBusy)
        .map((s) => tasks.cancelTurn(s.taskId)),
    );
  }

  /** Safe to call again after a failure half way. */
  async delete(project: Project, userId: string): Promise<void> {
    const { projects, tasks, sandboxes, supervisor, hints } = this.deps;
    // From now on no step starts anything.
    await this.stop(project, userId);
    await supervisor.exclusive(project.id, async () => {
      const current = projects.get(project.id);
      if (!current) return;
      const { ownerId } = current;
      // A crash may have kept the id of a created sandbox from being stored.
      const sandboxId = current.sandboxId ?? (await sandboxes.find(current));
      if (
        sandboxId &&
        sandboxes.state(ownerId, sandboxId).kind === "starting"
      ) {
        throw new ConflictError(
          "The sandbox is still starting: delete the project once it runs",
        );
      }
      for (const session of this.sessions(project.id)) {
        await tasks.forget(session.taskId);
      }
      if (sandboxId) await sandboxes.destroy(sandboxId, userId);
      transaction(() => projects.delete(project.id));
      hints.emit("projects", project);
    });
    // The supervisor forgets it.
    void supervisor.wake(project.id);
  }
}
