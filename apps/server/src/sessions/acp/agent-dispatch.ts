/**
 * Agent-neutral ACP hub (docs/archive/design.md §3.1 "sessions/"). Speaks ACP JSON-RPC to
 * a sandbox's harness by **attaching to the already-supervised `acp` process**
 * through the runtime's unified attach bridge (agent attach.rs on :9997) —
 * not by spawning a per-session bridge subprocess. The `acp` process is
 * declared in the spec (`stdio: "bridge"`, `primary: true`, composed
 * by `apps/server/src/harnesses`); the runtime boots it once and gates
 * health on it, so by the time a session opens it is already running.
 *
 * The attach bridge is single-writer, so ALL consumers of one sandbox share
 * ONE rw attach connection ({@link SandboxAcpConnection}). AgentDispatch is
 * the single owner of that connection and the single source of truth for a
 * sandbox's live ACP state: per-sandbox event emitter, live overlay and (for
 * agents lacking `session/list`) a minimal fallback of server-created session
 * ids. Tasks (`openSession`) and the console's `SessionService` are both just
 * readers/drivers of this hub — neither owns a socket.
 *
 * Every `session/request_permission` is answered at once with an allow
 * option: sandbox agents auto-approve, the micro-VM is the boundary. Only in a
 * sandbox that `asks` (a project's) can an agent open a form for a person: it
 * goes to the session's `onDialog`.
 *
 * A turn outlives the server that started it. `recoverTurns` attaches to the
 * same acp run with its buffered output replayed and follows such a turn to
 * its end ({@link TurnWatch}).
 *
 * Session identity/title/cwd come from the agent's own `session/list` (ACP
 * 1.1+, capability-gated) rather than a server-local registry, so sessions
 * started outside this server (e.g. from a terminal) are visible too. Busy
 * state and todos have no ACP list equivalent, so they stay as ephemeral
 * per-connection overlays keyed by session id.
 *
 * sessions/ is a privileged CLIENT of the runtime API here — attach + files,
 * the same surface any caller could use. It never touches k8s directly.
 */
import {
  type ClientConnection,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
  client,
  type ListSessionsResponse,
  methods,
  PROTOCOL_VERSION,
  type PromptResponse,
  RequestError,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionInfo,
  type SessionNotification,
} from "@agentclientprotocol/sdk";
import type { AgentSessionStatus, AgentTodo } from "@atelier/spec";
import type { Harness } from "../../harnesses/harness.ts";
import { findHarness } from "../../harnesses/index.ts";
import type { AgentClient } from "../../runtime/index.ts";
import { ConflictError } from "../../shared/errors.ts";
import { safeNanoid } from "../../shared/lib/id.ts";
import { createChildLogger } from "../../shared/lib/logger.ts";
import {
  type AcpTransport,
  type ConnectionHooks,
  connectAcpWebSocket,
} from "./acp-stream.ts";
import { type TurnEnd, TurnWatch } from "./turn-watch.ts";

const log = createChildLogger("agent-dispatch");

/** The part of a harness the dispatch needs; unknown harnesses have none. */
type HarnessTraits = Omit<Harness, "compose">;

/**
 * Bounds ACP handshake calls only, never `session/prompt` (a prompt runs for
 * as long as the agent works).
 */
const ACP_HANDSHAKE_TIMEOUT_MS = 30_000;

/** `session/load` restarts the agent on the stored session and replays its
 * history, so it gets longer than a handshake. */
const ACP_LOAD_TIMEOUT_MS = 120_000;

/** Hard cap on `session/list` pagination (10 pages × ~50/page ballpark) so a
 * misbehaving agent can't make a list call loop forever. */
const MAX_LIST_PAGES = 10;

/** Aggregate wall-clock budget for a whole `session/list` (all pages). Bounds
 * a slow-but-not-timing-out agent to a dashboard-reasonable latency instead of
 * `MAX_LIST_PAGES × ACP_HANDSHAKE_TIMEOUT_MS` (which would hold the socket for
 * minutes and block the idle-close). */
const ACP_LIST_TOTAL_BUDGET_MS = 20_000;

/** How long a connection may sit with no holds and no busy sessions before
 * it's closed. Keeps dashboard polling from re-dialing on every request
 * while still releasing the socket eventually.
 * Overridable via env for tests; production always gets the 60s default. */
const ACP_IDLE_TTL_MS = Number(process.env.ACP_IDLE_TTL_MS) || 60_000;

/**
 * The supervised process that carries the ACP bridge. Convention from the
 * harness composers (`harnesses/`): the harness emits a `stdio: "bridge"`
 * primary process named `acp`. sessions/ attaches to it by name.
 */
const ACP_PROCESS_NAME = "acp";

/**
 * Which run of the `acp` process a connection talks to. When the process
 * restarts (a crash, a manual restart) the agent's attach bridge keeps the
 * socket open but wired to the dead run: writes vanish and nothing answers,
 * so the connection itself never notices. Comparing runs is how it does.
 */
interface AcpRun {
  pid: number;
  startedAt: string;
}

function sameRun(a: AcpRun, b: AcpRun): boolean {
  return a.pid === b.pid && a.startedAt === b.startedAt;
}

/** Reads the current run: `null` when acp isn't running, `undefined` when
 * the agent couldn't say (never acted on). */
type AcpRunReader = () => Promise<AcpRun | null | undefined>;

/** How often a connection with a turn in flight checks that its acp run is
 * still the one running (so a crash fails the turn instead of hanging it). */
const ACP_RUN_WATCH_MS = 10_000;
/** How long a confirmed run is trusted before a dial reuses the connection
 * without asking again. */
const ACP_RUN_RECHECK_MS = 5_000;

/** A session as surfaced to the dashboard. Sourced from `session/list` (or,
 * for agents lacking that capability, the server-created fallback); never
 * cached authoritatively. */
export interface SessionMeta {
  sessionId: string;
  title: string;
  directory: string;
  created: number;
  updated: number;
}

/** Ephemeral, per-connection live state that `session/list` cannot supply.
 * Absent entry == not server-driven right now (not busy, no todos). Created
 * lazily on the first `plan`/`session_info_update` or prompt for a session —
 * including ones this server never created. */
interface LiveSessionState {
  busyCount: number;
  todos: AgentTodo[];
  titleOverride?: string;
}

