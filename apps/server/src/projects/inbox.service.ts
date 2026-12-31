/**
 * The inbox: items follow the state of a session (`sync`), and people answer,
 * claim or dismiss them. Callers check access and who may answer.
 */
import type {
  AnswerInboxItemRequest,
  InboxItemView,
  ProjectNote,
  QuestionAnswer,
  QuestionField,
} from "@atelier/spec";
import type { ProjectTasks, TaskSnapshot } from "../sessions/index.ts";
import {
  ConflictError,
  NotFoundError,
  ValidationError,
} from "../shared/errors.ts";
import { createChildLogger } from "../shared/lib/logger.ts";
import {
  answerId,
  type Deliveries,
  type Delivery,
  replyText,
} from "./deliveries.ts";
import type { Hints } from "./hints.ts";
import type { InboxItem, InboxStore, NewItem } from "./inbox.store.ts";
import { adoptKey, isBrief, openReview } from "./items.ts";
import { checkAnswer, titleOf } from "./launch.ts";
import { assertOpen } from "./missions.ts";
import {
  type Project,
  type ProjectStore,
  transaction,
} from "./project.store.ts";
import {
  answersMessage,
  listQuestions,
  readQuestions,
} from "./questions-block.ts";
import {
  endedKey,
  failureText,
  isRecovering,
  isResuming,
  MAX_RESTARTS,
} from "./restarts.ts";
import {
  lastWork,
  pullsOf,
  startedKey,
  storeStop,
  withdrawApproval,
} from "./roster.ts";
import type { ProjectSandboxes } from "./sandboxes.ts";
import { assertCanWork, isBusy, isOverBudget, spent } from "./status.ts";

const log = createChildLogger("inbox");

/** How long a turn's report waits for the coordinator. */
const HOLD_MS = 5 * 60_000;
/** How long a session's question does: its dialog waits five minutes. */
const ASK_HOLD_MS = 60_000;

/** The event holding what the coordinator told of one turn. */
export function reportKey({
  taskId,
  turnCount,
}: Pick<TaskSnapshot, "taskId" | "turnCount">): string {
  return `report:${taskId}:${turnCount}`;
}

export const COMMIT_KEY = "message:commit_";

/** The request to commit sent after that turn, before a planned project. */
export const commitKey = (taskId: string, turnCount: number) =>
  `${COMMIT_KEY}${taskId}_${turnCount}`;

type TurnItem = Pick<
  NewItem,
  "id" | "kind" | "dedupeKey" | "title" | "body" | "details"
>;

/** Starts the dedupe key of items that hold a person's undelivered text: only
 * a person closes those. */
const UNDELIVERED = "undelivered:";

/** Fixed text: a push never carries an agent's words. */
function pushTitle({ kind, details }: NewItem, quick: boolean): string {
  const who = quick ? "The agent" : "An agent";
  switch (details.why) {
    case "silent":
      return `${who} has gone silent`;
    case "silent_explorer":
      return "An agent has gone silent";
    case "stalled":
      return "Nothing is happening";
    case "budget":
      return "Budget reached";
    case "adopt":
      return "The plan can't start";
    case "answer":
      return "The coordinator answered";
    case "runs":
      return "The coordinator stopped";
    case "checks":
      return "The checks can't run";
    case "undelivered":
      return "Your message wasn't delivered";
  }
  switch (kind) {
    case "question":
      return `${who} has a question for you`;
    case "review":
      return `A ${details.proposedChecks ? "plan" : "proposal"} is waiting for you`;
    case "result":
      return "The agent finished";
    case "failure":
      return `${who} needs you`;
  }
}

/** The item about how one turn ended: at most one of each per turn. */
export function turnItemId(
  task: Pick<TaskSnapshot, "taskId" | "turnCount">,
  kind: "result" | "failure" | "adopt",
): string {
  return `itm_${task.taskId}_${task.turnCount}_${kind}`;
}

/** What an answer was about: events are kept for ever, a question is long. */
function answeredFields(fields: QuestionField[], values: QuestionAnswer) {
  return fields
    .filter(({ key }) => Object.hasOwn(values, key))
    .map(({ key, label, options = [] }) => {
      const picked = [values[key]].flat();
      const chosen = options
        .filter(({ value }) => picked.includes(value))
        .map(({ value, label }) => ({ value, label }));
      return { key, label, ...(chosen.length > 0 && { options: chosen }) };
    });
}

