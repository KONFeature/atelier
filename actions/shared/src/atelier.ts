/**
 * Atelier's sandbox MCP (`/mcp`) over Streamable HTTP, in the protocol
 * revision the server speaks, which the first request asks it
 * (`server/discover`):
 *  - 2026-07-28: no session, every request framed with the `_meta` envelope
 *    and the `MCP-Protocol-Version`, `Mcp-Method` and `Mcp-Name` headers. A
 *    call made with `start` may answer a task (the Tasks extension) instead
 *    of its result, followed with `getTask` and `cancelTask`.
 *  - 2025-06-18: one session (`initialize`), each request answered with JSON
 *    or a server-sent event stream. What an Atelier from before the 2026
 *    revision speaks: it answers `server/discover` 400, without a session.
 *    It keeps sessions in memory: after a restart it answers an old one 404,
 *    the transport's cue to start a new session.
 */

const MODERN = "2026-07-28";
const LEGACY = "2025-06-18";
const TASKS = "io.modelcontextprotocol/tasks";
/** Tools safe to send again after a network error or a server error: the ones
 * that only read, and two whose repeat changes nothing. `create_sandbox` is
 * idempotent by name (a retry gets the sandbox the lost call made, even one
 * still being created), `destroy_sandbox` by id. */
const RETRIED_TOOLS = new Set([
  "whoami",
  "get_sandbox",
  "get_task",
  "read_files",
  "create_sandbox",
  "destroy_sandbox",
]);
/** Waits before each retry: a 40-minute review shouldn't die of one dropped
 * connection. */
const RETRY_DELAYS_MS = [5_000, 15_000, 30_000];

type ToolResult = {
  content?: { type: string; text?: string }[];
  structuredContent?: unknown;
  isError?: boolean;
};

interface JsonRpcResponse {
  id?: number;
  result?: ToolResult & Record<string, unknown>;
  error?: { code: number; message: string };
}

/** A task the server runs a call as (2026-07-28, Tasks extension): poll it
 * with `getTask` until it leaves `working`, every `pollIntervalMs`. */
export interface McpTask {
  taskId: string;
  status: "working" | "input_required" | "completed" | "failed" | "cancelled";
  /** What it is doing now, or why it ended. */
  statusMessage?: string;
  pollIntervalMs?: number;
  /** `completed`: the tool's result (`resultData` reads it). */
  result?: ToolResult;
  /** `failed`: the protocol error it died of. */
  error?: { code: number; message: string };
}

type Era = "modern" | "legacy";

export class Atelier {
  private era: Promise<Era> | undefined;
  private sessionId: string | undefined;
  private nextId = 1;
  private readonly fetch: typeof fetch;
  private readonly retryDelaysMs: number[];

  /** `client` names the action, to the server (`clientInfo`) and in the log
   * lines `log` gets. `options.fetch` and `options.retryDelaysMs` stand in
   * for the network and the retry waits in tests. */
  constructor(
    private readonly url: string,
    private readonly apiKey: string,
    private readonly client: { name: string; log: (message: string) => void },
    options: { fetch?: typeof fetch; retryDelaysMs?: number[] } = {},
  ) {
    this.fetch = options.fetch ?? fetch;
    this.retryDelaysMs = options.retryDelaysMs ?? RETRY_DELAYS_MS;
  }

  /** Calls a tool and returns its result's data; a tool error (`isError`)
   * throws with its message. */
  async call<T>(tool: string, args: Record<string, unknown>): Promise<T> {
    const result = await this.callTool(tool, args, false);
    return resultData<T>(tool, result);
  }

  /** `call`, letting the server answer a task instead: only a 2026-07-28
   * server does, for the calls it runs as tasks. */
  async start<T>(
    tool: string,
    args: Record<string, unknown>,
  ): Promise<{ data: T } | { task: McpTask }> {
    const result = await this.callTool(tool, args, true);
    if (result.resultType === "task")
      return { task: result as unknown as McpTask };
    return { data: resultData<T>(tool, result) };
  }

