/**
 * Moves every project forward from what is stored: creates its sandbox, starts
 * its session, watches its budget and its pull request, and keeps the inbox in
 * step. Runs when a session changes and every 10 s. Each step can be repeated:
 * outside effects are found again by name (the sandbox) or by id (the session).
 */
import type { ProjectTasks, TaskSnapshot } from "../sessions/index.ts";
import { SandboxError } from "../shared/errors.ts";
import { createChildLogger } from "../shared/lib/logger.ts";
import { Adoptions } from "./adoption.ts";
import {
  type CoordinatedDeps,
  CoordinatedProjects,
  stalledKey,
} from "./coordinated.ts";
import type { Deliveries, Delivery } from "./deliveries.ts";
import type { Hints } from "./hints.ts";
import { type InboxService, turnItemId } from "./inbox.service.ts";
import type { InboxStore, NewItem } from "./inbox.store.ts";
import { lostKey, openReview, pullNote, resultKey } from "./items.ts";
import { KeyedRunner } from "./keyed-runner.ts";
import { attachmentPath, sessionPrompt } from "./launch.ts";
import { goesOn, readMission } from "./missions.ts";
import {
  type Project,
  type ProjectStore,
  transaction,
} from "./project.store.ts";
import { firstExplorePrompt } from "./prompts.ts";
import { isPullOf, type PullRequests } from "./pull-requests.ts";
import { endedKey, isRecovering, reportRestart, resume } from "./restarts.ts";
import {
  type Checkout,
  pullsOf,
  readRoster,
  repoName,
  startedKey,
} from "./roster.ts";
import type { ProjectSandboxes } from "./sandboxes.ts";
import { isBusy, isOverBudget, spent } from "./status.ts";

const log = createChildLogger("supervisor");

const TICK_MS = 10_000;
/** How long a launch step may keep failing before the project does. */
const LAUNCH_RETRY_MS = 2 * 60_000;
const PULL_REQUEST_POLL_MS = 2 * 60_000;
/** For a pull request that wasn't found: each one keeps the sandbox awake. */
const MORE_LOOKS = 5;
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
  /** Where to look for one, in each repo. Asked in a running sandbox only. */
  repos: () => Promise<{ repoUrl: string; cwd: string; branch?: string }[]>;
  /** With several repos, those that hold work: the project isn't over while one
   * has no pull request, or only one merged before `since`. Asked after
   * `repos`. */
  changed: () => { repoUrl: string; since: string }[];
  /** Whether work was merged that no pull request carries, `done` saying since
   * when each merged one is over. */
  unopened?: (done: Map<string, string>) => boolean;
  /** Looked for again when it changes: a command keeps the sandbox awake. */
  mark: string;
  /** What it still has to hear; undefined while it works or once it went on. */
  waiting: () => number | undefined;
}

export class Supervisor {
  readonly coordinated: CoordinatedProjects;
  private readonly adoptions: Adoptions;
  private readonly runner = new KeyedRunner();
  private readonly now: () => number;
  /** When a project's launch began to fail. */
  private readonly failingSince = new Map<string, number>();
  /** The last pull request read, and what it was last looked for after. */
  private readonly polled = new Map<
    string,
    {
      at: number;
      mark: string;
      /** How often it may still look for the `missing` ones. */
      left: number;
      missing: string[];
    }
  >();
  /** The session state last announced, so a stream of updates isn't. */
  private readonly announced = new Map<string, string>();

