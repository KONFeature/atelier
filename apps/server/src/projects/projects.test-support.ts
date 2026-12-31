/** Test doubles of what projects/ is given: sessions and sandboxes held in
 * memory, which outlive a "restart" (a second `createProjectsContainer`). */
import { Database } from "bun:sqlite";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import type { PushPayload } from "@atelier/spec";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import type {
  Delivery,
  MessageInput,
  ProjectTasks,
  StartTaskInput,
  TaskFilter,
  TaskQuestion,
  TaskSnapshot,
} from "../sessions/index.ts";
import { ConflictError, NotFoundError } from "../shared/errors.ts";
import { setDatabase } from "../shared/lib/db.ts";
import { createProjectsContainer, type ProjectsDeps } from "./container.ts";
import {
  type BuilderState,
  type Gate,
  type Integration,
  isBetter,
  type Merged,
  type ProjectRepo,
} from "./integration.ts";
import type { ProjectSandboxes, ProjectSandboxState } from "./sandboxes.ts";
import { isBusy } from "./status.ts";

export function useProjectsDatabase(): void {
  const db = drizzle(new Database(":memory:"));
  migrate(db, {
    migrationsFolder: fileURLToPath(new URL("../../drizzle", import.meta.url)),
  });
  setDatabase(db);
}

class FakeTasks implements ProjectTasks {
  readonly tasks = new Map<string, TaskSnapshot>();
  readonly questions = new Map<string, TaskQuestion>();
  readonly started: StartTaskInput[] = [];
  readonly delivered: MessageInput[] = [];
  readonly answers: Parameters<ProjectTasks["answer"]>[0][] = [];
  startError?: Error;
  deliverError?: Error;
  readonly listeners = new Set<(taskId: string) => void>();

  constructor(private readonly clock: { now: number }) {}

  add(task: Partial<TaskSnapshot> & { taskId: string }): TaskSnapshot {
    const now = new Date(this.clock.now).toISOString();
    const snapshot: TaskSnapshot = {
      ownerId: "owner",
      sandboxId: "sbx",
      cwd: "/home/dev",
      title: "A task",
      source: "mcp",
      state: "running",
      turnCount: 1,
      lastReply: "",
      queuedMessages: 0,
      costUsd: null,
      lastActivityAt: now,
      createdAt: now,
      ...task,
    };
    this.tasks.set(task.taskId, snapshot);
    this.emit(task.taskId);
    return snapshot;
  }

  set(taskId: string, patch: Partial<TaskSnapshot>): void {
    const task = this.tasks.get(taskId);
    if (!task) throw new Error(`no task ${taskId}`);
    this.tasks.set(taskId, { ...task, ...patch });
    this.emit(taskId);
  }

  ask(
    taskId: string,
    questionId: string,
    patch: Partial<TaskQuestion> = {},
  ): void {
    this.questions.set(questionId, {
      questionId,
      taskId,
      turn: (this.tasks.get(taskId)?.turnCount ?? 1) - 1,
      text: "Which one?\nBoth work.",
      fields: [
        {
          key: "pick",
          label: "Pick",
          type: "select",
          options: [
            { value: "a", label: "A" },
            { value: "b", label: "B" },
          ],
          required: true,
        },
      ],
      status: "holding",
      askedAt: new Date(this.clock.now).toISOString(),
      ...patch,
    });
    this.set(taskId, { state: "blocked" });
  }

  emit(taskId: string): void {
    for (const listener of this.listeners) listener(taskId);
  }

  async recover() {}
  async drain() {}

  isBusy(sandboxId: string): boolean {
    return this.snapshots({ sandboxId }).some((t) => t.state === "running");
  }

  async start(input: StartTaskInput): Promise<TaskSnapshot> {
    if (this.startError) throw this.startError;
    const { prompt: _prompt, ...rest } = input;
    const existing = this.tasks.get(input.taskId);
    if (existing) return existing;
    this.started.push(input);
    return this.add({ ...rest, source: "project" });
  }

  snapshot(taskId: string) {
    return this.tasks.get(taskId);
  }

