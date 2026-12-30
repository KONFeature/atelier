import {
  PROJECT_LIMITS,
  type ProjectDetail,
  type ProjectMission,
} from "@atelier/spec";
import { type FormEvent, useId, useState } from "react";
import { useSetProjectMission } from "@/api/queries/projects";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { CommandField, CommandList } from "@/components/projects/checks";
import { Badge, type BadgeVariant } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { CollapsibleSection } from "@/components/ui/collapsible-section";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { formatDateTime } from "@/lib/formatters";
import {
  changeWords,
  formatValue,
  missionDraft,
  type Round,
  readMission,
  readRounds,
  reportCosts,
  SCHEDULES,
  triggerWords,
} from "@/lib/mission";
import { isFinished } from "@/lib/projects";
import { markHidden } from "@/lib/visible-text";

const FIELD = "h-11 text-[16px] pointer-fine:h-9 pointer-fine:text-sm";
const SHOWN = 5;

const OUTCOMES: Record<
  NonNullable<Round["outcome"]>,
  { label: string; variant: BadgeVariant }
> = {
  baseline: { label: "Starting point", variant: "neutral" },
  kept: { label: "Kept", variant: "success" },
  dropped: { label: "Dropped", variant: "warning" },
  done: { label: "Done", variant: "success" },
};

const AFTER_APPROVAL = "Rounds start once the brief is approved.";

function Budget({
  project: { budgetUsd, sessions },
  measured,
}: {
  project: Pick<ProjectDetail, "budgetUsd" | "sessions">;
  measured: boolean;
}) {
  const share = measured
    ? " No round starts once 80% is spent: the last fifth pays for the review and the pull request."
    : "";
  return budgetUsd && reportCosts(sessions) ? (
    <p className="text-sm text-muted-foreground">
      Budget: ${budgetUsd}, counted from the costs that sessions report.
      {share}
    </p>
  ) : (
    <p className="rounded-md bg-warning/15 px-3 py-2 text-sm text-warning">
      {budgetUsd
        ? `Budget: $${budgetUsd}, but some sessions report no cost, so more than that can be spent.${share}`
        : "No budget: rounds run unattended and can spend without limit. You can set one under Budget."}
    </p>
  );
}

function MissionForm({
  project,
  onDone,
}: {
  project: ProjectDetail;
  onDone: () => void;
}) {
  const id = useId();
  const save = useSetProjectMission(project.id);
  const [from] = useState(() => JSON.stringify(project.mission ?? null));
  const [draft, setDraft] = useState(() => missionDraft(project.mission));
  const set = (change: Partial<typeof draft>) =>
    setDraft((current) => ({ ...current, ...change }));
  const read = readMission(draft);
  const moved = JSON.stringify(project.mission ?? null) !== from;

  function submit(event: FormEvent) {
    event.preventDefault();
    if ("mission" in read) save.mutate(read.mission, { onSuccess: onDone });
  }

  return (
    <form onSubmit={submit} className="space-y-4">
      {moved ? (
        <p className="text-sm text-warning">
          The settings changed while you were editing. Saving replaces them.
        </p>
      ) : null}
      <p className="text-sm text-muted-foreground">
        Work is merged only when the number improves; without a measure, each
        round does the brief again.
        {project.approvedAt ? "" : ` ${AFTER_APPROVAL}`}
      </p>
      <div className="space-y-1">
        <Label htmlFor={`${id}when`}>When a round starts</Label>
        <NativeSelect
          id={`${id}when`}
          value={draft.when}
          onChange={(e) => set({ when: e.target.value })}
          className="h-11 pointer-fine:h-9"
        >
          {SCHEDULES.map(({ expression, label }) => (
            <option key={expression} value={expression}>
              {label}
            </option>
          ))}
          <option value="cron">Another schedule (cron)</option>
          <option value="after-run">Some time after the last round ends</option>
        </NativeSelect>
        {draft.when === "after-run" ? null : (
          <p className="text-xs text-muted-foreground">
            Schedules are in UTC: 9:00 is{" "}
            {new Date(new Date().setUTCHours(9, 0)).toLocaleTimeString([], {
              timeStyle: "short",
            })}{" "}
            for you today.
          </p>
        )}
      </div>
      {draft.when === "cron" ? (
        <div className="space-y-1">
          <Label htmlFor={`${id}cron`}>Cron expression</Label>
          <Input
            id={`${id}cron`}
            value={draft.cron}
            maxLength={100}
            placeholder="30 6 * * *"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            onChange={(e) => set({ cron: e.target.value })}
            className={`font-mono ${FIELD}`}
          />
        </div>
      ) : null}
      {draft.when === "after-run" ? (
        <div className="space-y-1">
          <Label htmlFor={`${id}minutes`}>
            Minutes to wait ({PROJECT_LIMITS.missionMinMinutes} at least)
          </Label>
          <Input
            id={`${id}minutes`}
            inputMode="numeric"
            value={draft.minutes}
            onChange={(e) => set({ minutes: e.target.value })}
            className={FIELD}
          />
        </div>
      ) : null}
      <CommandField
        label="Measure (optional): a command that prints one number on its last line"
        value={draft.command}
        onChange={(command) => set({ command })}
      />
      {draft.command.trim() ? (
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor={`${id}better`}>Better is</Label>
            <NativeSelect
              id={`${id}better`}
              value={draft.better}
              onChange={(e) =>
                set({ better: e.target.value as typeof draft.better })
              }
              className="h-11 pointer-fine:h-9"
            >
              <option value="lower">A lower number</option>
              <option value="higher">A higher number</option>
            </NativeSelect>
          </div>
          <div className="space-y-1">
            <Label htmlFor={`${id}target`}>Target (optional)</Label>
            <Input
              id={`${id}target`}
              inputMode="decimal"
              autoComplete="off"
              value={draft.target}
              onChange={(e) => set({ target: e.target.value })}
              className={FIELD}
            />
          </div>
        </div>
      ) : null}
      <div className="space-y-1">
        <Label htmlFor={`${id}rounds`}>
          How many rounds (1 to {PROJECT_LIMITS.missionMaxAttempts})
        </Label>
        <Input
          id={`${id}rounds`}
          inputMode="numeric"
          value={draft.rounds}
          onChange={(e) => set({ rounds: e.target.value })}
          className={FIELD}
        />
      </div>
      <Budget project={project} measured={draft.command.trim() !== ""} />
      {"problem" in read ? (
        <p className="text-sm text-warning">{read.problem}</p>
      ) : null}
      {save.error ? (
        <p
          role="alert"
          className="text-sm text-danger [overflow-wrap:anywhere]"
        >
          {save.error.message}
        </p>
      ) : null}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" size="touch" onClick={onDone}>
          Cancel
        </Button>
        <Button
          type="submit"
          size="touch"
          loading={save.isPending}
          disabled={"problem" in read}
        >
          Save
        </Button>
      </div>
    </form>
  );
}

