/**
 * Builder worktrees of a coordinated project, and the merge of their work into
 * the project branch. Everything runs in the sandbox, which the agent
 * controls: a result is information, never a permission.
 *
 * The merge is computed without a worktree (`git merge-tree`), so none is ever
 * half merged. Every step can be repeated after a crash.
 */
import { stripVTControlCharacters } from "node:util";
import type { ProjectChecks } from "@atelier/spec";
import { VM } from "../config/constants.ts";

const GIT_TIMEOUT_MS = 120_000;
const COMMAND_TIMEOUT_MS = 600_000;
const GIT_OUTPUT_BYTES = 256 * 1024;
const OUTPUT_CHARS = 4_000;
const MAX_FILES = 50;
const FILE_NAME_CHARS = 200;
const OID = /^[0-9a-f]{40,64}$/;

/** What counts as a test file, as git pathspecs. */
const TEST_FILES = [
  "**/*.test.*",
  "**/*.spec.*",
  "**/*_test.*",
  "**/*_spec.*",
  "**/test_*.py",
  "**/test/**",
  "**/tests/**",
  "**/__tests__/**",
  "**/spec/**",
]
  .map((glob) => quote(`:(top,glob,icase)${glob}`))
  .join(" ");

/**
 * Runs before our git commands: no hooks, and none of the programs a git
 * config can name. A custom merge driver becomes `false`, which reports a
 * conflict; an empty one would silently keep one side.
 */
const SAFE_GIT = `set -e
unset $(git rev-parse --local-env-vars)
n=0
cfg() { export "GIT_CONFIG_KEY_$n=$1" "GIT_CONFIG_VALUE_$n=$2"; n=$((n+1)); }
while IFS= read -r -d '' key; do
  case $key in
    hook.*) cfg "\${key%.*}.enabled" false ;;
    merge.*) cfg "$key" false ;;
    filter.*) cfg "$key" ""; cfg "\${key%.*}.required" false ;;
  esac
done < <(git config --name-only -z --get-regexp '^(hook\\..*|merge\\..*\\.driver|filter\\..*\\.(clean|smudge|process))$')
cfg core.hooksPath /dev/null
cfg core.fsmonitor false
cfg gc.auto 0
cfg maintenance.auto false
cfg submodule.recurse false
export GIT_CONFIG_COUNT=$n GIT_NO_LAZY_FETCH=1 GIT_OPTIONAL_LOCKS=0 LC_ALL=C
export GIT_AUTHOR_NAME=Atelier GIT_AUTHOR_EMAIL=atelier@localhost
export GIT_COMMITTER_NAME=Atelier GIT_COMMITTER_EMAIL=atelier@localhost
`;

export type IntegrationExec = (
  sandboxId: string,
  request: { command: string; cwd: string; timeoutMs: number; user: "dev" },
) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

export interface ProjectRepo {
  sandboxId: string;
  projectId: string;
  /** Absolute path of the main checkout's root. */
  repoDir: string;
}

/** Not the builder's fault as far as we can tell. Safe to try again. */
export interface EnvironmentFailure {
  outcome: "environment";
  step: string;
  detail: string;
}

export interface CheckFailure {
  command: string;
  exitCode: number;
  /** The end of its output. */
  output: string;
}

export type BuilderState =
  | { outcome: "ready"; head: string; commits: number }
  /** `merge`: the last merge of its work on the project branch. */
  | { outcome: "no_commits"; head: string; merge?: string }
  | { outcome: "dirty"; files: string[] }
  /** The agent left its branch, or is in the middle of a rebase. */
  | { outcome: "wrong_branch" };

export type IntegrationResult =
  | {
      outcome: "merged";
      head: string;
      /** Test files of other builders that this merge changed. */
      foreignTests: { file: string; builder: number }[];
    }
  | { outcome: "conflict"; files: string[] }
  | ({ outcome: "check_failed" } & CheckFailure);

class StepError extends Error {
  constructor(
    readonly step: string,
    detail: string,
  ) {
    super(tail(detail) || "no output");
  }
}