export interface InboxServiceDeps {
  tasks: ProjectTasks;
  projects: ProjectStore;
  inbox: InboxStore;
  sandboxes: Pick<ProjectSandboxes, "orgOf">;
  deliveries: Deliveries;
  hints: Hints;
  inOrg: (orgId: string, userId: string) => boolean;
  now?: () => number;
  userName: (userId: string) => string;
  /** Step the project now: its coordinator has an answer. */
  wake: (projectId: string) => void;
  /** The coordinator runs, or code merges or checks. */
  isWorking: (projectId: string) => boolean;
  /** A quick task's coordinator runs, will, or has a message on its way. */
  isComing: (project: Project) => boolean;
  /** A run of the coordinator's is under way or due. */
  isDeciding: (project: Project) => boolean;
  /** It only has a count when a budget can't see what its runs cost. */
  isOutOfRuns: (project: Project) => boolean;
  /** Set when quick tasks have a coordinator. */
  coordinator?: unknown;
  notify: (
    userIds: string[],
    payload: { title: string; path: string; tag: string },
  ) => Promise<void>;
}

export class InboxService {
  constructor(private readonly deps: InboxServiceDeps) {}

  // ── reads ────────────────────────────────────────────────────────────────

  get(id: string): InboxItem | undefined {
    return this.deps.inbox.get(id);
  }

  open(filter?: { ownerId?: string; projectId?: string }): InboxItem[] {
    return this.deps.inbox.open(filter);
  }

  /** Whose item it is, whoever claimed it: access follows this. Only the org
   * is left once a session outside any project is gone. */
  origin(item: Pick<InboxItem, "projectId" | "taskId" | "orgId">): {
    ownerId: string;
    orgId: string;
  } {
    const { projects, tasks } = this.deps;
    const source = item.projectId
      ? projects.get(item.projectId)
      : item.taskId
        ? tasks.snapshot(item.taskId)
        : undefined;
    return { ownerId: source?.ownerId ?? "", orgId: item.orgId };
  }

  view(item: InboxItem): InboxItemView {
    const { projects, tasks, userName } = this.deps;
    const project = item.projectId ? projects.get(item.projectId) : undefined;
    const sandboxId =
      project?.sandboxId ??
      (item.taskId ? tasks.snapshot(item.taskId)?.sandboxId : undefined);
    return {
      id: item.id,
      kind: item.kind,
      status: item.status,
      revision: item.revision,
      title: item.title,
      body: item.body,
      details: item.details,
      ownerId: item.ownerId,
      ownerName: userName(item.ownerId),
      orgId: item.orgId,
      ...(project && { projectId: project.id, projectTitle: project.title }),
      ...(item.taskId && { taskId: item.taskId }),
      ...(sandboxId && { sandboxId }),
      ...(item.answer && { answeredWith: item.answer.kind }),
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    };
  }

  // ── items follow sessions ────────────────────────────────────────────────

