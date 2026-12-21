/**
 * Warm pools (docs/architecture.md "Warm pools"): per prebuild recipe, a
 * number of sandboxes booted ahead of any request, so a spawn of that recipe
 * takes one in a second or two instead of booting.
 *
 *  - A pool is a setting of the recipe (`prebuildRecipeKey`, hashed to a
 *    pool id): a size and the org its sandboxes run in. A server admin sets
 *    it, or the recipe declares `warmPool` in a call by its creator or an
 *    admin.
 *  - The reconciler keeps that many warm sandboxes booted: the recipe's
 *    current snapshot (never baked here: a stale recipe gets the normal
 *    prebuild job), the org's auto-inject toolboxes, default resources, and
 *    no owner. Each records its warm key, a hash of everything a claim
 *    cannot change once booted; a sandbox whose key no longer matches (a
 *    re-bake, a toolbox change, another default size) is replaced.
 *  - A spawn whose fully resolved spec has the key of a ready warm sandbox
 *    claims it (`claim`): the sandbox is handed over to the requester's spec
 *    (owner, name, metadata, env, files) instead of a cold boot.
 *  - Warm sandboxes are reachable by nobody (control/sandbox-access.ts),
 *    hidden from every list, never idle-paused, adopted after a restart.
 *  - A stale recipe keeps its warm sandboxes claimable while it re-bakes;
 *    the replacements boot once the new snapshot exists, and the old ones go
 *    only when the target is ready on it (the pool overshoots its size
 *    meanwhile).
 *  - Leak control: a pool is only filled while its recipe was spawned within
 *    `prebuild.warmPoolIdleDays`, and every pool together is capped by
 *    `prebuild.warmPoolMaxTotal`.
 *
 * Lives in api/app because a warm boot needs the same spec resolution as a
 * spawn (control's toolboxes and enrichment, the runtime's prebuilds).
 */
