import {
  type MissionRoundView,
  PROJECT_LIMITS,
  type ProjectMission,
  type ProjectSessionView,
} from "@atelier/spec";

type Better = NonNullable<ProjectMission["measure"]>["better"];

export const SCHEDULES = [
  { expression: "0 * * * *", label: "Every hour" },
  { expression: "0 9 * * *", label: "Every day at 9:00 UTC" },
  { expression: "0 9 * * 1-5", label: "Weekdays at 9:00 UTC" },
  { expression: "0 9 * * 1", label: "Every Monday at 9:00 UTC" },
];

export function triggerWords(trigger: ProjectMission["trigger"]): string {
  if (trigger.kind === "after-run") {
    return `${trigger.delayMinutes} minutes after the last round ends`;
  }
  const preset = SCHEDULES.find((s) => s.expression === trigger.expression);
  return preset?.label ?? `On the cron schedule ${trigger.expression}, in UTC`;
}

/** What approving the brief of a project with a mission sets off. */
export function approvalWords({
  trigger,
  measure,
  maxAttempts,
}: ProjectMission): string {
  const starts =
    trigger.kind === "cron"
      ? `on its schedule (${triggerWords(trigger)})`
      : "right away";
  return `This project is set to repeat, up to ${maxAttempts} ${maxAttempts === 1 ? "round" : "rounds"}. Once you approve, ${
    measure ? "the starting point is measured, then " : ""
  }the first round starts ${starts}. Nothing is built before it.`;
}

/** Whether every session that ended a turn says what it cost. */
export function reportCosts(
  sessions: Pick<ProjectSessionView, "state" | "costUsd">[],
): boolean {
  return sessions.every(
    ({ state, costUsd }) =>
      costUsd || !["idle", "incomplete", "cancelled"].includes(state),
  );
}

/** What the mission form holds, as typed. */
export interface MissionDraft {
  /** A preset's expression, `cron`, or `after-run`. */
  when: string;
  cron: string;
  minutes: string;
  command: string;
  better: Better;
  target: string;
  rounds: string;
}

export function missionDraft(mission?: ProjectMission): MissionDraft {
  const trigger = mission?.trigger;
  const expression = trigger?.kind === "cron" ? trigger.expression : "";
  const preset = SCHEDULES.some((s) => s.expression === expression);
  return {
    when:
      trigger?.kind === "after-run"
        ? "after-run"
        : preset
          ? expression
          : trigger
            ? "cron"
            : "0 9 * * *",
    cron: preset ? "" : expression,
    minutes: String(trigger?.kind === "after-run" ? trigger.delayMinutes : 60),
    command: mission?.measure?.command ?? "",
    better: mission?.measure?.better ?? "lower",
    target: String(mission?.measure?.target ?? ""),
    rounds: String(mission?.maxAttempts ?? 10),
  };
}

/** The mission to save, or what is wrong with the draft. */
export function readMission(
  draft: MissionDraft,
): { mission: ProjectMission } | { problem: string } {
  const { missionMinMinutes: min, missionMaxAttempts: max } = PROJECT_LIMITS;
  const minutes = Number(draft.minutes);
  const rounds = Number(draft.rounds);
  const expression = (draft.when === "cron" ? draft.cron : draft.when).trim();
  if (draft.when === "after-run") {
    if (!Number.isInteger(minutes) || minutes < min) {
      return { problem: `Wait a whole number of minutes, ${min} at least.` };
    }
  } else if (!expression) {
    return { problem: "Write a cron expression." };
  }
  const measured = draft.command.trim() !== "";
  const target = draft.target.trim()
    ? Number(draft.target.trim().replace(",", "."))
    : undefined;
  if (measured && target !== undefined && !Number.isFinite(target)) {
    return { problem: "The target must be a number." };
  }
  if (!Number.isInteger(rounds) || rounds < 1 || rounds > max) {
    return { problem: `Choose from 1 to ${max} rounds.` };
  }
  return {
    mission: {
      trigger:
        draft.when === "after-run"
          ? { kind: "after-run", delayMinutes: minutes }
          : { kind: "cron", expression },
      ...(measured && {
        measure: {
          command: draft.command,
          better: draft.better,
          ...(target !== undefined && { target }),
        },
      }),
      maxAttempts: rounds,
    },
  };
}

export interface Round extends MissionRoundView {
  /** The number it had to beat. */
  toBeat?: number;
}

/** Rounds (oldest first) with what each had to beat, and what the next one
 * has to. */
export function readRounds(rounds: MissionRoundView[]): {
  rounds: Round[];
  toBeat?: number;
} {
  let toBeat: number | undefined;
  const read = rounds.map((round) => {
    const row = { ...round, toBeat };
    if (round.outcome === "baseline" || round.outcome === "kept") {
      toBeat = round.value ?? toBeat;
    }
    return row;
  });
  return { rounds: read, toBeat };
}

/** Without the noise of floating point. */
export function formatValue(value: number): string {
  return String(Number(value.toPrecision(12)));
}

export function changeWords(
  value: number,
  toBeat: number,
  better: Better | undefined,
): string {
  const change = Number((value - toBeat).toPrecision(12));
  if (change === 0) return "no change";
  const text = `${change > 0 ? "+" : "−"}${formatValue(Math.abs(change))}`;
  if (!better) return text;
  return `${text}, ${change < 0 === (better === "lower") ? "better" : "worse"}`;
}
