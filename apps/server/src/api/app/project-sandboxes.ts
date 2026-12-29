/** The sandboxes of projects: `SandboxOps` behind what projects/ asks for. */
import { posix } from "node:path";
import {
  findRepoBasePrebuild,
  findRepoBranchPrebuild,
  prebuildRepoFor,
  repoCloneName,
  repoKey,
  SANDBOX_CHECKOUT_ANNOTATION,
  SANDBOX_NAME_ANNOTATION,
  SANDBOX_ORG_ANNOTATION,
  withCheckout,
} from "@atelier/spec";
import { VM } from "../../config/constants.ts";
import type { ControlContainer } from "../../control/index.ts";
import {
  PI_ASK_EXTENSION_PATH,
  piAskExtension,
} from "../../harnesses/pi-ask-extension.ts";
import type {
  Project,
  ProjectSandboxes,
  ProjectSandboxState,
} from "../../projects/index.ts";
import type { RuntimeService } from "../../runtime/index.ts";
import { SandboxError, ValidationError } from "../../shared/errors.ts";
import type { SandboxOps } from "./sandbox-ops.ts";

const HARNESS_ANNOTATION = "atelier.dev/harness";

export interface ProjectSandboxesDeps {
  runtime: Pick<
    RuntimeService,
    | "defaultImage"
    | "get"
    | "getLabels"
    | "getStatus"
    | "list"
    | "listPrebuilds"
  >;
  control: { userService: Pick<ControlContainer["userService"], "getById"> };
  sandboxOps: Pick<
    SandboxOps,
    | "destroy"
    | "ensureRunning"
    | "failedCreate"
    | "findNamed"
    | "patchFiles"
    | "pendingCreate"
    | "startCreate"
  >;
}

export function createProjectSandboxes({
  runtime,
  control,
  sandboxOps,
}: ProjectSandboxesDeps): ProjectSandboxes {
  /** Boot a prebuild of the repo when there is one (its warm pool then
   * applies), else the default image with the repo cloned at boot. */
  function sourceOf({ repoUrl, baseBranch }: Project) {
    const image = runtime.defaultImage();
    if (!repoUrl) return { source: { image } };
    const branch = baseBranch ?? undefined;
    const prebuilds = runtime.listPrebuilds();
    const prebuild =
      findRepoBranchPrebuild(prebuilds, repoUrl, branch) ??
      findRepoBasePrebuild(prebuilds, repoUrl, branch);
    const base = prebuild?.spec?.source;
    // A prebuild made from another one is only reachable by its own ref.
    if (prebuild && base && "snapshot" in base) {
      return {
        source: { snapshot: prebuild.ref },
        ...(branch ? { repo: { url: repoUrl, branch } } : {}),
      };
    }
    return {
      source: { image: base && "image" in base ? base.image : image },
      repo: { url: repoUrl, ...(branch ? { branch } : {}), bake: false },
    };
  }

  const find = async ({ ownerId, id }: Project) =>
    (await sandboxOps.findNamed(ownerId, id))?.id;

  return {
    find,

    async ensure(project) {
      const found = await find(project);
      if (found) return found;
      const owner = control.userService.getById(project.ownerId);
      if (!owner) throw new ValidationError("The project's owner is gone");
      const job = await sandboxOps.startCreate(owner, {
        ...sourceOf(project),
        annotations: { [SANDBOX_NAME_ANNOTATION]: project.id },
        ...(project.orgId ? { orgId: project.orgId } : {}),
      });
      const id = job.metadata?.sandboxId;
      if (!id) throw new Error("The sandbox create job names no sandbox");
      return id;
    },

    state(ownerId, sandboxId): ProjectSandboxState {
      const status = runtime.getStatus(sandboxId);
      if (status === "running" || status === "paused") return { kind: "ready" };
      if (status === "creating" || sandboxOps.pendingCreate(ownerId, sandboxId))
        return { kind: "starting" };
      const failed = sandboxOps.failedCreate(ownerId, sandboxId);
      // What `JobService.reconcileOnStartup` writes on a job it swept.
      if (failed?.error?.includes("(rebooted)")) return { kind: "interrupted" };
      if (failed || status) {
        const error = failed?.error ?? `The sandbox is in state ${status}.`;
        return { kind: "failed", error };
      }
      return { kind: "gone" };
    },

    async prepare(sandboxId, files) {
      const harness =
        runtime.getLabels(sandboxId)?.annotations[HARNESS_ANNOTATION];
      if (harness !== "pi") {
        throw new ValidationError(
          `Projects only work with the pi agent, and this sandbox runs ${harness ?? "no agent"}. Use a toolbox with pi, then launch the project again.`,
        );
      }
      await sandboxOps.ensureRunning(sandboxId);
      const { results } = await sandboxOps.patchFiles(sandboxId, [
        { path: PI_ASK_EXTENSION_PATH, content: piAskExtension(sandboxId) },
        ...files.map((f) => ({
          ...f,
          encoding: "base64" as const,
          mode: "0600",
        })),
      ]);
      const failed = results.find((r) => !r.success);
      if (failed) {
        throw new SandboxError(
          `Could not write ${failed.path}: ${failed.error ?? "unknown error"}`,
          "FILE_WRITE_FAILED",
        );
      }
    },

    async cwd(sandboxId, { repoUrl, baseBranch }) {
      if (!repoUrl) return VM.HOME;
      const sandbox = runtime.list().find((s) => s.id === sandboxId);
      const repo = withCheckout(
        sandbox?.repos ?? [],
        sandbox?.annotations?.[SANDBOX_CHECKOUT_ANNOTATION],
      ).find((r) => repoKey(r.url) === repoKey(repoUrl));
      if (!repo) throw new ValidationError(`Could not clone ${repoUrl}`);
      if (baseBranch && repo.branch !== baseBranch) {
        throw new ValidationError(
          `Could not check out ${baseBranch} of ${repoUrl}`,
        );
      }
      const { bootedFrom } = await runtime.get(sandboxId);
      const prebuild = runtime
        .listPrebuilds()
        .find((p) => p.ref === bootedFrom?.ref);
      const clonePath =
        prebuild && prebuildRepoFor(prebuild, repoUrl)?.clonePath;
      // A prebuild may name its clone by a full path.
      return posix.resolve(VM.HOME, clonePath ?? repoCloneName(repoUrl));
    },

    orgOf(sandboxId) {
      const labels = runtime.getLabels(sandboxId);
      return labels && (labels.annotations[SANDBOX_ORG_ANNOTATION] ?? "");
    },

    isRunning: (sandboxId) => runtime.getStatus(sandboxId) === "running",

    async destroy(sandboxId, ownerId) {
      if (runtime.getStatus(sandboxId) === undefined) return;
      await sandboxOps.destroy(sandboxId, ownerId);
    },
  };
}