/** Minimal creation record for the capability-gated fallback used when the
 * agent doesn't support `session/list` (kept on {@link AgentDispatch}, not the
 * connection, so it survives idle-TTL reconnects). */
interface CreatedSessionEntry {
  sessionId: string;
  cwd: string;
  title: string;
  created: number;
}

/** A coarse cache-invalidation signal for the facade SSE stream (the
 * dashboard re-queries the affected resource; it never reads payloads). */
export interface SurfaceEvent {
  resource: "sessions" | "sessionStatuses" | "todos";
  sessionId?: string;
}
export type SurfaceListener = (event: SurfaceEvent) => void;

/** A form an agent opened for a person. */
export interface AgentDialog {
  /** The same when the acp run is attached again and replays the dialog. */
  id: string;
  request: CreateElicitationRequest;
  /** Aborts when the agent withdraws the dialog or the connection closes. */
  signal: AbortSignal;
  /** False once the connection closed: the agent still waits. */
  readonly connected: boolean;
}

export interface AgentSessionCallbacks {
  /** Raw ACP `session/update` notifications for this session. */
  onUpdate?: (notification: SessionNotification) => void;
  /** Any live update, those left out of `onUpdate` included. */
  onActivity?: () => void;
  /** Without it every dialog is cancelled. */
  onDialog?: (dialog: AgentDialog) => Promise<CreateElicitationResponse>;
}

/** A `session/prompt` about to be sent: what `recoverTurns` needs. */
export interface SentPrompt {
  requestId: string;
  run?: AcpRun;
}

export interface RecoverTurnInput extends SentPrompt {
  sessionId: string;
  cwd: string;
  harnessId?: string;
  callbacks: AgentSessionCallbacks;
  /** The replay reached the start of a turn: forget the updates so far. */
  onTurnStart: () => void;
}

export interface RecoveredTurn {
  session: AgentSession;
  /** It ended while nothing was attached, so `reload` is safe. */
  ended: boolean;
  /** The agent itself said that it runs. */
  running: boolean;
  end: Promise<TurnEnd>;
  /** `session/load`: kills a running turn. The history goes to `onUpdate`. */
  reload(onUpdate: (notification: SessionNotification) => void): Promise<void>;
}

export interface OpenAgentSessionInput {
  sandboxId: string;
  /** Absolute working directory for the session. */
  cwd: string;
  /** Harness dispatch id, from the spec's `atelier.dev/harness` annotation. */
  harnessId?: string;
  callbacks?: AgentSessionCallbacks;
  /** Reopen this existing agent session (`session/load`, its history and
   * context intact) instead of creating one. Needs the agent's
   * `loadSession` capability. */
  resumeSessionId?: string;
}

export interface AgentSession {
  readonly sessionId: string;
  readonly sandboxId: string;
  /** False once the connection it was opened on is gone (acp restart,
   * sandbox paused): prompting it fails, reopen it by id instead. */
  readonly live: boolean;
  /** `live`, after asking the sandbox's agent whether the acp process run
   * the session was opened on still runs: a restart the connection didn't
   * see (see {@link AcpRun}) drops the connection and gives false. */
  stillLive(): Promise<boolean>;
  /** Whether the acp run it was opened on is over; undefined while the
   * sandbox's agent can't say. */
  restarted(): Promise<boolean | undefined>;
  /** `onSending` runs right before the request goes out. */
  prompt(
    text: string,
    onSending?: (sent: SentPrompt) => void,
  ): Promise<PromptResponse>;
  /** Add a message to the running turn. False when the agent didn't take it:
   * no turn runs, or the harness has no steering. */
  steer(text: string): Promise<boolean>;
  cancel(): Promise<void>;
  close(): Promise<void>;
}

/** Reject `op` if it doesn't settle within `ms` (does not tear the shared
 * connection down — a slow handshake shouldn't kill sibling sessions). */
