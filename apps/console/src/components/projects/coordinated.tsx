import type { ProjectDetail, ProjectSessionView } from "@atelier/spec";
import { useState } from "react";
import { useSendProjectMessage } from "@/api/queries/projects";
import { Markdown } from "@/components/markdown";
import { MessageBox } from "@/components/message-box";
import { Checks } from "@/components/projects/checks";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { CollapsibleSection } from "@/components/ui/collapsible-section";
import { useNow } from "@/hooks/use-now";
import { useSandboxDomain } from "@/hooks/use-sandbox-domain";
import { formatRelativeTime } from "@/lib/formatters";
import { costLabel } from "@/lib/inbox";
import {
  activityLabel,
  describeEvent,
  heldByItem,
  historyEvents,
  isSessionBusy,
  mergeState,
  PHASES,
  ROLES,
  repoLabel,
  sessionBadge,
} from "@/lib/projects";
import { cn } from "@/lib/utils";

/** Where the project is, and the last thing that happened. */
export function Phase({ project }: { project: ProjectDetail }) {
  const last = historyEvents(project.events).at(-1);
  const latest = last && describeEvent(last, project.sessions);
  return (
    <section className="space-y-2" aria-label="Progress">
      <ol className="flex gap-1">
        {PHASES.map(({ id, label }) => (
          <li
            key={id}
            aria-current={project.phase === id ? "step" : undefined}
            className={cn(
              "flex-1 border-t-2 pt-1 text-xs",
              project.phase === id
                ? "border-foreground font-semibold"
                : "text-muted-foreground",
            )}
          >
            {label}
          </li>
        ))}
      </ol>
      {latest && last ? (
        <p className="text-sm text-muted-foreground [overflow-wrap:anywhere]">
          Latest: {latest.who} {latest.what}, {formatRelativeTime(last.at)}
        </p>
      ) : null}
    </section>
  );
}

function ToCredentials({ owner }: { owner: string | undefined }) {
  return owner ? (
    <p className="text-xs text-warning">
      What you send runs with {owner}'s git credentials.
    </p>
  ) : null;
}

/** A message box for one recipient: the coordinator, or one session. */
function Send({
  projectId,
  taskId,
  label,
  placeholder,
  sendLabel,
  autoFocus,
}: {
  projectId: string;
  taskId?: string;
  label: string;
  placeholder: string;
  sendLabel: string;
  autoFocus?: boolean;
}) {
  const send = useSendProjectMessage(projectId);
  const [text, setText] = useState("");
  return (
    <MessageBox
      label={label}
      placeholder={placeholder}
      sendLabel={sendLabel}
      autoFocus={autoFocus}
      text={text}
      onTextChange={setText}
      pending={send.isPending}
      onSend={(message) =>
        send.mutate(
          { text: message, ...(taskId ? { taskId } : {}) },
          { onSuccess: () => setText("") },
        )
      }
    />
  );
}

export function CoordinatorMessage({
  project,
  otherOwner,
}: {
  project: ProjectDetail;
  otherOwner: string | undefined;
}) {
  return (
    <section className="space-y-2" aria-labelledby="coordinator-heading">
      <h2 id="coordinator-heading" className="text-lg font-semibold">
        Message the coordinator
      </h2>
      <p className="text-sm text-muted-foreground">
        It plans the work and runs the sessions. Each session above also takes
        its own messages.
      </p>
      <ToCredentials owner={otherOwner} />
      <Send
        projectId={project.id}
        label="Message to the coordinator"
        placeholder="Add something, correct it, or ask for the next step"
        sendLabel="Send to coordinator"
      />
    </section>
  );
}

