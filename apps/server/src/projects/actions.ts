/**
 * What the coordinator's model can do, bound to one project and one run. The
 * model reads what agents write, so take every input for hostile: each rule is
 * checked here, against what is stored now, and a refusal says why. Nothing
 * here approves, or touches the checks in force, the budget, the mission or
 * the owner.
 */
import {
  PROJECT_LIMITS,
  type ProjectChecks,
  ProjectChecksSchema,
  type ProjectNote,
} from "@atelier/spec";
import { Value } from "@sinclair/typebox/value";
import type { ProjectTasks, TaskSnapshot } from "../sessions/index.ts";
import {
  ConflictError,
  NotFoundError,
  ValidationError,
} from "../shared/errors.ts";
import { safeNanoid } from "../shared/lib/id.ts";
import type {
  ActionResult,
  CoordinatorActions,
  Recap,
} from "./coordinator/contract.ts";
import type { Deliveries } from "./deliveries.ts";
import type { Hints } from "./hints.ts";
import { type InboxService, reportKey, turnItemId } from "./inbox.service.ts";
import type { InboxItem, InboxStore, NewItem } from "./inbox.store.ts";
import { branchName, type Integration } from "./integration.ts";
import {
  briefItem,
  brokenChecksId,
  commandList,
  isBrief,
  lostKey,
  openReview,
  projectItem,
  resultKey,
} from "./items.ts";
import { titleOf } from "./launch.ts";
import {
  lastStart,
  type MissionState,
  readMission,
  refuseFinish,
  refuseMessage,
  refuseSession,
  startGate,
} from "./missions.ts";
import {
  type Project,
  type ProjectStore,
  transaction,
} from "./project.store.ts";
import { takenOffMessage } from "./prompts.ts";
import { listQuestions, questionFields } from "./questions-block.ts";
import { assertVisible, findRepo, HIDDEN, resolveChecks } from "./repos.ts";
import { endedKey } from "./restarts.ts";
import {
  brokenOnBase,
  changedRepos,
  checksOf,
  decisionsSince,
  hasPassed,
  hasUnopenedWork,
  type IntegrationRecord,
  idleSends,
  isSettled,
  lastWork,
  neverStartedKey,
  ofRepo,
  type ProjectSession,
  type Roster,
  ranBeside,
  readRoster,
  repoChecks,
  repoDirs,
  repoName,
  repoOf,
  reposOf,
  requestKey,
  runCommands,
  type SessionRequest,
  sameChecks,
  sameCommands,
  unchangedSends,
} from "./roster.ts";
import type { ProjectSandboxes } from "./sandboxes.ts";
import { isBusy, isOverBudget, spent } from "./status.ts";

const COORDINATOR = { kind: "coordinator" } as const;
/** Said in the result, next to work it goes without. */
const WHY_LEFT_OUT: Partial<Record<string, string>> = {
  conflict: "conflicts with the mission's branch",
  check_failed: "its checks fail",
  environment: "the checks couldn't run",
  uncommitted: "it isn't committed",
};
const TEXT_CHARS = 50_000;
const LABEL_CHARS = 200;
/** Of a note and of each part of a recap. */
const LINE_CHARS = 200;
const MAX_POINTS = 4;
const MAX_OPTIONS = 10;
const MAX_GAP_LINES = 10;
/** Messages in a row without any change to the work. */
const MAX_UNCHANGED = 10;
/** Sessions started and messages sent in a row without anything moving, in a
 * planned project. */
const MAX_IDLE = 20;
/** Beside the session of a quick task. */
const MAX_EXPLORERS = PROJECT_LIMITS.parallelSessions - 1;
/** What an answer to a question can carry. */
const ANSWER_CHARS = 2_000;

export interface ActionsDeps {
  tasks: ProjectTasks;
  projects: ProjectStore;
  inboxStore: InboxStore;
  inbox: InboxService;
  deliveries: Deliveries;
  sandboxes: Pick<ProjectSandboxes, "prepare" | "cwd">;
  integration: Integration;
  hints: Hints;
  inOrg: (orgId: string, userId: string) => boolean;
  wake: (projectId: string) => Promise<void>;
}

function required(name: string, text: string, max = TEXT_CHARS): string {
  const trimmed = text.trim();
  if (!trimmed) throw new ValidationError(`The ${name} is empty`);
  if (trimmed.length > max) {
    throw new ValidationError(`The ${name} is over ${max} characters`);
  }
  return trimmed;
}

function oneLine(name: string, text: string): string {
  const line = required(name, text, LINE_CHARS);
  if (/[\r\n\u2028\u2029]/.test(line)) {
    throw new ValidationError(`The ${name} has to be one line`);
  }
  assertVisible(name, line);
  return line;
}

/** As the `message` event keeps it; `text` is what a person reads first. */
function readRecap({ outcome, points = [], deepDive }: Recap) {
  if (points.length > MAX_POINTS) {
    throw new ValidationError(`${MAX_POINTS} points at most`);
  }
  const said = oneLine("outcome", outcome);
  const list = points.map((point) => oneLine("point", point));
  const long = deepDive?.trim();
  assertVisible("deep dive", long);
  return {
    outcome: said,
    points: list,
    ...(long && { deepDive: required("deep dive", long) }),
    text: [
      said,
      ...(list.length > 0 ? [list.map((p) => `- ${p}`).join("\n")] : []),
    ].join("\n\n"),
  };
}

