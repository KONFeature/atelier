import { and, eq } from "drizzle-orm";
import { getDatabase } from "../../db/client.ts";
import {
  prebuildWarmPools,
  type WarmSandboxState,
  warmSandboxes,
} from "../../db/schema.ts";

/** A recipe's warm pool setting (`prebuild_warm_pools`). */
export interface WarmPoolSetting {
  poolId: string;
  size: number;
  orgId?: string;
  updatedBy?: string;
  updatedAt: string;
  lastSpawnedAt?: string;
}

/** A booted, unclaimed sandbox of a pool (`warm_sandboxes`). */
export interface WarmSandbox {
  sandboxId: string;
  poolId: string;
  warmKey: string;
  state: WarmSandboxState;
  createdAt: string;
}

type SettingRow = typeof prebuildWarmPools.$inferSelect;

function toSetting(row: SettingRow): WarmPoolSetting {
  return {
    poolId: row.poolId,
    size: row.size,
    ...(row.orgId ? { orgId: row.orgId } : {}),
    ...(row.updatedBy ? { updatedBy: row.updatedBy } : {}),
    updatedAt: row.updatedAt,
    ...(row.lastSpawnedAt ? { lastSpawnedAt: row.lastSpawnedAt } : {}),
  };
}

/** Data access for the warm pool settings and their warm sandboxes. */
export class WarmPoolRepository {
  getSetting(poolId: string): WarmPoolSetting | undefined {
    const row = getDatabase()
      .select()
      .from(prebuildWarmPools)
      .where(eq(prebuildWarmPools.poolId, poolId))
      .get();
    return row ? toSetting(row) : undefined;
  }

  listSettings(): WarmPoolSetting[] {
    return getDatabase().select().from(prebuildWarmPools).all().map(toSetting);
  }

  putSetting(setting: {
    poolId: string;
    size: number;
    orgId?: string;
    updatedBy?: string;
    updatedAt: string;
  }): void {
    const values = {
      size: setting.size,
      orgId: setting.orgId ?? null,
      updatedBy: setting.updatedBy ?? null,
      updatedAt: setting.updatedAt,
    };
    getDatabase()
      .insert(prebuildWarmPools)
      .values({ poolId: setting.poolId, ...values })
      .onConflictDoUpdate({ target: prebuildWarmPools.poolId, set: values })
      .run();
  }

  deleteSetting(poolId: string): void {
    getDatabase()
      .delete(prebuildWarmPools)
      .where(eq(prebuildWarmPools.poolId, poolId))
      .run();
  }

  setLastSpawnedAt(poolId: string, at: string): void {
    getDatabase()
      .update(prebuildWarmPools)
      .set({ lastSpawnedAt: at })
      .where(eq(prebuildWarmPools.poolId, poolId))
      .run();
  }

  listSandboxes(): WarmSandbox[] {
    return getDatabase().select().from(warmSandboxes).all();
  }

  addSandbox(sandbox: WarmSandbox): void {
    getDatabase().insert(warmSandboxes).values(sandbox).run();
  }

  /** `warm` → `claiming`, only from `warm`: false when another claim (or a
   * removal) got there first. */
  markClaiming(sandboxId: string): boolean {
    const updated = getDatabase()
      .update(warmSandboxes)
      .set({ state: "claiming" })
      .where(
        and(
          eq(warmSandboxes.sandboxId, sandboxId),
          eq(warmSandboxes.state, "warm"),
        ),
      )
      .returning({ sandboxId: warmSandboxes.sandboxId })
      .all();
    return updated.length === 1;
  }

  removeSandbox(sandboxId: string): void {
    getDatabase()
      .delete(warmSandboxes)
      .where(eq(warmSandboxes.sandboxId, sandboxId))
      .run();
  }
}
