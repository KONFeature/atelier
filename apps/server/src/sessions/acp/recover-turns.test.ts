/**
 * `AgentDispatch.recoverTurns` over real sockets. The fake is one agent
 * process behind the attach bridge: it outlives its clients, keeps what it
 * wrote for a client that asks for the replay, and answers a prompt under the
 * id it came with, whoever is attached by then.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { AgentClient } from "../../runtime/index.ts";
import {
  AgentDispatch,
  type RecoveredTurn,
  type RecoverTurnInput,
  type SentPrompt,
} from "./agent-dispatch.ts";

const SANDBOX = "sbx";
const SESSION = "s1";
type Json = Record<string, unknown>;

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn();
});

function agentProcess() {
  const ring: string[] = [];
  const received: Json[] = [];
  const attaches: URLSearchParams[] = [];
  const state = { run: { pid: 1, startedAt: "t1" }, promptId: "" };
  let client: { send(data: string): unknown } | undefined;

  const write = (message: Json) => {
    const line = `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`;
    ring.push(line);
    client?.send(line);
  };
  const update = (body: Json) =>
    write({
      method: "session/update",
      params: { sessionId: SESSION, update: body },
    });
  const say = (text: string) =>
    update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text },
    });
  const running = (value: boolean) =>
    update({
      sessionUpdate: "session_info_update",
      _meta: { piAcp: { queueDepth: 0, running: value } },
    });

  const handle = (message: Json) => {
    received.push(message);
    const reply = (result: Json) => write({ id: message.id, result });
    switch (message.method) {
      case "initialize":
        return reply({
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            sessionCapabilities: { resume: {}, close: {} },
          },
        });
      case "session/new":
        return reply({ sessionId: SESSION });
      case "session/prompt":
        state.promptId = message.id as string;
        running(true);
        return say("working");
      case "session/load":
        say("history");
        return reply({});
      case "_session/steering":
        return reply({ outcome: "injected" });
      default:
        if (message.method && message.id !== undefined) reply({});
    }
  };

  const server = Bun.serve({
    port: 0,
    fetch(req, srv) {
      attaches.push(new URL(req.url).searchParams);
      return srv.upgrade(req) ? undefined : new Response("", { status: 400 });
    },
    websocket: {
      open(ws) {
        if (attaches.at(-1)?.get("replay") === "1") {
          for (const line of ring) ws.send(line);
        }
        client = ws;
      },
      message(_ws, data) {
        const text =
          typeof data === "string" ? data : new TextDecoder().decode(data);
        for (const line of text.split("\n").filter(Boolean)) {
          handle(JSON.parse(line));
        }
      },
      close(ws) {
        if (client === ws) client = undefined;
      },
    },
  });
  cleanups.push(() => server.stop(true));

  const connect = () => {
    const dispatch = new AgentDispatch({
      agentClient: {
        attachUrl: async () => `ws://localhost:${server.port}/attach/acp`,
        processList: async () => ({
          processes: [{ name: "acp", status: "running", ...state.run }],
        }),
      } as unknown as AgentClient,
      runWatchMs: 20,
    });
    cleanups.push(() => dispatch.closeAll());
    return dispatch;
  };
  return {
    state,
    attaches,
    write,
    say,
    running,
    connect,
    methods: () => received.map((m) => m.method).filter(Boolean),
    received,
    finish(stopReason = "end_turn") {
      running(false);
      write({ id: state.promptId, result: { stopReason } });
    },
  };
}

/** Start a turn, then lose the server that did. */
async function interrupted() {
  const agent = agentProcess();
  const before = agent.connect();
  const session = await before.openSession({
    sandboxId: SANDBOX,
    cwd: "/w",
    harnessId: "pi",
  });
  const sent = await new Promise<SentPrompt>((resolve) => {
    session.prompt("go", resolve).catch(() => {});
  });
  while (!agent.state.promptId) await Bun.sleep(1);
  await before.closeAll();
  return { agent, sent };
}

/** The restarted server picks it up; `texts` is what the turn said. */
async function recover(
  agent: ReturnType<typeof agentProcess>,
  sent: SentPrompt,
  callbacks: RecoverTurnInput["callbacks"] = {},
) {
  const texts: string[] = [];
  const [result] = await agent.connect().recoverTurns(SANDBOX, [
    {
      ...sent,
      sessionId: SESSION,
      cwd: "/w",
      harnessId: "pi",
      onTurnStart: () => {
        texts.length = 0;
      },
      callbacks: {
        onUpdate: ({ update }) => {
          if (
            update.sessionUpdate === "agent_message_chunk" &&
            update.content.type === "text"
          ) {
            texts.push(update.content.text);
          }
        },
        ...callbacks,
      },
    },
  ]);
  if (!result) throw new Error("no result");
  return { result, texts };
}

