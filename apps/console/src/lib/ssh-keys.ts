/**
 * SSH key expiry, as shown on the SSH keys page, and the home page banner
 * that nudges a person without a working key (none, all expired, or the last
 * ones about to expire). A dismissed banner stays hidden until its situation
 * changes (a new key, another key expiring).
 */

const DAY_MS = 86_400_000;

/** A key closer than this to its expiry is flagged. */
const EXPIRING_SOON_DAYS = 14;

interface KeyLike {
  id: string;
  expiresAt: string | null;
}

export type KeyExpiry =
  | { state: "never" }
  | { state: "expired" }
  | { state: "expiring" | "valid"; days: number };

export function keyExpiry(expiresAt: string | null, now: number): KeyExpiry {
  if (!expiresAt) return { state: "never" };
  const left = Date.parse(expiresAt) - now;
  if (!(left > 0)) return { state: "expired" };
  const days = Math.ceil(left / DAY_MS);
  return { state: days <= EXPIRING_SOON_DAYS ? "expiring" : "valid", days };
}

export type SshKeyAlert =
  | { kind: "no-keys"; dismissId: string }
  | { kind: "expired"; dismissId: string }
  | { kind: "expiring"; days: number; dismissId: string };

/** What the banner should say, or `null` when some key works for a while. */
export function sshKeyAlert(
  keys: readonly KeyLike[],
  now: number,
): SshKeyAlert | null {
  if (keys.length === 0) return { kind: "no-keys", dismissId: "no-keys" };
  let longest: { id: string; days: number } | null = null;
  for (const key of keys) {
    const expiry = keyExpiry(key.expiresAt, now);
    if (expiry.state === "never" || expiry.state === "valid") return null;
    if (
      expiry.state === "expiring" &&
      (!longest || expiry.days > longest.days)
    ) {
      longest = { id: key.id, days: expiry.days };
    }
  }
  if (longest) {
    return {
      kind: "expiring",
      days: longest.days,
      dismissId: `expiring:${longest.id}`,
    };
  }
  const ids = keys.map((k) => k.id).sort();
  return { kind: "expired", dismissId: `expired:${ids.join(",")}` };
}

const DISMISSED_KEY = "atelier.sshKeyAlert.dismissed";

export function loadDismissedSshAlert(): string | null {
  try {
    return localStorage.getItem(DISMISSED_KEY);
  } catch {
    return null;
  }
}

export function saveDismissedSshAlert(dismissId: string): void {
  try {
    localStorage.setItem(DISMISSED_KEY, dismissId);
  } catch {
    // Private mode / quota: the banner just comes back next visit.
  }
}
