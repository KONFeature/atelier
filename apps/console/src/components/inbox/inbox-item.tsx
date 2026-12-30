import type { InboxAnswer, InboxItemView, InboxKind } from "@atelier/spec";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  AlertTriangle,
  Box,
  CheckCircle2,
  CircleHelp,
  FileText,
  GitBranch,
  GitPullRequest,
  type LucideIcon,
  X,
} from "lucide-react";
import {
  type KeyboardEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { currentUserQuery } from "@/api/queries/auth";
import { ApiError } from "@/api/queries/error";
import {
  useAnswerItem,
  useClaimItem,
  useDismissItem,
} from "@/api/queries/inbox";
import { projectsListQuery } from "@/api/queries/projects";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { QuestionFields } from "@/components/inbox/question-form";
import { ReviewForm } from "@/components/inbox/review-form";
import { Markdown } from "@/components/markdown";
import { MessageBox } from "@/components/message-box";
import { BudgetForm } from "@/components/projects/budget-form";
import { StartAgain } from "@/components/projects/launch-box";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { OverflowMenu } from "@/components/ui/overflow-menu";
import { useSandboxDomain } from "@/hooks/use-sandbox-domain";
import { formatRelativeTime } from "@/lib/formatters";
import {
  answerValues,
  checksLabel,
  costLabel,
  failureWords,
  OPEN_PULL_REQUEST,
} from "@/lib/inbox";
import {
  clearInboxDraft,
  hasUnsentText,
  updateInboxDraft,
  useInboxDrafts,
} from "@/lib/inbox-drafts";
import { pullRequestRepo, repoLabel } from "@/lib/projects";
import { safeHref } from "@/lib/safe-link";
import { cn } from "@/lib/utils";
import { markHidden } from "@/lib/visible-text";

const KINDS: Record<
  InboxKind,
  { label: string; icon: LucideIcon; className: string }
> = {
  question: { label: "Question", icon: CircleHelp, className: "text-info" },
  review: { label: "To review", icon: FileText, className: "text-info" },
  result: { label: "Result", icon: CheckCircle2, className: "text-success" },
  failure: { label: "Failed", icon: AlertTriangle, className: "text-danger" },
};

/** The bodies folded to a few lines until opened. */
const LONG_BODY = 320;

/** What closing an item unanswered does. Items with no session are the
 * project's own. */
function dismissEffect({ kind, projectId, taskId }: InboxItemView): string {
  if (projectId && !taskId) {
    if (kind === "review") {
      return "The coordinator is told you closed it without answering.";
    }
    if (kind === "failure") {
      return "If nothing else is running, the project stops.";
    }
  }
  return "The agent hears nothing back.";
}

/** The item's project, and whose git credentials its work uses when not the
 * person's. Claiming moves the item, never the credentials. */
function useItemProject(item: InboxItemView) {
  const { data: user } = useQuery(currentUserQuery());
  const { data: projects } = useQuery({
    ...projectsListQuery("org"),
    enabled: item.projectId !== undefined,
  });
  const project = projects?.find((p) => p.id === item.projectId);
  const owner = project ?? item;
  return {
    project,
    otherOwner: user && owner.ownerId !== user.id ? owner.ownerName : undefined,
  };
}

function Facts({
  item,
  sandboxDomain,
}: {
  item: InboxItemView;
  sandboxDomain: string | undefined;
}) {
  const { branch, diffStat, pullRequests = [], costUsd } = item.details;
  const missing = item.details.missingPullRequests ?? [];
  const checks = checksLabel(item.details);
  const cost = costLabel(costUsd);
  const pulls = pullRequests.length + missing.length;
  if (!branch && !diffStat && !pulls && !checks && !cost) return null;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
      {pullRequests.map(({ url, number, state }) => {
        const href = safeHref(url, sandboxDomain);
        const label = `${pullRequestRepo(url)} PR #${number}${state === "open" ? "" : ` ${state}`}`;
        return (
          <span key={url} className="flex min-w-0 items-center gap-1">
            <GitPullRequest className="size-3.5 shrink-0" />
            {href ? (
              <a
                href={href}
                target="_blank"
                rel="noopener noreferrer"
                className={cn(
                  "min-w-0 py-3.5 font-medium text-foreground underline underline-offset-2 [overflow-wrap:anywhere] pointer-fine:py-0",
                  // Stacked links must not share their touch area.
                  pullRequests.length > 1 && "inline-block",
                )}
              >
                {label}
              </a>
            ) : (
              <span className="min-w-0 [overflow-wrap:anywhere]">{label}</span>
            )}
          </span>
        );
      })}
      {missing.length > 0 ? (
        <span className="min-w-0 text-warning [overflow-wrap:anywhere]">
          No pull request found: {missing.map(repoLabel).join(", ")}
        </span>
      ) : null}
      {checks ? <Badge variant={checks.variant}>{checks.text}</Badge> : null}
      {branch ? (
        <span className="flex min-w-0 items-center gap-1 font-mono">
          <GitBranch className="size-3 shrink-0" />
          <span className="min-w-0 break-all">{branch}</span>
        </span>
      ) : null}
      {diffStat ? <span>{diffStat.trim()}</span> : null}
      {cost ? <span className="tabular-nums">{cost}</span> : null}
    </div>
  );
}

