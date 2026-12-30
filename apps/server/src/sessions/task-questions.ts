/**
 * The questions agents ask a person. A dialog of the agent (an ACP form
 * elicitation) becomes a stored question, then the turn waits a few minutes.
 * An answer in time goes back in the turn. Without one the dialog is
 * cancelled and the question stays open: its answer becomes a message.
 */
import { createHash } from "node:crypto";
import {
  CreateElicitationRequest,
  type CreateElicitationResponse,
} from "@agentclientprotocol/sdk";
import type { Actor, QuestionAnswer, QuestionField } from "@atelier/spec";
import {
  ConflictError,
  NotFoundError,
  ValidationError,
} from "../shared/errors.ts";
import { createChildLogger } from "../shared/lib/logger.ts";
import type { AgentDialog } from "./acp/agent-dispatch.ts";
import type { StoredQuestion, TaskStore } from "./task.store.ts";

const log = createChildLogger("task-questions");

const DEFAULT_HOLD_MS = 5 * 60 * 1000;
const MAX_FIELDS = 20;
/** What `QuestionAnswerSchema` can carry back. */
const MAX_OPTIONS = 50;
const MAX_KEY_CHARS = 200;
const MAX_VALUE_CHARS = 2_000;
const MAX_LABEL_CHARS = 500;
const MAX_TEXT_CHARS = 10_000;
const QUOTED_CHARS = 1_000;
/** The supervisor reads every open question on each pass. */
const MAX_OPEN_PER_TASK = 10;
const MAX_QUESTION_BYTES = 64 * 1024;

const CANCEL: CreateElicitationResponse = { action: "cancel" };

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function optionsOf(
  raw: { value: string; label: string }[],
): QuestionField["options"] | undefined {
  const fits =
    raw.length > 0 &&
    raw.length <= MAX_OPTIONS &&
    raw.every((o) => o.value.length > 0 && o.value.length <= MAX_VALUE_CHARS);
  return fits
    ? raw.map((o) => ({ ...o, label: clip(o.label, MAX_LABEL_CHARS) }))
    : undefined;
}

const plain = (value: string) => ({ value, label: value });
const titled = (o: { const: string; title: string }) => ({
  value: o.const,
  label: o.title,
});

type FormRequest = Extract<
  CreateElicitationRequest,
  { requestedSchema: object }
>;
type Property = NonNullable<
  FormRequest["requestedSchema"]["properties"]
>[string];

/** The input a form property asks for; `undefined` for a type a person can't
 * be shown. */
function fieldTypeOf(
  property: Property,
): Pick<QuestionField, "type" | "options"> | undefined {
  // Checked by the caller's `isForm`, but the union keeps an open variant.
  const p = property as {
    type: string;
    enum?: string[] | null;
    oneOf?: { const: string; title: string }[] | null;
    items?: {
      enum?: string[];
      anyOf?: { const: string; title: string }[];
    };
  };
  switch (p.type) {
    case "boolean":
      return { type: "boolean" };
    case "string": {
      const raw = p.oneOf?.map(titled) ?? p.enum?.map(plain);
      if (!raw) return { type: "text" };
      const options = optionsOf(raw);
      return options && { type: "select", options };
    }
    case "array": {
      const options = optionsOf(
        p.items?.anyOf?.map(titled) ?? p.items?.enum?.map(plain) ?? [],
      );
      return options && { type: "multiselect", options };
    }
    default:
      return undefined;
  }
}

/** The question of a dialog; `undefined` when it can't be asked. */
function parseDialog(
  request: CreateElicitationRequest,
): { text: string; fields: QuestionField[] } | undefined {
  if (!CreateElicitationRequest.isForm(request)) return undefined;
  const { properties, required } = request.requestedSchema;
  const entries = Object.entries(properties ?? {});
  if (entries.length === 0 || entries.length > MAX_FIELDS) return undefined;
  const fields: QuestionField[] = [];
  for (const [key, property] of entries) {
    const input = fieldTypeOf(property);
    if (!input || key.length > MAX_KEY_CHARS) return undefined;
    const title = (property as { title?: string | null }).title;
    fields.push({
      key,
      label: clip(title || key, MAX_LABEL_CHARS),
      ...input,
      ...(required?.includes(key) && { required: true }),
    });
  }
  const form = { text: clip(request.message, MAX_TEXT_CHARS), fields };
  return Buffer.byteLength(JSON.stringify(form)) <= MAX_QUESTION_BYTES
    ? form
    : undefined;
}

/** The fields of questions an agent listed in its reply, capped like a
 * dialog's; `undefined` when they can't be shown. */
