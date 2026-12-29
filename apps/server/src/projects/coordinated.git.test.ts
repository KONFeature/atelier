/** Two builders through the supervisor and real git, in a temp folder that
 * stands for the sandbox. The test plays the agents and the coordinator. */
import {
  afterEach,
  beforeEach,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CoordinatorActions } from "./coordinator/contract.ts";
import { ProjectIntegration } from "./integration.ts";
import { createHarness, useProjectsDatabase } from "./projects.test-support.ts";

setDefaultTimeout(30_000);

let home: string;
let repoDir: string;

beforeEach(() => {
  useProjectsDatabase();
  home = realpathSync(mkdtempSync(join(tmpdir(), "atelier-coordinated-")));
  repoDir = join(home, "repo");
  mkdirSync(repoDir);
  git("init -q -b trunk");
  git("config user.name Agent");
  git("config user.email agent@example.com");
  commit(repoDir, { "list.txt": "zero\n" });
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

function sh(command: string, cwd: string) {
  const result = Bun.spawnSync(["/bin/bash", "-c", command], {
    cwd,
    env: { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: "1" },
  });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

function git(args: string, cwd = repoDir): string {
  const { exitCode, stdout, stderr } = sh(`git ${args}`, cwd);
  if (exitCode !== 0) throw new Error(`git ${args}: ${stderr}`);
  return stdout.trim();
}

function commit(cwd: string, files: Record<string, string>) {
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(cwd, name), content);
  }
  git("add -A", cwd);
  git("commit -qm work", cwd);
}

test("two builders, a failed check and a conflict fixed, one branch", async () => {
  const script: ((a: CoordinatorActions) => Promise<unknown>)[] = [];
  const failures: unknown[] = [];
  const h = createHarness({
    integration: new ProjectIntegration(
      async (_id, { command, cwd }) => sh(command, cwd),
      home,
    ),
    coordinator: async (_context, actions) => {
      await script
        .shift()?.(actions)
        .catch((err) => failures.push(err));
      return { outcome: "stopped", costUsd: null };
    },
  });
  h.sandboxes.cwd = async () => repoDir;
  const server = h.boot();
  const { settled } = server.supervisor;
  const wait = () => settled.call(server.supervisor);
  const endTurn = async (taskId: string) => {
    h.tasks.set(taskId, { state: "idle" });
    await wait();
  };

  const { id } = server.projects.launch(
    { prompt: "Extend it", start: "plan", repoUrl: "https://github.com/a/b" },
    { ownerId: "owner", orgId: "org" },
  );
  await wait();
  const main = `atelier/${id}/main`;
  const base = git("rev-parse HEAD");
  expect(git(`rev-parse ${main}`)).toBe(base);

  // `test -e never` fails before any work, so nobody is held to it.
  script.push((a) =>
    a.updateBrief({
      brief: "Extend the list",
      proposedChecks: {
        setup: "touch ../ready",
        commands: ["! grep -q broken *.txt", "test -e never"],
      },
    }),
  );
  await endTurn(h.tasks.started[0]?.taskId ?? "");
  const [brief] = server.inbox.open();
  if (!brief) throw new Error("no brief");
  expect(brief.body).toContain("test -e never");
  script.push(async (a) => {
    for (const title of ["One", "Two"]) {
      await a.startSession({ role: "build", title, prompt: title });
    }
  });
  server.inbox.answer(
    brief,
    { revision: brief.revision, answer: { kind: "approve" } },
    "owner",
  );
  await wait();
  const [, one, two] = h.tasks.started;
  if (!one || !two) throw new Error("no builders");
  expect(git("rev-parse --abbrev-ref HEAD", one.cwd)).toBe(one.branch ?? "");

  // As a session does to open a pull request.
  git(`checkout -q ${main}`);
  commit(one.cwd, { "list.txt": "zero\none\n" });
  commit(two.cwd, { "list.txt": "zero\ntwo\n", "new.txt": "broken\n" });
  await endTurn(one.taskId);
  expect(git(`show ${main}:list.txt`)).toBe("zero\none");
  expect(git("status --porcelain")).toBe("");

  await endTurn(two.taskId);
  expect(h.tasks.delivered.at(-1)?.text).toContain("list.txt");
  const merged = git(`rev-parse ${main}`);
  sh(`git merge ${main}`, two.cwd);
  commit(two.cwd, { "list.txt": "zero\none\ntwo\n" });
  await endTurn(two.taskId);
  expect(h.tasks.delivered.at(-1)?.text).toContain("grep -q broken");
  expect(git(`rev-parse ${main}`)).toBe(merged);
  commit(two.cwd, { "new.txt": "fine\n" });
  await endTurn(two.taskId);

  expect(git(`show ${main}:list.txt`)).toBe("zero\none\ntwo");
  expect(git(`show ${main}:new.txt`)).toBe("fine");
  const project = server.projects.get(id);
  if (!project) throw new Error("no project");
  expect(
    server.projects.detail(project).sessions.map((s) => s.integration),
  ).toEqual([undefined, "merged", "merged"]);
  // The idle one starts its next turn from there, the main checkout stayed.
  expect(git("rev-parse HEAD", one.cwd)).toBe(git(`rev-parse ${main}`));
  expect(git("rev-parse HEAD")).toBe(base);
  expect(existsSync(join(one.cwd, "../merge"))).toBe(false);

  script.push((a) => a.finish({ summary: "Extended" }));
  server.projects.message(project, { text: "finish" }, "owner");
  await wait();
  expect(failures).toEqual([]);
  expect(server.inbox.open()).toMatchObject([
    {
      kind: "result",
      details: { headSha: git(`rev-parse ${main}`), checksPassed: false },
    },
  ]);
}, 60_000);
