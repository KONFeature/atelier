import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { getDatabase, setDatabase } from "../../shared/lib/db.ts";
import { pushKeys, pushSubscriptions } from "../db/schema.ts";
import {
  PushService,
  type PushServiceDeps,
  parsePushEndpoint,
} from "./push.service.ts";

const KEYS = {
  p256dh:
    "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  auth: "BTBZMqHH6r4Tts7J_aSIgg",
};
const PAYLOAD = { title: "A question", path: "/inbox/1", tag: "1" };
const endpoint = (name: string) => `https://fcm.googleapis.com/send/${name}`;

let calls: { url: URL; init: RequestInit }[];
let status: number;
let clock: number;

function service(deps: Partial<PushServiceDeps> = {}) {
  return new PushService({
    encrypt: (value) => `sealed:${Buffer.from(value).toString("base64")}`,
    decrypt: (value) => Buffer.from(value.slice(7), "base64").toString(),
    now: () => new Date(clock++),
    fetch: async (url, init) => {
      calls.push({ url, init });
      return new Response(status === 204 ? null : "body", { status });
    },
    ...deps,
  });
}

const rows = () => getDatabase().select().from(pushSubscriptions).all();
const subscribe = (push: PushService, user: string, name: string) =>
  push.subscribe(user, { endpoint: endpoint(name), keys: KEYS });

beforeEach(() => {
  const db = drizzle(new Database(":memory:"));
  migrate(db, {
    migrationsFolder: fileURLToPath(
      new URL("../../../drizzle", import.meta.url),
    ),
  });
  setDatabase(db);
  calls = [];
  status = 201;
  clock = 1_000;
});

describe("endpoint rules", () => {
  test.each([
    "https://fcm.googleapis.com/fcm/send/a",
    "https://fcm.googleapis.com:443/a",
    "https://web.push.apple.com/a",
    "https://updates.push.services.mozilla.com/wpush/v2/a",
    "https://db5p.notify.windows.com/w/?token=a",
  ])("accepts %s", (url) => {
    expect(parsePushEndpoint(url)).not.toBeNull();
  });

  test.each([
    "http://fcm.googleapis.com/a",
    "https://fcm.googleapis.com:8443/a",
    "https://user@fcm.googleapis.com/a",
    "https://user:pw@fcm.googleapis.com/a",
    "https://evil.fcm.googleapis.com/a",
    "https://fcm.googleapis.com.evil.test/a",
    "https://evilpush.apple.com/a",
    "https://push.apple.com/a",
    "https://fcm.googleapis.com@evil.test/a",
    "https://127.0.0.1/a",
    "not a url",
  ])("refuses %s", (url) => {
    expect(parsePushEndpoint(url)).toBeNull();
  });

  test("is checked at subscribe", async () => {
    const push = service();
    await expect(
      push.subscribe("u", { endpoint: "https://evil.test/a", keys: KEYS }),
    ).rejects.toThrow("Unsupported push service");
    expect(rows()).toHaveLength(0);
  });

  test("is checked again at send", async () => {
    const push = service();
    await subscribe(push, "u", "a");
    getDatabase()
      .update(pushSubscriptions)
      .set({ endpoint: "https://evil.test/a" })
      .run();
    await push.notify(["u"], PAYLOAD);
    expect(calls).toHaveLength(0);
  });
});

describe("subscriptions", () => {
  test("refuses unusable keys", async () => {
    const push = service();
    const offCurve = Buffer.alloc(65, 1);
    offCurve[0] = 4;
    for (const keys of [
      { ...KEYS, auth: "short" },
      { ...KEYS, p256dh: "short" },
      { ...KEYS, p256dh: offCurve.toString("base64url") },
    ]) {
      await expect(
        push.subscribe("u", { endpoint: endpoint("a"), keys }),
      ).rejects.toThrow("Invalid push subscription keys");
    }
  });

  test("keeps the 10 newest per user", async () => {
    const push = service();
    await subscribe(push, "other", "other");
    for (let i = 0; i < 11; i++) await subscribe(push, "u", `${i}`);
    const mine = rows().filter((row) => row.userId === "u");
    expect(mine).toHaveLength(10);
    expect(mine.map((row) => row.endpoint)).not.toContain(endpoint("0"));
    expect(rows()).toHaveLength(11);
  });

  test("moves an endpoint to the new user", async () => {
    const push = service();
    await subscribe(push, "a", "device");
    await subscribe(push, "b", "device");
    expect(rows().map((row) => row.userId)).toEqual(["b"]);
  });

  test("refuses someone else's endpoint without its keys", async () => {
    const push = service();
    await subscribe(push, "a", "device");
    await expect(
      push.subscribe("b", {
        endpoint: endpoint("device"),
        keys: { ...KEYS, auth: Buffer.alloc(16).toString("base64url") },
      }),
    ).rejects.toThrow("registered to someone else");
    expect(rows().map((row) => row.userId)).toEqual(["a"]);
  });

  test("only removes the caller's own", async () => {
    const push = service();
    await subscribe(push, "a", "device");
    push.unsubscribe("b", endpoint("device"));
    expect(rows()).toHaveLength(1);
    push.unsubscribe("a", endpoint("device"));
    expect(rows()).toHaveLength(0);
  });
});

describe("delivery", () => {
  test("posts to the named users without following redirects", async () => {
    const push = service();
    await subscribe(push, "a", "a");
    await subscribe(push, "b", "b");
    await push.notify(["a"], PAYLOAD);
    expect(calls.map((call) => call.url.href)).toEqual([endpoint("a")]);
    const init = calls[0]?.init as RequestInit;
    expect(init.redirect).toBe("manual");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    const headers = new Headers(init.headers);
    expect(headers.get("content-encoding")).toBe("aes128gcm");
    expect(headers.get("authorization")).toEndWith(
      `, k=${await push.publicKey()}`,
    );
    expect(Buffer.from(init.body as Uint8Array).toString()).not.toContain(
      PAYLOAD.title,
    );
  });

  test.each([404, 410])("drops the subscription on %d", async (gone) => {
    const push = service();
    await subscribe(push, "a", "a");
    status = gone;
    await push.notify(["a"], PAYLOAD);
    expect(rows()).toHaveLength(0);
  });

  test("keeps it on other failures and never throws", async () => {
    const push = service();
    await subscribe(push, "a", "a");
    for (status of [301, 429, 500]) await push.notify(["a"], PAYLOAD);
    await service({
      fetch: async () => {
        throw new Error("offline");
      },
    }).notify(["a"], PAYLOAD);
    expect(rows()).toHaveLength(1);
  });
});

test("notify survives an unreadable database", async () => {
  const push = service();
  setDatabase(drizzle(new Database(":memory:")));
  await push.notify(["a"], PAYLOAD);
  expect(calls).toHaveLength(0);
});

describe("VAPID key", () => {
  test("is created once and stored encrypted", async () => {
    const [first, second] = await Promise.all([
      service().publicKey(),
      service().publicKey(),
    ]);
    expect(second).toBe(first);
    expect(await service().publicKey()).toBe(first);
    expect(Buffer.from(first, "base64url")).toHaveLength(65);
    const stored = getDatabase().select().from(pushKeys).all();
    expect(stored).toHaveLength(1);
    expect(stored[0]?.privateKey).toStartWith("sealed:");
  });
});
