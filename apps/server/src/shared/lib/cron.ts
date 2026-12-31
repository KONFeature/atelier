/**
 * Cron schedules people set: 5 fields or a nickname like `@daily`, read in
 * UTC. Bun's own parser, so what is accepted is exactly what runs.
 */
import { ValidationError } from "../errors.ts";

/** How many upcoming fires the interval check looks at: over a day of them. */
const FIRES_CHECKED = 100;

/** Throw a `ValidationError` unless `schedule` fires, and never twice within
 * `minMs`. `name` and `every` ("an hour") are for the message. */
export function validateCron(
  name: string,
  schedule: string,
  minMs: number,
  every: string,
): void {
  const parseNext = (from: Date) => {
    try {
      return Bun.cron.parse(schedule, from, { tz: "UTC" });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new ValidationError(`invalid ${name}: ${reason}`);
    }
  };
  let previous = parseNext(new Date());
  if (!previous) throw new ValidationError(`${name} never fires`);
  for (let i = 1; i < FIRES_CHECKED; i++) {
    const next = parseNext(previous);
    if (!next) return;
    if (next.getTime() - previous.getTime() < minMs) {
      throw new ValidationError(`${name} must not run more than once ${every}`);
    }
    previous = next;
  }
}

/** The first fire strictly after `from`, as ISO, or null when the schedule
 * never fires again. Assumes a schedule `validateCron` accepted. */
export function nextCron(schedule: string, from: Date): string | null {
  try {
    return Bun.cron.parse(schedule, from, { tz: "UTC" })?.toISOString() ?? null;
  } catch {
    return null;
  }
}
