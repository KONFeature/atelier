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
 * Runs before our git commands: no hooks, no replaced commits, and none of the
 * programs a git config can name. A custom merge driver becomes `false`, which
 * reports a conflict; an empty one would silently keep one side.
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
cfg core.sparseCheckout false
cfg gc.auto 0
cfg maintenance.auto false
cfg submodule.recurse false
export GIT_CONFIG_COUNT=$n GIT_NO_LAZY_FETCH=1 GIT_OPTIONAL_LOCKS=0 LC_ALL=C
export GIT_NO_REPLACE_OBJECTS=1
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

/** What work has to beat to be merged in a mission's round. */
export interface Gate {
  command: string;
  better: "lower" | "higher";
  best: number;
  /** Where the project branch has to be: `best` was measured there. */
  head: string;
}

export interface Measured {
  /** Absent when the command failed or printed no number. */
  value?: number;
  output: string;
}

export type IntegrationResult =
  | {
      outcome: "merged";
      head: string;
      /** With a gate: what the measure printed. */
      value?: number;
      /** Test files of other builders that this merge changed. */
      foreignTests: { file: string; builder: number }[];
    }
  | { outcome: "conflict"; files: string[] }
  | ({ outcome: "check_failed" } & CheckFailure)
  | ({ outcome: "not_better" } & Measured);