async function withTimeout<T>(
  op: Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`ACP ${label} timed out after ${ms}ms`)),
      ms,
    );
  });
  try {
    return await Promise.race([op, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function planEntryStatusToTodo(status: string): AgentTodo["status"] {
  switch (status) {
    case "in_progress":
      return "in_progress";
    case "completed":
      return "completed";
    default:
      return "pending";
  }
}

/** pi-acp's fallback for an extension's dialog it can't show as a form: a
 * question for a person, not a permission. */
const PI_DIALOG_PREFIX = "pi-ui-";

/** The auto-approve answer to a permission request: a persistent allow when
 * offered (so the agent stops asking), else a once-allow, else any option
 * that isn't a reject. Never a reject; "cancelled" only when the agent
 * offers nothing else. */
function autoApprove(
  request: RequestPermissionRequest,
): RequestPermissionResponse {
  const option =
    request.options.find((o) => o.kind === "allow_always") ??
    request.options.find((o) => o.kind === "allow_once") ??
    request.options.find((o) => !o.kind.startsWith("reject"));
  if (!option) {
    log.warn(
      { sessionId: request.sessionId, options: request.options },
      "permission request offers no allow option; answering cancelled",
    );
    return { outcome: { outcome: "cancelled" } };
  }
  return { outcome: { outcome: "selected", optionId: option.optionId } };
}

type AgentProxy = ClientConnection["agent"];

/**
 * One shared ACP connection to a sandbox's `acp` process. Owns the single rw
 * attach WebSocket + ACP client connection and, for its lifetime, the
 * session update handlers and the ephemeral live overlay (busy/todos/title). Forwards coarse invalidation signals out via
 * `emit` (owned by AgentDispatch, so it survives connection churn).
 *
 * The socket is governed by a hold-count + idle TTL (see `acquire`/`release`),
 * not by registry occupancy: a hold or a busy session keeps it open; once none of those apply it closes after
 * {@link ACP_IDLE_TTL_MS} of inactivity. SSE subscribers never hold it open —
 * watching is free.
 */
class SandboxAcpConnection {
  private readonly liveState = new Map<string, LiveSessionState>();
  private readonly updateHandlers = new Map<
    string,
    (notification: SessionNotification) => void
  >();
  private readonly dialogHandlers = new Map<
    string,
    NonNullable<AgentSessionCallbacks["onDialog"]>
  >();
  private readonly sendingHandlers = new Map<
    string,
    (sent: SentPrompt) => void
  >();
  private closed = false;
  /** Whether the agent advertised `sessionCapabilities.close` at initialize. */
  canCloseSession = false;
  /** Whether the agent advertised `sessionCapabilities.list` at initialize. */
  canListSessions = false;
  /** Whether the agent advertised `loadSession` at initialize. */
  canLoadSession = false;
  /** Whether the agent advertised `sessionCapabilities.resume`. */
  private canResumeSession = false;
  /** Prefix of dialog ids: request ids are unique within one acp run. */
  private readonly dialogScope: string;
  private holdCount = 0;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  /** When `run` was last confirmed as the current one. */
  private runCheckedAt = 0;
  private runLost = false;
  private runWatch: ReturnType<typeof setInterval> | undefined;

  /** Whether the socket has been torn down (idle-close or peer drop). A session
   * handle captured before the drop uses this to fail fast rather than prompt
   * into a dead connection. */
  get isClosed(): boolean {
    return this.closed;
  }

  get whenClosed(): Promise<void> {
    return this.connection.closed;
  }

  private constructor(
    private readonly sandboxId: string,
    private readonly transport: AcpTransport,
    private readonly connection: ClientConnection,
    readonly acp: AgentProxy,
    private readonly onGone: (self: SandboxAcpConnection) => void,
    private readonly emit: (event: SurfaceEvent) => void,
    /** Shared with {@link AgentDispatch}; outlives this connection instance
     * (idle-TTL reconnects must not lose track of server-created sessions on
     * agents without `session/list`). */
    private readonly createdSessions: Map<string, CreatedSessionEntry>,
    /** The `agent` idle signal: a prompt starting or ending, a permission
     * request. Not `session/update`: a notification says nothing about
     * whether the sandbox is in use. A live turn is covered anyway: it blocks
     * the pause until `markBusy` ends it. */
    private readonly touch: () => void,
    /** The acp run this socket attached to; `undefined` if unknown. */
    readonly run: AcpRun | undefined,
    private readonly currentRun: AcpRunReader,
    private readonly runWatchMs: number,
  ) {
    this.dialogScope = run ? `${run.pid}:${run.startedAt}` : safeNanoid();
  }

  static async open(
    sandboxId: string,
    url: string,
    onGone: (self: SandboxAcpConnection) => void,
    emit: (event: SurfaceEvent) => void,
    createdSessions: Map<string, CreatedSessionEntry>,
    touch: () => void,
    run: { at: AcpRun | undefined; read: AcpRunReader; watchMs: number },
    asks: boolean,
    recovery: Recovery | undefined,
  ): Promise<SandboxAcpConnection> {
    const transport = connectAcpWebSocket(url, {
      adopted: recovery?.adopted,
      onPrompt: (sessionId, requestId) =>
        conn.sendingHandlers.get(sessionId)?.({ requestId, run: conn.run }),
    });
    // `conn` is captured by the handlers below; it's assigned before any frame
    // can arrive (handlers only fire after `transport.ready`).
    let conn: SandboxAcpConnection;
    const connection = client({ name: "atelier-server" })
      .onNotification(methods.client.session.update, (ctx) => {
        conn.handleUpdate(ctx.params);
      })
      .onRequest(methods.client.session.requestPermission, (ctx) => {
        conn.touch();
        const { toolCallId } = ctx.params.toolCall;
        return asks && toolCallId.startsWith(PI_DIALOG_PREFIX)
          ? { outcome: { outcome: "cancelled" } }
          : autoApprove(ctx.params);
      })
      .onRequest(methods.client.elicitation.create, (ctx) =>
        conn.askPerson(ctx.params, ctx.requestId, ctx.signal),
      )
      .connect(transport.stream);
    conn = new SandboxAcpConnection(
      sandboxId,
      transport,
      connection,
      connection.agent,
      onGone,
      emit,
      createdSessions,
      touch,
      run.at,
      run.read,
      run.watchMs,
    );
    // Before the socket opens: the replay is the first thing it brings.
    recovery?.prepare(conn);

    try {
      await transport.ready;
      const init = await withTimeout(
        connection.agent.request(methods.agent.initialize, {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: asks ? { elicitation: { form: {} } } : {},
        }),
        ACP_HANDSHAKE_TIMEOUT_MS,
        "initialize",
      );
      conn.canCloseSession =
        init.agentCapabilities?.sessionCapabilities?.close != null;
      conn.canListSessions =
        init.agentCapabilities?.sessionCapabilities?.list != null;
      conn.canLoadSession = init.agentCapabilities?.loadSession === true;
      conn.canResumeSession =
        init.agentCapabilities?.sessionCapabilities?.resume != null;
    } catch (err) {
      conn.close();
      throw err;
    }
    // A dropped socket (e.g. the acp process restarted) invalidates every
    // session on it; drop the connection so the next open() reconnects.
    void connection.closed.finally(() => conn.close());
    return conn;
  }

  // ── hold / idle-TTL lifecycle ─────────────────────────────────────────────

  /** Mark the connection in-use (an in-flight list/dial/prompt). Cancels any
   * pending idle-close. Always pair with `release()`. */
  acquire(): void {
    this.holdCount++;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  /** Release a hold acquired via `acquire()`. Arms the idle-close timer once
   * nothing else (holds, busy sessions) needs the socket. */
  release(): void {
    this.holdCount = Math.max(0, this.holdCount - 1);
    this.maybeScheduleIdleClose();
  }

  private isIdleBlocked(): boolean {
    if (this.holdCount > 0) return true;
    for (const state of this.liveState.values()) {
      if (state.busyCount > 0) return true;
    }
    return false;
  }

  private maybeScheduleIdleClose(): void {
    if (this.closed || this.idleTimer || this.isIdleBlocked()) return;
    // Recheck at fire time, not just at arm time: a prompt may start after
    // the timer is armed and must still keep the socket open.
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (!this.isIdleBlocked()) this.close();
    }, ACP_IDLE_TTL_MS);
  }

  // ── ACP inbound ──────────────────────────────────────────────────────────

  private getOrCreateLiveState(sessionId: string): LiveSessionState {
    let state = this.liveState.get(sessionId);
    if (!state) {
      state = { busyCount: 0, todos: [] };
      this.liveState.set(sessionId, state);
    }
    return state;
  }

  private async askPerson(
    request: CreateElicitationRequest,
    requestId: unknown,
    signal: AbortSignal,
  ): Promise<CreateElicitationResponse> {
    this.touch();
    const onDialog =
      "sessionId" in request && typeof request.sessionId === "string"
        ? this.dialogHandlers.get(request.sessionId)
        : undefined;
    if (!onDialog) return { action: "cancel" };
    const { connection } = this;
    return onDialog({
      id: `${this.dialogScope}:${requestId}`,
      request,
      signal,
      get connected() {
        return !connection.signal.aborted;
      },
    });
  }

  private handleUpdate(notification: SessionNotification): void {
    // Session handler first (raw passthrough), regardless of live state.
    this.updateHandlers.get(notification.sessionId)?.(notification);

    const update = notification.update;
    if (update.sessionUpdate === "plan") {
      const state = this.getOrCreateLiveState(notification.sessionId);
      state.todos = update.entries.map((e) => ({
        content: e.content,
        status: planEntryStatusToTodo(e.status),
        priority: e.priority,
      }));
      this.emit({ resource: "todos", sessionId: notification.sessionId });
      return;
    }
    if (update.sessionUpdate === "session_info_update") {
      // `undefined` = field absent (no change); `null` = explicit clear, which
      // drops our override so listSessions falls back to SessionInfo.title.
      if (update.title !== undefined) {
        const state = this.getOrCreateLiveState(notification.sessionId);
        state.titleOverride = update.title ?? undefined;
        this.emit({ resource: "sessions" });
      }
      return;
    }
    // Other update kinds (message chunks, tool calls, ...) carry nothing this
    // hub tracks — the passthrough above already forwarded them.
  }

  // ── sessions ───────────────────────────────────────────────────────────────

  /** Create a session; `meta` is the response's `_meta` (harness extras). */
  async newSession(
    cwd: string,
    title: string,
  ): Promise<{ sessionId: string; meta: Record<string, unknown> | undefined }> {
    const created = await withTimeout(
      this.acp.request(methods.agent.session.new, { cwd, mcpServers: [] }),
      ACP_HANDSHAKE_TIMEOUT_MS,
      "session/new",
    );
    // The fallback registry is only ever READ when the agent lacks
    // `session/list`; populating it for list-capable agents (the common case)
    // would leak an entry per session that nothing prunes. Skip it there.
    if (!this.canListSessions) {
      this.createdSessions.set(created.sessionId, {
        sessionId: created.sessionId,
        cwd,
        title,
        created: Date.now(),
      });
    }
    this.emit({ resource: "sessions" });
    return { sessionId: created.sessionId, meta: created._meta ?? undefined };
  }

  /** Reopen an existing agent session. The agent replays its history as
   * `session/update`s before answering; register the session's update
   * handler after this resolves so the replay isn't taken for new output. */
  async loadSession(sessionId: string, cwd: string): Promise<void> {
    await withTimeout(
      this.acp.request(methods.agent.session.load, {
        sessionId,
        cwd,
        mcpServers: [],
      }),
      ACP_LOAD_TIMEOUT_MS,
      "session/load",
    );
    this.emit({ resource: "sessions" });
  }

  /** Reattach to a session of this acp run, leaving a running turn alone
   * (`session/load` would kill it). The agent's output reaches us without it,
   * so an agent that lacks the method is fine. */
  async resumeSession(sessionId: string, cwd: string): Promise<void> {
    if (!this.canResumeSession) return;
    await withTimeout(
      this.acp.request(methods.agent.session.resume, {
        sessionId,
        cwd,
        mcpServers: [],
      }),
      ACP_LOAD_TIMEOUT_MS,
      "session/resume",
    );
  }

  registerUpdateHandler(
    sessionId: string,
    handler: (notification: SessionNotification) => void,
  ): void {
    this.updateHandlers.set(sessionId, handler);
  }

  registerDialogHandler(
    sessionId: string,
    handler: AgentSessionCallbacks["onDialog"],
  ): void {
    if (handler) this.dialogHandlers.set(sessionId, handler);
  }

  onSending(
    sessionId: string,
    handler: ((sent: SentPrompt) => void) | undefined,
  ): void {
    if (handler) this.sendingHandlers.set(sessionId, handler);
    else this.sendingHandlers.delete(sessionId);
  }

  markBusy(sessionId: string, delta: number): void {
    this.touch();
    const state = this.getOrCreateLiveState(sessionId);
    state.busyCount = Math.max(0, state.busyCount + delta);
    this.emit({ resource: "sessionStatuses" });
    this.maybeScheduleIdleClose();
    this.watchRunWhileBusy();
  }

  // ── acp process run ──────────────────────────────────────────────────────

  /**
   * Whether the acp run this socket attached to is still the one running.
   * If it restarted or stopped, close the connection: requests in flight
   * (a turn) fail with the reason, and the next use dials the new run.
   * `maxAgeMs` reuses a recent confirmation; an agent that can't say (or a
   * run unknown since the dial) counts as still running.
   */
  async verifyRun(maxAgeMs = 0): Promise<boolean> {
    if (this.closed) return false;
    if (!this.run || Date.now() - this.runCheckedAt < maxAgeMs) return true;
    const current = await this.currentRun();
    if (this.closed) return false;
    if (current === undefined) return true;
    if (current && sameRun(current, this.run)) {
      this.runCheckedAt = Date.now();
      return true;
    }
    log.warn(
      { sandboxId: this.sandboxId, was: this.run, now: current },
      "acp process run changed under a live ACP connection; dropping it",
    );
    this.runLost = true;
    this.close(
      new Error(
        `The sandbox's agent process (acp) ${current ? "restarted" : "stopped"} (a crash or a restart), so this ACP session dropped; prompting the task again reopens it`,
      ),
    );
    return false;
  }

  async restarted(): Promise<boolean | undefined> {
    if (this.runLost || !this.run) return this.runLost;
    const current = await this.currentRun();
    if (current === undefined) return undefined;
    return current === null || !sameRun(current, this.run);
  }

  /** Check the run every `runWatchMs` while a turn is in flight. */
  private watchRunWhileBusy(): void {
    const busy = [...this.liveState.values()].some((s) => s.busyCount > 0);
    if (busy && !this.runWatch && this.run && !this.closed) {
      this.runWatch = setInterval(() => void this.verifyRun(), this.runWatchMs);
    } else if (!busy && this.runWatch) {
      clearInterval(this.runWatch);
      this.runWatch = undefined;
    }
  }

  cancel(sessionId: string): Promise<void> {
    return this.acp.notify(methods.agent.session.cancel, { sessionId });
  }

  /** Free agent-side session state (capability-gated) + drop it from the
   * fallback registry. Idempotent-ish: returns whether it was known here or
   * the agent-side close succeeded. */
  async closeSession(sessionId: string): Promise<boolean> {
    const hadFallback = this.createdSessions.delete(sessionId);
    this.liveState.delete(sessionId);
    this.updateHandlers.delete(sessionId);
    this.dialogHandlers.delete(sessionId);
    this.sendingHandlers.delete(sessionId);
    let closed = hadFallback;
    if (this.canCloseSession) {
      try {
        await withTimeout(
          this.acp.request(methods.agent.session.close, { sessionId }),
          ACP_HANDSHAKE_TIMEOUT_MS,
          "session/close",
        );
        closed = true;
      } catch (err) {
        log.warn({ sessionId, err }, "session/close failed");
      }
    }
    this.emit({ resource: "sessions" });
    this.maybeScheduleIdleClose();
    return closed;
  }

  // ── surface reads (dial: session/list, or the fallback) ────────────────────

  private toSessionMeta(info: SessionInfo): SessionMeta {
    const live = this.liveState.get(info.sessionId);
    // ACP `SessionInfo` has no creation timestamp — `created` mirrors
    // `updatedAt` (best available); list-sourced sessions can't sort by age.
    const updated = info.updatedAt ? Date.parse(info.updatedAt) : 0;
    return {
      sessionId: info.sessionId,
      title: live?.titleOverride ?? info.title ?? titleFor(info.cwd),
      directory: info.cwd,
      created: updated,
      updated,
    };
  }

  private toFallbackMeta(entry: CreatedSessionEntry): SessionMeta {
    const live = this.liveState.get(entry.sessionId);
    return {
      sessionId: entry.sessionId,
      title: live?.titleOverride ?? entry.title,
      directory: entry.cwd,
      created: entry.created,
      updated: entry.created,
    };
  }

  async listSessions(): Promise<SessionMeta[]> {
    if (!this.canListSessions) {
      return [...this.createdSessions.values()].map((entry) =>
        this.toFallbackMeta(entry),
      );
    }
    const infos: SessionInfo[] = [];
    let cursor: string | undefined;
    const deadline = Date.now() + ACP_LIST_TOTAL_BUDGET_MS;
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        log.warn(
          { pages: page },
          "session/list total budget exhausted; returning partial list",
        );
        break;
      }
      const res = await this.requestSessionListPage(cursor, deadline);
      // A spec-compliant agent always returns an array; guard anyway so a
      // malformed response degrades to empty instead of throwing on spread.
      infos.push(...(res.sessions ?? []));
      cursor = res.nextCursor ?? undefined;
      if (!cursor) break;
      if (page === MAX_LIST_PAGES - 1) {
        log.warn(
          { pages: MAX_LIST_PAGES },
          "session/list pagination cap reached; some sessions may be missing",
        );
      }
    }
    return infos.map((info) => this.toSessionMeta(info));
  }

  /** One `session/list` page. pi-acp intermittently returns a `null` sessions
   * array on the FIRST call after a fresh connect (its session store isn't
   * warm yet); the immediate retry on the same connection returns the real
   * page. Retry once on a null `sessions` to spare the caller an empty first
   * poll. Bounded by the shared list budget. */
  private async requestSessionListPage(
    cursor: string | undefined,
    deadline: number,
  ): Promise<ListSessionsResponse> {
    const call = () =>
      withTimeout(
        this.acp.request(methods.agent.session.list, { cursor }),
        Math.min(Math.max(deadline - Date.now(), 1), ACP_HANDSHAKE_TIMEOUT_MS),
        "session/list",
      );
    const res = await call();
    if (res.sessions != null) return res;
    const retry = await call();
    if (retry.sessions == null) {
      log.warn(
        "session/list returned a null sessions array after retry; treating as empty",
      );
    }
    return retry;
  }

  /** `session/list` + find. Never `session/load` — that replays history and
   * has side effects; reads must stay side-effect free. */
  async getSession(sessionId: string): Promise<SessionMeta | undefined> {
    const sessions = await this.listSessions();
    return sessions.find((s) => s.sessionId === sessionId);
  }

  async statuses(): Promise<Record<string, AgentSessionStatus>> {
    const sessions = await this.listSessions();
    const out: Record<string, AgentSessionStatus> = {};
    for (const s of sessions) {
      const busy = (this.liveState.get(s.sessionId)?.busyCount ?? 0) > 0;
      out[s.sessionId] = { type: busy ? "busy" : "idle" };
    }
    return out;
  }

  todosFor(sessionId: string): AgentTodo[] {
    return this.liveState.get(sessionId)?.todos ?? [];
  }

  /** Turns in flight. */
  work(): { turns: number } {
    let turns = 0;
    for (const state of this.liveState.values()) turns += state.busyCount;
    return { turns };
  }

  /** Tear down the socket + ACP connection (idempotent). Does NOT touch `createdSessions` — that fallback registry is owned by
   * `AgentDispatch` and must survive an idle-TTL reconnect. Requests in
   * flight fail with `reason`. */
  close(reason?: Error): void {
    if (this.closed) return;
    this.closed = true;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    if (this.runWatch) {
      clearInterval(this.runWatch);
      this.runWatch = undefined;
    }
    this.liveState.clear();
    this.updateHandlers.clear();
    this.dialogHandlers.clear();
    this.sendingHandlers.clear();
    // The connection first, so in-flight requests get `reason` rather than
    // whatever the closing socket would give them.
    this.connection.close(reason);
    this.transport.close();
    this.onGone(this);
  }
}

