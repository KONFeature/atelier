/**
 * The slow work of coordinated projects, beside their step so that Stop never
 * waits for it: worktrees, setup, checks and merges. One job at a time per
 * project, as `ProjectIntegration` asks; explorers need no worktree and start
 * on their own. Each job ends in an event, so a job a crash cut short is
 * simply picked again.
 */
import type { ProjectChecks } from "@atelier/spec";
import type { ProjectTasks } from "../sessions/index.ts";
import { createChildLogger } from "../shared/lib/logger.ts";
import type { Deliveries } from "./deliveries.ts";
import type { Hints } from "./hints.ts";
import { type InboxService, turnItemId } from "./inbox.service.ts";
import type { InboxStore, NewItem } from "./inbox.store.ts";
import {
  branchName,
  type EnvironmentFailure,
  type Integration,
  type ProjectRepo,
} from "./integration.ts";
import {
  briefItem,
  brokenChecksId,
  commandList,
  isBrief,
  openReview,
  projectItem,
} from "./items.ts";
import { sessionPrompt } from "./launch.ts";
import {
  closedBecause,
  gateOf,
  isPast,
  lastStart,
  type MissionState,
  readMission,
  startGate,
  storeBaseline,
} from "./missions.ts";
import {
  type Project,
  type ProjectStore,
  transaction,
} from "./project.store.ts";
import {
  buildPrompt,
  checkFailedMessage,
  conflictMessage,
  explorePrompt,
  reviewPrompt,
  takenOffMessage,
  uncommittedMessage,
} from "./prompts.ts";
import {
  awaitsApproval,
  baselineOf,
  type CheckRun,
  checksOf,
  type IntegrationRecord,
  isFixing,
  neverStartedKey,
  type ProjectSession,
  type Roster,
  readRoster,
  startedKey,
  wordsSinceBrief,
} from "./roster.ts";
import type { ProjectSandboxes } from "./sandboxes.ts";
import { isBusy, isOverBudget } from "./status.ts";

const log = createChildLogger("workshop");

const SUPERVISOR = { kind: "supervisor" } as const;
/** Before it is given up: a start, a check run or a merge the sandbox failed. */
const ATTEMPTS = 3;
const RETRY_MS = 15_000;
/** A session's work comes back to it twice; then a person looks. */
const MERGE_FAILURES = 3;

export interface WorkshopDeps {
  tasks: ProjectTasks;
  projects: ProjectStore;
  inboxStore: InboxStore;
  inbox: InboxService;
  deliveries: Deliveries;
  sandboxes: ProjectSandboxes;
  integration: Integration;
  hints: Hints;
  inOrg: (orgId: string, userId: string) => boolean;
  /** Run while no step of the project does. */
  exclusive: <T>(projectId: string, fn: () => Promise<T>) => Promise<T>;
  /** Step the project: something changed. */
  wake: (projectId: string) => Promise<void>;
  now: () => number;
}

interface Job {
  projectId: string;
  /** The session whose work is being merged. */
  merging?: string;
  done: Promise<void>;
}

const startOf = ({ taskId }: ProjectSession) => `start:${taskId}`;

function mayStart(project: Project, session: ProjectSession): boolean {
  return session.pending && !awaitsApproval(project, session);
}

/** Written when it starts, so from the brief approved by then. */
function firstPrompt(
  projects: ProjectStore,
  project: Project,
  roster: Roster,
  { role, builder, prompt }: ProjectSession,
): string {
  if (role === "review") {
    const { startCommit } = project;
    const base = startCommit ?? roster.base ?? project.baseBranch ?? "HEAD";
    const words = wordsSinceBrief(projects, project.id);
    const more = roster.adopted && !startCommit;
    return reviewPrompt(project, base, checksOf(project), words, more);
  }
  return builder
    ? buildPrompt(project, builder, prompt)
    : explorePrompt(prompt);
}

export class Workshop {
  /** By project, or by session for an explorer. */
  private readonly jobs = new Map<string, Job>();
  private readonly failures = new Map<string, { count: number; at: number }>();

