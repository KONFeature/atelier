/**
 * The step of a coordinated project. Quick: it follows the sessions and the
 * budget, then lets the workshop (worktrees, checks, merges) and the
 * coordinator go on beside it. The launch, failures and the pull request are
 * those of a solo project.
 */
import type { TaskSnapshot } from "../sessions/index.ts";
import { createActions } from "./actions.ts";
import type { RunCoordinator } from "./coordinator/contract.ts";
import {
  branchName,
  type Integration,
  type ProjectRepo,
} from "./integration.ts";
import { lastWords, projectItem, resultKey } from "./items.ts";
import {
  type MissionState,
  Missions,
  goesOn as missionGoesOn,
  readMission,
} from "./missions.ts";
import {
  type Project,
  type ProjectEvent,
  transaction,
} from "./project.store.ts";
import { endedKey, isRecovering, reportRestart } from "./restarts.ts";
import {
  baseEvent,
  changedRepos,
  hasUnopenedWork,
  integrationView,
  type ProjectSession,
  type Roster,
  readRoster,
  repoOf,
  startedKey,
} from "./roster.ts";
import { isBusy, isOverBudget, spent } from "./status.ts";
import type { Supervisor, SupervisorDeps } from "./supervisor.ts";
import { Wakes } from "./wakes.ts";
import { Workshop } from "./workshop.ts";

const SUPERVISOR = { kind: "supervisor" } as const;
const SILENCE_MS = 15 * 60_000;
/** When the coordinator is woken for the 4th time: the person hears of it. */
const HUNG_MS = 15 * SILENCE_MS;
/** Running, and nothing from its agent for a while. */
const silentFor = (task: TaskSnapshot, now: number) => {
  const ms = now - Date.parse(task.lastActivityAt);
  return task.state === "running" && ms >= SILENCE_MS ? ms : 0;
};
/** The events in which a person says something. */
const SPOKEN: ProjectEvent["kind"][] = ["message", "decision", "approved"];

export interface CoordinatedDeps extends SupervisorDeps {
  integration: Integration;
  coordinator?: RunCoordinator;
}

type Shared = Pick<
  Supervisor,
  "announce" | "exclusive" | "fail" | "followPullRequest" | "launch" | "wake"
>;

export class CoordinatedProjects {
  private readonly workshop: Workshop;
  private readonly wakes: Wakes;
  private readonly missions: Missions;
  private readonly now: () => number;
  private readonly startedAt: number;
  /** By project whose builders' work is being read, what stops the wait. */
  private readonly hashing = new Map<string, () => void>();

  constructor(
    private readonly deps: CoordinatedDeps,
    private readonly shared: Shared,
  ) {
    this.now = deps.now ?? Date.now;
    this.startedAt = this.now();
    const beside = {
      ...deps,
      now: this.now,
      wake: (id: string) => shared.wake(id),
      exclusive: <T>(id: string, fn: () => Promise<T>) =>
        shared.exclusive(id, fn),
    };
    this.workshop = new Workshop(beside);
    this.wakes = new Wakes({
      ...beside,
      merging: (id) => this.workshop.merging(id),
      actions: (id, since, signal) => createActions(beside, id, since, signal),
    });
    this.missions = new Missions({
      ...beside,
      measure: (project, state) => this.workshop.measure(project, state),
      removeWorktrees: (project, sessions) =>
        this.workshop.removeWorktrees(project, sessions),
    });
  }

  /** Whether something other than a session is at work. */
  isWorking(projectId: string): boolean {
    return (
      this.hashing.has(projectId) ||
      this.workshop.isWorking(projectId) ||
      this.wakes.isRunning(projectId)
    );
  }

  /** A quick task has one too, when the server has a model. */
  follows({ mode }: Project): boolean {
    return mode === "solo" && this.deps.coordinator !== undefined;
  }

