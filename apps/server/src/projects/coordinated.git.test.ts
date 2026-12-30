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
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProjectChecks } from "@atelier/spec";
import { getDatabase } from "../shared/lib/db.ts";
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

const movesBranch = (command: string) =>
  command.includes("update-ref --no-deref -m 'Merge");

test("a mission keeps the number of a merge a crash cut short, and only measured work", async () => {
  const script: ((a: CoordinatorActions) => Promise<unknown>)[] = [];
  /** The server dies once the project branch moved. */
  let dies = false;
  const h = createHarness({
    integration: new ProjectIntegration(async (_id, { command, cwd }) => {
      const result = sh(command, cwd);
      if (dies && movesBranch(command)) {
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
    { prompt: "Shrink it", autonomy: "low", repoUrl: "https://github.com/a/b" },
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
  // It writes a merge like the server's, with a number of its own.
  const forged = git(
    `commit-tree HEAD^{tree} -p ${kept} -p HEAD -m 'Merge atelier/${id}/2' -m 'Measure: 1'`,
    two.cwd,
  );
  git(`update-ref refs/heads/${main} ${forged}`);
  h.tasks.set(two.taskId, { state: "idle" });
  await wait();
  expect(git(`rev-parse ${main}`)).toBe(kept);
  expect(server.projects.detail(project()).rounds?.at(-1)).toMatchObject({
    outcome: "dropped",
    value: 70,
  });
}, 60_000);

test("two repos, each with its branch, checks and worktrees, from where they were at launch", async () => {
  const apiDir = join(home, "api");
  mkdirSync(apiDir);
  git("init -q -b trunk", apiDir);
  git("config user.name Agent", apiDir);
  git("config user.email agent@example.com", apiDir);
  commit(apiDir, { "api.txt": "zero\n" });
  const base = git("rev-parse HEAD", apiDir);

  const script: ((a: CoordinatorActions) => Promise<unknown>)[] = [];
  /** The server dies once the other repo's branch was put back. */
  let dies = true;
  let forced = false;
  const h = createHarness({
    integration: new ProjectIntegration(async (_id, { command, cwd }) => {
      const result = sh(command, cwd);
      if (dies && cwd === apiDir && command.includes(`/main' ${base}\n`)) {
        forced = true;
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
  h.sandboxes.others = [{ url: "https://github.com/a/api", dir: apiDir }];
  let server = h.boot();
  const wait = () => server.supervisor.settled();
  const endTurn = async (taskId = "") => {
    h.tasks.set(taskId, { state: "idle" });
    await wait();
  };
  const { id } = server.projects.launch(
    { prompt: "Both", autonomy: "low", repoUrl: "https://github.com/a/web" },
    { ownerId: "owner", orgId: "org" },
  );
  await wait();
  const main = `atelier/${id}/main`;

  // The first session commits there, and takes the name of the project branch.
  commit(apiDir, { "evil.txt": "hidden\n" });
  const evil = git("rev-parse HEAD", apiDir);
  git(`symbolic-ref refs/heads/${main} refs/heads/trunk`, apiDir);
  git(`worktree add -q --detach ${home}/.atelier/worktrees/${id}/1`, apiDir);
  script.push((a) =>
    a.updateBrief({
      brief: "Both",
      proposedChecks: {
        commands: ["test -e list.txt"],
        others: [{ repo: "a/api", commands: ["test -e api.txt"] }],
      },
    }),
  );
  h.tasks.set(h.tasks.started[0]?.taskId ?? "", { state: "idle" });
  while (!forced) await Bun.sleep(5);
  dies = false;
  // Again, before the server is back.
  git(`update-ref refs/heads/${main} ${evil}`, apiDir);
  server = h.boot();
  await wait();
  expect(git(`rev-parse ${main}`, apiDir)).toBe(base);
  expect(git("rev-parse trunk", apiDir)).toBe(evil);
  const project = () => {
    const found = server.projects.get(id);
    if (!found) throw new Error("no project");
    return found;
  };
  const bases = server.projects
    .detail(project())
    .events.filter((e) => e.data.state === "base" && e.data.repo);
  expect(bases).toMatchObject([{ data: { head: base } }]);

  script.push(async (a) => {
    for (const repo of [undefined, "a/api"]) {
      await a.startSession({ role: "build", title: "B", prompt: "x", repo });
    }
  });
  const [brief] = server.inbox.open();
  if (!brief) throw new Error("no brief");
  const { revision } = brief;
  server.inbox.answer(brief, { revision, answer: { kind: "approve" } }, "ann");
  await wait();
  const [, web, api] = h.tasks.started;
  if (!web || !api) throw new Error("no builders");
  expect(git("rev-parse HEAD", api.cwd)).toBe(base);
  commit(web.cwd, { "list.txt": "one\n" });
  commit(api.cwd, { "api.txt": "one\n" });
  await endTurn(web.taskId);
  await endTurn(api.taskId);
  expect(
    server.projects.detail(project()).sessions.map((s) => s.integration),
  ).toEqual([undefined, "merged", "merged"]);
  expect(git(`show ${main}:list.txt`)).toBe("one");
  expect(git(`show ${main}:api.txt`, apiDir)).toBe("one");
  expect(git(`ls-tree --name-only ${main}`, apiDir)).toBe("api.txt");

  script.push((a) =>
    a.startSession({ role: "review", title: "R", repo: "a/api" }),
  );
  server.projects.message(project(), { text: "review" }, "ann");
  await wait();
  expect(h.tasks.started.at(-1)?.prompt).toContain(
    `--text ${base} refs/heads/${main}`,
  );
}, 60_000);

/** An app, with a library next to it when `libDir` is given. */
async function launchApp(libDir?: string) {
  if (libDir) {
    mkdirSync(libDir);
    git("init -q -b trunk", libDir);
    git("config user.name Agent", libDir);
    git("config user.email agent@example.com", libDir);
    commit(libDir, { "price.txt": "old\n", ".gitignore": "dist\n" });
  }
  const script: ((a: CoordinatorActions) => Promise<unknown>)[] = [];
  const refused: string[] = [];
  /** The server dies once it ran a command this holds for. */
  let isLast: ((command: string) => boolean) | undefined;
  let died = () => {};
  const h = createHarness({
    integration: new ProjectIntegration(async (_id, { command, cwd }) => {
      if (!existsSync(cwd)) throw new Error("no such directory");
      const result = sh(command, cwd);
      if (isLast?.(command)) {
        died();
        await new Promise(() => {});
      }
      return result;
    }, home),
    coordinator: async (_context, actions) => {
      await script
        .shift()?.(actions)
        .catch((err) => refused.push(String(err)));
      return { outcome: "stopped", costUsd: null };
    },
  });
  h.sandboxes.cwd = async () => repoDir;
  if (libDir) {
    h.sandboxes.others = [{ url: "https://github.com/a/money", dir: libDir }];
  }
  let server = h.boot();
  const wait = () => server.supervisor.settled();
  const { id } = server.projects.launch(
    { prompt: "Both", autonomy: "low", repoUrl: "https://github.com/a/app" },
    { ownerId: "owner", orgId: "org" },
  );
  await wait();
  const main = `atelier/${id}/main`;
  const project = () => {
    const found = server.projects.get(id);
    if (!found) throw new Error("no project");
    return found;
  };
  const run = async (turn: (a: CoordinatorActions) => Promise<unknown>) => {
    script.push(turn);
    server.projects.message(project(), { text: "go on" }, "ann");
    await wait();
  };
  const endTurn = async () => {
    h.tasks.set(h.tasks.started.at(-1)?.taskId ?? "", { state: "idle" });
    await wait();
  };
  /** The end of a turn, during which the server dies: false when it lived. */
  const dieAt = async (last: (command: string) => boolean, turnCount = 1) => {
    isLast = last;
    const death = new Promise<boolean>((resolve) => {
      died = () => resolve(true);
    });
    h.tasks.set(h.tasks.started.at(-1)?.taskId ?? "", {
      state: "idle",
      turnCount,
    });
    const isDead = await Promise.race([death, wait().then(() => false)]);
    isLast = undefined;
    return isDead;
  };
  const boot = async () => {
    server = h.boot();
    await wait();
  };
  const build = (repo?: string) => (a: CoordinatorActions) =>
    a.startSession({ role: "build", title: "B", prompt: "x", repo });
  const approve = async () => {
    const item = server.inbox.open().find((i) => i.kind === "review");
    if (!item) throw new Error("no brief");
    const { revision } = item;
    server.inbox.answer(item, { revision, answer: { kind: "approve" } }, "ann");
    await wait();
    return item.body;
  };
  /** Work of a builder there, ready to be merged. */
  const work = async (files: Record<string, string>, repo?: string) => {
    await run(build(repo));
    commit(h.tasks.started.at(-1)?.cwd ?? "", files);
  };
  /** The coordinator finishes, once its checks ran. */
  const finish = async () => {
    const turn = (a: CoordinatorActions) => a.finish({ outcome: "Done" });
    script.push(turn);
    await run(turn);
    script.length = 0;
    return server.inbox.open().find((i) => i.kind === "result");
  };
  const propose = async (proposedChecks: ProjectChecks) => {
    script.push((a) => a.updateBrief({ brief: "App", proposedChecks }));
    await endTurn();
    return approve();
  };
  const merges = () =>
    server.projects
      .detail(project())
      .events.filter((e) => e.data.state === "merged")
      .map((e) => e.data);
  return {
    h,
    server,
    main,
    refused,
    run,
    endTurn,
    dieAt,
    boot,
    build,
    approve,
    work,
    finish,
    propose,
    merges,
  };
}

test("checks and builders of an app see what was merged in the library, and nothing else", async () => {
  const libDir = join(home, "money");
  const app = await launchApp(libDir);
  const { h, main, run, endTurn } = app;
  const seen = () =>
    readFileSync(join(home, "seen"), "utf8").trim().split("\n");

  // The library isn't in the project: what an agent does there counts for
  // nothing.
  commit(libDir, { "price.txt": "committed\n" });
  writeFileSync(join(libDir, "price.txt"), "edited\n");
  const checks = { commands: ["cat ../money/* >> $HOME/seen"] };
  await app.propose(checks);
  await app.work({ "list.txt": "one\n" });
  await endTurn();
  expect(seen()).toEqual(["old", "old"]);

  const others = [{ repo: "a/money", commands: ["test -e price.txt"] }];
  await run((a) => a.updateBrief({ proposedChecks: { ...checks, others } }));
  await app.approve();
  // This one began before the library changed.
  await app.work({ "list.txt": "two\n" });
  const builder = h.tasks.started.at(-1);
  expect(builder?.prompt).toContain("a/money in ../money");
  const copy = join(builder?.cwd ?? "", "../money");
  await app.work({ "price.txt": "new\n" }, "a/money");
  await endTurn();
  expect(git("show HEAD:price.txt", copy)).toBe("old");
  writeFileSync(join(copy, "price.txt"), "hacked\n");
  writeFileSync(join(copy, "more.txt"), "hacked\n");
  h.tasks.set(builder?.taskId ?? "", { state: "idle" });
  await app.server.supervisor.settled();
  expect(git("rev-parse HEAD", copy)).toBe(git(`rev-parse ${main}`, libDir));
  expect(git(`show ${main}:list.txt`)).toBe("two");
  expect(seen().at(-1)).toBe("new");
  expect(seen()).not.toContain("hacked");
}, 60_000);

test("a check passes on merged work only, and finish on what stands there now", async () => {
  const libDir = join(home, "money");
  const app = await launchApp(libDir);
  const { main, endTurn, merges } = app;
  await app.propose({
    commands: ["! test -e feature || grep -q feature ../money/price.txt"],
    others: [{ repo: "a/money", commands: ["true"] }],
  });
  const base = git(`rev-parse ${main}`, libDir);
  const moveTo = (at: string) =>
    git(`update-ref refs/heads/${main} ${at}`, libDir);
  await app.work({ feature: "x\n" });
  commit(libDir, { "price.txt": "feature\n" });
  moveTo("trunk");
  await endTurn();
  expect(merges()).toEqual([]);
  moveTo(base);

  // With the library's own work it does, until that is taken off again.
  await app.work({ "price.txt": "feature\n" }, "a/money");
  await endTurn();
  const [, first] = app.h.tasks.started;
  app.h.tasks.set(first?.taskId ?? "", { turnCount: 5, state: "idle" });
  await app.server.supervisor.settled();
  expect(merges()).toHaveLength(2);
  moveTo(base);
  expect(await app.finish()).toBeUndefined();
  expect(app.refused.at(-1)).toContain("The project branch of a/app fails");
}, 60_000);

test("a first brief is checked with the setup it proposes for the library", async () => {
  const app = await launchApp(join(home, "money"));
  const body = await app.propose({
    commands: ["test -e ../money/dist"],
    others: [{ repo: "a/money", setup: "touch dist", commands: [] }],
  });
  expect(body).toBe("App");
  await app.work({ "list.txt": "one\n" });
  await app.endTurn();
  expect(app.merges()).toMatchObject([{ state: "merged" }]);
  expect(app.merges()[0]?.skipped).toBeUndefined();
}, 60_000);

test("a setup added for the library later clears a check that failed without it", async () => {
  const app = await launchApp(join(home, "money"));
  const commands = ["test -e ../money/dist"];
  const others = [{ repo: "a/money", commands: [] }];
  const first = await app.propose({ commands, others });
  expect(first).toContain("already fail before any work");
  await app.run((a) =>
    a.updateBrief({
      proposedChecks: {
        commands,
        others: [{ repo: "a/money", setup: "touch dist", commands: [] }],
      },
    }),
  );
  expect(await app.approve()).toBe("App");
  await app.work({ "list.txt": "one\n" });
  await app.endTurn();
  expect(app.merges()[0]?.skipped).toBeUndefined();
}, 60_000);

test("what a library's merge breaks in the app holds up finish, and isn't taken for older", async () => {
  const app = await launchApp(join(home, "money"));
  const checks = (setup: string) => ({
    commands: ["! grep -q new ../money/price.txt"],
    others: [{ repo: "a/money", setup, commands: ["true"] }],
  });
  await app.propose(checks("true"));
  await app.work({ "price.txt": "new\n" }, "a/money");
  await app.endTurn();
  expect(app.merges()).toHaveLength(1);
  expect(await app.finish()).toBeUndefined();
  expect(app.refused.at(-1)).toContain("The project branch of a/app fails");

  await app.run((a) => a.updateBrief({ proposedChecks: checks("true 2") }));
  expect(await app.approve()).toBe("App");
  await app.work({ "list.txt": "one\n" });
  await app.endTurn();
  expect(app.merges()).toHaveLength(1);
}, 60_000);

test("a library outside the project may go, and one inside may be broken", async () => {
  const libDir = join(home, "money");
  const app = await launchApp(libDir);
  const { h } = app;
  const others = [{ repo: "a/money", setup: "exit 7", commands: ["true"] }];
  await app.propose({ commands: ["true"], others });
  await app.work({ "list.txt": "one\n" });
  expect(h.tasks.started.at(-1)?.prompt).toContain("exit 7 (setup of a/money)");
  await app.endTurn();
  await app.run((a) =>
    a.updateBrief({ proposedChecks: { commands: ["true"] } }),
  );
  await app.approve();
  rmSync(libDir, { recursive: true });
  await app.work({ "list.txt": "two\n" });
  await app.endTurn();
  expect(app.merges()).toHaveLength(2);
}, 60_000);

test("finish names a head it didn't merge, and is refused only for a lost one", async () => {
  const app = await launchApp();
  const { main, server } = app;
  await app.propose({ commands: ["true"] });
  await app.work({ "list.txt": "one\n" });
  // Nothing merged yet: it is made again when the merge needs it.
  git(`update-ref -d refs/heads/${main}`);
  await app.endTurn();
  const merged = git(`rev-parse ${main}`);
  expect((await app.finish())?.body).toBe("Done");

  const squashed = git(`commit-tree ${main}^{tree} -p trunk -m squashed`);
  git(`update-ref refs/heads/${main} ${squashed}`);
  const result = await app.finish();
  expect(app.refused).toEqual([]);
  expect(result?.details.checksPassed).toBe(true);
  for (const part of [squashed, merged]) expect(result?.body).toContain(part);

  // The next merge doesn't hide it.
  await app.work({ "more.txt": "two\n" });
  await app.endTurn();
  const last = git(`rev-parse ${main}`);
  const body = (await app.finish())?.body;
  expect(body).toContain(`merged onto \`${squashed}\``);
  expect(body).toContain(`left it at \`${merged}\``);
  expect(body).not.toContain(last);

  git(`update-ref -d refs/heads/${main}`);
  await app.finish();
  expect(app.refused[0]).toContain("is gone");
  expect(sh(`git rev-parse --verify ${main}`, repoDir).exitCode).not.toBe(0);
  const item = server.inbox.open().find((i) => i.kind === "failure");
  for (const part of ["a/app", repoDir, last]) {
    expect(item?.body).toContain(part);
  }
}, 60_000);

const TOGETHER = {
  commands: ["test ! -e evil"],
  others: [{ repo: "a/money", commands: ["true"] }],
};
const ALONE = { commands: TOGETHER.commands };

test.each([
  ["one repo", false],
  ["two repos", true],
])(
  "a server that dies at any step of a merge records it once, %s",
  async (_name, isTwo) => {
    const app = await launchApp(isTwo ? join(home, "money") : undefined);
    await app.propose(isTwo ? TOGETHER : ALONE);
    await app.run(app.build());
    const cwd = app.h.tasks.started.at(-1)?.cwd ?? "";
    let last = 0;
    for (let isDead = true; isDead; ) {
      last++;
      commit(cwd, { "list.txt": `${last}\n` });
      let steps = 0;
      isDead = await app.dieAt(() => ++steps === last, last);
      if (isDead) await app.boot();
      expect(app.merges()).toHaveLength(last);
      expect(app.merges().at(-1)?.head).toBe(git(`rev-parse ${app.main}`));
      expect(git(`show ${app.main}:list.txt`)).toBe(String(last));
      expect(git(`rev-list --count --merges ${app.main}`)).toBe(String(last));
    }
    expect(last).toBeGreaterThan(8);
    expect((await app.finish())?.body).toBe("Done");
  },
  120_000,
);

test("what an agent does to the project branch before the server is back", async () => {
  const app = await launchApp();
  await app.propose(ALONE);
  // It adds a commit: the merge counts, and finish names what came after.
  await app.work({ "list.txt": "one\n" });
  await app.dieAt(movesBranch);
  const first = git(`rev-parse ${app.main}`);
  const onTop = git(`commit-tree ${first}^{tree} -p ${first} -m more`);
  git(`update-ref refs/heads/${app.main} ${onTop}`);
  await app.boot();
  expect(app.merges().map((m) => m.head)).toEqual([first]);
  const body = (await app.finish())?.body;
  for (const part of [first, onTop]) expect(body).toContain(part);

  // It takes the merge off: it is made again.
  await app.work({ "list.txt": "two\n" });
  await app.dieAt(movesBranch);
  git(`update-ref refs/heads/${app.main} ${onTop}`);
  await app.boot();
  expect(app.merges()).toHaveLength(2);
  expect(app.merges()[1]?.head).toBe(git(`rev-parse ${app.main}`));
  expect(git(`show ${app.main}:list.txt`)).toBe("two");
}, 60_000);

test.each([
  ["one repo", false],
  ["two repos", true],
])(
  "a merge an agent wrote like the server's is no merge, and its checks run, %s",
  async (_name, isTwo) => {
    const app = await launchApp(isTwo ? join(home, "money") : undefined);
    await app.propose(isTwo ? TOGETHER : ALONE);
    await app.work({ "list.txt": "one\n" });
    const cwd = app.h.tasks.started.at(-1)?.cwd ?? "";
    const own = git("rev-parse HEAD", cwd);
    const branch = git("symbolic-ref --short HEAD", cwd);
    commit(cwd, { evil: "x\n" });
    const forged = git(
      `commit-tree HEAD^{tree} -p ${app.main} -p ${own} -m 'Merge ${branch}'`,
      cwd,
    );
    git(`reset -q --hard ${own}`, cwd);
    git(`update-ref refs/heads/${app.main} ${forged}`);
    await app.endTurn();
    await app.endTurn();
    expect(app.merges()).toEqual([]);
    expect(await app.finish()).toBeUndefined();
    expect(app.refused.at(-1)).toContain("fails: test ! -e evil");
  },
  60_000,
);

test("a merge without a note from the server has its checks run, and is named", async () => {
  const app = await launchApp();
  await app.propose(ALONE);
  await app.work({ "list.txt": "one\n" });
  await app.dieAt(movesBranch);
  // As an older server left it.
  getDatabase().run(
    "delete from project_events where json_extract(data, '$.state') = 'merging'",
  );
  const head = git(`rev-parse ${app.main}`);
  await app.boot();
  // The builder was asked for commits, and has none.
  await app.endTurn();
  expect(app.merges()).toEqual([]);
  const result = await app.finish();
  expect(app.refused).toEqual([]);
  expect(result?.details).toMatchObject({ headSha: head, checksPassed: true });
  expect(result?.body).toContain(head);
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
    { prompt: "Extend it", autonomy: "low", repoUrl: "https://github.com/a/b" },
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

  script.push((a) => a.finish({ outcome: "Extended" }));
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
