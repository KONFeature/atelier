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

test("a mission keeps the number of a merge a crash cut short, and only measured work", async () => {
  const script: ((a: CoordinatorActions) => Promise<unknown>)[] = [];
  /** The server dies once the project branch moved. */
  let dies = false;
  const h = createHarness({
    integration: new ProjectIntegration(async (_id, { command, cwd }) => {
      const result = sh(command, cwd);
      if (dies && command.includes("update-ref -m 'Merge")) {
        await new Promise(() => {});
      }
      return result;
    }, home),
    coordinator: async (_context, actions) => {
      await script.shift()?.(actions);
      return { outcome: "stopped", costUsd: null };
    },
  });
  h.sandboxes.cwd = async () => repoDir;
  let server = h.boot();
  const wait = () => server.supervisor.settled();
  const build = (title: string) => (a: CoordinatorActions) =>
    a.startSession({ role: "build", title, prompt: title });
  const lastBuild = () => {
    const task = h.tasks.started.at(-1);
    if (task?.role !== "build") throw new Error("no builder");
    return task;
  };

  commit(repoDir, { "size.txt": "100\n" });
  const { id } = server.projects.launch(
    { prompt: "Shrink it", start: "plan", repoUrl: "https://github.com/a/b" },
    { ownerId: "owner", orgId: "org" },
  );
  await wait();
  const main = `atelier/${id}/main`;
  script.push((a) => a.updateBrief({ brief: "Shrink" }));
  h.tasks.set(h.tasks.started[0]?.taskId ?? "", { state: "idle" });
  await wait();
  const [brief] = server.inbox.open();
  if (!brief) throw new Error("no brief");
  const { revision } = brief;
  server.inbox.answer(brief, { revision, answer: { kind: "approve" } }, "ann");
  await wait();

  const project = () => {
    const found = server.projects.get(id);
    if (!found) throw new Error("no project");
    return found;
  };
  script.push(build("One"));
  server.projects.update(
    project(),
    {
      mission: {
        trigger: { kind: "after-run", delayMinutes: 15 },
        measure: { command: "cat size.txt", better: "lower" },
        maxAttempts: 5,
      },
    },
    "ann",
  );
  await wait();
  const one = lastBuild();
  commit(one.cwd, { "size.txt": "50\n" });
  dies = true;
  h.tasks.set(one.taskId, { state: "idle" });
  while (git(`show ${main}:size.txt`) !== "50") await Bun.sleep(5);
  const kept = git(`rev-parse ${main}`);
  dies = false;
  server = h.boot();
  await wait();
  expect(server.projects.detail(project()).rounds).toMatchObject([
    { number: 0, value: 100 },
    { number: 1, title: "One", outcome: "kept", value: 50 },
  ]);
  expect(git(`rev-parse ${main}`)).toBe(kept);
  expect(existsSync(one.cwd)).toBe(false);

  // A session moved the branch by itself: the next round doesn't start there.
  git(`update-ref refs/heads/${main} ${git("rev-parse HEAD")}`);
  script.push(build("Two"));
  h.clock.now += 16 * 60_000;
  await server.supervisor.tick();
  await wait();
  const two = lastBuild();
  expect(git("rev-parse HEAD", two.cwd)).toBe(kept);
  commit(two.cwd, { "size.txt": "70\n" });
  h.tasks.set(two.taskId, { state: "idle" });
  await wait();
  expect(git(`rev-parse ${main}`)).toBe(kept);
  expect(server.projects.detail(project()).rounds?.at(-1)).toMatchObject({
    outcome: "dropped",
    value: 70,
  });
}, 60_000);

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
