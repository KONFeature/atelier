import {
  PROJECT_LIMITS,
  type ProjectChecks,
  type ProjectDetail,
  type RepoChecks,
} from "@atelier/spec";
import { Plus, X } from "lucide-react";
import { useId, useState } from "react";
import { useSetProjectChecks } from "@/api/queries/projects";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import {
  checksDraft,
  draftedChecks,
  type RepoChecksDraft,
  repoLabel,
} from "@/lib/projects";
import { showHidden } from "@/lib/visible-text";

/** Text with its hidden characters named. */
function Marked({ text }: { text: string }) {
  let at = 0;
  return showHidden(text).map(({ text, mark }) => {
    const key = at++;
    return mark ? (
      <span key={key} className="rounded-sm bg-warning/25 text-warning">
        {text}
      </span>
    ) : (
      <span key={key}>{text}</span>
    );
  });
}

/** One command, in full and exactly: wrapped, never cut, hidden characters
 * named, and left to right whatever it holds. */
function Command({ command }: { command: string }) {
  return (
    <pre
      dir="ltr"
      className="whitespace-pre-wrap break-all rounded-md border bg-muted/40 p-2 font-mono text-xs leading-relaxed [unicode-bidi:bidi-override]"
    >
      <Marked text={command} />
    </pre>
  );
}

/** A repo's name, shown with the same care as a command. */
export function RepoName({ url }: { url: string | undefined }) {
  return url ? (
    <span
      dir="ltr"
      className="[overflow-wrap:anywhere] [unicode-bidi:isolate-override]"
    >
      <Marked text={repoLabel(url)} />
    </span>
  ) : (
    "the repository it was launched on"
  );
}

function commandsOf({ setup, commands }: RepoChecks) {
  return [
    ...(setup ? [{ label: "Setup", command: setup }] : []),
    ...commands.map((command, index) => ({
      label: `Check ${index + 1}`,
      command,
    })),
  ];
}

/** `repo` is the one the project was launched on. */
export function ChecksView({
  checks,
  repo,
}: {
  checks: ProjectChecks;
  repo: string | undefined;
}) {
  if (!checks.others) return <CommandList commands={commandsOf(checks)} />;
  return (
    <div className="space-y-4">
      {[{ ...checks, repo }, ...checks.others].map((of, index) => (
        <div key={index === 0 ? "" : of.repo} className="space-y-2">
          <h4 className="text-sm font-medium">
            <RepoName url={of.repo} />
          </h4>
          <CommandList commands={commandsOf(of)} />
        </div>
      ))}
    </div>
  );
}

export function CommandList({
  commands: all,
}: {
  commands: { label: string; command: string }[];
}) {
  const marked = all.some(({ command }) =>
    showHidden(command).some((segment) => segment.mark),
  );
  if (all.length === 0) {
    return <p className="text-sm text-muted-foreground">No commands.</p>;
  }
  return (
    <div className="space-y-2">
      {all.map(({ label, command }) => (
        <div key={label} className="space-y-1">
          <p className="text-xs text-muted-foreground">{label}</p>
          <Command command={command} />
        </div>
      ))}
      {marked ? (
        <p className="text-xs text-muted-foreground">
          Highlighted signs stand for characters you can't see: ↵ is a real line
          break.
        </p>
      ) : null}
    </div>
  );
}

export function CommandField({
  label,
  value,
  onChange,
  onRemove,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  onRemove?: () => void;
}) {
  const id = useId();
  // Line breaks show in a text box; anything else hidden doesn't.
  const hidden = showHidden(value).some(
    (s) => s.mark && s.text !== "↵" && s.text !== "⇥",
  );
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="text-xs text-muted-foreground">
        {label}
      </label>
      <div className="flex items-start gap-1">
        <Textarea
          id={id}
          rows={1}
          value={value}
          maxLength={PROJECT_LIMITS.commandChars}
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          onChange={(e) => onChange(e.target.value)}
          className="field-sizing-content min-h-11 text-[16px] pointer-fine:min-h-9 pointer-fine:text-xs"
        />
        {onRemove ? (
          <Button
            variant="ghost"
            size="icon"
            className="size-11 shrink-0 pointer-fine:size-9"
            aria-label={`Remove ${label.toLowerCase()}`}
            onClick={onRemove}
          >
            <X />
          </Button>
        ) : null}
      </div>
      {hidden ? <Command command={value} /> : null}
    </div>
  );
}