  /** The task's state now (`tasks/get`). */
  async getTask(taskId: string): Promise<McpTask> {
    const { result, error } = await this.withRetries("tasks/get", true, () =>
      this.send("tasks/get", { taskId }, true),
    );
    if (error) throw new Error(`tasks/get: ${error.message}`);
    return result as unknown as McpTask;
  }

  /** Asks the server to stop the task. It may finish anyway. */
  async cancelTask(taskId: string): Promise<void> {
    const { error } = await this.withRetries("tasks/cancel", true, () =>
      this.send("tasks/cancel", { taskId }, true),
    );
    if (error) throw new Error(`tasks/cancel: ${error.message}`);
  }

  private async callTool(
    tool: string,
    args: Record<string, unknown>,
    tasks: boolean,
  ): Promise<ToolResult & Record<string, unknown>> {
    const { result, error } = await this.withRetries(
      tool,
      RETRIED_TOOLS.has(tool),
      () => this.send("tools/call", { name: tool, arguments: args }, tasks),
    );
    if (error) throw new Error(`${tool}: ${error.message}`);
    return result ?? {};
  }

  private async withRetries(
    label: string,
    retried: boolean,
    send: () => Promise<JsonRpcResponse>,
  ): Promise<JsonRpcResponse> {
    const delays = retried ? this.retryDelaysMs : [];
    for (let attempt = 0; ; attempt++) {
      try {
        return await send();
      } catch (error) {
        const delay = delays[attempt];
        // A refusal (4xx) won't change; a network error, a timeout or a 5xx
        // may.
        if (delay === undefined || error instanceof RefusedError) throw error;
        this.client.log(
          `${label} failed (${(error as Error).message}), retrying in ${delay / 1000} s`,
        );
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  /** `tasks`: declare the Tasks extension on this request (2026-07-28). */
  private async send(
    method: string,
    params: Record<string, unknown>,
    tasks: boolean,
  ): Promise<JsonRpcResponse> {
    this.era ??= this.discover().catch((error) => {
      this.era = undefined;
      throw error;
    });
    return (await this.era) === "modern"
      ? this.sendModern(method, params, tasks)
      : this.sendLegacy(method, params);
  }

  /** Which revision the server speaks: an Atelier without the 2026 one
   * refuses `server/discover` (400: no session). */
  private async discover(): Promise<Era> {
    const id = this.nextId++;
    const response = await this.post(
      this.modernMessage(id, "server/discover", {}, false),
      this.modernHeaders("server/discover", {}),
    );
    if (response.status === 401 || response.status === 403)
      throw new RefusedError(
        `server/discover: HTTP ${response.status}: ${await response.text()}`,
      );
    if (response.status >= 500)
      throw new Error(`server/discover: HTTP ${response.status}`);
    if (!response.ok) return "legacy";
    const { result } = await readMessage(response, id);
    const versions = (result as { supportedVersions?: unknown } | undefined)
      ?.supportedVersions;
    return Array.isArray(versions) && versions.includes(MODERN)
      ? "modern"
      : "legacy";
  }

  private modernMessage(
    id: number,
    method: string,
    params: Record<string, unknown>,
    tasks: boolean,
  ) {
    return {
      jsonrpc: "2.0",
      id,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": MODERN,
          "io.modelcontextprotocol/clientInfo": {
            name: this.client.name,
            version: "1",
          },
          "io.modelcontextprotocol/clientCapabilities": tasks
            ? { extensions: { [TASKS]: {} } }
            : {},
        },
      },
    };
  }

  /** The standard headers a 2026-07-28 request carries: `Mcp-Name` mirrors
   * the tool called, or the task. */
  private modernHeaders(method: string, params: Record<string, unknown>) {
    const name = method === "tools/call" ? params.name : params.taskId;
    return {
      "MCP-Protocol-Version": MODERN,
      "Mcp-Method": method,
      ...(typeof name === "string" ? { "Mcp-Name": name } : {}),
    };
  }

  private async sendModern(
    method: string,
    params: Record<string, unknown>,
    tasks: boolean,
  ): Promise<JsonRpcResponse> {
    const id = this.nextId++;
    const response = await this.post(
      this.modernMessage(id, method, params, tasks),
      this.modernHeaders(method, params),
    );
    if (!response.ok) {
      const body = await response.text();
      // A refused request still says why, in a JSON-RPC error.
      const reason = jsonRpcError(body) ?? body;
      const message = `${method}: HTTP ${response.status}: ${reason}`;
      throw response.status < 500
        ? new RefusedError(message)
        : new Error(message);
    }
    return readMessage(response, id);
  }

  private async sendLegacy(
    method: string,
    params: unknown,
    retried = false,
  ): Promise<JsonRpcResponse> {
    if (!this.sessionId) await this.initialize();
    const id = this.nextId++;
    const response = await this.post(
      { jsonrpc: "2.0", id, method, params },
      this.legacyHeaders(),
    );
    if (response.status === 404 && !retried) {
      this.sessionId = undefined;
      return this.sendLegacy(method, params, true);
    }
    if (!response.ok) {
      const message = `${method}: HTTP ${response.status}: ${await response.text()}`;
      throw response.status < 500
        ? new RefusedError(message)
        : new Error(message);
    }
    return readMessage(response, id);
  }

  private legacyHeaders() {
    return {
      "MCP-Protocol-Version": LEGACY,
      ...(this.sessionId ? { "Mcp-Session-Id": this.sessionId } : {}),
    };
  }

  private async initialize(): Promise<void> {
    const id = this.nextId++;
    const response = await this.post(
      {
        jsonrpc: "2.0",
        id,
        method: "initialize",
        params: {
          protocolVersion: LEGACY,
          capabilities: {},
          clientInfo: { name: this.client.name, version: "1" },
        },
      },
      this.legacyHeaders(),
    );
    if (!response.ok) {
      const message = `initialize: HTTP ${response.status}: ${await response.text()}`;
      throw response.status < 500
        ? new RefusedError(message)
        : new Error(message);
    }
    this.sessionId = response.headers.get("mcp-session-id") ?? undefined;
    try {
      const message = await readMessage(response, id);
      if (message.error)
        throw new Error(`initialize: ${message.error.message}`);
      const initialized = await this.post(
        { jsonrpc: "2.0", method: "notifications/initialized" },
        this.legacyHeaders(),
      );
      if (!initialized.ok)
        throw new Error(
          `notifications/initialized: HTTP ${initialized.status}`,
        );
    } catch (error) {
      // A session whose handshake didn't finish isn't one: the next call starts
      // over.
      this.sessionId = undefined;
      throw error;
    }
  }

  private post(
    message: unknown,
    headers: Record<string, string>,
  ): Promise<Response> {
    return this.fetch(this.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...headers,
      },
      body: JSON.stringify(message),
      // Above the 50 s a tool can block for (`waitSeconds`).
      signal: AbortSignal.timeout(120_000),
    });
  }
}

