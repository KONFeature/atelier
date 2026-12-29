/**
 * Moves every project forward from what is stored: creates its sandbox, starts
 * its session, watches its budget and its pull request, and keeps the inbox in
 * step. Runs when a session changes and every 10 s. Each step can be repeated:
 * outside effects are found again by name (the sandbox) or by id (the session).
 */
import type { ProjectTasks, TaskSnapshot } from "../sessions/index.ts";
import { SandboxError } from "../shared/errors.ts";
import { createChildLogger } from "../shared/lib/logger.ts";
import {
  type CoordinatedDeps,
  CoordinatedProjects,
  stalledKey,
} from "./coordinated.ts";
import type { Deliveries } from "./deliveries.ts";
import type { Hints } from "./hints.ts";
import { type InboxService, turnItemId } from "./inbox.service.ts";
import type { InboxStore, NewItem } from "./inbox.store.ts";
import { resultKey } from "./items.ts";
import { KeyedRunner } from "./keyed-runner.ts";
import { attachmentPath, sessionPrompt } from "./launch.ts";
import { goesOn, readMission } from "./missions.ts";
import {
  type Project,
  type ProjectStore,
  transaction,
} from "./project.store.ts";
import { firstExplorePrompt } from "./prompts.ts";
import type { PullRequests } from "./pull-requests.ts";
import type { ProjectSandboxes } from "./sandboxes.ts";
import { isBusy, isOverBudget, spent } from "./status.ts";

const log = createChildLogger("supervisor");

const TICK_MS = 10_000;
/** How long a launch step may keep failing before the project does. */
const LAUNCH_RETRY_MS = 2 * 60_000;
const PULL_REQUEST_POLL_MS = 2 * 60_000;
/** At start, sessions outside projects that changed this recently may have
 * ended without an item. */
const CATCH_UP_MS = 60 * 60_000;

const SUPERVISOR = { kind: "supervisor" } as const;

export interface SupervisorDeps {
  tasks: ProjectTasks;
  projects: ProjectStore;
  inboxStore: InboxStore;
  inbox: InboxService;
  deliveries: Deliveries;
  sandboxes: ProjectSandboxes;
  pullRequests: Pick<PullRequests, "find" | "read">;
  hints: Hints;
  inOrg: (orgId: string, userId: string) => boolean;
  now?: () => number;
}

/** The work a pull request is followed for. */
interface PullRequestSource {
  taskId?: string;
  sandboxId: string;
  cwd: string;
  branch?: string;
  /** Looked for again when it changes: a command keeps the sandbox awake. */
  mark: string;
  /** What it still has to hear; undefined while it works or once it went on. */
  waiting: () => number | undefined;
}

export class Supervisor {
  readonly coordinated: CoordinatedProjects;
  private readonly runner = new KeyedRunner();
  private readonly now: () => number;
  /** When a project's launch began to fail. */
  private readonly failingSince = new Map<string, number>();
  /** The last pull request read, and what it was last looked for after. */
  private readonly polled = new Map<string, { at: number; mark: string }>();
  /** The session state last announced, so a stream of updates isn't. */
  private readonly announced = new Map<string, string>();

  constructor(private readonly deps: CoordinatedDeps) {
    this.now = deps.now ?? Date.now;
    this.coordinated = new CoordinatedProjects(deps, this);
  }

  /** Call once, when the sandboxes are reconciled. */
  start(): void {
    const { tasks, deliveries } = this.deps;
    tasks.onChange((taskId) => this.taskChanged(taskId));
    deliveries.restore();
    const recent = new Date(this.now() - CATCH_UP_MS).toISOString();
    for (const task of tasks.snapshots({})) {
      if (!task.projectId && task.lastActivityAt > recent) {
        this.taskChanged(task.taskId);
      }
    }
    void tasks
      .recover()
      .catch((err) => log.error({ err }, "Session recovery failed"))
      .then(() => this.tick());
    setInterval(() => void this.tick(), TICK_MS).unref();
  }

