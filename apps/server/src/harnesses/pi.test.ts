import { describe, expect, test } from "bun:test";
import { composePi, piIsNotice, piStartupNotice } from "./pi.ts";
import { piAskExtension } from "./pi-ask-extension.ts";

interface AskTool {
  name: string;
  description: string;
  execute(
    id: string,
    params: { question: string; options?: string[] },
    signal: undefined,
    onUpdate: undefined,
    ctx: unknown,
  ): Promise<{ content: { text: string }[] }>;
}

/** Load the shipped extension the way pi does and start a session. */
async function askTool(
  opts: { tools?: string[]; hasUI?: boolean; writtenFor?: string } = {},
): Promise<AskTool | undefined> {
  const code = new Bun.Transpiler({ loader: "ts" }).transformSync(
    piAskExtension(opts.writtenFor ?? "sbx1"),
  );
  const extension = await import(
    `data:text/javascript,${encodeURIComponent(code)}`
  );
  let tool: AskTool | undefined;
  process.env.SANDBOX_ID = "sbx1";
  extension.default({
    on: (_event: string, start: (e: unknown, ctx: unknown) => void) =>
      start({}, { hasUI: opts.hasUI ?? true }),
    getAllTools: () => (opts.tools ?? []).map((name) => ({ name })),
    registerTool: (t: AskTool) => {
      tool = t;
    },
  });
  return tool;
}

describe("the ask_human extension", () => {
  test("registers a short tool, unless another asks or nobody can answer", async () => {
    const tool = await askTool({ tools: ["read"] });
    expect(tool?.name).toBe("ask_human");
    expect(tool?.description.split(/\s+/).length).toBeLessThan(60);
    expect(await askTool({ tools: ["ask_user"] })).toBeUndefined();
    expect(await askTool({ hasUI: false })).toBeUndefined();
    expect(await askTool({ writtenFor: "forked" })).toBeUndefined();
  });

  test("gives the answer, or tells the agent to end its turn", async () => {
    const tool = await askTool();
    const ask = async (options: string[] | undefined, answer?: string) => {
      const shown: unknown[] = [];
      const dialog = async (_question: string, given: unknown) => {
        shown.push(given);
        return answer;
      };
      const result = await tool?.execute(
        "id",
        { question: "Which?", options },
        undefined,
        undefined,
        { ui: { select: dialog, input: dialog } },
      );
      return { shown, text: result?.content[0]?.text };
    };
    expect(await ask(["a", " a ", "", "b"], "b")).toEqual({
      shown: [["a", "b"]],
      text: "Answer: b",
    });
    expect((await ask(undefined)).text).toContain("End your turn now");
  });
});

describe("composePi", () => {
  test("acp command puts pi's bin dirs on PATH, managed install first", () => {
    const acp = composePi().processes?.find((p) => p.name === "acp");
    // The supervisor runs commands under `bash -l -c`, whose /etc/profile
    // resets PATH, so the prefix must live in the command, not in `env`.
    expect(acp?.env?.PATH).toBeUndefined();
    const match = acp?.command.match(/^PATH="([^"]+)" exec (\S+)$/);
    expect(match?.[2]).toBe("/home/dev/.local/bin/pi-acp");
    // pi-acp spawns a bare `pi`; the managed launcher must win over a stale
    // npm global install, and the login shell's PATH must stay reachable.
    expect(match?.[1]?.split(":")).toEqual([
      "/home/dev/.pi/agent/bin",
      "/home/dev/.local/bin",
      "$PATH",
    ]);
  });
});

describe("pi-acp notices", () => {
  test("the startup banner comes from session/new's _meta", () => {
    const banner = "pi v1.2.0\n---\n\n## Extensions\n- npm:pi-context\n";
    expect(piStartupNotice({ piAcp: { startupInfo: banner } })).toBe(banner);
    expect(piStartupNotice({ piAcp: { startupInfo: null } })).toBeUndefined();
    expect(piStartupNotice({ piAcp: { startupInfo: "" } })).toBeUndefined();
    expect(piStartupNotice(undefined)).toBeUndefined();
  });

  test("extension notices are the chunks tagged piAcp.notify", () => {
    expect(piIsNotice({ piAcp: { notify: { level: "info" } } })).toBe(true);
    expect(piIsNotice({ piAcp: { queueDepth: 0, running: true } })).toBe(false);
    expect(piIsNotice({ other: { notify: true } })).toBe(false);
    expect(piIsNotice(null)).toBe(false);
  });
});
