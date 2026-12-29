import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type IntegrationExec, ProjectIntegration } from "./integration.ts";

setDefaultTimeout(30_000);

let home: string;
let repoDir: string;
let repo: { sandboxId: string; projectId: string; repoDir: string };
let integration: ProjectIntegration;
/** Called before each command; throwing is losing the sandbox there. */
let before: (command: string) => void;

const MAIN = "atelier/prj_1/main";
const NO_CHECKS = { commands: [] };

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

const exec: IntegrationExec = async (_id, { command, cwd }) => {
  before(command);
  return sh(command, cwd);
};

const dirOf = (name: number | "merge") =>
  join(home, ".atelier/worktrees/prj_1", String(name));

function write(dir: string, files: Record<string, string>) {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
}

function commit(builder: number, files: Record<string, string>) {
  write(dirOf(builder), files);
  git("add -A", dirOf(builder));
  git("commit -qm work --no-verify", dirOf(builder));
}

/** Whatever happened, no merge worktree is left, on disk or in git. */
function expectNoMergeWorktree() {
  expect(existsSync(dirOf("merge"))).toBe(false);
  expect(git("worktree list --porcelain")).not.toContain("/merge");
}

beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "atelier-integration-")));
  repoDir = join(home, "it's a repo");
  repo = { sandboxId: "s", projectId: "prj_1", repoDir };
  before = () => {};
  integration = new ProjectIntegration(exec, home);
  mkdirSync(repoDir);
  git("init -q -b trunk");
  git("config user.name Agent");
  git("config user.email agent@example.com");
  write(repoDir, { "app.txt": "one\n", ".gitignore": "deps\n" });
  git("add -A");
  git("commit -qm base");
  await integration.createProjectBranch(repo, "HEAD");
  for (const n of [1, 2]) await integration.prepareBuilder(repo, n);
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

describe("prepareBuilder", () => {
  test("a setup cut short runs again, a finished one doesn't", async () => {
    const setup = "echo run >> ../setups; touch deps";
    before = (command) => {
      if (command.includes("touch deps")) throw new Error("sandbox gone");
    };
    expect(await integration.prepareBuilder(repo, 3, setup)).toMatchObject({
      outcome: "environment",
      step: "setup",
    });
    // What a killed `git worktree add` leaves: a lock and missing files.
    git(`worktree lock '${dirOf(3)}'`);
    rmSync(join(dirOf(3), "app.txt"));

    before = () => {};
    const prepared = {
      outcome: "prepared" as const,
      branch: "atelier/prj_1/3",
      worktree: dirOf(3),
    };
    expect(await integration.prepareBuilder(repo, 3, setup)).toEqual(prepared);
    write(dirOf(3), { "app.txt": "agent work\n" });
    expect(await integration.prepareBuilder(repo, 3, setup)).toEqual(prepared);

    expect(readFileSync(join(dirOf(3), "app.txt"), "utf8")).toBe(
      "agent work\n",
    );
    expect(readFileSync(join(dirOf(3), "../setups"), "utf8")).toBe("run\n");
  });
});

test("builderState needs commits, a clean tree and its own branch", async () => {
  expect(await integration.builderState(repo, 1)).toMatchObject({
    outcome: "no_commits",
  });
  commit(1, { "a.txt": "a\n" });
  expect(await integration.builderState(repo, 1)).toEqual({
    outcome: "ready",
    head: git("rev-parse atelier/prj_1/1"),
    commits: 1,
  });
  write(dirOf(1), { "new file.txt": "x" });
  expect(await integration.builderState(repo, 1)).toEqual({
    outcome: "dirty",
    files: ["new file.txt"],
  });
  git("checkout -q --detach", dirOf(1));
  expect(await integration.builderState(repo, 1)).toEqual({
    outcome: "wrong_branch",
  });
});

test("adoptCheckout points the project branch at the checkout", async () => {
  git("commit -q --allow-empty -m solo");
  const head = git("rev-parse HEAD");
  expect(await integration.checkoutHead(repo)).toEqual({
    outcome: "ready",
    head,
  });
  expect(await integration.adoptCheckout(repo)).toEqual({
    outcome: "ready",
    head,
  });
  expect(await integration.createProjectBranch(repo, "HEAD^")).toEqual({
    outcome: "ready",
    head,
  });
});

