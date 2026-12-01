import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateSshKeyPair, openSshPrivateKey } from "./ssh-keygen.ts";

const hasSshKeygen = Bun.which("ssh-keygen") !== null;

/** `ssh-keygen -y`: the public line OpenSSH derives from a private key file,
 * i.e. proof OpenSSH can load it. */
async function derivePublicKey(privateKey: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "atelier-keygen-"));
  try {
    const path = join(dir, "id_ed25519");
    await writeFile(path, privateKey, { mode: 0o600 });
    const proc = Bun.spawn(["ssh-keygen", "-y", "-f", path], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (code !== 0) throw new Error(`ssh-keygen -y failed: ${err}`);
    return out.trim();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** `ssh-ed25519 <base64>`, without the comment. */
const keyPart = (line: string) => line.split(" ").slice(0, 2).join(" ");

describe("generateSshKeyPair", () => {
  test("a public line with the comment, a newline-terminated PEM", async () => {
    const pair = await generateSshKeyPair("atelier-laptop");
    expect(pair.publicKey).toMatch(
      /^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]+=* atelier-laptop$/,
    );
    expect(
      pair.privateKey.startsWith("-----BEGIN OPENSSH PRIVATE KEY-----\n"),
    ).toBe(true);
    expect(
      pair.privateKey.endsWith("-----END OPENSSH PRIVATE KEY-----\n"),
    ).toBe(true);
  });

  test.skipIf(!hasSshKeygen)(
    "OpenSSH loads the private key and derives the same public key",
    async () => {
      const pair = await generateSshKeyPair("atelier-test");
      expect(keyPart(await derivePublicKey(pair.privateKey))).toBe(
        keyPart(pair.publicKey),
      );
    },
  );
});

describe("openSshPrivateKey", () => {
  test("pads the private section to a multiple of 8 for any comment", () => {
    const seed = new Uint8Array(32).fill(1);
    const pub = new Uint8Array(32).fill(2);
    for (const comment of ["", "a", "ab", "abcdefg", "abcdefgh"]) {
      const pem = openSshPrivateKey(seed, pub, comment, 7);
      const body = pem.split("\n").slice(1, -2).join("");
      const bytes = Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
      // The private section is the container's last string: its length is
      // the u32 right before it.
      const view = new DataView(bytes.buffer);
      const sections = bytes.length;
      let offset = 15; // "openssh-key-v1\0"
      for (let i = 0; i < 3; i++) offset += 4 + view.getUint32(offset);
      offset += 4; // key count
      offset += 4 + view.getUint32(offset); // public key blob
      const privLength = view.getUint32(offset);
      expect(offset + 4 + privLength).toBe(sections);
      expect(privLength % 8).toBe(0);
    }
  });
});