class StepError extends Error {
  constructor(
    readonly step: string,
    detail: string,
    readonly timedOut = false,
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

/** The last line, when it is one finite number and nothing else. */
export function readNumber(output: string): number | undefined {
  const line = output.trim().split("\n").at(-1)?.trim() ?? "";
  // A longer one may have lost its start.
  if (line.length > 100) return undefined;
  if (!/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(line)) return undefined;
  const value = Number(line);
  return Number.isFinite(value) ? value : undefined;
}

export function isBetter(
  better: Gate["better"],
  value: number,
  than: number,
): boolean {
  return better === "lower" ? value < than : value > than;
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
        `git update-ref --no-deref ${quote(projectRef(repo))} ${head}`,
      );
      return { outcome: "ready" as const, head };
    });
  }

  /** The builder's branch and worktree, made from the commit `from` or else
   * the project branch, with `setup` run in it. What is already there goes: no
   * agent starts before this answers `prepared`, so another session put it
   * there, or a crash. */
  prepareBuilder(
    repo: ProjectRepo,
    builder: number,
    setup?: string,
    from = projectRef(repo),
  ) {
    const ref = quote(builderRef(repo, builder));
    const worktree = this.worktree(repo, builder);
    const dir = quote(worktree);
    const branch = builderRef(repo, builder).slice("refs/heads/".length);
    return attempt(async () => {
      await this.git(
        repo,
        "create worktree",
        // Not through a branch that points at another one.
        `rm -rf -- ${dir}
git update-ref --no-deref ${ref} ${quote(from)}
git worktree add -f -f -- ${dir} ${quote(branch)}`,
      );
      if (setup) await this.setup(repo, worktree, setup);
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
      const { failures } = await this.check(repo, head, checks, false);
      return { outcome: "checked" as const, head, failures };
    });
  }

  /** The number a mission starts from: the project branch as it is. */
  measureProjectBranch(
    repo: ProjectRepo,
    command: string,
    setup?: string,
  ): Promise<
    ({ outcome: "measured"; head: string } & Measured) | EnvironmentFailure
  > {
    return attempt(async () => {
      const step = "read project branch";
      const { stdout } = await this.git(
        repo,
        step,
        `git rev-parse --verify ${quote(projectRef(repo))}`,
      );
      const head = oid(stdout.trim(), step);
      const checks = { ...(setup && { setup }), commands: [] };
      const { measured } = await this.check(repo, head, checks, true, command);
      return { outcome: "measured", head, output: "", ...measured };
    });
  }

  /** Puts the project branch back where `gate` measured it, if anyone moved
   * it since. A merge of `builder` that passed the gate just before a crash
   * stays, unless the builder went on: all of its work is then merged anew. */
  restore(repo: ProjectRepo, gate: Gate, builder?: number) {
    const project = quote(projectRef(repo));
    return attempt(async () => {
      const step = "restore project branch";
      const known = oid(gate.head, step);
      const { stdout } = await this.git(
        repo,
        step,
        `main=$(git rev-parse --verify ${project})
[ "$main" != ${known} ] || exit 0
printf '%s\\n' "$main"
${
  builder === undefined
    ? ""
    : `merge=$(${lastMerge(repo, builder)})
if [ "$merge" = "$main" ] && [ "$(git rev-parse "$merge^1")" = ${known} ] &&
  git merge-base --is-ancestor ${quote(builderRef(repo, builder))} "$main"; then
  ${measureOf('"$merge"')}
fi`
}`,
      );
      const [moved, value] = stdout.split("\n");
      const passed = readNumber(value ?? "");
      const isKept =
        passed !== undefined && isBetter(gate.better, passed, gate.best);
      const main = moved && !isKept ? oid(moved, step) : undefined;
      if (main) {
        await this.git(
          repo,
          step,
          `[ "$(git symbolic-ref -q HEAD || true)" != ${project} ] || git update-ref --no-deref HEAD ${main} ${main}
git update-ref --no-deref -m 'Back to the measured work' ${project} ${known} ${main}`,
        );
      }
      return {
        outcome: "restored" as const,
        /** Where it was, when that had to be taken off it. */
        moved: main,
      };
    });
  }

  /** Merges the builder's commits, checks the result, then moves the project
   * branch. Work that is already in answers `merged` again, with the merge
   * that brought it. With a `gate`, the branch only moves for a better
   * number. */
  integrate(
    repo: ProjectRepo,
    builder: number,
    checks: ProjectChecks,
    gate?: Gate,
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
printf '%s\\n' "$main" "$head" "$before"
${measureOf('"$main"')}`,
      );
      const [mainLine, headLine, before, was] = heads.stdout.split("\n");
      const main = oid(mainLine, "read branches");
      const head = oid(headLine, "read branches");
      if (before) {
        const from = oid(before, "read branches");
        const value = gate && readNumber(was ?? "");
        return {
          outcome: "merged",
          head: main,
          ...(value !== undefined && { value }),
          foreignTests: await this.foreignTests(
            repo,
            builder,
            from,
            main,
            head,
          ),
        };
      }

      // Moved since `restore`: what came with it isn't this builder's.
      if (gate && main !== gate.head) {
        throw new StepError(
          "read branches",
          "the project branch has commits that nobody measured",
        );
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
      const commitMerge = async (value?: number) => {
        const commit = await this.git(
          repo,
          "commit merge",
          `git commit-tree ${tree} -p ${main} -p ${head} -m ${quote(mergeSubject(repo, builder))}${value === undefined ? "" : ` -m '${MEASURE}: ${value}'`}`,
        );
        return oid(commit.stdout.trim(), "commit merge");
      };
      let merged = await commitMerge();
      const foreignTests = await this.foreignTests(
        repo,
        builder,
        main,
        merged,
        head,
      );

      const {
        failures: [failure],
        measured,
      } = await this.check(repo, merged, checks, true, gate?.command);
      const value = measured?.value;
      // A round is lost for what its work broke, not for an outage.
      if (gate && (failure || value === undefined)) {
        await this.assertWorks(repo, main, checks, gate, failure?.command);
      }
      if (failure) return { outcome: "check_failed", ...failure };
      if (gate) {
        if (value === undefined || !isBetter(gate.better, value, gate.best)) {
          return { outcome: "not_better", output: "", ...measured };
        }
        // The number moves with the branch, so a crash can't part them.
        merged = await commitMerge(value);
      }
      await this.git(
        repo,
        "move project branch",
        // A session may have checked it out: its files stay where they are.
        // The old value, or HEAD would leave a commit made meanwhile.
        `[ "$(git symbolic-ref -q HEAD || true)" != ${project} ] || git update-ref --no-deref HEAD ${main} ${main}
git update-ref --no-deref -m ${quote(mergeSubject(repo, builder))} ${project} ${merged} ${main}`,
      );
      return {
        outcome: "merged",
        head: merged,
        ...(value !== undefined && { value }),
        foreignTests,
      };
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

  /** Removes the worktrees of these builders, uncommitted work included.
   * Branches stay. */
  removeWorktrees(repo: ProjectRepo, builders: number[]) {
    const dirs = builders.map((n) => quote(this.worktree(repo, n))).join(" ");
    return attempt(async () => {
      await this.git(
        repo,
        "remove worktrees",
        `for dir in ${dirs}; do
  rm -rf -- "$dir"
  git worktree remove -f -f -- "$dir" 2>/dev/null || true
done`,
      );
      return { outcome: "removed" as const };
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

  /** Throws when this check, or else the measure of `gate`, fails on `commit`,
   * the project branch, as well. */
  private async assertWorks(
    repo: ProjectRepo,
    commit: string,
    checks: ProjectChecks,
    gate: Gate,
    check?: string,
  ): Promise<void> {
    // A check may need what the ones before it made.
    const upTo = check === undefined ? 0 : checks.commands.indexOf(check) + 1;
    const { failures, measured } = await this.check(
      repo,
      commit,
      { ...checks, commands: checks.commands.slice(0, upTo) },
      true,
      check === undefined ? gate.command : undefined,
      true,
    );
    const [failure] = failures;
    if (!failure && (!measured || measured.value !== undefined)) return;
    throw new StepError(
      check === undefined ? `measure: ${gate.command}` : `check: ${check}`,
      `${(failure ?? measured)?.output}\nIt fails on the project branch too, without this work`,
    );
  }

  /** Setup and checks on `commit`, in a new worktree removed afterwards; then
   * `measure`, when nothing failed. */
  private async check(
    repo: ProjectRepo,
    commit: string,
    checks: ProjectChecks,
    stopAtFirst: boolean,
    measure?: string,
    /** In a round, which goes on alone: work that hangs is no better. */
    hangingFails = measure !== undefined,
  ): Promise<{ failures: CheckFailure[]; measured?: Measured }> {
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
      const run = async (step: string, command: string) => {
        const result = await this.command(repo, step, worktree, command).catch(
          (err: unknown) => {
            if (hangingFails && err instanceof StepError && err.timedOut)
              return { exitCode: 124, output: err.message };
            throw err;
          },
        );
        const { exitCode, output } = result;
        if (exitCode === 0) return result;
        // 137: killed, in practice by the kernel for lack of memory.
        if (exitCode === 137 || /No space left on device|ENOSPC/.test(output)) {
          throw new StepError(step, output || "killed");
        }
        return result;
      };
      const failures: CheckFailure[] = [];
      for (const command of checks.commands) {
        const { exitCode, output } = await run(`check: ${command}`, command);
        if (exitCode === 0) continue;
        failures.push({ command, exitCode, output });
        if (stopAtFirst) break;
      }
      if (measure === undefined || failures.length > 0) return { failures };
      const { exitCode, output } = await run(`measure: ${measure}`, measure);
      const value = exitCode === 0 ? readNumber(output) : undefined;
      return {
        failures,
        measured: { ...(value !== undefined && { value }), output },
      };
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
        true,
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

const MEASURE = "Measure";

/** The command that prints the number a merge was kept for, or nothing. */
function measureOf(commit: string): string {
  return `git log -1 --no-show-signature --no-color --format='%(trailers:key=${MEASURE},valueonly)' ${commit} --`;
}

/** The command that prints the last merge of a builder, or nothing. */
function lastMerge(repo: ProjectRepo, builder: number): string {
  const subject = quote(`^${mergeSubject(repo, builder)}$`);
  return `git log -1 --first-parent --merges --no-show-signature --no-color --format=%H -E --grep=${subject} ${quote(projectRef(repo))} --`;
}