/** What a connection dialled to pick turns up again needs before it opens. */
interface Recovery {
  adopted: NonNullable<ConnectionHooks["adopted"]>;
  prepare(conn: SandboxAcpConnection): void;
}

export class AgentDispatch {
  /**
   * One shared ACP connection per sandbox, stored as the in-flight promise so
   * concurrent dials dedupe onto a single rw attach (two rw attaches would
   * collide at the single-writer bridge).
   */
  private readonly connections = new Map<
    string,
    Promise<SandboxAcpConnection>
  >();
  /** Resolved connections, for synchronous lazy-read (no dial). */
  private readonly live = new Map<string, SandboxAcpConnection>();
  /** Per-sandbox event subscribers. Kept on the hub (NOT the connection) so an
   * SSE watcher survives connection churn and is never a refcount participant
   * that could strand or wipe the socket. */
  private readonly subscribers = new Map<string, Set<SurfaceListener>>();
  /** Capability-gated fallback for agents without `session/list`: ids this
   * server created. Kept per-sandbox on the hub (not the connection) so an
   * idle-TTL reconnect doesn't lose track of them. */
  private readonly createdSessions = new Map<
    string,
    Map<string, CreatedSessionEntry>
  >();

  constructor(
    private readonly deps: {
      agentClient: AgentClient;
      /** ACP traffic seen for a sandbox (the `agent` idle signal). */
      onActivity?: (sandboxId: string) => void;
      /** Whether a person answers the questions of this sandbox's agent. */
      asks?: (sandboxId: string) => boolean;
      /** Overrides {@link ACP_RUN_WATCH_MS} (tests). */
      runWatchMs?: number;
    },
  ) {}