describe("integrate", () => {
  test("a merge is found again once its builder and the branch moved on", async () => {
    commit(1, { "a.txt": "a\n" });
    const first = await integration.integrate(repo, 1, NO_CHECKS);
    if (first.outcome !== "merged") throw new Error(first.outcome);
    await integration.fastForward(repo, 1);
    commit(2, { "b.txt": "b\n" });
    await integration.integrate(repo, 2, NO_CHECKS);
    expect(await integration.builderState(repo, 1)).toMatchObject({
      outcome: "no_commits",
      merge: first.head,
    });
    expect(await integration.integrate(repo, 1, NO_CHECKS)).toEqual(first);
  });

  test("long file names stay short enough to be sent", async () => {
    const dir = Array(4).fill("d".repeat(150)).join("/");
    commit(1, { [`${dir}/a.txt`]: "one\n" });
    commit(2, { [`${dir}/a.txt`]: "two\n" });
    await integration.integrate(repo, 1, NO_CHECKS);
    const result = await integration.integrate(repo, 2, NO_CHECKS);
    if (result.outcome !== "conflict") throw new Error(result.outcome);
    expect(result.files).toHaveLength(1);
    expect(result.files[0]).toHaveLength(200);
    expect(result.files[0]).toEndWith("/a.txt");
  });

  test("moves the branch to a checked merge, then updates idle builders", async () => {
    commit(1, { "a.txt": "a\n" });
    const result = await integration.integrate(repo, 1, {
      setup: "touch deps",
      commands: ["test -f deps && test -f a.txt"],
    });
    const head = git(`rev-parse ${MAIN}`);
    expect(result).toEqual({ outcome: "merged", head, foreignTests: [] });
    expect(git(`log -1 --format='%an|%cn|%s' ${MAIN}`)).toBe(
      "Atelier|Atelier|Merge atelier/prj_1/1",
    );
    expectNoMergeWorktree();

    expect(await integration.fastForward(repo, 2)).toEqual({
      outcome: "updated",
      head,
    });
    expect(existsSync(join(dirOf(2), "a.txt"))).toBe(true);
  });

  test("a conflict names its files and moves nothing", async () => {
    commit(1, { "app.txt": "first\n" });
    commit(2, { "app.txt": "second\n", "b.txt": "b\n" });
    await integration.integrate(repo, 1, NO_CHECKS);
    const head = git(`rev-parse ${MAIN}`);
    expect(await integration.integrate(repo, 2, NO_CHECKS)).toEqual({
      outcome: "conflict",
      files: ["app.txt"],
    });
    expect(git(`rev-parse ${MAIN}`)).toBe(head);
  });

  test("a failed check gives the end of its output, a failed setup is the environment", async () => {
    commit(1, { "a.txt": "a\n" });
    const head = git(`rev-parse ${MAIN}`);
    const noisy = "yes | head -c 100000; printf '\\033[31mbroken'; exit 3";
    const failed = await integration.integrate(repo, 1, {
      commands: ["true", noisy, "touch ../ran-after"],
    });
    if (failed.outcome !== "check_failed") throw new Error(failed.outcome);
    expect(failed).toMatchObject({ command: noisy, exitCode: 3 });
    expect(failed.output.length).toBeLessThanOrEqual(4_000);
    expect(failed.output).toEndWith("y\nbroken");
    expect(existsSync(join(dirOf("merge"), "../ran-after"))).toBe(false);

    expect(
      await integration.integrate(repo, 1, {
        setup: "echo no registry; exit 1",
        commands: [],
      }),
    ).toEqual({
      outcome: "environment",
      step: "setup",
      detail: "no registry\nexit 1",
    });
    expect(git(`rev-parse ${MAIN}`)).toBe(head);
    expectNoMergeWorktree();
  });

  test("a check that runs out of time is not the builder's failure", async () => {
    commit(1, { "a.txt": "a\n" });
    const clock = spyOn(performance, "now");
    before = (command) => {
      if (command.includes("slow")) clock.mockReturnValue(Infinity);
    };
    const result = await integration.integrate(repo, 1, {
      commands: ["echo slow; exit 1"],
    });
    clock.mockRestore();
    expect(result).toEqual({
      outcome: "environment",
      step: "check: echo slow; exit 1",
      detail: "slow\n\ntimed out after 600 s",
    });
    expectNoMergeWorktree();
  });

  test("a branch that moved during the checks is not overwritten", async () => {
    commit(1, { "a.txt": "a\n" });
    commit(2, { "b.txt": "b\n" });
    const moved = git("rev-parse atelier/prj_1/2");
    expect(
      await integration.integrate(repo, 1, {
        commands: [`git update-ref refs/heads/${MAIN} ${moved}`],
      }),
    ).toMatchObject({ outcome: "environment", step: "move project branch" });
    expect(git(`rev-parse ${MAIN}`)).toBe(moved);
  });

  test("a commit made on the checked out branch during the checks stays", async () => {
    commit(1, { "a.txt": "a\n" });
    git(`checkout -q ${MAIN}`);
    const inCheckout = `git -C "${repoDir}"`;
    expect(
      await integration.integrate(repo, 1, {
        commands: [`${inCheckout} commit -q --allow-empty -m mine`],
      }),
    ).toMatchObject({ outcome: "environment", step: "move project branch" });
    expect(git("symbolic-ref HEAD")).toBe(`refs/heads/${MAIN}`);
    expect(git("log -1 --format=%s")).toBe("mine");
  });

  test("a sandbox lost at any step leaves a state the next call finishes", async () => {
    commit(1, { "a.txt": "a\n" });
    const start = git(`rev-parse ${MAIN}`);
    let calls = 0;
    let lostAt = 1;
    before = () => {
      calls += 1;
      if (calls >= lostAt) throw new Error("sandbox gone");
    };
    const checks = { commands: ["test -f a.txt"] };
    // Up to the first call that gets through, with only its cleanup lost.
    for (; ; lostAt += 1) {
      calls = 0;
      const result = await integration.integrate(repo, 1, checks);
      if (result.outcome === "merged") break;
      expect(result.outcome).toBe("environment");
      expect(git(`rev-parse ${MAIN}`)).toBe(start);
    }
    expect(lostAt).toBeGreaterThan(6);

    before = () => {};
    const head = git(`rev-parse ${MAIN}`);
    expect(await integration.integrate(repo, 1, checks)).toEqual({
      outcome: "merged",
      head,
      foreignTests: [],
    });
    expectNoMergeWorktree();
  });

  test("tells which tests of another builder a merge fix changed", async () => {
    commit(1, { "app.txt": "first\n", "src/a.test.ts": "expects first\n" });
    commit(2, { "app.txt": "second\n", "src/b.test.ts": "expects second\n" });
    await integration.integrate(repo, 1, NO_CHECKS);
    sh(`git merge ${MAIN}`, dirOf(2));
    commit(2, { "app.txt": "both\n", "src/a.test.ts": "expects both\n" });

    const result = await integration.integrate(repo, 2, NO_CHECKS);
    expect(result).toMatchObject({
      outcome: "merged",
      foreignTests: [{ file: "src/a.test.ts", builder: 1 }],
    });
    // The answer got lost: asking again gives the same one.
    expect(await integration.integrate(repo, 2, NO_CHECKS)).toEqual(result);
  });

  test("runs no hook, filter or merge driver of the repository", async () => {
    const ran = join(home, "ran");
    const trap = `echo x >> ${ran}; cat`;
    const hooks = join(home, "hooks");
    mkdirSync(hooks);
    for (const hook of [
      "post-checkout",
      "reference-transaction",
      "post-index-change",
      "post-merge",
    ]) {
      writeFileSync(join(hooks, hook), `#!/bin/sh\necho x >> ${ran}\n`, {
        mode: 0o755,
      });
    }
    commit(1, {
      ".gitattributes": "*.txt filter=evil\napp.txt merge=evil\n",
      "app.txt": "first\n",
    });
    commit(2, { "app.txt": "second\n" });
    git(`config core.hooksPath ${hooks}`);
    git(`config core.fsmonitor '${trap}'`);
    git("config hook.evil.event reference-transaction");
    git(`config hook.evil.command '${trap}'`);
    git(`config filter.evil.smudge '${trap}'`);
    git(`config filter.evil.clean '${trap}'`);
    git("config filter.evil.required true");
    git(`config merge.evil.driver '${trap}'`);

    expect(await integration.integrate(repo, 1, NO_CHECKS)).toMatchObject({
      outcome: "merged",
    });
    expect(await integration.integrate(repo, 2, NO_CHECKS)).toEqual({
      outcome: "conflict",
      files: ["app.txt"],
    });
    await integration.prepareBuilder(repo, 3);
    await integration.builderState(repo, 3);
    await integration.fastForward(repo, 3);
    expect(existsSync(ran)).toBe(false);
  });
});

test("checkProjectBranch reports every check that already fails", async () => {
  expect(
    await integration.checkProjectBranch(repo, {
      commands: ["echo a; exit 1", "true", "echo 'b"],
    }),
  ).toMatchObject({
    outcome: "checked",
    head: git(`rev-parse ${MAIN}`),
    failures: [
      { command: "echo a; exit 1", exitCode: 1, output: "a" },
      { command: "echo 'b" },
    ],
  });
  expectNoMergeWorktree();
});

test("cleanUp removes the project's worktrees and keeps its branches", async () => {
  expect(await integration.cleanUp(repo)).toEqual({ outcome: "removed" });
  expect(readdirSync(join(home, ".atelier/worktrees"))).toEqual([]);
  expect(git("worktree list --porcelain").match(/^worktree /gm)).toHaveLength(
    1,
  );
  expect(git("rev-parse atelier/prj_1/1")).toBe(git("rev-parse trunk"));
});
