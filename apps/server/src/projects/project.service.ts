/** What people do with projects, and how projects read. Callers check access. */
import {
  type CreateProjectRequest,
  type InboxKind,
  PROJECT_LIMITS,
  type ProjectDetail,
  type ProjectMessageRequest,
  type ProjectMission,
  type ProjectPhase,
  type ProjectSessionView,
  type ProjectSummary,
  type UpdateProjectRequest,
} from "@atelier/spec";
import type {
  ProjectTasks,
  TaskSnapshot,
  TaskState,
} from "../sessions/index.ts";
import {
  ConflictError,
  NotFoundError,
  ValidationError,
} from "../shared/errors.ts";
import { safeNanoid } from "../shared/lib/id.ts";
import { createChildLogger } from "../shared/lib/logger.ts";
import type { RunCoordinator } from "./coordinator/contract.ts";
import type { Deliveries } from "./deliveries.ts";
import type { Hints } from "./hints.ts";
import { type InboxService, turnItemId } from "./inbox.service.ts";
import type { InboxItem, InboxStore } from "./inbox.store.ts";
import { branchName, type Integration } from "./integration.ts";
import { briefItem, isBrief, openReview } from "./items.ts";
import { decodeAttachments, sessionPrompt, titleOf } from "./launch.ts";
import {
  assertMission,
  assertOpen,
  measureKey,
  missionKey,
  readMission,
  roundKey,
  storeMission,
} from "./missions.ts";
import {
  type Project,
  type ProjectStore,
  transaction,
} from "./project.store.ts";
import { firstExplorePrompt } from "./prompts.ts";
import { readQuestions } from "./questions-block.ts";
import { resolveChecks } from "./repos.ts";
import { isRecovering } from "./restarts.ts";
import {
  awaitsApproval,
  baseEvent,
  checksOf,
  isGivenUp,
  type ProjectSession,
  pullsOf,
  readRoster,
  repoName,
  storeStop,
} from "./roster.ts";
import type { ProjectSandboxes } from "./sandboxes.ts";
import {
  assertCanWork,
  isBusy,
  isOverBudget,
  projectStatus,
  spent,
} from "./status.ts";
import type { Supervisor } from "./supervisor.ts";

const log = createChildLogger("projects");

const DETAIL_EVENTS = 200;

/** Most pressing first. */
const NEEDS: InboxKind[] = ["failure", "question", "review", "result"];

function needsOf(items: InboxItem[]) {
  // Without checks to approve, a review is the coordinator asking something.
  const kinds = items.map((i) =>
    i.kind === "review" && !isBrief(i) ? "question" : i.kind,
  );
  const needs = NEEDS.find((kind) => kinds.includes(kind));
  return needs && { needs };
}

export interface ProjectServiceDeps {
  tasks: ProjectTasks;
  projects: ProjectStore;
  inbox: InboxService;
  inboxStore: InboxStore;
  deliveries: Deliveries;
  sandboxes: Pick<ProjectSandboxes, "find" | "state" | "prepare" | "destroy">;
  supervisor: Pick<Supervisor, "wake" | "exclusive" | "coordinated">;
  integration: Pick<Integration, "adoptCheckout" | "checkoutHead">;
  coordinator?: RunCoordinator;
  hints: Hints;
  inOrg: (orgId: string, userId: string) => boolean;
  userName: (userId: string) => string;
  now?: () => number;
}

export class ProjectService {
  constructor(private readonly deps: ProjectServiceDeps) {}