  /** A quick task's coordinator runs, will, or has a message on its way. */
  isComing(project: Project): boolean {
    // Approved, its coordinator has nothing more to say.
    if (!this.follows(project) || project.approvedAt) return false;
    const { tasks, projects, deliveries, inOrg } = this.deps;
    const { id, orgId, ownerId } = project;
    const taskId = projects.soloTaskId(id);
    const all = tasks.snapshots({ projectId: id });
    // A turn that ended and isn't told yet: its work is being read.
    const untold = all.some(
      (t) => !isBusy(t) && t.turnCount > 0 && !projects.hasEvent(endedKey(t)),
    );
    // An explorer at work wakes it when it ends.
    const exploring = () =>
      this.wakes.canRun(project) &&
      readRoster(project, this.deps).sessions.slice(1).some(isBusy);
    return (
      project.lifecycle === "active" &&
      inOrg(orgId, ownerId) &&
      !isOverBudget(project, all) &&
      tasks.snapshot(taskId)?.state !== "cancelled" &&
      (untold ||
        this.isDeciding(project) ||
        all.some(
          (t) => t.queuedMessages > 0 || deliveries.isPending(t.taskId),
        ) ||
        exploring())
    );
  }

  /** A run of the coordinator's is under way or due. */
  isDeciding(project: Project): boolean {
    return this.wakes.isRunning(project.id) || this.wakes.willRun(project);
  }

  /** A quick task's coordinator was stopped by its count of runs. */
  isOutOfRuns(project: Project): boolean {
    return this.wakes.isOutOfRuns(project);
  }

  /** One hash per checkout of a quick task; undefined when one can't be read,
   * which says nothing either way. */
  async workOf(
    project: Project,
    { sandboxId, cwd }: TaskSnapshot,
  ): Promise<string | undefined> {
    const { integration, sandboxes } = this.deps;
    if (!sandboxes.isRunning(sandboxId)) return;
    const { checkouts } = readRoster(project, this.deps);
    const read = await Promise.all(
      [cwd, ...checkouts.map((c) => c.dir)].map((repoDir) =>
        integration.workHash(
          { sandboxId, projectId: project.id, repoDir },
          // A followed agent may commit in a worktree beside its checkout.
          true,
        ),
      ),
    );
    const hashes = read.flatMap((r) => (r.outcome === "ready" ? [r.hash] : []));
    if (hashes.length === read.length) return hashes.join();
  }

  /** The part of a quick task's step that is its coordinator's. */
  followSolo({ id }: Project, task: TaskSnapshot, stepped: Roster): void {
    // `task` is the first session's; explorers may work beside it.
    const { tasks, projects, deliveries, inOrg } = this.deps;
    const project = projects.get(id);
    if (!project) return;
    const over = isOverBudget(project, tasks.snapshots({ projectId: id }));
    // Once approved, code takes it from there. A run that put its own plan in
    // force ends by itself.
    if (project.lifecycle !== "active" || over) this.wakes.abort(id);
    else if (project.approvedAt) {
      const [approved] = projects
        .eventsOf(id, { kinds: ["approved"] })
        .slice(-1);
      if (approved?.actor.kind !== "coordinator") this.wakes.abort(id);
    }
    // A turn under way ends with another wake, unless it is silent. One that
    // was cancelled waits for the person.
    else if (
      inOrg(project.orgId, project.ownerId) &&
      task.state !== "cancelled" &&
      !deliveries.isPending(task.taskId)
    ) {
      this.workshop.startExplorers(project, stepped);
      const all = tasks.snapshots({ projectId: id });
      this.followSilence(project, all);
      if (
        !isBusy(task) ||
        all.some((t) => silentFor(t, this.now())) ||
        this.wakes.isUrgent(project, task.taskId)
      ) {
        this.wakes.kick(project);
      }
    }
  }

  /** End the coordinator's run, and don't make a person wait for a hash. A
   * merge under way ends by itself. */
  abort(projectId: string): void {
    this.wakes.abort(projectId);
    this.hashing.get(projectId)?.();
  }

