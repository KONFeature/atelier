/**
 * The tail of every spawn's spec: toolboxes, enrichment, the runtime surface
 * and the org, applied to a spec whose source is already resolved. Shared by
 * a user's spawn (`SandboxOps`) and a warm pool's boot (`WarmPools`), so a
 * warm sandbox is booted from exactly the spec a spawn of its recipe would
 * have, minus the owner.
 */
import {
  mergeSandboxSecurity,
  type PrebuildSpec,
  runtimeSurfaceOf,
  SANDBOX_ORG_ANNOTATION,
  type SandboxSpec,
} from "@atelier/spec";
import type { ControlContainer } from "../../control/index.ts";
import type { RuntimeService } from "../../runtime/index.ts";
import { spawnSurface } from "../spawn-surface.ts";
import {
  type ToolboxOps,
  toolboxHarness,
  toolboxSurface,
  withToolboxFiles,
} from "./toolbox-ops.ts";

export interface SpawnSpecDeps {
  runtime: RuntimeService;
  control: ControlContainer;
  toolboxes: Pick<ToolboxOps, "resolveForSpawn">;
}

type Owner = NonNullable<
  NonNullable<Parameters<ControlContainer["enrichSpec"]>[1]>["owner"]
>;

export interface SpawnSpecInput {
  /** Source resolved (a prebuild recipe already turned into its snapshot),
   * resources complete. */
  spec: SandboxSpec;
  /** The org the sandbox runs in: its auto-included toolboxes and, through
   * the org annotation, its secrets. */
  orgId?: string;
  /** Who picked `selectors` (and any explicit `spec.toolsets`), checked
   * for membership. Absent: neither may be set (a warm pool's boot). */
  userId?: string;
  selectors: string[];
  /** The recipe the spawn named: its declared dev servers, if any, win
   * over the stored recipe's. */
  prebuild?: PrebuildSpec;
  /** Stamped on the spec (enrichment). Absent: an unowned sandbox. */
  owner?: Owner;
}

/**
 * Apply the org's auto-inject toolboxes then the picked ones (their files
 * merged BEFORE enrichment; the spec's own file at the same path wins), run
 * enrichment, dedupe the toolsets, layer the runtime surface (the prebuild's
 * dev servers, then the toolboxes', then the spec's own: see
 * `spawnSurface`), merge the spec's own security request with every picked
 * toolbox's, explicit toolset refs included (`mergeSandboxSecurity`; absent
 * when none asks) and stamp the org. The result keeps its `$secret` refs:
 * they are resolved at every boot.
 * `shadowed` names the prebuild entries a toolbox replaced.
 */
export async function composeSpawnSpec(
  { runtime, control, toolboxes }: SpawnSpecDeps,
  input: SpawnSpecInput,
): Promise<{ spec: SandboxSpec; shadowed: string[] }> {
  const { spec, orgId } = input;
  const { refs: toolboxRefs, applied } = await toolboxes.resolveForSpawn({
    orgId,
    userId: input.userId,
    selectors: input.selectors,
    toolsets: spec.toolsets ?? [],
  });
  const enriched = control.enrichSpec(withToolboxFiles(spec, applied), {
    toolboxHarnessId: toolboxHarness(applied),
    ...(input.owner ? { owner: input.owner } : {}),
  });
  // Dedupe materialized refs (a toolbox can be both auto-injected and
  // picked) so the agent never extracts the same artifact twice.
  const seen = new Set<string>();
  const toolsets = [...toolboxRefs, ...(enriched.toolsets ?? [])].filter(
    (t) => {
      if (seen.has(t.ref)) return false;
      seen.add(t.ref);
      return true;
    },
  );
  // A recipe that declares dev servers brings its own; otherwise they're
  // the stored recipe's current ones, so a copied recipe or a pinned
  // snapshot never misses dev servers edited since.
  const declared = input.prebuild ? runtimeSurfaceOf(input.prebuild) : {};
  const surface = spawnSurface({
    prebuild:
      declared.processes || declared.ports
        ? declared
        : "snapshot" in spec.source
          ? runtime.prebuildSurface(spec.source.snapshot)
          : undefined,
    toolboxes: toolboxSurface(applied),
    own: enriched,
  });
  // Only toolboxes the spawn picks can change the sandbox's privileges or
  // network. Picked means selected by slug/id or mounted through its toolset
  // ref in the spec's `toolsets` (a member of its org, the sandbox's), never
  // auto-injected: the toolbox service refuses `security` on auto-inject
  // ones, and this keeps a row that slipped past it from applying org-wide.
  const { security: ownSecurity, ...rest } = enriched;
  const security = mergeSandboxSecurity(
    ownSecurity,
    ...applied
      .filter((config) => !config.autoInject)
      .map((config) => config.security),
  );
  return {
    spec: {
      ...rest,
      toolsets,
      processes: surface.processes,
      ports: surface.ports,
      ...(security ? { security } : {}),
      ...(orgId
        ? {
            annotations: {
              ...enriched.annotations,
              [SANDBOX_ORG_ANNOTATION]: orgId,
            },
          }
        : {}),
    },
    shadowed: surface.shadowed,
  };
}