  /** The sandbox's current acp run, from the agent's process list. */
  private async acpRun(sandboxId: string): Promise<AcpRun | null | undefined> {
    let processes: Awaited<ReturnType<AgentClient["processList"]>>["processes"];
    try {
      ({ processes } = await this.deps.agentClient.processList(sandboxId));
    } catch (err) {
      log.debug({ sandboxId, err }, "acp process run unknown");
      return undefined;
    }
    const acp = processes.find((p) => p.name === ACP_PROCESS_NAME);
    if (acp?.status !== "running" || !acp.pid) return null;
    return { pid: acp.pid, startedAt: acp.startedAt };
  }

  // ── event emitter ─────────────────────────────────────────────────────────

  /** Watch a sandbox's coarse invalidation signals. Does NOT dial. */
  subscribe(sandboxId: string, listener: SurfaceListener): () => void {
    let set = this.subscribers.get(sandboxId);
    if (!set) {
      set = new Set();
      this.subscribers.set(sandboxId, set);
    }
    set.add(listener);
    return () => {
      const s = this.subscribers.get(sandboxId);
      if (!s) return;
      s.delete(listener);
      if (s.size === 0) this.subscribers.delete(sandboxId);
    };
  }

  private emit(sandboxId: string, event: SurfaceEvent): void {
    const set = this.subscribers.get(sandboxId);
    if (!set) return;
    for (const listener of set) {
      try {
        listener(event);
      } catch (err) {
        log.warn({ sandboxId, err }, "surface listener threw");
      }
    }
  }