  integrationOf(projectId: string, session: ProjectSession) {
    return integrationView(session, this.workshop.merging(projectId));
  }

  async settled(): Promise<void> {
    await Promise.all([this.workshop.settled(), this.wakes.settled()]);
  }

  /** The project branch, before the first session starts. */
  async openBranch(project: Project, repo: ProjectRepo): Promise<void> {
    const { integration, projects } = this.deps;
    const { id } = project;
    const result = await integration.createProjectBranch(repo, "HEAD");
    if (result.outcome === "environment") {
      throw new Error(`${result.step}: ${result.detail}`);
    }
    transaction(() => {
      projects.update(id, { branch: branchName(id, "main") });
      projects.addEvent(id, baseEvent(id, result.head));
    });
  }

  async step(project: Project): Promise<void> {
    const { tasks, projects, inbox, sandboxes, inOrg } = this.deps;
    const { id, ownerId, sandboxId } = project;
    const active = project.lifecycle === "active";
    const { sessions } = readRoster(project, this.deps);
    const [first] = sessions;
    if (!first) return;
    const deleted = sessions.find((s) => s.deleted);
    if (deleted) {
      inbox.resolve({ taskId: deleted.taskId });
      // What it spent is gone with it, so the budget no longer holds.
      if (active)
        this.shared.fail(
          project,
          first.task ?? unstarted(first),
          deleted.error ?? "",
        );
    } else if (first.pending) {
      if (active) await this.shared.launch(project, first.taskId);
      return;
    } else if (
      active &&
      sandboxId &&
      sandboxes.state(ownerId, sandboxId).kind === "gone"
    ) {
      const error = "The sandbox was deleted.";
      this.shared.fail(project, first.task ?? unstarted(first), error);
    }
    for (const { task, taskId, title, role } of sessions) {
      if (!task) continue;
      projects.addEvent(id, {
        kind: "session_started",
        actor: SUPERVISOR,
        taskId,
        data: { title, role },
        key: startedKey(taskId),
      });
    }
    const running = projects.get(id)?.lifecycle === "active";
    const over = running && this.checkBudget(project);
    if (!running || over) {
      this.wakes.abort(id);
      await Promise.all(
        sessions
          .filter((s) => s.task && isBusy(s))
          .map((s) => tasks.cancelTurn(s.taskId, running ? undefined : "hold")),
      );
    }
    for (const { taskId } of tasks.snapshots({ projectId: id })) {
      await reportRestart(this.deps, id, taskId);
    }
    const read =
      running && !over ? await this.buildersWork(project) : undefined;
    if (!projects.get(id)) return;
    const snapshots = tasks.snapshots({ projectId: id });
    // A builder that ended during the read is told with its work, next step.
    const late = snapshots.filter(
      (t) =>
        read &&
        projects.get(id)?.lifecycle === "active" &&
        this.isUntoldBuild(t) &&
        !read.seen.has(endedKey(t)),
    );
    // Stop, a deletion, an answer or a failure may have come since it was read.
    const current = projects.get(id);
    if (!current) return;
    for (const task of snapshots) {
      if (late.includes(task)) continue;
      inbox.sync(task, current, read?.works.get(endedKey(task)));
    }
    this.followHung(current, snapshots);
    if (late.length > 0) {
      void this.shared.wake(id);
      return;
    }
    const isMember = inOrg(current.orgId, ownerId);
    // Nobody would hear that its rounds have stopped.
    if (
      current.lifecycle === "active" &&
      !isMember &&
      missionGoesOn(readMission(id, projects))
    ) {
      const error = "The mission's owner is no longer in the organization.";
      this.shared.fail(current, first.task ?? unstarted(first), error);
      return;
    }
    const mayWork = current.lifecycle === "active" && !over && isMember;
    if (mayWork) {
      this.followSilence(current, snapshots);
      this.workshop.kick(current);
      this.wakes.kick(current);
    }
    this.followStall(current, snapshots, { mayWork, over });
    this.shared.announce(current, [
      this.workshop.merging(id),
      this.isWorking(id),
      ...snapshots.map((t) => [
        t.taskId,
        t.state,
        t.turnCount,
        t.costUsd,
        t.queuedMessages,
      ]),
    ]);
    if (mayWork) await this.followPullRequest(current);
  }

