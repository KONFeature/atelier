/** The inbox items about a whole project that has a coordinator, not about one
 * session. */
import type { ProjectChecks } from "@atelier/spec";
import type { InboxItem, InboxStore, NewItem } from "./inbox.store.ts";
import type { Project, ProjectEvent } from "./project.store.ts";
import { baselineOf, ofRepo, pullsOf, type Roster, reposOf } from "./roster.ts";

/** Answering it goes to the coordinator. */
export function projectItem(
  project: Pick<Project, "id" | "orgId" | "ownerId">,
  item: Pick<NewItem, "id" | "kind" | "dedupeKey" | "title" | "body"> &
    Partial<Pick<NewItem, "details">>,
): NewItem {
  return {
    orgId: project.orgId,
    ownerId: project.ownerId,
    projectId: project.id,
    taskId: null,
    questionId: null,
    details: {},
    ...item,
  };
}

/** The item with the outcome of the work; an answer is a `result` too. */
export const resultKey = (projectId: string) => `result:${projectId}`;

/** The item saying an approved plan can't start. */
export const adoptKey = (projectId: string) => `adopt:${projectId}`;

/** A project branch with merged work is gone. */
export const lostKey = (projectId: string) => `lost:${projectId}`;

/** The one thing the coordinator asks at a time. */
export function openReview(
  inbox: InboxStore,
  projectId: string,
): InboxItem | undefined {
  return inbox.open({ projectId }).find((item) => item.kind === "review");
}

/** The checks `finish` asked for can't run: one item per word from a person. */
export function brokenChecksId(projectId: string, person: number): string {
  return `itm_${projectId}_checks_${person}`;
}

/** A brief to approve carries the checks it puts in force; a question doesn't. */
export function isBrief(item: Pick<InboxItem, "details">): boolean {
  return item.details.proposedChecks !== undefined;
}

/** How the coordinator closed a run, for the end of an item. */
export function lastWords(run?: ProjectEvent): string[] {
  const said = run?.data.said;
  return typeof said === "string"
    ? [`The coordinator's last words:\n\n> ${said.replaceAll("\n", "\n> ")}`]
    : [];
}

export function commandList(commands: string[]): string {
  return commands
    .map((command) => `    ${command.replaceAll("\n", "\n    ")}`)
    .join("\n\n");
}

/** For the brief of a quick task: approving it makes the project forget them. */
export function pullNote(urls: string[]): string {
  return `**The agent opened a pull request of its own, which the mission won't follow once you approve:** ${urls.join(", ")}`;
}

export function briefItem(
  project: Pick<
    Project,
    | "id"
    | "orgId"
    | "ownerId"
    | "title"
    | "brief"
    | "repoUrl"
    | "mode"
    | "pullRequests"
  >,
  id: string,
  proposedChecks: ProjectChecks,
  roster: Roster,
): NewItem {
  const notes = reposOf(proposedChecks).flatMap((repo) => {
    const run = baselineOf(roster, proposedChecks, repo);
    const where = ofRepo(project, roster, proposedChecks, repo);
    return [
      ...(run?.error
        ? [
            `**Atelier could not run these checks${where} yet:**\n\n${commandList([run.error])}`,
          ]
        : []),
      ...(run && run.failing.length > 0
        ? [
            `**These checks${where} already fail before any work. Merges are not ` +
              `held to them:**\n\n${commandList(run.failing)}`,
          ]
        : []),
    ];
  });
  return projectItem(project, {
    id,
    kind: "review",
    dedupeKey: `review:${project.id}`,
    title: project.title,
    body: [
      project.brief,
      ...notes,
      ...(project.mode === "solo" && project.pullRequests
        ? [pullNote(pullsOf(project))]
        : []),
    ].join("\n\n"),
    details: {
      proposedChecks,
      ...(roster.approvedOnce && { replacesApproved: true }),
      ...(roster.sentBack && { afterComments: true as const }),
    },
  });
}