function quote(arg: string): string {
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

/** The end of hostile text, without terminal control characters. */
function tail(text: string): string {
  return (
    stripVTControlCharacters(text)
      // biome-ignore lint/suspicious/noControlCharactersInRegex: removing them
      .replace(/[\0-\x08\x0b-\x1f\x7f]/g, "")
      .trim()
      .slice(-OUTPUT_CHARS)
  );
}

/** For people and agents to read: a long name keeps only its end. */
function fileName(name: string): string {
  return tail(name).slice(-FILE_NAME_CHARS);
}

function fileList(names: string[]): string[] {
  return names.filter(Boolean).slice(0, MAX_FILES).map(fileName);
}

function oid(value: string | undefined, step: string): string {
  if (!value || !OID.test(value)) {
    throw new StepError(step, "git did not answer with a commit");
  }
  return value;
}

/** StepErrors become an `environment` result: no caller has to catch. */
async function attempt<T>(
  work: () => Promise<T>,
): Promise<T | EnvironmentFailure> {
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof StepError)) throw error;
    return {
      outcome: "environment",
      step: error.step,
      detail: error.message,
    };
  }
}

/** `ProjectIntegration` without its private parts, for test doubles. */
export type Integration = Pick<ProjectIntegration, keyof ProjectIntegration>;

/** One call at a time per project: the caller serialises. */
export class ProjectIntegration {
  constructor(
    private readonly exec: IntegrationExec,
    private readonly home: string = VM.HOME,
  ) {}

  /** Creates the project branch at `base` (any revision) when missing. */
  createProjectBranch(repo: ProjectRepo, base: string) {
    const ref = quote(projectRef(repo));
    return attempt(async () => {
      const step = "create project branch";
      const { stdout } = await this.git(
        repo,
        step,
        `if ! git show-ref --verify --quiet ${ref}; then
  base=$(git rev-parse --verify --end-of-options ${quote(`${base}^{commit}`)})
  git update-ref ${ref} "$base" ""
fi
git rev-parse --verify ${ref}`,
      );
      return { outcome: "ready" as const, head: oid(stdout.trim(), step) };
    });
  }

  /** The commit the main checkout is at. */
  checkoutHead(repo: ProjectRepo) {
    return attempt(async () => {
      const step = "read checkout";
      const { stdout } = await this.git(
        repo,
        step,
        "git rev-parse --verify 'HEAD^{commit}'",
      );
      return { outcome: "ready" as const, head: oid(stdout.trim(), step) };
    });
  }

  /** Points the project branch at the main checkout's `HEAD`, for a project
   * nobody has built on yet. Refused while it has uncommitted changes. */
  adoptCheckout(repo: ProjectRepo) {
    return attempt(async () => {
      const step = "adopt checkout";
      const { stdout } = await this.git(
        repo,
        step,
        `head=$(git rev-parse --verify 'HEAD^{commit}')
printf '%s\\0' "$head"
git status --porcelain=v1 -z --no-renames --untracked-files=normal`,
      );
      const [headLine, ...changes] = stdout.split("\0");
      const head = oid(headLine, step);
      if (changes.some(Boolean)) {
        const files = fileList(changes.map((line) => line.slice(3)));
        return { outcome: "dirty" as const, files };
      }
      await this.git(
        repo,
        step,
        `git update-ref ${quote(projectRef(repo))} ${head}`,
      );
      return { outcome: "ready" as const, head };
    });
  }

  /** The builder's branch and worktree, with `setup` run in it. A prepared
   * worktree is left alone; an unfinished one is made again, which loses
   * nothing because no agent starts before this answers `prepared`. */
  prepareBuilder(repo: ProjectRepo, builder: number, setup?: string) {
    const ref = quote(builderRef(repo, builder));
    const worktree = this.worktree(repo, builder);
    const dir = quote(worktree);
    const branch = builderRef(repo, builder).slice("refs/heads/".length);
    return attempt(async () => {
      const { stdout } = await this.git(
        repo,
        "create worktree",
        `if [ -f ${dir}/.git ] && [ -f "$(git -C ${dir} rev-parse --absolute-git-dir)/atelier-prepared" ]; then
  echo prepared
  exit
fi
git show-ref --verify --quiet ${ref} || git update-ref ${ref} ${quote(projectRef(repo))} ""
rm -rf -- ${dir}
git worktree add -f -f -- ${dir} ${quote(branch)}`,
      );
      if (stdout.trim() !== "prepared") {
        if (setup) await this.setup(repo, worktree, setup);
        await this.git(
          repo,
          "finish worktree",
          `touch "$(git rev-parse --absolute-git-dir)/atelier-prepared"`,
          worktree,
        );
      }
      return { outcome: "prepared" as const, branch, worktree };
    });
  }