/** A session's question can be long: a note keeps its start. */
function clipLine(text: string): string {
  const line = text.replace(/\s+/g, " ").replace(HIDDEN, "").trim();
  return line.length > LINE_CHARS ? `${line.slice(0, LINE_CHARS - 1)}…` : line;
}

/** What follows a long blank gap is easily missed by who approves it. */
function assertNoGap(brief = ""): void {
  let empty = 0;
  for (const line of brief.split("\n")) {
    empty = /[\p{L}\p{N}]/u.test(line.replaceAll("&nbsp;", "")) ? 0 : empty + 1;
    if (empty > MAX_GAP_LINES) {
      throw new ValidationError(
        `The brief has more than ${MAX_GAP_LINES} lines in a row without a word: close the gap`,
      );
    }
  }
}

export function createActions(
  deps: ActionsDeps,
  projectId: string,
  since: number,
  signal: AbortSignal,
): CoordinatorActions {
  const { tasks, projects, inboxStore, inbox, deliveries, integration } = deps;
  let ended = false;

  /** The project as it is now, if this run may still act on it. */
  function current(go = false): {
    project: Project;
    roster: Roster;
    mission: MissionState;
  } {
    if (ended || signal.aborted) throw new ConflictError("The run has ended");
    const project = projects.get(projectId);
    if (
      project?.lifecycle !== "active" ||
      (!go && project.mode !== "coordinated")
    ) {
      throw new ConflictError("The project was stopped");
    }
    if (project.mode === "solo" && project.approvedAt) {
      throw new ConflictError("The brief is approved: end your run");
    }
    if (!deps.inOrg(project.orgId, project.ownerId)) {
      throw new ConflictError(
        "The project's owner is no longer in the organization",
      );
    }
    return {
      project,
      roster: readRoster(project, deps),
      mission: readMission(projectId, projects),
    };
  }

  function assertUnspoken(sessionId: string): void {
    const spokenTo = projects
      .eventsOf(projectId, { kinds: ["message", "decision"], after: since })
      .some((e) => e.actor.kind === "user" && e.taskId === sessionId);
    if (spokenTo) {
      throw new ConflictError(
        "A person has just written to this session: let it answer first",
      );
    }
  }

  const itemsOf = (task: TaskSnapshot) =>
    (["result", "failure"] as const).flatMap(
      (kind) => inboxStore.get(turnItemId(task, kind)) ?? [],
    );

  /** A quick task's coordinator acts on the turn it read, and on no other. */
  function assertSeen(task: TaskSnapshot): void {
    if (task.state === "cancelled") {
      throw new ConflictError(
        "A person cancelled this session: nothing more until they speak",
      );
    }
    const ended = projects.event(endedKey(task));
    if (!isBusy(task) && (!ended || ended.seq > since)) {
      throw new ConflictError(
        "A turn ended that you haven't read: end your run, you are run again with it",
      );
    }
  }

  /** Done, answered or claimed: the person has it now. */
  function assertNotTaken({ ownerId }: Project, task: TaskSnapshot): void {
    const taken = itemsOf(task).some(
      (item) =>
        item.status === "dismissed" ||
        item.status === "answered" ||
        item.ownerId !== ownerId,
    );
    if (taken) {
      throw new ConflictError("The person took this over: send nothing more");
    }
  }

  const openBrief = () => {
    const open = openReview(inboxStore, projectId);
    return open && isBrief(open);
  };

  /** What a quick task's coordinator may still send. */
  function assertGoesOn(project: Project, { task }: ProjectSession): void {
    if (!task) return;
    assertSeen(task);
    assertNotTaken(project, task);
    if (openBrief()) {
      throw new ConflictError(
        "The brief waits for a person's approval: no new work before it",
      );
    }
    if (unchangedSends(projects, projectId).count >= MAX_UNCHANGED) {
      throw new ConflictError(
        `Your last ${MAX_UNCHANGED} messages changed nothing in the work: send no more, use report to tell the person where it stands`,
      );
    }
  }

  /** A quick task's brief is read in place of the turn's report, and its
   * approval starts from what the checkout holds. */
  async function assertPlannable(): Promise<void> {
    const check = () => {
      const { project, roster } = current(true);
      const [session] = roster.sessions;
      const task = session?.task;
      if (!project.repoUrl) {
        throw new ConflictError(
          "There is no repository, and a planned project needs one: go on with this session, or report",
        );
      }
      if (!session || !task) {
        throw new ConflictError("There is no session to plan from");
      }
      assertUnspoken(task.taskId);
      assertSeen(task);
      assertNotTaken(project, task);
      if (isAtWork(session)) {
        throw new ConflictError(
          "The session is working or has a message on its way: propose it when its turn has ended, you are run again then",
        );
      }
      if (projects.hasEvent(reportKey(task))) {
        throw new ConflictError(
          "This turn was reported already: the person has your report. Propose it after a later turn",
        );
      }
      return task;
    };
    const { sandboxId, cwd: repoDir } = check();
    await deps.sandboxes.prepare(sandboxId, []);
    const repo = { sandboxId, projectId, repoDir };
    const read = await integration.adoptCheckout(repo);
    if (read.outcome === "dirty") {
      throw new ConflictError(
        `The checkout has uncommitted work in ${read.files.join(", ")}: have the session commit it first (message_session), then propose the brief`,
      );
    }
    if (read.outcome === "environment") {
      throw new ConflictError(
        `The checkout can't be read: ${read.step}: ${read.detail}`,
      );
    }
    check();
  }

  function allow(refused: string | undefined): void {
    if (refused) throw new ConflictError(refused);
  }

  function assertMoving(): void {
    if (idleSends(projects, projectId).count >= MAX_IDLE) {
      throw new ConflictError(
        `Your last ${MAX_IDLE} starts and messages moved nothing: no build changed its work, nothing was merged and the person said nothing. Ask the person with ask_human, or call finish`,
      );
    }
  }

  function sessionOf({ sessions }: Roster, id: string): ProjectSession {
    const session = sessions.find((s) => s.taskId === id);
    if (!session) throw new NotFoundError("Session", id.slice(0, 100));
    return session;
  }

  /** It works, or will once a message reaches it. */
  const isAtWork = (session: ProjectSession) =>
    isBusy(session) ||
    (session.task?.queuedMessages ?? 0) > 0 ||
    deliveries.isPending(session.taskId);

  /** Room for one more turn, in dollars and in sessions. */
  function assertRoom(project: Project, { sessions }: Roster): void {
    if (isOverBudget(project, tasks.snapshots({ projectId }))) {
      throw new ConflictError(
        "The budget is spent: only a person can raise it",
      );
    }
    const busy = sessions.filter(isAtWork).length;
    if (busy >= PROJECT_LIMITS.parallelSessions) {
      throw new ConflictError(
        `${busy} sessions are working already: wait for one to end its turn`,
      );
    }
  }

  function assertExplorerRoom({ sessions }: Roster): void {
    if (sessions.slice(1).filter(isAtWork).length >= MAX_EXPLORERS) {
      throw new ConflictError(
        `${MAX_EXPLORERS} explorers at most work beside the first session: wait for one to end its turn`,
      );
    }
  }

  /** The person's result no longer holds once work goes on. That of a
   * mission's last round does, until the next one has its own. */
  const closeResult = ({ round }: MissionState) =>
    inbox.closeOpen(
      { projectId },
      (item) => !round && item.dedupeKey === resultKey(projectId),
    );

  function done(project: Project, closed: InboxItem[] = []): void {
    for (const item of closed) inbox.changed(item);
    deps.hints.emit("projects", project);
    void deps.wake(projectId);
  }

  /** After the transaction that wrote it. */
  function show(item: NewItem, was: ReturnType<InboxStore["put"]>): void {
    if (was === "created") inbox.announce(item);
    else if (was === "updated") inbox.changed(item);
  }

  return {
    async startSession(input): Promise<ActionResult> {
      const { role, title, prompt } = input;
      const { project, roster, mission } = current(true);
      if (!["explore", "build", "review"].includes(role)) {
        throw new ValidationError("The role is explore, build or review");
      }
      const go = project.mode === "solo";
      if (go) {
        if (role !== "explore") {
          throw new ConflictError(
            "A quick task takes explorers only, which change no file. To have work built side by side, propose a brief with update_brief first: once a person approves it, the project is a planned one",
          );
        }
        const [first] = roster.sessions;
        if (!first?.task) {
          throw new ConflictError("The session hasn't started yet");
        }
        assertGoesOn(project, first);
        assertExplorerRoom(roster);
      } else assertMoving();
      assertRoom(project, roster);
      if (role !== "explore" && !project.approvedAt) {
        throw new ConflictError(
          `A ${role} session needs an approved brief: use update_brief`,
        );
      }
      const repo =
        input.repo === undefined
          ? undefined
          : findRepo(project, roster, input.repo);
      if (repo && role !== "explore") {
        const named = repoName(project, roster, repo);
        if (!reposOf(checksOf(project)).includes(repo)) {
          throw new ConflictError(
            `${named} is not in the project yet: add it with its commands to "others" in proposed_done_when of update_brief, for a person to approve`,
          );
        }
        if (role === "review" && !changedRepos(roster).has(repo)) {
          throw new ConflictError(
            `No work was merged in ${named}: there is nothing to review`,
          );
        }
      }
      allow(refuseSession(mission, roster, role, repo));
      const name = titleOf(required("title", title), "Session");
      const builder =
        role === "explore"
          ? undefined
          : 1 + Math.max(0, ...roster.sessions.map((s) => s.builder ?? 0));
      const taskId = `tsk_${safeNanoid()}`;
      const data: SessionRequest = {
        role,
        title: name,
        text: role === "review" ? "" : required("prompt", prompt ?? ""),
        ...(builder && { builder }),
        ...(repo && { repo }),
      };
      const closed = transaction(() => {
        projects.addEvent(projectId, {
          kind: "message",
          actor: COORDINATOR,
          taskId,
          data,
          key: requestKey(taskId),
        });
        if (role !== "explore") projects.update(projectId, { phase: role });
        // A quick task's item is about its first session, which goes on.
        return go ? [] : closeResult(mission);
      });
      done(project, closed);
      return {
        text:
          role === "review"
            ? `Starting review ${taskId}. Its prompt is written from the brief and what the person said since.`
            : `Starting ${role} session ${taskId}.`,
      };
    },

    async messageSession({ sessionId, text }): Promise<ActionResult> {
      const { project, roster, mission } = current(true);
      const session = sessionOf(roster, sessionId);
      allow(refuseMessage(mission, session));
      if (project.mode === "solo") {
        const [first = session] = roster.sessions;
        assertGoesOn(project, first);
        if (session !== first) {
          if (session.task) assertSeen(session.task);
          if (!isAtWork(session)) assertExplorerRoom(roster);
        }
      } else assertMoving();
      // It can only wake a reviewer for a person's message, in our words.
      const reviewer = session.role === "review";
      const message = reviewer
        ? "Go on with the review."
        : required("text", text);
      if (reviewer && !session.task?.queuedMessages) {
        throw new ConflictError(
          "A reviewer hears nothing from you: start another review instead",
        );
      }
      if (session.role === "build" && !project.approvedAt) {
        throw new ConflictError(
          "The brief waits for a person's approval: no new work before it",
        );
      }
      if (!session.task) {
        throw new ConflictError(
          session.pending
            ? "The session hasn't started yet"
            : "The session is gone: start another one",
        );
      }
      assertUnspoken(sessionId);
      if (!isAtWork(session)) assertRoom(project, roster);
      const id = `message:${safeNanoid()}`;
      const closed = transaction(() => {
        projects.addEvent(projectId, {
          kind: "message",
          actor: COORDINATOR,
          taskId: sessionId,
          data: { text: message },
          key: id,
        });
        // A quick task's item closes once the turn starts: it may never.
        return project.mode === "solo" ? [] : closeResult(mission);
      });
      void deliveries.send({
        id,
        taskId: sessionId,
        projectId,
        orgId: project.orgId,
        actor: COORDINATOR,
        text: message,
      });
      done(project, closed);
      return {
        text: reviewer
          ? "It goes on with the person's message, without your text: a reviewer hears nothing from you. You are run again when its turn ends."
          : "Sent. You are run again when its turn ends.",
      };
    },

    async stopSession({ sessionId }): Promise<ActionResult> {
      const { project, roster } = current();
      const session = sessionOf(roster, sessionId);
      const { task, pending, role } = session;
      transaction(() => {
        if (pending) {
          projects.addEvent(projectId, {
            kind: "session_ended",
            actor: COORDINATOR,
            taskId: sessionId,
            data: { state: "cancelled" },
            key: neverStartedKey(sessionId),
          });
        } else if (role === "build" && task && !isSettled(session)) {
          projects.addEvent(projectId, {
            kind: "integration",
            actor: COORDINATOR,
            taskId: sessionId,
            data: {
              state: "dropped",
              turn: task.turnCount,
              givenUp: true,
              repo: session.repo,
              text: `Stopped "${session.title}": its last work is not merged`,
            },
          });
        }
      });
      if (task) await tasks.cancelTurn(sessionId, "drop");
      done(project);
      const unread = (tasks.snapshot(sessionId)?.queuedMessages ?? 0) > 0;
      return {
        text: [
          role === "build" && !isSettled(session)
            ? "Stopped. What it did since its last merge is left out, unless you message it again."
            : "Stopped.",
          ...(unread
            ? [
                "A person's message to it is still unread, so it counts as working: message it to have both read.",
              ]
            : []),
        ].join(" "),
      };
    },

    async note({ note, title, detail }): Promise<ActionResult> {
      const { project } = current(true);
      if (note !== "decision" && note !== "progress") {
        throw new ValidationError("A note is a decision or progress");
      }
      const data: ProjectNote = {
        note,
        title: oneLine("title", title),
        ...(detail?.trim() && { detail: oneLine("detail", detail) }),
      };
      projects.addEvent(projectId, {
        kind: "note",
        actor: COORDINATOR,
        data: { ...data },
      });
      deps.hints.emit("projects", project);
      return { text: "Noted." };
    },

    async report({ questions = [], ...input }): Promise<ActionResult> {
      const { project, roster } = current(true);
      const [session] = roster.sessions;
      const task = session?.task;
      if (project.mode !== "solo" || !session || !task) {
        throw new ConflictError("There is no session to report on");
      }
      const recap = readRecap(input);
      const fields =
        questions.length > 0 ? questionFields(questions) : undefined;
      if (questions.length > 0 && !fields) {
        throw new ValidationError(
          "10 questions at most, none empty, and no empty option",
        );
      }
      assertUnspoken(task.taskId);
      assertSeen(task);
      if (openBrief()) {
        throw new ConflictError(
          "A brief waits for the person, and they read nothing else: send it again with update_brief if it has changed",
        );
      }
      if (projects.hasEvent(reportKey(task))) {
        throw new ConflictError("This turn was reported already");
      }
      if (itemsOf(task).length > 0) {
        // What an explorer found after it showed still reaches them.
        const learned = projects
          .eventsOf(projectId, {
            kinds: ["session_ended"],
            after: projects.event(endedKey(task))?.seq,
          })
          .some((e) => e.taskId !== task.taskId);
        if (!learned) {
          throw new ConflictError(
            "The person already has the agent's own report",
          );
        }
        assertNotTaken(project, task);
        if (itemsOf(task).some((item) => item.details.fields)) {
          throw new ConflictError(
            "The person may be answering the questions of the report they have: leave it as it is. What the explorer found stays readable in its own session",
          );
        }
      }
      if (isAtWork(session)) {
        throw new ConflictError(
          "The session is working: you are run again when its turn ends",
        );
      }
      projects.addEvent(projectId, {
        kind: "message",
        actor: COORDINATOR,
        taskId: task.taskId,
        data: {
          ...recap,
          decisions: decisionsSince(projects, projectId),
          reply: true,
          report: true,
          ...(fields && { fields }),
        },
        key: reportKey(task),
      });
      ended = true;
      done(project);
      return { text: "The person has your report.", ends: true };
    },

    async readSession({ sessionId }): Promise<ActionResult> {
      const { project, roster } = current(true);
      const { title, role, state, error, branch, repo, task, integrations } =
        sessionOf(roster, sessionId);
      const { diffStat } = task?.result ?? {};
      const merge = integrations.at(-1);
      return {
        text: [
          `${role} "${title}", ${state}${branch ? `, on ${branch}` : ""}${repo ? ` of ${repoName(project, roster, repo)}` : ""}`,
          ...(error ? [`Error: ${error}`] : []),
          ...(merge ? [`Merge: ${merge.text}`] : []),
          ...(diffStat ? [`Not committed: ${diffStat}`] : []),
          `Its last report:\n${task?.lastReply || "(none)"}`,
        ].join("\n"),
      };
    },

    async answerSession({ questionId, answer }): Promise<ActionResult> {
      const { project, roster } = current(true);
      const question = tasks
        .openQuestions({ sandboxId: project.sandboxId ?? "" })
        .find((q) => q.questionId === questionId);
      const session = roster.sessions.find(
        (s) => s.taskId === question?.taskId,
      );
      const task = session?.task;
      if (!question || !task) {
        throw new ConflictError(
          "No such question is open: it was answered or withdrawn",
        );
      }
      if (!question.askHuman) {
        throw new ConflictError("Only the person answers this one");
      }
      if (question.status !== "holding" || task.state === "cancelled") {
        throw new ConflictError(
          "The session no longer waits for this answer: it is the person's to give",
        );
      }
      assertUnspoken(task.taskId);
      // Once shown, they may be writing their answer.
      if (inboxStore.get(`itm_${questionId}`)) {
        throw new ConflictError(
          "The person has this question already: leave it to them",
        );
      }
      if (isOverBudget(project, tasks.snapshots({ projectId }))) {
        throw new ConflictError(
          "The budget is spent: only a person can raise it",
        );
      }
      if (project.mode !== "solo") assertMoving();
      else if (unchangedSends(projects, projectId).count >= MAX_UNCHANGED) {
        throw new ConflictError(
          `Your last ${MAX_UNCHANGED} messages changed nothing in the work: leave this question to the person`,
        );
      }
      const [field, ...more] = question.fields;
      if (!field || more.length > 0) {
        throw new ConflictError("Only the person answers this one");
      }
      const given = required("answer", answer, ANSWER_CHARS);
      const { options } = field;
      const picked = options?.find(
        (o) => o.value === given || o.label === given,
      );
      if (options && !picked) {
        throw new ValidationError(
          `Answer with one of the options: ${options.map((o) => o.value).join(" | ")}`,
        );
      }
      const value = picked?.value ?? given;
      const said = picked?.label ?? given;
      await tasks.answer({
        questionId,
        values: { [field.key]: value },
        actor: COORDINATOR,
      });
      projects.addEvent(projectId, {
        kind: "note",
        actor: COORDINATOR,
        taskId: task.taskId,
        data: {
          note: "decision",
          title: clipLine(question.text),
          detail: clipLine(said),
          questionId,
        },
        key: `answered:${questionId}`,
      });
      done(project);
      return { text: "Answered. The session goes on with it." };
    },

    async askHuman({ question, document, options = [] }) {
      const { project } = current();
      const open = openReview(inboxStore, projectId);
      if (open && isBrief(open)) {
        throw new ConflictError(
          "The brief waits for a person: one question at a time",
        );
      }
      const asked = required("question", question);
      if (options.length > MAX_OPTIONS) {
        throw new ValidationError(`${MAX_OPTIONS} options at most`);
      }
      const item = projectItem(project, {
        id: open?.id ?? `itm_${safeNanoid()}`,
        kind: "review",
        dedupeKey: `review:${projectId}`,
        title: titleOf(asked, "Question"),
        body: [
          asked,
          ...(document ? [required("document", document)] : []),
        ].join("\n\n"),
        details: {
          options: options.map(({ label, recommended }, i) => ({
            id: String(i + 1),
            label: required("label of an option", label, LABEL_CHARS),
            ...(recommended && { recommended }),
          })),
        },
      });
      const was = transaction(() => {
        projects.addEvent(projectId, {
          kind: "message",
          actor: COORDINATOR,
          data: { text: asked },
        });
        return inboxStore.put(item);
      });
      ended = true;
      show(item, was);
      done(project);
      return { text: "Asked. You are run again with the answer.", ends: true };
    },

    async updateBrief({ brief, plan, proposedChecks }) {
      if (current(true).project.mode === "solo") await assertPlannable();
      const { project, roster } = current(true);
      const go = project.mode === "solo";
      const task = go ? roster.sessions[0]?.task : undefined;
      const open = openReview(inboxStore, projectId);
      const text =
        brief === undefined ? project.brief : required("brief", brief);
      if (plan !== undefined && plan.length > TEXT_CHARS) {
        throw new ValidationError(`The plan is over ${TEXT_CHARS} characters`);
      }
      if (
        proposedChecks !== undefined &&
        !Value.Check(ProjectChecksSchema, proposedChecks)
      ) {
        throw new ValidationError(
          `The checks are ${PROJECT_LIMITS.checks} commands at most, of ${PROJECT_LIMITS.commandChars} characters, for ${PROJECT_LIMITS.otherRepos} other repos at most`,
        );
      }
      assertVisible("brief", brief);
      assertNoGap(brief);
      assertVisible("setup command", proposedChecks?.setup);
      for (const command of proposedChecks?.commands ?? []) {
        assertVisible(`check "${command}"`, command);
      }
      const checks: ProjectChecks = proposedChecks
        ? resolveChecks(project, roster, proposedChecks)
        : (open?.details.proposedChecks ?? checksOf(project));
      const same =
        text === project.brief && sameChecks(checks, checksOf(project));
      const approval =
        (brief !== undefined || proposedChecks !== undefined) &&
        !(project.approvedAt && same);
      if (!approval) {
        if (plan === undefined) return { text: "Nothing changed." };
        projects.update(projectId, { plan });
        done(project);
        return { text: "The plan is saved. The brief is unchanged." };
      }
      if (open && !isBrief(open)) {
        throw new ConflictError(
          "Your question waits for a person: one question at a time",
        );
      }
      if (!text) throw new ValidationError("Write the brief first");
      const answered = projects
        .eventsOf(projectId, { kinds: ["approved", "decision"], after: since })
        .some(
          // A mission that is set answers nothing, and wakes nobody.
          ({ actor, taskId, data }) =>
            actor.kind === "user" && !taskId && data.mission === undefined,
        );
      if (answered) {
        throw new ConflictError(
          "A person has just answered: end your run, you are run again with it",
        );
      }
      const item = briefItem(
        { ...project, brief: text },
        open?.id ?? `itm_${safeNanoid()}`,
        checks,
        roster,
      );
      if (task) item.details.agentMessage = listQuestions(task.lastReply);
      const inForce = reposOf(checksOf(project));
      // The first brief only, and never one a person was shown.
      const alone =
        project.autonomy === "high" &&
        // A blank or commented out command checks nothing.
        checks.commands.some((c) => /^\s*[^\s#]/m.test(c)) &&
        reposOf(checks).every((repo) => inForce.includes(repo)) &&
        projects.eventsOf(projectId, { kinds: ["brief", "approved"] })
          .length === 0;
      // It would go on over what they just told it, or a session.
      const written =
        alone &&
        projects
          .eventsOf(projectId, { kinds: ["message", "decision"], after: since })
          .some(
            ({ actor, data }) =>
              actor.kind === "user" && data.mission === undefined,
          );
      if (written) {
        throw new ConflictError(
          "A person has just answered: end your run, you are run again with it",
        );
      }
      const { was, closed } = transaction(() => {
        projects.update(projectId, {
          brief: text,
          ...(plan !== undefined && { plan }),
          approvedAt: alone ? new Date().toISOString() : null,
          ...(alone && { checks: JSON.stringify(checks) }),
          ...(!go && { phase: alone ? "build" : "decide" }),
        });
        projects.addEvent(projectId, {
          kind: "brief",
          actor: COORDINATOR,
          data: {
            title: item.title,
            proposedChecks: checks,
            rewritten: text !== project.brief,
            // What the checkout held: approval is refused once it changed.
            ...(task && { work: lastWork(projects, projectId)?.data.work }),
          },
        });
        if (alone) {
          projects.addEvent(projectId, {
            kind: "approved",
            actor: COORDINATOR,
            data: { title: item.title, checks },
          });
        }
        return {
          was: alone ? ("unchanged" as const) : inboxStore.put(item),
          // One thing to read: a report of the agent's that showed goes.
          closed: task
            ? inbox.closeOpen(
                { projectId },
                (i) => i.id === turnItemId(task, "result"),
              )
            : [],
        };
      });
      ended = true;
      show(item, was);
      done(project, closed);
      if (alone) {
        return {
          text: "The brief is in force without waiting for the person. You are run again to go on.",
          ends: true,
        };
      }
      return {
        text: "Sent for approval. You are run again with the answer.",
        ends: true,
      };
    },

    async finish(input): Promise<ActionResult> {
      const recap = readRecap(input);
      const assertReady = () => {
        const { project, roster, mission } = current();
        allow(refuseFinish(mission));
        if (openReview(inboxStore, projectId)) {
          throw new ConflictError("A question still waits for a person");
        }
        const busy = roster.sessions.find(isAtWork);
        if (busy) {
          throw new ConflictError(
            isBusy(busy) || deliveries.isPending(busy.taskId)
              ? `Session ${busy.taskId} is still working`
              : `Session ${busy.taskId} has an unread message: message it to have that read, or stop it to drop what you wrote`,
          );
        }
        const loose = roster.sessions.find(
          (s) => s.role === "build" && !isSettled(s),
        );
        if (loose) {
          throw new ConflictError(
            `The work of session ${loose.taskId} isn't merged: wait for the merge, message it, or stop it to leave its work out`,
          );
        }
        return { project, roster, mission };
      };
      const {
        project: before,
        roster: known,
        mission: measured,
      } = assertReady();
      const { sandboxId } = before;
      if (!sandboxId) throw new ConflictError("There is no sandbox");
      await deps.sandboxes.prepare(sandboxId, []);
      const repoDir = await deps.sandboxes.cwd(sandboxId, before);
      const repo = { sandboxId, projectId, repoDir };
      const gate = startGate(measured);
      const restored = gate && (await integration.restore(repo, gate));
      /** Of each repo whose project branch has to pass its checks. */
      const heads = new Map<string | undefined, string>();
      /** Of each repo that stands next to the others when they are checked. */
      const standing = new Map<string | undefined, string>();
      /** Somebody else than the server moved these. */
      const moved: string[] = [];
      const lost: string[] = [];
      let mainHead: string | undefined;
      const changed = changedRepos(known);
      const covered = reposOf(checksOf(before));
      for (const { repo: url, dir, folder } of repoDirs(known)) {
        const { base, merged, strays } = repoOf(known, url);
        if (url && !base) continue;
        const branch = await integration.readProjectBranch({
          ...repo,
          repoDir: url ? dir : repoDir,
        });
        const where = ofRepo(before, known, checksOf(before), url);
        if (branch.outcome === "environment") {
          throw new ConflictError(
            `The project branch${where} can't be read: ${branch.detail}`,
          );
        }
        const left = merged?.head ?? base;
        if (branch.outcome === "lost" && changed.has(url)) {
          lost.push(
            `${repoName(before, known, url)}, in ${url ? dir : repoDir}: ${branchName(projectId, "main")} was at ${left}`,
          );
          continue;
        }
        // Without merged work, one that is gone is as good as at its base.
        const head = branch.outcome === "lost" ? base : branch.head;
        if (!head) continue;
        if (!url) mainHead = head;
        if (folder) standing.set(url, head);
        for (const stray of strays) {
          moved.push(
            `- Work was merged onto \`${stray.onto}\` on the mission's branch${where}, but Atelier had left it at \`${stray.left}\``,
          );
        }
        if (left && head !== left) {
          moved.push(
            `- The mission's branch${where} is at \`${head}\`, but Atelier left it at \`${left}\``,
          );
        }
        // What was merged in one repo may break another.
        const mustPass = !url || (changed.size > 0 && covered.includes(url));
        if (mustPass || head !== base) heads.set(url, head);
      }
      if (lost.length > 0) {
        const { project } = assertReady();
        const item = projectItem(project, {
          id: `itm_${projectId}_lost_${lastStart(projects, projectId)}`,
          kind: "failure",
          dedupeKey: lostKey(projectId),
          title: `The mission's branch is gone: ${project.title}`,
          body: `The work can't be finished without it. Put it back, or answer to say how to go on.\n\n${commandList(lost)}`,
        });
        show(
          item,
          transaction(() => inboxStore.put(item)),
        );
        throw new ConflictError(
          `A project branch with merged work is gone, and the person was told: ${lost.join("; ")}`,
        );
      }
      if (restored?.outcome === "environment") {
        throw new ConflictError(
          `The project branch can't be read: ${restored.detail}`,
        );
      }
      // It may have moved again since: the next call takes that off too.
      const unmeasured =
        restored?.moved ??
        (gate && mainHead !== gate.head ? mainHead : undefined);
      if (unmeasured) {
        throw new ConflictError(
          `${takenOffMessage(projectId, unmeasured)} Then call finish again`,
        );
      }
      const { project, roster, mission } = assertReady();
      const all = checksOf(project);
      const inForce = reposOf(all);
      const together = new Map(
        [...standing].filter(([url]) => inForce.includes(url)),
      );
      const unchecked = [...heads].filter(
        ([url, head]) => !hasPassed(roster, all, head, together, url),
      );
      if (unchecked.length > 0) {
        // A word from a person is worth another try.
        const person = lastStart(projects, projectId);
        // Checks that couldn't run are tried again until the person is told.
        const told = inboxStore.get(brokenChecksId(projectId, person));
        for (const [url, head] of unchecked) {
          const failed = repoOf(roster, url).checkRuns.find(
            (run) =>
              run.reason === "requested" &&
              run.seq > person &&
              (run.error !== undefined
                ? told !== undefined
                : run.head === head && ranBeside(run, together, url)) &&
              sameCommands(run, runCommands(all, url)),
          );
          if (!failed) continue;
          const where = ofRepo(project, roster, all, url);
          throw new ConflictError(
            failed.error
              ? `The checks${where} can't run, and the person was told: wait for their answer. ${failed.error}`
              : `The project branch${where} fails: ${failed.failing.join("; ")}. Have it fixed first`,
          );
        }
        transaction(() => {
          for (const [url] of unchecked) {
            if (repoOf(roster, url).checkRequested) continue;
            projects.addEvent(projectId, {
              kind: "integration",
              actor: COORDINATOR,
              data: {
                state: "check_requested",
                repo: url,
                text: `Asked to check the project branch${ofRepo(project, roster, all, url)}`,
              },
            });
          }
        });
        ended = true;
        done(project);
        return {
          text: "The checks of the project branch run now, and you are run again with the result.",
          ends: true,
        };
      }
      const skipped = [...heads.keys()].flatMap((url) =>
        brokenOnBase(roster, all, url).map((command) =>
          all.others
            ? `${repoName(project, roster, url)}: ${command}`
            : command,
        ),
      );
      const hasChecks = [...heads.keys()].some(
        (url) => repoChecks(all, url).commands.length > 0,
      );
      const headSha = heads.get(undefined);
      const { round } = mission;
      const decisions = decisionsSince(projects, projectId, round?.seq);
      // What the coordinator dropped, it replaced or explains itself.
      const own = roster.sessions.filter((s) => !round || s.seq > round.seq);
      const leftOut = own.flatMap((s) => {
        // Given up since its last merge, even if stopped since. A measured
        // round says itself what it dropped.
        let lost: IntegrationRecord | undefined;
        for (const i of s.integrations) {
          if (i.state === "merged") lost = undefined;
          else if (
            i.givenUp &&
            i.state !== "dropped" &&
            i.round === undefined
          ) {
            lost = i;
          }
        }
        if (!lost || s.integrations.every((i) => i.empty)) return [];
        const name = all.others
          ? `${s.title} (${repoName(project, roster, s.repo)})`
          : s.title;
        return [`${name}: ${WHY_LEFT_OUT[lost.state]}`];
      });
      const foreignTests = [
        ...new Set(
          own.flatMap((s) =>
            s.integrations.flatMap((i) => i.foreignTests ?? []),
          ),
        ),
      ];
      const item = projectItem(project, {
        id:
          inboxStore
            .open({ projectId })
            .find(
              (i) =>
                i.dedupeKey === resultKey(projectId) &&
                (!round || i.createdAt >= round.view.startedAt),
            )?.id ?? `itm_${safeNanoid()}`,
        kind: "result",
        dedupeKey: resultKey(projectId),
        title: project.title,
        body: [
          recap.text,
          ...(skipped.length > 0
            ? [
                `**These checks failed before the work began and were left out:**\n\n${commandList(skipped)}`,
              ]
            : []),
          ...(moved.length > 0
            ? [
                `**Not what was merged here.** Compare the two commits: work may be missing, or was never reviewed.\n\n${moved.join("\n")}`,
              ]
            : []),
          ...(leftOut.length > 0
            ? [`**Work left out:** ${leftOut.join("; ")}`]
            : []),
        ].join("\n\n"),
        details: {
          branch: branchName(projectId, "main"),
          ...(headSha && { headSha }),
          ...(hasChecks && { checksPassed: skipped.length === 0 }),
          costUsd: spent(project, tasks.snapshots({ projectId })),
          ...(foreignTests.length > 0 && { editedOthersTests: foreignTests }),
          ...(recap.deepDive && { deepDive: recap.deepDive }),
          ...(decisions.length > 0 && { decisions }),
          ...(hasUnopenedWork(project, roster) && {
            offerPullRequest: true as const,
          }),
        },
      });
      const { was, closed } = transaction(() => {
        projects.addEvent(projectId, {
          kind: "message",
          actor: COORDINATOR,
          data: {
            ...recap,
            text: item.body,
            decisions,
            finished: true,
            itemId: item.id,
          },
        });
        return {
          was: inboxStore.put(item),
          // They ran since, and the branches are there.
          closed: inbox.closeOpen(
            { projectId },
            (i) =>
              i.dedupeKey === `checks:${projectId}` ||
              i.dedupeKey === lostKey(projectId),
          ),
        };
      });
      ended = true;
      show(item, was);
      done(project, closed);
      return { text: "Finished. The person has the result.", ends: true };
    },
  };
}
