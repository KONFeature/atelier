import { describe, expect, test } from "bun:test";
import {
  approvalWords,
  changeWords,
  missionDraft,
  readMission,
  readRounds,
  reportCosts,
  triggerWords,
} from "./mission.ts";

test("one session that ended a turn without a cost is enough to warn", () => {
  const known = { state: "idle", costUsd: 0.1 } as const;
  expect(reportCosts([known, { state: "running", costUsd: null }])).toBe(true);
  expect(reportCosts([known, { state: "failed", costUsd: null }])).toBe(true);
  for (const costUsd of [null, 0]) {
    expect(reportCosts([known, { state: "idle", costUsd }])).toBe(false);
    expect(reportCosts([known, { state: "cancelled", costUsd }])).toBe(false);
  }
});

describe("triggerWords", () => {
  test("names presets, other schedules and delays", () => {
    expect(triggerWords({ kind: "cron", expression: "0 9 * * 1-5" })).toBe(
      "Weekdays at 9:00 UTC",
    );
    expect(triggerWords({ kind: "cron", expression: "*/20 * * * *" })).toBe(
      "On the cron schedule */20 * * * *, in UTC",
    );
    expect(triggerWords({ kind: "after-run", delayMinutes: 30 })).toBe(
      "30 minutes after the last round ends",
    );
  });
});

test("an approval says what it starts, and when", () => {
  const cron = { kind: "cron" as const, expression: "0 * * * *" };
  expect(approvalWords({ trigger: cron, maxAttempts: 1 })).toBe(
    "This mission is set to repeat, up to 1 round. Once you approve, the first round starts on its schedule (Every hour). Nothing is built before it.",
  );
  expect(
    approvalWords({
      trigger: { kind: "after-run", delayMinutes: 30 },
      measure: { command: "wc -l", better: "lower" },
      maxAttempts: 5,
    }),
  ).toContain(
    "up to 5 rounds. Once you approve, the starting point is measured, then the first round starts right away.",
  );
});

describe("rounds", () => {
  const at = { startedAt: "" };
  test("only a kept round moves the number to beat", () => {
    const { rounds, toBeat } = readRounds([
      { number: 0, outcome: "baseline", value: 100, ...at },
      { number: 1, outcome: "dropped", value: 120, ...at },
      { number: 2, outcome: "kept", value: 90, ...at },
      { number: 3, ...at },
    ]);
    expect(rounds.map((r) => r.toBeat)).toEqual([undefined, 100, 100, 90]);
    expect(toBeat).toBe(90);
  });

  test("says the change and which way it goes", () => {
    expect(changeWords(90, 100, "lower")).toBe("−10, better");
    expect(changeWords(90, 100, "higher")).toBe("−10, worse");
    expect(changeWords(0.3, 0.1, "higher")).toBe("+0.2, better");
    expect(changeWords(5, 5, "lower")).toBe("no change");
  });
});

describe("readMission", () => {
  test("refuses a short delay and too many rounds", () => {
    const draft = missionDraft();
    expect(
      readMission({ ...draft, when: "after-run", minutes: "14" }),
    ).toHaveProperty("problem");
    expect(readMission({ ...draft, rounds: "41" })).toHaveProperty("problem");
  });

  test("gives back the mission it was filled from", () => {
    const mission = {
      trigger: { kind: "cron" as const, expression: "5 4 * * *" },
      measure: { command: "wc -l", better: "higher" as const, target: 0 },
      maxAttempts: 3,
    };
    expect(readMission(missionDraft(mission))).toEqual({ mission });
  });
});
