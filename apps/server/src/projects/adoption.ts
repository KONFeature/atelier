/**
 * A quick task goes on as a planned project, from what its session committed:
 * asked for by `promote`, or by a person's approval of its coordinator's brief.
 */
import type { Actor } from "@atelier/spec";
import type { ProjectTasks, TaskSnapshot } from "../sessions/index.ts";
import { createChildLogger } from "../shared/lib/logger.ts";
import type { Deliveries } from "./deliveries.ts";
import type { Hints } from "./hints.ts";
import {
  COMMIT_KEY,
  commitKey,
  type InboxService,
  turnItemId,
} from "./inbox.service.ts";
import type { InboxStore } from "./inbox.store.ts";
import { branchName, type Integration } from "./integration.ts";
import { adoptKey, commandList, projectItem } from "./items.ts";
import {
  type Project,
  type ProjectStore,
  transaction,
} from "./project.store.ts";
import { commitMessage } from "./prompts.ts";
import { endedKey } from "./restarts.ts";
import { baseEvent, pullsOf, readRoster, repoName } from "./roster.ts";
import type { ProjectSandboxes } from "./sandboxes.ts";
import { isBusy, isOverBudget } from "./status.ts";

const UNCOMMITTED =
  "The brief is approved, but the planned project starts only once the work is committed.";

const log = createChildLogger("adoption");

const SUPERVISOR = { kind: "supervisor" } as const;
/** Turns in which the session is asked to commit, before a person is. */
const MAX_ASKS = 2;
const ATTEMPTS = 3;
const RETRY_MS = 15_000;

interface ReadDeps {
  tasks: ProjectTasks;
  projects: ProjectStore;
  integration: Integration;
}

/** The other repos that aren't as they were at launch, by name. */
async function leftBehind(
  deps: ReadDeps,
  project: Project,
  sandboxId: string,
): Promise<string[]> {
  const roster = readRoster(project, deps);
  const changed = roster.checkouts.map(async ({ url, dir, head }) => {
    const repo = { sandboxId, projectId: project.id, repoDir: dir };
    const now = await deps.integration.checkoutHead(repo);
    const same = now.outcome === "ready" && now.head === head && !now.dirty;
    return same ? [] : [repoName(project, roster, url)];
  });
  return (await Promise.all(changed)).flat();
}

/** The project branch is pointed at what the session committed. */
export async function readAdoption(
  deps: ReadDeps,
  project: Project,
  { sandboxId, cwd }: Pick<TaskSnapshot, "sandboxId" | "cwd">,
) {
  const repo = { sandboxId, projectId: project.id, repoDir: cwd };
  const result = await deps.integration.adoptCheckout(repo);
  if (result.outcome !== "ready") return result;
  const left = await leftBehind(deps, project, sandboxId);
  return { ...result, left };
}

/** For use in a transaction; call `changed` on what it returns after. */
export function storeAdoption(
  { projects, inbox }: { projects: ProjectStore; inbox: InboxService },
  project: Project,
  { head, left }: { head: string; left: string[] },
  {
    actor,
    phase,
    said,
  }: { actor: Actor; phase: "explore" | "build"; said: string },
) {
  const { id } = project;
  // One opened from the session's own branch ends nothing any more.
  const pulls = pullsOf(projects.get(id) ?? project);
  projects.update(id, {
    mode: "coordinated",
    lifecycle: "active",
    phase,
    branch: branchName(id, "main"),
    pullRequests: null,
  });
  projects.addEvent(id, baseEvent(id, head, { adopted: true }));
  projects.addEvent(id, {
    kind: "lifecycle",
    actor,
    data: {
      mode: "coordinated",
      text: [
        said,
        ...(left.length > 0
          ? [
              `The first session changed ${left.join(", ")} as well: that work stays in its checkout there, outside the project`,
            ]
          : []),
        ...(pulls.length > 0
          ? [
              `The first session opened ${pulls.join(", ")}, which the project no longer follows`,
            ]
          : []),
      ].join(". "),
    },
  });
  // A question still waits in its session; a report's turn is over.
  return inbox.closeOpen({ projectId: id }, (item) => !item.questionId);
}

export interface AdoptionDeps extends ReadDeps {
  inboxStore: InboxStore;
  inbox: InboxService;
  deliveries: Deliveries;
  sandboxes: Pick<ProjectSandboxes, "prepare">;
  hints: Hints;
  inOrg: (orgId: string, userId: string) => boolean;
  now: () => number;
  abort: (projectId: string) => void;
  wake: (projectId: string) => Promise<void>;
}

/** Once a person approved the brief of a quick task. Each part can be repeated,
 * so a restart half way just begins again. */
export class Adoptions {
  private readonly failures = new Map<string, { count: number; at: number }>();

  constructor(private readonly deps: AdoptionDeps) {}

  /** The project and its session, while the adoption can still advance. */
  private pending(projectId: string) {
    const { projects, tasks, inboxStore, inOrg } = this.deps;
    const project = projects.get(projectId);
    if (
      project?.mode !== "solo" ||
      project.lifecycle !== "active" ||
      !project.approvedAt ||
      !inOrg(project.orgId, project.ownerId)
    ) {
      return;
    }
    const task = tasks.snapshot(projects.soloTaskId(projectId));
    if (!task || inboxStore.get(turnItemId(task, "adopt"))) return;
    // What the session asks, or showed since the approval, is the person's to
    // deal with first.
    const ended = projects.event(endedKey(task));
    const known = !!ended && ended.seq < this.approvalSeq(projectId);
    const asks = inboxStore
      .open({ projectId })
      .some(
        (i) =>
          (i.questionId && i.taskId === task.taskId) ||
          (!known &&
            (i.id === turnItemId(task, "result") ||
              i.id === turnItemId(task, "failure"))),
      );
    return asks ? undefined : { project, task };
  }