  snapshots({ projectId, sandboxId }: TaskFilter): TaskSnapshot[] {
    return [...this.tasks.values()].filter(
      (t) =>
        (!projectId || t.projectId === projectId) &&
        (!sandboxId || t.sandboxId === sandboxId),
    );
  }

  async deliver(input: MessageInput): Promise<Delivery> {
    if (this.deliverError) throw this.deliverError;
    if (!this.tasks.has(input.taskId)) {
      throw new NotFoundError("Task", input.taskId);
    }
    if (this.delivered.some((m) => m.messageId === input.messageId)) {
      return "queued";
    }
    this.delivered.push(input);
    const { turnCount } = this.tasks.get(input.taskId) as TaskSnapshot;
    this.set(input.taskId, {
      state: "running",
      turnCount: turnCount + 1,
      interrupted: undefined,
    });
    return "prompted";
  }

  async answer(input: Parameters<ProjectTasks["answer"]>[0]) {
    const question = this.questions.get(input.questionId);
    if (!question) throw new ConflictError("answered or withdrawn");
    this.questions.delete(input.questionId);
    this.answers.push(input);
    this.set(question.taskId, { state: "running" });
    return "in_turn" as const;
  }

  openQuestions({ sandboxId }: TaskFilter): TaskQuestion[] {
    return [...this.questions.values()].filter(
      (q) => !sandboxId || this.tasks.get(q.taskId)?.sandboxId === sandboxId,
    );
  }

  withdrawQuestion(questionId: string) {
    this.questions.delete(questionId);
  }

  async cancelTurn(taskId: string) {
    const task = this.tasks.get(taskId);
    if (task && isBusy(task)) this.set(taskId, { state: "cancelled" });
  }

  async forget(taskId: string) {
    this.tasks.delete(taskId);
    this.emit(taskId);
  }