/** Kept values are dots and dropped ones crosses; the dashed line is the
 * target. */
function Chart({ rounds, target }: { rounds: Round[]; target?: number }) {
  const points = rounds.filter((round) => round.value !== undefined);
  if (points.length < 2) return null;
  const values = points.map((round) => round.value as number);
  if (target !== undefined) values.push(target);
  const low = Math.min(...values);
  const span = Math.max(...values) - low || 1;
  const y = (value: number) => 70 - ((value - low) / span) * 60;
  return (
    <figure className="space-y-1">
      <svg
        role="img"
        aria-label="Values by round, listed below"
        width="100%"
        height="80"
        className="overflow-visible"
      >
        {target === undefined ? null : (
          <line
            x1="0"
            x2="100%"
            y1={y(target)}
            y2={y(target)}
            strokeDasharray="4 4"
            className="stroke-muted-foreground"
          />
        )}
        {points.map((round, index) => (
          <text
            key={round.number}
            x={`${3 + (94 * index) / (points.length - 1)}%`}
            y={y(round.value as number)}
            textAnchor="middle"
            dominantBaseline="central"
            className={
              round.outcome === "dropped"
                ? "fill-muted-foreground text-base"
                : "fill-foreground text-sm"
            }
          >
            {round.outcome === "dropped" ? "×" : "●"}
          </text>
        ))}
      </svg>
      <figcaption className="text-xs text-muted-foreground">
        ● kept or starting point, × dropped
        {target === undefined ? "" : ", dashed line: target"}
      </figcaption>
    </figure>
  );
}

function RoundRow({
  round,
  better,
}: {
  round: Round;
  better: NonNullable<ProjectMission["measure"]>["better"] | undefined;
}) {
  const outcome = round.outcome
    ? OUTCOMES[round.outcome]
    : { label: "Running", variant: "info" as const };
  return (
    <li className="space-y-1 p-3 sm:px-4">
      <div className="flex items-center gap-2">
        <span className="shrink-0 text-sm font-medium">
          {round.number === 0 ? "Before round 1" : `Round ${round.number}`}
        </span>
        <span dir="auto" className="min-w-0 flex-1 truncate text-sm">
          {round.title ? markHidden(round.title).replace(/\s+/g, " ") : ""}
        </span>
        <Badge variant={outcome.variant} className="shrink-0">
          {outcome.label}
        </Badge>
      </div>
      {round.value !== undefined ? (
        <p className="text-sm tabular-nums">
          {formatValue(round.value)}
          {round.number > 0 && round.toBeat !== undefined ? (
            <span className="text-muted-foreground">
              {" "}
              ({changeWords(round.value, round.toBeat, better)}, against{" "}
              {formatValue(round.toBeat)})
            </span>
          ) : null}
        </p>
      ) : null}
      {round.reason ? (
        <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
          {round.reason}
        </p>
      ) : null}
    </li>
  );
}

