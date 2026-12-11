/**
 * MCP tasks backed by jobs (`job_<jobId>`): a sandbox boot, a fork, a
 * pause/resume/snapshot, a prebuild bake, an image build, a toolbox refresh
 * or capture. The job row is the task's durable state, and the jobs feed
 * rule (`job-access.ts`) decides who reads and cancels it, exactly as on
 * `GET /v1/jobs/:id`.
 *
 * A source serves only the job kinds it was given a result for, so a job
 * started on one endpoint is unknown on the other. A finished job's result
 * is what the tool would have answered had it waited (for `create_sandbox`,
 * the sandbox as `get_sandbox` shows it), rendered when it is read.
 */
import type { CallToolResult } from "@modelcontextprotocol/server";
import type { AuthUser } from "../../control/index.ts";
import {
  isJobTerminal,
  type JobKind,
  type JobRecord,
} from "../../runtime/index.ts";
import { ConflictError, NotFoundError } from "../../shared/errors.ts";
import type { ServerContainer } from "../container.ts";
import { createJobAccess } from "../job-access.ts";
import { JOB_RETENTION_MS } from "../scheduler.ts";
import { errorResult, text } from "./format.ts";
import type { McpTaskSource, McpTaskState } from "./task-extension.ts";

const PREFIX = "job_";
/** A sandbox boot or lifecycle op takes seconds to a few minutes. */
const DEFAULT_POLL_MS = 2_000;

export function jobTaskId(jobId: string): string {
  return `${PREFIX}${jobId}`;
}

export interface JobKindResult {
  /** The tool's final answer for a succeeded job. */
  result: (job: JobRecord) => CallToolResult | Promise<CallToolResult>;
  pollIntervalMs?: number;
}

/** The last non-empty line of the job's log: what it is doing now. */
function lastLine(log: string): string | undefined {
  const lines = log.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim();
    if (line) return line;
  }
  return undefined;
}

export function jobTaskSource(
  container: ServerContainer,
  user: AuthUser,
  kinds: Partial<Record<JobKind, JobKindResult>>,
): McpTaskSource {
  const { jobs } = container;
  const access = createJobAccess(container);

  /** The job behind `taskId`, when the caller may see it and it is one of
   * this source's kinds; `NotFoundError` otherwise, for both. */
  const find = (taskId: string): { job: JobRecord; kind: JobKindResult } => {
    const job = jobs.get(taskId.slice(PREFIX.length));
    const kind = kinds[job.kind];
    if (!kind || !access.canSee(user.id, job)) {
      throw new NotFoundError("Task", taskId);
    }
    return { job, kind };
  };

  return {
    owns: (taskId) => taskId.startsWith(PREFIX),
    ttlMs: JOB_RETENTION_MS,
    pollIntervalMs: DEFAULT_POLL_MS,

    async get(taskId): Promise<McpTaskState> {
      const { job, kind } = find(taskId);
      const base = {
        createdAt: job.createdAt,
        lastUpdatedAt: job.updatedAt,
        ...(kind.pollIntervalMs ? { pollIntervalMs: kind.pollIntervalMs } : {}),
      };
      switch (job.status) {
        case "queued":
          return {
            ...base,
            status: "working",
            statusMessage: "Queued: waiting for a free build slot",
          };
        case "running": {
          const now = lastLine(jobs.getLog(job.id));
          return {
            ...base,
            status: "working",
            ...(now ? { statusMessage: now } : {}),
          };
        }
        case "succeeded":
          try {
            return {
              ...base,
              status: "completed",
              result: await kind.result(job),
            };
          } catch (error) {
            // The job did its work; what it made is gone or unreadable now
            // (a sandbox destroyed since): say so as the tool would.
            return {
              ...base,
              status: "completed",
              result: errorResult(job.kind, error),
            };
          }
        case "failed":
          return {
            ...base,
            status: "completed",
            ...(job.error ? { statusMessage: job.error } : {}),
            result: text(
              { error: "JOB_FAILED", message: job.error ?? "The job failed" },
              true,
            ),
          };
        case "canceled":
          return {
            ...base,
            status: "cancelled",
            ...(job.error ? { statusMessage: job.error } : {}),
          };
      }
    },

    async cancel(taskId) {
      const { job } = find(taskId);
      if (isJobTerminal(job.status) || !access.canCancel(user.id, job)) return;
      try {
        jobs.cancel(job.id);
      } catch (error) {
        // A sandbox lifecycle op cannot be stopped halfway: it runs to its
        // end, which cooperative cancellation allows.
        if (!(error instanceof ConflictError)) throw error;
      }
    },
  };
}
