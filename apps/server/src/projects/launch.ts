/** What a launch turns the person's input into: title, files and prompt. */
import {
  type Autonomy,
  type CreateProjectRequest,
  PROJECT_LIMITS,
  type QuestionAnswer,
  type QuestionField,
} from "@atelier/spec";
import { VM } from "../config/constants.ts";
import { ValidationError } from "../shared/errors.ts";
import { safeNanoid } from "../shared/lib/id.ts";
import type { Attachment } from "./project.store.ts";

const TITLE_CHARS = 80;
/** Outside any repository, so an agent never commits them. */
const ATTACHMENTS_DIR = `${VM.HOME}/.atelier/attachments`;
const REPORT =
  "Don't push or open a pull request unless the person asks for it. " +
  "End each turn with a short report on the whole session so far, not only " +
  "this turn: what you changed, what you did not test or commit, any " +
  "assumption you made";
const PROPOSE_FIRST =
  "The person wants to agree before anything is done: change no file yet. " +
  "Say what you would do, ask for their OK as below, and end your turn.";
/** Nothing reads a block from a coordinated session. */
const COORDINATED_REPORT = `${REPORT}, and anything still waiting for an answer.`;
const SOLO_REPORT = `${REPORT}. When the person has something to decide, end with one fenced block marked questions, a JSON list, the recommended option first and marked so:
\`\`\`questions
[{"question": "Which database should the tests use?", "options": ["SQLite, as the app does (recommended)", "Postgres"]}]
\`\`\`
They see each question with its options as buttons on a phone and can write another answer. So ask one decision per question, make it clear without the report, and keep each option under 40 characters, with the why in the question. Leave \`options\` out for an open question. Ask only what changes what you do next: an extra nobody asked for is not a question.`;

/** The first line of `text` that says something, without Markdown markers. */
export function titleOf(text: string, fallback: string): string {
  const line = text
    .split("\n")
    .map((l) => l.replace(/^[\s#>*+\-`]+/, "").trim())
    .find((l) => /[\p{L}\p{N}]/u.test(l));
  const title = line ?? fallback;
  return title.length > TITLE_CHARS
    ? `${title.slice(0, TITLE_CHARS - 1).trimEnd()}…`
    : title;
}

export function decodeAttachments(
  projectId: string,
  input: NonNullable<CreateProjectRequest["attachments"]>,
): Attachment[] {
  return input.map(({ name, mediaType, content }) => {
    const bytes = Buffer.from(content, "base64");
    if (
      !/^[A-Za-z0-9+/]*={0,2}$/.test(content) ||
      bytes.length === 0 ||
      bytes.length > PROJECT_LIMITS.attachmentBytes
    ) {
      throw new ValidationError(
        "An attachment must be base64, not empty, and 5 MB at most",
      );
    }
    return {
      id: `att_${safeNanoid()}`,
      projectId,
      name,
      mediaType,
      size: bytes.length,
      content: bytes,
    };
  });
}

/** Only the extension comes from the person's name, for tools that need it. */
export function attachmentPath({ id, name }: Attachment): string {
  const extension = /\.[a-z0-9]{1,8}$/i.exec(name)?.[0].toLowerCase() ?? "";
  return `${ATTACHMENTS_DIR}/${id}${extension}`;
}

export function sessionPrompt(
  prompt: string,
  attachments: Attachment[],
  coordinated = false,
  autonomy?: Autonomy,
): string {
  const files = attachments.map(
    (a) => `- ${attachmentPath(a)} (${JSON.stringify(a.name)})`,
  );
  return [
    prompt.trimEnd(),
    ...(files.length > 0 ? [`Attached files:\n${files.join("\n")}`] : []),
    ...(!coordinated && autonomy === "low" ? [PROPOSE_FIRST] : []),
    coordinated ? COORDINATED_REPORT : SOLO_REPORT,
  ].join("\n\n");
}

/** Refuse what sessions/ would, before the answer is final. A choice may be
 * typed instead of picked. */
export function checkAnswer(
  fields: QuestionField[],
  values: QuestionAnswer,
): void {
  const known = new Set(fields.map((f) => f.key));
  const unknown = Object.keys(values).find((key) => !known.has(key));
  if (unknown !== undefined) {
    throw new ValidationError("The answer has a field the question doesn't");
  }
  const isEmpty = (value: QuestionAnswer[string] | undefined) =>
    value === undefined ||
    value === "" ||
    (Array.isArray(value) && value.length === 0);
  if (Object.values(values).every(isEmpty)) {
    throw new ValidationError("The answer is empty");
  }
  for (const { key, label, type, required } of fields) {
    const value = Object.hasOwn(values, key) ? values[key] : undefined;
    const valid = isEmpty(value)
      ? !required
      : type === "boolean"
        ? typeof value === "boolean"
        : typeof value === "string" ||
          (type === "multiselect" && Array.isArray(value));
    if (!valid) {
      throw new ValidationError(`Invalid or missing answer for "${label}"`);
    }
  }
}