  constructor(private readonly deps: WorkshopDeps) {}

  isWorking(projectId: string): boolean {
    return [...this.jobs.values()].some((job) => job.projectId === projectId);
  }

  merging(projectId: string): string | undefined {
    return this.jobs.get(projectId)?.merging;
  }

  async settled(): Promise<void> {
    await Promise.all([...this.jobs.values()].map((job) => job.done));
  }

  /** Begin what the project needs, unless it is under way. The caller checked
   * that the project may work. */
  kick(project: Project): void {
    const roster = readRoster(project, this.deps);
    for (const session of roster.sessions.slice(1)) {
      if (session.builder || this.jobs.has(session.taskId)) continue;
      if (!mayStart(project, session) || !this.isDue(startOf(session)))
        continue;
      this.run(session.taskId, project.id, () => this.start(project, session));
    }
    if (this.jobs.has(project.id)) return;
    const job = this.next(project, roster, (key) => this.isDue(key));
    if (job) this.run(project.id, project.id, job.work, job.merging);
  }

  /** Take the number a mission starts from. The caller checked that nothing
   * else is at work. */
  measure(project: Project, state: MissionState): void {
    const { id } = project;
    const command = state.mission?.measure?.command;
    const key = `measure:${id}`;
    if (!command || this.jobs.has(id) || !this.isDue(key)) return;
    this.run(id, id, async () => {
      const result = await this.inSandbox(project, (repo) =>
        this.deps.integration.measureProjectBranch(
          repo,
          command,
          checksOf(project).setup,
        ),
      );
      const broken = result.outcome === "environment";
      if (broken && !this.failed(key)) return;
      this.failures.delete(key);
      // Work asked for meanwhile is merged first, then this is taken again: a
      // number to beat closes the builders that came before it.
      if (this.isAtWork(id)) return;
      storeBaseline(
        this.deps,
        id,
        state,
        broken
          ? { broken, output: `${result.step}: ${result.detail}` }
          : result,
      );
    });
  }

  /** A session works, or has something to read or to merge. */
  private isAtWork(projectId: string): boolean {
    const { projects, tasks, deliveries } = this.deps;
    const project = projects.get(projectId);
    return (
      project !== undefined &&
      (this.hasWork(project) ||
        tasks
          .snapshots({ projectId })
          .some(
            (t) =>
              isBusy(t) ||
              t.queuedMessages > 0 ||
              deliveries.isPending(t.taskId),
          ))
    );
  }

  /** What this can't remove goes when the next session starts. */
  removeWorktrees(project: Project, builders: number[]): void {
    const { id } = project;
    if (this.jobs.has(id)) return;
    this.run(id, id, async () => {
      await this.inSandbox(project, (repo) =>
        this.deps.integration.removeWorktrees(repo, builders),
      );
    });
  }

  /** Whether something is left to do, now or once a retry is due. */
  hasWork(project: Project): boolean {
    const roster = readRoster(project, this.deps);
    return (
      roster.sessions.slice(1).some((s) => mayStart(project, s)) ||
      this.next(project, roster, () => true) !== undefined
    );
  }

  private next(
    project: Project,
    roster: Roster,
    isDue: (key: string) => boolean,
  ): { work: () => Promise<void>; merging?: string } | undefined {
    const starting = roster.sessions.find(
      (s) => s.builder && mayStart(project, s) && isDue(startOf(s)),
    );
    if (starting) return { work: () => this.start(project, starting) };
    const check = (checks: ProjectChecks, reason: CheckRun["reason"]) =>
      isDue(`check:${project.id}`)
        ? { work: () => this.check(project, checks, reason) }
        : undefined;
    const checks = checksOf(project);
    if (roster.checkRequested) return check(checks, "requested");
    const builder = this.mergeable(project, roster, isDue);
    if (builder) {
      return checks.commands.length === 0 || baselineOf(roster, checks)
        ? {
            work: () => this.merge(project, roster, builder),
            merging: builder.taskId,
          }
        : check(checks, "baseline");
    }
    const proposed = openReview(this.deps.inboxStore, project.id)?.details
      .proposedChecks;
    return proposed?.commands.length && !baselineOf(roster, proposed)
      ? check(proposed, "baseline")
      : undefined;
  }