  builderState(
    repo: ProjectRepo,
    builder: number,
  ): Promise<BuilderState | EnvironmentFailure> {
    const ref = builderRef(repo, builder);
    return attempt(async () => {
      const step = "read builder";
      const { stdout } = await this.git(
        repo,
        step,
        `at=$(git symbolic-ref -q HEAD || true)
head=$(git rev-parse --verify ${quote(ref)})
ahead=$(git rev-list --count ${quote(`${projectRef(repo)}..${ref}`)})
merge=
[ "$ahead" != 0 ] || merge=$(${lastMerge(repo, builder)})
printf '%s\\0' "$at" "$head" "$ahead" "$merge"
git status --porcelain=v1 -z --no-renames --untracked-files=normal`,
        this.worktree(repo, builder),
      );
      const [at, head, ahead, merge, ...changes] = stdout.split("\0");
      if (at !== ref) return { outcome: "wrong_branch" };
      if (changes.some(Boolean)) {
        const files = fileList(changes.map((line) => line.slice(3)));
        return { outcome: "dirty", files };
      }
      const commits = Number(ahead);
      return commits > 0
        ? { outcome: "ready", head: oid(head, step), commits }
        : {
            outcome: "no_commits",
            head: oid(head, step),
            ...(merge && { merge: oid(merge, step) }),
          };
    });
  }

  /** Runs every check on the project branch as it is, to know which ones
   * already fail before any builder is blamed. */
  checkProjectBranch(repo: ProjectRepo, checks: ProjectChecks) {
    return attempt(async () => {
      const step = "read project branch";
      const { stdout } = await this.git(
        repo,
        step,
        `git rev-parse --verify ${quote(projectRef(repo))}`,
      );
      const head = oid(stdout.trim(), step);
      const failures = await this.check(repo, head, checks, false);
      return { outcome: "checked" as const, head, failures };
    });
  }

  /** Merges the builder's commits, checks the result, then moves the project
   * branch. Work that is already in answers `merged` again, with the merge
   * that brought it. */
  integrate(
    repo: ProjectRepo,
    builder: number,
    checks: ProjectChecks,
  ): Promise<IntegrationResult | EnvironmentFailure> {
    const project = quote(projectRef(repo));
    return attempt(async () => {
      const heads = await this.git(
        repo,
        "read branches",
        `main=$(git rev-parse --verify ${project})
head=$(git rev-parse --verify ${quote(builderRef(repo, builder))})
before=
if git merge-base --is-ancestor "$head" "$main"; then
  before=$main
  merge=$(${lastMerge(repo, builder)})
  if [ -n "$merge" ]; then
    main=$merge
    before=$(git rev-parse --verify "$merge^1")
    head=$(git rev-parse --verify "$merge^2")
  fi
fi
printf '%s\\n' "$main" "$head" "$before"`,
      );
      const [mainLine, headLine, before] = heads.stdout.split("\n");
      const main = oid(mainLine, "read branches");
      const head = oid(headLine, "read branches");
      if (before) {
        const from = oid(before, "read branches");
        return {
          outcome: "merged",
          head: main,
          foreignTests: await this.foreignTests(
            repo,
            builder,
            from,
            main,
            head,
          ),
        };
      }

      const merge = await this.git(
        repo,
        "merge",
        `git --attr-source=${main} merge-tree --write-tree --name-only --no-messages -z ${main} ${head}`,
        repo.repoDir,
        [0, 1],
      );
      const [treeLine, ...files] = merge.stdout.split("\0");
      const tree = oid(treeLine, "merge");
      if (merge.exitCode === 1) {
        return { outcome: "conflict", files: fileList(files) };
      }
      const commit = await this.git(
        repo,
        "commit merge",
        `git commit-tree ${tree} -p ${main} -p ${head} -m ${quote(mergeSubject(repo, builder))}`,
      );
      const merged = oid(commit.stdout.trim(), "commit merge");
      const foreignTests = await this.foreignTests(
        repo,
        builder,
        main,
        merged,
        head,
      );

      const [failure] = await this.check(repo, merged, checks, true);
      if (failure) return { outcome: "check_failed", ...failure };
      await this.git(
        repo,
        "move project branch",
        // A session may have checked it out: its files stay where they are.
        // The old value, or HEAD would leave a commit made meanwhile.
        `[ "$(git symbolic-ref -q HEAD || true)" != ${project} ] || git update-ref --no-deref HEAD ${main} ${main}
git update-ref -m ${quote(mergeSubject(repo, builder))} ${project} ${merged} ${main}`,
      );
      return { outcome: "merged", head: merged, foreignTests };
    });
  }