function picked(result: RecoveredTurn | { gone: string }): RecoveredTurn {
  if ("gone" in result) throw new Error(result.gone);
  return result;
}

describe("recoverTurns", () => {
  test("the prompt's wire id and run are known as it is sent", async () => {
    const { agent, sent } = await interrupted();
    expect(sent).toEqual({
      requestId: agent.state.promptId,
      run: { pid: 1, startedAt: "t1" },
    });
  });

  test("follows a running turn to the answer of the old prompt", async () => {
    const { agent, sent } = await interrupted();
    const { result, texts } = await recover(agent, sent);
    const turn = picked(result);
    expect(turn.ended).toBe(false);
    expect(turn.session.live).toBe(true);
    expect(agent.attaches.at(-1)?.get("takeover")).toBe("1");
    expect(await turn.session.steer("also this")).toBe(true);

    agent.say("done");
    agent.finish("max_tokens");
    expect(await turn.end).toEqual({ stopReason: "max_tokens" });
    expect(texts).toEqual(["working", "done"]);
    expect(agent.methods()).toContain("session/resume");
    expect(agent.methods()).not.toContain("session/load");
  });

  test("a turn that ended in the gap is seen in the replay", async () => {
    const { agent, sent } = await interrupted();
    agent.say("done");
    agent.finish();
    const { result, texts } = await recover(agent, sent);
    const turn = picked(result);
    expect(turn.ended).toBe(true);
    expect(await turn.end).toEqual({ stopReason: "end_turn" });
    expect(texts).toEqual(["working", "done"]);

    const history: string[] = [];
    await turn.reload(({ update }) => history.push(update.sessionUpdate));
    expect(history).toEqual(["agent_message_chunk"]);
    expect(texts).toHaveLength(2);
  });

  test("without the old answer, not running is the end", async () => {
    const { agent, sent } = await interrupted();
    agent.running(false);
    const { result } = await recover(agent, sent);
    const turn = picked(result);
    expect(turn.ended).toBe(true);
    expect(await turn.end).toEqual({});
  });

  test("an earlier turn's end in the replay isn't this one's", async () => {
    const { agent, sent } = await interrupted();
    agent.finish();
    agent.running(true);
    agent.say("second");
    const { result, texts } = await recover(agent, { ...sent, requestId: "x" });
    expect(picked(result).ended).toBe(false);
    expect(texts).toEqual(["second"]);
  });

  test("a changed run is gone, without attaching", async () => {
    const { agent, sent } = await interrupted();
    agent.state.run = { pid: 2, startedAt: "t2" };
    const { result } = await recover(agent, sent);
    expect(result).toEqual({
      gone: expect.stringContaining("restarted"),
      interrupted: true,
    });
    expect(agent.attaches).toHaveLength(1);
  });

  test("a run that dies while followed loses the turn", async () => {
    const { agent, sent } = await interrupted();
    const { result } = await recover(agent, sent);
    agent.state.run = { pid: 2, startedAt: "t2" };
    expect(await picked(result).end).toEqual({ lost: true });
  });

  test("what the agent asked while nobody listened is answered", async () => {
    const { agent, sent } = await interrupted();
    agent.write({
      id: 41,
      method: "session/request_permission",
      params: {
        sessionId: SESSION,
        toolCall: { toolCallId: "t", title: "Run" },
        options: [{ optionId: "yes", name: "Yes", kind: "allow_once" }],
      },
    });
    agent.write({
      id: 42,
      method: "elicitation/create",
      params: {
        mode: "form",
        sessionId: SESSION,
        message: "Sure?",
        requestedSchema: {
          type: "object",
          properties: { value: { type: "boolean" } },
        },
      },
    });
    const dialogs: string[] = [];
    await recover(agent, sent, {
      onDialog: async (dialog) => {
        dialogs.push(dialog.id);
        return { action: "accept", content: { value: true } };
      },
    });
    const answerTo = (id: number) =>
      agent.received.find((m) => m.id === id)?.result;
    expect(answerTo(41)).toEqual({
      outcome: { outcome: "selected", optionId: "yes" },
    });
    expect(answerTo(42)).toEqual({
      action: "accept",
      content: { value: true },
    });
    expect(dialogs).toEqual(["1:t1:42"]);
  });
});
