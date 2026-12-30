/**
 * The coordinator's model loop: one run over a context, through pi-agent-core.
 * Its only importer of pi.
 */
import { runAgentLoop, type StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, Message, Model } from "@earendil-works/pi-ai";
import { streamSimple as anthropic } from "@earendil-works/pi-ai/api/anthropic-messages";
import { streamSimple as completions } from "@earendil-works/pi-ai/api/openai-completions";
import { streamSimple as responses } from "@earendil-works/pi-ai/api/openai-responses";
import { createChildLogger } from "../../shared/lib/logger.ts";
import { buildContext } from "./context.ts";
import type {
  CoordinatorRun,
  CoordinatorSettings,
  RunCoordinator,
} from "./contract.ts";
import { goPrompt } from "./go-prompt.ts";
import { systemPrompt } from "./system-prompt.ts";
import { createTools } from "./tools.ts";

const log = createChildLogger("coordinator");

export const MAX_TURNS = 12;
const MAX_OUTPUT_TOKENS = 8_192;
const RUN_TIMEOUT_MS = 300_000;
const SAID_CHARS = 4_000;

const STREAMS: Record<CoordinatorSettings["api"], StreamFn> = {
  "anthropic-messages": anthropic as StreamFn,
  "openai-completions": completions as StreamFn,
  "openai-responses": responses as StreamFn,
};

function describeModel(settings: CoordinatorSettings): Model<Api> {
  return {
    id: settings.model,
    name: settings.model,
    api: settings.api,
    provider: "atelier",
    baseUrl: settings.baseUrl,
    reasoning: false,
    input: ["text"],
    cost: settings.prices ?? {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    },
    contextWindow: 200_000,
    maxTokens: MAX_OUTPUT_TOKENS,
    // Anthropic allows four breakpoints: the one on the system prompt already
    // covers the tools, and the context needs two of its own.
    ...(settings.api === "anthropic-messages" && {
      compat: { supportsCacheControlOnTools: false },
    }),
  };
}

export function createCoordinator(
  settings: CoordinatorSettings,
): RunCoordinator {
  return async (context, actions, signal) => {
    let cost = 0;
    const result = (
      outcome: CoordinatorRun["outcome"],
      error?: string,
    ): CoordinatorRun => ({
      outcome,
      // Unknown price is null, never 0.
      costUsd: settings.prices ? cost : null,
      ...(error && { error: error.replaceAll(settings.apiKey, "***") }),
    });
    let ended = false;
    try {
      if (signal.aborted) return result("aborted");
      const timeout = AbortSignal.timeout(RUN_TIMEOUT_MS);
      const runSignal = AbortSignal.any([signal, timeout]);
      const { history, state, breakpoints } = buildContext(context);
      const anthropicApi = settings.api === "anthropic-messages";
      let turns = 0;
      let capped = false;
      const messages = await runAgentLoop(
        [
          {
            role: "system",
            content: (context.go ? goPrompt : systemPrompt)(context.autonomy),
            timestamp: 0,
          },
          {
            role: "user",
            content: [...history, state].map((text) => ({
              type: "text",
              text,
            })),
            timestamp: 0,
          },
        ],
        {
          messages: [],
          tools: createTools(
            actions,
            () => {
              ended = true;
            },
            context.go !== undefined,
          ),
        },
        {
          model: describeModel(settings),
          apiKey: settings.apiKey,
          // A redirect would hand the key and the project to another host.
          fetch: ((url, init) =>
            fetch(url, { ...init, redirect: "error" })) as typeof fetch,
          maxTokens: MAX_OUTPUT_TOKENS,
          maxRetries: 2,
          timeoutMs: 60_000,
          // Sessions take longer than the five minutes of a short cache.
          cacheRetention: anthropicApi ? "long" : "short",
          identity: { userAgent: { custom: "atelier" }, attribution: null },
          toolExecution: "sequential",
          convertToLlm: (m) => m as Message[],
          // Without this, calls behind an ending one in a reply still run.
          beforeToolCall: async () =>
            ended || runSignal.aborted
              ? { block: true, reason: "The run has ended." }
              : undefined,
          finishTurn: ({ toolResults }) => {
            turns++;
            capped = turns >= MAX_TURNS && toolResults.length > 0;
            return ended || capped ? { action: "end" } : undefined;
          },
          onPayload: (payload) => {
            if (!anthropicApi) return;
            const { messages } = payload as {
              messages: { content: object[] }[];
            };
            for (const index of breakpoints) {
              const block = messages[0]?.content[index];
              if (block) {
                Object.assign(block, {
                  cache_control: { type: "ephemeral", ttl: "1h" },
                });
              }
            }
            return payload;
          },
        },
        async (event) => {
          if (
            event.type === "message_end" &&
            event.message.role === "assistant"
          ) {
            cost += event.message.usage.cost.total;
          }
        },
        runSignal,
        STREAMS[settings.api],
      );
      if (ended) return result("ended");
      if (signal.aborted) return result("aborted");
      if (timeout.aborted) return result("error", "The run timed out.");
      const last = messages.filter((m) => m.role === "assistant").at(-1);
      if (last?.stopReason === "error" || last?.stopReason === "aborted") {
        return result("error", last.errorMessage ?? "The model call failed.");
      }
      if (capped) return result("turn_cap");
      const said = last?.content
        .flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join("\n")
        .trim()
        .slice(0, SAID_CHARS);
      return { ...result("stopped"), ...(said && { said }) };
    } catch (err) {
      if (ended) return result("ended");
      if (signal.aborted) return result("aborted");
      log.error({ err }, "coordinator run failed");
      return result("error", err instanceof Error ? err.message : String(err));
    }
  };
}