  private run(
    key: string,
    projectId: string,
    job: () => Promise<void>,
    merging?: string,
  ): void {
    const done = job()
      .catch((err) => {
        log.error({ projectId, err }, "Project job failed");
        // Not at once again.
        return Bun.sleep(1_000);
      })
      .then(() => {
        this.jobs.delete(key);
        void this.deps.wake(projectId);
      });
    this.jobs.set(key, { projectId, ...(merging && { merging }), done });
  }

  private isDue(key: string): boolean {
    return (this.failures.get(key)?.at ?? 0) <= this.deps.now();
  }

  /** Whether that was the last attempt. */
  private failed(key: string): boolean {
    const count = (this.failures.get(key)?.count ?? 0) + 1;
    if (count >= ATTEMPTS) {
      this.failures.delete(key);
      return true;
    }
    const at = this.deps.now() + RETRY_MS * 4 ** (count - 1);
    this.failures.set(key, { count, at });
    return false;
  }

  private async inSandbox<T>(
    project: Project,
    work: (repo: ProjectRepo) => Promise<T>,
  ): Promise<T | EnvironmentFailure> {
    const { sandboxes } = this.deps;
    try {
      const { sandboxId } = project;
      if (!sandboxId) throw new Error("no sandbox");
      await sandboxes.prepare(sandboxId, []);
      const repoDir = await sandboxes.cwd(sandboxId, project);
      return await work({ sandboxId, projectId: project.id, repoDir });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      return { outcome: "environment", step: "reach the sandbox", detail };
    }
  }

  // ── starting sessions ────────────────────────────────────────────────────

  private async start(
    project: Project,
    session: ProjectSession,
  ): Promise<void> {
    const { projects, tasks, integration, inOrg, exclusive } = this.deps;
    const { id } = project;
    const { taskId, builder, branch, role, title } = session;
    const key = startOf(session);
    const outcome = await this.inSandbox(project, async (repo) => {
      const { setup } = checksOf(project);
      const ready = builder && (await this.prepareRound(project, repo));
      if (ready && ready.outcome === "environment") return ready;
      const prepared = builder
        ? await integration.prepareBuilder(
            repo,
            builder,
            setup,
            ready ? ready.from : undefined,
          )
        : undefined;
      if (prepared?.outcome === "environment") return prepared;
      await exclusive(id, async () => {
        // All of it may have changed during the setup.
        const current = projects.get(id);
        if (
          current?.lifecycle !== "active" ||
          !inOrg(current.orgId, current.ownerId) ||
          isOverBudget(current, tasks.snapshots({ projectId: id }))
        ) {
          return;
        }
        const roster = readRoster(current, this.deps);
        const asked = roster.sessions.find((s) => s.taskId === taskId);
        if (!asked || !mayStart(current, asked)) return;
        await tasks.start({
          taskId,
          projectId: id,
          ownerId: current.ownerId,
          sandboxId: repo.sandboxId,
          role,
          cwd: prepared?.worktree ?? repo.repoDir,
          ...(branch && { branch }),
          title,
          prompt: sessionPrompt(
            firstPrompt(projects, current, roster, asked),
            [],
          ),
        });
        projects.addEvent(id, {
          kind: "session_started",
          actor: SUPERVISOR,
          taskId,
          data: { title, role },
          key: startedKey(taskId),
        });
      });
      return { outcome: "started" as const };
    });
    if (outcome.outcome !== "environment") {
      this.failures.delete(key);
      return;
    }
    const error = `${outcome.step}: ${outcome.detail}`;
    log.warn({ projectId: id, taskId, error }, "Session not started");
    if (!this.failed(key) || !projects.get(id)) return;
    projects.addEvent(id, {
      kind: "session_ended",
      actor: SUPERVISOR,
      taskId,
      data: { state: "failed", error },
      key: neverStartedKey(taskId),
    });
  }

