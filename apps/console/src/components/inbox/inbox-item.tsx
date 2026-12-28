import type { InboxAnswer, InboxItemView, InboxKind } from "@atelier/spec";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  AlertTriangle,
  Box,
  CheckCircle2,
  CircleHelp,
  FileText,
  FolderOpen,
  GitBranch,
  GitPullRequest,
  type LucideIcon,
  X,
} from "lucide-react";
import { type KeyboardEvent, useRef, useState } from "react";
import { currentUserQuery } from "@/api/queries/auth";
import {
  useAnswerItem,
  useClaimItem,
  useDismissItem,
} from "@/api/queries/inbox";
import { projectsListQuery } from "@/api/queries/projects";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { QuestionFields } from "@/components/inbox/question-form";
import { Markdown } from "@/components/markdown";
import { MessageBox } from "@/components/message-box";
import { BudgetForm } from "@/components/projects/budget-form";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { OverflowMenu } from "@/components/ui/overflow-menu";
import { Textarea } from "@/components/ui/textarea";
import { useSandboxDomain } from "@/hooks/use-sandbox-domain";
import { formatRelativeTime } from "@/lib/formatters";
import { answerValues, checksLabel, costLabel } from "@/lib/inbox";
import {
  clearInboxDraft,
  hasUnsentText,
  type InboxDraft,
  updateInboxDraft,
  useInboxDrafts,
} from "@/lib/inbox-drafts";
import { safeHref } from "@/lib/safe-link";
import { cn } from "@/lib/utils";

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
  const { branch, diffStat, pullRequest, costUsd } = item.details;
  const checks = checksLabel(item.details);
  const cost = costLabel(costUsd);
  if (!branch && !diffStat && !pullRequest && !checks && !cost) return null;
  const prHref = pullRequest && safeHref(pullRequest.url, sandboxDomain);
  const prLabel = pullRequest
    ? `PR #${pullRequest.number}${pullRequest.state === "open" ? "" : ` ${pullRequest.state}`}`
    : "";
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
      {pullRequest ? (
        <span className="flex items-center gap-1">
          <GitPullRequest className="size-3.5 shrink-0" />
          {prHref ? (
            <a
              href={prHref}
              target="_blank"
              rel="noopener noreferrer"
              className="py-3.5 font-medium text-foreground underline underline-offset-2 pointer-fine:py-0"
            >
              {prLabel}
            </a>
          ) : (
            prLabel
          )}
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

/** Pick an option (or approve as is), or send the document back. */
function ReviewForm({
  item,
  draft,
  pending,
  closed,
  onChange,
  onAnswer,
}: {
  item: InboxItemView;
  draft: InboxDraft | undefined;
  pending: boolean;
  closed: boolean;
  onChange: (patch: Pick<InboxDraft, "text" | "optionId">) => void;
  onAnswer: (answer: InboxAnswer) => void;
}) {
  const options = item.details.options ?? [];
  const commands = [
    ...(item.details.proposedChecks?.setup
      ? [item.details.proposedChecks.setup]
      : []),
    ...(item.details.proposedChecks?.commands ?? []),
  ];
  const { optionId, text = "" } = draft ?? {};
  const locked = pending || closed;
  const comment = text.trim();
  // An option gone from a newer version is no choice.
  const picked = options.some((o) => o.id === optionId) ? optionId : undefined;

  return (
    <div className="space-y-3">
      {options.length > 0 ? (
        <div className="flex flex-col gap-2">
          {options.map((option) => (
            <Button
              key={option.id}
              variant={picked === option.id ? "default" : "outline"}
              aria-pressed={picked === option.id}
              disabled={locked}
              onClick={() => onChange({ optionId: option.id })}
              className="h-auto min-h-11 justify-between whitespace-normal text-left pointer-fine:min-h-9"
            >
              {option.label}
              {option.recommended ? (
                <span className="shrink-0 text-xs opacity-70">Recommended</span>
              ) : null}
            </Button>
          ))}
        </div>
      ) : null}
      {commands.length > 0 ? (
        <div className="space-y-1.5 rounded-md border border-warning/40 p-3 text-sm">
          <p>Approving lets these commands run in the sandbox:</p>
          <pre className="whitespace-pre-wrap break-all font-mono text-xs">
            {commands.join("\n")}
          </pre>
        </div>
      ) : null}
      <Textarea
        rows={2}
        value={text}
        readOnly={locked}
        aria-label="Comment"
        placeholder="Comment (needed to ask for changes)"
        onChange={(e) => onChange({ text: e.target.value })}
        className="font-sans text-[16px] pointer-fine:text-sm"
      />
      {closed ? null : (
        <div className="flex flex-wrap justify-end gap-2">
          <Button
            variant="outline"
            size="touch"
            disabled={!comment || pending}
            onClick={() =>
              onAnswer({ kind: "revise", comments: [{ text: comment }] })
            }
          >
            Ask for changes
          </Button>
          <Button
            size="touch"
            loading={pending}
            disabled={options.length > 0 && !picked}
            onClick={() =>
              onAnswer({
                kind: "approve",
                ...(picked ? { optionId: picked } : {}),
                ...(comment ? { note: comment } : {}),
              })
            }
          >
            {options.length > 0 ? "Go with this one" : "Approve"}
          </Button>
        </div>
      )}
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
  const [expanded, setExpanded] = useState(
    defaultExpanded || draft !== undefined,
  );
  const [writing, setWriting] = useState(!!draft?.text);
  const [dismissOpen, setDismissOpen] = useState(false);

  const item = frozen ?? latest;
  const values = draft?.values ?? {};
  const unsent = draft !== undefined && hasUnsentText(draft);
  const outdated = latest.revision > item.revision;
  const kind = KINDS[item.kind];
  // A question's title is its first line, cut short: a one-line question
  // reads better whole.
  const heading =
    item.kind === "question" && item.body && !item.body.includes("\n")
      ? item.body
      : item.title;
  const overBudget =
    item.kind === "failure" &&
    project?.budgetUsd !== undefined &&
    (project.costUsd ?? 0) >= project.budgetUsd;
  const fields = item.kind === "question" ? (item.details.fields ?? []) : [];
  const readyValues = answerValues(fields, values);
  const review = item.kind === "review";
  const long = item.body.length > LONG_BODY || item.body.split("\n").length > 6;
  // A question is read in full: it asks for a decision.
  const folded = !expanded && (review || (long && item.kind !== "question"));
  const pending = answerItem.isPending;
  // The list can drop the item before its own answer comes back.
  const closed = latest.status !== "open" && !pending;
  // A launch that failed has no session to talk to.
  const canRetry = project?.status !== "failed";

  const answer = (value: InboxAnswer) =>
    answerItem.mutate({
      id: item.id,
      revision: item.revision,
      answer: value,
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
          ?.focus(),
      );
    }
  }

  const goTo = [
    ...(item.projectId && showProject
      ? [
          {
            key: "project",
            label: "Open project",
            icon: <FolderOpen />,
            onSelect: () =>
              navigate({
                to: "/projects/$projectId",
                params: { projectId: item.projectId ?? "" },
              }),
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
    ...(item.kind === "result" || closed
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
      aria-label={`${kind.label}: ${item.title}`}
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
            {kind.label}
            {showProject &&
            item.projectTitle &&
            item.projectTitle !== item.title ? (
              <>
                {" · "}
                {item.projectId ? (
                  <Link
                    to="/projects/$projectId"
                    params={{ projectId: item.projectId }}
                    className="underline-offset-2 hover:underline"
                  >
                    {item.projectTitle}
                  </Link>
                ) : (
                  item.projectTitle
                )}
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
        description={`It leaves ${mine ? "your" : `${item.ownerName}'s`} inbox for good, and the agent hears nothing back.`}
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
          <Button
            variant="outline"
            size="touch"
            onClick={() => {
              setFrozen(latest);
              if (draft) updateInboxDraft(latest, {});
            }}
          >
            Show the new version
          </Button>
        </div>
      ) : null}

      <Facts item={item} sandboxDomain={sandboxDomain} />

      {item.body && item.body.trim() !== heading.trim() ? (
        <div className="space-y-1">
          <div
            inert={folded}
            className={cn(
              folded &&
                "max-h-28 overflow-hidden [mask-image:linear-gradient(black_50%,transparent)]",
            )}
          >
            <Markdown
              text={item.body}
              sandboxDomain={sandboxDomain}
              className={cn(
                "max-w-[75ch]",
                item.kind === "failure" && "text-danger",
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
        <div data-actions className="space-y-3">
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
              item={item}
              draft={draft}
              pending={pending}
              closed={closed}
              onChange={(patch) => updateInboxDraft(item, patch)}
              onAnswer={answer}
            />
          ) : (
            <>
              {fields.length > 0 && (closed || !writing) ? (
                <QuestionFields
                  fields={fields}
                  values={values}
                  asked={item.body || item.title}
                  locked={pending || closed}
                  onChange={(next) => {
                    updateInboxDraft(item, { values: next });
                    setFrozen((current) => current ?? latest);
                  }}
                />
              ) : null}
              {writing ? (
                <MessageBox
                  label={item.kind === "failure" ? "Retry message" : "Message"}
                  placeholder="What should it do next?"
                  text={
                    draft?.text ?? (item.kind === "failure" ? "Try again." : "")
                  }
                  onTextChange={(text) => updateInboxDraft(item, { text })}
                  autoFocus={draft?.text === undefined}
                  pending={pending}
                  closed={closed}
                  sendLabel={item.kind === "failure" ? "Retry" : "Send"}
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
                  {item.kind === "question" ? (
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
                          onClick={() => {
                            if (readyValues) {
                              answer({ kind: "fields", values: readyValues });
                            }
                          }}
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
                        Follow up
                      </Button>
                      <Button
                        size="touch"
                        loading={dismiss.isPending}
                        onClick={() => dismiss.mutate(item.id)}
                      >
                        Done
                      </Button>
                    </>
                  ) : item.kind === "failure" ? (
                    canRetry ? (
                      <Button size="touch" onClick={() => setWriting(true)}>
                        {overBudget ? "Raise budget" : "Retry"}
                      </Button>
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
