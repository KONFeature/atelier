/** Test doubles of what projects/ is given: sessions and sandboxes held in
 * memory, which outlive a "restart" (a second `createProjectsContainer`). */
import { Database } from "bun:sqlite";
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
import type { ProjectSandboxes, ProjectSandboxState } from "./sandboxes.ts";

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
  private readonly listeners = new Set<(taskId: string) => void>();

  add(task: Partial<TaskSnapshot> & { taskId: string }): TaskSnapshot {
    const now = new Date().toISOString();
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

  ask(taskId: string, questionId: string): void {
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
      askedAt: new Date().toISOString(),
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
    this.set(input.taskId, { state: "running", turnCount: turnCount + 1 });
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
    this.set(taskId, { state: "cancelled" });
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

class FakeSandboxes implements ProjectSandboxes {
  readonly byName = new Map<string, string>();
  readonly states = new Map<string, ProjectSandboxState>();
  readonly files: { path: string; content: string }[] = [];
  readonly destroyed: string[] = [];
  created = 0;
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
    return "/home/dev/repo";
  }

  orgOf(id: string): string | undefined {
    return this.states.has(id) ? "org" : undefined;
  }

  isRunning(id: string): boolean {
    return this.states.get(id)?.kind === "ready";
  }

  async destroy(id: string) {
    this.destroyed.push(id);
    this.states.delete(id);
    for (const [name, value] of this.byName) {
      if (value === id) this.byName.delete(name);
    }
  }
}

export function createHarness(overrides: Partial<ProjectsDeps> = {}) {
  const tasks = new FakeTasks();
  const sandboxes = new FakeSandboxes();
  sandboxes.states.set("sbx", { kind: "ready" });
  const formerMembers = new Set<string>();
  const pushes: { userIds: string[]; payload: PushPayload }[] = [];
  const clock = { now: Date.now() };
  const deps: ProjectsDeps = {
    tasks,
    sandboxes,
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
  const boot = () => {
    const container = createProjectsContainer(deps);
    container.supervisor.start();
    return container;
  };
  return { tasks, sandboxes, formerMembers, pushes, clock, boot };
}