  // ── connection lifecycle ──────────────────────────────────────────────────

  private createdSessionsFor(
    sandboxId: string,
  ): Map<string, CreatedSessionEntry> {
    let map = this.createdSessions.get(sandboxId);
    if (!map) {
      map = new Map();
      this.createdSessions.set(sandboxId, map);
    }
    return map;
  }

  /** With `recovery`, there must be no connection yet: it takes the writer
   * slot over and gets the agent's buffered output first. */
  private connectionFor(
    sandboxId: string,
    recovery?: Recovery,
  ): Promise<SandboxAcpConnection> {
    const existing = this.connections.get(sandboxId);
    if (existing) return existing;
    const createdSessions = this.createdSessionsFor(sandboxId);
    const pending: Promise<SandboxAcpConnection> = (async () => {
      // Read before attaching: a restart in between then looks like one
      // after (a needless redial), never the other way round (a dead run
      // taken for the live one).
      const run = await this.acpRun(sandboxId);
      if (run === null) {
        throw new ConflictError(
          `The agent process (acp) of sandbox ${sandboxId} isn't running; retry once it has restarted`,
        );
      }
      const url = new URL(
        await this.deps.agentClient.attachUrl(
          sandboxId,
          ACP_PROCESS_NAME,
          "rw",
          { replay: recovery !== undefined },
        ),
      );
      if (recovery) {
        url.searchParams.set("takeover", "1");
        url.searchParams.set("replay", "1");
      }
      const conn = await SandboxAcpConnection.open(
        sandboxId,
        url.href,
        (self) => {
          // Synchronously, so a dropped connection is never handed out.
          if (this.live.get(sandboxId) === self) this.live.delete(sandboxId);
          if (this.connections.get(sandboxId) === pending) {
            this.connections.delete(sandboxId);
          }
          // Drop an empty fallback map so read-only dials don't leak one entry
          // per sandbox ever touched (list-capable agents never populate it).
          if (createdSessions.size === 0) {
            this.createdSessions.delete(sandboxId);
          }
        },
        (event) => this.emit(sandboxId, event),
        createdSessions,
        () => this.deps.onActivity?.(sandboxId),
        {
          at: run,
          read: () => this.acpRun(sandboxId),
          watchMs: this.deps.runWatchMs ?? ACP_RUN_WATCH_MS,
        },
        this.deps.asks?.(sandboxId) ?? false,
        recovery,
      );
      this.live.set(sandboxId, conn);
      return conn;
    })();
    this.connections.set(sandboxId, pending);
    // A failed open (attach/initialize) must not leave a rejected promise
    // cached, or the sandbox could never reconnect.
    pending.catch(() => {
      if (this.connections.get(sandboxId) === pending) {
        this.connections.delete(sandboxId);
      }
    });
    return pending;
  }

  /** The sandbox's connection, dialed again when the cached one is attached
   * to an acp run that is gone (see {@link AcpRun}). */
  private async freshConnection(
    sandboxId: string,
  ): Promise<SandboxAcpConnection> {
    const conn = await this.connectionFor(sandboxId);
    if (await conn.verifyRun(ACP_RUN_RECHECK_MS)) return conn;
    return this.connectionFor(sandboxId);
  }