  /** Make the open items of a session match its state. */
  sync(
    task: TaskSnapshot,
    project?: Project,
    /** For a quick task or a builder: what its work holds now, when it could
     * be read. */
    work?: string,
  ): void {
    const { inbox, projects, tasks, sandboxes } = this.deps;
    const orgId = project?.orgId ?? sandboxes.orgOf(task.sandboxId);
    // Nobody can follow up on a session whose sandbox is gone.
    if (orgId === undefined) {
      this.resolve({ taskId: task.taskId });
      return;
    }
    const base = {
      orgId,
      ownerId: project?.ownerId ?? task.ownerId,
      projectId: project?.id ?? null,
      taskId: task.taskId,
    };
    const questions = tasks
      .openQuestions({ sandboxId: task.sandboxId })
      .filter((q) => q.taskId === task.taskId);
    for (const { questionId, status } of questions) {
      const item = inbox.get(`itm_${questionId}`);
      const unanswered =
        item?.status === "dismissed" ||
        (item?.status === "answered" && item.answer?.kind === "message");
      if (status === "released" && unanswered) {
        tasks.withdrawQuestion(questionId);
      }
    }
    // How a turn ended is for the coordinator, when there is one.
    const coordinated = project?.mode === "coordinated";
    /** A quick task whose coordinator sees each turn end first. */
    const follows =
      project?.mode === "solo" && this.deps.coordinator !== undefined;
    /** It makes no item: what it found is for the coordinator. */
    const explorer = follows && task.taskId !== projects.soloTaskId(project.id);
    const held =
      project && (coordinated || follows)
        ? this.askCoordinator(project, questions)
        : new Set<string>();
    const wanted: NewItem[] = questions
      .filter((q) => !held.has(q.questionId))
      .map((q) => ({
        ...base,
        id: `itm_${q.questionId}`,
        questionId: q.questionId,
        kind: "question",
        dedupeKey: `question:${q.questionId}`,
        title: titleOf(q.text, "Question"),
        body: q.text,
        details: { fields: q.fields },
      }));
    // Once told as ended, its coordinator has a restart like any failure.
    const resuming =
      !!project &&
      (follows ? isRecovering : isResuming)(this.deps, project, task);
    const raw =
      coordinated || resuming || explorer
        ? undefined
        : this.turnItem(task, project);
    // A turn that ended to wait for an answer has nothing else to say, not
    // even once the answer is on its way: its item is stored closed.
    const asked = questions.some((q) => {
      if (q.turn !== task.turnCount - 1) return false;
      const status = inbox.get(`itm_${q.questionId}`)?.status;
      return status !== "answered" && status !== "dismissed";
    });
    // Before the item: whether it is held back depends on it.
    if (project && !isBusy(task) && !resuming && task.turnCount > 0) {
      const cut = task.interrupted;
      const usedUp = cut && cut.restarts > MAX_RESTARTS;
      // A turn that has its item already is old news: it wakes nobody.
      const wake = explorer
        ? task.state !== "cancelled"
        : follows &&
          raw &&
          !asked &&
          !inbox.get(turnItemId(task, "result")) &&
          !inbox.get(turnItemId(task, "failure"));
      const changed =
        explorer &&
        work !== undefined &&
        this.changedUnder(project.id, task.taskId, work);
      projects.addEvent(project.id, {
        kind: "session_ended",
        actor: { kind: "agent", taskId: task.taskId },
        taskId: task.taskId,
        data: {
          state: task.state,
          costUsd: task.costUsd,
          ...((follows || (coordinated && task.role === "build")) && { work }),
          ...(changed && {
            facts:
              "Files in the checkout changed while this explorer ran, and the session wasn't working. An explorer should change none.",
          }),
          ...(wake && { wake }),
          // The command is the agent's text: apart from Atelier's words.
          ...(usedUp && {
            error: failureText({
              ...task,
              interrupted: { ...cut, command: undefined },
            }),
            cutCommand: cut.command,
          }),
          ...(coordinated &&
            task.role === "build" &&
            task.state === "idle" &&
            questions.length === 0 && { mergeFollows: true }),
        },
        key: endedKey(task),
      });
    }
    const ended = follows && raw ? this.followed(task, project, raw) : raw;
    // A waiting brief shows the session's last report.
    const review =
      follows && !explorer && task.state === "idle" && task.turnCount > 0
        ? openReview(inbox, project.id)
        : undefined;
    const brief =
      review && review.details.agentMessage !== listQuestions(task.lastReply)
        ? {
            ...review,
            details: {
              ...review.details,
              agentMessage: listQuestions(task.lastReply),
            },
          }
        : undefined;
    // A report's own questions are never silenced: nothing else holds them.
    const silent = asked &&
      ended &&
      !ended.details.report && { ...base, questionId: null, ...ended };
    if (ended && !silent) wanted.push({ ...base, questionId: null, ...ended });
    const keep = new Set([
      ...questions.map((q) => `itm_${q.questionId}`),
      ...(coordinated ? [] : [turnItemId(task, "result")]),
      // A planned project only has one for itself, once it failed.
      ...(coordinated && project.lifecycle !== "failed"
        ? []
        : [turnItemId(task, "failure")]),
      turnItemId(task, "adopt"),
    ]);
    const { stale, news, touched } = transaction(() => {
      const stale = this.closeOpen(
        { taskId: task.taskId },
        // A silence isn't about how a turn ended: it is followed apart.
        (item) => !keep.has(item.id) && !item.dedupeKey.startsWith("silence:"),
      );
      if (silent && inbox.put(silent) === "created") {
        inbox.close(silent.id, "resolved");
      }
      const outcomes = [...wanted, ...(brief ? [brief] : [])].map((item) => {
        const had = inbox.get(item.id)?.details.fields;
        const was = inbox.put(item);
        // A decision added to what they already read is news.
        const news =
          was === "created" ||
          (was === "updated" && !!item.details.fields && !had);
        return { item, was, news };
      });
      // The coordinator's answer is old news once the session works again.
      if (follows && !explorer && isBusy(task)) {
        stale.push(
          ...this.closeOpen({ projectId: project.id }, (item) =>
            item.dedupeKey.startsWith("answer:"),
          ),
        );
      }
      return {
        stale,
        news: outcomes.filter((o) => o.news).map((o) => o.item),
        touched: outcomes
          .filter((o) => o.was !== "unchanged")
          .map((o) => o.item),
      };
    });
    for (const item of [...stale, ...touched]) this.changed(item);
    // What shows as a person stops the project is no news to them.
    if (project?.lifecycle === "stopped") return;
    for (const item of news) this.push(item);
  }