import { createHash } from "node:crypto";
import {
  type CreateSandboxResponse,
  canonicalJson,
  type JobRecord,
  type PrebuildRecord,
  type PrebuildSpec,
  type PrebuildWarmPool,
  prebuildJobTarget,
  prebuildRecipeKey,
  SANDBOX_ORG_ANNOTATION,
  SANDBOX_WARM_POOL_METADATA,
  type SandboxSecurity,
  type SandboxSpec,
  type SetPrebuildWarmPoolRequest,
} from "@atelier/spec";
import type {
  ControlContainer,
  WarmPoolSetting,
  WarmSandbox,
} from "../../control/index.ts";
import type {
  JobService,
  PrebuildLookup,
  RuntimeService,
} from "../../runtime/index.ts";
import {
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from "../../shared/errors.ts";
import { OWNER_ID_METADATA } from "../../shared/lib/git-attribution.ts";
import { safeNanoid } from "../../shared/lib/id.ts";
import { createChildLogger } from "../../shared/lib/logger.ts";
import {
  defaultMemoryMb,
  defaultVcpus,
} from "../../shared/lib/runtime-config.ts";
import { ownedJobMetadata } from "../job-access.ts";
import { composeSpawnSpec } from "./spawn-spec.ts";
import type { ToolboxOps } from "./toolbox-ops.ts";

const log = createChildLogger("warm-pools");

/** Warm boots in flight at once, server-wide: a pool never stampedes. */
const BOOT_CONCURRENCY = 2;
/** After a failed warm boot, its pool boots nothing for this long, twice as
 * long after each further failure in a row (up to `BOOT_RETRY_MAX_MS`);
 * after `BOOT_MAX_FAILURES` in a row, nothing until its warm key changes. */
const BOOT_RETRY_MS = 5 * 60_000;
const BOOT_RETRY_MAX_MS = 2 * 60 * 60_000;
const BOOT_MAX_FAILURES = 5;
/** A pool's stale recipe gets a re-bake job at most this often; after each
 * failed one, twice as long, up to `REBAKE_MAX_INTERVAL_MS`. */
const REBAKE_INTERVAL_MS = 15 * 60_000;
const REBAKE_MAX_INTERVAL_MS = 6 * 60 * 60_000;
/** A pool's recipe lookup (its repos' `ls-remote`) is reused this long by
 * the per-minute pass; a finished bake, refresh or image build
 * (`watchJobs`) or a setting change drops it sooner. */
const LOOKUP_TTL_MS = 3 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

/** The job kinds whose success can move a pool's warm key: a bake (a new
 * snapshot), a toolbox refresh (a new pinned version), an image build (a
 * stale recipe). */
const KEY_MOVING_JOBS = new Set<JobRecord["kind"]>([
  "prebuild",
  "toolbox-refresh",
  "image-build",
]);

/** A recipe's pool id: every snapshot of the recipe shares it. */
export function warmPoolId(recipe: PrebuildSpec): string {
  return createHash("sha256")
    .update(prebuildRecipeKey(recipe))
    .digest("hex")
    .slice(0, 32);
}

/** The part of `security` that changes the pod, normalized: privileged
 * and internet egress only. `undefined` when it asks for neither (`open`
 * egress and `privileged: false` boot the same pod as no `security`, which
 * is what `RuntimeService.handOver` compares). */
function warmSecurity(
  security: SandboxSecurity | undefined,
): SandboxSecurity | undefined {
  const privileged = security?.privileged === true;
  const internet = security?.egress === "internet";
  if (!privileged && !internet) return undefined;
  return {
    ...(privileged ? { privileged: true } : {}),
    ...(internet ? { egress: "internet" as const } : {}),
  };
}

/**
 * What a claim cannot change in a booted sandbox, hashed: the boot's
 * source, toolsets, resources, processes, ports, hooks and caches, the env
 * and files its processes started with, the org (its secrets) and the
 * merged security (the pod's privileges and egress label). Two specs with
 * the same key boot the same sandbox, whoever owns it. `security` is hashed
 * only when it asks for privileged or internet egress (`warmSecurity`), so
 * the keys of sandboxes that ask for neither stay what they were before it
 * existed.
 */
export function warmKey(spec: SandboxSpec): string {
  const security = warmSecurity(spec.security);
  return createHash("sha256")
    .update(
      canonicalJson({
        source: spec.source,
        toolsets: spec.toolsets ?? [],
        resources: spec.resources,
        processes: spec.processes ?? [],
        ports: spec.ports ?? [],
        hooks: spec.hooks ?? {},
        caches: spec.caches ?? [],
        env: spec.env ?? {},
        files: spec.files ?? [],
        org: spec.annotations?.[SANDBOX_ORG_ANNOTATION] ?? null,
        ...(security ? { security } : {}),
      }),
    )
    .digest("hex");
}

export interface WarmPoolsDeps {
  runtime: RuntimeService;
  control: ControlContainer;
  jobs: JobService;
  toolboxes: Pick<ToolboxOps, "resolveForSpawn">;
  now?: () => number;
}

/** What one pass found for a pool with a share of the cap: `hold` keeps
 * its sandboxes as they are (its spec could not be resolved this time: a
 * repo HEAD that did not resolve, an error); `stale` keeps them too, while
 * the recipe re-bakes (nothing boots on the old snapshot); else the spec its
 * warm sandboxes boot. */
type PoolResolution =
  | { hold: true }
  | { stale: true }
  | { spec: SandboxSpec; key: string; recipe: PrebuildSpec };

/** What one pass wants for a pool: how many warm sandboxes (its share of
 * the cap) and how they are kept. */
type PoolPlan = { target: 0 } | ({ target: number } & PoolResolution);

export class WarmPools {
  private readonly runtime: RuntimeService;
  private readonly control: ControlContainer;
  private readonly jobs: JobService;
  private readonly toolboxes: Pick<ToolboxOps, "resolveForSpawn">;
  private readonly now: () => number;
  /** Warm sandboxes whose boot is running. */
  private readonly booting = new Set<string>();
  private readonly destroying = new Set<string>();
  /** Booting warm sandboxes to destroy once their boot ends, with why: a
   * destroy mid-boot could miss the VM the boot is still creating. */
  private readonly destroyAfterBoot = new Map<string, string>();
  /** Warm sandboxes a claim of this process is handing over: a `claiming`
   * row outside it was left by a claim that ended badly. */
  private readonly claimsInFlight = new Set<string>();
  /** Boots and destroys in flight (`settled` waits for them). */
  private readonly work = new Set<Promise<unknown>>();
  /** Consecutive failed warm boots per pool, of the warm key they had. */
  private readonly bootFailures = new Map<
    string,
    { count: number; at: number; key: string }
  >();
  private readonly rebakedAt = new Map<string, number>();
  /** Consecutive failed re-bakes per pool (cleared by a good one). */
  private readonly rebakeFailures = new Map<string, number>();
  /** The last lookup of each pool's recipe (`LOOKUP_TTL_MS`). */
  private readonly lookups = new Map<
    string,
    { at: number; found: PrebuildLookup }
  >();
  private pass: Promise<void> | undefined;
  private passAgain = false;

  constructor(deps: WarmPoolsDeps) {
    this.runtime = deps.runtime;
    this.control = deps.control;
    this.jobs = deps.jobs;
    this.toolboxes = deps.toolboxes;
    this.now = deps.now ?? Date.now;
  }

  // ── settings ───────────────────────────────────────────────────────────

  /**
   * A server admin sets the pool of the recipe behind prebuild `ref` (the
   * caller checks the admin part). The org defaults to the pool's current
   * one, else the default org, and the setter must be a member of it: its
   * warm sandboxes boot with that org's secrets and toolboxes. Another size
   * or org clears the pool's failed boots and re-bake backoff. Size 0 boots
   * nothing, so any admin may set it (before deleting the prebuild). The
   * routes
   * refuse a service account (its declared `warmPool` goes through
   * `saveDeclared`).
   */
  setPool(
    actorId: string,
    ref: string,
    req: SetPrebuildWarmPoolRequest,
  ): PrebuildWarmPool {
    const recipe = this.runtime.prebuildSpec(ref);
    if (!recipe) throw new NotFoundError("Prebuild", ref);
    const poolId = warmPoolId(recipe);
    if (
      req.orgId !== undefined &&
      !this.control.organizationService.getById(req.orgId)
    ) {
      throw new ValidationError(`Unknown organization ${req.orgId}`);
    }
    const current = this.control.warmPoolService.getSetting(poolId);
    const orgId =
      req.orgId ?? current?.orgId ?? this.control.defaultOrg.defaultOrgId();
    if (req.size > 0 && orgId !== undefined && !this.isMember(orgId, actorId)) {
      throw new ForbiddenError(
        `Only a member of organization ${orgId} can run a warm pool in it`,
      );
    }
    this.control.warmPoolService.setSetting(
      poolId,
      { size: req.size, orgId, updatedBy: actorId },
      new Date(this.now()),
    );
    log.info({ poolId, ref, size: req.size, orgId }, "warm pool set");
    // Another size or org restarts a pool whose boots or re-bakes stopped.
    if (current?.size !== req.size || current.orgId !== orgId) {
      this.forget(poolId);
    } else {
      this.lookups.delete(poolId);
    }
    void this.reconcile();
    return this.status(poolId);
  }

  /**
   * Save the `warmPool` a recipe declares: only for the recipe's creator
   * (the `createdBy` of its oldest snapshot) or a human server admin, like
   * its dev servers, and never over a pool a human server admin set (unless
   * by one). Anyone else's value is ignored. A service account is never an
   * admin here, even one owning the default org: its declaration is a
   * creator's (`isPoolAdmin`). The org stays the pool's while the
   * caller is a member of it (a creator spawning from two orgs does not
   * flip it), else it is the org the call resolved. A no-op without a
   * declared value or when nothing changes.
   */
  saveDeclared(
    userId: string,
    recipe: PrebuildSpec | undefined,
    orgId: string | undefined,
  ): void {
    const size = recipe?.warmPool;
    if (!recipe || size === undefined) return;
    const poolId = warmPoolId(recipe);
    const admin = this.isPoolAdmin(userId);
    if (!admin && this.runtime.prebuildCreator(recipe) !== userId) {
      log.info(
        { poolId, userId },
        "declared warm pool ignored: not the recipe's creator nor an admin",
      );
      return;
    }
    const current = this.control.warmPoolService.getSetting(poolId);
    if (current && !admin && this.isPoolAdmin(current.updatedBy)) {
      if (current.size !== size) {
        log.info(
          { poolId, userId },
          "declared warm pool ignored: a server admin set this pool",
        );
      }
      return;
    }
    const org =
      current?.orgId !== undefined && this.isMember(current.orgId, userId)
        ? current.orgId
        : orgId;
    if (current?.size === size && current.orgId === org) return;
    this.control.warmPoolService.setSetting(
      poolId,
      { size, orgId: org, updatedBy: userId },
      new Date(this.now()),
    );
    log.info({ poolId, size, orgId: org }, "declared warm pool saved");
    this.forget(poolId);
    void this.reconcile();
  }

  /** Record a spawn of the recipe `spec` boots from (claim or cold), which
   * keeps its pool filled (`prebuild.warmPoolIdleDays`). */
  noteSpawn(spec: SandboxSpec): void {
    if (!("snapshot" in spec.source)) return;
    const recipe = this.runtime.prebuildSpec(spec.source.snapshot);
    if (recipe) {
      this.control.warmPoolService.noteSpawn(
        warmPoolId(recipe),
        new Date(this.now()),
      );
    }
  }

  /** The pool of a recipe, as `GET /v1/prebuilds` shows it. */
  status(poolId: string): PrebuildWarmPool {
    const setting = this.control.warmPoolService.getSetting(poolId);
    const rows = this.control.warmPoolService
      .listSandboxes()
      .filter((s) => s.poolId === poolId && s.state === "warm");
    const live = rows.filter(
      (s) =>
        !this.destroying.has(s.sandboxId) &&
        !this.destroyAfterBoot.has(s.sandboxId),
    );
    const booting = live.filter((s) => !this.isReady(s)).length;
    const failed = this.bootFailures.get(poolId);
    const retryAt = failed && this.bootRetryAt(failed);
    return {
      size: setting?.size ?? 0,
      target: this.targetOf(setting),
      ready: live.length - booting,
      booting,
      ...(failed
        ? {
            bootFailures: {
              count: failed.count,
              ...(retryAt !== undefined
                ? { retryAt: new Date(retryAt).toISOString() }
                : {}),
            },
          }
        : {}),
      ...(setting?.orgId ? { orgId: setting.orgId } : {}),
      ...(setting?.lastSpawnedAt
        ? { lastSpawnedAt: setting.lastSpawnedAt }
        : {}),
    };
  }

  /**
   * `records` with their recipe's pool, on those that have one, as `viewer`
   * sees it: the pool is found from the stored recipe (a list masks env
   * values and file contents for most viewers, which would hash to another
   * pool), and its org and last spawn show only to a server admin or a
   * member of that org.
   */
  decorate(records: PrebuildRecord[], viewer: string): PrebuildRecord[] {
    const pools = new Set([
      ...this.control.warmPoolService.listSettings().map((s) => s.poolId),
      ...this.control.warmPoolService.listSandboxes().map((s) => s.poolId),
    ]);
    if (pools.size === 0) return records;
    const admin = this.isAdmin(viewer);
    const statuses = new Map<string, PrebuildWarmPool>();
    return records.map((record) => {
      const recipe = this.runtime.prebuildSpec(record.ref) ?? record.spec;
      if (!recipe) return record;
      const poolId = warmPoolId(recipe);
      if (!pools.has(poolId)) return record;
      let status = statuses.get(poolId);
      if (!status) {
        const full = this.status(poolId);
        const { orgId, lastSpawnedAt: _lastSpawnedAt, ...rest } = full;
        status =
          admin || (orgId !== undefined && this.isMember(orgId, viewer))
            ? full
            : rest;
        statuses.set(poolId, status);
      }
      return { ...record, warmPool: status };
    });
  }

  // ── claim ──────────────────────────────────────────────────────────────

  /** The org the pool's warm sandboxes run in (a spawn in another one
   * cannot match them). */
  orgOf(poolId: string): string | undefined {
    return this.control.warmPoolService.getSetting(poolId)?.orgId;
  }

  /** Whether the pool has a warm sandbox a claim could take right now (a
   * cheap check before resolving a spawn's whole spec). */
  hasReady(poolId: string): boolean {
    if (this.maxTotal() === 0) return false;
    return this.control.warmPoolService
      .listSandboxes()
      .some((s) => s.poolId === poolId && this.isReady(s));
  }

  /** Whether any pool has a warm sandbox a claim could take right now. */
  anyReady(): boolean {
    return (
      this.maxTotal() > 0 &&
      this.control.warmPoolService.listSandboxes().some((s) => this.isReady(s))
    );
  }

  /** The snapshot the newest ready warm sandbox of the pool booted from. */
  async readySnapshot(poolId: string): Promise<string | undefined> {
    if (this.maxTotal() === 0) return undefined;
    const newest = this.control.warmPoolService
      .listSandboxes()
      .filter((s) => s.poolId === poolId && this.isReady(s))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    try {
      return newest
        ? (await this.runtime.get(newest.sandboxId)).bootedFrom?.ref
        : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Hand a ready warm sandbox of `poolId` whose warm key matches `spec` (a
   * spawn's fully resolved spec, owner stamped) over to that spec, or
   * nothing (the spawn boots cold). The pick and its `claiming` mark happen
   * in one synchronous step, so two spawns never take the same sandbox. A
   * failed hand-over destroys the sandbox (it may hold some of the
   * requester's files) and misses.
   */
  async claim(
    poolId: string,
    spec: SandboxSpec,
  ): Promise<CreateSandboxResponse | undefined> {
    if (this.maxTotal() === 0) {
      log.info({ poolId, reason: "warm pools off" }, "warm pool miss");
      return undefined;
    }
    const key = warmKey(spec);
    const rows = this.control.warmPoolService
      .listSandboxes()
      .filter((s) => s.poolId === poolId && this.isReady(s));
    const pick = rows.find((s) => s.warmKey === key);
    if (!pick) {
      log.info(
        {
          poolId,
          reason: rows.length > 0 ? "warm key mismatch" : "none ready",
        },
        "warm pool miss",
      );
      return undefined;
    }
    if (!this.control.warmPoolService.markClaiming(pick.sandboxId)) {
      log.info({ poolId, reason: "claimed meanwhile" }, "warm pool miss");
      return undefined;
    }
    const id = pick.sandboxId;
    this.claimsInFlight.add(id);
    try {
      const created = await this.runtime.handOver(id, spec);
      this.control.warmPoolService.removeSandbox(id);
      this.noteSpawn(spec);
      log.info({ poolId, id }, "warm pool hit: sandbox claimed");
      return created;
    } catch (err) {
      log.warn(
        { poolId, id, err, reason: "hand-over failed" },
        "warm pool miss",
      );
      this.destroy(id, "failed claim");
      return undefined;
    } finally {
      this.claimsInFlight.delete(id);
      void this.reconcile();
    }
  }

  // ── reconcile ──────────────────────────────────────────────────────────

  /**
   * One reconciler pass, now or right after the running one (concurrent
   * requests coalesce into a single extra pass). Never rejects. Triggered
   * after a setting change, a claim, a toolbox change, a finished bake or
   * refresh (`watchJobs`) and every minute by the scheduler.
   */
  reconcile(): Promise<void> {
    if (this.pass) {
      this.passAgain = true;
      return this.pass;
    }
    this.pass = (async () => {
      try {
        do {
          this.passAgain = false;
          await this.reconcileOnce();
        } while (this.passAgain);
      } catch (err) {
        log.error({ err }, "warm pool reconcile failed");
      } finally {
        this.pass = undefined;
      }
    })();
    return this.pass;
  }

  /** Reconcile after every job that may move a warm key (a bake, a toolbox
   * refresh, an image build), until `signal` aborts. */
  watchJobs(signal: AbortSignal): void {
    this.jobs.subscribe(signal, (job) => {
      if (job.status === "succeeded" && KEY_MOVING_JOBS.has(job.kind)) {
        this.lookups.clear();
        void this.reconcile();
      }
    });
  }

  /** Until the boots and destroys started so far (and any they trigger)
   * have finished: for tests and an orderly shutdown. */
  async settled(): Promise<void> {
    while (this.pass || this.work.size > 0) {
      await this.pass;
      await Promise.allSettled([...this.work]);
    }
  }

  /**
   * After a restart: a warm sandbox that is not running any more (its boot
   * died with the server, or its pod did) is destroyed, and so is one left
   * `claiming` unless its hand-over finished (it may hold some of a
   * requester's credentials). A sandbox carrying the warm metadata with no
   * row is destroyed too, unless it has an owner. The rest are adopted as
   * they are.
   */
  async adopt(): Promise<void> {
    const rows = this.control.warmPoolService.listSandboxes();
    const known = new Set(rows.map((s) => s.sandboxId));
    for (const row of rows) {
      const id = row.sandboxId;
      const labels = this.runtime.getLabels(id);
      if (!labels) {
        this.control.warmPoolService.removeSandbox(id);
      } else if (row.state === "claiming") {
        if (labels.metadata[SANDBOX_WARM_POOL_METADATA] === undefined) {
          // The hand-over stored the requester's spec: it is theirs.
          this.control.warmPoolService.removeSandbox(id);
        } else {
          this.destroy(id, "claim interrupted by a restart");
        }
      } else if (this.runtime.getStatus(id) !== "running") {
        this.destroy(id, "not running after a restart");
      }
    }
    for (const s of this.runtime.list()) {
      if (!s.metadata[SANDBOX_WARM_POOL_METADATA] || known.has(s.id)) continue;
      // Someone's sandbox carrying the key (a warm boot never has an owner):
      // not ours to destroy.
      if (s.metadata[OWNER_ID_METADATA]) {
        log.warn(
          { id: s.id, owner: s.metadata[OWNER_ID_METADATA] },
          "an owned sandbox carries the warm pool metadata; left alone",
        );
        continue;
      }
      this.destroy(s.id, "warm sandbox without a pool row");
    }
    await Promise.allSettled([...this.work]);
    await this.reconcile();
  }

  private async reconcileOnce(): Promise<void> {
    const listed = this.control.warmPoolService.listSettings();
    const rows = this.control.warmPoolService.listSandboxes();
    // The common case: no pool anywhere, nothing to list.
    if (listed.length === 0 && rows.length === 0) return;
    const recipes = this.currentRecipes();
    // A recipe whose every snapshot was deleted takes its setting along
    // (its warm sandboxes, if any, go below: no recipe, no target).
    const settings = new Map<string, WarmPoolSetting>();
    for (const setting of listed) {
      if (recipes.has(setting.poolId)) {
        settings.set(setting.poolId, setting);
      } else {
        this.control.warmPoolService.deleteSetting(setting.poolId);
        this.forget(setting.poolId);
        log.info({ poolId: setting.poolId }, "warm pool of a deleted recipe");
      }
    }
    // Resolve every pool's spec first (async), then act on a fresh read of
    // the table in one synchronous step: a claim may have run meanwhile.
    // Only a pool with a share of the cap is resolved (no ls-remote, no
    // re-bake for the others). A pool that cannot use all of its share this
    // pass (stale, held, its boots stopped or backing off) is limited to
    // what it can use, and the rest goes to the next pools.
    const resolved = new Map<string, PoolResolution>();
    const limits = new Map<string, number>();
    let targets = this.allocate(settings, recipes, rows, limits);
    for (let again = true; again; ) {
      again = false;
      for (const [poolId, share] of targets) {
        const recipe = recipes.get(poolId);
        if (resolved.has(poolId) || !recipe) continue;
        const resolution = await this.resolve(
          poolId,
          settings.get(poolId),
          recipe,
        );
        resolved.set(poolId, resolution);
        const usable = this.usable(poolId, resolution, rows);
        if (usable === undefined) continue;
        limits.set(poolId, usable);
        if (usable < share) again = true;
      }
      if (again) targets = this.allocate(settings, recipes, rows, limits);
    }
    // Admin-set pools first (`allocate`'s order), then the rest.
    const plans = new Map<string, PoolPlan>();
    for (const poolId of [
      ...targets.keys(),
      ...settings.keys(),
      ...rows.map((s) => s.poolId),
    ]) {
      if (plans.has(poolId)) continue;
      const target = targets.get(poolId) ?? 0;
      const resolution = resolved.get(poolId);
      plans.set(
        poolId,
        target > 0 && resolution ? { target, ...resolution } : { target: 0 },
      );
    }
    this.act(plans);
  }

  /**
   * Each pool's share of `prebuild.warmPoolMaxTotal` (minus the sandboxes
   * being claimed), up to its `targetOf`: admin-set pools first, then the
   * declared ones. Within each, a pool first keeps the warm sandboxes it
   * has (a full cap does not churn), then the rest goes one per pool per
   * round, so one pool cannot take it all. A pool in `limits` wants at most
   * that many (what it can use this pass). Pools with no share are absent,
   * in that order.
   */
  private allocate(
    settings: Map<string, WarmPoolSetting>,
    recipes: Map<string, PrebuildSpec>,
    rows: WarmSandbox[],
    limits: Map<string, number>,
  ): Map<string, number> {
    const live = rows.filter(
      (s) =>
        !this.destroying.has(s.sandboxId) &&
        !this.destroyAfterBoot.has(s.sandboxId),
    );
    let free =
      this.maxTotal() - live.filter((s) => s.state === "claiming").length;
    const wants = [...settings.values()]
      .filter((setting) => recipes.has(setting.poolId))
      .map((setting) => ({
        poolId: setting.poolId,
        want: Math.min(
          this.targetOf(setting),
          limits.get(setting.poolId) ?? Number.POSITIVE_INFINITY,
        ),
        admin: this.isPoolAdmin(setting.updatedBy),
        have: live.filter(
          (s) => s.poolId === setting.poolId && s.state === "warm",
        ).length,
      }))
      .filter((w) => w.want > 0);
    const targets = new Map<string, number>();
    for (const admin of [true, false]) {
      const group = wants.filter((w) => w.admin === admin);
      for (const w of group) {
        const kept = Math.max(0, Math.min(w.have, w.want, free));
        targets.set(w.poolId, kept);
        free -= kept;
      }
      let granted = true;
      while (free > 0 && granted) {
        granted = false;
        for (const w of group) {
          const share = targets.get(w.poolId) ?? 0;
          if (free <= 0 || share >= w.want) continue;
          targets.set(w.poolId, share + 1);
          free--;
          granted = true;
        }
      }
    }
    for (const [poolId, share] of targets) {
      if (share === 0) targets.delete(poolId);
    }
    return targets;
  }

  private async resolve(
    poolId: string,
    setting: WarmPoolSetting | undefined,
    recipe: PrebuildSpec,
  ): Promise<PoolResolution> {
    try {
      const creator = this.runtime.prebuildCreator(recipe);
      const found = await this.lookup(poolId, recipe, creator);
      if (found.state === "unresolved") {
        log.info(
          { poolId, repos: found.repos },
          "warm pool holds: a repo HEAD did not resolve",
        );
        return { hold: true };
      }
      if (found.state === "stale") {
        // Like the scheduler's rebuilds of moved prebuilds.
        if (this.control.serverConfigService.get("prebuild.gitTracking")) {
          this.rebake(poolId, recipe, creator);
        }
        return { stale: true };
      }
      const spec = await this.warmSpec(found.snapshot.ref, setting?.orgId);
      return { spec, key: warmKey(spec), recipe };
    } catch (err) {
      log.warn({ poolId, err }, "warm pool spec could not be resolved");
      return { hold: true };
    }
  }

  /** How many warm sandboxes a pool can use this pass, when it cannot
   * boot more (undefined: no limit): the ones it has while its recipe is
   * stale, it holds, or its boots are stopped or backing off (`act` boots
   * nothing for it). */
  private usable(
    poolId: string,
    resolution: PoolResolution,
    rows: WarmSandbox[],
  ): number | undefined {
    const live = rows.filter(
      (s) =>
        s.poolId === poolId &&
        s.state === "warm" &&
        !this.destroying.has(s.sandboxId) &&
        !this.destroyAfterBoot.has(s.sandboxId),
    );
    if ("hold" in resolution || "stale" in resolution) return live.length;
    const failed = this.bootFailures.get(poolId);
    // Another key (a re-bake, a toolbox change) starts over (`act`).
    if (!failed || failed.key !== resolution.key) return undefined;
    const retryAt = this.bootRetryAt(failed);
    if (retryAt !== undefined && this.now() >= retryAt) return undefined;
    // Stopped for good: the old key's would only wait for a replacement.
    if (retryAt === undefined) {
      return live.filter((s) => s.warmKey === resolution.key).length;
    }
    return live.length;
  }

  /** Apply the plans: destroy dead, superseded and surplus warm sandboxes
   * (the old snapshot's only once the target is ready on the current one),
   * then boot the missing ones within the server-wide cap and boot
   * concurrency, one pool after the other. Synchronous, so no claim
   * interleaves. */
  private act(plans: Map<string, PoolPlan>): void {
    const rows = this.control.warmPoolService
      .listSandboxes()
      .filter(
        (s) =>
          !this.destroying.has(s.sandboxId) &&
          !this.destroyAfterBoot.has(s.sandboxId),
      );
    const missing = new Map<string, number>();
    // Old-snapshot sandboxes kept until their replacements are ready: they
    // do not count against the cap, so the replacements can boot.
    const superseded = new Set<string>();
    for (const [poolId, plan] of plans) {
      const alive = rows
        .filter((s) => s.poolId === poolId && s.state === "warm")
        .filter((s) => this.keepAlive(s));
      if ("hold" in plan || "stale" in plan) {
        // Kept as they are, within the pool's share of the cap.
        // (A stale recipe's are still claimable.)
        const surplus = [...alive]
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
          .slice(0, Math.max(0, alive.length - plan.target));
        for (const s of surplus) {
          this.destroy(s.sandboxId, "pool above its target");
        }
        continue;
      }
      const fresh: WarmSandbox[] = [];
      const old: WarmSandbox[] = [];
      for (const s of alive) {
        ("key" in plan && s.warmKey === plan.key ? fresh : old).push(s);
      }
      const replaced =
        "key" in plan &&
        fresh.filter((s) => this.isReady(s)).length >= plan.target;
      for (const s of old) {
        if ("key" in plan && !replaced) superseded.add(s.sandboxId);
        else this.destroy(s.sandboxId, "stale warm key or pool emptied");
      }
      fresh.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      for (const s of fresh.slice(plan.target)) {
        this.destroy(s.sandboxId, "pool above its target");
      }
      const need = plan.target - fresh.length;
      if (need > 0) missing.set(poolId, need);
    }
    for (const poolId of missing.keys()) {
      const failed = this.bootFailures.get(poolId);
      const plan = plans.get(poolId);
      if (!failed || !plan || !("key" in plan)) continue;
      // Another key (a re-bake, a toolbox change) starts over.
      if (failed.key !== plan.key) {
        this.bootFailures.delete(poolId);
        continue;
      }
      const retryAt = this.bootRetryAt(failed);
      if (retryAt === undefined || this.now() < retryAt) {
        missing.delete(poolId);
      }
    }
    this.sweepClaims();
    // Every warm sandbox counts against the cap until it is destroyed or
    // claimed, a `claiming` one included; not one already doomed (being
    // destroyed, or destroyed once its boot ends).
    const live = this.control.warmPoolService
      .listSandboxes()
      .filter(
        (s) =>
          !this.destroying.has(s.sandboxId) &&
          !this.destroyAfterBoot.has(s.sandboxId),
      );
    let total = live.filter((s) => !superseded.has(s.sandboxId)).length;
    const max = this.maxTotal();
    // A lowered cap (0: warm pools off): the newest warm sandboxes go, never
    // one being claimed.
    const surplus = live
      .filter((s) => s.state === "warm" && !superseded.has(s.sandboxId))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    for (const s of surplus) {
      if (total <= max) break;
      this.destroy(s.sandboxId, "above prebuild.warmPoolMaxTotal");
      total--;
    }
    // One boot per pool per round, so one pool cannot take the whole cap.
    while (missing.size > 0) {
      for (const [poolId, need] of missing) {
        const plan = plans.get(poolId);
        if (total >= max || this.booting.size >= BOOT_CONCURRENCY) return;
        if (!plan || !("key" in plan)) {
          missing.delete(poolId);
          continue;
        }
        this.boot(poolId, plan);
        total++;
        if (need <= 1) missing.delete(poolId);
        else missing.set(poolId, need - 1);
      }
    }
  }

  /** `claiming` rows no claim of this process holds (its hand-over failed
   * and so did the destroy): dropped once the hand-over stored the
   * claimer's spec (the sandbox is theirs, as `adopt` decides), else
   * destroyed, as it may hold some of the claimer's credentials. */
  private sweepClaims(): void {
    for (const s of this.control.warmPoolService.listSandboxes()) {
      const id = s.sandboxId;
      if (
        s.state !== "claiming" ||
        this.claimsInFlight.has(id) ||
        this.destroying.has(id)
      ) {
        continue;
      }
      const labels = this.runtime.getLabels(id);
      if (
        !labels ||
        labels.metadata[SANDBOX_WARM_POOL_METADATA] === undefined
      ) {
        this.control.warmPoolService.removeSandbox(id);
      } else {
        this.destroy(id, "claim abandoned");
      }
    }
  }

  /** Whether a `warm` row still stands for a booting or running sandbox. A
   * row whose sandbox is gone is dropped; one whose sandbox failed or
   * stopped is destroyed. */
  private keepAlive(s: WarmSandbox): boolean {
    const status = this.runtime.getStatus(s.sandboxId);
    if (this.booting.has(s.sandboxId) || status === "running") return true;
    if (status === undefined) {
      this.control.warmPoolService.removeSandbox(s.sandboxId);
    } else {
      this.destroy(s.sandboxId, `warm sandbox is ${status}`);
    }
    return false;
  }

  /** The newest stored recipe of every pool, by pool id. */
  private currentRecipes(): Map<string, PrebuildSpec> {
    const recipes = new Map<string, PrebuildSpec>();
    // Newest first: the first record of a recipe is its current one.
    for (const record of this.runtime.listPrebuilds()) {
      if (!record.spec) continue;
      const poolId = warmPoolId(record.spec);
      if (!recipes.has(poolId)) recipes.set(poolId, record.spec);
    }
    return recipes;
  }

  /** The recipe's snapshot lookup, reused for `LOOKUP_TTL_MS` (not one
   * whose repo HEADs did not resolve, nor one whose snapshot is gone). */
  private async lookup(
    poolId: string,
    recipe: PrebuildSpec,
    creator: string | undefined,
  ): Promise<PrebuildLookup> {
    const last = this.lookups.get(poolId);
    if (
      last &&
      this.now() - last.at < LOOKUP_TTL_MS &&
      (last.found.state !== "cached" ||
        this.runtime.prebuildSpec(last.found.snapshot.ref))
    ) {
      return last.found;
    }
    const found = await this.runtime.lookupPrebuild(recipe, {
      githubToken: creator
        ? await this.control.gitCredentials.token(creator)
        : undefined,
    });
    if (found.state === "unresolved") this.lookups.delete(poolId);
    else this.lookups.set(poolId, { at: this.now(), found });
    return found;
  }

  /**
   * The spec a spawn of the recipe in the pool's org would boot from its
   * current `snapshot`, minus the owner: default resources, the org's
   * auto-inject toolboxes.
   */
  private async warmSpec(
    snapshot: string,
    orgId: string | undefined,
  ): Promise<SandboxSpec> {
    const { spec } = await composeSpawnSpec(
      {
        runtime: this.runtime,
        control: this.control,
        toolboxes: this.toolboxes,
      },
      {
        spec: {
          source: { snapshot },
          resources: { vcpus: defaultVcpus(), memoryMb: defaultMemoryMb() },
        },
        orgId,
        selectors: [],
      },
    );
    return spec;
  }

  /** The normal prebuild job for a pool whose recipe went stale (a push,
   * a base image rebuild), with its creator's credentials, rate-limited and
   * backed off after failures. */
  private rebake(
    poolId: string,
    recipe: PrebuildSpec,
    creator: string | undefined,
  ): void {
    const wait = Math.min(
      REBAKE_INTERVAL_MS * 2 ** (this.rebakeFailures.get(poolId) ?? 0),
      REBAKE_MAX_INTERVAL_MS,
    );
    const last = this.rebakedAt.get(poolId);
    if (last !== undefined && this.now() - last < wait) return;
    if (
      this.jobs.findActive(
        (job) => job.kind === "prebuild" && job.metadata?.warmPool === poolId,
      )
    ) {
      return;
    }
    this.rebakedAt.set(poolId, this.now());
    log.info({ poolId }, "warm pool recipe is stale; dispatching a bake");
    this.jobs.dispatch(
      {
        kind: "prebuild",
        target: prebuildJobTarget(recipe),
        // The recipe's own labels minus the server-owned keys (an `owner`
        // or `sandboxId` there would show the job to someone else).
        metadata: {
          ...ownedJobMetadata(undefined, recipe.metadata),
          warmPool: poolId,
        },
      },
      async (signal, onLog) => {
        try {
          const snapshot = await this.runtime.prebuild(recipe, {
            githubToken: creator
              ? await this.control.gitCredentials.token(creator)
              : undefined,
            createdBy: creator,
            signal,
            onLog,
          });
          this.rebakeFailures.delete(poolId);
          this.lookups.delete(poolId);
          return snapshot;
        } catch (err) {
          this.rebakeFailures.set(
            poolId,
            (this.rebakeFailures.get(poolId) ?? 0) + 1,
          );
          throw err;
        }
      },
    );
  }

  private boot(
    poolId: string,
    plan: { spec: SandboxSpec; key: string; recipe: PrebuildSpec },
  ): void {
    const id = safeNanoid();
    const spec: SandboxSpec = {
      ...plan.spec,
      metadata: { ...plan.spec.metadata, [SANDBOX_WARM_POOL_METADATA]: poolId },
    };
    // The row first: a restart mid-boot finds it and cleans the sandbox up.
    this.control.warmPoolService.addSandbox(
      id,
      poolId,
      plan.key,
      new Date(this.now()),
    );
    this.booting.add(id);
    log.info({ poolId, id }, "booting a warm sandbox");
    this.jobs.dispatch(
      {
        kind: "sandbox-create",
        target: `warm: ${prebuildJobTarget(plan.recipe)}`,
        metadata: { sandboxId: id, warmPool: poolId },
        unpooled: true,
      },
      (_signal, onLog) =>
        this.track(
          (async () => {
            try {
              const created = await this.runtime.create(spec, {
                id,
                onProgress: onLog,
              });
              this.bootFailures.delete(poolId);
              return created;
            } catch (err) {
              const last = this.bootFailures.get(poolId);
              const count = last?.key === plan.key ? last.count + 1 : 1;
              this.bootFailures.set(poolId, {
                count,
                at: this.now(),
                key: plan.key,
              });
              log.warn({ poolId, id, err, count }, "warm boot failed");
              this.destroy(id, "boot failed");
              throw err;
            } finally {
              this.booting.delete(id);
              const reason = this.destroyAfterBoot.get(id);
              if (reason !== undefined) {
                this.destroyAfterBoot.delete(id);
                this.destroy(id, reason);
              }
              void this.reconcile();
            }
          })(),
        ),
    );
  }

  /** Destroy a warm sandbox and drop its row, in the background (once its
   * boot ends, when it is booting). A failure keeps the row: the next pass
   * tries again. */
  private destroy(id: string, reason: string): void {
    if (this.destroying.has(id)) return;
    if (this.booting.has(id)) {
      this.destroyAfterBoot.set(id, reason);
      return;
    }
    this.destroying.add(id);
    void this.track(
      (async () => {
        try {
          if (this.runtime.getStatus(id) !== undefined) {
            await this.jobs.track(
              {
                kind: "sandbox-destroy",
                target: id,
                metadata: { reason: `warm pool: ${reason}` },
              },
              () => this.runtime.destroy(id),
            );
          }
          this.control.warmPoolService.removeSandbox(id);
          log.info({ id, reason }, "warm sandbox destroyed");
        } catch (err) {
          log.warn({ id, reason, err }, "destroying a warm sandbox failed");
        } finally {
          this.destroying.delete(id);
        }
      })(),
    );
  }

  /** Drop what this process remembers of a pool: its recipe lookup, failed
   * boots and re-bake backoff. */
  private forget(poolId: string): void {
    this.lookups.delete(poolId);
    this.bootFailures.delete(poolId);
    this.rebakedAt.delete(poolId);
    this.rebakeFailures.delete(poolId);
  }

  /** When a pool may boot again after `failed` boots in a row; undefined
   * once it stopped (until its warm key changes). */
  private bootRetryAt(failed: {
    count: number;
    at: number;
  }): number | undefined {
    if (failed.count >= BOOT_MAX_FAILURES) return undefined;
    return (
      failed.at +
      Math.min(BOOT_RETRY_MS * 2 ** (failed.count - 1), BOOT_RETRY_MAX_MS)
    );
  }

  /** `prebuild.warmPoolMaxTotal`: every pool together (0: warm pools off). */
  private maxTotal(): number {
    return this.control.serverConfigService.get("prebuild.warmPoolMaxTotal");
  }

  private track<T>(work: Promise<T>): Promise<T> {
    this.work.add(work);
    const done = () => this.work.delete(work);
    work.then(done, done);
    return work;
  }

  /** Booted, unclaimed and free to take: `warm`, running, no boot, destroy
   * or other lifecycle op on it. */
  private isReady(s: WarmSandbox): boolean {
    return (
      s.state === "warm" &&
      !this.booting.has(s.sandboxId) &&
      !this.destroying.has(s.sandboxId) &&
      this.runtime.getStatus(s.sandboxId) === "running" &&
      !this.runtime.hasPendingOp(s.sandboxId)
    );
  }

  /** Whether `userId` (absent: nobody) is a member of `orgId`. */
  private isMember(orgId: string, userId: string | undefined): boolean {
    return (
      userId !== undefined &&
      this.control.orgMemberService.getMembership(orgId, userId) !== undefined
    );
  }

  /** Whether `userId` (absent: nobody) is a server admin. */
  private isAdmin(userId: string | undefined): boolean {
    return (
      userId !== undefined && this.control.defaultOrg.isServerAdmin(userId)
    );
  }

  /** Whether a pool set or declared by `userId` (absent: nobody) is an
   * admin's pool (uncapped, first in the cap, never overridden by a
   * creator): a server admin who is not a service account. A service
   * account owning the default org is a server admin, yet it declares a
   * pool through any spawn (`saveDeclared`), so it gets a creator's rights
   * only. */
  private isPoolAdmin(userId: string | undefined): boolean {
    return (
      userId !== undefined &&
      this.control.userService.getById(userId)?.kind !== "service" &&
      this.isAdmin(userId)
    );
  }

  /** How many warm sandboxes the pool wants now: its size (at most
   * `prebuild.warmPoolDeclaredMax` unless a human server admin set it,
   * `isPoolAdmin`) while the
   * recipe was spawned (or the pool set) within `prebuild.warmPoolIdleDays`,
   * else 0. A pool in an org that no longer exists, or whose setter is no
   * longer a member of it (they no longer get its secrets), wants none.
   * `allocate` fits every pool under the server-wide cap. */
  private targetOf(setting: WarmPoolSetting | undefined): number {
    if (!setting || setting.size <= 0) return 0;
    if (
      setting.orgId &&
      (!this.control.organizationService.getById(setting.orgId) ||
        !this.isMember(setting.orgId, setting.updatedBy))
    ) {
      return 0;
    }
    const days = this.control.serverConfigService.get(
      "prebuild.warmPoolIdleDays",
    );
    const used = Math.max(
      Date.parse(setting.updatedAt),
      setting.lastSpawnedAt ? Date.parse(setting.lastSpawnedAt) : 0,
    );
    if (this.now() - used > days * DAY_MS) return 0;
    return this.isPoolAdmin(setting.updatedBy)
      ? setting.size
      : Math.min(
          setting.size,
          this.control.serverConfigService.get("prebuild.warmPoolDeclaredMax"),
        );
  }
}
