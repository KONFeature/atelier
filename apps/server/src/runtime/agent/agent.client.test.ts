import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { AgentClient } from "./agent.client.ts";
import {
  BUILD_TIMEOUT_MS,
  EXEC_DEFAULT_TIMEOUT_MS,
  EXEC_MARGIN_MS,
  hookPhaseTimeoutMs,
  MATERIALIZE_TIMEOUT_MS,
} from "./agent.contract.ts";

interface Seen {
  method: string;
  path: string;
  authorization: string | null;
  body: unknown;
}

let servers: Array<ReturnType<typeof Bun.serve>> = [];

afterEach(() => {
  for (const s of servers) s.stop(true);
  servers = [];
});

/** A fake agent: records what it was sent, answers per-path JSON. */
function fakeAgent(routes: Record<string, unknown> = {}) {
  const seen: Seen[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const text = await req.text();
      seen.push({
        method: req.method,
        path: url.pathname,
        authorization: req.headers.get("authorization"),
        body: text ? JSON.parse(text) : undefined,
      });
      return Response.json(routes[url.pathname] ?? { success: true });
    },
  });
  servers.push(server);
  const client = (resolveToken?: (id: string) => string | undefined) =>
    new AgentClient(
      async () => ({
        host: "127.0.0.1",
        agentPort: server.port as number,
        attachPort: 9997,
      }),
      resolveToken,
    );
  return { seen, client };
}

describe("AgentClient auth", () => {
  test("sends the bearer token resolved from the sandbox record", async () => {
    const { seen, client } = fakeAgent({ "/processes": { processes: [] } });
    const agent = client((id) => (id === "sb1" ? "record-token" : undefined));
    await agent.processList("sb1");
    expect(seen[0]?.authorization).toBe("Bearer record-token");
  });

  test("setToken (a booting sandbox) wins over the record", async () => {
    const { seen, client } = fakeAgent();
    const agent = client(() => "stale");
    agent.setToken("sb1", "fresh");
    await agent.reconcile("sb1");
    expect(seen[0]?.authorization).toBe("Bearer fresh");
  });

  test("sends no header when no token is known", async () => {
    const { seen, client } = fakeAgent();
    await client().reconcile("sb1");
    expect(seen[0]?.authorization).toBeNull();
  });

  test("WS urls carry the token; replay opt-out is explicit", async () => {
    const { client } = fakeAgent();
    const agent = client();
    agent.setToken("sb1", "tok");

    const rw = new URL(await agent.attachUrl("sb1", "acp", "rw"));
    expect(rw.pathname).toBe("/attach/acp");
    expect(rw.searchParams.get("mode")).toBe("rw");
    expect(rw.searchParams.get("token")).toBe("tok");
    expect(rw.searchParams.has("replay")).toBe(false);

    const live = new URL(
      await agent.attachUrl("sb1", "acp", "rw", { replay: false }),
    );
    expect(live.searchParams.get("replay")).toBe("0");

    const term = new URL(await agent.terminalBridgeUrl("sb1", "term-1"));
    expect(term.pathname).toBe("/terminal/term-1");
    expect(term.port).toBe("9997");
    expect(term.searchParams.get("token")).toBe("tok");
  });
});