  /** Before a worktree is made: those of past rounds go, and the project
   * branch holds measured work only. `from` is that work, wherever an agent
   * moves the branch next. */
  private async prepareRound(project: Project, repo: ProjectRepo) {
    const { projects, integration } = this.deps;
    const state = readMission(project.id, projects);
    if (!state.setAt) return undefined;
    const past = readRoster(project, this.deps)
      .sessions.filter((s) => isPast(state, s))
      .flatMap((s) => s.builder ?? []);
    if (past.length > 0) await integration.removeWorktrees(repo, past);
    const gate = startGate(state);
    if (!gate) return undefined;
    const restored = await integration.restore(repo, gate);
    if (restored.outcome === "environment") return restored;
    // In the wrap-up it may be pushed already, and `finish` would not see it.
    if (restored.moved && !state.round) {
      projects.addEvent(project.id, {
        kind: "integration",
        actor: SUPERVISOR,
        data: {
          state: "restored",
          head: gate.head,
          text: takenOffMessage(project.id, restored.moved),
        },
      });
    }
    return { ...restored, from: gate.head };
  }

  // ── checks on the project branch ─────────────────────────────────────────

  private async check(
    project: Project,
    checks: ProjectChecks,
    reason: CheckRun["reason"],
  ): Promise<void> {
    const { projects, integration, inbox, inboxStore } = this.deps;
    const { id } = project;
    const result = await this.inSandbox(project, (repo) =>
      integration.checkProjectBranch(repo, checks),
    );
    const key = `check:${id}`;
    const broken = result.outcome === "environment";
    if (broken && !this.failed(key)) return;
    this.failures.delete(key);
    const failures = broken ? [] : result.failures;
    const failing = failures.map((f) => f.command);
    const error = broken ? `${result.step}: ${result.detail}` : undefined;
    const run: CheckRun = {
      state: "checked",
      checks,
      ...(!broken && { head: result.head }),
      failing,
      ...(error && { error }),
      reason,
      ...(failures[0] && { output: failures[0].output }),
      text: error
        ? `The checks could not run. ${error}`
        : failing.length > 0
          ? `Checks that fail on the project branch: ${failing.join("; ")}`
          : "All checks pass on the project branch",
    };
    const { changed, created } = transaction(() => {
      const current = projects.get(id);
      if (!current) return {};
      projects.addEvent(id, {
        kind: "integration",
        actor: SUPERVISOR,
        data: run,
      });
      if (error && reason === "requested") {
        const item = projectItem(current, {
          id: brokenChecksId(id, lastStart(projects, id)),
          kind: "failure",
          dedupeKey: `checks:${id}`,
          title: `The checks can't run: ${current.title}`,
          body: `The work can't be finished without them. Answer to try again.\n\n${commandList([error])}`,
        });
        return inboxStore.put(item) === "created" ? { created: item } : {};
      }
      const review = openReview(inboxStore, id);
      if (
        reason !== "baseline" ||
        !review ||
        !Bun.deepEquals(review.details.proposedChecks, checks) ||
        !isBrief(review)
      ) {
        return {};
      }
      const roster = readRoster(current, this.deps);
      const item = briefItem(current, review.id, checks, roster);
      return inboxStore.put(item) === "unchanged" ? {} : { changed: item };
    });
    if (changed) inbox.changed(changed);
    if (created) inbox.announce(created);
  }

  // ── merges ───────────────────────────────────────────────────────────────

  private mergeable(
    project: Project,
    { sessions }: Roster,
    isDue: (key: string) => boolean,
  ): ProjectSession | undefined {
    const mission = readMission(project.id, this.deps.projects);
    const builders = sessions.filter(
      (s) => s.role === "build" && s.task && !closedBecause(mission, s),
    );
    if (builders.some(isFixing)) return undefined;
    const ready = builders.filter(
      (s) => isDue(`merge:${s.taskId}`) && this.isReady(s),
    );
    // One that comes back with a fix goes first: it has just caught up.
    return (
      ready.find((s) => {
        const state = s.integrations.at(-1)?.state;
        return state === "conflict" || state === "check_failed";
      }) ?? ready[0]
    );
  }

