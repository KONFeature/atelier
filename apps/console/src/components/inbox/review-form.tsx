import type { InboxAnswer, InboxItemView } from "@atelier/spec";
import { useQuery } from "@tanstack/react-query";
import { MessageSquarePlus, X } from "lucide-react";
import { Fragment, type RefObject, useEffect, useState } from "react";
import { projectDetailQuery } from "@/api/queries/projects";
import { ChecksView, RepoName } from "@/components/projects/checks";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { MAX_QUOTES, QUOTE_CHARS, quoteOf, reviseComments } from "@/lib/inbox";
import type { InboxDraft } from "@/lib/inbox-drafts";
import { approvalWords } from "@/lib/mission";

/** Says that approving the plan starts the rounds. */
function MissionNote({ projectId }: { projectId: string }) {
  const { data: project } = useQuery(projectDetailQuery(projectId));
  // Between two rounds, a new brief starts nothing by itself. Once the mission
  // is over, it is worked on as in any project.
  return project?.mission && !project.missionOver && !project.rounds?.length ? (
    <p className="text-sm">{approvalWords(project.mission)}</p>
  ) : null;
}

/** The text selected inside `container`, if the selection is all in it. */
function useSelectionIn(container: RefObject<HTMLElement | null>) {
  const [selected, setSelected] = useState("");
  useEffect(() => {
    function onChange() {
      const selection = document.getSelection();
      const node = container.current;
      const inside =
        selection &&
        !selection.isCollapsed &&
        node?.contains(selection.anchorNode) &&
        node.contains(selection.focusNode);
      setSelected(inside ? selection.toString().trim() : "");
    }
    document.addEventListener("selectionchange", onChange);
    return () => document.removeEventListener("selectionchange", onChange);
  }, [container]);
  return selected;
}

