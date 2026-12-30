/** The coordinator's tools, over one project's actions. */
import { ProjectChecksSchema } from "@atelier/spec";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { type Static, type TSchema, Type } from "@sinclair/typebox";
import { SandboxError } from "../../shared/errors.ts";
import { createChildLogger } from "../../shared/lib/logger.ts";
import { wrap } from "./context.ts";
import type { ActionResult, CoordinatorActions } from "./contract.ts";

const log = createChildLogger("coordinator");

const RESULT_CHARS = 20_000;

// A union of literals makes pi's validation error name only the first one.
const role = Type.Unsafe<"explore" | "build" | "review">({
  type: "string",
  enum: ["explore", "build", "review"],
});
const sessionId = Type.String({ minLength: 1 });
const text = Type.String({ minLength: 1 });
const note = Type.Unsafe<"decision" | "progress">({
  type: "string",
  enum: ["decision", "progress"],
});
// Lengths are checked by the action, whose refusal says the limit.
const recap = {
  outcome: Type.String({
    minLength: 1,
    description: "One sentence, 200 characters at most",
  }),
  points: Type.Optional(
    Type.Array(text, {
      description:
        "4 at most, one line of 200 characters each: what is done, what is untested, what is left",
    }),
  ),
  deep_dive: Type.Optional(
    Type.String({ description: "The long version, in markdown" }),
  ),
};

export function createTools(
  actions: CoordinatorActions,
  onEnd: () => void,
  /** A quick task gets those that follow its session. */
  go = false,
): AgentTool[] {
  const tool = <T extends TSchema>(
    name: string,
    description: string,
    parameters: T,
    run: (input: Static<T>) => Promise<ActionResult>,
  ): AgentTool => ({
    name,
    label: name,
    description,
    parameters,
    execute: async (_id, input) => {
      try {
        const result = await run(input as Static<T>);
        if (result.ends) onEnd();
        return {
          content: [{ type: "text", text: result.text }],
          details: undefined,
        };
      } catch (err) {
        if (err instanceof SandboxError) {
          // A refusal can quote git or an agent.
          throw new Error(wrap("refused", err.message, RESULT_CHARS));
        }
        log.error({ err, tool: name }, "coordinator action failed");
        throw new Error("The action failed because of an internal error.");
      }
    },
  });

  const all = [
    tool(
      "start_session",
      "Start an agent session. It knows only its prompt. A review needs none: it is written for you from the brief and what the person said since.",
      Type.Object({
        role,
        title: Type.String({ minLength: 1, maxLength: 80 }),
        prompt: Type.Optional(
          Type.String({
            minLength: 1,
            description: "Required but for a review",
          }),
        ),
        repo: Type.Optional(
          Type.String({
            minLength: 1,
            description:
              "The repo it works in, as owner/name from the state. Without it, the main one",
          }),
        ),
      }),
      (input) => actions.startSession(input),
    ),
    tool(
      "message_session",
      "Send a follow-up to a session.",
      Type.Object({ sessionId, text }),
      (input) => actions.messageSession(input),
    ),
    tool(
      "stop_session",
      "Cancel what a session is doing.",
      Type.Object({ sessionId }),
      (input) => actions.stopSession(input),
    ),
    tool(
      "read_session",
      "Read more of what a session reported.",
      Type.Object({ sessionId }),
      async (input) => {
        const result = await actions.readSession(input);
        return {
          ...result,
          text: wrap("session_report", result.text, RESULT_CHARS),
        };
      },
    ),
    tool(
      "answer_session",
      "Answer the question a session stopped to ask, in its place: one of the options, or your own words when there are none.",
      Type.Object({ questionId: sessionId, answer: text }),
      (input) => actions.answerSession(input),
    ),
    tool(
      "ask_human",
      "Ask the person one question and wait for the answer. Ends your run.",
      Type.Object({
        question: text,
        document: Type.Optional(
          Type.String({
            description: "Markdown proposal to read before choosing",
          }),
        ),
        options: Type.Optional(
          Type.Array(
            Type.Object({
              label: text,
              recommended: Type.Optional(Type.Boolean()),
            }),
          ),
        ),
      }),
      (input) => actions.askHuman(input),
    ),
    tool(
      "update_brief",
      "Write the brief, the plan or the checks. A new brief or new checks go to the person for approval (at high autonomy the first one is in force at once); the plan does not. Other repos the work changes go in proposed_done_when.others, as owner/name, each with its own commands.",
      Type.Object({
        brief: Type.Optional(Type.String({ description: "Markdown" })),
        plan: Type.Optional(Type.String({ description: "Markdown" })),
        proposed_done_when: Type.Optional(ProjectChecksSchema),
      }),
      ({ proposed_done_when, ...input }) =>
        actions.updateBrief({ ...input, proposedChecks: proposed_done_when }),
    ),
    tool(
      "note",
      "Add a line to the person's timeline: a choice made without them, or a real step reached. Doesn't end your run.",
      Type.Object({
        note,
        title: Type.String({
          minLength: 1,
          description: "What was asked, or achieved. One line of 200 at most",
        }),
        detail: Type.Optional(
          Type.String({
            minLength: 1,
            description: "What was decided, or how. One line of 200 at most",
          }),
        ),
      }),
      (input) => actions.note(input),
    ),
    tool(
      "finish",
      "Close the project with a recap for the person.",
      Type.Object(recap),
      ({ deep_dive, ...input }) =>
        actions.finish({ ...input, deepDive: deep_dive }),
    ),
    tool(
      "report",
      "Tell the person where the work stands, with questions when a decision is theirs. Ends your run.",
      Type.Object({
        ...recap,
        questions: Type.Optional(
          Type.Array(
            Type.Object({
              question: text,
              options: Type.Optional(Type.Array(text)),
            }),
          ),
        ),
      }),
      ({ deep_dive, ...input }) =>
        actions.report({ ...input, deepDive: deep_dive }),
    ),
  ];
  const names = go
    ? [
        "start_session",
        "message_session",
        "read_session",
        "answer_session",
        "update_brief",
        "note",
        "report",
      ]
    : all.map((t) => t.name).filter((name) => name !== "report");
  return all.filter((t) => names.includes(t.name));
}
