import type { ProjectDetail, ProjectSessionView } from "@atelier/spec";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { Box, GitPullRequest, Radio, Square, Trash2 } from "lucide-react";
import { useState } from "react";
import { currentUserQuery } from "@/api/queries/auth";
import {
  projectCapabilitiesQuery,
  projectDetailQuery,
  useDeleteProject,
  useSendProjectMessage,
  useStopProject,
} from "@/api/queries/projects";
import { sandboxDetailQuery } from "@/api/queries/sandboxes";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { InboxItem } from "@/components/inbox/inbox-item";
import { Markdown } from "@/components/markdown";
import { MessageBox } from "@/components/message-box";
import { BudgetForm } from "@/components/projects/budget-form";
import {
  BriefAndChecks,
  CoordinatedSessions,
  CoordinatorMessage,
  Phase,
} from "@/components/projects/coordinated";
import { StartAgain } from "@/components/projects/launch-box";
import { Repeat } from "@/components/projects/mission";
import { Promote } from "@/components/projects/promote";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { CollapsibleSection } from "@/components/ui/collapsible-section";
import { Skeleton } from "@/components/ui/skeleton";
import { useNow } from "@/hooks/use-now";
import { useSandboxDomain } from "@/hooks/use-sandbox-domain";
import { formatDateTime, formatRelativeTime } from "@/lib/formatters";
import { costLabel, OPEN_PULL_REQUEST } from "@/lib/inbox";
import { useInboxDrafts, withUnsent } from "@/lib/inbox-drafts";
import {
  activityLabel,
  describeEvent,
  heldByItem,
  historyEvents,
  isQuietRun,
  isSessionBusy,
  isWorking,
  projectBadge,
  pullRequestRepo,
  repoLabel,
  sessionBadge,
} from "@/lib/projects";
import { safeHref } from "@/lib/safe-link";
import { harnessFromAnnotations } from "@/lib/sandbox-status";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/projects/$projectId")({
  component: ProjectPage,
});

function ProjectPage() {
  const { projectId } = Route.useParams();
  const { data: project, error } = useQuery(projectDetailQuery(projectId));
  return (
    <div className="mx-auto max-w-3xl space-y-6">
      {project ? (
        <Project project={project} />
      ) : error ? (
        <div className="space-y-2 rounded-lg border border-destructive/50 p-4 text-sm">
          <p>This project couldn't load: {error.message}</p>
          <Link to="/" className="underline">
            Back to home
          </Link>
        </div>
      ) : (
        <>
          <Skeleton className="h-20 w-full" />
          <Skeleton className="h-40 w-full" />
        </>
      )}
    </div>
  );
}

function Project({ project }: { project: ProjectDetail }) {
  const { data: user } = useQuery(currentUserQuery());
  const items = withUnsent(
    project.items,
    [...useInboxDrafts().values()].filter(
      (draft) => draft.item.projectId === project.id,
    ),
  );
  const coordinated = project.mode === "coordinated";
  const otherOwner =
    user && user.id !== project.ownerId ? project.ownerName : undefined;
  return (
    <>
      <Header project={project} />
      {coordinated && items.length === 0 ? (
        <p className="rounded-lg border border-dashed px-4 py-3 text-sm text-muted-foreground">
          Nothing needs you.
        </p>
      ) : null}
      {items.length > 0 ? (
        <section className="space-y-2" aria-label="Waiting for an answer">
          {coordinated ? (
            <h2 className="text-lg font-semibold">Needs you</h2>
          ) : null}
          {items.map((item) => (
            <InboxItem
              key={item.id}
              item={item}
              mine={item.ownerId === user?.id}
              showProject={false}
            />
          ))}
        </section>
      ) : null}
      {coordinated ? (
        <>
          <Phase project={project} />
          <CoordinatedSessions project={project} otherOwner={otherOwner} />
          {project.status === "failed" ? null : (
            <CoordinatorMessage project={project} otherOwner={otherOwner} />
          )}
          <BriefAndChecks project={project} />
          <Repeat project={project} />
        </>
      ) : project.status === "failed" ? (
        project.sessions.length > 0 ? (
          <Sessions project={project} />
        ) : null
      ) : (
        <>
          <Sessions project={project} />
          <Message project={project} otherOwner={otherOwner} />
        </>
      )}
      <CollapsibleSection title="Prompt" defaultOpen={false}>
        <p className="whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">
          {project.prompt}
        </p>
      </CollapsibleSection>
      <CollapsibleSection title="Budget" defaultOpen={false}>
        <BudgetForm key={project.budgetUsd} project={project} />
      </CollapsibleSection>
      <History project={project} />
    </>
  );
}

