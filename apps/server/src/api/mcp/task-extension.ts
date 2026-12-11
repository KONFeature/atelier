/**
 * The MCP Tasks extension (`io.modelcontextprotocol/tasks`, SEP-2663) for
 * Atelier's slow tools: an agent turn, a sandbox boot or a prebuild bake
 * answers a task handle, and the client follows it with `tasks/get` and
 * `tasks/cancel` instead of polling a second tool. `tasks/update` is served
 * as the extension requires, but nothing here ever waits on client input.
 *
 * Only for a 2026-07-28 request whose client declared the extension in its
 * per-request capabilities: SEP-2663 leaves the extension undefined on
 * 2025-11-25, and a server must never return a task to a client that did not
 * declare it. Every other caller gets the same tools and their polling
 * surface (`waitSeconds`, `get_task`, `get_sandbox`).
 *
 * The extension keeps no state of its own. An MCP task is a view of a record
 * Atelier already persists (an agent turn, a job), resolved by the
 * {@link McpTaskSource} whose ids it carries. A task survives a deploy as
 * well as its record does, and access is the record's own rule, checked again
 * on every `tasks/*` call: holding an id is never enough.
 *
 * A tool opts in from its handler: when `offered(ctx)`, it starts the work
 * without waiting and returns `handle(taskId, result)`, its usual immediate
 * result marked with the id. The `tools/call` middleware swaps a marked
 * result for the `CreateTaskResult`. A call that fails before the work starts
 * returns its usual `isError` result, never a task.
 */
