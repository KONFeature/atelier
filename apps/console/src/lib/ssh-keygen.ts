/**
 * Ed25519 SSH keys generated in the browser (WebCrypto), encoded the way
 * OpenSSH writes them. The private half never leaves the browser: the console
 * sends the server the public line only.
 *
 * The private key is the unencrypted `openssh-key-v1` container (OpenSSH's
 * PROTOCOL.key):
 *   "openssh-key-v1\0" | cipher "none" | kdf "none" | kdfoptions "" | 1 key |
 *   public key blob | private section
 * with private section = check | check | "ssh-ed25519" | pub | seed‖pub |
 * comment | padding 1,2,3… to a multiple of 8.
 */

export interface SshKeyPair {
  /** `ssh-ed25519 <base64> <comment>`, what the server stores. */
  publicKey: string;
  /** PEM-wrapped OpenSSH private key, ending with a newline. */
  privateKey: string;
}

const KEY_TYPE = "ssh-ed25519";
const encoder = new TextEncoder();

function u32(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value, false);
  return out;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** SSH wire `string`: a big-endian u32 length, then the bytes. */
function sshString(value: Uint8Array | string): Uint8Array {
  const bytes = typeof value === "string" ? encoder.encode(value) : value;
  return concat(u32(bytes.length), bytes);
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64Url(value: string): Uint8Array {
  const b64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(b64.padEnd(Math.ceil(b64.length / 4) * 4, "="));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

function publicKeyBlob(publicKey: Uint8Array): Uint8Array {
  return concat(sshString(KEY_TYPE), sshString(publicKey));
}

/** The OpenSSH public line for a raw 32-byte Ed25519 public key. */
function openSshPublicKey(publicKey: Uint8Array, comment: string) {
  return `${KEY_TYPE} ${toBase64(publicKeyBlob(publicKey))} ${comment}`;
}

/** The OpenSSH private key for a raw 32-byte seed and its public key. */
export function openSshPrivateKey(
  seed: Uint8Array,
  publicKey: Uint8Array,
  comment: string,
  checkInt = crypto.getRandomValues(new Uint32Array(1))[0] ?? 0,
): string {
  const unpadded = concat(
    u32(checkInt),
    u32(checkInt),
    sshString(KEY_TYPE),
    sshString(publicKey),
    sshString(concat(seed, publicKey)),
    sshString(comment),
  );
  const padding = Uint8Array.from(
    { length: (8 - (unpadded.length % 8)) % 8 },
    (_, i) => i + 1,
  );
  const container = concat(
    encoder.encode("openssh-key-v1\0"),
    sshString("none"),
    sshString("none"),
    sshString(""),
    u32(1),
    sshString(publicKeyBlob(publicKey)),
    sshString(concat(unpadded, padding)),
  );
  const lines = toBase64(container).match(/.{1,70}/g) ?? [];
  return [
    "-----BEGIN OPENSSH PRIVATE KEY-----",
    ...lines,
    "-----END OPENSSH PRIVATE KEY-----",
    "",
  ].join("\n");
}

/** A fresh Ed25519 key pair in OpenSSH format. Throws where the browser has
 * no WebCrypto Ed25519 (see `canGenerateSshKeys`). */
export async function generateSshKeyPair(
  comment = "atelier",
): Promise<SshKeyPair> {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ]);
  // JWK carries the raw seed (`d`) and public key (`x`): no DER to parse.
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  if (!jwk.d || !jwk.x) throw new Error("Ed25519 key export failed");
  const seed = fromBase64Url(jwk.d);
  const publicKey = fromBase64Url(jwk.x);
  return {
    publicKey: openSshPublicKey(publicKey, comment),
    privateKey: openSshPrivateKey(seed, publicKey, comment),
  };
}

/** Whether this browser can generate Ed25519 keys (WebCrypto shipped it in
 * Chrome 137, Firefox 129 and Safari 17; it also needs a secure context). */
export async function canGenerateSshKeys(): Promise<boolean> {
  try {
    await crypto.subtle.generateKey({ name: "Ed25519" }, false, [
      "sign",
      "verify",
    ]);
    return true;
  } catch {
    return false;
  }
}