  /** Whether projects can have a coordinator here. */
  get canCoordinate(): boolean {
    return this.deps.coordinator !== undefined;
  }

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
    const { rounds, overAt } = readMission(project.id, projects);
    return {
      ...this.summarize(project, sessions),
      prompt: project.prompt,
      brief: project.brief,
      plan: project.plan,
      ...(project.checks && { checks: checksOf(project) }),
      ...(project.approvedAt && { approvedAt: project.approvedAt }),
      ...(project.mission && {
        mission: JSON.parse(project.mission) as ProjectMission,
      }),
      ...(project.nextRunAt &&
        project.lifecycle === "active" && { nextRunAt: project.nextRunAt }),
      ...((project.mission || rounds.length > 0) && { rounds }),
      ...(overAt !== undefined && { missionOver: true }),
      ...(project.branch && { branch: project.branch }),
      ...(project.baseBranch && { baseBranch: project.baseBranch }),
      ...(this.offersPullRequest(project, sessions) && {
        offerPullRequest: true as const,
      }),
      sessions:
        project.mode === "coordinated"
          ? readRoster(project, this.deps).sessions.map((s) =>
              this.sessionView(project, s),
            )
          : sessions.map((s) => ({
              taskId: s.taskId,
              title: s.title,
              role: s.role ?? "solo",
              state: this.stateShown(project, s.state, s),
              ...(s.branch && { branch: s.branch }),
              // Its questions are in the inbox item, not to be read as raw JSON.
              lastReply: readQuestions(s.lastReply)?.body ?? s.lastReply,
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

  private sessionView(
    project: Project,
    session: ProjectSession,
  ): ProjectSessionView {
    const { task, taskId, title, role, state, error, branch, createdAt } =
      session;
    const { repo } = session;
    const integration = this.deps.supervisor.coordinated.integrationOf(
      project.id,
      session,
    );
    return {
      taskId,
      title,
      role,
      state: this.stateShown(project, state, task),
      ...(branch && { branch }),
      ...(repo && { repoUrl: repo }),
      ...(integration && { integration }),
      ...(isGivenUp(session) && { givenUp: true }),
      // No item holds a promoted session's questions, so they stay readable.
      lastReply: task?.lastReply ?? "",
      ...(error && { error }),
      queuedMessages: task?.queuedMessages ?? 0,
      costUsd: task?.costUsd ?? null,
      lastActivityAt: task?.lastActivityAt ?? createdAt,
      createdAt,
    };
  }

  /** A person said "Done" to a result whose work has no pull request. An open
   * item offers it itself, and an answered one has a turn on its way. */
  private offersPullRequest(
    project: Project,
    sessions: TaskSnapshot[],
  ): boolean {
    const [session] = sessions;
    if (
      project.mode !== "solo" ||
      project.lifecycle !== "active" ||
      session?.state !== "idle" ||
      session.queuedMessages > 0 ||
      pullsOf(project).length > 0 ||
      isOverBudget(project, sessions)
    ) {
      return false;
    }
    const { inbox } = this.deps;
    const item = inbox.get(turnItemId(session, "result"));
    return (
      item?.status === "dismissed" &&
      !!item.details.offerPullRequest &&
      !inbox.open({ projectId: project.id }).some((i) => i.kind === "question")
    );
  }

  /** A session being repaired hasn't failed: the person isn't told it did. */
  private stateShown(
    project: Project,
    state: TaskState,
    task: TaskSnapshot | undefined,
  ): TaskState {
    return isRecovering(this.deps, project, task) ? "recovering" : state;
  }

  private sessions(projectId: string): TaskSnapshot[] {
    return this.deps.tasks.snapshots({ projectId });
  }

  private summarize(
    project: Project,
    sessions: TaskSnapshot[],
  ): ProjectSummary {
    const items = this.deps.inbox.open({ projectId: project.id });
    const openItems = items.length;
    const scheduled = project.nextRunAt !== null;
    const coordinated = project.mode === "coordinated";
    const { supervisor } = this.deps;
    const over = isOverBudget(project, sessions);
    const { others } = checksOf(project);
    const pullRequests = pullsOf(project);
    return {
      id: project.id,
      title: project.title,
      mode: project.mode,
      status: coordinated
        ? projectStatus(
            project,
            sessions.length > 0
              ? readRoster(project, this.deps)
                  .sessions.filter(
                    // One that waits for a person isn't at work.
                    (s) => !(s.pending && (over || awaitsApproval(project, s))),
                  )
                  .map((s) => ({
                    state: this.stateShown(project, s.state, s.task),
                  }))
              : [],
            // The result of a round holds back no other.
            scheduled
              ? items.filter((i) => i.kind !== "result").length
              : openItems,
            supervisor.coordinated.isWorking(project.id),
            scheduled,
          )
        : projectStatus(
            project,
            sessions.map((s) => ({
              state: this.stateShown(project, s.state, s),
            })),
            openItems,
            supervisor.coordinated.isComing(project),
          ),
      ...(project.phase && { phase: project.phase as ProjectPhase }),
      orgId: project.orgId,
      ownerId: project.ownerId,
      ownerName: this.deps.userName(project.ownerId),
      ...(project.repoUrl && { repoUrl: project.repoUrl }),
      ...(others && { otherRepos: others.length }),
      ...(project.sandboxId && { sandboxId: project.sandboxId }),
      openItems,
      ...needsOf(items),
      costUsd: spent(project, sessions),
      ...(project.budgetUsd !== null && { budgetUsd: project.budgetUsd }),
      ...(pullRequests.length > 0 && { pullRequests }),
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
    const plan = input.start === "plan";
    if (plan && !this.canCoordinate) {
      throw new ConflictError("Planning first isn't available on this server");
    }
    if (!input.prompt.trim()) throw new ValidationError("The prompt is empty");
    if (input.branch && !input.repoUrl) {
      throw new ValidationError("A branch needs a repository");
    }
    const repoUrl = input.repoUrl?.trim() || null;
    if (plan && !repoUrl) {
      throw new ValidationError("Planning first needs a repository");
    }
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
      mode: plan ? "coordinated" : "solo",
      lifecycle: "active",
      phase: plan ? "explore" : null,
      sandboxId: null,
      repoUrl,
      baseBranch: input.branch?.trim() || null,
      branch: null,
      startCommit: null,
      brief: "",
      plan: "",
      checks: null,
      approvedAt: null,
      budgetUsd: input.budgetUsd ?? null,
      coordinatorCostUsd: 0,
      mission: null,
      nextRunAt: null,
      coordinatorCursor: 0,
      pullRequests: null,
      error: null,
      createdAt: now,
      updatedAt: now,
    };
    const attachments = decodeAttachments(id, input.attachments ?? []);
    const { length } = sessionPrompt(
      plan ? firstExplorePrompt(project.prompt) : project.prompt,
      attachments,
      plan,
    );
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
    const { projects, hints, inbox, inboxStore, supervisor } = this.deps;
    const { title, budgetUsd, mission } = patch;
    const coordinated = project.mode === "coordinated";
    if (!coordinated && (patch.checks || mission !== undefined)) {
      throw new ConflictError("Checks and missions need a coordinated project");
    }
    const checks =
      patch.checks &&
      resolveChecks(project, readRoster(project, this.deps), patch.checks);
    if (mission) {
      if (!this.canCoordinate) {
        throw new ConflictError("This server has no coordinator model");
      }
      assertMission(project, mission);
    }
    const changesMission =
      mission !== undefined && (mission !== null || project.mission !== null);
    const { review, closed } = transaction(() => {
      projects.update(project.id, {
        ...(title !== undefined && { title }),
        ...(budgetUsd !== undefined && { budgetUsd }),
        ...(checks !== undefined && { checks: JSON.stringify(checks) }),
      });
      if (budgetUsd !== undefined) {
        projects.addEvent(project.id, {
          kind: "budget",
          actor: { kind: "user", userId },
          data: { budgetUsd },
        });
      }
      if (changesMission) storeMission(projects, project.id, mission, userId);
      const closed = changesMission
        ? inbox.closeOpen(
            { projectId: project.id },
            ({ dedupeKey }) =>
              dedupeKey === measureKey(project.id) ||
              dedupeKey === roundKey(project.id) ||
              (mission !== null && dedupeKey === missionKey(project.id)),
          )
        : [];
      if (checks === undefined) return { closed };
      projects.addEvent(project.id, {
        kind: "decision",
        actor: { kind: "user", userId },
        data: { title: "Changed the checks", checks },
      });
      // Else approving the brief would bring the coordinator's checks back.
      const open = openReview(inboxStore, project.id);
      if (!open || !isBrief(open)) return { closed };
      const roster = readRoster(project, this.deps);
      const item = briefItem(project, open.id, checks, roster);
      return {
        closed,
        review: inboxStore.put(item) === "unchanged" ? undefined : item,
      };
    });
    for (const item of closed) inbox.changed(item);
    if (review) inbox.changed(review);
    hints.emit("projects", project);
    if (coordinated) void supervisor.wake(project.id);
  }

  /** Give a solo project a coordinator, from what its session committed. */
  async promote(project: Project, userId: string): Promise<void> {
    const { projects, tasks, inbox, inOrg, supervisor, hints } = this.deps;
    const { sandboxes, integration } = this.deps;
    if (!this.canCoordinate) {
      throw new ConflictError("This server has no coordinator model");
    }
    const { id } = project;
    const closed = await supervisor.exclusive(id, async () => {
      const idle = () => {
        const current = projects.get(id);
        if (!current) throw new NotFoundError("Project", id);
        if (current.mode !== "solo") {
          throw new ConflictError("This project has a coordinator already");
        }
        if (!current.repoUrl) {
          throw new ConflictError("A coordinator needs a repository");
        }
        assertCanWork(current, tasks, inOrg);
        const task = tasks.snapshot(projects.soloTaskId(id));
        if (task?.state !== "idle" || task.queuedMessages > 0) {
          throw new ConflictError("Wait until the session has ended its turn");
        }
        return task;
      };
      const { sandboxId, cwd, turnCount } = idle();
      await sandboxes.prepare(sandboxId, []);
      const repo = { sandboxId, projectId: id, repoDir: cwd };
      const result = await integration.adoptCheckout(repo);
      if (result.outcome === "dirty") {
        throw new ConflictError(
          `Commit or drop the changes in ${result.files.join(", ")} first`,
        );
      }
      if (result.outcome === "environment") {
        throw new ConflictError(`${result.step}: ${result.detail}`);
      }
      const left = await this.leftBehind(project, sandboxId);
      if (idle().turnCount !== turnCount) {
        throw new ConflictError("The session went on meanwhile: try again");
      }
      return transaction(() => {
        projects.update(id, {
          mode: "coordinated",
          lifecycle: "active",
          phase: "explore",
          branch: branchName(id, "main"),
          // One opened from the session's own branch ends nothing any more.
          pullRequests: null,
        });
        projects.addEvent(id, baseEvent(id, result.head, { adopted: true }));
        projects.addEvent(id, {
          kind: "lifecycle",
          actor: { kind: "user", userId },
          data: {
            mode: "coordinated",
            text: [
              "Gave it a coordinator",
              ...(left.length > 0
                ? [
                    `The first session changed ${left.join(", ")} as well: that work stays in its checkout there, outside the project`,
                  ]
                : []),
            ].join(". "),
          },
        });
        // A question still waits in its session; a report's turn is over.
        return inbox.closeOpen({ projectId: id }, (item) => !item.questionId);
      });
    });
    for (const item of closed) inbox.changed(item);
    // A run that began while it was a quick task has nothing to say now.
    supervisor.coordinated.abort(id);
    hints.emit("projects", project);
    void supervisor.wake(id);
  }

  /** The other repos that aren't as they were at launch, by name. */
  private async leftBehind(
    project: Project,
    sandboxId: string,
  ): Promise<string[]> {
    const roster = readRoster(project, this.deps);
    const changed = roster.checkouts.map(async ({ url, dir, head }) => {
      const repo = { sandboxId, projectId: project.id, repoDir: dir };
      const now = await this.deps.integration.checkoutHead(repo);
      const same = now.outcome === "ready" && now.head === head && !now.dirty;
      return same ? [] : [repoName(project, roster, url)];
    });
    return (await Promise.all(changed)).flat();
  }

  message(
    project: Project,
    { text, taskId }: ProjectMessageRequest,
    userId: string,
  ): void {
    const { tasks, projects, deliveries, hints, inOrg } = this.deps;
    if (project.mode === "coordinated" && !taskId) {
      this.tellCoordinator(project, text, userId);
      return;
    }
    const target = tasks.snapshot(taskId ?? projects.soloTaskId(project.id));
    if (taskId && target?.projectId !== project.id) {
      throw new NotFoundError("Session", taskId);
    }
    assertCanWork(project, tasks, inOrg);
    if (taskId) assertOpen(project, taskId, this.deps);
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

  private tellCoordinator(
    project: Project,
    text: string,
    userId: string,
  ): void {
    const { tasks, projects, hints, inOrg, supervisor } = this.deps;
    if (!this.canCoordinate) {
      throw new ConflictError("This server has no coordinator model");
    }
    assertCanWork(project, tasks, inOrg);
    transaction(() => {
      projects.addEvent(project.id, {
        kind: "message",
        actor: { kind: "user", userId },
        data: { text },
      });
      projects.update(project.id, { lifecycle: "active" });
    });
    hints.emit("projects", project);
    void supervisor.wake(project.id);
  }

  /** Someone pauses its sandbox while it works: the coordinator would wake it
   * again, so the project stops. */
  sandboxPaused(sandboxId: string, userId?: string): void {
    const project = this.deps.projects
      .list({ lifecycle: "active" })
      .find(
        (p) =>
          p.sandboxId === sandboxId &&
          (p.mode === "coordinated" || this.canCoordinate),
      );
    if (!project || this.summary(project).status !== "running") return;
    this.stop(project, userId ?? project.ownerId).catch((err) =>
      log.warn({ projectId: project.id, err }, "Stop on pause failed"),
    );
  }

  async stop(project: Project, userId: string): Promise<void> {
    const { tasks, hints, supervisor } = this.deps;
    transaction(() => storeStop(project, userId, this.deps));
    supervisor.coordinated.abort(project.id);
    hints.emit("projects", project);
    // A word to the coordinator starts the project again, not its sessions.
    const coordinated = project.mode === "coordinated";
    await Promise.all(
      this.sessions(project.id)
        .filter((s) => coordinated || isBusy(s))
        .map((s) =>
          tasks.cancelTurn(s.taskId, coordinated ? "hold" : undefined),
        ),
    );
    // No tick steps a stopped project: a report held back shows now.
    void supervisor.wake(project.id);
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
