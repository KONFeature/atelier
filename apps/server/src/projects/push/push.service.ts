/**
 * Web Push: the server's VAPID key, people's subscriptions and delivery.
 * Endpoints and keys are capabilities, so neither is ever logged.
 */
import type { PushPayload, PushSubscriptionRequest } from "@atelier/spec";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { ConflictError, ValidationError } from "../../shared/errors.ts";
import { dashboardUrl } from "../../shared/lib/config.ts";
import { getDatabase } from "../../shared/lib/db.ts";
import { safeNanoid } from "../../shared/lib/id.ts";
import { createChildLogger } from "../../shared/lib/logger.ts";
import { pushKeys, pushSubscriptions } from "../db/schema.ts";
import {
  encryptPayload,
  fromBase64Url,
  importSubscriberKey,
  toBase64Url,
  vapidAuthorization,
} from "./webpush.ts";

const log = createChildLogger("push");

const MAX_PER_USER = 10;
const TIMEOUT_MS = 10_000;
const TTL_SECONDS = 24 * 60 * 60;
const ECDSA = { name: "ECDSA", namedCurve: "P-256" } as const;
const HOSTS = ["fcm.googleapis.com", "updates.push.services.mozilla.com"];
const HOST_SUFFIXES = [".push.apple.com", ".notify.windows.com"];

/** The URL to call, or null when the endpoint is not a known push service. */
export function parsePushEndpoint(endpoint: string): URL | null {
  const url = URL.parse(endpoint);
  if (!url) return null;
  // `port` is empty for the scheme's default, 443.
  const allowed =
    url.protocol === "https:" &&
    !url.port &&
    !url.username &&
    !url.password &&
    (HOSTS.includes(url.hostname) ||
      HOST_SUFFIXES.some((suffix) => url.hostname.endsWith(suffix)));
  return allowed ? url : null;
}

interface VapidKey {
  publicKey: string;
  privateKey: CryptoKey;
}

export interface PushServiceDeps {
  encrypt: (value: string) => string;
  decrypt: (value: string) => string;
  now?: () => Date;
  fetch?: (url: URL, init: RequestInit) => Promise<Response>;
}

export class PushService {
  private key?: Promise<VapidKey>;

  constructor(private readonly deps: PushServiceDeps) {}

  async publicKey(): Promise<string> {
    return (await this.vapidKey()).publicKey;
  }

  /** The caller has established that `userId` is a signed-in person. */
  async subscribe(
    userId: string,
    { endpoint, keys }: PushSubscriptionRequest,
  ): Promise<void> {
    if (!parsePushEndpoint(endpoint)) {
      throw new ValidationError("Unsupported push service endpoint");
    }
    const p256dh = fromBase64Url(keys.p256dh);
    const valid =
      fromBase64Url(keys.auth).length === 16 &&
      p256dh.length === 65 &&
      (await importSubscriberKey(p256dh).then(
        () => true,
        () => false,
      ));
    if (!valid) throw new ValidationError("Invalid push subscription keys");

    getDatabase().transaction((tx) => {
      const held = tx
        .select()
        .from(pushSubscriptions)
        .where(eq(pushSubscriptions.endpoint, endpoint))
        .get();
      // Only the browser that holds the subscription knows its keys.
      if (
        held &&
        held.userId !== userId &&
        (held.p256dh !== keys.p256dh || held.auth !== keys.auth)
      ) {
        throw new ConflictError("This device is registered to someone else");
      }
      tx.delete(pushSubscriptions)
        .where(eq(pushSubscriptions.endpoint, endpoint))
        .run();
      tx.insert(pushSubscriptions)
        .values({
          id: safeNanoid(),
          userId,
          endpoint,
          p256dh: keys.p256dh,
          auth: keys.auth,
          createdAt: this.now().toISOString(),
        })
        .run();
      const dropped = tx
        .select({ id: pushSubscriptions.id })
        .from(pushSubscriptions)
        .where(eq(pushSubscriptions.userId, userId))
        .orderBy(desc(pushSubscriptions.createdAt), desc(sql`rowid`))
        .all()
        .slice(MAX_PER_USER);
      if (dropped.length === 0) return;
      tx.delete(pushSubscriptions)
        .where(
          inArray(
            pushSubscriptions.id,
            dropped.map((row) => row.id),
          ),
        )
        .run();
    });
  }