  private isUntoldBuild(task: TaskSnapshot): boolean {
    return (
      task.role === "build" &&
      task.turnCount > 0 &&
      !isBusy(task) &&
      !this.deps.projects.hasEvent(endedKey(task))
    );
  }

  /** What the worktree of each builder holds, for the turns about to be told
   * as ended; by their key, with those looked at. */
  private async buildersWork(project: Project) {
    const { tasks, integration, sandboxes } = this.deps;
    const { id } = project;
    const works = new Map<string, string>();
    const ended = tasks
      .snapshots({ projectId: id })
      .filter((t) => this.isUntoldBuild(t));
    const unread = ended.filter(
      (t) =>
        !isRecovering(this.deps, project, t) &&
        sandboxes.isRunning(t.sandboxId),
    );
    if (unread.length > 0) {
      const stopped = new Promise<void>((stop) => this.hashing.set(id, stop));
      const reads = unread.map(async (task) => {
        const { sandboxId, cwd: repoDir } = task;
        const repo = { sandboxId, projectId: id, repoDir };
        const read = await integration.workHash(repo);
        if (read.outcome === "ready") works.set(endedKey(task), read.hash);
      });
      try {
        await Promise.race([Promise.all(reads), stopped]);
      } finally {
        this.hashing.delete(id);
      }
    }
    return { works, seen: new Set(ended.map(endedKey)) };
  }

  /** Whether the budget is spent; the person is asked each time they set it. */
  private checkBudget(project: Project): boolean {
    const { tasks, projects, inbox, inboxStore } = this.deps;
    const { id, budgetUsd } = project;
    const snapshots = tasks.snapshots({ projectId: id });
    const dedupeKey = `budget:${id}`;
    if (!isOverBudget(project, snapshots)) {
      this.close(project, (item) => item.dedupeKey === dedupeKey);
      return false;
    }
    const costUsd = spent(project, snapshots);
    const set = projects.lastPersonSeq(id, ["budget"]);
    const item = projectItem(project, {
      id: `itm_${id}_budget_${set}`,
      kind: "failure",
      dedupeKey,
      title: `Budget reached: ${project.title}`,
      body:
        `The work was stopped: it spent $${costUsd?.toFixed(2)} of ` +
        `$${budgetUsd?.toFixed(2)}. Raise the budget to continue.`,
      details: { costUsd, why: "budget" },
    });
    const created = transaction(() => {
      projects.addEvent(id, {
        kind: "budget",
        actor: SUPERVISOR,
        data: { costUsd, budgetUsd },
        key: `budget:${id}:${set}`,
      });
      return inboxStore.put(item) === "created";
    });
    if (created) inbox.announce(item);
    return true;
  }

