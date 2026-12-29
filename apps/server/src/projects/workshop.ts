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
  type Neighbour,
  type ProjectRepo,
} from "./integration.ts";
import {
  briefItem,
  brokenChecksId,
  commandList,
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
  type Place,
  reviewPrompt,
  takenOffMessage,
  uncommittedMessage,
} from "./prompts.ts";
import {
  awaitsApproval,
  baseEvent,
  baselineOf,
  type Checkout,
  type CheckRun,
  changedRepos,
  checksOf,
  type IntegrationRecord,
  isFixing,
  neverStartedKey,
  ofRepo,
  type ProjectSession,
  type Roster,
  readRoster,
  repoChecks,
  repoDirs,
  repoName,
  repoOf,
  reposOf,
  runCommands,
  sameChecks,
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
const checkKey = (projectId: string, repo = "") => `check:${projectId}:${repo}`;

function mayStart(project: Project, session: ProjectSession): boolean {
  return session.pending && !awaitsApproval(project, session);
}

/** Where the work on a repo began. */
function baseOf(project: Project, roster: Roster, repo?: string): string {
  const { base } = repoOf(roster, repo);
  return repo
    ? (base ?? "HEAD")
    : (project.startCommit ?? base ?? project.baseBranch ?? "HEAD");
}

/** The repo a session works in and the others; undefined when the sandbox
 * holds one repo. */
function placeOf(
  project: Project,
  roster: Roster,
  repo?: string,
): Place | undefined {
  if (roster.checkouts.length === 0) return undefined;
  const others = repoDirs(roster).filter((other) => other.repo !== repo);
  return {
    name: repoName(project, roster, repo),
    others: others.map(({ repo, dir, folder }) => ({
      ...(repo && { repo }),
      name: repoName(project, roster, repo),
      dir: folder ? `../${folder}` : dir,
      base: baseOf(project, roster, repo),
    })),
  };
}

/** With which checks a job runs, and whether next to the project branches as
 * they are now, which an agent can move: only to judge just that. */
interface Conditions {
  checks?: ProjectChecks;
  isLive?: boolean;
  /** As they were before any work of the project. */
  isBefore?: boolean;
}

/** What stands next to the worktrees for a job in `own`. */
function besideOf(
  project: Project,
  roster: Roster,
  own?: string,
  { checks = checksOf(project), isLive, isBefore }: Conditions = {},
): Pick<ProjectRepo, "folder" | "beside"> {
  if (roster.checkouts.length === 0) return {};
  const dirs = repoDirs(roster);
  const beside = dirs.flatMap(({ repo, dir, folder }): Neighbour[] => {
    const { merged, base } = repoOf(roster, repo);
    const launched = roster.checkouts.find((c) => c.url === repo)?.head;
    const at = (isBefore ? undefined : merged?.head) ?? base ?? launched;
    if (!folder || !at || repo === own) return [];
    const { setup } = repoChecks(checks, repo);
    return [
      {
        ...(repo && { repo }),
        name: repoName(project, roster, repo),
        repoDir: dir,
        folder,
        at,
        // One nobody opened has no project branch of ours.
        ...(isLive && base && { isLive }),
        ...(setup && { setup }),
        isRequired: reposOf(checks).includes(repo),
      },
    ];
  });
  const folder = dirs.find(({ repo }) => repo === own)?.folder;
  return { ...(folder && { folder }), beside };
}

/** Written when it starts, so from the brief approved by then. */
function firstPrompt(
  projects: ProjectStore,
  project: Project,
  roster: Roster,
  { role, builder, prompt, repo }: ProjectSession,
  setupError?: string,
): string {
  const place = placeOf(project, roster, repo);
  if (role === "review") {
    const words = wordsSinceBrief(projects, project.id);
    const more = repoOf(roster, repo).adopted && !project.startCommit;
    const changed = changedRepos(roster);
    return reviewPrompt(
      project,
      baseOf(project, roster, repo),
      repoChecks(checksOf(project), repo),
      words,
      more,
      place && {
        ...place,
        others: place.others.filter((other) => changed.has(other.repo)),
      },
    );
  }
  return builder
    ? buildPrompt(project, builder, prompt, place, setupError)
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
      const result = await this.inSandbox(
        project,
        undefined,
        async (repo) =>
          (await this.open(project, repo)) ??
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
  removeWorktrees(project: Project, sessions: ProjectSession[]): void {
    const { id } = project;
    if (this.jobs.has(id)) return;
    this.run(id, id, () => this.removeNow(project, sessions));
  }

  /** Each in the repo that owns it. */
  private async removeNow(project: Project, sessions: ProjectSession[]) {
    for (const url of new Set(sessions.map((s) => s.repo))) {
      const builders = sessions.flatMap((s) =>
        s.repo === url ? (s.builder ?? []) : [],
      );
      await this.inSandbox(project, url, (repo) =>
        this.deps.integration.removeWorktrees(repo, builders),
      );
    }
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
    /** Of the first of `repos` that can be checked now. */
    const check = (
      repos: (string | undefined)[],
      checks: ProjectChecks,
      reason: CheckRun["reason"],
    ) => {
      const due = repos.findIndex((repo) => isDue(checkKey(project.id, repo)));
      if (due === -1) return undefined;
      const repo = repos[due];
      return { work: () => this.check(project, repo, checks, reason) };
    };
    const needsBaseline = (checks: ProjectChecks, repo?: string) =>
      repoChecks(checks, repo).commands.length > 0 &&
      !baselineOf(roster, checks, repo);
    const checks = checksOf(project);
    const requested = [...roster.repos]
      .filter(([, { checkRequested }]) => checkRequested)
      .map(([repo]) => repo);
    const asked = check(requested, checks, "requested");
    if (asked) return asked;
    // One that waits for another try holds back its own repo only.
    const builder = this.mergeable(
      project,
      roster,
      (s) =>
        isDue(`merge:${s.taskId}`) &&
        !requested.includes(s.repo) &&
        (!needsBaseline(checks, s.repo) || isDue(checkKey(project.id, s.repo))),
    );
    if (builder) {
      return !needsBaseline(checks, builder.repo)
        ? {
            work: () => this.merge(project, roster, builder),
            merging: builder.taskId,
          }
        : check([builder.repo], checks, "baseline");
    }
    const proposed = openReview(this.deps.inboxStore, project.id)?.details
      .proposedChecks;
    if (!proposed) return undefined;
    const unknown = reposOf(proposed).filter(
      (r) => !requested.includes(r) && needsBaseline(proposed, r),
    );
    return check(unknown, proposed, "baseline");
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

  /** `url` is that of a checkout, undefined for the main repo. */
  private async inSandbox<T>(
    project: Project,
    url: string | undefined,
    work: (repo: ProjectRepo) => Promise<T>,
    conditions?: Conditions,
  ): Promise<T | EnvironmentFailure> {
    const { sandboxes } = this.deps;
    try {
      const { sandboxId } = project;
      if (!sandboxId) throw new Error("no sandbox");
      await sandboxes.prepare(sandboxId, []);
      const repoDir = url
        ? this.checkout(project, url).dir
        : await sandboxes.cwd(sandboxId, project);
      const roster = readRoster(project, this.deps);
      return await work({
        sandboxId,
        projectId: project.id,
        repoDir,
        ...besideOf(project, roster, url, conditions),
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      return { outcome: "environment", step: "reach the sandbox", detail };
    }
  }

  private checkout(project: Project, url: string): Checkout {
    const { checkouts } = readRoster(project, this.deps);
    const checkout = checkouts.find((c) => c.url === url);
    if (!checkout) throw new Error(`no checkout of ${url}`);
    return checkout;
  }

  /** Sees to it that the project branch is there: undefined when it is. An
   * agent may have made that of another repo first, so without its event the
   * branch goes back to where the checkout was at launch. Later it is only
   * made again while nothing was merged: then it would hide lost work. */
  private async open(
    project: Project,
    repo: ProjectRepo,
    url?: string,
  ): Promise<EnvironmentFailure | undefined> {
    const { projects, integration } = this.deps;
    const { id } = project;
    const roster = readRoster(project, this.deps);
    const { base } = repoOf(roster, url);
    if (base) {
      if (changedRepos(roster).has(url)) return;
      const made = await integration.createProjectBranch(repo, base);
      return made.outcome === "environment" ? made : undefined;
    }
    if (!url) return;
    const { head } = this.checkout(project, url);
    const opened = await integration.forceProjectBranch(repo, head);
    if (opened.outcome === "environment") return opened;
    transaction(() => {
      if (projects.get(id)) {
        const name = repoName(project, roster, url);
        projects.addEvent(id, baseEvent(id, head, { repo: url, name }));
      }
    });
  }

  // ── starting sessions ────────────────────────────────────────────────────

  private async start(
    project: Project,
    session: ProjectSession,
  ): Promise<void> {
    const { projects, tasks, integration, inOrg, exclusive } = this.deps;
    const { id } = project;
    const { taskId, builder, branch, role, title, repo: url } = session;
    const key = startOf(session);
    const outcome = await this.inSandbox(project, url, async (repo) => {
      const { setup } = repoChecks(checksOf(project), url);
      const unopened = builder && (await this.open(project, repo, url));
      if (unopened) return unopened;
      const ready = builder && (await this.prepareRound(project, repo, url));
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
            firstPrompt(projects, current, roster, asked, prepared?.setupError),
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
   * moves the branch next. Only the main repo is measured. */
  private async prepareRound(
    project: Project,
    repo: ProjectRepo,
    url?: string,
  ) {
    const { projects, integration } = this.deps;
    const state = readMission(project.id, projects);
    if (!state.setAt) return undefined;
    const { sessions } = readRoster(project, this.deps);
    await this.removeNow(
      project,
      sessions.filter((s) => isPast(state, s)),
    );
    const gate = url ? undefined : startGate(state);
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
    url: string | undefined,
    all: ProjectChecks,
    reason: CheckRun["reason"],
  ): Promise<void> {
    const { projects, integration, inbox, inboxStore } = this.deps;
    const { id } = project;
    const commands = runCommands(all, url);
    const { checks } = commands;
    const { merged } = repoOf(readRoster(project, this.deps), url);
    const result = await this.inSandbox(
      project,
      url,
      async (repo) =>
        (await this.open(project, repo, url)) ??
        integration.checkProjectBranch(repo, checks),
      {
        checks: all,
        isLive: reason === "requested",
        isBefore: reason === "baseline" && !merged,
      },
    );
    const key = checkKey(id, url);
    const where = ofRepo(
      project,
      readRoster(project, this.deps),
      checksOf(project),
      url,
    );
    const broken = result.outcome === "environment";
    if (broken && !this.failed(key)) return;
    this.failures.delete(key);
    const failures = broken ? [] : result.failures;
    const failing = failures.map((f) => f.command);
    const error = broken ? `${result.step}: ${result.detail}` : undefined;
    const run: CheckRun = {
      state: "checked",
      ...(url && { repo: url }),
      ...commands,
      ...(!broken && { head: result.head, beside: result.beside }),
      failing,
      ...(error && { error }),
      reason,
      ...(failures[0] && { output: failures[0].output }),
      text: error
        ? `The checks${where} could not run. ${error}`
        : failing.length > 0
          ? `Checks that fail on the project branch${where}: ${failing.join("; ")}`
          : `All checks pass on the project branch${where}`,
    };
    const { changed, created } = transaction(() => {
      const current = projects.get(id);
      if (!current) return {};
      const others = [...readRoster(current, this.deps).repos]
        .filter(([repo]) => repo !== url)
        .map(([, state]) => state);
      const checksFollow =
        reason === "requested" && others.some((r) => r.checkRequested);
      projects.addEvent(id, {
        kind: "integration",
        actor: SUPERVISOR,
        data: { ...run, ...(checksFollow && { checksFollow }) },
      });
      if (error && reason === "requested") {
        const person = lastStart(projects, id);
        // One item tells of all the repos.
        const before = others.flatMap(({ checkRuns }) => {
          const last = checkRuns.filter((r) => r.reason === reason).at(-1);
          return last?.error && last.seq > person ? [last.text] : [];
        });
        const errors = where ? [...before, run.text] : [error];
        const item = projectItem(current, {
          id: brokenChecksId(id, person),
          kind: "failure",
          dedupeKey: `checks:${id}`,
          title: `The checks can't run: ${current.title}`,
          body: `The work can't be finished without them. Answer to try again.\n\n${commandList(errors)}`,
        });
        const was = inboxStore.put(item);
        return was === "created" ? { created: item } : { changed: item };
      }
      const review = openReview(inboxStore, id);
      const proposed = review?.details.proposedChecks;
      if (
        reason !== "baseline" ||
        !review ||
        !proposed ||
        !sameChecks(repoChecks(proposed, url), checks)
      ) {
        return {};
      }
      const roster = readRoster(current, this.deps);
      const item = briefItem(current, review.id, proposed, roster);
      return inboxStore.put(item) === "unchanged" ? {} : { changed: item };
    });
    if (changed) inbox.changed(changed);
    if (created) inbox.announce(created);
  }

  // ── merges ───────────────────────────────────────────────────────────────

  private mergeable(
    project: Project,
    { sessions }: Roster,
    isDue: (session: ProjectSession) => boolean,
  ): ProjectSession | undefined {
    const mission = readMission(project.id, this.deps.projects);
    const builders = sessions.filter(
      (s) => s.role === "build" && s.task && !closedBecause(mission, s),
    );
    const held = new Set(builders.filter(isFixing).map((s) => s.repo));
    const ready = builders.filter(
      (s) => !held.has(s.repo) && isDue(s) && this.isReady(s),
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
    const { task, builder, repo: url } = session;
    if (!task || !builder) return;
    const mission = readMission(project.id, projects);
    const gate = url ? undefined : gateOf(mission);
    /** The round decides alone, so nobody has to hear of it. */
    const decided = gate && { round: mission.round?.number };
    const commands = runCommands(checksOf(project), url);
    const { checks } = commands;
    const skipped = baselineOf(roster, checksOf(project), url)?.failing ?? [];
    const result = await this.inSandbox(project, url, async (repo) => {
      const unopened = await this.open(project, repo, url);
      if (unopened) return unopened;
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
      // A session that has to fix its merge sees what it was checked against.
      if (repo.beside) await integration.refreshCopies(repo);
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
          if (s.repo !== url) continue;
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
    const streak: ProjectSession["integrations"] = [];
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
          ...(result.onto && { onto: result.onto }),
          ...commands,
          ...decided,
          ...(result.beside && { beside: result.beside }),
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
    { taskId, title, repo }: ProjectSession,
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
      const roster = readRoster(project, this.deps);
      const last = roster.sessions
        .find((s) => s.taskId === taskId)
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
        data: { ...data, repo },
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
            title: `Not merged: ${title}${repo || checksOf(project).others ? ` (${repoName(project, roster, repo)})` : ""}`,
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