/** Pick an option (or approve as is), or send the document back. */
export function ReviewForm({
  item,
  document: doc,
  draft,
  pending,
  closed,
  outdated,
  refused,
  refusal,
  onChange,
  onAnswer,
}: {
  item: InboxItemView;
  /** The element holding the document, to quote from. */
  document: RefObject<HTMLElement | null>;
  draft: InboxDraft | undefined;
  pending: boolean;
  closed: boolean;
  /** A newer version exists: this one can't be answered. */
  outdated: boolean;
  /** The last answer was refused because the item had changed. */
  refused: boolean;
  /** Why the server refused the last answer. */
  refusal: string | undefined;
  onChange: (patch: Pick<InboxDraft, "text" | "optionId" | "comments">) => void;
  onAnswer: (answer: InboxAnswer) => void;
}) {
  const options = item.details.options ?? [];
  const checks = item.details.proposedChecks;
  const others = checks?.others ?? [];
  const { data: project } = useQuery({
    ...projectDetailQuery(item.projectId ?? ""),
    enabled: others.length > 0 && item.projectId !== undefined,
  });
  const hasCommands = [checks, ...others].some(
    (of) => of?.setup || of?.commands.length,
  );
  const { optionId, text = "", comments = [] } = draft ?? {};
  const locked = pending || closed;
  const note = text.trim();
  const sent = reviseComments(comments, text);
  const quoting = comments.some((c) => c.text.trim());
  // An option gone from a newer version is no choice.
  const picked = options.some((o) => o.id === optionId) ? optionId : undefined;
  const selected = useSelectionIn(doc);
  const [added, setAdded] = useState<number>();

  function addQuote() {
    const key = (comments.at(-1)?.key ?? 0) + 1;
    setAdded(key);
    onChange({
      comments: [...comments, { key, quote: quoteOf(selected), text: "" }],
    });
    window.getSelection()?.removeAllRanges();
  }

  return (
    <div className="space-y-3">
      {item.details.replacesApproved ? (
        <p className="text-sm text-warning">
          This replaces the plan you approved. New build work waits until you
          approve.
        </p>
      ) : null}
      {options.length > 0 ? (
        <div className="flex flex-col gap-2">
          {options.map((option) => (
            <Button
              key={option.id}
              variant={picked === option.id ? "default" : "outline"}
              aria-pressed={picked === option.id}
              disabled={locked}
              onClick={() => onChange({ optionId: option.id })}
              className="h-auto min-h-11 justify-between whitespace-normal py-1.5 text-left pointer-fine:min-h-9"
            >
              <span className="min-w-0 [overflow-wrap:anywhere]">
                {option.label}
              </span>
              {option.recommended ? (
                <span className="shrink-0 text-xs opacity-70">Recommended</span>
              ) : null}
            </Button>
          ))}
        </div>
      ) : null}
      {checks ? (
        <div className="space-y-2 rounded-md border border-warning/40 p-3 text-sm">
          {others.length > 0 ? (
            <p>
              Approving lets this mission change {others.length + 1}{" "}
              repositories: <RepoName url={project?.repoUrl} />
              {others.map(({ repo }, index) => (
                <Fragment key={repo}>
                  {index === others.length - 1 ? " and " : ", "}
                  <RepoName url={repo} />
                </Fragment>
              ))}
              .
            </p>
          ) : null}
          <p>
            {hasCommands
              ? "The sandbox runs these commands once without waiting for you, to see what already fails. Once you approve, work is merged only when the others pass:"
              : "Approving puts no checks in place: merges aren't tested."}
          </p>
          {hasCommands || others.length > 0 ? (
            <ChecksView checks={checks} repo={project?.repoUrl} />
          ) : null}
        </div>
      ) : null}

      {checks && item.projectId ? (
        <MissionNote projectId={item.projectId} />
      ) : null}

      {comments.length > 0 ? (
        <ul className="space-y-3">
          {comments.map((comment) => (
            <li key={comment.key} className="space-y-1">
              <div className="flex items-start gap-1">
                <blockquote className="min-w-0 flex-1 self-center whitespace-pre-wrap border-l-2 pl-3 text-sm text-muted-foreground [overflow-wrap:anywhere]">
                  {comment.quote}
                </blockquote>
                {closed ? null : (
                  <Button
                    variant="ghost"
                    size="icon"
                    className="size-11 shrink-0 pointer-fine:size-9"
                    aria-label="Remove this comment"
                    disabled={pending}
                    onClick={() =>
                      onChange({
                        comments: comments.filter((c) => c.key !== comment.key),
                      })
                    }
                  >
                    <X />
                  </Button>
                )}
              </div>
              {comment.quote.length === QUOTE_CHARS &&
              comment.quote.endsWith("…") ? (
                <p className="text-xs text-warning">
                  Long selection: only the part above is sent.
                </p>
              ) : null}
              <Textarea
                rows={2}
                value={comment.text}
                readOnly={locked}
                autoFocus={comment.key === added}
                aria-label="Comment on this text"
                placeholder="Your comment on this text"
                onChange={(e) =>
                  onChange({
                    comments: comments.map((c) =>
                      c.key === comment.key
                        ? { ...c, text: e.target.value }
                        : c,
                    ),
                  })
                }
                className="font-sans text-[16px] pointer-fine:text-sm"
              />
            </li>
          ))}
        </ul>
      ) : null}

      <Textarea
        rows={2}
        value={text}
        readOnly={locked}
        aria-label="Comment"
        placeholder="Comment (needed to send it back)"
        onChange={(e) => onChange({ text: e.target.value })}
        className="font-sans text-[16px] pointer-fine:text-sm"
      />
      {closed ? null : (
        <>
          <p className="hidden text-xs text-muted-foreground pointer-fine:block">
            Select text in the document to comment on it.
          </p>
          {outdated ? (
            <p className="text-sm text-warning">
              Show the new version before answering.
            </p>
          ) : refused ? (
            <p className="text-sm text-warning">
              Not sent: this is a new version. Read it, then answer again.
            </p>
          ) : refusal ? (
            <p
              role="alert"
              className="text-sm text-warning [overflow-wrap:anywhere]"
            >
              {refusal}
            </p>
          ) : quoting ? (
            <p className="text-xs text-muted-foreground">
              Your comments go with “Send back”. Remove them to approve.
            </p>
          ) : null}
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              variant="outline"
              size="touch"
              disabled={sent.length === 0 || pending || outdated}
              onClick={() => onAnswer({ kind: "revise", comments: sent })}
            >
              Send back
              {sent.length > 1 ? ` (${sent.length} comments)` : null}
            </Button>
            <Button
              size="touch"
              loading={pending}
              disabled={outdated || quoting || (options.length > 0 && !picked)}
              onClick={() =>
                onAnswer({
                  kind: "approve",
                  ...(picked ? { optionId: picked } : {}),
                  ...(note ? { note } : {}),
                })
              }
            >
              {options.length > 0 ? "Choose this one" : "Approve"}
            </Button>
          </div>
        </>
      )}
      {selected && !locked && comments.length < MAX_QUOTES ? (
        <div className="pointer-events-none fixed inset-x-0 bottom-20 z-40 flex justify-center">
          <Button
            size="touch"
            className="pointer-events-auto shadow-lg"
            // Keep the selection while it is being pressed.
            onPointerDown={(e) => e.preventDefault()}
            onClick={addQuote}
          >
            <MessageSquarePlus />
            Comment on selection
          </Button>
        </div>
      ) : null}
    </div>
  );
}
