import type { ProjectSummary } from "@atelier/spec";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ChevronRight } from "lucide-react";
import { useState } from "react";
import { currentUserQuery } from "@/api/queries/auth";
import { projectsListQuery, type Scope } from "@/api/queries/projects";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { formatRelativeTime } from "@/lib/formatters";
import { costLabel } from "@/lib/inbox";
import {
  isFinished,
  isNoteNew,
  isWorking,
  noteSummary,
  projectBadge,
  repoLabel,
} from "@/lib/projects";
import { cn } from "@/lib/utils";

function ProjectRow({
  project,
  showOwner,
}: {
  project: ProjectSummary;
  showOwner: boolean;
}) {
  const { data: user } = useQuery(currentUserQuery());
  const status = projectBadge(project, user?.id);
  const who = [
    showOwner ? project.ownerName : undefined,
    project.repoUrl ? repoLabel(project.repoUrl) : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
  const rest = [
    costLabel(project.costUsd),
    formatRelativeTime(project.updatedAt),
  ]
    .filter(Boolean)
    .join(" · ");
  const others = project.otherRepos;
  const note = project.lastNote;
  return (
    <Link
      to="/projects/$projectId"
      params={{ projectId: project.id }}
      className="flex min-h-14 items-center gap-3 px-3 py-2.5 transition-colors hover:bg-muted/50 focus-visible:bg-muted/50 focus-visible:outline-hidden sm:px-4"
    >
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium">
          {project.title}
        </span>
        <span
          className={cn(
            "block text-xs text-muted-foreground",
            project.error ? "truncate" : "[overflow-wrap:anywhere]",
          )}
        >
          {project.error ?? (
            <>
              {who}
              {others ? (
                <>
                  <span aria-hidden="true"> +{others}</span>
                  <span className="sr-only">
                    {" "}
                    and {others} other{" "}
                    {others === 1 ? "repository" : "repositories"}
                  </span>
                </>
              ) : null}
              {who ? " · " : null}
              {rest}
            </>
          )}
        </span>
        {note && !project.error ? (
          <span className="mt-0.5 flex items-center gap-1.5 text-xs">
            {isNoteNew(project.id, note.seq) ? (
              <span className="size-1.5 shrink-0 rounded-full bg-info">
                <span className="sr-only">New: </span>
              </span>
            ) : null}
            <span className="truncate">{noteSummary(note)}</span>
          </span>
        ) : null}
      </span>
      <Badge
        variant={status.variant}
        className={cn(
          "shrink-0",
          isWorking(project.status) && "motion-safe:animate-calm-pulse",
        )}
      >
        {status.label}
      </Badge>
      <ChevronRight className="hidden size-4 shrink-0 text-muted-foreground sm:block" />
    </Link>
  );
}

function Rows({
  projects,
  scope,
}: {
  projects: ProjectSummary[];
  scope: Scope;
}) {
  return (
    <div className="divide-y overflow-hidden rounded-lg border bg-card">
      {projects.map((project) => (
        <ProjectRow
          key={project.id}
          project={project}
          showOwner={scope === "org"}
        />
      ))}
    </div>
  );
}

export function ProjectsSection({ scope }: { scope: Scope }) {
  const { data: projects, error } = useQuery(projectsListQuery(scope));
  const [finishedOpen, setFinishedOpen] = useState(false);
  const active = projects?.filter((p) => !isFinished(p.status)) ?? [];
  const finished = projects?.filter((p) => isFinished(p.status)) ?? [];

  return (
    <section className="space-y-3" aria-labelledby="projects-heading">
      <h2 id="projects-heading" className="text-lg font-semibold">
        {scope === "mine" ? "Active missions" : "Active team missions"}
      </h2>
      {projects ? (
        active.length > 0 ? (
          <Rows projects={active} scope={scope} />
        ) : (
          <p className="rounded-lg border border-dashed px-4 py-5 text-sm text-muted-foreground">
            Nothing is running. Describe a mission above to start one.
          </p>
        )
      ) : error ? (
        <p className="rounded-lg border border-destructive/50 p-4 text-sm">
          Missions couldn't load: {error.message}
        </p>
      ) : (
        <Skeleton className="h-14 w-full" />
      )}
      {finished.length > 0 ? (
        <>
          <Button
            variant="ghost"
            size="touch"
            className="-ml-2 px-2 text-muted-foreground"
            aria-expanded={finishedOpen}
            onClick={() => setFinishedOpen((open) => !open)}
          >
            <ChevronRight
              className={cn(
                "transition-transform",
                finishedOpen && "rotate-90",
              )}
            />
            Finished ({finished.length})
          </Button>
          {finishedOpen ? <Rows projects={finished} scope={scope} /> : null}
        </>
      ) : null}
    </section>
  );
}