/** The setup and checks of one repo. */
function RepoFields({
  draft,
  onChange,
}: {
  draft: RepoChecksDraft;
  onChange: (draft: RepoChecksDraft) => void;
}) {
  const { setup, commands } = draft;
  const setCommands = (next: RepoChecksDraft["commands"]) =>
    onChange({ ...draft, commands: next });
  return (
    <>
      <CommandField
        label="Setup (runs first in each new copy of the code)"
        value={setup}
        onChange={(next) => onChange({ ...draft, setup: next })}
      />
      {commands.map(({ key, text }, index) => (
        <CommandField
          key={key}
          label={`Check ${index + 1}`}
          value={text}
          onChange={(next) =>
            setCommands(
              commands.map((c) => (c.key === key ? { key, text: next } : c)),
            )
          }
          onRemove={() => setCommands(commands.filter((c) => c.key !== key))}
        />
      ))}
      <Button
        variant="ghost"
        size="touch"
        className="-ml-2 px-2"
        disabled={commands.length >= PROJECT_LIMITS.checks}
        onClick={() =>
          setCommands([
            ...commands,
            { key: (commands.at(-1)?.key ?? -1) + 1, text: "" },
          ])
        }
      >
        <Plus />
        Add a check
      </Button>
    </>
  );
}

function ChecksForm({
  project,
  onDone,
}: {
  project: ProjectDetail;
  onDone: () => void;
}) {
  const save = useSetProjectChecks(project.id);
  const [from] = useState(() => JSON.stringify(project.checks ?? null));
  const [drafts, setDrafts] = useState(() => checksDraft(project.checks));
  const moved = JSON.stringify(project.checks ?? null) !== from;

  function submit() {
    save.mutate(draftedChecks(drafts), { onSuccess: onDone });
  }

  return (
    <div className="space-y-3">
      {moved ? (
        <p className="text-sm text-warning">
          The checks changed while you were editing. Saving replaces them, and
          removes any repository added since.
        </p>
      ) : null}
      {drafts.length === 1 ? (
        <RepoFields draft={drafts[0]} onChange={(next) => setDrafts([next])} />
      ) : (
        drafts.map((draft, index) => (
          <fieldset key={draft.repo ?? ""} className="min-w-0 space-y-3">
            <legend className="mb-2 text-sm font-medium">
              <RepoName url={draft.repo ?? project.repoUrl} />
            </legend>
            <RepoFields
              draft={draft}
              onChange={(next) =>
                setDrafts(
                  (all) =>
                    all.map((d, i) => (i === index ? next : d)) as typeof all,
                )
              }
            />
          </fieldset>
        ))
      )}
      <p className="text-xs text-muted-foreground">
        Saving puts these commands in force. It doesn't approve the brief.
      </p>
      <div className="flex justify-end gap-2">
        <Button variant="ghost" size="touch" onClick={onDone}>
          Cancel
        </Button>
        <Button size="touch" loading={save.isPending} onClick={submit}>
          Save checks
        </Button>
      </div>
    </div>
  );
}

/** The checks in force, and the person's way to change them. */
export function Checks({ project }: { project: ProjectDetail }) {
  const [editing, setEditing] = useState(false);
  if (editing) {
    return <ChecksForm project={project} onDone={() => setEditing(false)} />;
  }
  return (
    <div className="space-y-2">
      {project.checks ? (
        <ChecksView checks={project.checks} repo={project.repoUrl} />
      ) : (
        <p className="text-sm text-muted-foreground">
          None yet. Approving a brief sets them.
        </p>
      )}
      <Button variant="outline" size="touch" onClick={() => setEditing(true)}>
        Edit checks
      </Button>
    </div>
  );
}
