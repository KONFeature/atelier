import { describe, expect, test } from "bun:test";
import { keyExpiry, sshKeyAlert } from "./ssh-keys.ts";

const NOW = Date.parse("2026-06-01T00:00:00Z");
const inDays = (days: number) =>
  new Date(NOW + days * 86_400_000).toISOString();

describe("keyExpiry", () => {
  test("never, expired, expiring soon, valid", () => {
    expect(keyExpiry(null, NOW)).toEqual({ state: "never" });
    expect(keyExpiry(inDays(-1), NOW)).toEqual({ state: "expired" });
    expect(keyExpiry(inDays(0), NOW)).toEqual({ state: "expired" });
    expect(keyExpiry(inDays(0.5), NOW)).toEqual({ state: "expiring", days: 1 });
    expect(keyExpiry(inDays(14), NOW)).toEqual({
      state: "expiring",
      days: 14,
    });
    expect(keyExpiry(inDays(90), NOW)).toEqual({ state: "valid", days: 90 });
  });
});

describe("sshKeyAlert", () => {
  test("no keys", () => {
    expect(sshKeyAlert([], NOW)).toEqual({
      kind: "no-keys",
      dismissId: "no-keys",
    });
  });

  test("nothing to say while one key works for a while", () => {
    expect(
      sshKeyAlert(
        [
          { id: "a", expiresAt: inDays(-3) },
          { id: "b", expiresAt: null },
        ],
        NOW,
      ),
    ).toBeNull();
    expect(
      sshKeyAlert(
        [
          { id: "a", expiresAt: inDays(3) },
          { id: "b", expiresAt: inDays(60) },
        ],
        NOW,
      ),
    ).toBeNull();
  });

  test("all expired: the dismissal is tied to those keys", () => {
    const alert = sshKeyAlert(
      [
        { id: "b", expiresAt: inDays(-3) },
        { id: "a", expiresAt: inDays(-1) },
      ],
      NOW,
    );
    expect(alert).toEqual({ kind: "expired", dismissId: "expired:a,b" });
  });

  test("expiring: counts the key that lasts the longest", () => {
    const alert = sshKeyAlert(
      [
        { id: "a", expiresAt: inDays(2) },
        { id: "b", expiresAt: inDays(9) },
        { id: "c", expiresAt: inDays(-5) },
      ],
      NOW,
    );
    expect(alert).toEqual({
      kind: "expiring",
      days: 9,
      dismissId: "expiring:b",
    });
  });
});
