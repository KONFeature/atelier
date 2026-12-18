/**
 * Warm pool settings per prebuild recipe, and the ledger of the warm
 * sandboxes they booted. Storage and validation only: who may change a
 * setting, what a warm sandbox boots and when one is claimed are decided by
 * the api/ layer (`api/app/warm-pools.ts`), which knows the runtime.
 */
import { ValidationError } from "../../../shared/errors.ts";
import type {
  WarmPoolRepository,
  WarmPoolSetting,
  WarmSandbox,
} from "./warm-pool.repository.ts";

export class WarmPoolService {
  constructor(private readonly repository: WarmPoolRepository) {}

  getSetting(poolId: string): WarmPoolSetting | undefined {
    return this.repository.getSetting(poolId);
  }

  listSettings(): WarmPoolSetting[] {
    return this.repository.listSettings();
  }

  /** Set a pool's size and org, `at` that time. Resets its idle clock: a
   * pool just set fills at once, spawned or not. */
  setSetting(
    poolId: string,
    setting: { size: number; orgId?: string; updatedBy?: string },
    at: Date = new Date(),
  ): WarmPoolSetting {
    if (!Number.isInteger(setting.size) || setting.size < 0) {
      throw new ValidationError("warm pool size must be an integer >= 0");
    }
    this.repository.putSetting({
      poolId,
      ...setting,
      updatedAt: at.toISOString(),
    });
    return this.repository.getSetting(poolId) as WarmPoolSetting;
  }

  /** Forget a pool's setting (its recipe has no snapshot left). */
  deleteSetting(poolId: string): void {
    this.repository.deleteSetting(poolId);
  }

  /** Record a spawn of the pool's recipe (a claim or a cold boot). No-op
   * for a recipe without a pool. */
  noteSpawn(poolId: string, at: Date = new Date()): void {
    this.repository.setLastSpawnedAt(poolId, at.toISOString());
  }

  listSandboxes(): WarmSandbox[] {
    return this.repository.listSandboxes();
  }

  /** Whether `sandboxId` is a warm sandbox (unclaimed, or being claimed). */
  isWarm(sandboxId: string): boolean {
    return this.listSandboxes().some((s) => s.sandboxId === sandboxId);
  }

  addSandbox(
    sandboxId: string,
    poolId: string,
    warmKey: string,
    at: Date = new Date(),
  ): void {
    this.repository.addSandbox({
      sandboxId,
      poolId,
      warmKey,
      state: "warm",
      createdAt: at.toISOString(),
    });
  }

  /** Take a `warm` sandbox for a claim: false when it is no longer `warm`
   * (claimed or removed meanwhile). */
  markClaiming(sandboxId: string): boolean {
    return this.repository.markClaiming(sandboxId);
  }

  removeSandbox(sandboxId: string): void {
    this.repository.removeSandbox(sandboxId);
  }
}
