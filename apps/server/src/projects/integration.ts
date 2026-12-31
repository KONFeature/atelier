/**
 * Builder worktrees of a coordinated project, and the merge of their work into
 * the project branch. Everything runs in the sandbox, which the agent
 * controls: a result is information, never a permission.
 *
 * The merge is computed without a worktree (`git merge-tree`), so none is ever
 * half merged. Every step can be repeated after a crash.
 */
import { posix } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { RepoChecks } from "@atelier/spec";
import { VM } from "../config/constants.ts";
import { createChildLogger } from "../shared/lib/logger.ts";

const log = createChildLogger("integration");

const GIT_TIMEOUT_MS = 120_000;
const COMMAND_TIMEOUT_MS = 600_000;
const GIT_OUTPUT_BYTES = 256 * 1024;
const OUTPUT_CHARS = 4_000;
const MAX_FILES = 50;
const FILE_NAME_CHARS = 200;
const OID = /^[0-9a-f]{40,64}$/;
const HASH_TIMEOUT_MS = 30_000;

/**
 * One hash of what a folder holds: in git the commit, the diff and the
 * untracked files; elsewhere path, size and time of each file. Where hashing
 * contents is too much (past 10,000 files or 200 MB, a repository inside, a
 * folder git can't read) path, size and time stand in.
 */
const HASH_WORK = `set -o pipefail
set +e
# GNU first; BSD for the tests.
if stat -c %s . >/dev/null 2>&1; then opt=-c fmt='%s %.Y %n'; else opt=-f fmt='%z %Fm %N'; fi
# A file that is gone is left out.
stamp() { xargs -0 -r stat "$opt" "$fmt" -- 2>/dev/null || true; }
files() {
  { find . \\( -type d \\( -name '.?*' -o -name node_modules \\) -prune \\) -o -type f -print0 2>/dev/null || true; } |
    stamp | LC_ALL=C sort
}
others() { git ls-files -z --others --exclude-standard; }
# Repositories inside this one: untracked clones and submodules.
nested() {
  others | tr '\\0' '\\n' | awk '/\\/$/'
  git ls-files -s -z | tr '\\0' '\\n' | awk -F'\\t' '/^160000 /{ print $2 }'
}
inner() (
  from=$(pwd -P)
  cd "./$1" 2>/dev/null || exit 0
  # Through links it may never end.
  [ "$(pwd -P)" = "$from/\${1%/}" ] || exit 0
  echo "$1"
  if [ -e .git ] && [ -z "$(git rev-parse --show-cdup 2>&1)" ]; then
    git rev-parse -q --verify HEAD || true
    git ls-files -z --cached --others --exclude-standard | stamp
    nested | while IFS= read -r dir; do inner "$dir"; done
  else files; fi
)
in_git() {
  cd "$(git rev-parse --show-toplevel)"
  base=$(git rev-parse -q --verify HEAD || git hash-object -t tree /dev/null)
  big=$(others | stamp | awk '{ n++; s += $1 } END { if (n > 10000 || s > 200000000) print 1 }')
  each() { others | xargs -0 -r sh -c "$1" sh; }
  {
    echo "$base"
    git diff --no-ext-diff --no-textconv --full-index --submodule=short --ignore-submodules=dirty "$base"
    if [ "$linked" ]; then git worktree list --porcelain | awk '/^HEAD /' | sort; fi
    others
    nested | while IFS= read -r dir; do inner "$dir"; done
    if [ "$big" ]; then others | stamp; else
      # A link counts by its target's path: what it points at may never end.
      each 'for f; do if [ -L "$f" ]; then readlink "$f"; fi; done'
      each 'for f; do if [ -f "$f" ] && ! [ -L "$f" ]; then printf "%s\\000" "$f"; fi; done' |
        xargs -0 -r git hash-object --no-filters --
    fi
  } | git hash-object --stdin
}
if [ "$(git rev-parse --is-inside-work-tree 2>/dev/null)" = true ]; then
  hash=$(set -e; in_git)
  if [ $? = 0 ]; then echo "$hash"; exit; fi
fi
files | git hash-object --stdin`;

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
cfg core.commitGraph false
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
  /** Absolute path of the root of this repo's main checkout. */
  repoDir: string;
  /** With `beside`: what the others call it, unless that name is taken. */
  folder?: string;
  /** The other repos, when the sandbox holds several. */
  beside?: Neighbour[];
}

