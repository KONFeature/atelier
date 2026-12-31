/**
 * Test support: a stubbed `AgentDispatch` for `AgentTaskService` tests (no ACP,
 * no sandbox). The fake hands back a controllable session handle and lets a
 * test stream `session/update` notifications into the service. The real ACP
 * wiring (incl. auto-approved permission requests) is covered by
 * `acp/agent-dispatch.test.ts`. Each fake starts on an empty in-memory
 * database, with the store production uses.
 */
import type {
  CreateElicitationResponse,
  SessionNotification,
} from "@agentclientprotocol/sdk";
import { useTestDatabase } from "../runtime/test-database.ts";
import type {
  AgentSessionCallbacks,
  OpenAgentSessionInput,
  RecoverTurnInput,
  SentPrompt,
} from "./acp/agent-dispatch.ts";
import type { TurnEnd } from "./acp/turn-watch.ts";
import type { AgentTaskServiceDeps } from "./task.service.ts";
import { DrizzleTaskStore } from "./task.store.ts";

export const OWNER = "user-1";
export const SANDBOX = "sbx-1";
export const SESSION = "sess-1";

/** The acp run every prompt of the fake is sent to. */
export const RUN = { pid: 7, startedAt: "2026-12-29T10:00:00.000Z" };

interface PendingPrompt {
  text: string;
  resolve: (stopReason: string) => void;
  reject: (err: Error) => void;
}