  /** A silence that lasted is the person's too, once, whatever the coordinator
   * did about it. The item goes when the session speaks or ends. */
  followHung(project: Project, tasks: TaskSnapshot[]): void {
    const { inbox, inboxStore, inOrg } = this.deps;
    const hung = tasks.filter((t) => silentFor(t, this.now()) >= HUNG_MS);
    const keys = new Set(hung.map((t) => `silence:${t.taskId}`));
    this.close(
      project,
      ({ dedupeKey }) =>
        dedupeKey.startsWith("silence:") && !keys.has(dedupeKey),
    );
    if (project.lifecycle !== "active") return;
    if (!inOrg(project.orgId, project.ownerId)) return;
    const solo = project.mode === "solo";
    const first = solo ? this.deps.projects.soloTaskId(project.id) : undefined;
    for (const { taskId, title, lastActivityAt } of hung) {
      // Stopping the project would stop the main agent with it.
      const explorer = solo && taskId !== first;
      const item = projectItem(project, {
        id: `itm_${taskId}_silence_${Date.parse(lastActivityAt)}`,
        kind: "failure",
        dedupeKey: `silence:${taskId}`,
        title: `Nothing is happening: ${title}`,
        body: explorer
          ? "An agent that looks into something for the coordinator has said nothing for almost 4 hours. It may be stuck on a command. The main agent goes on without it. To stop only this one, open the sandbox, then Sessions, and cancel its task."
          : solo
            ? "The agent is still running but has said nothing for almost 4 hours. It may be stuck on a command. Stop it, or leave it if you expect a long command: a reply is only read once the command ends."
            : "This agent is still running but has said nothing for almost 4 hours. It may be stuck on a command. Answer to tell the coordinator what to do.",
        details: { why: explorer ? "silent_explorer" : "silent" },
      });
      // A quick task's answer goes to the session, the other's to it all.
      const own = solo ? { ...item, taskId } : item;
      if (transaction(() => inboxStore.put(own)) === "created") {
        inbox.announce(own);
      }
    }
  }

  /** Tells the coordinator: after 15 minutes of one silence,
   * then after 30 more, 60 more and so on. Nothing is cancelled: a long command
   * is silent too. */
  private followSilence(project: Project, tasks: TaskSnapshot[]): void {
    for (const task of tasks) {
      const silent = silentFor(task, this.now());
      if (!silent) continue;
      const { taskId, lastActivityAt, command } = task;
      const nth = Math.floor(Math.log2(silent / SILENCE_MS + 1));
      this.deps.projects.addEvent(project.id, {
        kind: "message",
        actor: SUPERVISOR,
        taskId,
        data: {
          alert: true,
          since: lastActivityAt,
          text: "This session is still running but has gone silent. A long command is silent too.",
          ...(command && { runningCommand: command }),
        },
        key: `silence:${taskId}:${Date.parse(lastActivityAt)}:${nth}`,
      });
    }
  }

