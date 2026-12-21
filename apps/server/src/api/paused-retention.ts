/**
 * Retention of paused service-account sandboxes (docs/idle-autopause.md §9):
 * a sandbox an agent paused and never came back to keeps its volume, its
 * pause snapshot and the prebuild snapshot it booted from. Past
 * `sandbox.idle.destroyPausedDays` it is destroyed through `SandboxOps`, the
 * path of `DELETE /v1/sandboxes/:id`.
 */
import { SANDBOX_KEEP_AWAKE_ANNOTATION } from "@atelier/spec";
import type { ServerConfigService } from "../control/index.ts";
import type { JobService, RuntimeService } from "../runtime/index.ts";
import {
  OWNER_ID_METADATA,
  OWNER_KIND_ANNOTATION,
} from "../shared/lib/git-attribution.ts";
import { createChildLogger } from "../shared/lib/logger.ts";

const log = createChildLogger("paused-retention");

const DAY_MS = 24 * 60 * 60 * 1000;

export interface PausedRetentionDeps {
  runtime: Pick<RuntimeService, "listPausedIds" | "getPaused" | "hasPendingOp">;
  jobs: Pick<JobService, "hasActiveFor">;
  config: Pick<ServerConfigService, "get">;
  warmIds: () => ReadonlySet<string>;
  destroy: (id: string) => Promise<void>;
  now?: () => number;
}

/** One pass: destroy every service account sandbox paused longer than the
 * configured days. Returns how many it destroyed. Does nothing when 0. */
export async function destroyLongPausedSandboxes(
  deps: PausedRetentionDeps,
): Promise<number> {
  const days = deps.config.get("sandbox.idle.destroyPausedDays");
  if (days <= 0) return 0;
  const cutoff = (deps.now ?? Date.now)() - days * DAY_MS;
  let destroyed = 0;
  for (const id of deps.runtime.listPausedIds()) {
    // Each destroy awaits, so everything is read fresh per sandbox. No await
    // between these reads and `destroy` taking the op lock: a wake dispatched
    // afterwards queues behind the destroy and finds it gone.
    const s = deps.runtime.getPaused(id);
    if (
      s?.annotations[OWNER_KIND_ANNOTATION] !== "service" ||
      !(Date.parse(s.pausedAt) < cutoff) ||
      deps.warmIds().has(id) ||
      s.annotations[SANDBOX_KEEP_AWAKE_ANNOTATION] !== undefined ||
      deps.runtime.hasPendingOp(id) ||
      deps.jobs.hasActiveFor(id)
    ) {
      continue;
    }
    try {
      log.info(
        {
          id: s.id,
          owner: s.metadata[OWNER_ID_METADATA],
          pausedSince: s.pausedAt,
        },
        "destroying long-paused service account sandbox",
      );
      await deps.destroy(s.id);
      destroyed++;
    } catch (err) {
      log.warn({ id: s.id, err }, "paused sandbox retention failed");
    }
  }
  return destroyed;
}