/** The data of a tool's result: its structured content, else its text as
 * JSON. A tool error (`isError`) throws with its message. */
export function resultData<T>(tool: string, result: ToolResult): T {
  const text = result.content?.find((c) => c.type === "text")?.text ?? "";
  if (result.isError) throw new Error(`${tool}: ${text}`);
  return (result.structuredContent ?? JSON.parse(text)) as T;
}

/** The server refused the request (4xx): sending it again won't help. */
class RefusedError extends Error {}

/** The message of a JSON-RPC error body, if `body` is one. */
function jsonRpcError(body: string): string | undefined {
  try {
    const message = (JSON.parse(body) as JsonRpcResponse).error?.message;
    return typeof message === "string" ? message : undefined;
  } catch {
    return undefined;
  }
}

/** The response to request `id`: the body itself, or the matching message of
 * its event stream. */
async function readMessage(
  response: Response,
  id: number,
): Promise<JsonRpcResponse> {
  const body = await response.text();
  if (!response.headers.get("content-type")?.includes("text/event-stream"))
    return JSON.parse(body);
  for (const event of body.split(/\r?\n\r?\n/)) {
    const data = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n");
    if (!data) continue;
    const message = JSON.parse(data) as JsonRpcResponse;
    if (message.id === id) return message;
  }
  throw new Error(`no response to request ${id} in the event stream`);
}