  /** Whether an explorer's end finds other files than the last one told, with
   * no turn of the first session since it started to account for them. */
  private changedUnder(
    projectId: string,
    explorerId: string,
    work: string,
  ): boolean {
    const { projects } = this.deps;
    const firstId = projects.soloTaskId(projectId);
    const started = projects.event(startedKey(explorerId));
    const before = lastWork(projects, projectId)?.data.work;
    const first = this.deps.tasks.snapshot(firstId);
    return (
      started !== undefined &&
      before !== undefined &&
      before !== work &&
      // A turn not told yet is one it may have worked in.
      !!first &&
      projects.hasEvent(endedKey(first)) &&
      !projects
        .eventsOf(projectId, { kinds: ["session_ended"], after: started.seq })
        .some((e) => e.taskId === firstId)
    );
  }

  /** Tell the coordinator of the questions it may answer; returns those not
   * shown to the person yet. Nothing is stored about the wait. */
  private askCoordinator(
    project: Project,
    questions: ReturnType<ProjectTasks["openQuestions"]>,
  ): Set<string> {
    const { projects, inbox, tasks, inOrg, isDeciding } = this.deps;
    const { now = Date.now, coordinator } = this.deps;
    const held = new Set<string>();
    const mayWork =
      coordinator !== undefined &&
      project.lifecycle === "active" &&
      !(project.mode === "solo" && project.approvedAt) &&
      inOrg(project.orgId, project.ownerId) &&
      !isOverBudget(project, tasks.snapshots({ projectId: project.id }));
    if (!mayWork) return held;
    for (const q of questions) {
      const { questionId, taskId, fields } = q;
      const shown = inbox.get(`itm_${questionId}`);
      if (!q.askHuman || q.status !== "holding" || shown) continue;
      projects.addEvent(project.id, {
        kind: "message",
        actor: { kind: "supervisor" },
        taskId,
        data: {
          alert: true,
          questionId,
          text: "This session stopped in the middle of its turn to ask a question.",
          asked: {
            question: q.text,
            options: fields.flatMap(
              (f) => f.options?.map((o) => o.value) ?? [],
            ),
          },
        },
        key: `asked:${questionId}`,
      });
      const recent = now() - Date.parse(q.askedAt) < ASK_HOLD_MS;
      if (recent && isDeciding(project)) held.add(questionId);
    }
    return held;
  }

  /** Close the open items of a session that no longer exists. */
  resolve(filter: { taskId: string }): void {
    for (const item of this.closeOpen(filter)) this.changed(item);
  }