export function listedFields(
  asked: { question: string; options: string[] }[],
): QuestionField[] | undefined {
  const fields: QuestionField[] = [];
  for (const [index, { question, options }] of asked.entries()) {
    const choices = optionsOf([...new Set(options)].map(plain));
    if (options.length > 0 && !choices) return undefined;
    fields.push({
      key: `q${index + 1}`,
      label: clip(question, MAX_TEXT_CHARS),
      ...(choices ? { type: "select", options: choices } : { type: "text" }),
    });
  }
  return Buffer.byteLength(JSON.stringify(fields)) <= MAX_QUESTION_BYTES
    ? fields
    : undefined;
}

/** Whether the form takes these values. False when a choice was typed instead
 * of picked; throws when they don't answer the question at all. */
function fitsForm(fields: QuestionField[], values: QuestionAnswer): boolean {
  for (const key of Object.keys(values)) {
    if (!fields.some((f) => f.key === key)) {
      throw new ValidationError(`The question has no field "${key}"`);
    }
  }
  // Every field may be optional; an answer without any says nothing.
  if (Object.values(values).every(isEmpty)) {
    throw new ValidationError("The answer is empty");
  }
  let fits = true;
  for (const { key, label, type, options, required } of fields) {
    const value = Object.hasOwn(values, key) ? values[key] : undefined;
    if (value === undefined || isEmpty(value)) {
      if (required) throw new ValidationError(`"${label}" needs an answer`);
      continue;
    }
    const chosen = typeof value === "string" ? [value] : value;
    const valid =
      type === "boolean"
        ? typeof value === "boolean"
        : typeof value === "string" ||
          (type === "multiselect" && Array.isArray(value));
    if (!valid) {
      throw new ValidationError(`"${label}" got an answer of the wrong type`);
    }
    if (options && Array.isArray(chosen)) {
      const known = chosen.every((v) => options.some((o) => o.value === v));
      if (!known || (type === "multiselect" && !Array.isArray(value))) {
        fits = false;
      }
    }
  }
  return fits;
}

function closed(questionId: string): ConflictError {
  return new ConflictError(`Question ${questionId} is no longer open`);
}

function isEmpty(value: QuestionAnswer[string]): boolean {
  return value === "" || (Array.isArray(value) && value.length === 0);
}

function answerText(question: StoredQuestion, values: QuestionAnswer): string {
  const lines = question.fields.flatMap(({ key, label, options }) => {
    const value = values[key];
    if (value === undefined) return [];
    const shown = [value]
      .flat()
      .map((v) => options?.find((o) => o.value === v)?.label ?? String(v))
      .join(", ");
    return [question.fields.length === 1 ? shown : `${label}: ${shown}`];
  });
  return `Answer to your question "${clip(question.text, QUOTED_CHARS)}":\n\n${lines.join("\n")}`;
}

/** One message per question, so its answer is never sent twice. */
const answerMessageId = (questionId: string) => `answer_${questionId}`;

interface Hold {
  taskId: string;
  end: (response: CreateElicitationResponse) => void;
}

export class TaskQuestions {
  /** The dialogs a turn waits on in this process, by question. */
  private readonly holds = new Map<string, Hold>();
  /** Closed while the agent was out of reach: its task, by question. */
  private readonly unheard = new Map<string, string>();
  private readonly holdMs: number;

  constructor(
    private readonly deps: {
      store: TaskStore;
      onChange: (taskId: string) => void;
      holdMs?: number;
    },
  ) {
    this.holdMs = deps.holdMs ?? DEFAULT_HOLD_MS;
  }

  isHeld(taskId: string): boolean {
    return [...this.holds.values()].some((h) => h.taskId === taskId);
  }

  /** Store the dialog's question, then hold the turn for its answer. A dialog
   * replayed after a restart finds its question again. */
  async ask(
    taskId: string,
    turn: number,
    dialog: AgentDialog,
    askHuman = false,
  ): Promise<CreateElicitationResponse> {
    const { store } = this.deps;
    const hash = createHash("sha256")
      .update(`${taskId}:${dialog.id}`)
      .digest("hex")
      .slice(0, 24);
    const ids = [`ask_${hash}`, `qst_${hash}`] as const;
    // Replayed after a restart, the call may be forgotten: the first id stays.
    const questionId =
      ids.find((id) => store.getQuestion(id)) ?? ids[askHuman ? 0 : 1];
    this.unheard.delete(questionId);
    let question = store.getQuestion(questionId);
    if (!question) {
      const form = parseDialog(dialog.request);
      const open = store.openQuestions({ taskId }).length;
      if (!form || open >= MAX_OPEN_PER_TASK) {
        log.warn({ taskId }, "Agent dialog can't be asked; cancelling it");
        return CANCEL;
      }
      const now = Date.now();
      question = {
        questionId,
        taskId,
        turn,
        ...form,
        status: "holding",
        askedAt: new Date(now).toISOString(),
        holdUntil: new Date(now + this.holdMs).toISOString(),
      };
      store.addQuestion(question);
    }
    if (question.status === "answered") return this.replayAnswer(question);
    if (question.status !== "holding") return CANCEL;
    return this.hold(question, dialog);
  }

