import { and, desc, eq, gt, isNull, lt, lte, notInArray } from "drizzle-orm";
import { getDatabase } from "../../db/client.ts";
import {
  oauthAuthorizationRequests,
  oauthClients,
  oauthCodes,
  oauthGrants,
  oauthTokens,
} from "../../db/schema.ts";

export type OAuthClientRow = typeof oauthClients.$inferSelect;
export type OAuthRequestRow = typeof oauthAuthorizationRequests.$inferSelect;
export type OAuthCodeRow = typeof oauthCodes.$inferSelect;
export type OAuthGrantRow = typeof oauthGrants.$inferSelect;
export type OAuthTokenRow = typeof oauthTokens.$inferSelect;

export interface SweepCounts {
  requests: number;
  codes: number;
  tokens: number;
  grants: number;
  clients: number;
}

export class OAuthRepository {
  /** Run `fn` in one SQLite transaction (synchronous only, not nestable:
   * the statements below must not open their own). */
  transaction<T>(fn: () => T): T {
    return getDatabase().transaction(() => fn());
  }

  // -- Clients ----------------------------------------------------------------

  getClient(id: string): OAuthClientRow | undefined {
    return getDatabase()
      .select()
      .from(oauthClients)
      .where(eq(oauthClients.id, id))
      .get();
  }

  /** Insert, or replace the metadata of a cached document (the first use
   * and creation time are kept). */
  upsertClient(row: OAuthClientRow): void {
    const {
      id: _id,
      createdAt: _createdAt,
      lastUsedAt: _used,
      ...update
    } = row;
    getDatabase()
      .insert(oauthClients)
      .values(row)
      .onConflictDoUpdate({ target: oauthClients.id, set: update })
      .run();
  }

  touchClient(id: string, at: string): void {
    getDatabase()
      .update(oauthClients)
      .set({ lastUsedAt: at })
      .where(eq(oauthClients.id, id))
      .run();
  }

  // -- Authorization requests ---------------------------------------------------

  createRequest(row: OAuthRequestRow): void {
    getDatabase().insert(oauthAuthorizationRequests).values(row).run();
  }

  getRequest(id: string): OAuthRequestRow | undefined {
    return getDatabase()
      .select()
      .from(oauthAuthorizationRequests)
      .where(eq(oauthAuthorizationRequests.id, id))
      .get();
  }

  /** Delete and return the request: the one statement that makes it single
   * use. */
  takeRequest(id: string): OAuthRequestRow | undefined {
    return getDatabase()
      .delete(oauthAuthorizationRequests)
      .where(eq(oauthAuthorizationRequests.id, id))
      .returning()
      .get();
  }

  // -- Codes -----------------------------------------------------------------------

  createCode(row: OAuthCodeRow): void {
    getDatabase().insert(oauthCodes).values(row).run();
  }

  getCode(codeHash: string): OAuthCodeRow | undefined {
    return getDatabase()
      .select()
      .from(oauthCodes)
      .where(eq(oauthCodes.codeHash, codeHash))
      .get();
  }

  /** Mark the code used and return it, unless it already was. */
  consumeCode(codeHash: string, at: string): OAuthCodeRow | undefined {
    return getDatabase()
      .update(oauthCodes)
      .set({ usedAt: at })
      .where(and(eq(oauthCodes.codeHash, codeHash), isNull(oauthCodes.usedAt)))
      .returning()
      .get();
  }

  setCodeGrant(codeHash: string, grantId: string): void {
    getDatabase()
      .update(oauthCodes)
      .set({ grantId })
      .where(eq(oauthCodes.codeHash, codeHash))
      .run();
  }

  // -- Grants ---------------------------------------------------------------------

  createGrant(row: OAuthGrantRow): void {
    getDatabase().insert(oauthGrants).values(row).run();
  }

  getGrant(id: string): OAuthGrantRow | undefined {
    return getDatabase()
      .select()
      .from(oauthGrants)
      .where(eq(oauthGrants.id, id))
      .get();
  }

