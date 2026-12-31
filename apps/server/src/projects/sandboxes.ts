/** What projects/ needs from sandboxes, injected by api/. */
import type { Project } from "./project.store.ts";

export type ProjectSandboxState =
  | { kind: "starting" }
  /** Usable, paused included. */
  | { kind: "ready" }
  /** A server restart cut its creation short: start over. */
  | { kind: "interrupted" }
  | { kind: "failed"; error: string }
  | { kind: "gone" };

export interface ProjectSandboxes {
  /** The sandbox named after the project, if there is one. */
  find(project: Project): Promise<string | undefined>;
  /** `find`, created when there is none. */
  ensure(project: Project): Promise<string>;
  state(ownerId: string, sandboxId: string): ProjectSandboxState;
  /** Make it ready for the project's session: resume it if paused, give its
   * agent `ask_human`, write base64 files as `dev`, mode 0600. Throws a
   * `ValidationError` when its agent can't work for a project. */
  prepare(
    sandboxId: string,
    files: { path: string; content: string }[],
  ): Promise<void>;
  /** The project's repo in the sandbox, else the home. Throws a
   * `ValidationError` when the repo or its branch isn't there. */
  cwd(sandboxId: string, project: Project): Promise<string>;
  /** The clones next to the project's repo, brought up to date first: call it
   * before any agent works there. One that can't be updated stays as it is.
   * `dir` is absolute. */
  siblings(
    sandboxId: string,
    project: Project,
  ): Promise<{ url: string; dir: string; branch?: string }[]>;
  /** The org it runs in, "" for none; undefined when it doesn't exist. */
  orgOf(sandboxId: string): string | undefined;
  isRunning(sandboxId: string): boolean;
  /** Its agent process runs, so after a restart it has its config back. */
  agentRuns(sandboxId: string): Promise<boolean>;
  /** From its spec; undefined when unknown. */
  memoryMb(sandboxId: string): number | undefined;
  /** Does nothing when it is gone. */
  destroy(sandboxId: string, ownerId: string): Promise<void>;
}
