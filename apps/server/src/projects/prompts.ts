/** What code tells the sessions of a coordinated project. */
import type { RepoChecks } from "@atelier/spec";
import { wrapCoordinator } from "../sessions/index.ts";
import { clipStart } from "./coordinator/context.ts";
import { branchName, type CheckFailure, quote } from "./integration.ts";
import type { Project } from "./project.store.ts";

/** Together, what a person said after the brief. */
const WORDS_CHARS = 50_000;

const READ_ONLY =
  "You are exploring, not building: don't change or commit any file, and " +
  "report what you found.";

const list = (lines: string[]) => lines.map((l) => `- ${l}`).join("\n");

/** Another repo, whose project branch began at `base`. */
interface OtherRepo {
  /** Absent for the main one. */
  repo?: string;
  name: string;
  /** From a worktree of the project, or absolute when it isn't next to it. */
  dir: string;
  base: string;
}

/** For a session of a sandbox with several repos. */
export interface Place {
  /** Of the repo it works in. */
  name: string;
  /** The other ones it has to know of. */
  others: OtherRepo[];
}

/** The first session of a project, with what the person asked for. */
export function firstExplorePrompt(
  prompt: string,
  others: { name: string; dir: string }[] = [],
): string {
  return [
    "This is the first step of a larger project. The request:",
    prompt.trimEnd(),
    READ_ONLY,
    "Report what matters for planning this work: where it goes in the code, " +
      "what it touches, what is unclear, and the ways to do it. Also find the " +
      "exact shell commands that set up a fresh checkout of the repository " +
      "and those that check a change (types, lint, tests), and say which ones " +
      "you ran and whether they pass.",
    ...(others.length > 0
      ? [
          `Other repositories are next to this one:\n${list(others.map(({ name, dir }) => `${name} in ${dir}`))}`,
          "Say which of them the work has to change, if any, and find the " +
            "same commands for each of those.",
        ]
      : []),
  ].join("\n\n");
}

const BESIDE =
  "Another session is editing this checkout while you work: what you read " +
  "may change.";

export function explorePrompt(prompt: string, beside = false): string {
  return [
    wrapCoordinator(prompt.trimEnd()),
    READ_ONLY,
    ...(beside ? [BESIDE] : []),
  ].join("\n\n");
}

export function buildPrompt(
  project: Pick<Project, "id" | "brief">,
  builder: number,
  prompt: string,
  place?: Place,
  /** What the setups that failed before it starts said. */
  setupError?: string,
): string {
  const main = branchName(project.id, "main");
  return [
    wrapCoordinator(prompt.trimEnd()),
    `You work in your own git worktree, on the branch ${branchName(project.id, builder)}. ` +
      "Stay on it and commit all your work there before you end your turn: " +
      `it is then merged into ${main} and checked. ` +
      "Don't merge into other branches yourself. " +
      "Don't push or open a pull request unless the person asks for it.",
    ...(place
      ? [
          `This is the repository ${place.name}. Another one is only changed by a ` +
            "session of its own: if your work needs a change there, stop, end " +
            "your turn and say exactly what is needed, even when an answer " +
            "seems to allow you to make it. Don't ask the person to allow it.",
          "To read the others, with the work of the project merged so far, use " +
            "these copies. Each one is made again when work is merged there, and " +
            `your work is checked against other ones, so don't change them:\n${list(place.others.map(({ name, dir }) => `${name} in ${dir}${dir.startsWith("/") ? `, on its branch ${main}, which may not be checked out` : ""}`))}`,
        ]
      : []),
    ...(setupError
      ? [
          `A setup failed before you started, so something may be missing:\n\n${setupError}`,
          "If your work is to repair that in this repository, do. If not, and " +
            "you can't work without it, end your turn and say so.",
        ]
      : []),
    `The brief of the whole project:\n\n${project.brief}`,
  ].join("\n\n");
}

// Any session can write the git config, attributes, replaced commits and
// tags of these repositories, and hide a change with them.
const diffCommand = (base: string, branch: string, dir?: string) =>
  `git ${dir ? `-C ${quote(dir)} ` : ""}--no-replace-objects -c core.commitGraph=false diff --no-relative --no-ext-diff --no-textconv --ignore-submodules=none --text ${base} refs/heads/${branch}`;

