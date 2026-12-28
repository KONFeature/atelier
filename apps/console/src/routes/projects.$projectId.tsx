import {
  type ProjectDetail,
  type ProjectSessionView,
  repoShortName,
} from "@atelier/spec";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { Box, GitPullRequest, Radio, Square, Trash2 } from "lucide-react";
import { useState } from "react";
import { currentUserQuery } from "@/api/queries/auth";
import {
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
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { CollapsibleSection } from "@/components/ui/collapsible-section";
import { NativeSelect } from "@/components/ui/native-select";
import { Skeleton } from "@/components/ui/skeleton";
import { useSandboxDomain } from "@/hooks/use-sandbox-domain";
import { formatRelativeTime } from "@/lib/formatters";
import { costLabel } from "@/lib/inbox";
import { useInboxDrafts, withUnsent } from "@/lib/inbox-drafts";
import {
  describeEvent,
  isWorking,
  PROJECT_STATUS,
  SESSION_STATE,
} from "@/lib/projects";
import { safeHref } from "@/lib/safe-link";
import { harnessFromAnnotations } from "@/lib/sandbox-status";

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
  return (
    <>
      <Header project={project} />
      {items.length > 0 ? (
        <section className="space-y-2" aria-label="Waiting for an answer">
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
      <Sessions sessions={project.sessions} solo={project.mode === "solo"} />
      <Message
        project={project}
        otherOwner={
          user && user.id !== project.ownerId ? project.ownerName : undefined
        }
      />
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
  const [deleteOpen, setDeleteOpen] = useState(false);
  const status = PROJECT_STATUS[project.status];
  const prHref = project.prUrl && safeHref(project.prUrl, sandboxDomain);
  const cost = costLabel(project.costUsd);
  const canStop =
    isWorking(project.status) ||
    project.status === "waiting" ||
    project.status === "scheduled";
  const meta = [
    project.repoUrl ? repoShortName(project.repoUrl) : undefined,
    project.branch,
    project.ownerName,
    cost,
    project.budgetUsd ? `budget $${project.budgetUsd}` : undefined,
    `started ${formatRelativeTime(project.createdAt)}`,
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
      {project.error ? (
        <p className="rounded-md bg-danger/15 px-3 py-2 text-sm text-danger [overflow-wrap:anywhere]">
          {project.error}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {project.sandboxId ? (
          <SandboxLinks sandboxId={project.sandboxId} />
        ) : null}
        {prHref ? (
          <Button asChild variant="outline" size="touch">
            <a href={prHref} target="_blank" rel="noopener noreferrer">
              <GitPullRequest />
              Pull request
            </a>
          </Button>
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
function SandboxLinks({ sandboxId }: { sandboxId: string }) {
  const { data: sandbox } = useQuery(sandboxDetailQuery(sandboxId));
  const harness = harnessFromAnnotations(sandbox?.annotations);
  const harnessUrl =
    sandbox?.status === "running" && harness
      ? sandbox.urls.find((url) => url.name === harness)?.url
      : undefined;
  return (
    <>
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
      <Button asChild variant="outline" size="touch">
        <Link to="/sandboxes/$sandboxId" params={{ sandboxId }}>
          <Box />
          Sandbox
        </Link>
      </Button>
    </>
  );
}

function Sessions({
  sessions,
  solo,
}: {
  sessions: ProjectSessionView[];
  solo: boolean;
}) {
  const sandboxDomain = useSandboxDomain();
  return (
    <section className="space-y-3">
      <h2 className="text-lg font-semibold">{solo ? "Session" : "Sessions"}</h2>
      {sessions.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          The session starts once the sandbox is ready.
        </p>
      ) : (
        <div className="divide-y rounded-lg border bg-card">
          {sessions.map((session) => {
            const state = SESSION_STATE[session.state];
            const meta = [
              solo ? undefined : session.role,
              session.branch,
              session.integration?.replace("_", " "),
              costLabel(session.costUsd),
              `active ${formatRelativeTime(session.lastActivityAt)}`,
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
                {session.error ? (
                  <p className="text-sm text-danger [overflow-wrap:anywhere]">
                    {session.error}
                  </p>
                ) : null}
                {session.lastReply ? (
                  <Markdown
                    text={session.lastReply}
                    sandboxDomain={sandboxDomain}
                    className="max-h-96 max-w-[75ch] overflow-y-auto"
                  />
                ) : null}
              </div>
            );
          })}
        </div>
      )}
    </section>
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
  const [taskId, setTaskId] = useState("");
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
          send.mutate(
            { text: message, ...(taskId ? { taskId } : {}) },
            { onSuccess: () => setText("") },
          )
        }
      >
        {project.sessions.length > 1 ? (
          <div className="mr-auto min-w-0">
            <NativeSelect
              aria-label="Send to"
              value={taskId}
              onChange={(e) => setTaskId(e.target.value)}
              className="h-11 text-[16px] pointer-fine:h-9 pointer-fine:text-sm"
            >
              <option value="">To the coordinator</option>
              {project.sessions.map((session) => (
                <option key={session.taskId} value={session.taskId}>
                  {session.title}
                </option>
              ))}
            </NativeSelect>
          </div>
        ) : null}
      </MessageBox>
    </section>
  );
}

function History({ project }: { project: ProjectDetail }) {
  return (
    <CollapsibleSection title="History" count={project.events.length}>
      <ol className="space-y-3">
        {[...project.events].reverse().map((event) => {
          const { who, what, text } = describeEvent(event);
          return (
            <li key={event.seq} className="space-y-1 text-sm">
              <p className="text-muted-foreground">
                <span className="text-foreground">{who}</span> {what},{" "}
                {formatRelativeTime(event.at)}
              </p>
              {text ? (
                <p className="line-clamp-6 whitespace-pre-wrap border-l-2 pl-3 [overflow-wrap:anywhere]">
                  {text}
                </p>
              ) : null}
            </li>
          );
        })}
      </ol>
    </CollapsibleSection>
  );
}
