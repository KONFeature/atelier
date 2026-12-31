import {
  type Autonomy,
  OPEN_PULL_REQUEST,
  type ProjectDetail,
  type ProjectSessionView,
} from "@atelier/spec";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { Box, GitPullRequest, Radio, Square, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { currentUserQuery } from "@/api/queries/auth";
import {
  projectCapabilitiesQuery,
  projectDetailQuery,
  useDeleteProject,
  useSendProjectMessage,
  useSetProjectAutonomy,
  useStopProject,
} from "@/api/queries/projects";
import { sandboxDetailQuery } from "@/api/queries/sandboxes";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { AgentMessage, InboxItem } from "@/components/inbox/inbox-item";
import { Markdown } from "@/components/markdown";
import { MessageBox } from "@/components/message-box";
import {
  CoordinatedSessions,
  PlanAndChecks,
} from "@/components/projects/coordinated";
import { StartAgain } from "@/components/projects/launch-box";
import { Repeat } from "@/components/projects/mission";
import { Timeline } from "@/components/projects/timeline";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { CollapsibleSection } from "@/components/ui/collapsible-section";
import { NativeSelect } from "@/components/ui/native-select";
import { OverflowMenu } from "@/components/ui/overflow-menu";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Skeleton } from "@/components/ui/skeleton";
import { useNow } from "@/hooks/use-now";
import { useSandboxDomain } from "@/hooks/use-sandbox-domain";
import { costLabel, eachLine } from "@/lib/inbox";
import { useInboxDrafts, withUnsent } from "@/lib/inbox-drafts";
import {
  AUTONOMY,
  activityLabel,
  happening,
  heldByItem,
  isSessionBusy,
  isWorking,
  lastRecap,
  markNoteSeen,
  projectBadge,
  pullRequestRepo,
  repoLabel,
  sessionBadge,
} from "@/lib/projects";
import { safeHref } from "@/lib/safe-link";
import { harnessFromAnnotations } from "@/lib/sandbox-status";

export const Route = createFileRoute("/projects/$projectId")({
  validateSearch: (search: Record<string, unknown>): { view?: "deep" } =>
    search.view === "deep" ? { view: "deep" } : {},
  component: ProjectPage,
});

