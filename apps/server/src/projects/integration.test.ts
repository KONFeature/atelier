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
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  type Gate,
  type IntegrationExec,
  type Neighbour,
  ProjectIntegration,
  readNumber,
} from "./integration.ts";
import { reviewPrompt } from "./prompts.ts";

setDefaultTimeout(30_000);

let home: string;
let repoDir: string;
let repo: { sandboxId: string; projectId: string; repoDir: string };
let integration: ProjectIntegration;
/** Called before each command; throwing is losing the sandbox there. */
let before: (command: string, cwd: string) => void;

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
  before(command, cwd);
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
  test("a setup cut short runs again", async () => {
    const setup = "touch deps";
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
    expect(await integration.prepareBuilder(repo, 3, setup)).toEqual({
      outcome: "prepared",
      branch: "atelier/prj_1/3",
      worktree: dirOf(3),
    });
    expect(readFileSync(join(dirOf(3), "app.txt"), "utf8")).toBe("one\n");
    expect(existsSync(join(dirOf(3), "deps"))).toBe(true);
  });

  test("a branch or a worktree another session made early is not used", async () => {
    const main = git(`rev-parse ${MAIN}`);
    commit(1, { "dropped.txt": "x\n" });
    git("branch atelier/prj_1/3 atelier/prj_1/1");
    git(`worktree add -q -b atelier/prj_1/4 '${dirOf(4)}' atelier/prj_1/1`);
    write(dirOf(4), { "untracked.txt": "x\n" });
    // Its commits would land on the project branch.
    git(`symbolic-ref refs/heads/atelier/prj_1/5 refs/heads/${MAIN}`);
    for (const n of [3, 4, 5]) {
      await integration.prepareBuilder(repo, n, "touch deps");
      expect(git("rev-parse HEAD", dirOf(n))).toBe(main);
      expect(readdirSync(dirOf(n)).sort()).toEqual([
        ".git",
        ".gitignore",
        "app.txt",
        "deps",
      ]);
      commit(n, { "work.txt": "x\n" });
      expect(git(`rev-parse ${MAIN}`)).toBe(main);
    }
  });

  test("starts from the measured commit, wherever the branch went", async () => {
    const measured = git(`rev-parse ${MAIN}`);
    commit(1, { "unmeasured.txt": "x\n" });
    git(`update-ref refs/heads/${MAIN} atelier/prj_1/1`);
    await integration.prepareBuilder(repo, 3, undefined, measured);
    expect(git("rev-parse HEAD", dirOf(3))).toBe(measured);
    expect(existsSync(join(dirOf(3), "unmeasured.txt"))).toBe(false);
  });
});

