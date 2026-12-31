/**
 * The pi extension that gives the agent `ask_human`, written into a project's
 * sandbox only: elsewhere nobody would answer. pi loads it from source, so it
 * has no imports: pi takes a plain JSON Schema for the parameters. Its dialogs
 * reach the server as ACP form elicitations (`sessions/task-questions.ts`).
 */
export const PI_ASK_EXTENSION_PATH =
  "/home/dev/.pi/agent/extensions/atelier-ask.ts";

export const piAskExtension = (sandboxId: string) => `// Written by Atelier.
const NO_ANSWER =
  "No answer yet. End your turn now, without calling another tool: " +
  "the answer will come as the next message.";

export default function (pi) {
  // In session_start, so the tools of every other extension are known.
  pi.on("session_start", (_event, ctx) => {
    // A fork of the sandbox keeps this file, but nobody answers there.
    if (process.env.SANDBOX_ID !== ${JSON.stringify(sandboxId)}) return;
    if (!ctx.hasUI) return;
    if (pi.getAllTools().some((tool) => tool.name === "ask_user")) return;
    pi.registerTool({
      name: "ask_human",
      label: "Ask human",
      description:
        "Ask the person who gave you this work one question. Only for a " +
        "choice that can't be undone or that the person must own. " +
        "Otherwise decide yourself and say so at the end.",
      parameters: {
        type: "object",
        properties: {
          question: { type: "string" },
          options: { type: "array", items: { type: "string" }, maxItems: 20 },
        },
        required: ["question"],
      },
      executionMode: "sequential",
      async execute(_id, params, signal, _onUpdate, ctx) {
        // pi-acp can't show two equal options as a form.
        const options = [
          ...new Set((params.options ?? []).map((o) => o.trim())),
        ].filter(Boolean);
        const answer = options.length
          ? await ctx.ui.select(params.question, options, { signal })
          : await ctx.ui.input(params.question, undefined, { signal });
        const text = answer?.trim() ? "Answer: " + answer : NO_ANSWER;
        return { content: [{ type: "text", text }], details: {} };
      },
    });
  });
}
`;