  /** Dial (or reuse) the sandbox's connection, holding it for the duration of
   * `fn` so it can't idle-close mid-operation. */
  private async withHold<T>(
    sandboxId: string,
    fn: (conn: SandboxAcpConnection) => Promise<T>,
  ): Promise<T> {
    const conn = await this.freshConnection(sandboxId);
    conn.acquire();
    try {
      return await fn(conn);
    } finally {
      conn.release();
    }
  }

  // ── surface reads (dial as needed; held for the call's duration) ───────────

  sessionsFor(sandboxId: string): Promise<SessionMeta[]> {
    return this.withHold(sandboxId, (conn) => conn.listSessions());
  }

  sessionFor(
    sandboxId: string,
    sessionId: string,
  ): Promise<SessionMeta | undefined> {
    return this.withHold(sandboxId, (conn) => conn.getSession(sessionId));
  }

  statusesFor(sandboxId: string): Promise<Record<string, AgentSessionStatus>> {
    return this.withHold(sandboxId, (conn) => conn.statuses());
  }

  /** Todos live only in the connection's in-memory overlay (populated by
   * `plan` notifications during a server-driven prompt). Lazy read, never
   * dial: no live connection → no server-driven prompt → empty. */
  todosFor(sandboxId: string, sessionId: string): Promise<AgentTodo[]> {
    return Promise.resolve(this.live.get(sandboxId)?.todosFor(sessionId) ?? []);
  }

  // ── surface reads (lazy: no live connection → empty, never dial) ───────────

  /** Server-driven ACP turns in flight on a sandbox right now; any blocks
   * an idle pause. Lazy read: no live connection means none. */
  workFor(sandboxId: string): { turns: number } {
    return this.live.get(sandboxId)?.work() ?? { turns: 0 };
  }

  // ── surface drivers ─────────────────────────────────────────────────────────

  async closeSession(sandboxId: string, sessionId: string): Promise<boolean> {
    const conn = this.live.get(sandboxId);
    if (!conn) return false;
    // Hold across the close RPC so the idle timer can't fire mid-call (which
    // would tear the socket and turn a valid close into a spurious failure).
    conn.acquire();
    try {
      return await conn.closeSession(sessionId);
    } finally {
      conn.release();
    }
  }

  async abortSession(sandboxId: string, sessionId: string): Promise<boolean> {
    const conn = this.live.get(sandboxId);
    if (!conn) return false;
    conn.acquire();
    try {
      await conn.cancel(sessionId);
      return true;
    } finally {
      conn.release();
    }
  }

  // ── task sessions ──────────────────────────────────────────────────────────────

  async openSession(input: OpenAgentSessionInput): Promise<AgentSession> {
    const harness: HarnessTraits = findHarness(input.harnessId) ?? {};
    const conn = await this.freshConnection(input.sandboxId);
    // Hold for the SESSION'S LIFETIME (released in `close()`), not just for
    // newSession: an open task session is active use, so the socket must not
    // idle-close under it (faithful to the pre-`session/list` behavior where a
    // non-empty registry kept the socket open). A caller that never calls
    // close() keeps one hold, same failure mode as any explicit-close resource.
    conn.acquire();
    // The lifetime hold is released exactly once — on the first close(), or if
    // newSession fails below. Guarding it lets a client's disconnect handler
    // and an explicit close() both call close() without over-releasing the
    // shared hold count (which would strand or prematurely idle-close the
    // socket for sibling sessions).
    let holdReleased = false;
    const releaseHold = () => {
      if (holdReleased) return;
      holdReleased = true;
      conn.release();
    };
    let sessionId: string;
    let startupNotice: string | undefined;
    try {
      if (input.resumeSessionId) {
        if (!conn.canLoadSession) {
          throw new ConflictError(
            `The ${input.harnessId ?? "unknown"} agent can't reopen a session (no ACP loadSession capability); start a new one`,
          );
        }
        await conn.loadSession(input.resumeSessionId, input.cwd);
        sessionId = input.resumeSessionId;
      } else {
        const created = await conn.newSession(input.cwd, titleFor(input.cwd));
        sessionId = created.sessionId;
        startupNotice = harness.startupNotice?.(created.meta);
      }
    } catch (err) {
      releaseHold();
      throw err;
    }
    const { onUpdate, onActivity, onDialog } = input.callbacks ?? {};
    const forward = withoutNotices(harness, startupNotice, onUpdate);
    conn.registerUpdateHandler(sessionId, (notification) => {
      forward(notification);
      onActivity?.();
    });
    conn.registerDialogHandler(sessionId, onDialog);

    log.info(
      {
        sandboxId: input.sandboxId,
        sessionId,
        harness: input.harnessId,
        resumed: input.resumeSessionId !== undefined,
      },
      "ACP session opened",
    );
    return this.sessionOn(
      conn,
      input.sandboxId,
      sessionId,
      harness,
      releaseHold,
    );
  }

  /** The handle of a session open on `conn`. */
  private sessionOn(
    conn: SandboxAcpConnection,
    sandboxId: string,
    sessionId: string,
    harness: HarnessTraits,
    releaseHold: () => void,
  ): AgentSession {
    return {
      sessionId,
      sandboxId,
      get live() {
        return !conn.isClosed;
      },
      stillLive: () => conn.verifyRun(),
      restarted: () => conn.restarted(),
      prompt: async (text, onSending) => {
        // Re-resolve the owning connection each prompt. If it dropped (acp
        // restart / idle-close race) and was replaced, the agent-side session
        // no longer exists on the new connection (we don't session/load), so
        // fail fast with an actionable error instead of prompting into a dead
        // or mismatched socket.
        const active = await this.connectionFor(sandboxId);
        if (active !== conn || conn.isClosed) {
          throw new Error(
            `ACP session ${sessionId} is no longer live (connection was replaced); reopen the session`,
          );
        }
        conn.markBusy(sessionId, 1);
        conn.onSending(sessionId, onSending);
        try {
          return await conn.acp.request(methods.agent.session.prompt, {
            sessionId,
            prompt: [{ type: "text", text }],
          });
        } finally {
          conn.markBusy(sessionId, -1);
        }
      },
      steer: async (text) => {
        if (!harness.steeringMethod || conn.isClosed) return false;
        const { outcome } = await withTimeout(
          conn.acp.request<{ outcome?: string }>(harness.steeringMethod, {
            sessionId,
            prompt: [{ type: "text", text }],
            _meta: { steering: { idleBehavior: "promptRequired" } },
          }),
          ACP_HANDSHAKE_TIMEOUT_MS,
          "steering",
        );
        return outcome === "injected";
      },
      cancel: () => conn.cancel(sessionId),
      close: async () => {
        try {
          await conn.closeSession(sessionId);
        } finally {
          releaseHold();
        }
      },
    };
  }