  constructor(private readonly deps: CoordinatedDeps) {
    this.now = deps.now ?? Date.now;
    this.coordinated = new CoordinatedProjects(deps, this);
    this.adoptions = new Adoptions({
      ...deps,
      now: this.now,
      abort: (id) => this.coordinated.abort(id),
      wake: (id) => this.wake(id),
    });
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

  /** A quick task is on its way to being planned. */
  isAdopting(project: Project): boolean {
    return (
      this.coordinated.follows(project) &&
      this.adoptions.isAdvancing(project.id)
    );
  }

  refused({ id, projectId }: Delivery, reason: string): void {
    if (projectId) this.adoptions.refused(projectId, id, reason);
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
    const started = startedKey(taskId);
    if (!task) {
      if (!active) return;
      // A second session would start over, with the budget unspent.
      if (projects.hasEvent(started)) {
        const gone = { taskId, turnCount: 0 };
        return this.fail(project, gone, "The agent was deleted.");
      }
      return this.launch(project, taskId);
    }
    // What a deleted explorer spent is gone with it, as in a planned project.
    const roster = readRoster(project, this.deps);
    const lost = roster.sessions.find((s) => s.deleted && s.taskId !== taskId);
    if (lost) {
      inbox.resolve({ taskId: lost.taskId });
      if (active) return this.fail(project, task, lost.error ?? "");
    }
    const all = tasks.snapshots({ projectId });
    for (const { taskId: id, title, role } of all) {
      projects.addEvent(projectId, {
        kind: "session_started",
        actor: SUPERVISOR,
        taskId: id,
        data: { title, role },
        key: startedKey(id),
      });
    }
    if (
      active &&
      sandboxes.state(project.ownerId, task.sandboxId).kind === "gone"
    ) {
      return this.fail(project, task, "The sandbox was deleted.");
    }
    const busy = all.filter(isBusy);
    const over = active && isOverBudget(project, all);
    // The item first: a crash in between only delays the cancel.
    if (over && busy.length > 0) this.askForBudget(project, task);
    const ending = busy.filter(
      (t) =>
        over ||
        (t.taskId === taskId ? project.lifecycle === "stopped" : !active),
    );
    // An explorer's queued messages wait, else they would restart it.
    await Promise.all(
      ending.map((t) =>
        tasks.cancelTurn(t.taskId, t.taskId === taskId ? undefined : "hold"),
      ),
    );
    const follows = this.coordinated.follows(project);
    // Nothing runs while a brief waits, and the person still has to know.
    if (follows && active && task.state === "idle") {
      if (!over) {
        const closed = transaction(() =>
          inbox.closeOpen(
            { projectId },
            (i) =>
              i.id === turnItemId(task, "failure") &&
              i.details.why === "budget",
          ),
        );
        for (const item of closed) inbox.changed(item);
      } else if (openReview(this.deps.inboxStore, projectId)) {
        this.askForBudget(project, task);
      }
    }
    // Approved, its coordinator hears nothing more of a restart.
    if (follows && !project.approvedAt) {
      await reportRestart(this.deps, projectId, taskId, (p, t) =>
        this.coordinated.workOf(p, t),
      );
    } else resume(this.deps, project, tasks.snapshot(taskId) ?? task);
    const explorers = () =>
      tasks.snapshots({ projectId }).filter((t) => t.taskId !== taskId);
    // An explorer's restart is its coordinator's too, without its work.
    for (const explorer of explorers()) {
      await reportRestart(
        this.deps,
        projectId,
        explorer.taskId,
        follows && !project.approvedAt ? async () => undefined : undefined,
      );
    }
    const ended = tasks.snapshot(taskId) ?? task;
    // Read in the sandbox before the turn is told as ended.
    const work =
      follows &&
      active &&
      !isBusy(ended) &&
      ended.turnCount > 0 &&
      !projects.hasEvent(endedKey(ended)) &&
      // Not told as ended yet: it would be read again at every step.
      !isRecovering(this.deps, project, ended)
        ? await this.coordinated.workOf(project, ended)
        : undefined;
    // An explorer's too, when no turn of the first session is changing it.
    const explored = new Map<string, string | undefined>();
    if (follows && active && !isBusy(ended)) {
      for (const t of explorers()) {
        if (isBusy(t) || !t.turnCount || projects.hasEvent(endedKey(t))) {
          continue;
        }
        explored.set(t.taskId, await this.coordinated.workOf(project, t));
      }
    }
    // Stop may have come while it was read.
    const fresh = projects.get(projectId);
    if (!fresh) return;
    const current = tasks.snapshot(taskId) ?? task;
    const beside = explorers();
    // Explorers first: the first session's item depends on what they told.
    for (const explorer of beside) {
      const read = isBusy(current) ? undefined : explored.get(explorer.taskId);
      inbox.sync(explorer, fresh, read);
    }
    inbox.sync(current, fresh, work);
    if (follows) this.coordinated.followSolo(fresh, current, roster);
    this.coordinated.followHung(fresh, [current, ...beside]);
    this.announce(project, [
      this.coordinated.isWorking(projectId),
      ...[current, ...beside].map((t) => [
        t.taskId,
        t.state,
        t.turnCount,
        t.costUsd,
        t.queuedMessages,
      ]),
    ]);
    const { turnCount } = current;
    const { repoUrl } = project;
    if (active && repoUrl && !isBusy(current)) {
      const { sandboxId, cwd, result } = current;
      await this.followPullRequest(project, {
        taskId,
        sandboxId,
        repos: async () => [
          { repoUrl, cwd, branch: result?.branch },
          ...(await this.movedCheckouts(project, sandboxId)),
        ],
        changed: () =>
          readRoster(project, this.deps).moved.map((url) => ({
            repoUrl: url,
            since: project.createdAt,
          })),
        mark: String(turnCount),
        waiting: () => {
          const now = tasks.snapshot(taskId);
          if (!now || isBusy(now) || now.turnCount !== turnCount) return;
          // Nor while an explorer is at work.
          if (explorers().some(isBusy)) return;
          // One merged now doesn't end what was just approved.
          if (follows && projects.get(projectId)?.approvedAt) return;
          return now.queuedMessages;
        },
      });
    }
    if (follows) await this.adoptions.step(projectId);
  }

  /** The other repos a solo session left on another branch than at launch.
   * Those with commits are stored: the sandbox may be paused when their pull
   * requests are merged. */
  private async movedCheckouts(project: Project, sandboxId: string) {
    const { projects, integration } = this.deps;
    const { id } = project;
    const roster = readRoster(project, this.deps);
    const read = await Promise.all(
      roster.checkouts.map(async ({ url, dir, branch, head }) => {
        const repo = { sandboxId, projectId: id, repoDir: dir };
        const now = await integration.checkoutHead(repo);
        // Not read: as it was.
        if (now.outcome !== "ready")
          return { url, dir, hasWork: roster.moved.includes(url) };
        const isMoved = now.branch !== undefined && now.branch !== branch;
        return {
          url,
          dir,
          ...(isMoved && { branch: now.branch }),
          hasWork: isMoved && now.head !== head,
        };
      }),
    );
    const repos = read.filter((r) => r.hasWork).map((r) => r.url);
    if (!Bun.deepEquals(repos, roster.moved)) {
      const names = repos.map((url) => repoName(project, roster, url));
      projects.addEvent(id, {
        kind: "integration",
        actor: SUPERVISOR,
        data: {
          state: "moved",
          repos,
          text:
            names.length > 0
              ? `Work was left on another branch of ${names.join(", ")}`
              : "No work is left on another branch of the other repos",
        },
      });
    }
    return read.flatMap(({ url, dir, branch }) =>
      branch ? [{ repoUrl: url, cwd: dir, branch }] : [],
    );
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
        "The mission's owner is no longer in the organization.",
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
    await this.storeCheckouts(project, sandboxId);
    const roster = readRoster(project, this.deps);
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
        coordinated
          ? firstExplorePrompt(
              project.prompt,
              roster.checkouts.map(({ url, dir }) => ({
                name: repoName(project, roster, url),
                dir,
              })),
            )
          : project.prompt,
        attachments,
        coordinated,
        project.autonomy,
      ),
    });
    // The next step sees the session, and cancels it if someone stopped the
    // project meanwhile.
    void this.wake(id);
  }

  /** Where the other repos of the sandbox are, while no agent has worked
   * there. Without them the project goes on with the main one. */
  private async storeCheckouts(
    project: Project,
    sandboxId: string,
  ): Promise<void> {
    const { projects, sandboxes, integration } = this.deps;
    const { id } = project;
    const key = `checkouts:${id}`;
    if (projects.hasEvent(key)) return;
    const siblings = await sandboxes
      .siblings(sandboxId, project)
      .catch((err) => {
        log.warn({ projectId: id, err }, "Other repos not found");
        return [];
      });
    const read = siblings.map(async (sibling): Promise<Checkout[]> => {
      const { url, dir } = sibling;
      const repo = { sandboxId, projectId: id, repoDir: dir };
      const at = await integration.checkoutHead(repo);
      if (at.outcome === "ready") {
        const branch = at.branch ?? sibling.branch;
        return [{ url, dir, ...(branch && { branch }), head: at.head }];
      }
      log.warn({ projectId: id, url, err: at.detail }, "Repo left out");
      return [];
    });
    const repos = (await Promise.all(read)).flat();
    if (repos.length === 0) return;
    projects.addEvent(id, {
      kind: "integration",
      actor: SUPERVISOR,
      data: {
        state: "checkouts",
        repos,
        text: `Next to the main repo: ${repos.map((r) => repoName(project, { checkouts: repos }, r.url)).join(", ")}`,
      },
      key,
    });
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
    // Before any session started, the error is the launch's.
    const launching = !projects.hasEvent(startedKey(task.taskId));
    const item = this.failureItem(
      project,
      task,
      project.title,
      error,
      launching ? { why: "launch" } : {},
    );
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
    const costUsd = spent(
      project,
      this.deps.tasks.snapshots({ projectId: project.id }),
    );
    const stopped = task.state === "idle" ? "It" : "The agent was stopped: it";
    const item = this.failureItem(
      project,
      task,
      `Budget reached: ${project.title}`,
      `${stopped} spent $${costUsd?.toFixed(2)} of ` +
        `$${project.budgetUsd?.toFixed(2)}. Raise the budget to continue.`,
      { costUsd, why: "budget" },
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
    details: NewItem["details"],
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
      details,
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
    const { taskId, sandboxId, mark } = source;
    if (!repoUrl || !inOrg(project.orgId, ownerId)) return;
    const last = this.polled.get(id);
    const newTurn = last?.mark !== mark;
    if (last && !newTurn && this.now() - last.at < PULL_REQUEST_POLL_MS) return;
    const looksAgain = !newTurn && last.left > 0 && last.missing.length > 0;
    const poll = {
      at: this.now(),
      mark,
      left: newTurn ? MORE_LOOKS : last.left - Number(looksAgain),
      missing: newTurn ? [] : last.missing,
    };
    this.polled.set(id, poll);
    const { checkouts } = readRoster(project, this.deps);
    const event = (url: string, state: "open" | "merged") => ({
      kind: "pull_request" as const,
      actor: SUPERVISOR,
      taskId,
      data: {
        url,
        state,
        repo: checkouts.find((c) => isPullOf(url, c.url))?.url,
      },
    });
    let urls = pullsOf(project);
    // Once per turn, or a few times: a command in the sandbox keeps it awake.
    if ((newTurn || looksAgain) && sandboxes.isRunning(sandboxId)) {
      const places = (await source.repos()).filter(
        ({ repoUrl }) => newTurn || poll.missing.includes(repoUrl),
      );
      const found = await Promise.all(
        places.map(async ({ repoUrl, cwd, branch }) => {
          const pull =
            branch &&
            (await pullRequests.find({ sandboxId, cwd, repoUrl, branch }));
          return pull && !urls.includes(pull.url)
            ? [{ repoUrl, url: pull.url }]
            : [];
        }),
      );
      const opened = found.flat();
      if (opened.length > 0) {
        for (const { repoUrl, url } of opened) {
          urls = [...urls.filter((u) => !isPullOf(u, repoUrl)), url];
        }
        transaction(() => {
          projects.update(id, { pullRequests: JSON.stringify(urls) });
          for (const { url } of opened) {
            const key = `pr:${id}:${url}`;
            projects.addEvent(id, { ...event(url, "open"), key });
          }
        });
        hints.emit("projects", project);
        // A brief sent before this was found doesn't name it.
        const brief =
          project.mode === "solo" ? openReview(inboxStore, id) : undefined;
        if (brief) {
          const note = pullNote(opened.map((p) => p.url));
          const item = { ...brief, body: `${brief.body}\n\n${note}` };
          if (inboxStore.put(item) !== "unchanged") inbox.changed(item);
        }
      }
    }
    const read = await Promise.all(
      urls.map((url) => pullRequests.read({ ownerId, url })),
    );
    const known = read.flatMap((pull) => pull ?? []);
    // A merge is recorded below, with what it ends.
    const done = new Map<string, string>();
    for (const [i, pull] of read.entries()) {
      const url = urls[i];
      if (!url) continue;
      // Empty while open: one reopened is not over.
      if (pull && pull.state !== "closed") done.set(url, pull.mergedAt ?? "");
      if (pull?.state !== "closed") continue;
      projects.addEvent(id, {
        kind: "integration",
        actor: SUPERVISOR,
        data: {
          state: "pull_closed",
          url,
          text: "A pull request was closed without being merged",
        },
        key: `closed:${id}:${url}`,
      });
    }
    const missing = source
      .changed()
      .filter(
        ({ repoUrl, since }) =>
          !urls.some((url, i) => {
            if (!isPullOf(url, repoUrl)) return false;
            const pull = read[i];
            return (
              pull?.state !== "merged" ||
              Date.parse(pull.mergedAt ?? "") > Date.parse(since)
            );
          }),
      )
      .map(({ repoUrl }) => repoUrl);
    poll.missing = missing;
    if (known.length === 0 && missing.length === 0) return;
    // A message may have started a turn during these calls.
    const waiting = source.waiting();
    if (waiting === undefined) return;
    const open = inboxStore.open({ projectId: id });
    const item = open.find((i) => i.dedupeKey === resultKey(id));
    if (item) {
      const shown = item.details.pullRequests ?? [];
      const views = urls.flatMap((url, i) => {
        const pull = read[i];
        // One that can't be read now is shown as it was.
        if (!pull) return shown.filter((p) => p.url === url);
        const { mergedAt: _mergedAt, ...view } = pull;
        return view;
      });
      const named = item.details.missingPullRequests ?? [];
      const unopened = source.unopened?.(done);
      const details = {
        ...item.details,
        ...(views.length > 0 && { pullRequests: views }),
        // Every repo with work has its own: nothing left to offer.
        ...(views.length > 0 &&
          missing.length === 0 && { offerPullRequest: undefined }),
        // Work merged since one was over has none.
        ...(unopened && { offerPullRequest: true as const }),
        // Named once nobody looks for them any more.
        missingPullRequests:
          poll.left === 0 ? missing : missing.filter((r) => named.includes(r)),
      };
      if (inboxStore.put({ ...item, details }) !== "unchanged") {
        inbox.changed(item);
      }
    }
    // The sandbox named the pull requests: an old one ends nothing.
    const times = known
      .map((p) => (p.state === "merged" ? Date.parse(p.mergedAt ?? "") : NaN))
      .filter((time) => !(time <= Date.parse(project.createdAt)));
    const lastMerge = Math.max(...times);
    const counts =
      known.length === urls.length &&
      missing.length === 0 &&
      Number.isFinite(lastMerge);
    const asking = open.some(
      (i) => i.kind === "question" || i.kind === "review",
    );
    if (!counts || asking || waiting > 0) return;
    const at = new Date(lastMerge).toISOString();
    const wentOn = projects.instructedSince(id, at);
    // Once per pull request: a project may go on after its merge.
    const closed = transaction(() => {
      const isNew = known.filter(({ url }) => {
        const key = `merged:${id}:${url}`;
        const merged = event(url, "merged");
        const data = { ...merged.data, mergedAt: done.get(url) };
        return projects.addEvent(id, { ...merged, data, key });
      });
      const merged =
        isNew.length > 0 &&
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
            : [stalledKey(id), lostKey(id)].includes(open.dedupeKey),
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