  /** One pass over everything unfinished. Never rejects. */
  async tick(): Promise<void> {
    const { tasks, projects, inboxStore, deliveries } = this.deps;
    try {
      void tasks.drain().catch((err) => log.warn({ err }, "Drain failed"));
      deliveries.retry();
      const taskIds = new Set(
        inboxStore.open().flatMap((i) => (i.projectId ? [] : (i.taskId ?? []))),
      );
      const projectIds = new Set([
        ...projects.list({ lifecycle: "active" }).map((p) => p.id),
        // A stopped one whose cancel didn't take.
        ...tasks.snapshots({}).flatMap((t) => (isBusy(t) && t.projectId) || []),
      ]);
      await Promise.all([
        ...[...projectIds].map((id) => this.wake(id)),
        ...[...taskIds].map((id) => this.wakeTask(id)),
      ]);
    } catch (err) {
      log.error({ err }, "Supervisor pass failed");
    }
  }

  /** Step a project now. Never rejects. */
  wake(projectId: string): Promise<void> {
    return this.runner
      .coalesce(projectId, () => this.stepProject(projectId))
      .catch((err) => log.error({ projectId, err }, "Project step failed"));
  }

  /** Run `fn` while no step of the project does. */
  exclusive<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
    return this.runner.exclusive(projectId, fn);
  }

  /** Resolves once every step, delivery, merge and run under way is done. */
  async settled(): Promise<void> {
    do {
      await this.deps.deliveries.settled();
      await this.runner.settled();
      await this.coordinated.settled();
      // What just ended may have started a step or a delivery.
    } while (this.runner.isBusy || this.deps.deliveries.isBusy);
  }

  private taskChanged(taskId: string): void {
    const projectId = this.deps.tasks.snapshot(taskId)?.projectId;
    void (projectId ? this.wake(projectId) : this.wakeTask(taskId));
  }

  /** A session outside any project: only its items follow it. */
  private wakeTask(taskId: string): Promise<void> {
    return this.runner
      .coalesce(taskId, async () => {
        const task = this.deps.tasks.snapshot(taskId);
        if (task) this.deps.inbox.sync(task);
        else this.deps.inbox.resolve({ taskId });
      })
      .catch((err) => log.error({ taskId, err }, "Session step failed"));
  }

  private async stepProject(projectId: string): Promise<void> {
    const { projects, tasks, sandboxes, inbox } = this.deps;
    const project = projects.get(projectId);
    if (!project) {
      this.failingSince.delete(projectId);
      this.polled.delete(projectId);
      this.announced.delete(projectId);
      return;
    }
    if (project.mode === "coordinated") return this.coordinated.step(project);
    const taskId = projects.soloTaskId(projectId);
    const task = tasks.snapshot(taskId);
    const active = project.lifecycle === "active";
    const startedKey = `started:${taskId}`;
    if (!task) {
      if (!active) return;
      // A second session would start over, with the budget unspent.
      if (projects.hasEvent(startedKey)) {
        const gone = { taskId, turnCount: 0 };
        return this.fail(project, gone, "The session was deleted.");
      }
      return this.launch(project, taskId);
    }
    projects.addEvent(projectId, {
      kind: "session_started",
      actor: SUPERVISOR,
      taskId,
      data: { title: task.title, role: task.role },
      key: startedKey,
    });
    if (
      active &&
      sandboxes.state(project.ownerId, task.sandboxId).kind === "gone"
    ) {
      return this.fail(project, task, "The sandbox was deleted.");
    }
    if (isBusy(task)) {
      const overBudget = active && isOverBudget(project, [task]);
      // The item first: a crash in between only delays the cancel.
      if (overBudget) this.askForBudget(project, task);
      if (overBudget || project.lifecycle === "stopped") {
        await tasks.cancelTurn(taskId);
      }
    }
    const current = tasks.snapshot(taskId) ?? task;
    inbox.sync(current, project);
    const { state, turnCount, costUsd, queuedMessages } = current;
    this.announce(project, [state, turnCount, costUsd, queuedMessages]);
    if (active && !isBusy(current)) {
      const { sandboxId, cwd, result } = current;
      await this.followPullRequest(project, {
        taskId,
        sandboxId,
        cwd,
        branch: result?.branch,
        mark: String(turnCount),
        waiting: () => {
          const now = tasks.snapshot(taskId);
          if (!now || isBusy(now) || now.turnCount !== turnCount) return;
          return now.queuedMessages;
        },
      });
    }
  }

  // ── launch ───────────────────────────────────────────────────────────────

  async launch(project: Project, taskId: string): Promise<void> {
    try {
      await this.tryLaunch(project, taskId);
      this.failingSince.delete(project.id);
    } catch (err) {
      const since = this.failingSince.get(project.id) ?? this.now();
      this.failingSince.set(project.id, since);
      const permanent =
        err instanceof SandboxError && [400, 403, 404].includes(err.statusCode);
      log.warn({ projectId: project.id, err, permanent }, "Launch step failed");
      if (permanent || this.now() - since >= LAUNCH_RETRY_MS) {
        this.fail(
          project,
          { taskId, turnCount: 0 },
          err instanceof Error ? err.message : String(err),
        );
      }
    }
  }

  private async tryLaunch(project: Project, taskId: string): Promise<void> {
    const { projects, sandboxes, tasks, inOrg, hints } = this.deps;
    const { id, ownerId } = project;
    const checkOwner = () => {
      if (inOrg(project.orgId, ownerId)) return true;
      this.fail(
        project,
        { taskId, turnCount: 0 },
        "The project's owner is no longer in the organization.",
      );
      return false;
    };
    if (!checkOwner()) return;
    let { sandboxId } = project;
    if (!sandboxId) {
      sandboxId = await sandboxes.ensure(project);
      projects.update(id, { sandboxId });
      hints.emit("projects", project);
    }
    const state = sandboxes.state(ownerId, sandboxId);
    if (state.kind === "starting") return;
    if (state.kind === "interrupted") {
      await sandboxes.destroy(sandboxId, ownerId);
      projects.update(id, { sandboxId: null });
      return;
    }
    if (state.kind !== "ready") {
      const error =
        state.kind === "failed" ? state.error : "The sandbox was deleted.";
      return this.fail(project, { taskId, turnCount: 0 }, error);
    }
    const attachments = projects.attachments(id);
    await sandboxes.prepare(
      sandboxId,
      attachments.flatMap((a) =>
        a.content
          ? [{ path: attachmentPath(a), content: a.content.toString("base64") }]
          : [],
      ),
    );
    projects.dropAttachmentContent(id);
    const cwd = await sandboxes.cwd(sandboxId, project);
    const coordinated = project.mode === "coordinated";
    const repo = { sandboxId, projectId: id, repoDir: cwd };
    if (coordinated && !project.branch) {
      await this.coordinated.openBranch(project, repo);
    }
    if (!coordinated && project.repoUrl && !project.startCommit) {
      // Once an agent works there, its git can say anything.
      const read = await this.deps.integration.checkoutHead(repo);
      if (read.outcome === "ready") {
        projects.update(id, { startCommit: read.head });
      }
    }
    // Both may have changed while the sandbox came up.
    if (projects.get(id)?.lifecycle !== "active" || !checkOwner()) return;
    await tasks.start({
      taskId,
      projectId: id,
      ownerId,
      sandboxId,
      role: coordinated ? "explore" : "solo",
      cwd,
      title: project.title,
      prompt: sessionPrompt(
        coordinated ? firstExplorePrompt(project.prompt) : project.prompt,
        attachments,
      ),
    });
    // The next step sees the session, and cancels it if someone stopped the
    // project meanwhile.
    void this.wake(id);
  }

  /** The project can't go on. `task` names the item it leaves. */
  fail(
    project: Project,
    task: Pick<TaskSnapshot, "taskId" | "turnCount">,
    error: string,
  ): void {
    const { projects, inboxStore, inbox, hints } = this.deps;
    this.failingSince.delete(project.id);
    this.coordinated.abort(project.id);
    const item = this.failureItem(project, task, project.title, error);
    const { closed, created } = transaction(() => {
      if (
        !projects.update(project.id, { lifecycle: "failed", error }, ["active"])
      )
        return { closed: [], created: false };
      const closed = inbox.closeOpen(
        { projectId: project.id },
        (open) => open.id !== item.id,
      );
      projects.dropAttachmentContent(project.id);
      projects.addEvent(project.id, {
        kind: "lifecycle",
        actor: SUPERVISOR,
        data: { lifecycle: "failed", error },
      });
      return { closed, created: inboxStore.put(item) === "created" };
    });
    for (const other of closed) inbox.changed(other);
    if (created) inbox.announce(item);
    hints.emit("projects", project);
  }

  // ── budget ───────────────────────────────────────────────────────────────

  private askForBudget(project: Project, task: TaskSnapshot): void {
    const { projects, inboxStore, inbox } = this.deps;
    const costUsd = spent(project, [task]);
    const item = this.failureItem(
      project,
      task,
      `Budget reached: ${project.title}`,
      `The session was stopped: it spent $${costUsd?.toFixed(2)} of ` +
        `$${project.budgetUsd?.toFixed(2)}. Raise the budget to continue.`,
      costUsd,
    );
    const created = transaction(() => {
      projects.addEvent(project.id, {
        kind: "budget",
        actor: SUPERVISOR,
        taskId: task.taskId,
        data: { costUsd, budgetUsd: project.budgetUsd },
        key: `budget:${task.taskId}:${task.turnCount}`,
      });
      return inboxStore.put(item) === "created";
    });
    if (created) inbox.announce(item);
  }

  private failureItem(
    project: Project,
    task: Pick<TaskSnapshot, "taskId" | "turnCount">,
    title: string,
    body: string,
    costUsd?: number | null,
  ): NewItem {
    return {
      id: turnItemId(task, "failure"),
      orgId: project.orgId,
      ownerId: project.ownerId,
      projectId: project.id,
      taskId: task.taskId,
      questionId: null,
      kind: "failure",
      dedupeKey: `failure:${task.taskId}`,
      title,
      body,
      details: costUsd === undefined ? {} : { costUsd },
    };
  }

  // ── pull request ─────────────────────────────────────────────────────────

  async followPullRequest(
    project: Project,
    source: PullRequestSource,
  ): Promise<void> {
    const { projects, inboxStore, inbox, sandboxes } = this.deps;
    const { pullRequests, hints, inOrg } = this.deps;
    const { id, ownerId, repoUrl } = project;
    const { taskId, sandboxId, cwd, branch, mark } = source;
    if (!repoUrl || !inOrg(project.orgId, ownerId)) return;
    const last = this.polled.get(id);
    const newTurn = last?.mark !== mark;
    if (last && !newTurn && this.now() - last.at < PULL_REQUEST_POLL_MS) return;
    this.polled.set(id, { at: this.now(), mark });
    let url = project.prUrl;
    // Once per turn: a command in the sandbox keeps it awake.
    if (newTurn && branch && sandboxes.isRunning(sandboxId)) {
      const found = await pullRequests.find({
        sandboxId,
        cwd,
        repoUrl,
        branch,
      });
      if (found && found.url !== url) {
        url = found.url;
        transaction(() => {
          projects.update(id, { prUrl: found.url });
          projects.addEvent(id, {
            kind: "pull_request",
            actor: SUPERVISOR,
            taskId,
            data: { url: found.url, state: "open" },
            key: `pr:${id}:${found.url}`,
          });
        });
        hints.emit("projects", project);
      }
    }
    const read = url ? await pullRequests.read({ ownerId, url }) : undefined;
    if (!read) return;
    const { mergedAt, ...pull } = read;
    // A message may have started a turn during these calls.
    const waiting = source.waiting();
    if (waiting === undefined) return;
    const open = inboxStore.open({ projectId: id });
    const item = open.find((i) => i.dedupeKey === resultKey(id));
    if (item) {
      const details = { ...item.details, pullRequest: pull };
      if (inboxStore.put({ ...item, details }) !== "unchanged") {
        inbox.changed(item);
      }
    }
    // The sandbox named the pull request: an old one ends nothing.
    const counts =
      pull.state === "merged" &&
      mergedAt !== null &&
      Date.parse(mergedAt) > Date.parse(project.createdAt);
    const asking = open.some(
      (i) => i.kind === "question" || i.kind === "review",
    );
    if (!counts || asking || waiting > 0) return;
    const at = new Date(mergedAt).toISOString();
    const wentOn = projects.instructedSince(id, at);
    // Once per pull request: a project may go on after its merge.
    const closed = transaction(() => {
      const merged =
        projects.addEvent(id, {
          kind: "pull_request",
          actor: SUPERVISOR,
          taskId,
          data: { url: pull.url, state: "merged" },
          key: `merged:${id}:${pull.url}`,
        }) &&
        !wentOn &&
        (goesOn(readMission(id, projects)) ||
          projects.update(id, { lifecycle: "done" }, ["active"]));
      if (!merged) return undefined;
      return inbox.closeOpen(
        { projectId: id },
        // One made after the merge hasn't been seen.
        (open) =>
          open.kind === "result"
            ? open.createdAt <= at
            : open.dedupeKey === stalledKey(id),
      );
    });
    if (!closed) return;
    for (const result of closed) inbox.changed(result);
    hints.emit("projects", project);
  }

  announce(project: Project, state: unknown[]): void {
    const now = JSON.stringify(state);
    if (this.announced.get(project.id) === now) return;
    this.announced.set(project.id, now);
    this.deps.hints.emit("projects", project);
  }
}