  listGrantsByUser(userId: string): OAuthGrantRow[] {
    return getDatabase()
      .select()
      .from(oauthGrants)
      .where(eq(oauthGrants.userId, userId))
      .orderBy(desc(oauthGrants.createdAt))
      .all();
  }

  touchGrant(id: string, at: string): void {
    getDatabase()
      .update(oauthGrants)
      .set({ lastUsedAt: at })
      .where(eq(oauthGrants.id, id))
      .run();
  }

  /** Delete a grant and its tokens. */
  deleteGrant(id: string): void {
    this.transaction(() => {
      const db = getDatabase();
      db.delete(oauthTokens).where(eq(oauthTokens.grantId, id)).run();
      db.delete(oauthGrants).where(eq(oauthGrants.id, id)).run();
    });
  }

  // -- Tokens ---------------------------------------------------------------------

  createToken(row: OAuthTokenRow): void {
    getDatabase().insert(oauthTokens).values(row).run();
  }

  getToken(tokenHash: string): OAuthTokenRow | undefined {
    return getDatabase()
      .select()
      .from(oauthTokens)
      .where(eq(oauthTokens.tokenHash, tokenHash))
      .get();
  }

  /** Mark a refresh token rotated and link its successor; false when it
   * already was. */
  markRotated(tokenHash: string, at: string, replacedBy: string): boolean {
    const row = getDatabase()
      .update(oauthTokens)
      .set({ rotatedAt: at, replacedBy })
      .where(
        and(
          eq(oauthTokens.tokenHash, tokenHash),
          isNull(oauthTokens.rotatedAt),
        ),
      )
      .returning({ hash: oauthTokens.tokenHash })
      .get();
    return row !== undefined;
  }

  deleteToken(tokenHash: string): void {
    getDatabase()
      .delete(oauthTokens)
      .where(eq(oauthTokens.tokenHash, tokenHash))
      .run();
  }

  // -- Retention -------------------------------------------------------------------

  /** Delete what is expired, then grants left without a live refresh token
   * (and their tokens), then clients nobody has used since `idleBefore`
   * and that hold no grant. */
  sweep(now: string, idleBefore: string): SweepCounts {
    return this.transaction(() => {
      const db = getDatabase();
      const requests = db
        .delete(oauthAuthorizationRequests)
        .where(lte(oauthAuthorizationRequests.expiresAt, now))
        .returning()
        .all().length;
      const codes = db
        .delete(oauthCodes)
        .where(lte(oauthCodes.expiresAt, now))
        .returning()
        .all().length;
      let tokens = db
        .delete(oauthTokens)
        .where(lte(oauthTokens.expiresAt, now))
        .returning()
        .all().length;
      const liveRefresh = db
        .select({ id: oauthTokens.grantId })
        .from(oauthTokens)
        .where(
          and(
            eq(oauthTokens.kind, "refresh"),
            isNull(oauthTokens.rotatedAt),
            gt(oauthTokens.expiresAt, now),
          ),
        );
      const grants = db
        .delete(oauthGrants)
        .where(notInArray(oauthGrants.id, liveRefresh))
        .returning()
        .all().length;
      tokens += db
        .delete(oauthTokens)
        .where(
          notInArray(
            oauthTokens.grantId,
            db.select({ id: oauthGrants.id }).from(oauthGrants),
          ),
        )
        .returning()
        .all().length;
      const clients = db
        .delete(oauthClients)
        .where(
          and(
            notInArray(
              oauthClients.id,
              db.select({ id: oauthGrants.clientId }).from(oauthGrants),
            ),
            lt(oauthClients.lastUsedAt, idleBefore),
          ),
        )
        .returning()
        .all().length;
      const neverUsed = db
        .delete(oauthClients)
        .where(
          and(
            notInArray(
              oauthClients.id,
              db.select({ id: oauthGrants.clientId }).from(oauthGrants),
            ),
            isNull(oauthClients.lastUsedAt),
            lt(oauthClients.createdAt, idleBefore),
          ),
        )
        .returning()
        .all().length;
      return { requests, codes, tokens, grants, clients: clients + neverUsed };
    });
  }
}