  /** For use in a transaction: call `changed` on what it returns after. */
  closeOpen(
    filter: { taskId?: string; projectId?: string },
    which: (item: InboxItem) => boolean = () => true,
  ): InboxItem[] {
    const { inbox } = this.deps;
    return inbox
      .open(filter)
      .filter(
        (item) =>
          !item.dedupeKey.startsWith(UNDELIVERED) &&
          which(item) &&
          inbox.close(item.id, "resolved"),
      );
  }

  /** Give a person back the text a session refused. */
  undelivered(delivery: Delivery, reason: string): void {
    const { inbox, projects } = this.deps;
    if (!("text" in delivery) || delivery.actor.kind !== "user") return;
    const { id, taskId, projectId, orgId, actor } = delivery;
    const text = delivery.own ?? delivery.text;
    if (projectId && !projects.get(projectId)) return;
    const item: NewItem = {
      id: `itm_${id}`,
      orgId,
      ownerId: actor.userId,
      projectId,
      taskId,
      questionId: null,
      kind: "failure",
      dedupeKey: `${UNDELIVERED}${id}`,
      title: "Your message wasn't delivered",
      body: `${reason}\n\nYou wrote:\n\n${text}`,
      details: { why: "undelivered", message: text },
    };
    if (inbox.put(item) === "created") this.announce(item);
  }

  /** After the transaction that wrote it. */
  announce(item: NewItem): void {
    this.changed(item);
    this.push(item);
  }

  /** The item of a turn a coordinator follows: its report when there is one,
   * nothing while one may still come, else the agent's own. */
  private followed(
    task: TaskSnapshot,
    project: Project,
    item: TurnItem,
  ): TurnItem | undefined {
    const { projects, inbox, isComing, now = Date.now, tasks } = this.deps;
    const { state } = task;
    const details = {
      ...item.details,
      costUsd: spent(project, tasks.snapshots({ projectId: project.id })),
      ...((state === "failed" || state === "incomplete") && { ended: state }),
    };
    const turn = projects.event(endedKey(task));
    // Approved, no run will come. A plain result shows only when it answers
    // what the person wrote on their own.
    if (project.approvedAt && project.lifecycle === "active") {
      const known =
        item.kind === "result" &&
        !(turn && this.wroteOnOwn(project.id, task.taskId, turn.seq));
      return known ? undefined : { ...item, details };
    }
    // A brief or an answer of the coordinator's: one thing to read.
    const coordinators = inbox
      .open({ projectId: project.id })
      .some((i) => i.taskId === null);
    if (coordinators && task.state === "idle") return;
    const told = projects.event(reportKey(task))?.data;
    if (told) {
      const fields = told.fields as QuestionField[] | undefined;
      // The agent's questions give way to the coordinator's.
      const { report: _report, fields: _fields, why, ...rest } = details;
      const decisions = told.decisions as ProjectNote[] | undefined;
      const deepDive = told.deepDive as string | undefined;
      return {
        ...item,
        kind: fields
          ? "question"
          : why || state !== "idle"
            ? item.kind
            : "result",
        body: String(told.text),
        details: {
          ...rest,
          ...(decisions?.length && { decisions }),
          ...(deepDive && { deepDive }),
          agentMessage: listQuestions(task.lastReply),
          ...(fields && { report: true as const, fields }),
        },
      };
    }
    const own = { ...item, details };
    if (!turn) return own;
    // What a person says about a brief gives the coordinator its time again.
    const spoke = projects
      .eventsOf(project.id, { kinds: ["decision"], after: turn.seq })
      .filter((e) => e.actor.kind === "user" && e.taskId === null)
      .at(-1);
    // One that was shown is never taken back.
    const held =
      !inbox.get(item.id) &&
      now() - Date.parse((spoke ?? turn).at) < HOLD_MS &&
      isComing(project);
    if (held) return;
    const run = projects
      .eventsOf(project.id, { kinds: ["attempt"], after: turn.seq })
      .at(-1)?.data.outcome;
    const snapshots = tasks.snapshots({ projectId: project.id });
    const ownReport = isOverBudget(project, snapshots)
      ? ("budget" as const)
      : this.deps.isOutOfRuns(project)
        ? ("runs" as const)
        : run === "error" || run === "turn_cap"
          ? ("coordinator_failed" as const)
          : undefined;
    return { ...own, details: { ...details, ...(ownReport && { ownReport }) } };
  }

