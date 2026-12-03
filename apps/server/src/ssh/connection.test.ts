/**
 * The console builds its SSH setup snippets from `sshConnectionInfo`: the
 * advertised endpoint (not the bind port), the gateway's host key to pin and
 * the `Host` alias to write.
 */
import { describe, expect, test } from "bun:test";
import type { SecretService } from "../control/index.ts";

process.env.ATELIER_SSH_PROXY_HOSTNAME = "ssh.example.test";
process.env.ATELIER_SSH_PROXY_PORT = "2200";
process.env.ATELIER_SSH_LISTEN_PORT = "3022";

const { ensureInServerHostKey, publicKeyLine } = await import("./host-key.ts");
const { sshConnectionInfo } = await import("./connection.ts");

function fakeSecrets(): SecretService {
  const store = new Map<string, string>();
  return {
    resolve: (_orgId: string | undefined, name: string) => {
      const v = store.get(name);
      return v === undefined
        ? Promise.reject(new Error("not found"))
        : Promise.resolve(v);
    },
    set: (_orgId: string | undefined, name: string, value: string) => {
      store.set(name, value);
      return Promise.resolve({ id: name, name, createdAt: "", updatedAt: "" });
    },
  } as unknown as SecretService;
}

describe("sshConnectionInfo", () => {
  test("advertises the public endpoint and the gateway host key", async () => {
    const secrets = fakeSecrets();
    const hostKey = await ensureInServerHostKey(secrets);
    expect(await sshConnectionInfo(secrets, "atelier-work", true)).toEqual({
      available: true,
      host: "ssh.example.test",
      port: 2200,
      hostKeys: [publicKeyLine(hostKey) ?? "missing"],
      alias: "atelier-work",
    });
  });

  test("is unavailable before the gateway made its host key", async () => {
    const info = await sshConnectionInfo(fakeSecrets(), "atelier", true);
    expect(info.available).toBe(false);
    expect(info.hostKeys).toEqual([]);
  });

  test("is unavailable outside production, even with a stored key", async () => {
    const secrets = fakeSecrets();
    await ensureInServerHostKey(secrets);
    const info = await sshConnectionInfo(secrets, "atelier", false);
    expect(info.available).toBe(false);
    expect(info.hostKeys).toEqual([]);
  });
});