/**
 * One inbox item, handled in place: every kind shows what is needed to decide
 * and its actions. The content is frozen once the person starts on it, so
 * what they answer is what they read; a newer revision asks to be read first.
 * What they typed stays until sent or discarded, even once the item closed.
 */
export function InboxItem({
  item: latest,
  mine,
  showProject = true,
  defaultExpanded = false,
}: {
  item: InboxItemView;
  /** Waits on the signed-in person, so there is nothing to claim. */
  mine: boolean;
  showProject?: boolean;
  defaultExpanded?: boolean;
}) {
  const navigate = useNavigate();
  const sandboxDomain = useSandboxDomain();
  const { project, otherOwner } = useItemProject(latest);
  const answerItem = useAnswerItem();
  const claim = useClaimItem();
  const dismiss = useDismissItem();
  const root = useRef<HTMLElement>(null);
  const draft = useInboxDrafts().get(latest.id);
  const [frozen, setFrozen] = useState<InboxItemView | undefined>(
    draft?.item ?? (defaultExpanded ? latest : undefined),
  );
  // A report stays folded, so its questions are in sight.
  const [expanded, setExpanded] = useState(
    !latest.details.report && (defaultExpanded || draft !== undefined),
  );
  const [writing, setWriting] = useState(!!draft?.text);
  const [dismissOpen, setDismissOpen] = useState(false);
  const [refused, setRefused] = useState(false);
  const [errorShown, setErrorShown] = useState(false);
  const doc = useRef<HTMLDivElement>(null);

  const item = frozen ?? latest;
  const values = draft?.values ?? {};
  const unsent = draft !== undefined && hasUnsentText(draft);
  const outdated = latest.revision > item.revision;
  const failure =
    item.kind === "failure" ? failureWords(item.details) : undefined;
  const kind = failure?.mild
    ? { ...KINDS.failure, label: failure.label, className: "text-warning" }
    : KINDS[item.kind];
  // A brief is approved as written: nothing in it may be invisible.
  const shown = item.details.proposedChecks ? markHidden : String;
  const body = shown(item.body);
  // A question's title is its first line, cut short: a one-line question
  // reads better whole.
  const report = item.details.report === true;
  const heading =
    item.kind === "question" && !report && body && !body.includes("\n")
      ? body
      : shown(item.title);
  const overBudget =
    item.kind === "failure" &&
    project?.budgetUsd !== undefined &&
    (project.costUsd ?? 0) >= project.budgetUsd;
  const fields = item.kind === "question" ? (item.details.fields ?? []) : [];
  const readyValues = answerValues(fields, values);
  const review = item.kind === "review";
  const answered = Object.keys(readyValues ?? {}).length;
  const several = report && fields.length > 1;
  // Without checks to approve, a review is the coordinator asking something.
  const label = several
    ? `${fields.length} questions`
    : review && !item.details.proposedChecks
      ? "Question"
      : item.details.afterComments
        ? "New version, after your comments"
        : kind.label;
  const long = item.body.length > LONG_BODY || item.body.split("\n").length > 6;
  // A question is read in full: it asks for a decision. A report isn't one.
  const folded =
    !expanded && (review || (long && (item.kind !== "question" || report)));
  const pending = answerItem.isPending;
  const offerPullRequest =
    item.details.offerPullRequest && !item.details.pullRequests?.length;
  // The list can drop the item before its own answer comes back.
  const closed = latest.status !== "open" && !pending;
  // A launch that failed has no session to talk to.
  const canRetry = project?.status !== "failed";
  const openPulls = (item.details.pullRequests ?? []).flatMap(
    ({ url, state }) => {
      const href = state === "open" && safeHref(url, sandboxDomain);
      return href ? [{ url, href }] : [];
    },
  );
  const repo = project?.repoUrl
    ? `${repoLabel(project.repoUrl)}${project.otherRepos ? ` +${project.otherRepos}` : ""}`
    : undefined;
  const writtenOrPicked =
    !!draft?.text ||
    Object.values(values).some((v) => typeof v === "boolean" || v.length > 0);

  // A row that leaves while focused hands the focus on, so j and k go on.
  useLayoutEffect(() => {
    const row = root.current;
    return () => {
      if (row !== document.activeElement) return;
      const next = row?.nextElementSibling ?? row?.previousElementSibling;
      if (next instanceof HTMLElement) next.focus();
    };
  }, []);

  const answer = (value: InboxAnswer) => {
    // The button pressed is disabled while sending, which drops the focus.
    if (root.current?.contains(document.activeElement)) root.current.focus();
    setRefused(false);
    answerItem.mutate(
      { id: item.id, revision: item.revision, answer: value },
      {
        onError: (error) =>
          setRefused(error instanceof ApiError && error.status === 409),
      },
    );
  };

  const sendFields = () => {
    if (readyValues && !pending && !closed) {
      answer({ kind: "fields", values: readyValues });
    }
  };

  const showLatest = () => {
    setFrozen(latest);
    // Options are numbered: the same id can now be another proposal.
    if (draft) updateInboxDraft(latest, { optionId: undefined });
  };

  // Refused because it changed: the new version is what there is to answer.
  useEffect(() => {
    if (refused && outdated && !closed) showLatest();
  });

  function open() {
    setExpanded(true);
    setFrozen((current) => current ?? latest);
  }

  function onKeyDown(event: KeyboardEvent) {
    if (event.key === "Escape" && event.target !== root.current) {
      root.current?.focus();
    } else if (event.key === "Enter" && event.target === root.current) {
      event.preventDefault();
      open();
      requestAnimationFrame(() =>
        root.current
          ?.querySelector<HTMLElement>(
            "[data-actions] button, [data-actions] textarea",
          )
          // Or it scrolls past the document to decide on.
          ?.focus({ preventScroll: true }),
      );
    }
  }

  const openPullRequest = () =>
    answer({ kind: "message", text: OPEN_PULL_REQUEST });

  const goTo = [
    // The questions stay unanswered: not while there are answers to send.
    ...(report && offerPullRequest && !readyValues && !pending && !closed
      ? [
          {
            key: "pull-request",
            label: "Open a pull request",
            icon: <GitPullRequest />,
            onSelect: openPullRequest,
          },
        ]
      : []),
    ...(item.sandboxId
      ? [
          {
            key: "sandbox",
            label: "Go to sandbox",
            icon: <Box />,
            onSelect: () =>
              navigate({
                to: "/sandboxes/$sandboxId",
                params: { sandboxId: item.sandboxId ?? "" },
              }),
          },
        ]
      : []),
    ...(item.kind === "result" || report || closed
      ? []
      : [
          {
            key: "dismiss",
            label: "Dismiss",
            icon: <X />,
            onSelect: () => setDismissOpen(true),
          },
        ]),
  ];

  return (
    <article
      ref={root}
      tabIndex={-1}
      data-inbox-id={item.id}
      aria-label={`${label}: ${item.title}`}
      onKeyDown={onKeyDown}
      onFocus={(event) => {
        if (event.target !== root.current) {
          setFrozen((current) => current ?? latest);
        }
      }}
      className="scroll-mt-20 space-y-3 rounded-lg border bg-card p-3 focus:outline-hidden focus:ring-2 focus:ring-foreground/40 sm:p-4"
    >
      <div className="flex items-start gap-2.5">
        <kind.icon className={cn("mt-0.5 size-4 shrink-0", kind.className)} />
        <div className="min-w-0 flex-1 space-y-0.5">
          <h3 className="text-base font-medium leading-snug [overflow-wrap:anywhere]">
            {heading}
          </h3>
          <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
            {label}
            {showProject && repo ? ` · ${repo}` : null}
            {showProject && item.projectId ? (
              <>
                {" · "}
                <Link
                  to="/projects/$projectId"
                  params={{ projectId: item.projectId }}
                  className="-my-3 inline-block py-3 font-medium text-foreground underline underline-offset-2 pointer-fine:my-0 pointer-fine:py-0"
                >
                  {item.projectTitle && item.projectTitle !== item.title
                    ? item.projectTitle
                    : "Open project"}
                </Link>
              </>
            ) : null}
            {mine ? null : ` · waiting on ${item.ownerName}`}
            {` · ${formatRelativeTime(item.updatedAt)}`}
          </p>
        </div>
        <OverflowMenu items={goTo} />
      </div>

      <ConfirmDialog
        open={dismissOpen}
        onOpenChange={setDismissOpen}
        title="Dismiss without answering?"
        description={`It leaves ${mine ? "your" : `${item.ownerName}'s`} inbox for good. ${dismissEffect(item)}`}
        confirmLabel="Dismiss"
        onConfirm={() => dismiss.mutateAsync(item.id)}
      />

      {closed && unsent ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-warning/15 px-3 py-2 text-sm text-warning">
          <span>This is closed. What you wrote here wasn't sent.</span>
          <Button
            variant="outline"
            size="touch"
            onClick={() => clearInboxDraft(item.id)}
          >
            Discard
          </Button>
        </div>
      ) : outdated ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-warning/15 px-3 py-2 text-sm text-warning">
          <span>This changed while you were reading.</span>
          <Button variant="outline" size="touch" onClick={showLatest}>
            Show the new version
          </Button>
        </div>
      ) : refused ? (
        <p
          role="alert"
          className="rounded-md bg-warning/15 px-3 py-2 text-sm text-warning"
        >
          Your answer wasn't sent: this changed first. Read this version and
          answer again. What you typed is still here.
        </p>
      ) : null}

      <Facts item={item} sandboxDomain={sandboxDomain} />

      {failure?.summary ? (
        <div>
          <p className="text-sm text-danger">{failure.summary}</p>
          <Button
            variant="link"
            size="touch"
            className="-ml-4 text-muted-foreground"
            aria-expanded={errorShown}
            onClick={() => setErrorShown((shown) => !shown)}
          >
            {errorShown ? "Hide the error" : "Show the error"}
          </Button>
          {errorShown ? (
            <p className="whitespace-pre-wrap font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">
              {body}
            </p>
          ) : null}
        </div>
      ) : body && body.trim() !== heading.trim() ? (
        <div className="space-y-1">
          <div
            ref={doc}
            inert={folded}
            className={cn(
              folded &&
                "max-h-28 overflow-hidden [mask-image:linear-gradient(black_50%,transparent)]",
            )}
          >
            <Markdown
              text={body}
              sandboxDomain={sandboxDomain}
              className={cn(
                "max-w-[75ch]",
                failure && !failure.mild && "text-danger",
              )}
            />
          </div>
          {folded && !review ? (
            <Button
              variant="link"
              size="touch"
              className="-ml-4 text-muted-foreground"
              onClick={open}
            >
              Read all
            </Button>
          ) : null}
        </div>
      ) : null}

      {item.details.editedOthersTests?.length ? (
        <p className="flex items-start gap-2 text-sm text-warning">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" />
          <span className="[overflow-wrap:anywhere]">
            A merge fix changed tests another session wrote:{" "}
            {item.details.editedOthersTests.join(", ")}
          </span>
        </p>
      ) : null}

      {!closed || unsent ? (
        <div
          data-actions
          className={cn("space-y-3", report && body && "border-t pt-3")}
        >
          {otherOwner && !closed && !(review && !expanded) ? (
            <p className="text-xs text-warning">
              What you send runs with {otherOwner}'s git credentials.
            </p>
          ) : null}

          {writing && overBudget && project && !draft?.text ? (
            <BudgetForm
              project={project}
              suggested={Math.ceil((project.budgetUsd ?? 0) * 2)}
              submitLabel="Raise and continue"
              onSaved={() => answer({ kind: "message", text: "Continue." })}
            />
          ) : review && expanded ? (
            <ReviewForm
              key={item.id}
              item={item}
              document={doc}
              draft={draft}
              pending={pending}
              closed={closed}
              outdated={outdated}
              refused={refused}
              onChange={(patch) => updateInboxDraft(item, patch)}
              onAnswer={answer}
            />
          ) : (
            <>
              {fields.length > 0 && (closed || !writing) ? (
                <QuestionFields
                  fields={fields}
                  values={values}
                  asked={report ? "" : item.body || item.title}
                  numbered={several}
                  locked={pending || closed}
                  onSend={sendFields}
                  onChange={(next) => {
                    updateInboxDraft(item, { values: next });
                    setFrozen((current) => current ?? latest);
                  }}
                />
              ) : null}
              {writing ? (
                <MessageBox
                  label="Message"
                  placeholder="What should it do next?"
                  text={draft?.text ?? failure?.prefill ?? ""}
                  onTextChange={(text) => updateInboxDraft(item, { text })}
                  autoFocus={draft?.text === undefined}
                  pending={pending}
                  closed={closed}
                  sendLabel={
                    failure && failure.action !== "Reply"
                      ? failure.action
                      : "Send"
                  }
                  onSend={(text) => answer({ kind: "message", text })}
                  onCancel={() => {
                    if (draft) updateInboxDraft(item, { text: undefined });
                    setWriting(false);
                  }}
                />
              ) : closed ? null : (
                <div className="flex flex-wrap items-center justify-end gap-2">
                  {mine ? null : (
                    <Button
                      variant="outline"
                      size="touch"
                      className="mr-auto"
                      loading={claim.isPending}
                      onClick={() => {
                        setFrozen(undefined);
                        claim.mutate(item.id);
                      }}
                    >
                      Claim
                    </Button>
                  )}
                  {report ? (
                    <>
                      {answered > 0 && answered < fields.length ? (
                        <p className="w-full text-right text-xs text-muted-foreground">
                          The others are left as they are.
                        </p>
                      ) : null}
                      <Button
                        variant="ghost"
                        size="touch"
                        loading={dismiss.isPending}
                        onClick={() =>
                          writtenOrPicked
                            ? setDismissOpen(true)
                            : dismiss.mutate(item.id)
                        }
                      >
                        Dismiss
                      </Button>
                      <Button
                        size="touch"
                        loading={pending}
                        disabled={!readyValues}
                        onClick={sendFields}
                      >
                        {several ? "Send answers" : "Send answer"}
                      </Button>
                    </>
                  ) : item.kind === "question" ? (
                    <>
                      <Button
                        variant={fields.length > 0 ? "ghost" : "default"}
                        size="touch"
                        onClick={() => setWriting(true)}
                      >
                        Write a reply
                      </Button>
                      {fields.length > 0 ? (
                        <Button
                          size="touch"
                          loading={pending}
                          disabled={!readyValues}
                          onClick={sendFields}
                        >
                          Send answer
                        </Button>
                      ) : null}
                    </>
                  ) : item.kind === "result" ? (
                    <>
                      <Button
                        variant="outline"
                        size="touch"
                        onClick={() => setWriting(true)}
                      >
                        Reply
                      </Button>
                      <Button
                        variant={
                          offerPullRequest || openPulls.length > 0
                            ? "ghost"
                            : "default"
                        }
                        size="touch"
                        loading={dismiss.isPending}
                        onClick={() => dismiss.mutate(item.id)}
                      >
                        Done
                      </Button>
                      {openPulls.map(({ url, href }) => (
                        <Button key={url} asChild size="touch">
                          <a
                            href={href}
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            <GitPullRequest />
                            {openPulls.length > 1
                              ? `Review ${pullRequestRepo(url)}`
                              : "Review on GitHub"}
                          </a>
                        </Button>
                      ))}
                      {offerPullRequest ? (
                        <Button
                          size="touch"
                          loading={pending}
                          onClick={openPullRequest}
                        >
                          Open a pull request
                        </Button>
                      ) : null}
                    </>
                  ) : failure ? (
                    canRetry ? (
                      <Button size="touch" onClick={() => setWriting(true)}>
                        {overBudget && failure.action !== "Reply"
                          ? "Raise budget"
                          : failure.action}
                      </Button>
                    ) : item.projectId && item.details.why !== "undelivered" ? (
                      <StartAgain projectId={item.projectId} />
                    ) : null
                  ) : (
                    <Button size="touch" onClick={open}>
                      Read and decide
                    </Button>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      ) : null}
    </article>
  );
}
