/**
 * The questions a turn ends with: a fenced block marked `questions` in the
 * last message, and the message their answers make. Agent text is untrusted.
 */
import type { QuestionAnswer, QuestionField } from "@atelier/spec";
import { listedFields } from "../sessions/index.ts";

const MAX_QUESTIONS = 10;
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

function fenceOf(line: string) {
  const [, fence, rest = ""] = FENCE.exec(line.trimEnd()) ?? [];
  // Backticks after backticks are inline code, not a fence.
  if (!fence || (fence.startsWith("`") && rest.includes("`"))) return;
  return { fence, info: rest.trim() };
}

/** The last `questions` block that isn't inside another code block. */
function lastBlock(lines: string[]) {
  let open: { fence: string; info: string; start: number } | undefined;
  let found: { start: number; end: number } | undefined;
  for (const [index, line] of lines.entries()) {
    const at = fenceOf(line);
    if (!at) continue;
    if (!open) {
      open = { ...at, start: index };
    } else if (at.fence.startsWith(open.fence) && !at.info) {
      if (open.info === "questions") {
        found = { start: open.start, end: index };
      }
      open = undefined;
    }
  }
  return found ?? endingBlock(lines);
}

/** A reply cut inside a code block turns every later fence around: trust the
 * block it ends with. */
function endingBlock(lines: string[]) {
  // No `findLastIndex`: the console type-checks this file with an older lib.
  let end = lines.length - 1;
  while (end > 0 && !lines[end]?.trim()) end--;
  const closing = fenceOf(lines[end] ?? "");
  if (!closing || closing.info) return;
  let start = end - 1;
  while (start >= 0 && !fenceOf(lines[start] ?? "")) start--;
  const opening = fenceOf(lines[start] ?? "");
  if (opening?.info !== "questions") return;
  if (closing.fence.startsWith(opening.fence)) return { start, end };
}

const isText = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "";

function parseList(json: string) {
  let list: unknown;
  try {
    list = JSON.parse(json);
  } catch {
    return undefined;
  }
  if (!Array.isArray(list) || !list.length || list.length > MAX_QUESTIONS) {
    return undefined;
  }
  const asked: { question: string; options: string[] }[] = [];
  for (const entry of list) {
    const { question, options = [] } = (entry ?? {}) as Record<string, unknown>;
    if (!isText(question) || !Array.isArray(options)) return undefined;
    if (!options.every(isText)) return undefined;
    asked.push({ question, options });
  }
  return asked;
}

/** The reply without its block, and what the block asks; `undefined` when
 * there is none that can be read, so the text stays as it is. */
export function readQuestions(
  reply: string,
): { body: string; fields: QuestionField[] } | undefined {
  const lines = reply.split("\n");
  const block = lastBlock(lines);
  if (!block) return undefined;
  const asked = parseList(lines.slice(block.start + 1, block.end).join("\n"));
  const fields = asked && listedFields(asked);
  if (!fields) return undefined;
  lines.splice(block.start, block.end - block.start + 1);
  return { body: lines.join("\n").trim(), fields };
}

/** One message: each question with its answer, then those left out. */
export function answersMessage(
  fields: QuestionField[],
  values: QuestionAnswer,
): string {
  const answered: string[] = [];
  const left: string[] = [];
  for (const { key, label, options } of fields) {
    const value = String(values[key] ?? "").trim();
    const shown = options?.find((o) => o.value === values[key])?.label ?? value;
    if (value) answered.push(`Question: ${label}\nAnswer: ${shown}`);
    else left.push(`- ${label}`);
  }
  return [
    "Answers to the questions at the end of your report:",
    ...answered,
    ...(left.length > 0
      ? [
          `Not answered, so not decided. Leave those as they are and don't ask again:\n${left.join("\n")}`,
        ]
      : []),
  ].join("\n\n");
}