function Header({ project }: { project: ProjectDetail }) {
  const navigate = useNavigate();
  const stop = useStopProject(project.id);
  const remove = useDeleteProject(project.id);
  const sandboxDomain = useSandboxDomain();
  const { data: capabilities } = useQuery(projectCapabilitiesQuery());
  const [deleteOpen, setDeleteOpen] = useState(false);
  const send = useSendProjectMessage(project.id);
  const { data: user } = useQuery(currentUserQuery());
  const status = projectBadge(project, user?.id);
  const failed = project.status === "failed";
  // The open failure item says the error and offers to start again.
  const told = project.items.some(
    (item) => item.kind === "failure" && item.details.why !== "undelivered",
  );
  // All that is left is a result to read: there is nothing to stop.
  const onlyRead =
    project.status === "waiting" &&
    project.needs === "result" &&
    !project.sessions.some(
      (s) => isSessionBusy(s.state) || s.queuedMessages > 0,
    ) &&
    (!project.mission || project.missionOver);
  const pullRequests = project.pullRequests ?? [];
  const repos = [
    project.repoUrl,
    ...(project.checks?.others ?? []).map((other) => other.repo),
  ].flatMap((url) => (url ? [repoLabel(url)] : []));
  const cost = costLabel(project.costUsd);
  const canStop =
    (isWorking(project.status) ||
      project.status === "waiting" ||
      project.status === "scheduled") &&
    !onlyRead;
  const meta = [
    repos.join(", "),
    user?.id === project.ownerId ? undefined : project.ownerName,
    cost,
    project.budgetUsd ? `budget $${project.budgetUsd}` : undefined,
    `started ${formatRelativeTime(project.createdAt)}`,
    project.status === "scheduled" && project.nextRunAt
      ? `next round ${formatDateTime(project.nextRunAt)}`
      : undefined,
  ].filter(Boolean);

  return (
    <header className="space-y-3">
      <Link
        to="/"
        className="inline-flex min-h-11 items-center text-sm text-muted-foreground underline pointer-fine:min-h-0"
      >
        Home
      </Link>
      <div className="space-y-1.5">
        <h1 className="text-xl font-semibold [overflow-wrap:anywhere]">
          {project.title}
        </h1>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 text-xs text-muted-foreground">
          <Badge variant={status.variant}>{status.label}</Badge>
          <span className="[overflow-wrap:anywhere]">{meta.join(" · ")}</span>
        </div>
      </div>
      {project.error && !told ? (
        <p className="rounded-md bg-danger/15 px-3 py-2 text-sm text-danger [overflow-wrap:anywhere]">
          {project.error}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {failed && !told ? <StartAgain projectId={project.id} /> : null}
        {project.sandboxId ? (
          <SandboxLinks
            sandboxId={project.sandboxId}
            live={project.sessions.length > 0 && !failed}
          />
        ) : null}
        {pullRequests.map((url) => {
          const href = safeHref(url, sandboxDomain);
          return href ? (
            <Button
              key={url}
              asChild
              variant="outline"
              size="touch"
              className="h-auto min-h-11 max-w-full whitespace-normal py-1.5 pointer-fine:h-auto pointer-fine:min-h-9"
            >
              <a href={href} target="_blank" rel="noopener noreferrer">
                <GitPullRequest />
                <span className="min-w-0 [overflow-wrap:anywhere]">
                  {pullRequests.length > 1 || repos.length > 1
                    ? pullRequestRepo(url)
                    : "Pull request"}
                </span>
              </a>
            </Button>
          ) : null;
        })}
        {project.offerPullRequest && !send.isSuccess ? (
          <>
            <Button
              variant="outline"
              size="touch"
              loading={send.isPending}
              onClick={() => send.mutate({ text: OPEN_PULL_REQUEST })}
            >
              {send.isPending ? null : <GitPullRequest />}
              Open a pull request
            </Button>
            {user && user.id !== project.ownerId ? (
              <p className="self-center text-xs text-warning">
                What you send runs with {project.ownerName}'s git credentials.
              </p>
            ) : null}
          </>
        ) : null}
        {canStop ? (
          <Button
            variant="outline"
            size="touch"
            loading={stop.isPending}
            onClick={() => stop.mutate()}
          >
            {stop.isPending ? null : <Square />}
            Stop
          </Button>
        ) : null}
        {project.mode === "solo" &&
        capabilities?.coordinated &&
        project.status !== "failed" ? (
          <Promote projectId={project.id} />
        ) : null}
        <Button
          variant="ghost"
          size="touch"
          className="text-destructive"
          onClick={() => setDeleteOpen(true)}
        >
          <Trash2 />
          Delete
        </Button>
      </div>
      <ConfirmDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        title="Delete this project?"
        description="Its sandbox goes too, with any work that wasn't pushed. This can't be undone."
        confirmLabel="Delete project"
        onConfirm={async () => {
          await remove.mutateAsync();
          navigate({ to: "/" });
        }}
      />
    </header>
  );
}

/** The live session: the harness's own page when the sandbox serves one,
 * else the console's view of its sessions. */
function SandboxLinks({
  sandboxId,
  live,
}: {
  sandboxId: string;
  live: boolean;
}) {
  const { data: sandbox } = useQuery(sandboxDetailQuery(sandboxId));
  const harness = harnessFromAnnotations(sandbox?.annotations);
  const harnessUrl =
    sandbox?.status === "running" && harness
      ? sandbox.urls.find((url) => url.name === harness)?.url
      : undefined;
  return (
    <>
      {live ? (
        <Button asChild size="touch">
          {harnessUrl ? (
            <a href={harnessUrl} target="_blank" rel="noopener noreferrer">
              <Radio />
              Live session
            </a>
          ) : (
            <Link to="/sandboxes/$sandboxId/sessions" params={{ sandboxId }}>
              <Radio />
              Live session
            </Link>
          )}
        </Button>
      ) : null}
      <Button asChild variant="outline" size="touch">
        <Link to="/sandboxes/$sandboxId" params={{ sandboxId }}>
          <Box />
          Sandbox
        </Link>
      </Button>
    </>
  );
}

/** A solo project's one session. */
function Sessions({ project }: { project: ProjectDetail }) {
  const now = useNow();
  const { sessions } = project;
  return (
    <section className="space-y-3">
      <h2 className="text-lg font-semibold">Session</h2>
      {sessions.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          The session starts once the sandbox is ready.
        </p>
      ) : (
        <div className="divide-y rounded-lg border bg-card">
          {sessions.map((session) => {
            const state = sessionBadge(session, project.items);
            const held = heldByItem(session.taskId, project.items);
            const meta = [
              session.branch,
              costLabel(session.costUsd),
              activityLabel(session, now),
            ].filter(Boolean);
            return (
              <div key={session.taskId} className="space-y-2 p-3 sm:p-4">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="min-w-0 text-sm font-medium [overflow-wrap:anywhere]">
                    {session.title}
                  </span>
                  <Badge variant={state.variant}>{state.label}</Badge>
                  {session.queuedMessages > 0 ? (
                    <span className="text-xs text-muted-foreground">
                      {session.queuedMessages === 1
                        ? "1 message waiting for the agent"
                        : `${session.queuedMessages} messages waiting for the agent`}
                    </span>
                  ) : null}
                </div>
                <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                  {meta.join(" · ")}
                </p>
                {session.error && !held.error ? (
                  <p className="text-sm text-danger [overflow-wrap:anywhere]">
                    {session.error}
                  </p>
                ) : null}
                {session.lastReply && !held.reply ? (
                  <Reply session={session} />
                ) : null}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

/** While a turn runs, the last reply is an earlier one: folded. */
function Reply({ session }: { session: ProjectSessionView }) {
  const sandboxDomain = useSandboxDomain();
  const [open, setOpen] = useState(false);
  const busy = isSessionBusy(session.state);
  return (
    <>
      {busy ? (
        <Button
          variant="outline"
          size="touch"
          aria-expanded={open}
          onClick={() => setOpen((shown) => !shown)}
        >
          {open ? "Hide report" : "Previous report"}
        </Button>
      ) : null}
      {!busy || open ? (
        <Markdown
          text={session.lastReply}
          sandboxDomain={sandboxDomain}
          className="max-h-96 max-w-[75ch] overflow-y-auto"
        />
      ) : null}
    </>
  );
}

function Message({
  project,
  otherOwner,
}: {
  project: ProjectDetail;
  otherOwner: string | undefined;
}) {
  const send = useSendProjectMessage(project.id);
  const [text, setText] = useState("");
  return (
    <section className="space-y-2" aria-label="Message">
      {otherOwner ? (
        <p className="text-xs text-warning">
          What you send runs with {otherOwner}'s git credentials.
        </p>
      ) : null}
      <MessageBox
        label="Message"
        placeholder="Add something, correct it, or ask for the next step"
        text={text}
        onTextChange={setText}
        pending={send.isPending}
        onSend={(message) =>
          send.mutate({ text: message }, { onSuccess: () => setText("") })
        }
      />
    </section>
  );
}

/** Folded to a few lines, and says so. */
function EventText({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const long = text.length > 300 || text.split("\n").length > 6;
  return (
    <div className="border-l-2 pl-3">
      <p
        className={cn(
          "whitespace-pre-wrap [overflow-wrap:anywhere]",
          long && !open && "line-clamp-4",
        )}
      >
        {text}
      </p>
      {long ? (
        <Button
          variant="link"
          size="touch"
          className="-ml-4 text-muted-foreground"
          onClick={() => setOpen((shown) => !shown)}
        >
          {open ? "Show less" : "Show all"}
        </Button>
      ) : null}
    </div>
  );
}

function History({ project }: { project: ProjectDetail }) {
  const sandboxDomain = useSandboxDomain();
  const [runs, setRuns] = useState(false);
  const events = historyEvents(project.events, runs);
  return (
    <CollapsibleSection
      title="History"
      count={events.length}
      defaultOpen={false}
    >
      {project.events.some(isQuietRun) ? (
        <Button
          variant="ghost"
          size="touch"
          className="-ml-2 mb-2 px-2 text-muted-foreground"
          aria-pressed={runs}
          onClick={() => setRuns((shown) => !shown)}
        >
          {runs ? "Hide coordinator runs" : "Show coordinator runs"}
        </Button>
      ) : null}
      <ol className="space-y-3">
        {[...events].reverse().map((event) => {
          const { who, what, text } = describeEvent(event, project.sessions);
          return (
            <li key={event.seq} className="space-y-1 text-sm">
              <p className="text-muted-foreground">
                <span className="text-foreground">{who}</span> {what},{" "}
                {formatRelativeTime(event.at)}
              </p>
              {event.data.reply && text ? (
                // An answer the person asked for is read in full.
                <Markdown
                  text={text}
                  sandboxDomain={sandboxDomain}
                  className="max-w-[75ch] border-l-2 pl-3"
                />
              ) : text ? (
                <EventText text={text} />
              ) : null}
            </li>
          );
        })}
      </ol>
    </CollapsibleSection>
  );
}
