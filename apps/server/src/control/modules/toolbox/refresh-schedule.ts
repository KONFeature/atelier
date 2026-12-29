/** Toolbox refresh schedules (docs/toolbox-versions.md §10). */
import { nextCron, validateCron } from "../../../shared/lib/cron.ts";

/** A refresh boots a pod and pushes an artifact: cap how often a schedule
 * may fire so a typo (`* * * * *`) can't turn into a build every minute. */
const MIN_INTERVAL_MS = 60 * 60 * 1000;

/**
 * Throw a `ValidationError` unless `schedule` is a cron expression that
 * fires, at most once an hour.
 */
export function validateRefreshSchedule(schedule: string): void {
  validateCron("refreshSchedule", schedule, MIN_INTERVAL_MS, "an hour");
}

export const nextRefreshAt = nextCron;
