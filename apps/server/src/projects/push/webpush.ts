/** Web Push wire crypto: RFC 8291 (aes128gcm) and RFC 8292 (VAPID). */

const RECORD_SIZE = 4096;
const P256 = { name: "ECDH", namedCurve: "P-256" } as const;
const text = new TextEncoder();

export const toBase64Url = (bytes: ArrayBuffer | Uint8Array): string =>
  Buffer.from(bytes as Uint8Array).toString("base64url");

export const fromBase64Url = (value: string) =>
  new Uint8Array(Buffer.from(value, "base64url"));

async function hkdf(
  salt: Uint8Array<ArrayBuffer>,
  ikm: ArrayBuffer,
  info: Uint8Array<ArrayBuffer>,
  length: number,
): Promise<ArrayBuffer> {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, [
    "deriveBits",
  ]);
  return crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt, info },
    key,
    length * 8,
  );
}

/** Throws unless the bytes are an uncompressed point on P-256. */
export function importSubscriberKey(
  raw: Uint8Array<ArrayBuffer>,
): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", raw, P256, false, []);
}

/** The request body for one subscriber. `sender` is fixed only by tests. */
export async function encryptPayload(
  plaintext: Uint8Array,
  p256dh: string,
  auth: string,
  sender?: { keys: CryptoKeyPair; salt: Uint8Array<ArrayBuffer> },
): Promise<Uint8Array<ArrayBuffer>> {
  const salt = sender?.salt ?? crypto.getRandomValues(new Uint8Array(16));
  const keys =
    sender?.keys ??
    (await crypto.subtle.generateKey(P256, false, ["deriveBits"]));
  const uaPublic = fromBase64Url(p256dh);
  const asPublic = new Uint8Array(
    await crypto.subtle.exportKey("raw", keys.publicKey),
  );
  const shared = await crypto.subtle.deriveBits(
    { name: "ECDH", public: await importSubscriberKey(uaPublic) },
    keys.privateKey,
    256,
  );
  const ikm = await hkdf(
    fromBase64Url(auth),
    shared,
    new Uint8Array([
      ...text.encode("WebPush: info\0"),
      ...uaPublic,
      ...asPublic,
    ]),
    32,
  );
  const cek = await crypto.subtle.importKey(
    "raw",
    await hkdf(salt, ikm, text.encode("Content-Encoding: aes128gcm\0"), 16),
    "AES-GCM",
    false,
    ["encrypt"],
  );
  const iv = await hkdf(
    salt,
    ikm,
    text.encode("Content-Encoding: nonce\0"),
    12,
  );
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    cek,
    // 0x02 marks the last (and only) record.
    new Uint8Array([...plaintext, 2]),
  );
  const header = new Uint8Array(21);
  header.set(salt);
  new DataView(header.buffer).setUint32(16, RECORD_SIZE);
  header[20] = asPublic.length;
  return new Uint8Array([...header, ...asPublic, ...new Uint8Array(sealed)]);
}

export async function vapidAuthorization(options: {
  endpoint: URL;
  subject: string;
  publicKey: string;
  privateKey: CryptoKey;
  nowMs: number;
}): Promise<string> {
  const part = (value: object) =>
    toBase64Url(text.encode(JSON.stringify(value)));
  const unsigned = `${part({ typ: "JWT", alg: "ES256" })}.${part({
    aud: options.endpoint.origin,
    exp: Math.floor(options.nowMs / 1000) + 12 * 60 * 60,
    sub: options.subject,
  })}`;
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    options.privateKey,
    text.encode(unsigned),
  );
  return `vapid t=${unsigned}.${toBase64Url(signature)}, k=${options.publicKey}`;
}