/** A repo that stands next to every worktree, for relative paths to it. */
export interface Neighbour {
  /** Absent for the main one. */
  repo?: string;
  /** For messages. */
  name: string;
  /** Its main checkout. */
  repoDir: string;
  folder: string;
  /** The last commit of its project branch that the server knows. */
  at: string;
  /** Stand where its project branch is now instead, if it is there. */
  isLive?: true;
  setup?: string;
  /** Without it nothing can be told; any other one may be left out. */
  isRequired: boolean;
}

/** Where another repo stood during checks. */
export interface Standing {
  /** Absent for the main one. */
  repo?: string;
  head: string;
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
  | { outcome: "no_commits"; head: string }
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

export interface Merged {
  outcome: "merged";
  head: string;
  /** With a gate: what the measure printed. */
  value?: number;
  /** Test files of other builders that this merge changed. */
  foreignTests: { file: string; builder: number }[];
  /** Where the project branch was. */
  onto: string;
  /** With several repos. */
  beside?: Standing[];
}

export type IntegrationResult =
  | Merged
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

export function quote(arg: string): string {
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

/** `output`, after what the setups of other repos said when they failed. */
function withBroken(broken: string[], output: string): string {
  if (broken.length === 0) return output;
  const half = OUTPUT_CHARS / 2 - 1;
  return `${broken.join("\n\n").slice(-half)}\n\n${output.slice(-half)}`;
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

  /** Where the project branch is; `lost` when it isn't there. */
  readProjectBranch(repo: ProjectRepo) {
    return attempt(async () => {
      const step = "read project branch";
      const { stdout, exitCode } = await this.git(
        repo,
        step,
        `cd ${quote(repo.repoDir)} 2>/dev/null || exit 3
git rev-parse --verify --quiet ${quote(`${projectRef(repo)}^{commit}`)} || exit 3`,
        // The checkout may be gone.
        this.home,
        [0, 3],
      );
      return exitCode === 3
        ? { outcome: "lost" as const }
        : { outcome: "ready" as const, head: oid(stdout.trim(), step) };
    });
  }

  /** Points the project branch at `head`, whatever an agent put at that name
   * before. The checkout keeps its commit and its files. */
  forceProjectBranch(repo: ProjectRepo, head: string) {
    const ref = quote(projectRef(repo));
    return attempt(async () => {
      const step = "open project branch";
      await this.git(
        repo,
        step,
        `if [ "$(git symbolic-ref -q HEAD || true)" = ${ref} ]; then
  git update-ref --no-deref HEAD HEAD || true
fi
git update-ref --no-deref ${ref} ${oid(head, step)}`,
      );
      return { outcome: "ready" as const };
    });
  }

  /** Where the main checkout is: its commit, its branch if it is on one, and
   * whether something isn't committed. */
  checkoutHead(repo: ProjectRepo) {
    return attempt(async () => {
      const step = "read checkout";
      const { stdout } = await this.git(
        repo,
        step,
        `git rev-parse --verify 'HEAD^{commit}'
git symbolic-ref -q HEAD || echo
git status --porcelain=v1 --untracked-files=normal | head -n 1`,
      );
      const [head, ref, change] = stdout.split("\n");
      const branch = ref?.replace("refs/heads/", "");
      return {
        outcome: "ready" as const,
        head: oid(head, step),
        ...(branch && { branch }),
        ...(change && { dirty: true }),
      };
    });
  }

  /** Changes when what the folder holds does, and with `linked` when a commit
   * is made in another worktree of its repository. */
  workHash(repo: ProjectRepo, linked = false) {
    return attempt(async () => {
      const step = "hash work";
      const { exitCode, stdout, stderr } = await this.run(
        repo,
        step,
        this.home,
        // A folder that is gone holds nothing, the same at every turn.
        `( cd ${quote(repo.repoDir)} 2>/dev/null || { echo gone | git hash-object --stdin; exit; }
${SAFE_GIT}linked=${linked ? 1 : ""}
${HASH_WORK}\n)`,
        HASH_TIMEOUT_MS,
      );
      if (exitCode !== 0) {
        throw new StepError(step, `${stderr}\nexit ${exitCode}`);
      }
      return { outcome: "ready" as const, hash: oid(stdout.trim(), step) };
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
   * there, or a crash. With several repos a failed setup doesn't stop it: the
   * work may be what repairs that. */
  prepareBuilder(
    repo: ProjectRepo,
    builder: number,
    setup?: string,
    from = projectRef(repo),
  ) {
    const ref = quote(builderRef(repo, builder));
    const worktree = this.worktree(repo, builder);
    const branch = builderRef(repo, builder).slice("refs/heads/".length);
    return attempt(async () => {
      await this.addWorktree(repo, "create worktree", worktree, quote(branch), {
        // Not through a branch that points at another one.
        first: `git update-ref --no-deref ${ref} ${quote(from)}`,
      });
      const { broken } = await this.placeBeside(
        repo,
        this.projectDir(repo),
        true,
      );
      const error =
        setup && (await this.setupError(repo, "setup", worktree, setup));
      if (error && !repo.beside) throw new StepError("setup", error);
      if (error) broken.push(error);
      return {
        outcome: "prepared" as const,
        branch,
        worktree,
        ...(broken.length > 0 && { setupError: broken.join("\n\n") }),
      };
    });
  }

  /** Brings the copies next to the builders to the last work merged. */
  refreshCopies(repo: ProjectRepo) {
    return attempt(async () => {
      await this.placeBeside(repo, this.projectDir(repo), true);
      return { outcome: "refreshed" as const };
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
printf '%s\\0' "$at" "$head" "$ahead"
git status --porcelain=v1 -z --no-renames --untracked-files=normal`,
        this.worktree(repo, builder),
      );
      const [at, head, ahead, ...changes] = stdout.split("\0");
      if (at !== ref) return { outcome: "wrong_branch" };
      if (changes.some(Boolean)) {
        const files = fileList(changes.map((line) => line.slice(3)));
        return { outcome: "dirty", files };
      }
      const commits = Number(ahead);
      return commits > 0
        ? { outcome: "ready", head: oid(head, step), commits }
        : { outcome: "no_commits", head: oid(head, step) };
    });
  }

  /** Runs every check on the project branch as it is, to know which ones
   * already fail before any builder is blamed. */
  checkProjectBranch(repo: ProjectRepo, checks: RepoChecks, at?: string) {
    return attempt(async () => {
      const step = "read project branch";
      const { stdout } = await this.git(
        repo,
        step,
        `git rev-parse --verify ${quote(at ? `${at}^{commit}` : projectRef(repo))}`,
      );
      const head = oid(stdout.trim(), step);
      const { failures, beside } = await this.check(repo, head, checks, false);
      return {
        outcome: "checked" as const,
        head,
        failures,
        ...(repo.beside && { beside }),
      };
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

  /** Whether the project branch holds `commit`. */
  holds(repo: ProjectRepo, commit: string) {
    return attempt(async () => {
      const step = "read project branch";
      const ref = quote(projectRef(repo));
      const { exitCode } = await this.git(
        repo,
        step,
        // 2: there is no such branch. Else it can't be read.
        `git show-ref --exists ${ref} || { [ $? != 2 ] || exit 1; exit 2; }
git merge-base --is-ancestor ${oid(commit, step)} ${ref}`,
        repo.repoDir,
        [0, 1],
      );
      return {
        outcome: exitCode === 0 ? ("held" as const) : ("absent" as const),
      };
    });
  }

  /** Puts the project branch back where `gate` measured it, if anyone moved
   * it since. A merge at `keep` stays: the caller knows it passed the gate. */
  restore(repo: ProjectRepo, gate: Gate, keep = gate.head) {
    const project = quote(projectRef(repo));
    return attempt(async () => {
      const step = "restore project branch";
      const known = oid(gate.head, step);
      const { stdout } = await this.git(
        repo,
        step,
        `main=$(git rev-parse --verify ${project})
[ "$main" = ${known} ] || [ "$main" = ${oid(keep, step)} ] || echo "$main"`,
      );
      const main = stdout ? oid(stdout.trim(), step) : undefined;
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
   * branch. With a `gate`, it only moves for a better number. `beforeMove`
   * hears of the merge first: when it throws, the branch stays. */
  integrate(
    repo: ProjectRepo,
    builder: number,
    checks: RepoChecks,
    gate?: Gate,
    beforeMove?: (merged: Merged) => void,
  ): Promise<IntegrationResult | EnvironmentFailure> {
    const project = quote(projectRef(repo));
    return attempt(async () => {
      const heads = await this.git(
        repo,
        "read branches",
        `git rev-parse --verify ${project}
git rev-parse --verify ${quote(builderRef(repo, builder))}`,
      );
      const [mainLine, headLine] = heads.stdout.split("\n");
      const main = oid(mainLine, "read branches");
      const head = oid(headLine, "read branches");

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

      const {
        failures: [failure],
        measured,
        beside,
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
      }
      const result: Merged = {
        outcome: "merged",
        head: merged,
        onto: main,
        ...(value !== undefined && { value }),
        foreignTests,
        ...(repo.beside && { beside }),
      };
      beforeMove?.(result);
      await this.git(
        repo,
        "move project branch",
        // A session may have checked it out: its files stay where they are.
        // The old value, or HEAD would leave a commit made meanwhile.
        `[ "$(git symbolic-ref -q HEAD || true)" != ${project} ] || git update-ref --no-deref HEAD ${main} ${main}
git update-ref --no-deref -m ${quote(mergeSubject(repo, builder))} ${project} ${merged} ${main}`,
      );
      return result;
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

  /** Makes the worktree `dir` at `commit`, a word of shell, in the place of
   * what is there. The files come with a second call, from inside: only there
   * does git say which filters its config sets for that worktree. */
  private async addWorktree(
    repo: ProjectRepo,
    step: string,
    dir: string,
    commit: string,
    { first = "", detach = false } = {},
  ): Promise<string> {
    await this.git(
      repo,
      step,
      // Without the parent folder, git doesn't see that it knew this one.
      `${first}
rm -rf -- ${quote(dir)}
mkdir -p -- ${quote(posix.dirname(dir))}
git worktree add -f -f --no-checkout ${detach ? "--detach " : ""}-- ${quote(dir)} ${commit}`,
    );
    const { stdout } = await this.git(
      repo,
      step,
      `git reset --hard --quiet --no-recurse-submodules >&2
git rev-parse HEAD`,
      dir,
    );
    return oid(stdout.trim(), step);
  }

  /** Puts copies of the repos of `beside` in `root`, with their setup run.
   * With `keep`, one made before for the same commit and setup is left alone,
   * a failed setup included. `broken`: the setups that failed. */
  private async placeBeside(repo: ProjectRepo, root: string, keep = false) {
    const beside: Standing[] = [];
    const broken: string[] = [];
    const copies = (repo.beside ?? []).map((next) => ({
      ...next,
      own: { ...repo, repoDir: next.repoDir },
      step: `put ${next.name} next to the worktree`,
      dir: `${root}/${next.folder}`,
      // What its setup said when it failed comes after it.
      mark: `${next.at} ${JSON.stringify(next.setup ?? "")}\n`,
    }));
    if (copies.length === 0) return { beside, broken };
    const markIn = (dir: string) =>
      `"$(git -C ${quote(dir)} rev-parse --absolute-git-dir)/atelier-copy"`;
    const marks = keep
      ? await this.git(
          repo,
          "read copies",
          copies
            .map(
              ({ dir }) =>
                `cat ${markIn(dir)} 2>/dev/null || true; printf '\\0'`,
            )
            .join("\n"),
        )
      : undefined;
    const kept = marks?.stdout.split("\0") ?? [];
    const placed: typeof copies = [];
    for (const [i, copy] of copies.entries()) {
      if (kept[i]?.startsWith(copy.mark)) {
        const error = tail(kept[i].slice(copy.mark.length));
        if (error) broken.push(error);
        continue;
      }
      const { own, step, dir, at, isLive } = copy;
      const ref = quote(`${projectRef(repo)}^{commit}`);
      const commit = isLive
        ? `"$(git rev-parse --verify --quiet ${ref} || echo ${quote(at)})"`
        : quote(at);
      try {
        const head = await this.addWorktree(own, step, dir, commit, {
          detach: true,
        });
        beside.push({ ...(copy.repo && { repo: copy.repo }), head });
        placed.push(copy);
      } catch (error) {
        if (copy.isRequired || !(error instanceof StepError)) throw error;
        const { projectId } = repo;
        log.warn({ projectId, step, error: error.message }, "Repo left out");
      }
    }
    // Once all are there: a setup may reach for another repo.
    for (const { own, step, name, dir, setup, mark } of placed) {
      const said =
        setup && (await this.setupError(own, `setup of ${name}`, dir, setup));
      const error = said ? `${said} (setup of ${name})` : "";
      if (error) broken.push(error);
      if (keep) {
        const text = quote(mark + error);
        await this.git(own, step, `printf %s ${text} > ${markIn(dir)}`);
      }
    }
    return { beside, broken };
  }

  /** Throws when this check, or else the measure of `gate`, fails on `commit`,
   * the project branch, as well. */
  private async assertWorks(
    repo: ProjectRepo,
    commit: string,
    checks: RepoChecks,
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
    checks: RepoChecks,
    stopAtFirst: boolean,
    measure?: string,
    /** In a round, which goes on alone: work that hangs is no better. */
    hangingFails = measure !== undefined,
  ): Promise<{
    failures: CheckFailure[];
    measured?: Measured;
    beside: Standing[];
  }> {
    // With several repos, a folder that holds this one and copies of the rest.
    const root = this.worktree(repo, "merge");
    const worktree = repo.beside ? `${root}/${repo.folder ?? "merge"}` : root;
    try {
      await this.addWorktree(repo, "create merge worktree", worktree, commit, {
        first: `rm -rf -- ${quote(root)}`,
        detach: true,
      });
      const { beside, broken } = await this.placeBeside(repo, root);
      const error =
        checks.setup &&
        (await this.setupError(repo, "setup", worktree, checks.setup));
      if (error) throw new StepError("setup", withBroken(broken, error));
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
        // Nobody knows whose fault it is.
        if (broken.length > 0) {
          throw new StepError(step, withBroken(broken, output));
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
      if (measure === undefined || failures.length > 0) {
        return { failures, beside };
      }
      const { exitCode, output } = await run(`measure: ${measure}`, measure);
      const value = exitCode === 0 ? readNumber(output) : undefined;
      return {
        failures,
        measured: { ...(value !== undefined && { value }), output },
        beside,
      };
    } finally {
      const made = (repo.beside ?? []).map(
        ({ repoDir, folder }) => [repoDir, `${root}/${folder}`] as const,
      );
      // Best effort: the next run starts by removing what is left. The parent
      // folder goes last: git finds no worktree in one that is missing.
      await this.git(
        repo,
        "remove merge worktree",
        `${[[repo.repoDir, worktree] as const, ...made]
          .map(
            ([from, dir]) =>
              `rm -rf -- ${quote(dir)}
git -C ${quote(from)} worktree remove -f -f -- ${quote(dir)} || true`,
          )
          .join("\n")}
rm -rf -- ${quote(root)}`,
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

  /** What a setup said when it failed or took too long. Throws when it could
   * not run. */
  private async setupError(
    repo: ProjectRepo,
    step: string,
    cwd: string,
    command: string,
  ): Promise<string | undefined> {
    try {
      const { exitCode, output } = await this.command(repo, step, cwd, command);
      return exitCode === 0 ? undefined : `${output}\nexit ${exitCode}`;
    } catch (error) {
      if (error instanceof StepError && error.timedOut) return error.message;
      throw error;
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

/** Also how `foreignTests` tells whose merge it was. Anyone can write it. */
function mergeSubject(repo: ProjectRepo, builder: number | ""): string {
  return `Merge atelier/${projectId(repo)}/${builder}`;
}
