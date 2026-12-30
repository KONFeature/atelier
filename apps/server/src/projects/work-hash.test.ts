/** The hash of what a folder holds, with real git in a temp folder. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectIntegration } from "./integration.ts";

let home: string;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "atelier-hash-")));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function sh(command: string, cwd = home) {
  const result = Bun.spawnSync(["/bin/bash", "-c", command], {
    cwd,
    env: { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: "1" },
    timeout: 20_000,
  });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

function write(path: string, content: string) {
  mkdirSync(join(home, path, ".."), { recursive: true });
  writeFileSync(join(home, path), content);
}

async function hash(dir: string, linked = false) {
  const integration = new ProjectIntegration(
    async (_id, { command, cwd }) => sh(command, cwd),
    home,
  );
  const read = await integration.workHash(
    { sandboxId: "sbx", projectId: "prj", repoDir: join(home, dir) },
    linked,
  );
  return read.outcome === "ready" ? read.hash : undefined;
}

test("in git, changes when what the files hold does", async () => {
  write("repo/a.txt", "one\n");
  sh("git init -q", join(home, "repo"));
  const unborn = await hash("repo");
  sh(
    "git add -A && git -c user.name=a -c user.email=a@b commit -qm a",
    join(home, "repo"),
  );
  const seen = [unborn, await hash("repo")];
  expect(seen[1]).toBeDefined();
  expect(await hash("repo")).toBe(seen[1] as string);
  // The same diff stat each time.
  for (const content of ["two\n", "six\n"]) {
    write("repo/a.txt", content);
    seen.push(await hash("repo"));
  }
  // Untracked files: the same count, other content.
  for (const content of ["x", "y"]) {
    write("repo/new/b.txt", content);
    seen.push(await hash("repo"));
  }
  expect(new Set(seen).size).toBe(seen.length);
});

test("an untracked clone counts by the files git sees in it", async () => {
  write("repo/a.txt", "one");
  sh("git init -q", join(home, "repo"));
  commit("repo");
  write("repo/inner/.gitignore", "out/\n");
  write("repo/inner/f", "one");
  sh("git init -q", join(home, "repo/inner"));
  const first = await hash("repo");
  expect(first).toBeDefined();
  write("repo/inner/out/log", "noise");
  expect(await hash("repo")).toBe(first as string);
  write("repo/inner/f", "three");
  const edited = await hash("repo");
  commit("repo/inner");
  expect(new Set([first, edited, await hash("repo")]).size).toBe(3);
});

test.each([
  ["200 MB", () => truncateSync(join(home, "repo/big"), 201e6)],
  [
    "10,000",
    () => {
      for (let i = 0; i <= 10_000; i++) write(`repo/many/${i}`, "");
    },
  ],
])(
  "past %s, untracked files count by path, size and time",
  async (_, fill) => {
    write("repo/big", "");
    sh("git init -q", join(home, "repo"));
    fill();
    const first = await hash("repo");
    expect(first).toBeDefined();
    expect(await hash("repo")).toBe(first as string);
    write("repo/new", "x");
    expect(await hash("repo")).not.toBe(first as string);
  },
  60_000,
);

test("a repository git can't hash counts by path, size and time", async () => {
  write("repo/secret", "x");
  sh("git init -q && chmod 000 secret", join(home, "repo"));
  const first = await hash("repo");
  expect(first).toBeDefined();
  write("repo/a", "y");
  expect(await hash("repo")).not.toBe(first as string);
});

const commit = (dir: string) =>
  sh(
    "git add -A && git -c user.name=a -c user.email=a@b commit -qm a",
    join(home, dir),
  );

test("a link counts by the path it points at, which is never read", async () => {
  write("repo/.gitignore", "real/\n");
  write("repo/real/a", "a");
  sh("git init -q && mkfifo fifo", join(home, "repo"));
  sh("ln -s real folder && ln -s fifo pipe", join(home, "repo"));
  const first = await hash("repo");
  expect(first).toBeDefined();
  expect(await hash("repo")).toBe(first as string);
  sh("ln -sfn /dev/zero pipe", join(home, "repo"));
  expect(await hash("repo")).not.toBe(first as string);
});

test("a submodule's uncommitted work counts", async () => {
  write("lib/a.txt", "one");
  sh("git init -q", join(home, "lib"));
  commit("lib");
  sh("git init -q repo");
  const add = `git -c protocol.file.allow=always submodule add -q ${home}/lib sub`;
  sh(add, join(home, "repo"));
  commit("repo");
  const clean = await hash("repo");
  expect(clean).toBeDefined();
  expect(await hash("repo")).toBe(clean as string);
  write("repo/sub/a.txt", "three");
  const dirty = await hash("repo");
  // At another commit and clean.
  commit("repo/sub");
  const moved = await hash("repo");
  write("repo/sub/new.txt", "x");
  const seen = [clean, dirty, moved, await hash("repo")];
  expect(seen).not.toContain(undefined);
  expect(new Set(seen).size).toBe(4);
});

test("a commit in a linked worktree counts only when asked to", async () => {
  write("repo/a.txt", "one");
  sh("git init -q", join(home, "repo"));
  commit("repo");
  sh("git worktree add -q ../tree", join(home, "repo"));
  const before = [await hash("repo"), await hash("repo", true)];
  write("tree/a.txt", "two");
  commit("tree");
  expect(await hash("repo")).toBe(before[0] as string);
  expect(await hash("repo", true)).not.toBe(before[1] as string);
});

test("a submodule that links back to its parent is not walked", async () => {
  write("repo/a.txt", "one");
  sh("git init -q", join(home, "repo"));
  commit("repo");
  sh(
    "git update-index --add --cacheinfo 160000,$(git rev-parse HEAD),sub && ln -s . sub",
    join(home, "repo"),
  );
  expect(await hash("repo")).toBeDefined();
}, 40_000);

test("submodules that are links to one folder are not walked", async () => {
  write("repo/a.txt", "one");
  sh("git init -q", join(home, "repo"));
  commit("repo");
  // Each level would be walked four times as often as the one above.
  sh(
    `head=$(git rev-parse HEAD)
for level in 1 2 3 4; do
  mkdir d && git init -q d
  for n in 1 2 3 4; do
    git update-index --add --cacheinfo "160000,$head,l$n" && ln -s d "l$n"
  done
  cd d
done`,
    join(home, "repo"),
  );
  const started = performance.now();
  expect(await hash("repo")).toBeDefined();
  expect(performance.now() - started).toBeLessThan(5_000);
}, 40_000);

test("a submodule's diff command is never run", async () => {
  write("lib/a.txt", "one");
  sh("git init -q", join(home, "lib"));
  commit("lib");
  sh("git init -q repo");
  const add = `git -c protocol.file.allow=always submodule add -q ${home}/lib sub`;
  sh(add, join(home, "repo"));
  commit("repo");
  write("repo/sub/a.txt", "two");
  commit("repo/sub");
  sh("git config diff.submodule diff", join(home, "repo"));
  sh(`git config diff.external 'touch ${home}/ran;:'`, join(home, "repo/sub"));
  expect(await hash("repo")).toBeDefined();
  expect(existsSync(join(home, "ran"))).toBe(false);
});

test("outside git, follows path, size and time of the files", async () => {
  write("work/a.txt", "one");
  const first = await hash("work");
  expect(first).toBeDefined();
  write("work/.cache/log", "noise");
  write("work/node_modules/m/index.js", "noise");
  expect(await hash("work")).toBe(first as string);
  utimesSync(join(home, "work/a.txt"), new Date(), new Date(2000, 0));
  const touched = await hash("work");
  write("work/b.txt", "two");
  expect(new Set([first, touched, await hash("work")]).size).toBe(3);
  // One that is gone stays the same.
  const gone = await hash("missing");
  expect(gone).toBeDefined();
  expect(await hash("missing")).toBe(gone as string);
});
