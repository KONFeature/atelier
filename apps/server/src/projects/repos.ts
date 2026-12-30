/** The other repos of a project: which ones there are, and what may be put in
 * force for them, whoever asks. */
import { type ProjectChecks, repoKey, repoShortName } from "@atelier/spec";
import { ConflictError, ValidationError } from "../shared/errors.ts";
import type { Project } from "./project.store.ts";
import { type Roster, repoName } from "./roster.ts";

// U+FE0F makes ordinary emoji; U+2800 and U+FFFC are blanks that count as
// symbols.
export const HIDDEN =
  /(?!\n|\t|(?<=\p{Emoji})\uFE0F)[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2028\u2029\u2800\uFFFC]/gu;

/** A person approves what they see: nothing in it may be invisible. */
export function assertVisible(name: string, text = ""): void {
  const hidden = text.match(HIDDEN)?.[0]?.codePointAt(0);
  if (hidden === undefined) return;
  const code = hidden.toString(16).toUpperCase().padStart(4, "0");
  throw new ValidationError(
    `The ${name} has an invisible character, U+${code}: write it with visible characters only`,
  );
}

/** The URL of the checkout that `name`, a URL or `owner/name`, stands for;
 * undefined for the main repo. Throws for a repo the sandbox doesn't hold, or a
 * name that fits two. */
export function findRepo(
  project: Pick<Project, "repoUrl">,
  roster: Roster,
  name: string,
): string | undefined {
  const main = project.repoUrl ?? "";
  const urls = [main, ...roster.checkouts.map((c) => c.url)];
  const short = (url: string) => repoShortName(url).toLowerCase();
  const exact = urls.find((u) => repoKey(u) === repoKey(name));
  const fits = urls.filter((u) => short(u) === name.trim().toLowerCase());
  if (!exact && fits.length > 1) {
    throw new ValidationError(
      `${name.trim()} fits several repos, give the URL: ${fits.join(" or ")}`,
    );
  }
  const url = exact ?? fits[0];
  if (url === undefined) {
    throw new ValidationError(
      `The sandbox has no repo ${name.slice(0, 200)}. It has: ${urls.map((u) => repoName(project, roster, u)).join(", ")}`,
    );
  }
  return url === main ? undefined : url;
}

/** `checks` as they are stored: each other repo by the URL of its checkout.
 * Throws when they can't be in force. */
export function resolveChecks(
  project: Pick<Project, "repoUrl">,
  roster: Roster,
  { setup, commands, others }: ProjectChecks,
): ProjectChecks {
  const resolved = others?.map((other) => {
    assertVisible("name of a repo", other.repo);
    assertVisible(`setup command of ${other.repo}`, other.setup);
    for (const command of other.commands) {
      assertVisible(`check "${command}"`, command);
    }
    const repo = findRepo(project, roster, other.repo);
    if (!repo) {
      throw new ValidationError(
        `${other.repo} is the main repo: its commands go beside "others", not in it`,
      );
    }
    return {
      repo,
      ...(other.setup && { setup: other.setup }),
      commands: other.commands,
    };
  });
  const repos = new Set(resolved?.map((other) => other.repo));
  if (repos.size < (resolved?.length ?? 0)) {
    throw new ValidationError("The same repo is there twice");
  }
  const dropped = roster.sessions.find(
    (s) => s.role !== "explore" && s.repo && !repos.has(s.repo),
  )?.repo;
  if (dropped) {
    throw new ConflictError(
      `${repoName(project, roster, dropped)} can't be left out: a session was started to change or review it`,
    );
  }
  return {
    ...(setup && { setup }),
    commands,
    ...(resolved && { others: resolved }),
  };
}