describe("AgentClient timeouts", () => {
  test("exec always names its timeout to the agent", async () => {
    const { seen, client } = fakeAgent({
      "/exec": { exitCode: 0, stdout: "", stderr: "" },
    });
    await client().exec("sb1", "true");
    expect(seen[0]?.body).toMatchObject({ timeout: EXEC_DEFAULT_TIMEOUT_MS });
  });

  test("a call may outlast the 5 minutes that Bun's fetch allows", async () => {
    const { client } = fakeAgent();
    const fetched = spyOn(globalThis, "fetch");
    await client().exec("sb1", "true", { timeout: 600_000 });
    expect(fetched.mock.calls[0]?.[1]).toMatchObject({ timeout: false });
    fetched.mockRestore();
  });

  test("an answer that stops halfway ends at the timeout", async () => {
    const server = Bun.serve({
      port: 0,
      fetch: () =>
        new Response(
          new ReadableStream({
            start: (c) => c.enqueue(new TextEncoder().encode("{")),
          }),
        ),
    });
    servers.push(server);
    const agent = new AgentClient(async () => ({
      host: "127.0.0.1",
      agentPort: server.port as number,
      attachPort: 9997,
    }));
    await expect(
      agent.exec("sb1", "true", { timeout: 200 - EXEC_MARGIN_MS }),
    ).rejects.toThrow("is unavailable");
  });

  test("runHook sizes its abort from the phase's command count", async () => {
    const { seen, client } = fakeAgent({
      "/config": { sandboxId: "sb1", hooks: { postStart: ["a", "b"] } },
      "/hooks/postStart": { success: true, results: [] },
    });
    const result = await client().runHook("sb1", "postStart");
    expect(result.success).toBe(true);
    expect(seen.map((s) => s.path)).toEqual(["/config", "/hooks/postStart"]);
  });

  test("client timeouts sit above the agent's own deadlines", () => {
    // Rust: toolset::BUILD_TIMEOUT_MS = 600s, command::DEFAULT_EXEC_TIMEOUT_MS = 120s.
    expect(BUILD_TIMEOUT_MS).toBeGreaterThan(600_000);
    expect(MATERIALIZE_TIMEOUT_MS).toBeGreaterThan(600_000);
    expect(hookPhaseTimeoutMs(0)).toBeGreaterThan(120_000);
    expect(hookPhaseTimeoutMs(3)).toBeGreaterThan(3 * 120_000);
  });
});

describe("AgentClient exec env", () => {
  const EXEC = { exitCode: 0, stdout: "", stderr: "" };
  const current = { status: "ok", uptime: 1, features: ["exec-env"] };
  const SECRET = "tok-s3cret";

  test("sends the per-call env to an agent that reports exec-env, asking /health once", async () => {
    const { seen, client } = fakeAgent({ "/health": current, "/exec": EXEC });
    const agent = client();
    await agent.exec("sb1", "run", { env: { ENVIO_TOKEN: SECRET } });
    await agent.exec("sb1", "run", { env: { ENVIO_TOKEN: SECRET } });
    expect(seen.map((s) => s.path)).toEqual(["/health", "/exec", "/exec"]);
    expect(seen[1]?.body).toMatchObject({ env: { ENVIO_TOKEN: SECRET } });
  });

  test("no env (or an empty one) skips the check and sends none", async () => {
    const { seen, client } = fakeAgent({ "/exec": EXEC });
    const agent = client();
    await agent.exec("sb1", "run");
    await agent.exec("sb1", "run", { env: {} });
    expect(seen.map((s) => s.path)).toEqual(["/exec", "/exec"]);
    expect(seen[1]?.body).not.toHaveProperty("env");
  });

  test("an agent without exec-env is refused before the command runs", async () => {
    const { seen, client } = fakeAgent({
      "/health": { status: "ok", uptime: 1, version: "3.1.0" },
      "/exec": EXEC,
    });
    const err = await client()
      .exec("sb1", "run", { env: { ENVIO_TOKEN: SECRET } })
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "AGENT_OUTDATED", statusCode: 409 });
    expect((err as Error).message).toContain("3.1.0");
    expect((err as Error).message).toContain("Rebuild its base image");
    expect((err as Error).message).not.toContain(SECRET);
    expect(seen.map((s) => s.path)).toEqual(["/health"]);
  });

  test("the check is re-asked once the compute is replaced", async () => {
    const { seen, client } = fakeAgent({ "/health": current, "/exec": EXEC });
    const agent = client();
    await agent.exec("sb1", "run", { env: { A: "1" } });
    agent.invalidatePodIp("sb1");
    await agent.exec("sb1", "run", { env: { A: "1" } });
    expect(seen.map((s) => s.path)).toEqual([
      "/health",
      "/exec",
      "/health",
      "/exec",
    ]);
  });

  test("a bad or reserved name or a NUL value is refused, naming the variable, never the value", async () => {
    const { seen, client } = fakeAgent({ "/health": current, "/exec": EXEC });
    const agent = client();
    for (const [name, value] of [
      ["BAD-NAME", SECRET],
      ["1ST", SECRET],
      ["__ATELIER_ENV_NAMES", SECRET],
      ["TOKEN", `${SECRET}\u0000`],
    ] as const) {
      const err = await agent
        .exec("sb1", "run", { env: { [name]: value } })
        .catch((e: unknown) => e);
      expect(err).toMatchObject({ code: "VALIDATION_ERROR", statusCode: 400 });
      expect((err as Error).message).toContain(name);
      expect((err as Error).message).not.toContain(SECRET);
    }
    expect(seen).toEqual([]);
  });
});
