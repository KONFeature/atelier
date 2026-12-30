/**
 * Follows a turn an earlier connection started, from the agent's replayed
 * output and then live, until it ends. Two signs of an end: the response to
 * the old `session/prompt`, and the harness saying the session runs nothing
 * (`Harness.runState`), which carries no stop reason.
 */
import type { AnyMessage, SessionNotification } from "@agentclientprotocol/sdk";
import type { Harness } from "../../harnesses/harness.ts";

/** The response follows "not running" at once; past this it is lost. */
const RESPONSE_GRACE_MS = 1_000;

export interface TurnEnd {
  /** Absent when only "not running" was seen. */
  stopReason?: string;
  error?: string;
  /** The connection dropped first: the turn may still run. */
  lost?: true;
  /** The sandbox or its agent process restarted under it. */
  interrupted?: true;
}

function endOf(response: AnyMessage): TurnEnd {
  if ("error" in response) {
    return { error: response.error.message };
  }
  const result = "result" in response ? response.result : undefined;
  const stopReason = (result as { stopReason?: unknown } | null)?.stopReason;
  return typeof stopReason === "string" ? { stopReason } : {};
}

export class TurnWatch {
  readonly end: Promise<TurnEnd>;
  private finish!: (end: TurnEnd) => void;
  private live = false;
  private running: boolean | undefined;
  private response: TurnEnd | undefined;

  constructor(
    private readonly runState: Harness["runState"],
    /** A replayed turn starts: what was replayed before belongs to others. */
    private readonly onTurnStart: () => void,
  ) {
    this.end = new Promise((resolve) => {
      this.finish = resolve;
    });
  }

  onUpdate({ update }: SessionNotification): void {
    if (update.sessionUpdate !== "session_info_update") return;
    const running = this.runState?.(update._meta);
    if (running === undefined) return;
    this.running = running;
    if (!this.live) {
      if (running) this.onTurnStart();
    } else if (!running) {
      setTimeout(() => this.finish({}), RESPONSE_GRACE_MS);
    }
  }

  onResponse(message: AnyMessage): void {
    const end = endOf(message);
    this.response = end;
    // The updates sent ahead of the response are still being handled.
    if (this.live) setTimeout(() => this.finish(end), 0);
  }

  onLost(): void {
    this.finish(this.response ?? { lost: true });
  }

  /** The replay is over. Returns whether the turn already ended. */
  goLive(): boolean {
    this.live = true;
    const end = this.response ?? (this.running === false ? {} : undefined);
    if (end) this.finish(end);
    return end !== undefined;
  }

  get isLive(): boolean {
    return this.live;
  }

  /** The harness said so, last we heard. */
  get isRunning(): boolean {
    return this.running === true;
  }
}