  /**
   * Pick up the turns a previous connection to this sandbox left running, all
   * at once: the agent replays its output only when a connection opens.
   * Results are in input order; `gone` says why a turn can't be running any
   * more. Throws when that can't be told now (try again later).
   */
  async recoverTurns(
    sandboxId: string,
    turns: RecoverTurnInput[],
  ): Promise<(RecoveredTurn | { gone: string; interrupted?: true })[]> {
    const run = await this.acpRun(sandboxId);
    if (run === undefined) {
      throw new Error(`The agent of sandbox ${sandboxId} can't be reached`);
    }
    const isGone = (turn: RecoverTurnInput) =>
      run === null || (turn.run !== undefined && !sameRun(turn.run, run));
    const gone = {
      gone: `The sandbox's agent process (acp) ${run ? "restarted" : "stopped"}, which ended this turn`,
      interrupted: true as const,
    };
    if (turns.every(isGone)) return turns.map(() => gone);

    const watches = new Map<RecoverTurnInput, TurnWatch>();
    for (const turn of turns) {
      if (isGone(turn)) continue;
      const { runState } = findHarness(turn.harnessId) ?? {};
      watches.set(turn, new TurnWatch(runState, turn.onTurnStart));
    }
    const handlers = new Map<
      string,
      (notification: SessionNotification) => void
    >();
    const recovery: Recovery = {
      adopted: new Map(
        [...watches].map(([turn, watch]) => [
          turn.requestId,
          (response) => watch.onResponse(response),
        ]),
      ),
      prepare: (conn) => {
        for (const [turn, watch] of watches) {
          const { onUpdate, onActivity, onDialog } = turn.callbacks;
          const forward = withoutNotices(
            findHarness(turn.harnessId) ?? {},
            undefined,
            onUpdate,
          );
          const handler = (notification: SessionNotification) => {
            watch.onUpdate(notification);
            forward(notification);
            if (watch.isLive) onActivity?.();
          };
          handlers.set(turn.sessionId, handler);
          conn.registerUpdateHandler(turn.sessionId, handler);
          conn.registerDialogHandler(turn.sessionId, onDialog);
        }
      },
    };
    // One dialled without the replay (a console read) is no use here.
    while (this.connections.has(sandboxId)) await this.closeAll(sandboxId);
    const conn = await this.connectionFor(sandboxId, recovery);
    try {
      if (run && conn.run && !sameRun(conn.run, run)) {
        throw new Error("The acp process restarted during the attach");
      }
      return await Promise.all(
        turns.map(async (turn) => {
          const watch = watches.get(turn);
          if (!watch) return gone;
          try {
            await conn.resumeSession(turn.sessionId, turn.cwd);
          } catch (err) {
            if (!(err instanceof RequestError)) throw err;
            return { gone: `The agent lost this session: ${err.message}` };
          }
          return this.followTurn(conn, sandboxId, turn, watch, () => {
            const handler = handlers.get(turn.sessionId);
            if (handler) conn.registerUpdateHandler(turn.sessionId, handler);
          });
        }),
      );
    } catch (err) {
      conn.close();
      throw err;
    }
  }

  private followTurn(
    conn: SandboxAcpConnection,
    sandboxId: string,
    turn: RecoverTurnInput,
    watch: TurnWatch,
    restoreHandler: () => void,
  ): RecoveredTurn {
    const { sessionId, cwd } = turn;
    conn.acquire();
    let holdReleased = false;
    const releaseHold = () => {
      if (holdReleased) return;
      holdReleased = true;
      conn.release();
    };
    const ended = watch.goLive();
    if (!ended) {
      conn.markBusy(sessionId, 1);
      void conn.whenClosed.then(() => watch.onLost());
      void watch.end.then(() => {
        if (!conn.isClosed) conn.markBusy(sessionId, -1);
      });
    }
    log.info({ sandboxId, sessionId, ended }, "ACP turn picked up again");
    return {
      session: this.sessionOn(
        conn,
        sandboxId,
        sessionId,
        findHarness(turn.harnessId) ?? {},
        releaseHold,
      ),
      ended,
      running: watch.isRunning,
      end: watch.end,
      reload: async (onUpdate) => {
        if (!conn.canLoadSession) return;
        conn.registerUpdateHandler(sessionId, onUpdate);
        try {
          await conn.loadSession(sessionId, cwd);
        } finally {
          restoreHandler();
        }
      },
    };
  }

  async closeAll(sandboxId?: string): Promise<void> {
    const targets = sandboxId ? [sandboxId] : [...this.connections.keys()];
    for (const id of targets) {
      const pending = this.connections.get(id);
      if (!pending) continue;
      await pending.then(
        (conn) => conn.close(),
        () => {},
      );
    }
  }
}

/** `onUpdate` minus the message chunks that are the harness talking about
 * itself (its startup banner, once; status notices), which a reader of the
 * agent's answer (a task reply) must not get. */
function withoutNotices(
  harness: HarnessTraits,
  startupNotice: string | undefined,
  onUpdate: ((notification: SessionNotification) => void) | undefined,
): (notification: SessionNotification) => void {
  let banner = startupNotice;
  return (notification) => {
    const { update } = notification;
    if (update.sessionUpdate === "agent_message_chunk") {
      if (
        banner !== undefined &&
        update.content.type === "text" &&
        update.content.text === banner
      ) {
        banner = undefined;
        return;
      }
      if (harness.isNotice?.(update._meta)) return;
    }
    onUpdate?.(notification);
  };
}

/** Synthesized title for a freshly created session (before any prompt) or the
 * basename fallback when the agent's `session/list`/creation title is null. */
function titleFor(directory: string): string {
  const base = directory.replace(/\/+$/, "").split("/").pop();
  return base && base.length > 0 ? base : `Session ${safeNanoid().slice(0, 6)}`;
}