  unsubscribe(userId: string, endpoint: string): void {
    getDatabase()
      .delete(pushSubscriptions)
      .where(
        and(
          eq(pushSubscriptions.userId, userId),
          eq(pushSubscriptions.endpoint, endpoint),
        ),
      )
      .run();
  }

  /** Best effort: a failed delivery is logged, never thrown. */
  async notify(userIds: string[], payload: PushPayload): Promise<void> {
    try {
      const rows = getDatabase()
        .select()
        .from(pushSubscriptions)
        .where(inArray(pushSubscriptions.userId, userIds))
        .all();
      const body = new TextEncoder().encode(JSON.stringify(payload));
      await Promise.all(rows.map((row) => this.send(row, body)));
    } catch (error) {
      const reason = error instanceof Error ? error.name : "unknown";
      log.warn({ reason }, "Could not send pushes");
    }
  }

  private async send(
    row: typeof pushSubscriptions.$inferSelect,
    payload: Uint8Array,
  ): Promise<void> {
    const subscription = row.id;
    const url = parsePushEndpoint(row.endpoint);
    if (!url) {
      log.warn({ subscription }, "Push endpoint refused");
      return;
    }
    try {
      const key = await this.vapidKey();
      const request = this.deps.fetch ?? fetch;
      const response = await request(url, {
        method: "POST",
        headers: {
          Authorization: await vapidAuthorization({
            endpoint: url,
            subject: dashboardUrl,
            ...key,
            nowMs: this.now().getTime(),
          }),
          "Content-Encoding": "aes128gcm",
          "Content-Type": "application/octet-stream",
          TTL: String(TTL_SECONDS),
        },
        body: await encryptPayload(payload, row.p256dh, row.auth),
        redirect: "manual",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      await response.body?.cancel();
      if (response.status === 404 || response.status === 410) {
        getDatabase()
          .delete(pushSubscriptions)
          .where(eq(pushSubscriptions.id, subscription))
          .run();
      } else if (!response.ok) {
        log.warn({ subscription, status: response.status }, "Push failed");
      }
    } catch (error) {
      // Only the name: a fetch error's message can quote the endpoint.
      const reason = error instanceof Error ? error.name : "unknown";
      log.warn({ subscription, reason }, "Push failed");
    }
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  private vapidKey(): Promise<VapidKey> {
    this.key ??= this.loadKey().catch((error) => {
      this.key = undefined;
      throw error;
    });
    return this.key;
  }

  private async loadKey(): Promise<VapidKey> {
    const db = getDatabase();
    let row = db.select().from(pushKeys).get();
    if (!row) {
      const pair = await crypto.subtle.generateKey(ECDSA, true, ["sign"]);
      const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
      db.insert(pushKeys)
        .values({
          id: 1,
          publicKey: toBase64Url(
            await crypto.subtle.exportKey("raw", pair.publicKey),
          ),
          privateKey: this.deps.encrypt(JSON.stringify(jwk)),
        })
        .onConflictDoNothing()
        .run();
      // Another instance may have written first: its key is the one.
      row = db.select().from(pushKeys).get();
      if (!row) throw new Error("VAPID key was not stored");
    }
    const privateKey = await crypto.subtle.importKey(
      "jwk",
      JSON.parse(this.deps.decrypt(row.privateKey)),
      ECDSA,
      false,
      ["sign"],
    );
    return { publicKey: row.publicKey, privateKey };
  }
}
