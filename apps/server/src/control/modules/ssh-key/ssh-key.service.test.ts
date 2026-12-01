import { describe, expect, test } from "bun:test";
import type { SshKey } from "../../types.ts";
import type { SshKeyRepository } from "./ssh-key.repository.ts";
import {
  GENERATED_SSH_KEY_TTL_DAYS,
  SshKeyService,
} from "./ssh-key.service.ts";

const KEY = `ssh-ed25519 ${Buffer.from("k".padEnd(32, "-")).toString("base64")} me`;

/** A repository that stores what it is given. */
function service() {
  const created: SshKey[] = [];
  const repository = {
    create: (options: Partial<SshKey>) => {
      created.push(options as SshKey);
      return options as SshKey;
    },
  } as unknown as SshKeyRepository;
  return { created, svc: new SshKeyService(repository) };
}

const add = (svc: SshKeyService, publicKey: string) =>
  svc.create({
    userId: "u",
    username: "u",
    publicKey,
    name: "k",
    type: "uploaded",
  });

describe("SshKeyService.create", () => {
  test("stores the trimmed key", () => {
    const { svc, created } = service();
    add(svc, `${KEY}\n`);
    expect(created[0]?.publicKey).toBe(KEY);
  });

  test("rejects a key carrying more than one line", () => {
    const { svc, created } = service();
    for (const injected of [
      `${KEY}\nssh-ed25519 ${Buffer.from("x".padEnd(32, "-")).toString("base64")} evil`,
      `${KEY}\rcommand="id" ${KEY}`,
      `${KEY}\r\n${KEY}`,
    ]) {
      expect(() => add(svc, injected)).toThrow("Invalid SSH public key format");
    }
    expect(created).toEqual([]);
  });
});

describe("SshKeyService.create expiry", () => {
  const DAY = 86_400_000;
  const create = (
    svc: SshKeyService,
    type: "generated" | "uploaded",
    expiresAt?: string,
  ) =>
    svc.create({
      userId: "u",
      username: "u",
      publicKey: KEY,
      name: "k",
      type,
      expiresAt,
    });
  const expiryOf = (key: SshKey | undefined) =>
    Date.parse(key?.expiresAt ?? "");

  test("a generated key expires after the TTL when none is asked", () => {
    const { svc, created } = service();
    const before = Date.now();
    create(svc, "generated");
    const ttl = GENERATED_SSH_KEY_TTL_DAYS * DAY;
    expect(expiryOf(created[0])).toBeGreaterThanOrEqual(before + ttl);
    expect(expiryOf(created[0])).toBeLessThanOrEqual(Date.now() + ttl);
  });

  test("a generated key can't ask for a longer life, but a shorter one", () => {
    const { svc, created } = service();
    const far = new Date(Date.now() + 400 * DAY).toISOString();
    const soon = new Date(Date.now() + 2 * DAY).toISOString();
    create(svc, "generated", far);
    create(svc, "generated", soon);
    const ttl = GENERATED_SSH_KEY_TTL_DAYS * DAY;
    expect(expiryOf(created[0])).toBeLessThanOrEqual(Date.now() + ttl);
    expect(created[1]?.expiresAt).toBe(soon);
  });

  test("an uploaded key keeps no expiry, or the one asked", () => {
    const { svc, created } = service();
    create(svc, "uploaded");
    create(svc, "uploaded", "2030-01-01T00:00:00Z");
    expect(created[0]?.expiresAt).toBeUndefined();
    expect(created[1]?.expiresAt).toBe("2030-01-01T00:00:00.000Z");
  });

  test("rejects an expiry that isn't a date", () => {
    const { svc, created } = service();
    expect(() => create(svc, "uploaded", "tomorrow")).toThrow(
      "Invalid SSH key expiry date",
    );
    expect(created).toEqual([]);
  });
});