import {
  type CallToolResult,
  CLIENT_CAPABILITIES_META_KEY,
  MissingRequiredClientCapabilityError,
  ProtocolError,
  ProtocolErrorCode,
  type ServerContext,
  type ServerExtension,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { NotFoundError, SandboxError } from "../../shared/errors.ts";
import { createChildLogger } from "../../shared/lib/logger.ts";

const log = createChildLogger("mcp-tasks");

export const TASKS_EXTENSION_ID = "io.modelcontextprotocol/tasks";

/** The `_meta` key a handler's result carries its task id under, between
 * the handler and the middleware. Never reaches the wire. */
const HANDLE_KEY = "dev.atelier/task";

const STATUS_MESSAGE_CHARS = 500;

/** A task as its source sees it. `failed` is absent on purpose: the spec
 * keeps it for JSON-RPC errors, and a failed turn or job is a tool error,
 * so it completes with an `isError` result, as the tool would have answered
 * had it waited. */
export type McpTaskState = {
  createdAt: string;
  lastUpdatedAt: string;
  statusMessage?: string;
  /** Overrides the source's default for this state. */
  pollIntervalMs?: number;
} & (
  | { status: "working" | "cancelled" }
  | { status: "completed"; result: CallToolResult }
);

export interface McpTaskSource {
  /** Whether `taskId` is one this source mints. */
  owns(taskId: string): boolean;
  /** The caller's view of the task. Throws `NotFoundError` for an unknown
   * task and for one the caller may not see, alike. */
  get(taskId: string): Promise<McpTaskState>;
  /** Ask the work to stop. Cooperative: it may finish anyway, and work that
   * cannot be stopped is left running. Throws `NotFoundError` like `get`. */
  cancel(taskId: string): Promise<void>;
  /** How long after `createdAt` the task stays readable, at least. */
  readonly ttlMs: number;
  readonly pollIntervalMs: number;
}

const taskParams = z.looseObject({ taskId: z.string().min(1) });

/** Whether the request's client declared the extension (2026-07-28 only:
 * a 2025-era request carries no envelope). */
function declaresTasks(ctx: ServerContext): boolean {
  const envelope = ctx.mcpReq.envelope as
    | Record<string, { extensions?: Record<string, unknown> } | undefined>
    | undefined;
  const declared = envelope?.[CLIENT_CAPABILITIES_META_KEY]?.extensions;
  return declared?.[TASKS_EXTENSION_ID] !== undefined;
}

function clip(text: string): string {
  return text.length > STATUS_MESSAGE_CHARS
    ? `${text.slice(0, STATUS_MESSAGE_CHARS - 1)}…`
    : text;
}

function notFound(): ProtocolError {
  return new ProtocolError(
    ProtocolErrorCode.InvalidParams,
    "Failed to retrieve task: Task not found",
  );
}

/**
 * The tasks of one `McpServer` (so one request on 2026-07-28, one session on
 * the 2025 era, where `enabled` is false and nothing is ever offered). Tool
 * modules add the sources for the ids they mint while they register.
 */
export class McpTasks {
  private readonly sources: McpTaskSource[] = [];

  constructor(private readonly enabled: boolean) {}

  /** Install on the server's `extensions` when `enabled`. */
  readonly extension: ServerExtension = {
    id: TASKS_EXTENSION_ID,
    setup: (ctx) => {
      ctx.use("tools/call", async (request, requestCtx, next) => {
        const result = await next(request, requestCtx);
        const taskId = this.takeHandle(result);
        // Never a task to a client that didn't declare the extension, even
        // from a tool that forgot to ask `offered` first.
        if (taskId === undefined || !this.offered(requestCtx)) return result;
        const found = await this.lookup(taskId).catch((error: unknown) => {
          // The work started, its handle won't resolve: answer the tool's
          // own immediate result, which names what to poll.
          log.warn({ taskId, error }, "Task gone before its handle was sent");
          return undefined;
        });
        return found ? { resultType: "task", ...found } : result;
      });
      ctx.setRequestHandler(
        "tasks/get",
        { params: taskParams },
        async ({ taskId }, requestCtx) => {
          this.requireDeclared(requestCtx);
          return this.serve(() => this.lookup(taskId));
        },
      );
      ctx.setRequestHandler(
        "tasks/update",
        { params: taskParams },
        async ({ taskId }, requestCtx) => {
          this.requireDeclared(requestCtx);
          // No task here ever asks for input: every response is for a key
          // that is not outstanding, which the spec says to ignore.
          await this.serve(() => this.lookup(taskId));
          return {};
        },
      );
      ctx.setRequestHandler(
        "tasks/cancel",
        { params: taskParams },
        async ({ taskId }, requestCtx) => {
          this.requireDeclared(requestCtx);
          await this.serve(() => this.sourceFor(taskId).cancel(taskId));
          return {};
        },
      );
    },
  };

  addSource(source: McpTaskSource): void {
    this.sources.push(source);
  }

  /** Whether this `tools/call` may answer with a task. */
  offered(ctx: ServerContext): boolean {
    return this.enabled && declaresTasks(ctx);
  }

  /** `result` (the tool's immediate answer), to be sent as the task
   * `taskId` instead. Only after `offered` said yes. */
  handle(taskId: string, result: CallToolResult): CallToolResult {
    return { ...result, _meta: { ...result._meta, [HANDLE_KEY]: taskId } };
  }

  private takeHandle(result: Record<string, unknown>): string | undefined {
    const meta = result._meta as Record<string, unknown> | undefined;
    const taskId = meta?.[HANDLE_KEY];
    if (typeof taskId !== "string") return undefined;
    delete meta?.[HANDLE_KEY];
    if (meta && Object.keys(meta).length === 0) delete result._meta;
    return taskId;
  }

  private requireDeclared(ctx: ServerContext): void {
    if (!declaresTasks(ctx)) {
      throw new MissingRequiredClientCapabilityError(
        { requiredCapabilities: { extensions: { [TASKS_EXTENSION_ID]: {} } } },
        "Missing required client capability",
      );
    }
  }

  private sourceFor(taskId: string): McpTaskSource {
    const source = this.sources.find((s) => s.owns(taskId));
    if (!source) throw new NotFoundError("Task", taskId);
    return source;
  }

  /** The task as `tasks/get` and the `CreateTaskResult` carry it. */
  private async lookup(taskId: string) {
    const source = this.sourceFor(taskId);
    const state = await source.get(taskId);
    return {
      taskId,
      status: state.status,
      ...(state.statusMessage
        ? { statusMessage: clip(state.statusMessage) }
        : {}),
      createdAt: state.createdAt,
      lastUpdatedAt: state.lastUpdatedAt,
      ttlMs: source.ttlMs,
      pollIntervalMs: state.pollIntervalMs ?? source.pollIntervalMs,
      // The tool result as it goes on the 2026-07-28 wire: the encoder
      // stamps `resultType` on the `tasks/get` result, not inside it.
      ...(state.status === "completed"
        ? { result: { ...state.result, resultType: "complete" } }
        : {}),
    };
  }

  /** Map what a source throws to the extension's JSON-RPC errors: an
   * unknown or hidden task is `-32602`, anything unexpected `-32603`. */
  private async serve<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      if (error instanceof ProtocolError) throw error;
      if (error instanceof NotFoundError) throw notFound();
      if (error instanceof SandboxError) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, error.message);
      }
      log.error({ error }, "MCP task request failed");
      throw new ProtocolError(
        ProtocolErrorCode.InternalError,
        "Internal server error",
      );
    }
  }
}
