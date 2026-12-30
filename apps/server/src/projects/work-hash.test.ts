/** The hash of what a folder holds, with real git in a temp folder. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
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

async function hash(dir: string) {
  const integration = new ProjectIntegration(async (_id, { command, cwd }) =>
    sh(command, cwd),
  );
  const read = await integration.workHash({
    sandboxId: "sbx",
    projectId: "prj",
    repoDir: join(home, dir),
  });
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
  // A repository inside is a bare folder to git: nothing can be told.
  mkdirSync(join(home, "repo/inner"));
  sh("git init -q && touch f", join(home, "repo/inner"));
  expect(await hash("repo")).toBeUndefined();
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

test("a submodule with uncommitted work can't be read", async () => {
  write("lib/a.txt", "one");
  sh("git init -q", join(home, "lib"));
  commit("lib");
  sh("git init -q repo");
  const add = `git -c protocol.file.allow=always submodule add -q ${home}/lib sub`;
  sh(add, join(home, "repo"));
  commit("repo");
  const clean = await hash("repo");
  expect(clean).toBeDefined();
  write("repo/sub/a.txt", "two");
  expect(await hash("repo")).toBeUndefined();
  // At another commit and clean.
  commit("repo/sub");
  const moved = await hash("repo");
  expect(moved).toBeDefined();
  expect(moved).not.toBe(clean as string);
  write("repo/sub/new.txt", "x");
  expect(await hash("repo")).toBeUndefined();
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
  expect(await hash("missing")).toBeUndefined();
});