  /** Whether the last thing the session was told before a turn ended is the
   * person's own message: not a request to commit, nor an answer to what was
   * asked of them. */
  private wroteOnOwn(
    projectId: string,
    taskId: string,
    endSeq: number,
  ): boolean {
    const { projects, inbox } = this.deps;
    const approval = projects
      .eventsOf(projectId, { kinds: ["approved"] })
      .at(-1);
    const told = projects
      .eventsOf(projectId, {
        kinds: ["message", "decision"],
        after: approval?.seq,
      })
      .filter(
        (e) =>
          e.seq < endSeq &&
          e.taskId === taskId &&
          (e.actor.kind === "user"
            ? !e.data.dismissed
            : e.key?.startsWith(COMMIT_KEY)),
      )
      .at(-1);
    if (told?.actor.kind !== "user") return false;
    // A reply to a report is their own word too.
    return (
      told.kind === "message" ||
      inbox.get(String(told.data.itemId))?.kind === "result"
    );
  }

  private turnItem(
    task: TaskSnapshot,
    project?: Project,
  ): TurnItem | undefined {
    const title = project?.title ?? task.title;
    const { branch, headSha, diffStat, commitsAhead = 0 } = task.result ?? {};
    const git = { branch, headSha, diffStat, costUsd: task.costUsd };
    if (task.state === "idle" && task.turnCount > 0) {
      const asked = readQuestions(task.lastReply);
      const start = project?.startCommit;
      // Work no pull request we know of carries.
      const offerPullRequest =
        (!!diffStat ||
          commitsAhead > 0 ||
          (!!start && !!headSha && headSha !== start)) &&
        !(project && pullsOf(project).length > 0);
      const details = { ...git, ...(offerPullRequest && { offerPullRequest }) };
      return {
        id: turnItemId(task, "result"),
        kind: asked ? "question" : "result",
        dedupeKey: `result:${project?.id ?? task.taskId}`,
        title,
        body: asked?.body ?? task.lastReply,
        details: asked
          ? { ...details, report: true, fields: asked.fields }
          : details,
      };
    }
    if (task.state !== "failed" && task.state !== "incomplete") return;
    return {
      id: turnItemId(task, "failure"),
      kind: "failure",
      dedupeKey: `failure:${task.taskId}`,
      title,
      body:
        task.state === "failed"
          ? (failureText(task) ?? "The agent failed.")
          : `The agent stopped before it was done.\n\n${task.lastReply}`,
      details:
        task.state === "failed" && task.lastError
          ? { ...git, why: "error" }
          : git,
    };
  }

  /** After the transaction that wrote it. */
  changed(
    item: Pick<InboxItem, "id" | "projectId" | "taskId" | "orgId">,
  ): void {
    this.deps.hints.emit("inbox", { id: item.id, ...this.origin(item) });
  }

  /** Only for projects: tasks started over MCP don't push. */
  private push(item: NewItem): void {
    if (!item.projectId || !this.deps.inOrg(item.orgId, item.ownerId)) return;
    this.deps
      .notify([item.ownerId], {
        title: pushTitle(
          item,
          this.deps.projects.get(item.projectId)?.mode === "solo",
        ),
        path: `/inbox/${item.id}`,
        tag: item.dedupeKey,
      })
      .catch((err) => log.warn({ itemId: item.id, err }, "Push failed"));
  }

  // ── what people do ───────────────────────────────────────────────────────