function Session({
  project,
  session,
  otherOwner,
}: {
  project: ProjectDetail;
  session: ProjectSessionView;
  otherOwner: string | undefined;
}) {
  const sandboxDomain = useSandboxDomain();
  const [reportOpen, setReportOpen] = useState(false);
  const [writing, setWriting] = useState(false);
  const now = useNow();
  const state = sessionBadge(session, project.items);
  const merge = mergeState(session);
  const held = heldByItem(session.taskId, project.items);
  const reply = held.reply ? "" : session.lastReply;
  const failed = project.status === "failed";
  const meta = [
    session.repoUrl ? repoLabel(session.repoUrl) : undefined,
    session.branch,
    costLabel(session.costUsd),
    activityLabel(session, now),
  ].filter(Boolean);
  return (
    <li className="space-y-2 p-3 sm:p-4">
      <h3 className="text-sm font-medium [overflow-wrap:anywhere]">
        {session.title}
      </h3>
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge variant="outline">{ROLES[session.role]}</Badge>
        <Badge variant={state.variant}>{state.label}</Badge>
        {merge ? <Badge variant={merge.variant}>{merge.label}</Badge> : null}
      </div>
      <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
        {meta.join(" · ")}
      </p>
      {session.queuedMessages > 0 ? (
        <p className="text-xs text-muted-foreground">
          {session.queuedMessages === 1
            ? "1 message waiting for the agent"
            : `${session.queuedMessages} messages waiting for the agent`}
        </p>
      ) : null}
      {session.error && !held.error ? (
        <p className="text-sm text-danger [overflow-wrap:anywhere]">
          {session.error}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {reply ? (
          <Button
            variant="outline"
            size="touch"
            aria-expanded={reportOpen}
            onClick={() => setReportOpen((open) => !open)}
          >
            {reportOpen
              ? "Hide report"
              : isSessionBusy(session.state)
                ? "Previous report"
                : "Last report"}
          </Button>
        ) : null}
        {failed ? null : (
          <Button
            variant="ghost"
            size="touch"
            aria-expanded={writing}
            onClick={() => setWriting((open) => !open)}
          >
            Message this session
          </Button>
        )}
      </div>
      {reportOpen && reply ? (
        <Markdown
          text={reply}
          sandboxDomain={sandboxDomain}
          className="max-h-96 max-w-[75ch] overflow-y-auto"
        />
      ) : null}
      {/* Kept mounted, so closing it loses no text. */}
      <div hidden={!writing} className="space-y-2 border-l-2 border-info pl-3">
        <p className="text-sm [overflow-wrap:anywhere]">
          Only to this session: <strong>{session.title}</strong>
        </p>
        <ToCredentials owner={otherOwner} />
        <Send
          projectId={project.id}
          taskId={session.taskId}
          label={`Message to session ${session.title}`}
          placeholder="Tell this session something"
          sendLabel="Send to session"
        />
      </div>
    </li>
  );
}

export function CoordinatedSessions({
  project,
  otherOwner,
}: {
  project: ProjectDetail;
  otherOwner: string | undefined;
}) {
  if (project.sessions.length === 0 && project.status === "failed") return null;
  return (
    <section className="space-y-3">
      <h2 className="text-lg font-semibold">Sessions</h2>
      {project.sessions.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          The first session starts once the sandbox is ready.
        </p>
      ) : (
        <ul className="divide-y rounded-lg border bg-card">
          {project.sessions.map((session) => (
            <Session
              key={session.taskId}
              project={project}
              session={session}
              otherOwner={otherOwner}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

function Document({ text, empty }: { text: string; empty: string }) {
  const sandboxDomain = useSandboxDomain();
  return text ? (
    <Markdown
      text={text}
      sandboxDomain={sandboxDomain}
      className="max-w-[75ch]"
    />
  ) : (
    <p className="text-sm text-muted-foreground">{empty}</p>
  );
}

export function BriefAndChecks({ project }: { project: ProjectDetail }) {
  return (
    <>
      <CollapsibleSection
        title="Brief"
        defaultOpen={false}
        meta={
          project.brief ? (
            <Badge variant={project.approvedAt ? "success" : "warning"}>
              {project.approvedAt ? "Approved" : "Not approved"}
            </Badge>
          ) : null
        }
      >
        <Document text={project.brief} empty="No brief yet." />
      </CollapsibleSection>
      <CollapsibleSection title="Plan" defaultOpen={false}>
        <Document text={project.plan} empty="No plan yet." />
      </CollapsibleSection>
      <CollapsibleSection title="Checks" defaultOpen={false}>
        <Checks project={project} />
      </CollapsibleSection>
    </>
  );
}
