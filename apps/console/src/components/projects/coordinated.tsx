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
import { costLabel } from "@/lib/inbox";
import {
  activityLabel,
  heldByItem,
  isSessionBusy,
  mergeState,
  ROLES,
  repoLabel,
  sessionBadge,
} from "@/lib/projects";

function ToCredentials({ owner }: { owner: string | undefined }) {
  return owner ? (
    <p className="text-xs text-warning">
      What you send runs with {owner}'s git credentials.
    </p>
  ) : null;
}

/** A message box for one session. */
function Send({
  projectId,
  taskId,
  label,
}: {
  projectId: string;
  taskId: string;
  label: string;
}) {
  const send = useSendProjectMessage(projectId);
  const [text, setText] = useState("");
  return (
    <MessageBox
      label={label}
      placeholder="Tell this agent something"
      sendLabel="Send to agent"
      text={text}
      onTextChange={setText}
      pending={send.isPending}
      onSend={(message) =>
        send.mutate({ text: message, taskId }, { onSuccess: () => setText("") })
      }
    />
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
  const held = heldByItem(session, project.items);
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
            Message this agent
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
          Only to this agent: <strong>{session.title}</strong>
        </p>
        <ToCredentials owner={otherOwner} />
        <Send
          projectId={project.id}
          taskId={session.taskId}
          label={`Message to agent ${session.title}`}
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
      <h2 className="text-lg font-semibold">Agents</h2>
      {project.sessions.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          The first agent starts once the sandbox is ready.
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

/** The plan the person approves, the coordinator's steps and the checks. A
 * mission without them shows none. */
export function PlanAndChecks({ project }: { project: ProjectDetail }) {
  const planned = project.mode === "coordinated";
  return (
    <>
      {planned || project.brief ? (
        <CollapsibleSection
          title="Plan"
          defaultOpen={false}
          meta={
            project.brief ? (
              <Badge variant={project.approvedAt ? "success" : "warning"}>
                {!project.approvedAt
                  ? "Not approved"
                  : project.startedAlone
                    ? "Started on its own"
                    : "Approved"}
              </Badge>
            ) : null
          }
        >
          <Document text={project.brief} empty="No plan yet." />
        </CollapsibleSection>
      ) : null}
      {planned || project.plan ? (
        <CollapsibleSection title="Steps" defaultOpen={false}>
          <Document text={project.plan} empty="No steps yet." />
        </CollapsibleSection>
      ) : null}
      {planned || project.checks ? (
        <CollapsibleSection title="Checks" defaultOpen={false}>
          <Checks project={project} />
        </CollapsibleSection>
      ) : null}
    </>
  );
}