  answer(
    item: InboxItem,
    { revision, answer }: AnswerInboxItemRequest,
    userId: string,
  ): void {
    const { inbox, projects, tasks, deliveries, inOrg } = this.deps;
    const stale = new ConflictError(
      "This item was answered, closed or changed since you opened it",
    );
    if (item.status !== "open" || item.revision !== revision) throw stale;
    const project = item.projectId ? projects.get(item.projectId) : undefined;
    // In a quick task too: what has no session is the coordinator's.
    if (project && !item.taskId) {
      this.answerCoordinator(item, project, { revision, answer }, userId);
      return;
    }
    const task = item.taskId ? tasks.snapshot(item.taskId) : undefined;
    if (!task) throw new ConflictError("There is no agent to answer");
    if (project) {
      assertCanWork(project, tasks, inOrg);
      assertOpen(project, task.taskId, this.deps);
    } else if (!inOrg(item.orgId, task.ownerId)) {
      throw new ConflictError(
        "The agent's owner is no longer in the organization",
      );
    }
    const { questionId } = item;
    const actor = { kind: "user" as const, userId };
    const base = {
      id: answerId(item.id),
      taskId: task.taskId,
      projectId: item.projectId,
      orgId: item.orgId,
      actor,
    };
    let delivery: Parameters<Deliveries["send"]>[0];
    let fields: ReturnType<typeof answeredFields> | undefined;
    if (answer.kind === "fields" && questionId) {
      const question = tasks
        .openQuestions({ sandboxId: task.sandboxId })
        .find((q) => q.questionId === questionId);
      if (!question) {
        if (inbox.close(item.id, "resolved")) this.changed(item);
        throw stale;
      }
      checkAnswer(question.fields, answer.values);
      fields = answeredFields(question.fields, answer.values);
      delivery = { ...base, questionId, values: answer.values };
    } else if (answer.kind === "fields" && item.details.report) {
      const asked = item.details.fields ?? [];
      checkAnswer(asked, answer.values);
      fields = answeredFields(asked, answer.values);
      const fromCoordinator = item.details.agentMessage !== undefined;
      const text = answersMessage(asked, answer.values, fromCoordinator);
      delivery = { ...base, text };
    } else if (answer.kind === "message") {
      const text = replyText(item, answer.text);
      delivery = { ...base, text, own: answer.text };
    } else {
      throw new ValidationError(`A ${item.kind} doesn't take this answer`);
    }
    transaction(() => {
      if (!inbox.close(item.id, "answered", { userId, answer, revision })) {
        throw stale;
      }
      if (!project) return;
      projects.addEvent(project.id, {
        kind: "decision",
        actor,
        taskId: task.taskId,
        data: {
          itemId: item.id,
          title: item.title,
          answer,
          ...(fields && { fields }),
        },
        key: base.id,
      });
      projects.update(project.id, { lifecycle: "active" });
    });
    this.changed(item);
    if (project) this.deps.hints.emit("projects", project);
    void deliveries.send(delivery);
  }

  /** An item of the project itself: the answer is stored, and wakes the
   * coordinator. Approving a brief puts what the item showed in force. */
  private answerCoordinator(
    item: InboxItem,
    project: Project,
    { revision, answer }: AnswerInboxItemRequest,
    userId: string,
  ): void {
    const { inbox, projects, tasks, inOrg, hints, wake } = this.deps;
    assertCanWork(project, tasks, inOrg);
    const review = item.kind === "review";
    if (answer.kind !== "message" && (!review || answer.kind === "fields")) {
      throw new ValidationError(`A ${item.kind} doesn't take this answer`);
    }
    const { options = [], proposedChecks } = item.details;
    const optionId = answer.kind === "approve" ? answer.optionId : undefined;
    const choice = options.find((o) => o.id === optionId)?.label;
    if (answer.kind === "approve" && !choice) {
      if (optionId !== undefined) throw new ValidationError("Unknown option");
      if (options.length > 0) throw new ValidationError("Pick an option");
    }
    const approved = answer.kind === "approve" && isBrief(item);
    const solo = project.mode === "solo";
    if (solo && !this.deps.coordinator) {
      throw new ConflictError("This server has no coordinator model");
    }
    if (solo && approved) this.assertCurrent(project.id);
    transaction(() => {
      if (!inbox.close(item.id, "answered", { userId, answer, revision })) {
        throw new ConflictError(
          "This item was answered, closed or changed since you opened it",
        );
      }
      projects.addEvent(project.id, {
        kind: approved ? "approved" : "decision",
        actor: { kind: "user", userId },
        data: {
          itemId: item.id,
          title: item.title,
          answer,
          ...(choice && { choice }),
          ...(approved && { checks: proposedChecks }),
        },
        key: answerId(item.id),
      });
      projects.update(project.id, {
        lifecycle: "active",
        ...(approved && {
          approvedAt: new Date().toISOString(),
          checks: JSON.stringify(proposedChecks),
          ...(!solo && { phase: "build" }),
        }),
      });
    });
    this.changed(item);
    hints.emit("projects", project);
    wake(project.id);
  }