  onChange(listener: (taskId: string) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

const MAIN_DIR = "/home/dev/repo";

class FakeSandboxes implements ProjectSandboxes {
  readonly byName = new Map<string, string>();
  readonly states = new Map<string, ProjectSandboxState>();
  readonly files: { path: string; content: string }[] = [];
  readonly destroyed: string[] = [];
  created = 0;
  others: Awaited<ReturnType<ProjectSandboxes["siblings"]>> = [];
  /** What a new sandbox starts as. */
  initial: ProjectSandboxState = { kind: "ready" };

  async find(project: { id: string }) {
    return this.byName.get(project.id);
  }

  async ensure(project: { id: string }): Promise<string> {
    const found = this.byName.get(project.id);
    if (found) return found;
    const id = `sbx-${++this.created}`;
    this.byName.set(project.id, id);
    this.states.set(id, this.initial);
    return id;
  }

  state(_ownerId: string, id: string): ProjectSandboxState {
    return this.states.get(id) ?? { kind: "gone" };
  }

  async prepare(_id: string, files: { path: string; content: string }[]) {
    this.files.push(...files);
  }

  async cwd() {
    return MAIN_DIR;
  }

  async siblings() {
    return this.others;
  }

  orgOf(id: string): string | undefined {
    return this.states.has(id) ? "org" : undefined;
  }

  isRunning(id: string): boolean {
    return this.states.get(id)?.kind === "ready";
  }

  /** Those whose agent doesn't run yet. */
  readonly booting = new Set<string>();

  async agentRuns(id: string) {
    return !this.booting.has(id);
  }

  memoryMb(): number | undefined {
    return 8192;
  }

  async destroy(id: string) {
    this.destroyed.push(id);
    this.states.delete(id);
    for (const [name, value] of this.byName) {
      if (value === id) this.byName.delete(name);
    }
  }
}

type Outcome<K extends keyof Integration> = Awaited<ReturnType<Integration[K]>>;

/** Merges that work unless a test says otherwise. What happens in another
 * repo than the main one starts with the name of its folder. */
class FakeIntegration implements Integration {
  /** The commit the project branch is at: one more per merge. */
  head = 0;
  /** The same for the other repos, by folder. */
  readonly heads = new Map<string, number>();
  /** Where another checkout is now, by folder; as at launch by default. */
  readonly checkouts = new Map<string, Outcome<"checkoutHead">>();
  readonly calls: string[] = [];
  /** What a builder's worktree looks like; `ready` by default. */
  readonly builders = new Map<number, BuilderState>();
  /** Taken one at a time, before the default. */
  readonly merges: (
    | Outcome<"integrate">
    | (() => Promise<Outcome<"integrate">>)
  )[] = [];
  failing: string[] = [];
  /** What the measure prints, one at a time; then no number. */
  readonly measures: (
    | number
    | undefined
    | (() => Promise<number | undefined>)
  )[] = [];
  prepare?: () => Promise<Outcome<"prepareBuilder">>;
  checkout: Outcome<"adoptCheckout"> = { outcome: "ready", head: "c0" };
  start: Outcome<"checkoutHead"> = { outcome: "ready", head: "start" };

  private name({ repoDir }: ProjectRepo): string {
    return repoDir === MAIN_DIR ? "" : `${basename(repoDir)}: `;
  }

  private at({ repoDir }: Pick<ProjectRepo, "repoDir">): string {
    return repoDir === MAIN_DIR
      ? `c${this.head}`
      : `${basename(repoDir)}${this.heads.get(repoDir) ?? 0}`;
  }

  async createProjectBranch(repo: ProjectRepo) {
    return { outcome: "ready" as const, head: this.at(repo) };
  }

  private beside({ beside }: ProjectRepo) {
    const stood = beside?.map(({ repo, repoDir, at, isLive }) => ({
      ...(repo && { repo }),
      head: isLive ? this.at({ repoDir }) : at,
    }));
    return stood && { beside: stood };
  }

  async refreshCopies() {
    return { outcome: "refreshed" as const };
  }

  /** The folders whose project branch is gone. */
  readonly lost = new Set<string>();

  async readProjectBranch(
    repo: ProjectRepo,
  ): Promise<Outcome<"readProjectBranch">> {
    return this.lost.has(repo.repoDir)
      ? { outcome: "lost" }
      : { outcome: "ready", head: this.at(repo) };
  }

  async forceProjectBranch(repo: ProjectRepo, head: string) {
    this.calls.push(`${this.name(repo)}open at ${head}`);
    return { outcome: "ready" as const };
  }

  async adoptCheckout() {
    return this.checkout;
  }

  /** What each folder holds; without one, it can't be read. */
  readonly work = new Map<string, string>();

  async workHash({ repoDir }: ProjectRepo): Promise<Outcome<"workHash">> {
    const hash = this.work.get(repoDir);
    return hash === undefined
      ? { outcome: "environment", step: "hash work", detail: "no" }
      : { outcome: "ready", hash };
  }

  async checkoutHead(repo: ProjectRepo): Promise<Outcome<"checkoutHead">> {
    if (repo.repoDir === MAIN_DIR) return this.start;
    return (
      this.checkouts.get(repo.repoDir) ?? {
        outcome: "ready",
        head: this.at(repo),
        branch: "main",
      }
    );
  }

  async prepareBuilder(
    repo: ProjectRepo,
    n: number,
    setup?: string,
    from?: string,
  ) {
    this.calls.push(
      `${this.name(repo)}prepare ${n}${setup ? ` ${setup}` : ""}${from ? ` from ${from}` : ""}`,
    );
    if (this.prepare) return this.prepare();
    return {
      outcome: "prepared" as const,
      branch: `atelier/${repo.projectId}/${n}`,
      worktree: `/worktrees/${n}`,
    };
  }

  async builderState(_repo: unknown, n: number): Promise<BuilderState> {
    return (
      this.builders.get(n) ?? { outcome: "ready", head: `b${n}`, commits: 1 }
    );
  }

  async checkProjectBranch(
    repo: ProjectRepo,
    checks: { commands: string[] },
    at?: string,
  ) {
    const head = at ?? this.at(repo);
    this.calls.push(
      `${this.name(repo)}check ${head}: ${checks.commands.join(", ")}`,
    );
    return {
      outcome: "checked" as const,
      head,
      ...this.beside(repo),
      failures: checks.commands
        .filter((command) => this.failing.includes(command))
        .map((command) => ({ command, exitCode: 1, output: "it broke" })),
    };
  }

  private async measure() {
    const next = this.measures.shift();
    const value = typeof next === "function" ? await next() : next;
    return { ...(value !== undefined && { value }), output: "no idea" };
  }

  async measureProjectBranch(
    _repo: unknown,
    command: string,
  ): Promise<Outcome<"measureProjectBranch">> {
    this.calls.push(`measure c${this.head}: ${command}`);
    const measured = await this.measure();
    return { outcome: "measured", head: `c${this.head}`, ...measured };
  }

  async restore(_repo: unknown, { head }: Gate, keep = head) {
    this.calls.push(`restore ${head}`);
    const at = `c${this.head}`;
    const moved = head === at || keep === at ? undefined : at;
    if (moved) this.head = Number(head.slice(1));
    return { outcome: "restored" as const, moved };
  }

  async holds(repo: ProjectRepo, commit: string): Promise<Outcome<"holds">> {
    const nth = (head: string) => Number(/\d+$/.exec(head)?.[0]);
    const isHeld = nth(commit) <= nth(this.at(repo));
    return { outcome: isHeld ? "held" : "absent" };
  }

  async removeWorktrees(repo: ProjectRepo, builders: number[]) {
    this.calls.push(`${this.name(repo)}remove ${builders.join(", ")}`);
    return { outcome: "removed" as const };
  }

  async integrate(
    repo: ProjectRepo,
    n: number,
    checks: { commands: string[] },
    gate?: Gate,
    beforeMove?: (merged: Merged) => void,
  ): Promise<Outcome<"integrate">> {
    this.calls.push(
      `${this.name(repo)}merge ${n}: ${checks.commands.join(", ")}`,
    );
    const next = this.merges.shift();
    const result = typeof next === "function" ? await next() : next;
    if (result && result.outcome !== "merged") return result;
    const measured = gate && (await this.measure());
    const value = measured?.value;
    if (
      gate &&
      (value === undefined || !isBetter(gate.better, value, gate.best))
    ) {
      return { outcome: "not_better", output: "", ...measured };
    }
    const { repoDir } = repo;
    const onto = this.at(repo);
    const count = Number(/\d+$/.exec(onto)?.[0]) + 1;
    const merged: Merged = result ?? {
      outcome: "merged",
      head: onto.replace(/\d+$/, String(count)),
      onto,
      ...this.beside(repo),
      ...(value !== undefined && { value }),
      foreignTests: [],
    };
    beforeMove?.(merged);
    if (repoDir === MAIN_DIR) this.head = count;
    else this.heads.set(repoDir, count);
    return merged;
  }

  async fastForward(repo: ProjectRepo, n: number) {
    this.calls.push(`${this.name(repo)}fast-forward ${n}`);
    return { outcome: "updated" as const, head: this.at(repo) };
  }

  async cleanUp() {
    return { outcome: "removed" as const };
  }
}

export function createHarness(overrides: Partial<ProjectsDeps> = {}) {
  const clock = { now: Date.now() };
  const tasks = new FakeTasks(clock);
  const sandboxes = new FakeSandboxes();
  sandboxes.states.set("sbx", { kind: "ready" });
  const formerMembers = new Set<string>();
  const pushes: { userIds: string[]; payload: PushPayload }[] = [];
  const integration = new FakeIntegration();
  const deps: ProjectsDeps = {
    tasks,
    sandboxes,
    integration,
    pullRequests: { find: async () => undefined, read: async () => undefined },
    inOrg: (_orgId, userId) => !formerMembers.has(userId),
    userName: (id) => id,
    notify: async (userIds, payload) => {
      pushes.push({ userIds, payload });
    },
    now: () => clock.now,
    ...overrides,
  };
  /** A server process over the same database, sessions and sandboxes. */
  const boot = (patch: Partial<ProjectsDeps> = {}) => {
    // The process before it is gone: it hears nothing more.
    tasks.listeners?.clear();
    const container = createProjectsContainer({ ...deps, ...patch });
    container.supervisor.start();
    return container;
  };
  return {
    tasks,
    sandboxes,
    integration,
    formerMembers,
    pushes,
    clock,
    boot,
  };
}