  /** Brings a clean builder with no work of its own to the project branch.
   * Otherwise nothing changes and the answer is its state. */
  async fastForward(
    repo: ProjectRepo,
    builder: number,
  ): Promise<
    { outcome: "updated"; head: string } | BuilderState | EnvironmentFailure
  > {
    const state = await this.builderState(repo, builder);
    if (state.outcome !== "no_commits") return state;
    return attempt(async () => {
      const step = "fast-forward";
      const { stdout } = await this.git(
        repo,
        step,
        `git merge --ff-only --quiet --no-stat --no-autostash --no-verify-signatures ${quote(projectRef(repo))} >&2
git rev-parse --verify HEAD`,
        this.worktree(repo, builder),
      );
      return { outcome: "updated" as const, head: oid(stdout.trim(), step) };
    });
  }

  /** Removes every worktree of the project, uncommitted work included.
   * Branches stay. */
  cleanUp(repo: ProjectRepo) {
    const root = quote(this.projectDir(repo));
    return attempt(async () => {
      await this.git(
        repo,
        "remove worktrees",
        `for dir in ${root}/*; do
  rm -rf -- "$dir"
  git worktree remove -f -f -- "$dir" 2>/dev/null || true
done
rm -rf -- ${root}
git worktree prune`,
      );
      return { outcome: "removed" as const };
    });
  }

  private projectDir(repo: ProjectRepo): string {
    return `${this.home}/.atelier/worktrees/${projectId(repo)}`;
  }

  private worktree(repo: ProjectRepo, name: number | "merge"): string {
    return `${this.projectDir(repo)}/${name}`;
  }

  /** Setup and checks on `commit`, in a new worktree removed afterwards. */
  private async check(
    repo: ProjectRepo,
    commit: string,
    checks: ProjectChecks,
    stopAtFirst: boolean,
  ): Promise<CheckFailure[]> {
    const worktree = this.worktree(repo, "merge");
    const dir = quote(worktree);
    try {
      await this.git(
        repo,
        "create merge worktree",
        `rm -rf -- ${dir}
git worktree add -f -f --detach -- ${dir} ${commit}`,
      );
      if (checks.setup) await this.setup(repo, worktree, checks.setup);
      const failures: CheckFailure[] = [];
      for (const command of checks.commands) {
        const { exitCode, output } = await this.command(
          repo,
          `check: ${command}`,
          worktree,
          command,
        );
        if (exitCode === 0) continue;
        // 137: killed, in practice by the kernel for lack of memory.
        if (exitCode === 137 || /No space left on device|ENOSPC/.test(output)) {
          throw new StepError(`check: ${command}`, output || "killed");
        }
        failures.push({ command, exitCode, output });
        if (stopAtFirst) break;
      }
      return failures;
    } finally {
      // Best effort: the next run starts by removing what is left.
      await this.git(
        repo,
        "remove merge worktree",
        `rm -rf -- ${dir}
git worktree remove -f -f -- ${dir}`,
      ).catch(() => {});
    }
  }

  /** Test files changed from `from` to `to` that a merge of another builder,
   * already seen by this one, had changed. */
  private async foreignTests(
    repo: ProjectRepo,
    builder: number,
    from: string,
    to: string,
    head: string,
  ): Promise<{ file: string; builder: number }[]> {
    const prefix = mergeSubject(repo, "");
    // Subjects start with `//`, which no path in a repository does.
    const { stdout } = await this.git(
      repo,
      "compare tests",
      `git diff-tree -r -z --name-only --no-renames --no-ext-diff --no-textconv ${from} ${to} -- ${TEST_FILES}
seen=$(git merge-base ${from} ${head})
git log --first-parent --diff-merges=first-parent --no-show-signature --no-color --no-renames --no-ext-diff --no-textconv -z --name-only --format=//%s -E --grep=${quote(`^${prefix}[0-9]+$`)} "$seen" -- ${TEST_FILES}`,
    );
    const changed = new Set<string>();
    const found = new Map<string, number>();
    let owner: number | undefined;
    for (const token of stdout.split("\0")) {
      const name = token.replace(/^\n/, "");
      if (name.startsWith("//")) {
        owner = Number(name.slice(2 + prefix.length));
      } else if (owner === undefined) {
        changed.add(name);
      } else if (name && owner !== builder && changed.has(name)) {
        if (!found.has(name)) found.set(name, owner);
      }
    }
    return [...found]
      .slice(0, MAX_FILES)
      .map(([file, owner]) => ({ file: fileName(file), builder: owner }));
  }