  /** Whatever left the project with nothing to do and nobody asked, the person
   * hears of it, once the coordinator had another run to go on. */
  private followStall(
    project: Project,
    tasks: TaskSnapshot[],
    { mayWork, over }: { mayWork: boolean; over: boolean },
  ): void {
    const { projects, inbox, inboxStore, sandboxes, deliveries, coordinator } =
      this.deps;
    const { id, ownerId, sandboxId } = project;
    const dedupeKey = stalledKey(id);
    const last = projects.events(id, 1)[0];
    const sandbox = sandboxId ? sandboxes.state(ownerId, sandboxId) : undefined;
    const failed = sandbox?.kind === "failed" ? sandbox.error : undefined;
    const unread = tasks.filter(
      (t) => t.queuedMessages > 0 || deliveries.isPending(t.taskId),
    );
    // One that may still arrive counts before one that waits for the person.
    const undelivered = unread.find((t) => !t.held) ?? unread[0];
    const quietSince = Math.max(this.startedAt, Date.parse(last?.at ?? ""));
    const mayArrive =
      undelivered &&
      !undelivered.held &&
      !failed &&
      this.now() - quietSince < SILENCE_MS;
    // The coordinator hasn't heard yet: its sandbox isn't back.
    const restarting = tasks.some((t) => isRecovering(this.deps, project, t));
    const goesOn =
      tasks.some(isBusy) ||
      this.isWorking(id) ||
      (mayWork &&
        (restarting ||
          mayArrive ||
          this.workshop.hasWork(project) ||
          this.wakes.willRun(project)));
    const mission = readMission(id, projects);
    const inMission = missionGoesOn(mission);
    // The result of an earlier round says nothing of this one.
    const open = inboxStore
      .open({ projectId: id })
      .filter((i) => !(inMission && i.dedupeKey === resultKey(id)));
    // A restart or a failed retry looks like work for a moment, and an item
    // closed for it could not come back.
    if (
      undelivered &&
      !tasks.some((t) => t.state === "running" || t.state === "blocked") &&
      (mayWork || over) &&
      open.some((item) => item.id.startsWith(`itm_${id}_stalled_${last?.seq}`))
    ) {
      return;
    }
    const waits =
      over ||
      project.approvedAt === null ||
      open.some((i) => i.kind !== "result" && i.dedupeKey !== dedupeKey);
    // Rounds that can't do anything would only be used up.
    const canRun = coordinator !== undefined && !failed;
    const quiet = mayWork && canRun && !goesOn && !waits && unread.length === 0;
    if ((mayWork || over) && this.missions.follow(project, { quiet, waits })) {
      this.close(project, (item) => item.dedupeKey === dedupeKey);
      return;
    }
    const { seq, removed } = this.lastRequest(id);
    const since = Math.max(seq, mission.overAt ?? 0);
    if (
      !last ||
      !(mayWork || over) ||
      goesOn ||
      open.some((i) => i.kind !== "result" && i.dedupeKey !== dedupeKey) ||
      // An earlier round's finish says nothing of the next ones.
      (!inMission && this.hasFinished(id, since, mission))
    ) {
      this.close(project, (item) => item.dedupeKey === dedupeKey);
      return;
    }
    if (open.some((item) => item.dedupeKey === dedupeKey)) return;
    const run = projects.eventsOf(id, { kinds: ["attempt"] }).at(-1);
    const said = run?.data.said;
    const why = over
      ? "The budget is spent: raise it to continue."
      : failed
        ? `The sandbox doesn't work: ${failed}`
        : undelivered?.held
          ? `"${undelivered.title}" was stopped before it read a message. Write to it to have it go on.`
          : undelivered
            ? `A message to "${undelivered.title}" can't be delivered.`
            : inMission && !coordinator
              ? "This server has no coordinator model, so no round can run."
              : undefined;
    const answered =
      !why && run?.data.replied && run.seq > projects.lastPersonSeq(id, SPOKEN);
    // Any result still open is older than `since`. An answer adds nothing to it.
    if (answered && open.length > 0) return;
    const goOn = canRun && !why && !answered && !removed;
    if (goOn && this.askToGoOn(project, since)) return;
    const item = projectItem(
      project,
      answered
        ? {
            id: `itm_${id}_answer_${run.seq}`,
            kind: "result",
            dedupeKey,
            title: `The coordinator answered: ${project.title}`,
            body: `${said}\n\nNothing is running now.`,
            details: { why: "answer" },
          }
        : {
            // What keeps rounds from running can go and come back without an
            // event, and a closed item doesn't open again.
            id: `itm_${id}_stalled_${last.seq}${canRun ? "" : `_${this.now()}`}`,
            kind: "failure",
            dedupeKey,
            details: { why: "stalled" },
            title: `Nothing is happening: ${project.title}`,
            body: [
              "No session is working and the coordinator isn't waiting for anything.",
              ...(why ? [why] : []),
              "Answer to say what to do next, or dismiss this to stop the project.",
              ...lastWords(run),
            ].join("\n\n"),
          },
    );
    if (transaction(() => inboxStore.put(item)) === "created") {
      inbox.announce(item);
    }
  }

  /** One more run for the coordinator, once per `since`: false when it had it. */
  private askToGoOn(project: Project, since: number): boolean {
    const { id } = project;
    const isNew = this.deps.projects.addEvent(id, {
      kind: "lifecycle",
      actor: SUPERVISOR,
      data: {
        wrapUp: true,
        text: "Nothing is running and nothing waits for the person: call finish if the work is done, start what is missing, or ask the person",
      },
      key: `wrap-up:${id}:${since}`,
    });
    if (isNew) void this.shared.wake(id);
    return isNew;
  }