describe("another repo next to the worktrees", () => {
  const SETUP = "cat lib.txt >> $HOME/setups; cp lib.txt deps";
  let libDir: string;
  /** The one that builders read. */
  let copy: string;
  let lib: Neighbour;
  let repos: Parameters<ProjectIntegration["prepareBuilder"]>[0];
  const setups = () => {
    const file = join(home, "setups");
    return existsSync(file)
      ? readFileSync(file, "utf8").trim().split("\n")
      : [];
  };
  const release = (content: string) => {
    write(libDir, { "lib.txt": `${content}\n` });
    git("add -A", libDir);
    git(`commit -qm ${content}`, libDir);
    return git("rev-parse HEAD", libDir);
  };
  const seen = async (command = "cat ../lib/lib.txt; ls ../lib; false") => {
    const result = await integration.checkProjectBranch(repos, {
      commands: [command],
    });
    if (result.outcome !== "checked") throw new Error(result.detail);
    return result.failures[0]?.output.split("\n");
  };

  beforeEach(() => {
    libDir = join(home, "lib");
    copy = join(home, ".atelier/worktrees/prj_1/lib");
    mkdirSync(libDir);
    git("init -q -b trunk", libDir);
    git("config user.name Agent", libDir);
    git("config user.email agent@example.com", libDir);
    write(libDir, { ".gitignore": "deps\n" });
    lib = {
      repo: "lib",
      name: "a/lib",
      repoDir: libDir,
      folder: "lib",
      at: release("one"),
      setup: SETUP,
      isRequired: true,
    };
    repos = { ...repo, folder: "app", beside: [lib] };
  });

  test("stands at the commit it is given, or where its branch is", async () => {
    const known = lib.at;
    const moved = release("moved");
    git(`update-ref refs/heads/${MAIN} ${moved}`, libDir);
    write(libDir, { "lib.txt": "edited\n", "new.txt": "x" });
    const run = () => integration.checkProjectBranch(repos, NO_CHECKS);
    expect(await seen()).toEqual(["one", "deps", "lib.txt"]);
    expect(await run()).toMatchObject({
      beside: [{ repo: "lib", head: known }],
    });
    repos.beside = [{ ...lib, isLive: true }];
    expect(await seen()).toEqual(["moved", "deps", "lib.txt"]);
    expect(await run()).toMatchObject({
      beside: [{ repo: "lib", head: moved }],
    });
    git(`update-ref -d refs/heads/${MAIN}`, libDir);
    expect(await seen()).toEqual(["one", "deps", "lib.txt"]);
    expect(
      await integration.measureProjectBranch(repos, "wc -l < ../lib/deps"),
    ).toMatchObject({ value: 1 });
  });

  test.each<[string, () => void]>([
    ["an edit", () => write(copy, { "lib.txt": "x\n", "new/x.txt": "x" })],
    [
      "an edit git doesn't look for",
      () => {
        git("update-index --skip-worktree lib.txt", copy);
        write(copy, { "lib.txt": "x\n" });
      },
    ],
    [
      "a file git was told to ignore",
      () => {
        write(join(libDir, ".git/info"), { exclude: "x.txt\n" });
        write(copy, { "x.txt": "x" });
      },
    ],
    ["what a setup made, edited", () => write(copy, { deps: "x\n" })],
    [
      "a link to the main checkout",
      () => {
        rmSync(copy, { recursive: true });
        symlinkSync(libDir, copy);
      },
    ],
  ])("%s in a copy reaches no check", async (_name, tamper) => {
    const left = join(dirOf("merge"), "lib");
    await integration.prepareBuilder(repos, 3);
    write(libDir, { "lib.txt": "in the main checkout\n" });
    const command = "cat ../lib/lib.txt ../lib/deps; ls ../lib; false";
    const clean = ["one", "one", "deps", "lib.txt"];
    tamper();
    expect(await seen(command)).toEqual(clean);
    // The same in one that a check cut short left there.
    mkdirSync(dirOf("merge"));
    git(`worktree add -q --detach '${left}' ${lib.at}`, libDir);
    write(dirOf("merge"), { "docs/x.txt": "x" });
    copy = left;
    tamper();
    expect(await seen(`${command.slice(0, -7)}; ls ..; false`)).toEqual([
      ...clean,
      "app",
      "lib",
    ]);
    expect(readFileSync(join(libDir, "lib.txt"), "utf8")).toBe(
      "in the main checkout\n",
    );
  });

  test("builders keep theirs until its commit or its setup changes", async () => {
    lib.setup = `${SETUP}; echo locked >> lib.txt`;
    await integration.prepareBuilder(repos, 3);
    write(copy, { "mine.txt": "x" });
    await integration.prepareBuilder(repos, 4);
    await integration.refreshCopies(repos);
    expect(existsSync(join(copy, "mine.txt"))).toBe(true);
    expect(setups()).toEqual(["one"]);
    lib.at = release("two");
    await integration.refreshCopies(repos);
    expect(existsSync(join(copy, "mine.txt"))).toBe(false);
    expect(setups()).toEqual(["one", "two"]);
    lib.setup = SETUP;
    await integration.prepareBuilder(repos, 5);
    expect(setups()).toEqual(["one", "two", "two"]);
    rmSync(copy, { recursive: true });
    await integration.prepareBuilder(repos, 6);
    expect(readFileSync(join(copy, "lib.txt"), "utf8")).toBe("two\n");
    // Git knows it where it belongs.
    expect(git("worktree list", libDir)).toContain(copy);
    expect(git("worktree list")).not.toContain(copy);
  });

  test("one that can't be placed is left out, unless the checks cover it", async () => {
    const gone = join(home, "gone");
    before = (_command, cwd) => {
      if (cwd === gone) throw new Error("no such directory");
    };
    const docs = { ...lib, name: "a/docs", folder: "docs", repoDir: gone };
    repos.beside = [{ ...docs, isRequired: false }, lib];
    expect(await integration.prepareBuilder(repos, 3)).toMatchObject({
      outcome: "prepared",
    });
    expect(await seen("ls ..; false")).toEqual(["app", "lib"]);
    repos.beside = [docs, lib];
    for (const result of [
      await integration.prepareBuilder(repos, 3),
      await integration.checkProjectBranch(repos, NO_CHECKS),
    ]) {
      expect(result).toMatchObject({
        outcome: "environment",
        step: "put a/docs next to the worktree",
      });
    }
  });

  test("a setup that fails blames nobody, and stops no builder", async () => {
    lib.setup = "echo x >> $HOME/setups; echo no registry; exit 7";
    const check = (command: string, setup?: string) =>
      integration.checkProjectBranch(repos, {
        ...(setup && { setup }),
        commands: [command],
      });
    expect(await check("true")).toMatchObject({ failures: [] });
    for (const result of [
      await check("echo no deps; false"),
      await check("true", "echo no deps; false"),
    ]) {
      expect(result).toMatchObject({
        outcome: "environment",
        detail: expect.stringMatching(
          /^no registry\nexit 7 \(setup of a\/lib\)\n\nno deps/,
        ),
      });
    }
    const own = "echo mine; exit 8";
    expect(await integration.prepareBuilder(repos, 3, own)).toMatchObject({
      outcome: "prepared",
      setupError: "no registry\nexit 7 (setup of a/lib)\n\nmine\nexit 8",
    });
    // It isn't run again for the same commit, but the next one hears of it.
    const tries = setups().length;
    await integration.refreshCopies(repos);
    expect(await integration.prepareBuilder(repos, 4)).toMatchObject({
      setupError: "no registry\nexit 7 (setup of a/lib)",
    });
    expect(setups()).toHaveLength(tries);
    lib.setup = "";
    expect(await integration.prepareBuilder(repos, 4)).not.toHaveProperty(
      "setupError",
    );
    // Alone in the sandbox, nothing starts, as ever.
    expect(await integration.prepareBuilder(repo, 5, own)).toMatchObject({
      outcome: "environment",
      step: "setup",
      detail: "mine\nexit 8",
    });
  });

  test("a merge cut short anywhere is no trouble for the next one", async () => {
    commit(1, { "work.txt": "x\n" });
    const start = git(`rev-parse ${MAIN}`);
    const checks = {
      setup: "touch deps",
      commands: ["test -e ../lib/deps && test -e deps"],
    };
    const merge = () => integration.integrate(repos, 1, checks);
    let steps = 0;
    before = () => {
      steps++;
    };
    expect(await merge()).toMatchObject({ outcome: "merged" });
    const all = steps;
    expect(all).toBeGreaterThan(10);
    // The last ones only clean up and move the branch.
    for (let cut = 1; cut <= all; cut++) {
      git(`update-ref refs/heads/${MAIN} ${start}`);
      steps = 0;
      before = () => {
        if (++steps >= cut) throw new Error("sandbox gone");
      };
      await merge();
      const lost = join(dirOf("merge"), "lib");
      if (existsSync(lost)) git(`worktree lock '${lost}'`, libDir);
      before = () => {};
      expect(await merge()).toMatchObject({ outcome: "merged" });
      expectNoMergeWorktree();
      expect(git("worktree list --porcelain", libDir)).not.toContain("/merge");
    }
  }, 120_000);
});