function ProjectPage() {
  const { projectId } = Route.useParams();
  const { data: project, error } = useQuery(projectDetailQuery(projectId));
  return (
    <div className="mx-auto max-w-3xl space-y-6">
      {project ? (
        <Project key={project.id} project={project} />
      ) : error ? (
        <div className="space-y-2 rounded-lg border border-destructive/50 p-4 text-sm">
          <p>This mission couldn't load: {error.message}</p>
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
  const { view } = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
  const { data: user } = useQuery(currentUserQuery());
  const otherOwner =
    user && user.id !== project.ownerId ? project.ownerName : undefined;
  // Kept here: switching views unmounts the box, maybe while it sends.
  const draft = useState("");
  const send = useSendProjectMessage(project.id);
  // Once opened, the deep dive stays mounted: it holds unsent text.
  const deepOpened = useRef(false);
  deepOpened.current ||= view === "deep";
  const seen = project.lastNote?.seq;
  useEffect(() => {
    if (seen !== undefined) markNoteSeen(project.id, seen);
  }, [project.id, seen]);
  const show = (next: "deep" | undefined) =>
    navigate({ search: next ? { view: next } : {} });
  return (
    <>
      <Header project={project} />
      <SegmentedControl
        options={[
          { value: "overview", label: "Overview" },
          { value: "deep", label: "Deep dive" },
        ]}
        value={view ?? "overview"}
        onChange={(next) => show(next === "deep" ? next : undefined)}
        className="[&_button]:min-h-11 [&_button]:px-4 pointer-fine:[&_button]:min-h-7"
      />
      {deepOpened.current ? (
        <div hidden={view !== "deep"} className="space-y-6">
          <DeepDive project={project} otherOwner={otherOwner} />
        </div>
      ) : null}
      {view === "deep" ? null : (
        <Overview
          project={project}
          otherOwner={otherOwner}
          draft={draft}
          send={send}
          onDeep={() => show("deep")}
        />
      )}
    </>
  );
}

/** What needs the person, else what is going on, and one place to write. */
function Overview({
  project,
  otherOwner,
  draft,
  send,
  onDeep,
}: {
  project: ProjectDetail;
  otherOwner: string | undefined;
  draft: [string, (text: string) => void];
  send: ReturnType<typeof useSendProjectMessage>;
  onDeep: () => void;
}) {
  const { data: user } = useQuery(currentUserQuery());
  const items = withUnsent(
    project.items,
    [...useInboxDrafts().values()].filter(
      (draft) => draft.item.projectId === project.id,
    ),
  );
  const line = items.length === 0 ? happening(project) : undefined;
  return (
    <>
      {line ? (
        <p className="rounded-lg border border-dashed px-4 py-3 text-sm text-muted-foreground">
          {line}
        </p>
      ) : null}
      {items.length > 0 ? (
        <section className="space-y-2" aria-label="Needs you">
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
      <Timeline project={project} onAll={onDeep} />
      {project.status === "failed" ? null : (
        <Message otherOwner={otherOwner} draft={draft} send={send} />
      )}
    </>
  );
}

function DeepDive({
  project,
  otherOwner,
}: {
  project: ProjectDetail;
  otherOwner: string | undefined;
}) {
  return (
    <>
      <Recap project={project} />
      <Timeline project={project} />
      {project.mode === "coordinated" ? (
        <CoordinatedSessions project={project} otherOwner={otherOwner} />
      ) : project.status !== "failed" || project.sessions.length > 0 ? (
        <Sessions project={project} />
      ) : null}
      <PlanAndChecks project={project} />
      <Repeat project={project} />
      <CollapsibleSection title="Prompt" defaultOpen={false}>
        <p className="whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">
          {project.prompt}
        </p>
      </CollapsibleSection>
      {project.sandboxId ? (
        <Button asChild variant="outline" size="touch">
          <Link
            to="/sandboxes/$sandboxId"
            params={{ sandboxId: project.sandboxId }}
          >
            <Box />
            Sandbox
          </Link>
        </Button>
      ) : null}
    </>
  );
}

function Recap({ project }: { project: ProjectDetail }) {
  const sandboxDomain = useSandboxDomain();
  const recap = lastRecap(project);
  if (!recap) return null;
  const { body, deepDive, agentMessage } = recap;
  return (
    <section className="space-y-3" aria-labelledby="recap-heading">
      <h2 id="recap-heading" className="text-lg font-semibold">
        Last recap
      </h2>
      <Markdown
        text={eachLine(body)}
        sandboxDomain={sandboxDomain}
        className="max-w-[75ch]"
      />
      {deepDive ? (
        <Markdown
          text={deepDive}
          sandboxDomain={sandboxDomain}
          className="max-w-[75ch] border-t pt-3"
        />
      ) : null}
      {agentMessage ? (
        <AgentMessage text={agentMessage} sandboxDomain={sandboxDomain} />
      ) : null}
    </section>
  );
}

function Header({ project }: { project: ProjectDetail }) {
  const navigate = useNavigate();
  const stop = useStopProject(project.id);
  const remove = useDeleteProject(project.id);
  const setAutonomy = useSetProjectAutonomy(project.id);
  const sandboxDomain = useSandboxDomain();
  const [deleteOpen, setDeleteOpen] = useState(false);
  const send = useSendProjectMessage(project.id);
  const { reset } = send;
  // A later offer is a new one.
  useEffect(() => {
    if (!project.offerPullRequest) reset();
  }, [project.offerPullRequest, reset]);
  const { data: user } = useQuery(currentUserQuery());
  const { data: capabilities } = useQuery(projectCapabilitiesQuery());
  const { data: sandbox } = useQuery({
    ...sandboxDetailQuery(project.sandboxId ?? ""),
    enabled: project.sandboxId !== undefined,
  });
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
  const canStop =
    (isWorking(project.status) ||
      project.status === "waiting" ||
      project.status === "scheduled") &&
    !onlyRead;
  const meta = [
    repos.join(", "),
    user?.id === project.ownerId ? undefined : project.ownerName,
    costLabel(project.costUsd),
    project.budgetUsd ? `budget $${project.budgetUsd}` : undefined,
  ].filter(Boolean);

  const { sandboxId } = project;
  const harness = harnessFromAnnotations(sandbox?.annotations);
  const harnessUrl =
    sandbox?.status === "running" && harness
      ? sandbox.urls.find((url) => url.name === harness)?.url
      : undefined;
  const menu = [
    // The harness's own page when the sandbox serves one, else the console's.
    ...(sandboxId && project.sessions.length > 0 && !failed
      ? [
          {
            key: "live",
            label: "Live session",
            icon: <Radio />,
            onSelect: () => {
              if (harnessUrl) {
                window.open(harnessUrl, "_blank", "noopener,noreferrer");
              } else {
                navigate({
                  to: "/sandboxes/$sandboxId/sessions",
                  params: { sandboxId },
                });
              }
            },
          },
        ]
      : []),
    ...(sandboxId
      ? [
          {
            key: "sandbox",
            label: "Sandbox",
            icon: <Box />,
            onSelect: () =>
              navigate({
                to: "/sandboxes/$sandboxId",
                params: { sandboxId },
              }),
          },
        ]
      : []),
    {
      key: "delete",
      label: "Delete",
      icon: <Trash2 />,
      destructive: true,
      onSelect: () => setDeleteOpen(true),
    },
  ];
  const offered = project.offerPullRequest && !send.isSuccess;
  const settable = capabilities?.coordinated && !failed;

  return (
    <header className="space-y-3">
      <Link
        to="/"
        className="inline-flex min-h-11 items-center text-sm text-muted-foreground underline pointer-fine:min-h-0"
      >
        Home
      </Link>
      <div className="space-y-1.5">
        <div className="flex items-start gap-2">
          <h1 className="min-w-0 flex-1 text-xl font-semibold [overflow-wrap:anywhere]">
            {project.title}
          </h1>
          <OverflowMenu items={menu} />
        </div>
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
      <div className="flex flex-wrap items-center gap-2 empty:hidden">
        {settable ? (
          <NativeSelect
            aria-label="Autonomy"
            // Not disabled while it saves: that would drop the focus.
            value={
              setAutonomy.isPending ? setAutonomy.variables : project.autonomy
            }
            onChange={(e) => setAutonomy.mutate(e.target.value as Autonomy)}
            className="h-11 pointer-fine:h-9"
          >
            {AUTONOMY.map(({ value, short }) => (
              <option key={value} value={value}>
                {short}
              </option>
            ))}
          </NativeSelect>
        ) : null}
        {failed && !told ? <StartAgain projectId={project.id} /> : null}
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
        {offered ? (
          <Button
            variant="outline"
            size="touch"
            loading={send.isPending}
            onClick={() => send.mutate({ text: OPEN_PULL_REQUEST })}
          >
            {send.isPending ? null : <GitPullRequest />}
            Open a pull request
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
      </div>
      {offered && user && user.id !== project.ownerId ? (
        <p className="text-xs text-warning">
          What you send runs with {project.ownerName}'s git credentials.
        </p>
      ) : null}
      <ConfirmDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        title="Delete this mission?"
        description="Its sandbox goes too, with any work that wasn't pushed. This can't be undone."
        confirmLabel="Delete mission"
        onConfirm={async () => {
          await remove.mutateAsync();
          navigate({ to: "/" });
        }}
      />
    </header>
  );
}

/** One agent at work, and the explorers beside it. */
function Sessions({ project }: { project: ProjectDetail }) {
  const now = useNow();
  const { sessions } = project;
  const several = sessions.length > 1;
  return (
    <section className="space-y-3">
      <h2 className="text-lg font-semibold">{several ? "Agents" : "Agent"}</h2>
      {several ? (
        <p className="text-sm text-muted-foreground">
          The main agent does the work. An explorer looks into one thing for the
          coordinator and is told not to change files. Your messages go to the
          main agent.
        </p>
      ) : null}
      {sessions.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          The agent starts once the sandbox is ready.
        </p>
      ) : (
        <div className="divide-y rounded-lg border bg-card">
          {sessions.map((session) => {
            const state = sessionBadge(session, project.items);
            const held = heldByItem(session, project.items);
            const explorer = session.role === "explore";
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
                  {several ? (
                    <Badge variant="outline">
                      {explorer ? "Explorer" : "Main"}
                    </Badge>
                  ) : null}
                  <Badge variant={state.variant}>{state.label}</Badge>
                  {project.deciding &&
                  !explorer &&
                  !isSessionBusy(session.state) ? (
                    <span className="text-xs text-muted-foreground">
                      The coordinator is reading it
                    </span>
                  ) : null}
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
                  <Reply session={session} folded={explorer} />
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
function Reply({
  session,
  folded,
}: {
  session: ProjectSessionView;
  folded: boolean;
}) {
  const sandboxDomain = useSandboxDomain();
  const [open, setOpen] = useState(false);
  const busy = isSessionBusy(session.state);
  return (
    <>
      {busy || folded ? (
        <Button
          variant="outline"
          size="touch"
          aria-expanded={open}
          onClick={() => setOpen((shown) => !shown)}
        >
          {open ? "Hide report" : busy ? "Previous report" : "Last report"}
        </Button>
      ) : null}
      {!(busy || folded) || open ? (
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
  otherOwner,
  draft: [text, setText],
  send,
}: {
  otherOwner: string | undefined;
  draft: [string, (text: string) => void];
  send: ReturnType<typeof useSendProjectMessage>;
}) {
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