export function makeFake(
  opts: {
    status?: string;
    annotations?: Record<string, string> | undefined;
  } = {},
) {
  const prompts: PendingPrompt[] = [];
  const opened: OpenAgentSessionInput[] = [];
  const recovered: RecoverTurnInput[] = [];
  const steered: string[] = [];
  /** `connection` counts drops: a handle is live while it matches.
   * `unseenRestart`: the acp process restarted and only `stillLive` (which
   * asks the agent) finds out. */
  const state = {
    cancelled: 0,
    closed: 0,
    nextSession: 1,
    connection: 0,
    unseenRestart: false,
    /** What the agent says about the acp run a failed prompt was sent to. */
    restarted: false as boolean | undefined,
    stillLiveCalls: 0,
    status: opts.status ?? "running",
    /** What the end-of-turn git summary command prints. */
    gitOutput: "",
    execs: [] as { command: string; cwd?: string }[],
    /** Sandboxes `ensureRunning` was asked for. */
    woken: [] as string[],
    mayRun: true,
    projectMayRun: true,
    steerable: true,
    /** The agent says that the recovered turn runs. */
    saysRunning: false,
    /** What `recoverTurns` finds; an Error is thrown. */
    recovery: "running" as
      | "running"
      | Error
      | { gone: string; interrupted?: true }
      | { ended: TurnEnd; history: SessionNotification["update"][] },
  };
  useTestDatabase();
  const store = new DrizzleTaskStore();
  let callbacks: AgentSessionCallbacks | undefined;
  let endRecovered: ((end: TurnEnd) => void) | undefined;
  const emit = (sessionId: string, update: SessionNotification["update"]) => {
    callbacks?.onUpdate?.({ sessionId, update });
    callbacks?.onActivity?.();
  };

  const handleFor = (sessionId: string, connection = state.connection) => ({
    sessionId,
    sandboxId: SANDBOX,
    get live() {
      return connection === state.connection;
    },
    stillLive: async () => {
      state.stillLiveCalls++;
      if (state.unseenRestart) {
        state.unseenRestart = false;
        state.connection++;
      }
      return connection === state.connection;
    },
    restarted: async () => state.restarted,
    prompt: (text: string, onSending?: (sent: SentPrompt) => void) =>
      new Promise<{ stopReason: string }>((resolve, reject) => {
        prompts.push({
          text,
          resolve: (stopReason) => resolve({ stopReason }),
          reject,
        });
        onSending?.({ requestId: `c1:${text}`, run: RUN });
      }),
    steer: async (text: string) => {
      if (state.steerable) steered.push(text);
      return state.steerable;
    },
    cancel: async () => {
      state.cancelled++;
      // A cooperative agent ends the in-flight turn as `cancelled`.
      prompts.at(-1)?.resolve("cancelled");
    },
    close: async () => {
      state.closed++;
    },
  });

  const deps: AgentTaskServiceDeps = {
    runtime: {
      getStatus: () => state.status,
      exec: async (_id: string, req: { command: string; cwd?: string }) => {
        state.execs.push(req);
        return { exitCode: 0, stdout: state.gitOutput, stderr: "" };
      },
      getLabels: () => ({
        metadata: {},
        annotations:
          ("annotations" in opts
            ? opts.annotations
            : { "atelier.dev/harness": "opencode" }) ?? {},
      }),
    } as unknown as AgentTaskServiceDeps["runtime"],
    store,
    dispatch: {
      openSession: async (input: OpenAgentSessionInput) => {
        opened.push(input);
        callbacks = input.callbacks;
        if (input.resumeSessionId) return handleFor(input.resumeSessionId);
        const id = state.nextSession++;
        return handleFor(id === 1 ? SESSION : `${SESSION}-${id}`);
      },
      recoverTurns: async (_sandboxId: string, turns: RecoverTurnInput[]) => {
        const { recovery } = state;
        if (recovery instanceof Error) throw recovery;
        return turns.map((turn) => {
          recovered.push(turn);
          if (recovery !== "running" && "gone" in recovery) return recovery;
          callbacks = turn.callbacks;
          const { sessionId } = turn;
          const ended = recovery === "running" ? undefined : recovery;
          return {
            session: handleFor(sessionId),
            ended: ended !== undefined,
            running: state.saysRunning,
            end: ended
              ? Promise.resolve(ended.ended)
              : new Promise<TurnEnd>((resolve) => {
                  endRecovered = resolve;
                }),
            reload: async (onUpdate: (n: SessionNotification) => void) => {
              for (const update of ended?.history ?? []) {
                onUpdate({ sessionId, update });
              }
            },
          };
        });
      },
      todosFor: async () => [],
    } as unknown as AgentTaskServiceDeps["dispatch"],
    mayRun: () => state.mayRun,
    projectMayRun: () => state.projectMayRun,
    ensureRunning: async (id) => {
      state.woken.push(id);
      if (state.status === "paused") state.status = "running";
    },
  };

  return {
    deps,
    store,
    opened,
    prompts,
    recovered,
    steered,
    state,
    /** The recovered turn ends (or its connection drops, `lost`). */
    endRecovered: (end: TurnEnd) => endRecovered?.(end),
    update: (update: SessionNotification["update"]) => emit(SESSION, update),
    /** The agent opens a dialog with one field; resolves with the answer it
     * gets. */
    dialog(
      id: string,
      property: Record<string, unknown> = {
        type: "string",
        oneOf: [
          { const: "a", title: "Option A" },
          { const: "b", title: "Option B" },
        ],
      },
      signal: AbortSignal = new AbortController().signal,
    ): Promise<CreateElicitationResponse> | undefined {
      return callbacks?.onDialog?.({
        id,
        signal,
        connected: true,
        request: {
          mode: "form",
          sessionId: SESSION,
          message: "Which one?",
          requestedSchema: {
            type: "object",
            properties: { value: property },
            required: ["value"],
          },
        } as never,
      });
    },
    /** Stream an agent text chunk into the service. */
    say(text: string, messageId?: string, sessionId = SESSION) {
      emit(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
        ...(messageId && { messageId }),
      });
    },
    toolCall(id: string, title: string, status?: string) {
      emit(SESSION, {
        sessionUpdate: "tool_call",
        toolCallId: id,
        title,
        status,
      } as SessionNotification["update"]);
    },
    toolCallDone(id: string) {
      emit(SESSION, {
        sessionUpdate: "tool_call_update",
        toolCallId: id,
        status: "completed",
      });
    },
    /** Finish the oldest in-flight turn. */
    finish(stopReason = "end_turn") {
      prompts.shift()?.resolve(stopReason);
    },
    /** The ACP connection drops (acp restart, sandbox paused): every handle
     * opened so far stops being live. */
    dropConnection() {
      state.connection++;
    },
    /** The acp process restarts without the connection noticing: handles
     * look live until `stillLive` asks the agent. */
    restartAgentUnseen() {
      state.unseenRestart = true;
    },
  };
}