  private hold(
    { questionId, taskId, holdUntil }: StoredQuestion,
    dialog: AgentDialog,
  ): Promise<CreateElicitationResponse> {
    const { store, onChange } = this.deps;
    return new Promise((resolve) => {
      const end = (response: CreateElicitationResponse) => {
        clearTimeout(timer);
        dialog.signal.removeEventListener("abort", withdraw);
        this.holds.delete(questionId);
        resolve(response);
        onChange(taskId);
      };
      const withdraw = () => {
        // On a closed connection the agent still waits: the question stays.
        if (dialog.connected) store.endHold(questionId, "withdrawn");
        end(CANCEL);
      };
      const timer = setTimeout(
        () => {
          store.endHold(questionId, "released");
          end(CANCEL);
        },
        Math.max(0, Date.parse(holdUntil) - Date.now()),
      );
      timer.unref?.();
      this.holds.set(questionId, { taskId, end });
      if (dialog.signal.aborted) withdraw();
      else dialog.signal.addEventListener("abort", withdraw);
      onChange(taskId);
    });
  }

  /** The agent asks again what was answered before it heard: the server
   * stopped in between, or the answer came while it was reconnecting. */
  private replayAnswer(question: StoredQuestion): CreateElicitationResponse {
    const { store } = this.deps;
    const { questionId, answer = {}, fields, turn } = question;
    const message = store.getMessage(answerMessageId(questionId));
    // A coordinator's answer only travels as its message, which says so.
    if (message?.actor.kind === "coordinator") return CANCEL;
    if (message?.deliveredAt || !fitsForm(fields, answer)) return CANCEL;
    if (message) store.markDelivered(message.messageId, turn);
    return { action: "accept", content: answer };
  }

  /** Record an answer. In the turn when it still waits and takes it, else as
   * a queued message, whose id is returned. */
  answer(input: { questionId: string; values: QuestionAnswer; actor: Actor }): {
    taskId: string;
    messageId?: string;
  } {
    const { questionId, values, actor } = input;
    const { store } = this.deps;
    const question = store.getQuestion(questionId);
    if (!question) throw new NotFoundError("Question", questionId);
    const { taskId, status } = question;
    if (status !== "holding" && status !== "released") throw closed(questionId);
    const hold = this.holds.get(questionId);
    // A dialog's value can't be marked as the coordinator's: a message can.
    const inTurn =
      fitsForm(question.fields, values) &&
      actor.kind !== "coordinator" &&
      hold !== undefined;
    const messageId = inTurn ? undefined : answerMessageId(questionId);
    const recorded = store.answerQuestion(
      questionId,
      values,
      actor,
      messageId === undefined
        ? undefined
        : {
            messageId,
            taskId,
            text: answerText(question, values),
            actor,
            trust: "instruction",
          },
    );
    if (!recorded) throw closed(questionId);
    if (!hold && status === "holding") this.unheard.set(questionId, taskId);
    hold?.end(inTurn ? { action: "accept", content: values } : CANCEL);
    return { taskId, ...(messageId && { messageId }) };
  }

  /** Release the questions of a recovered turn whose dialog wasn't replayed.
   * Returns whether the agent still waits on one. */
  releaseLost(taskId: string): boolean {
    const { store } = this.deps;
    const lost = this.held(taskId).filter((id) => !this.holds.has(id));
    for (const id of lost) store.endHold(id, "released");
    return this.forgetUnheard(taskId) || lost.length > 0;
  }

  /** Nobody will answer it. */
  withdraw(questionId: string): void {
    this.deps.store.endHold(questionId, "withdrawn");
    this.holds.get(questionId)?.end(CANCEL);
  }

  /** A person's message stands in for the answers the turn waits on. */
  replace(taskId: string): void {
    for (const id of this.held(taskId)) {
      if (!this.holds.has(id)) this.unheard.set(id, taskId);
      this.withdraw(id);
    }
  }

  /** The turn ended: nothing waits any more. What a failed turn asked stays
   * open, since an answer can still restart the work. */
  endTurn(taskId: string, failed: boolean): void {
    for (const id of this.held(taskId)) {
      this.deps.store.endHold(id, failed ? "released" : "withdrawn");
      this.holds.get(id)?.end(CANCEL);
    }
    this.forgetUnheard(taskId);
  }

  private held(taskId: string): string[] {
    return this.deps.store
      .openQuestions({ taskId })
      .filter((q) => q.status === "holding")
      .map((q) => q.questionId);
  }

  private forgetUnheard(taskId: string): boolean {
    const ids = [...this.unheard].filter(([, task]) => task === taskId);
    for (const [id] of ids) this.unheard.delete(id);
    return ids.length > 0;
  }
}