  private isReady({ taskId, task, integrations }: ProjectSession): boolean {
    if (task?.state !== "idle" || task.turnCount === 0) return false;
    if (task.queuedMessages > 0) return false;
    const last = integrations.at(-1);
    const again = last?.state === "environment" && !last.givenUp;
    if (last && last.turn >= task.turnCount && !again) return false;
    return !this.deps.tasks
      .openQuestions({ sandboxId: task.sandboxId })
      .some((q) => q.taskId === taskId);
  }

  private async merge(
    project: Project,
    roster: Roster,
    session: ProjectSession,
  ): Promise<void> {
    const { integration, projects } = this.deps;
    const { task, builder } = session;
    if (!task || !builder) return;
    const mission = readMission(project.id, projects);
    const gate = gateOf(mission);
    /** The round decides alone, so nobody has to hear of it. */
    const decided = gate && { round: mission.round?.number };
    const checks = checksOf(project);
    const skipped = baselineOf(roster, checks)?.failing ?? [];
    const result = await this.inSandbox(project, async (repo) => {
      if (gate) {
        const restored = await integration.restore(repo, gate, builder);
        if (restored.outcome === "environment") return restored;
      }
      const state = await integration.builderState(repo, builder);
      // A merge that landed just before a crash has no record yet.
      const unrecorded =
        state.outcome === "no_commits" &&
        state.merge !== undefined &&
        !session.integrations.some((r) => r.head === state.merge);
      if (state.outcome !== "ready" && !unrecorded) return state;
      const merged = await integration.integrate(
        repo,
        builder,
        {
          ...checks,
          commands: checks.commands.filter((c) => !skipped.includes(c)),
        },
        gate,
      );
      if (merged.outcome === "merged") {
        // So that their next turn starts from this work.
        for (const s of readRoster(project, this.deps).sessions) {
          if (s.role !== "build" || !s.builder || !s.task) continue;
          if (isBusy(s.task) || closedBecause(mission, s)) continue;
          await integration.fastForward(repo, s.builder);
        }
      }
      return merged;
    });
    const turn = task.turnCount;
    const branch = branchName(project.id, builder);
    const key = `merge:${session.taskId}`;
    if (result.outcome !== "environment") this.failures.delete(key);

    /** Results since the last merge or since it was given up. */
    const streak: IntegrationRecord[] = [];
    for (const record of session.integrations) {
      if (record.state === "merged" || record.givenUp) streak.length = 0;
      else streak.push(record);
    }

    switch (result.outcome) {
      case "merged": {
        const foreignTests = result.foreignTests.map((t) => t.file);
        const verdict =
          skipped.length > 0
            ? `, without the checks that already failed before: ${skipped.join("; ")}`
            : checks.commands.length > 0
              ? ", and its checks pass"
              : "";
        return this.record(project.id, session, {
          state: "merged",
          turn,
          head: result.head,
          checks,
          ...decided,
          ...(result.value !== undefined && { value: result.value }),
          ...(skipped.length > 0 && { skipped }),
          ...(foreignTests.length > 0 && { foreignTests }),
          text: `Merged "${session.title}"${verdict}`,
        });
      }
      case "not_better": {
        const { value } = result;
        const reason =
          value === undefined
            ? "The measure printed no number"
            : "It is not better";
        return this.record(project.id, session, {
          state: "dropped",
          turn,
          givenUp: true,
          ...decided,
          ...(value === undefined ? { output: result.output } : { value }),
          reason,
          text: `"${session.title}" is not merged. ${reason}${value === undefined ? "" : `: ${value}, against ${gate?.best}`}`,
        });
      }
      case "conflict":
      case "check_failed": {
        const conflict = result.outcome === "conflict";
        const failures = streak.filter(
          (r) => r.state === "conflict" || r.state === "check_failed",
        );
        const text = conflict
          ? `"${session.title}" conflicts in: ${result.files.join(", ")}`
          : `Merged with the others, "${session.title}" fails a check: ${result.command}`;
        const details = conflict
          ? { files: result.files }
          : { command: result.command, output: result.output };
        const givenUp = failures.length + 1 >= MERGE_FAILURES;
        return this.record(
          project.id,
          session,
          {
            state: result.outcome,
            turn,
            ...(givenUp && { givenUp, ...decided }),
            ...details,
            text,
          },
          givenUp
            ? gate
              ? {}
              : {
                  problem: conflict
                    ? text
                    : `${text}\n\n${commandList([result.output])}`,
                }
            : {
                message: conflict
                  ? conflictMessage(project.id, result.files)
                  : checkFailedMessage(project.id, result),
              },
        );
      }
      case "environment": {
        const what = `Could not merge "${session.title}".`;
        const error = `${result.step}: ${result.detail}`;
        const givenUp = this.failed(key);
        return this.record(
          project.id,
          session,
          {
            state: "environment",
            turn,
            ...(givenUp && { givenUp, ...decided }),
            text: `${what} ${error}`,
          },
          givenUp ? { problem: `${what}\n\n${commandList([error])}` } : {},
        );
      }
      default: {
        if (
          result.outcome === "no_commits" &&
          session.integrations.some((r) => r.state === "merged")
        ) {
          return this.record(project.id, session, {
            state: "merged",
            turn,
            ...decided,
            unchanged: true,
            text: `Nothing new to merge from "${session.title}"`,
          });
        }
        const why =
          result.outcome === "no_commits"
            ? "it has no commits"
            : result.outcome === "wrong_branch"
              ? `your worktree is not on the branch ${branch}`
              : `there are uncommitted changes in ${result.files.join(", ")}`;
        const givenUp = streak.some((r) => r.state === "uncommitted");
        return this.record(
          project.id,
          session,
          {
            state: "uncommitted",
            turn,
            ...(result.outcome === "no_commits" && { empty: true }),
            ...(givenUp && { givenUp, ...decided }),
            text: `"${session.title}" can't be merged: ${why}`,
          },
          givenUp ? {} : { message: uncommittedMessage(branch, why) },
        );
      }
    }
  }

