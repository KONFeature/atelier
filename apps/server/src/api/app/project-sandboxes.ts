/** The sandboxes of projects: `SandboxOps` behind what projects/ asks for. */
import { posix } from "node:path";
import {
  findRepoBasePrebuild,
  findRepoBranchPrebuild,
  type PrebuildRecord,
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
import { createChildLogger } from "../../shared/lib/logger.ts";
import { branchCheckoutCommand, shQuote } from "./repo-setup.ts";
import type { SandboxOps } from "./sandbox-ops.ts";

const HARNESS_ANNOTATION = "atelier.dev/harness";
/** For the other repos of a prebuild, all at once: a launch waits for them. */
const UPDATE_TIMEOUT_MS = 30_000;

const log = createChildLogger("project-sandboxes");

const withoutCredentials = (text: string) =>
  text.replace(/(https?:\/\/)[^/\s]*@/gi, "$1");

export interface ProjectSandboxesDeps {
  runtime: Pick<
    RuntimeService,
    | "defaultImage"
    | "exec"
    | "get"
    | "getLabels"
    | "getMemoryMb"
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

  /** Where the sandbox holds its clone of a repo. */
  async function cloneDirs(sandboxId: string) {
    const { bootedFrom } = await runtime.get(sandboxId);
    const prebuilds = runtime.listPrebuilds();
    /** The one it booted, then those it was made from. */
    const chain: PrebuildRecord[] = [];
    let ref = bootedFrom?.ref;
    for (;;) {
      const prebuild = prebuilds.find((p) => p.ref === ref);
      if (!prebuild || chain.includes(prebuild)) break;
      chain.push(prebuild);
      ref = prebuild.parent;
    }
    return (url: string) => {
      const clonePath = chain
        .map((prebuild) => prebuildRepoFor(prebuild, url)?.clonePath)
        .find(Boolean);
      // A prebuild may name its clone by a full path.
      return posix.resolve(VM.HOME, clonePath ?? repoCloneName(url));
    };
  }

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
      return (await cloneDirs(sandboxId))(repoUrl);
    },

    async siblings(sandboxId, { repoUrl }) {
      const { repos = [] } =
        runtime.list().find((s) => s.id === sandboxId) ?? {};
      if (!repoUrl) return [];
      const others = repos.filter((r) => repoKey(r.url) !== repoKey(repoUrl));
      if (others.length === 0) return [];
      const dirOf = await cloneDirs(sandboxId);
      const clones = others
        .map(({ url, branch }) => ({
          url: withoutCredentials(url),
          dir: dirOf(url),
          ...(branch && { branch }),
        }))
        // They end up in prompts, one per line.
        .filter((clone) => !/\p{Cc}/u.test(Object.values(clone).join("")));
      // No agent worked there yet, so git can be trusted.
      const { stdout } = await runtime.exec(sandboxId, {
        command: `for dir in ${[dirOf(repoUrl), ...clones.map((c) => c.dir)].map(shQuote).join(" ")}; do
  ( cd "$dir" && [ "$(git rev-parse --show-toplevel)" -ef . ] && printf '%s\\t%s' "$(pwd -P)" "$(git config --get remote.origin.url)" ) 2>/dev/null
  echo
done`,
        cwd: VM.HOME,
        timeoutMs: UPDATE_TIMEOUT_MS,
      });
      const found = stdout.split("\n").map((line) => line.split("\t"));
      const paths = found.map(([path]) => path);
      const real = clones.filter(({ url, dir }, i) => {
        const [path, origin = ""] = found[i + 1] ?? [];
        const isIt =
          repoKey(origin) === repoKey(url) && paths.indexOf(path) === i + 1;
        if (!isIt) log.warn({ sandboxId, url, dir }, "Not its clone: left out");
        return isIt;
      });
      return Promise.all(
        real.map(async (clone) => {
          const { url, dir, branch } = clone;
          const failure = await runtime
            .exec(sandboxId, {
              command: branchCheckoutCommand(dir, branch),
              cwd: VM.HOME,
              timeoutMs: UPDATE_TIMEOUT_MS,
            })
            .then(({ exitCode, stderr }) => exitCode !== 0 && stderr, String);
          if (failure !== false) {
            log.warn(
              { sandboxId, url, failure: withoutCredentials(failure) },
              "Repo not updated",
            );
          }
          return clone;
        }),
      );
    },

    orgOf(sandboxId) {
      const labels = runtime.getLabels(sandboxId);
      return labels && (labels.annotations[SANDBOX_ORG_ANNOTATION] ?? "");
    },

    isRunning: (sandboxId) => runtime.getStatus(sandboxId) === "running",

    async agentRuns(sandboxId) {
      if (runtime.getStatus(sandboxId) !== "running") return false;
      const { processes } = await runtime.get(sandboxId);
      return processes.some((p) => p.name === "acp" && p.running);
    },

    memoryMb: (sandboxId) => runtime.getMemoryMb(sandboxId),

    async destroy(sandboxId, ownerId) {
      if (runtime.getStatus(sandboxId) === undefined) return;
      await sandboxOps.destroy(sandboxId, ownerId);
    },
  };
}