function MissionView({
  project,
  mission,
  onEdit,
}: {
  project: ProjectDetail;
  mission: ProjectMission;
  onEdit: () => void;
}) {
  const remove = useSetProjectMission(project.id);
  const [removing, setRemoving] = useState(false);
  const [all, setAll] = useState(false);
  const { rounds, toBeat } = readRounds(project.rounds ?? []);
  const { measure } = mission;
  const done = rounds.filter((r) => r.number > 0 && r.outcome).length;
  const latest = [...rounds].reverse();
  const facts = [
    ["Starts", triggerWords(mission.trigger)],
    ...(project.nextRunAt && !isFinished(project.status)
      ? [["Next round", formatDateTime(project.nextRunAt)]]
      : []),
    ["Rounds done", `${done} of ${mission.maxAttempts}`],
    ...(measure
      ? [
          [
            "Number to beat",
            `${toBeat === undefined ? "Not measured yet" : formatValue(toBeat)} (${measure.better} is better)`,
          ],
          ...(measure.target === undefined
            ? []
            : [["Target", formatValue(measure.target)]]),
        ]
      : []),
  ] as [string, string][];
  return (
    <div className="space-y-3">
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
        {facts.map(([term, value]) => (
          <div key={term} className="contents">
            <dt className="text-muted-foreground">{term}</dt>
            <dd className="[overflow-wrap:anywhere]">{value}</dd>
          </div>
        ))}
      </dl>
      {measure ? (
        <CommandList
          commands={[{ label: "Measure", command: measure.command }]}
        />
      ) : (
        <p className="text-sm text-muted-foreground">
          No measure: each round does the brief again.
        </p>
      )}
      <Budget project={project} measured={measure !== undefined} />
      <div className="flex gap-2">
        <Button variant="outline" size="touch" onClick={onEdit}>
          Edit
        </Button>
        <Button
          variant="ghost"
          size="touch"
          className="text-destructive"
          onClick={() => setRemoving(true)}
        >
          Remove
        </Button>
      </div>
      {project.missionOver ? (
        <p className="text-sm">
          The mission is over. To start more rounds, edit it and save.
        </p>
      ) : null}
      {measure ? <Chart rounds={rounds} target={measure.target} /> : null}
      {latest.length > 0 ? (
        <ul
          aria-label="Rounds, latest first"
          className="divide-y rounded-lg border bg-card"
        >
          {(all ? latest : latest.slice(0, SHOWN)).map((round) => (
            <RoundRow
              key={round.number}
              round={round}
              better={measure?.better}
            />
          ))}
        </ul>
      ) : project.missionOver ? null : (
        <p className="text-sm text-muted-foreground">
          {project.approvedAt ? "No round yet." : AFTER_APPROVAL}
        </p>
      )}
      {latest.length > SHOWN ? (
        <Button
          variant="ghost"
          size="touch"
          className="-ml-2 px-2 text-muted-foreground"
          aria-expanded={all}
          onClick={() => setAll((shown) => !shown)}
        >
          {all ? "Show fewer" : `Show all ${latest.length}`}
        </Button>
      ) : null}
      <ConfirmDialog
        open={removing}
        onOpenChange={setRemoving}
        title="Stop repeating this project?"
        description="No new round starts. The round in progress finishes under the old settings."
        confirmLabel="Remove"
        onConfirm={() => remove.mutateAsync(null)}
      />
    </div>
  );
}

/** A coordinated project's mission: what makes it repeat. */
export function Repeat({ project }: { project: ProjectDetail }) {
  const [editing, setEditing] = useState(false);
  const { mission } = project;
  const offered = project.brief && project.status !== "failed";
  if (!mission && !offered && !editing) return null;
  return (
    <CollapsibleSection title="Repeat" defaultOpen={mission !== undefined}>
      <div className="space-y-3">
        {editing ? (
          <MissionForm project={project} onDone={() => setEditing(false)} />
        ) : mission ? (
          <MissionView
            project={project}
            mission={mission}
            onEdit={() => setEditing(true)}
          />
        ) : (
          <>
            <p className="text-sm text-muted-foreground">
              Run this again on a schedule, and keep only the work that improves
              a number you choose.
              {project.approvedAt ? "" : ` ${AFTER_APPROVAL}`}
            </p>
            <Button
              variant="outline"
              size="touch"
              onClick={() => setEditing(true)}
            >
              Set up repeating
            </Button>
          </>
        )}
      </div>
    </CollapsibleSection>
  );
}