  /** The outcome, with what goes back to the session or to the person. */
  private record(
    projectId: string,
    { taskId, title }: ProjectSession,
    data: IntegrationRecord,
    { message, problem }: { message?: string; problem?: string } = {},
  ): void {
    const { projects, tasks, inbox, inboxStore, deliveries, hints } = this.deps;
    const id = `message:merge_${taskId}_${data.turn}`;
    const done = transaction(() => {
      const project = projects.get(projectId);
      const task = tasks.snapshot(taskId);
      if (!project || !task) return undefined;
      // Stopped by the coordinator meanwhile: nothing sets it to work again.
      const last = readRoster(project, this.deps)
        .sessions.find((s) => s.taskId === taskId)
        ?.integrations.at(-1);
      if (
        data.state !== "merged" &&
        last?.state === "dropped" &&
        last.turn >= data.turn
      ) {
        return undefined;
      }
      projects.addEvent(projectId, {
        kind: "integration",
        actor: SUPERVISOR,
        taskId,
        data,
      });
      if (message) {
        projects.addEvent(projectId, {
          kind: "message",
          actor: SUPERVISOR,
          taskId,
          data: { text: message },
          key: id,
        });
      }
      const item: NewItem | undefined = problem
        ? {
            id: turnItemId(task, "failure"),
            orgId: project.orgId,
            ownerId: project.ownerId,
            projectId,
            taskId,
            questionId: null,
            kind: "failure",
            dedupeKey: `failure:${taskId}`,
            title: `Not merged: ${title}`,
            body: problem,
            details: {},
          }
        : undefined;
      const created = item && inboxStore.put(item) === "created";
      return { project, item: created ? item : undefined };
    });
    if (!done) return;
    hints.emit("projects", done.project);
    if (done.item) inbox.announce(done.item);
    if (message) {
      void deliveries.send({
        id,
        taskId,
        projectId,
        orgId: done.project.orgId,
        actor: SUPERVISOR,
        text: message,
      });
    }
  }
}