/** Nothing the builders said: the reviewer has to look. */
export function reviewPrompt(
  project: Pick<Project, "id" | "brief">,
  base: string,
  checks: RepoChecks,
  /** The person's own that the brief may not hold. Oldest first. */
  words: string[],
  /** Commits of the project come before `base`, nobody knows from where. */
  more = false,
  place?: Place,
): string {
  const branch = branchName(project.id, "main");
  return [
    `Review the work on the branch ${branch}${place ? ` of the repository ${place.name}` : ""}. You are on a copy of it.${place ? " Change nothing in the other repositories: no checkout, no branch, no commit." : ""}`,
    `The brief it has to meet:\n\n${project.brief}`,
    ...(words.length > 0
      ? [
          "What the person said that the brief may not hold, oldest first. " +
            "It wins over the brief, so work it asks for was " +
            `asked for:\n\n${clipStart(list(words), WORDS_CHARS)}`,
        ]
      : []),
    `The whole change: ${diffCommand(base, branch)}`,
    ...(more
      ? [
          "The project began with a session whose own commits, if it made " +
            `any, end at ${base} and are not in that diff. They belong to the ` +
            "change too: find where they start with " +
            `GIT_GRAFT_FILE=/dev/null git --no-replace-objects log --format=medium ${base}, ` +
            "don't trust origin/* in this repository for it (and .git/shallow " +
            "can cut it short), and review them as well.",
        ]
      : []),
    ...(place && place.others.length > 0
      ? [
          "The project changed other repositories too. Each has a review of its " +
            "own: read these changes only to check that this one fits with " +
            `them, and that the brief is met by all of them together:\n${list(place.others.map(({ name, dir, base }) => `${name}: ${diffCommand(base, branch, dir)}`))}`,
        ]
      : []),
    ...(checks.commands.length > 0
      ? [`Its checks:\n${list(checks.commands)}`]
      : []),
    "Compare the change with what was asked: what is missing, wrong, or not asked " +
      "for. Look for bugs, security holes and tests that don't test. Report " +
      "each finding with its file and line and how sure you are, the worst " +
      "first, in 6,000 characters at most. Don't fix anything: your changes " +
      "are thrown away.",
  ].join("\n\n");
}

/** For the coordinator: `head` was the project branch, and isn't any more. */
export function takenOffMessage(projectId: string, head: string): string {
  return (
    `The project branch had commits that nobody measured, up to ${head}, and they were taken off it. ` +
    `If they were pushed, have an idle session push ${branchName(projectId, "main")} again as it is now, with --force-with-lease. ` +
    `Name ${head} in your summary: a person may have added it, and can get it back with that.`
  );
}

const TAKE_IN = (projectId: string) =>
  `Merge ${branchName(projectId, "main")} into your branch here`;

export function conflictMessage(projectId: string, files: string[]): string {
  return [
    `Your work conflicts with ${branchName(projectId, "main")} in:\n${list(files)}`,
    `${TAKE_IN(projectId)}, resolve the conflicts so that both sides keep ` +
      "working, commit, and end your turn. It is then merged again.",
  ].join("\n\n");
}

export function checkFailedMessage(
  projectId: string,
  { command, exitCode, output }: CheckFailure,
): string {
  return [
    `Merged with ${branchName(projectId, "main")}, your work fails this check ` +
      `(exit ${exitCode}):\n${command}`,
    `The end of its output:\n${output}`,
    `${TAKE_IN(projectId)}, fix it, commit, and end your turn. It is then ` +
      "checked again.",
  ].join("\n\n");
}

/** For the session of a quick task whose plan was approved. */
export function commitMessage(files: string[]): string {
  return (
    "A plan to go on with this work is approved, and it starts from what " +
    `you committed. These files aren't committed:\n${list(files)}\n\n` +
    "Commit what belongs to the task, and leave secrets out. Don't delete " +
    "anything: list what should stay out of git in .git/info/exclude, or end " +
    "your turn and say what it is. Don't push."
  );
}

export function uncommittedMessage(branch: string, why: string): string {
  return (
    `Your work can't be merged: ${why}. Commit what belongs to it on ${branch}, ` +
    "remove or ignore the rest, and end your turn. If there is nothing to " +
    "commit, say why."
  );
}