  private async setup(repo: ProjectRepo, cwd: string, command: string) {
    const { exitCode, output } = await this.command(
      repo,
      "setup",
      cwd,
      command,
    );
    if (exitCode !== 0) {
      throw new StepError("setup", `${output}\nexit ${exitCode}`);
    }
  }

  /** A command of the project, in its own shell so its syntax can't reach
   * ours. Only the end of its output leaves the sandbox. */
  private async command(
    repo: ProjectRepo,
    step: string,
    cwd: string,
    command: string,
  ): Promise<{ exitCode: number; output: string }> {
    const { exitCode, stdout } = await this.run(
      repo,
      step,
      cwd,
      `bash -c ${quote(command)} 2>&1 | tail -c ${OUTPUT_CHARS * 2}
exit "\${PIPESTATUS[0]}"`,
      COMMAND_TIMEOUT_MS,
    );
    return { exitCode, output: tail(stdout) };
  }

  private async git(
    repo: ProjectRepo,
    step: string,
    script: string,
    cwd = repo.repoDir,
    allowed = [0],
  ): Promise<{ exitCode: number; stdout: string }> {
    // 141: git stopped because `head` had enough.
    const result = await this.run(
      repo,
      step,
      cwd,
      `( ${SAFE_GIT}${script}
) | head -c ${GIT_OUTPUT_BYTES}
code=\${PIPESTATUS[0]}
[ "$code" != 141 ] || code=0
exit "$code"`,
      GIT_TIMEOUT_MS,
    );
    if (!allowed.includes(result.exitCode)) {
      throw new StepError(step, `${result.stderr}\nexit ${result.exitCode}`);
    }
    return result;
  }

  private async run(
    repo: ProjectRepo,
    step: string,
    cwd: string,
    command: string,
    timeoutMs: number,
  ) {
    const started = performance.now();
    const result = await this.exec(repo.sandboxId, {
      command,
      cwd,
      timeoutMs,
      user: "dev",
    }).catch((error: unknown) => {
      throw new StepError(step, String(error));
    });
    // The agent reports a timeout as exit 1, like any failure.
    if (result.exitCode !== 0 && performance.now() - started >= timeoutMs) {
      throw new StepError(
        step,
        `${result.stdout}\ntimed out after ${timeoutMs / 1000} s`,
      );
    }
    return result;
  }
}

/** It becomes a path that gets removed, so nothing else is accepted. */
function projectId(repo: ProjectRepo): string {
  if (!/^[A-Za-z0-9_-]+$/.test(repo.projectId)) {
    throw new Error("Invalid project id");
  }
  return repo.projectId;
}

/** The branches of a project: `main`, and one per builder number. */
export function branchName(projectId: string, name: number | "main"): string {
  return `atelier/${projectId}/${name}`;
}

function projectRef(repo: ProjectRepo): string {
  return `refs/heads/${branchName(projectId(repo), "main")}`;
}

function builderRef(repo: ProjectRepo, builder: number): string {
  if (!Number.isSafeInteger(builder) || builder < 1) {
    throw new Error("Invalid builder number");
  }
  return `refs/heads/${branchName(projectId(repo), builder)}`;
}

/** Also how a merge is found again in the history of the project branch. */
function mergeSubject(repo: ProjectRepo, builder: number | ""): string {
  return `Merge atelier/${projectId(repo)}/${builder}`;
}

/** The command that prints the last merge of a builder, or nothing. */
function lastMerge(repo: ProjectRepo, builder: number): string {
  const subject = quote(`^${mergeSubject(repo, builder)}$`);
  return `git log -1 --first-parent --merges --no-show-signature --no-color --format=%H -E --grep=${subject} ${quote(projectRef(repo))} --`;
}
