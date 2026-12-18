/**
 * The prebuild spec. Prebuilds CHAIN: `source` may be an image OR another
 * snapshotRef, so a dev's expensive setup is a derived snapshot on top of the
 * workspace snapshot (docs/archive/design.md §2 "Layered prebuilds").
 *
 * Snapshot key = hash(source ⊕ prebuild files ⊕ build[] ⊕ repos). Runtime
 * content (files/env/processes/ports/postStart) and the warm pool size never
 * enter the key.
 */
import { type Static, Type } from "@sinclair/typebox";
import {
  SurfacePortsSchema,
  SurfaceProcessesSchema,
} from "./runtime-surface.ts";
import { FileSchema, SourceSchema } from "./sandbox-spec.ts";

/** A repo to clone into the prebuild before running build steps. */
export const PrebuildRepoSchema = Type.Object(
  {
    url: Type.String(),
    branch: Type.Optional(Type.String()),
    clonePath: Type.String(),
  },
  { additionalProperties: false },
);
export type PrebuildRepo = Static<typeof PrebuildRepoSchema>;

export const PrebuildSpecSchema = Type.Object(
  {
    /** image OR snapshotRef → prebuilds chain. */
    source: SourceSchema,
    /** Files staged into the snapshot (enter the content hash). */
    files: Type.Optional(Type.Array(FileSchema)),
    /** env available to build steps only. */
    env: Type.Optional(Type.Record(Type.String(), Type.String())),
    /** Repos cloned before build[] runs (enter the content hash). */
    repos: Type.Optional(Type.Array(PrebuildRepoSchema)),
    /** Ordered, fail-fast shell steps baked into the snapshot. */
    build: Type.Optional(Type.Array(Type.String())),
    /**
     * The runtime surface every sandbox booted from this prebuild gets, in
     * the toolbox scheme (`runtime-surface.ts`): its projects' dev servers
     * and watchers (several for a monorepo), each `lazy` or not, and the
     * ports they serve. Runtime content: never in the snapshot key, so
     * editing it never re-bakes.
     */
    processes: Type.Optional(SurfaceProcessesSchema),
    ports: Type.Optional(SurfacePortsSchema),
    /**
     * How many sandboxes of this recipe the server keeps booted and
     * unclaimed, so a spawn takes one instead of booting (0: none). A
     * setting of the recipe, like the runtime surface: never in the
     * snapshot key, never stored on a snapshot, and saved only when the
     * call comes from the recipe's creator or a server admin (anyone
     * else's value is ignored). A creator who is not a server admin gets at
     * most `prebuild.warmPoolDeclaredMax` warm sandboxes.
     *
     * A claimed sandbox's processes and `postCreate`/`postStart` hooks ran
     * at its warm boot, before anyone owned it: without the owner's git
     * credentials, and with the org's secret values as they were then;
     * long-running processes keep that environment. The claim writes the
     * owner's files (git credentials included) and config, but restarts
     * nothing. Only for recipes whose hooks and processes need neither.
     */
    warmPool: Type.Optional(Type.Integer({ minimum: 0 })),
    /** Opaque pass-through for observability. Never identifies what a
     * prebuild contains: `repos` does (see `prebuildRepos`). */
    metadata: Type.Optional(Type.Record(Type.String(), Type.String())),
  },
  {
    additionalProperties: false,
    $id: "PrebuildSpec",
    description: "Chained, content-addressed prebuild request.",
  },
);
export type PrebuildSpec = Static<typeof PrebuildSpecSchema>;

/** A resolved snapshot reference returned by the runtime. */
export const SnapshotRefSchema = Type.Object(
  {
    ref: Type.String({
      description: "Opaque snapshot ref, e.g. snap-ws-frak-7f3a.",
    }),
    hash: Type.String({
      description: "Content hash the snapshot is keyed by.",
    }),
    parent: Type.Optional(
      Type.String({ description: "Parent snapshot ref in the chain." }),
    ),
  },
  { additionalProperties: false, $id: "SnapshotRef" },
);
export type SnapshotRef = Static<typeof SnapshotRefSchema>;

/** The warm pool of a prebuild's recipe, as `GET /v1/prebuilds` shows it on
 * each of the recipe's snapshots. */
export const PrebuildWarmPoolSchema = Type.Object(
  {
    /** The setting: how many warm sandboxes the recipe asks for. */
    size: Type.Integer({ minimum: 0 }),
    /** What the pool wants right now: `size` (at most
     * `prebuild.warmPoolDeclaredMax` unless a server admin set it), or 0
     * while the recipe has not been spawned for `prebuild.warmPoolIdleDays`.
     * `prebuild.warmPoolMaxTotal` may keep fewer. */
    target: Type.Integer({ minimum: 0 }),
    /** Booted and unclaimed, on the recipe's current snapshot. */
    ready: Type.Integer({ minimum: 0 }),
    booting: Type.Integer({ minimum: 0 }),
    /** The organization the warm sandboxes run in (its secrets and
     * auto-included toolboxes): a spawn in another org boots cold. */
    orgId: Type.Optional(Type.String()),
    lastSpawnedAt: Type.Optional(Type.String()),
    /** Its warm boots failing in a row: the next one waits until `retryAt`
     * (5 minutes, doubling each time); without `retryAt` it stopped trying
     * until what a warm sandbox boots changes (a re-bake, a toolbox
     * change). */
    bootFailures: Type.Optional(
      Type.Object(
        {
          count: Type.Integer({ minimum: 1 }),
          retryAt: Type.Optional(Type.String()),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false, $id: "PrebuildWarmPool" },
);
export type PrebuildWarmPool = Static<typeof PrebuildWarmPoolSchema>;

/** `PUT /v1/prebuilds/:ref/warm-pool` (server admins): the warm pool of the
 * prebuild's recipe. `orgId` defaults to the pool's current org, else the
 * default org. */
export const SetPrebuildWarmPoolRequestSchema = Type.Object(
  {
    size: Type.Integer({ minimum: 0 }),
    orgId: Type.Optional(Type.String({ minLength: 1 })),
  },
  { additionalProperties: false, $id: "SetPrebuildWarmPoolRequest" },
);
export type SetPrebuildWarmPoolRequest = Static<
  typeof SetPrebuildWarmPoolRequestSchema
>;

/** A stored prebuild snapshot, as returned by `GET /v1/prebuilds`. Carries
 * the base image, the original spec (its `repos` say what it contains),
 * opaque metadata and creation time so clients can list prebuilds and
 * one-tap spawn from them. */
export const PrebuildRecordSchema = Type.Object(
  {
    ref: Type.String(),
    hash: Type.String(),
    image: Type.String(),
    parent: Type.Optional(Type.String()),
    metadata: Type.Optional(Type.Record(Type.String(), Type.String())),
    /** The original request, so the console/checker can replay/refresh it. */
    spec: Type.Optional(PrebuildSpecSchema),
    /** Remote HEAD of each baked repo (by clone path) at bake time. */
    repoHeads: Type.Optional(Type.Record(Type.String(), Type.String())),
    /** True when a sandbox boots from this snapshot or a prebuild is chained
     * on it — such a snapshot cannot be deleted. */
    inUse: Type.Optional(Type.Boolean()),
    /** The recipe's warm pool, when it has one (added by the API). */
    warmPool: Type.Optional(PrebuildWarmPoolSchema),
    createdAt: Type.String(),
  },
  { additionalProperties: false, $id: "PrebuildRecord" },
);
export type PrebuildRecord = Static<typeof PrebuildRecordSchema>;