  /** The person's last word. New checks, or a mission they removed, ask for
   * nothing. */
  private lastRequest(projectId: string): { seq: number; removed: boolean } {
    const words = this.deps.projects
      .eventsOf(projectId, { kinds: SPOKEN })
      .filter(
        (e) =>
          e.actor.kind === "user" &&
          (e.kind !== "decision" || e.data.checks === undefined),
      );
    const removed = words.at(-1)?.data.mission === null;
    const last = words
      .filter((e) => !removed || e.data.mission === undefined)
      .at(-1);
    return { seq: last?.seq ?? 0, removed };
  }

  /** The person got a result, and nothing was said or started since. */
  private hasFinished(
    projectId: string,
    since: number,
    { mission, overAt }: MissionState,
  ): boolean {
    // Without a measure, its end has an item of its own.
    if (overAt === since && !mission?.measure) return true;
    const last = this.deps.projects
      .eventsOf(projectId, { kinds: ["message"], after: since })
      .at(-1);
    return last?.data.finished === true;
  }

  private close(
    project: Project,
    which: Parameters<SupervisorDeps["inbox"]["closeOpen"]>[1],
  ): void {
    const { inbox } = this.deps;
    const closed = transaction(() =>
      inbox.closeOpen({ projectId: project.id }, which),
    );
    for (const item of closed) inbox.changed(item);
  }

  private async followPullRequest(project: Project): Promise<void> {
    const { tasks, inboxStore, projects } = this.deps;
    const { id, sandboxId, repoUrl, branch } = project;
    const snapshots = () => tasks.snapshots({ projectId: id });
    const roster = readRoster(project, this.deps);
    const cwd = roster.sessions[0]?.task?.cwd;
    const turnsOf = (all: TaskSnapshot[]) =>
      all.reduce((sum, t) => sum + t.turnCount, 0);
    const before = snapshots();
    if (!sandboxId || !repoUrl || !branch || !cwd) return;
    if (before.some(isBusy) || this.isWorking(id)) return;
    const turns = turnsOf(before);
    const finished = inboxStore
      .open({ projectId: id })
      .find((item) => item.dedupeKey === resultKey(id));
    const changed = changedRepos(roster);
    await this.shared.followPullRequest(project, {
      sandboxId,
      repos: async () => [
        { repoUrl, cwd, branch },
        ...roster.checkouts
          .filter(({ url }) => changed.has(url))
          .map(({ url, dir }) => ({ repoUrl: url, cwd: dir, branch })),
      ],
      changed: () =>
        // On its own, the main repo is over with its pull request.
        roster.checkouts.length === 0
          ? []
          : [...changed].map((url) => ({
              repoUrl: url ?? repoUrl,
              since: repoOf(roster, url).merged?.at ?? project.createdAt,
            })),
      unopened: (done) => {
        const current = projects.get(id);
        if (!current) return false;
        const now = readRoster(current, this.deps);
        for (const [url, at] of done) now.pullsDone.set(url, at);
        return hasUnopenedWork(current, now);
      },
      // Looked for again once a turn ended, and for the result.
      mark: `${turns}:${finished?.id}`,
      waiting: () => {
        const all = snapshots();
        const current = projects.get(id);
        if (!current || all.some(isBusy) || turnsOf(all) !== turns) return;
        if (this.isWorking(id)) return;
        const queued = all.reduce((sum, t) => sum + t.queuedMessages, 0);
        const pending = readRoster(current, this.deps).sessions.some(
          (s) => s.pending,
        );
        const due =
          pending ||
          this.workshop.hasWork(current) ||
          this.wakes.isDue(current);
        return queued + Number(due);
      },
    });
  }
}

/** Also the key of the coordinator's answer, when that is all there is. */
export const stalledKey = (projectId: string) => `stalled:${projectId}`;

function unstarted({ taskId }: ProjectSession) {
  return { taskId, turnCount: 0 };
}