  private approval(projectId: string) {
    return this.deps.projects
      .eventsOf(projectId, { kinds: ["approved"] })
      .at(-1);
  }

  private approvalSeq(projectId: string): number {
    return this.approval(projectId)?.seq ?? 0;
  }

  isAdvancing(projectId: string): boolean {
    return this.pending(projectId) !== undefined;
  }

  /** When there is something to do about it now. */
  private due(projectId: string) {
    const { tasks, deliveries } = this.deps;
    const found = this.pending(projectId);
    if (!found) return;
    const { task } = found;
    // A message held by a stopped turn never runs: that has to be told.
    const stuck = task.held && task.state === "cancelled";
    if (
      isBusy(task) ||
      (!stuck &&
        (task.queuedMessages > 0 || deliveries.isPending(task.taskId))) ||
      tasks
        .openQuestions({ sandboxId: task.sandboxId })
        .some((q) => q.taskId === task.taskId)
    ) {
      return;
    }
    return found;
  }

  /** The session never takes the request to commit. */
  refused(projectId: string, id: string, reason: string): void {
    if (!id.startsWith(COMMIT_KEY)) return;
    const due = this.due(projectId);
    if (due) this.notAsked(due.project, due.task, reason);
  }

  private notAsked(project: Project, task: TaskSnapshot, reason: string) {
    this.tell(
      project,
      task,
      `${UNCOMMITTED} Atelier couldn't ask the session to commit it: ${reason}. Write to the session to commit it.`,
    );
  }

  async step(projectId: string): Promise<void> {
    const { projects, inbox, sandboxes, hints, now } = this.deps;
    const before = this.due(projectId);
    if (!before) return;
    const { turnCount, taskId, state } = before.task;
    const askKey = commitKey(taskId, turnCount);
    const approval = this.approval(projectId);
    const ended = projects.event(endedKey(before.task));
    if (state === "cancelled" && ended && ended.seq > (approval?.seq ?? 0)) {
      return this.tell(
        before.project,
        before.task,
        "The brief is approved, but you stopped the agent before the plan started. Write to the session to go on.",
      );
    }
    // Asked in this turn and no other began: it never got there.
    if (projects.hasEvent(askKey)) {
      return this.notAsked(before.project, before.task, "it never arrived");
    }
    // A command in the sandbox keeps it awake.
    if ((this.failures.get(projectId)?.at ?? 0) > now()) return;
    let result: Awaited<ReturnType<typeof readAdoption>>;
    try {
      await sandboxes.prepare(before.task.sandboxId, []);
      result = await readAdoption(this.deps, before.project, before.task);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      result = { outcome: "environment", step: "reach the sandbox", detail };
    }
    // A message or Stop may have come meanwhile.
    const after = this.due(projectId);
    if (after?.task.turnCount !== turnCount) return;
    const { project, task } = after;
    if (result.outcome === "environment") {
      const count = (this.failures.get(projectId)?.count ?? 0) + 1;
      const error = `${result.step}: ${result.detail}`;
      log.warn({ projectId, error, count }, "Work not adopted");
      if (count < ATTEMPTS) {
        const at = now() + RETRY_MS * 4 ** (count - 1);
        this.failures.set(projectId, { count, at });
        return;
      }
      this.failures.delete(projectId);
      return this.tell(
        project,
        task,
        `Atelier couldn't take over the work of the session. Write to the session to have it tried again.\n\n${commandList([error])}`,
      );
    }
    this.failures.delete(projectId);
    if (result.outcome === "dirty") {
      const asks = projects
        .eventsOf(projectId, {
          kinds: ["message"],
          after: projects.lastPersonSeq(projectId),
        })
        .filter((e) => e.key?.startsWith(COMMIT_KEY)).length;
      // A spent budget starts nothing by itself.
      const all = this.deps.tasks.snapshots({ projectId });
      if (asks >= MAX_ASKS || isOverBudget(project, all)) {
        return this.tell(
          project,
          task,
          `${UNCOMMITTED} Write to the session what to do with these files.\n\n${commandList(result.files)}`,
        );
      }
      const text = commitMessage(result.files);
      projects.addEvent(projectId, {
        kind: "message",
        actor: SUPERVISOR,
        taskId,
        data: { text },
        key: askKey,
      });
      const { orgId } = project;
      const delivery = { id: askKey, taskId, projectId, orgId, text };
      void this.deps.deliveries.send({ ...delivery, actor: SUPERVISOR });
      return;
    }
    const adopted = result;
    const closed = transaction(() =>
      storeAdoption(this.deps, project, adopted, {
        actor: approval?.actor ?? SUPERVISOR,
        phase: "build",
        said: "Went on as a planned project, from what the first session committed",
      }),
    );
    for (const item of closed) inbox.changed(item);
    // A run that began while it was a quick task has nothing to say now.
    this.deps.abort(projectId);
    hints.emit("projects", project);
    void this.deps.wake(projectId);
  }

  private tell(project: Project, task: TaskSnapshot, body: string): void {
    const { inboxStore, inbox } = this.deps;
    const item = {
      ...projectItem(project, {
        id: turnItemId(task, "adopt"),
        kind: "failure",
        dedupeKey: adoptKey(project.id),
        title: `The plan can't start: ${project.title}`,
        body,
        details: { agentMessage: task.lastReply },
      }),
      // Answering it goes to the session.
      taskId: task.taskId,
    };
    if (transaction(() => inboxStore.put(item)) === "created") {
      inbox.announce(item);
    }
  }
}