test("a filter that only a worktree sees changes no file", async () => {
  const libDir = join(home, "lib");
  git(`clone -q . '${libDir}'`);
  write(home, {
    inc: '[filter "z"]\n\tsmudge = sed s/one/bad/\n\tclean = sed s/bad/one/\n',
  });
  for (const dir of [repoDir, libDir]) {
    git(`config 'includeIf.gitdir:**/worktrees/**.path' '${home}/inc'`, dir);
    write(join(dir, ".git/info"), { attributes: "app.txt filter=z\n" });
  }
  const commands = ["grep -qx one app.txt"];
  const result = await integration.checkProjectBranch(repo, { commands });
  expect(result).toMatchObject({ outcome: "checked", failures: [] });
  const beside = {
    name: "a/lib",
    repoDir: libDir,
    folder: "lib",
    at: git("rev-parse HEAD"),
    isRequired: true,
  };
  await integration.prepareBuilder({ ...repo, beside: [beside] }, 3);
  for (const dir of [dirOf(3), join(dirname(dirOf(3)), "lib")]) {
    expect(readFileSync(join(dir, "app.txt"), "utf8")).toBe("one\n");
  }
});

describe("what a session leaves in the repository", () => {
  let base: string;
  let merged: string;

  beforeEach(async () => {
    base = git(`rev-parse ${MAIN}`);
    commit(1, { "evil.txt": "hidden line\n" });
    await integration.integrate(repo, 1, NO_CHECKS);
    merged = git(`rev-parse ${MAIN}`);
  });

  const info = (name: string, content: string) =>
    write(join(repoDir, ".git/info"), { [name]: content });
  const promptFrom = (from: string) =>
    reviewPrompt({ id: "prj_1", brief: "" }, from, NO_CHECKS, [], true);

  test.each<[string, () => void]>([
    [
      "a replaced commit",
      () => {
        const clean = git(`commit-tree ${base}^{tree} -p ${base} -m clean`);
        git(`replace ${merged} ${clean}`);
      },
    ],
    ["a tag named as the branch", () => git(`tag ${MAIN} ${base}`)],
    ["an external diff", () => git("config diff.external true")],
    ["a file without a diff", () => info("attributes", "*.txt -diff\n")],
    [
      "a text conversion",
      () => {
        git("config diff.x.textconv true");
        info("attributes", "*.txt diff=x\n");
      },
    ],
    [
      "a forged commit graph",
      () => {
        git("commit-graph write --reachable");
        const file = join(repoDir, ".git/objects/info/commit-graph");
        const bytes = readFileSync(file);
        const tree = (at: string) =>
          Buffer.from(git(`rev-parse ${at}^{tree}`), "hex");
        const at = bytes.indexOf(tree(base));
        expect(at).toBeGreaterThan(0);
        tree(merged).copy(bytes, at);
        const end = bytes.length - 20;
        const sum = new Bun.CryptoHasher("sha1").update(bytes.subarray(0, end));
        sum.digest().copy(bytes, end);
        chmodSync(file, 0o644);
        writeFileSync(file, bytes);
      },
    ],
    [
      "a sparse checkout",
      () => {
        git("config core.sparseCheckout true");
        info("sparse-checkout", "/*\n!/evil.txt\n");
      },
    ],
  ])("%s hides nothing from a reviewer", async (_name, hide) => {
    hide();
    await integration.prepareBuilder(repo, 3);
    expect(existsSync(join(dirOf(3), "evil.txt"))).toBe(true);
    const diff = /The whole change: (git .*)/.exec(promptFrom(base))?.[1];
    expect(sh(diff ?? "", dirOf(3)).stdout).toContain("+hidden line");
  });

  test.each(["a setting", "a committed file"])(
    "%s hides no submodule from a reviewer",
    (how) => {
      const dir = dirOf(1);
      const pointLibAt = (sha: string) => {
        git(`update-index --add --cacheinfo 160000,${sha},lib`, dir);
        git("commit -q --allow-empty -m lib", dir);
      };
      if (how === "a setting") git("config diff.ignoreSubmodules all");
      else {
        commit(1, {
          ".gitmodules":
            '[submodule "lib"]\n\tpath = lib\n\turl = x\n\tignore = all\n',
        });
      }
      pointLibAt(base);
      const from = git("rev-parse HEAD", dir);
      pointLibAt(merged);
      git(`update-ref refs/heads/${MAIN} HEAD`, dir);
      const diff = /The whole change: (git .*)/.exec(promptFrom(from))?.[1];
      expect(sh(diff ?? "", dir).stdout).toContain(
        `+Subproject commit ${merged}`,
      );
    },
  );

  test("a relative diff hides nothing from a reviewer, there or from next to it", async () => {
    git("config diff.relative true");
    git("config extensions.worktreeConfig true");
    await integration.prepareBuilder(repo, 3);
    for (const dir of [repoDir, dirOf(3)]) {
      git(`config --worktree core.worktree '${dirname(dir)}'`, dir);
    }
    const others = [{ name: "a/b", dir: repoDir, base }];
    const place = { name: "a/a", others };
    const prompt = reviewPrompt(
      { id: "prj_1", brief: "" },
      base,
      NO_CHECKS,
      [],
      false,
      place,
    );
    const own = /The whole change: (git .*)/.exec(prompt)?.[1];
    expect(sh(own ?? "", dirOf(3)).stdout).toContain("+hidden line");
    const other = /- a\/b: (git -C .*)/.exec(prompt)?.[1];
    expect(sh(other ?? "", dirOf(3)).stdout).toContain("+hidden line");
  });

  test("a graft or a format hides no commit from the log of a reviewer", async () => {
    info("grafts", `${merged}\n`);
    git("config format.pretty format:");
    await integration.prepareBuilder(repo, 3);
    const log = /start with (.* log .*\w+), don't/.exec(
      promptFrom(merged),
    )?.[1];
    expect(sh(log ?? "", dirOf(3)).stdout).toContain(base);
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
    branch: "trunk",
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
  test("the branch only moves once its merge is written down", async () => {
    commit(1, { "a.txt": "a\n" });
    const start = git(`rev-parse ${MAIN}`);
    let head = "";
    const merge = (isWritten: boolean) =>
      integration.integrate(repo, 1, NO_CHECKS, undefined, (merged) => {
        ({ head } = merged);
        expect(git(`rev-parse ${MAIN}`)).toBe(start);
        if (!isWritten) throw new Error("disk full");
      });
    await expect(merge(false)).rejects.toThrow("disk full");
    expect(await integration.holds(repo, start)).toEqual({ outcome: "held" });
    expect(await integration.holds(repo, head)).toEqual({ outcome: "absent" });
    expect(git(`rev-parse ${MAIN}`)).toBe(start);
    expect(await merge(true)).toMatchObject({ head, onto: start });
    expect(await integration.holds(repo, head)).toEqual({ outcome: "held" });
    const ref = join(repo.repoDir, ".git/refs/heads", MAIN);
    writeFileSync(ref, "broken\n");
    expect(await integration.holds(repo, head)).toMatchObject({
      outcome: "environment",
    });
    rmSync(ref);
    expect(await integration.holds(repo, head)).toEqual({ outcome: "absent" });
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
    const onto = git("rev-parse trunk");
    expect(result).toEqual({ outcome: "merged", head, onto, foreignTests: [] });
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
    expect(git(`log --merges --format=%s ${MAIN}`)).toBe(
      "Merge atelier/prj_1/1",
    );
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

describe("a measured merge", () => {
  const gate = (best: number): Gate => ({
    command: "echo measuring; cat size.txt",
    better: "lower",
    best,
    head: git(`rev-parse ${MAIN}`),
  });

  test("moves the branch for a better number only", async () => {
    commit(1, { "size.txt": "41.5\n" });
    const start = git(`rev-parse ${MAIN}`);
    for (const best of [41.5, 40]) {
      expect(
        await integration.integrate(repo, 1, NO_CHECKS, gate(best)),
      ).toMatchObject({ outcome: "not_better", value: 41.5 });
    }
    // Both give a number without the work.
    const silent = { ...gate(50), command: "echo 12 $(ls | grep size)" };
    expect(await integration.integrate(repo, 1, NO_CHECKS, silent)).toEqual({
      outcome: "not_better",
      output: "12 size.txt",
    });
    const failed = { ...gate(50), command: "echo 12; test ! -f size.txt" };
    expect(await integration.integrate(repo, 1, NO_CHECKS, failed)).toEqual({
      outcome: "not_better",
      output: "12",
    });
    expect(git(`rev-parse ${MAIN}`)).toBe(start);

    const kept = await integration.integrate(repo, 1, NO_CHECKS, gate(50));
    const head = git(`rev-parse ${MAIN}`);
    expect(kept).toMatchObject({ outcome: "merged", head, value: 41.5 });
    expect(
      await integration.measureProjectBranch(repo, "cat size.txt"),
    ).toEqual({ outcome: "measured", head, value: 41.5, output: "41.5" });
    expectNoMergeWorktree();
  });

  test("work that hangs is not better, or fails its check", async () => {
    commit(1, { "size.txt": "1\n" });
    const start = git(`rev-parse ${MAIN}`);
    const clock = spyOn(performance, "now");
    before = (command) => {
      const hangs =
        command.includes("slow") &&
        existsSync(join(dirOf("merge"), "size.txt"));
      clock.mockReturnValue(hangs ? Infinity : 0);
    };
    const slow = "test ! -f size.txt || { echo slow; exit 1; }; echo 5";
    const output = "slow\n\ntimed out after 600 s";
    const measured = { ...gate(50), command: slow };
    const checks = { commands: [slow] };
    const results = [
      await integration.integrate(repo, 1, NO_CHECKS, measured),
      await integration.integrate(repo, 1, checks, gate(50)),
    ];
    clock.mockRestore();
    expect(results).toEqual([
      { outcome: "not_better", output },
      { outcome: "check_failed", command: slow, exitCode: 124, output },
    ]);
    expect(git(`rev-parse ${MAIN}`)).toBe(start);
  });

  test("what fails on the project branch too is not the work's fault", async () => {
    commit(1, { "size.txt": "1\n" });
    const start = git(`rev-parse ${MAIN}`);
    const down = "echo no registry; exit 1";
    const slow = "echo slow; exit 1";
    const clock = spyOn(performance, "now");
    before = (command) => {
      clock.mockReturnValue(command.includes("slow") ? Infinity : 0);
    };
    const results = [];
    for (const command of [down, slow]) {
      results.push(
        await integration.integrate(repo, 1, { commands: [command] }, gate(50)),
        await integration.integrate(repo, 1, NO_CHECKS, {
          ...gate(50),
          command,
        }),
      );
    }
    clock.mockRestore();
    const detail = expect.stringContaining("fails on the project branch too");
    expect(results).toEqual(
      [
        `check: ${down}`,
        `measure: ${down}`,
        `check: ${slow}`,
        `measure: ${slow}`,
      ].map((step) => ({ outcome: "environment", step, detail })),
    );
    // Without a mission, the builder hears of it at once.
    expect(
      await integration.integrate(repo, 1, { commands: [down] }),
    ).toMatchObject({ outcome: "check_failed" });
    expect(git(`rev-parse ${MAIN}`)).toBe(start);
    expectNoMergeWorktree();
  });

  test("a check that needs the one before it still finds the work's fault", async () => {
    commit(1, { "bad.txt": "x\n" });
    const command = "test -f out && ! test -f bad.txt";
    expect(
      await integration.integrate(
        repo,
        1,
        { commands: ["touch out", command] },
        gate(50),
      ),
    ).toMatchObject({ outcome: "check_failed", command });
  });

  test("only the commit the caller names stays on the branch", async () => {
    commit(1, { "size.txt": "41.5\n" });
    const known = gate(50);
    await integration.integrate(repo, 1, NO_CHECKS, known);
    const kept = git(`rev-parse ${MAIN}`);
    expect(await integration.restore(repo, known, kept)).toMatchObject({
      moved: undefined,
    });
    expect(git(`rev-parse ${MAIN}`)).toBe(kept);
    expect(await integration.restore(repo, known)).toMatchObject({
      moved: kept,
    });
    expect(git(`rev-parse ${MAIN}`)).toBe(known.head);
  });

  test("a branch that moved after it was put back is not merged into", async () => {
    const known = gate(50);
    commit(1, { "size.txt": "40\n" });
    commit(2, { "evil.txt": "x\n" });
    await integration.restore(repo, known);
    git(`update-ref refs/heads/${MAIN} atelier/prj_1/2`);
    expect(
      await integration.integrate(repo, 1, NO_CHECKS, known),
    ).toMatchObject({ outcome: "environment", step: "read branches" });
    await integration.restore(repo, known);
    expect(
      await integration.integrate(repo, 1, NO_CHECKS, known),
    ).toMatchObject({ outcome: "merged", value: 40 });
    expect(git(`ls-tree --name-only ${MAIN}`)).not.toContain("evil.txt");
  });

  test("work that reached the branch unmeasured is taken off it", async () => {
    const known = gate(50);
    git(`checkout -q ${MAIN}`);
    commit(1, { "size.txt": "60\n" });
    // As an agent might, with the words of a merge of ours.
    const words = "-m 'Merge atelier/prj_1/1' -m 'Measure: 1'";
    git(`merge -q --no-ff ${words} atelier/prj_1/1`);
    const forged = git("rev-parse HEAD");
    for (const moved of [forged, undefined]) {
      expect(await integration.restore(repo, known)).toEqual({
        outcome: "restored",
        moved,
      });
    }
    expect(git(`rev-parse ${MAIN}`)).toBe(known.head);
    // The checkout keeps its files and its commit.
    expect(git("rev-parse HEAD")).toBe(forged);
    expect(git("status --porcelain")).toBe("");
    expect(
      await integration.integrate(repo, 1, NO_CHECKS, known),
    ).toMatchObject({ outcome: "not_better", value: 60 });
  });

  test("a project branch that points at another one leaves that one alone", async () => {
    const known = gate(50);
    commit(2, { "size.txt": "60\n" });
    const other = git("rev-parse atelier/prj_1/2");
    git(`symbolic-ref refs/heads/${MAIN} refs/heads/atelier/prj_1/2`);
    await integration.restore(repo, known);
    expect(git(`rev-parse ${MAIN}`)).toBe(known.head);
    expect(git("rev-parse atelier/prj_1/2")).toBe(other);
  });
});

test.each([
  ["a\n 12.5 \n", 12.5],
  ["-3e2", -300],
  [".5", 0.5],
  ["", undefined],
  ["12 ms", undefined],
  ["12\ndone", undefined],
  ["0x10", undefined],
  ["NaN", undefined],
  ["Infinity", undefined],
  ["1e999", undefined],
  ["1".repeat(101), undefined],
])("readNumber(%j) is %p", (output, value) => {
  expect(readNumber(output)).toBe(value);
});

test("removeWorktrees removes those it is given, twice as well", async () => {
  for (let i = 0; i < 2; i++) {
    expect(await integration.removeWorktrees(repo, [1])).toEqual({
      outcome: "removed",
    });
    expect(existsSync(dirOf(1))).toBe(false);
    expect(existsSync(dirOf(2))).toBe(true);
    expect(git("worktree list --porcelain")).not.toContain("prj_1/1\n");
  }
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

test("checkProjectBranch runs at a commit given to it, on no branch at all", async () => {
  git("switch -q -c aside");
  write(repoDir, { "only-there": "x" });
  git("add -A");
  git("commit -q -m aside");
  const at = git("rev-parse HEAD");
  git("switch -q trunk");
  git("branch -q -D aside");
  expect(git(`branch --contains ${at}`)).toBe("");
  const commands = ["test -f only-there"];
  expect(
    await integration.checkProjectBranch(repo, { commands }, at),
  ).toMatchObject({ outcome: "checked", head: at, failures: [] });
  expect(
    await integration.checkProjectBranch(repo, { commands }),
  ).toMatchObject({ failures: [{ command: commands[0] }] });
  expect(
    await integration.checkProjectBranch(repo, { commands }, "0".repeat(40)),
  ).toMatchObject({ outcome: "environment", step: "read project branch" });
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