  /** A quick task's brief is out of date once a turn changed the checkout. */
  private assertCurrent(projectId: string): void {
    const { projects, tasks, deliveries } = this.deps;
    const task = tasks.snapshot(projects.soloTaskId(projectId));
    if (task?.held && task.queuedMessages > 0) {
      throw new ConflictError(
        "The agent was stopped with your message still waiting: write to it again, then approve once it has answered",
      );
    }
    if (
      task &&
      (isBusy(task) ||
        task.queuedMessages > 0 ||
        deliveries.isPending(task.taskId) ||
        // Its turn's work isn't read yet.
        (task.turnCount > 0 && !projects.hasEvent(endedKey(task))))
    ) {
      throw new ConflictError(
        "The agent is still working on your message: approve once it has answered",
      );
    }
    const brief = projects.eventsOf(projectId, { kinds: ["brief"] }).at(-1);
    const turn = lastWork(projects, projectId, brief?.seq);
    const { work } = turn?.data ?? {};
    if (turn && (work === undefined || work !== brief?.data.work)) {
      throw new ConflictError(
        "The work changed since this plan was written: send it back to have it written again",
      );
    }
  }

  /** Take over an item nobody claimed. Its owner may take it back. */
  claim(item: InboxItem, userId: string): InboxItem {
    const { inbox } = this.deps;
    if (item.status === "open" && item.ownerId === userId) return item;
    const { ownerId } = this.origin(item);
    const from = ownerId === userId ? item.ownerId : ownerId;
    if (!inbox.claim(item.id, from, userId)) {
      throw new ConflictError("Someone else claimed or closed this item");
    }
    const claimed = inbox.get(item.id);
    if (!claimed) throw new NotFoundError("InboxItem", item.id);
    this.changed(claimed);
    return claimed;
  }

  /** A coordinator hears that its question gets no answer. A project that has
   * nothing else going on than what is dismissed stops. */
  dismiss(item: InboxItem, userId: string): void {
    const { inbox, projects, tasks, hints, wake, isWorking } = this.deps;
    const found = item.projectId ? projects.get(item.projectId) : undefined;
    const withdraws =
      found?.mode === "solo" &&
      !!found.approvedAt &&
      item.dedupeKey === adoptKey(found.id);
    const project =
      found && (found.mode === "coordinated" || !item.taskId || withdraws)
        ? found
        : undefined;
    const closed = transaction(() => {
      if (!inbox.close(item.id, "dismissed", { userId })) return false;
      if (!project) return true;
      const { id } = project;
      const actor = { kind: "user" as const, userId };
      if (withdraws) withdrawApproval(projects, id, actor);
      if (withdraws || item.kind === "review" || item.kind === "question") {
        projects.addEvent(id, {
          kind: "decision",
          actor,
          // Without one, a quick task's coordinator is woken.
          ...(item.taskId && !withdraws && { taskId: item.taskId }),
          data: {
            itemId: item.id,
            title: item.title,
            dismissed: true,
            ...(item.details.why && { why: item.details.why }),
          },
        });
      } else if (
        item.kind === "failure" &&
        !item.taskId &&
        !tasks.snapshots({ projectId: id }).some(isBusy) &&
        !isWorking(id)
      ) {
        storeStop(project, userId, this.deps);
      }
      return true;
    });
    if (!closed) return;
    this.changed(item);
    if (!project) {
      // Done with the session's answer: an approved plan may start.
      if (found?.mode === "solo" && found.approvedAt) {
        hints.emit("projects", found);
        wake(found.id);
      }
      return;
    }
    if (projects.get(project.id)?.lifecycle === "stopped") {
      // As with Stop: a word to the coordinator must not send what waits.
      for (const { taskId } of tasks.snapshots({ projectId: project.id })) {
        void tasks.cancelTurn(taskId, "hold");
      }
    }
    hints.emit("projects", project);
    wake(project.id);
  }
}
