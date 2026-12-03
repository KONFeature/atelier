/**
 * Client ID Metadata Document fetch (draft-ietf-oauth-client-id-metadata-
 * document): the client_id is an https URL whose content is the client's
 * metadata. The URL is client-controlled, so the fetch is an SSRF surface:
 * the host must resolve to public addresses only, redirects are never
 * followed, the body is capped and the wait bounded.
 *
 * Residual risk, accepted: the address is checked by a lookup of our own and
 * `fetch` resolves again, so a DNS rebinding between the two can reach an
 * internal address. The response must still be a valid metadata document
 * (JSON naming its own URL as client_id) to be used, and it is never
 * returned to the caller.
 */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { createChildLogger } from "../../../shared/lib/logger.ts";
import { type ClientMetadata, parseClientMetadata } from "./client-metadata.ts";
import { OAuthError } from "./oauth-error.ts";

const log = createChildLogger("cimd-fetcher");

export const CIMD_MAX_BYTES = 5 * 1024;
const CIMD_TIMEOUT_MS = 5_000;
const MIN_TTL_MS = 5 * 60 * 1000;
const MAX_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_TTL_MS = 60 * 60 * 1000;

export interface CimdSeams {
  /** The addresses a host resolves to. */
  resolve?: (host: string) => Promise<string[]>;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  /** The budget for DNS resolution and the fetch together. */
  timeoutMs?: number;
}

export interface FetchedClient {
  metadata: ClientMetadata;
  /** How long the document may be reused (`Cache-Control: max-age`, clamped). */
  ttlMs: number;
}

/** Shown to the person; the upstream's status and body go to the log. */
const FETCH_FAILED = "The app's client metadata document could not be fetched";

const permanent = (description: string) =>
  new OAuthError("invalid_client", description, 400);
const transient = (description: string) =>
  new OAuthError("temporarily_unavailable", description, 503);

// -- Addresses (RFC 6890 special-use) ----------------------------------------

function parseIPv4(addr: string): number[] {
  return addr.split(".").map(Number);
}

function isSpecialIPv4([a = 0, b = 0, c = 0]: number[]): boolean {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 || // multicast, reserved, broadcast
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 192 && b === 88 && c === 99) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113)
  );
}

/** The eight 16-bit groups of an IPv6 address, or undefined. */
function parseIPv6(raw: string): number[] | undefined {
  let addr = raw.split("%")[0] ?? raw;
  const dotted = addr.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    const [a = 0, b = 0, c = 0, d = 0] = parseIPv4(dotted[2] ?? "");
    addr = `${dotted[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = addr.split("::");
  if (halves.length > 2) return undefined;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return undefined;
  const groups = [
    ...head,
    ...(halves.length === 2 ? Array(missing).fill("0") : []),
    ...tail,
  ].map((group) => Number.parseInt(group, 16));
  return groups.some(Number.isNaN) ? undefined : groups;
}

function isSpecialIPv6(g: number[]): boolean {
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = g;
  const v4 = [g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff];
  if (g.slice(0, 5).every((x) => x === 0) && g5 === 0xffff) {
    return isSpecialIPv4(v4); // IPv4-mapped
  }
  if (g.slice(0, 6).every((x) => x === 0)) return true; // ::, ::1, ::/96
  return (
    (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0) ||
    (g0 === 0x100 && g1 === 0 && g2 === 0 && g3 === 0) ||
    (g0 === 0x2001 && (g1 < 0x200 || g1 === 0xdb8)) ||
    (g0 === 0x3fff && g1 < 0x1000) ||
    (g0 === 0x2002 && isSpecialIPv4([g1 >> 8, g1 & 0xff, g2 >> 8])) || // 6to4
    (g0 & 0xfe00) === 0xfc00 ||
    (g0 & 0xffc0) === 0xfe80 ||
    (g0 & 0xffc0) === 0xfec0 ||
    (g0 & 0xff00) === 0xff00
  );
}

/** Whether `address` is loopback, private, link-local, CGNAT, multicast,
 * documentation, unspecified or otherwise not a public unicast address
 * (IPv4 and IPv6, including IPv4-mapped IPv6). Anything unparsable counts. */
export function isSpecialUseAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return isSpecialIPv4(parseIPv4(address));
  if (family === 6) {
    const groups = parseIPv6(address);
    return groups === undefined || isSpecialIPv6(groups);
  }
  return true;
}

// -- client_id URL -------------------------------------------------------------

/** Whether a client_id is a metadata document URL (and not a DCR id). */
export const isMetadataDocumentId = (clientId: string) =>
  clientId.startsWith("https://");

/** The URL rules of a metadata document client_id, plus: it must not name
 * Atelier's own resources. Throws `invalid_client`. */
export function assertClientIdUrl(clientId: string, base: string): URL {
  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    throw permanent("client_id is not a valid URL");
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.pathname === "/" ||
    url.search ||
    clientId.includes("?") ||
    clientId.includes("#") ||
    url.href !== clientId
  ) {
    throw permanent(
      "client_id must be a canonical https URL with a path, without query, fragment, credentials or dot segments",
    );
  }
  const own = [base, `${base}/mcp`, `${base}/mcp/admin`];
  if (own.includes(clientId.replace(/\/$/, ""))) {
    throw permanent("client_id must not be one of this server's resources");
  }
  return url;
}

// -- Fetch ----------------------------------------------------------------------

function ttlOf(response: Response): number {
  const maxAge = response.headers
    .get("cache-control")
    ?.match(/max-age=(\d+)/i)?.[1];
  if (maxAge === undefined) return DEFAULT_TTL_MS;
  return Math.min(MAX_TTL_MS, Math.max(MIN_TTL_MS, Number(maxAge) * 1000));
}

/** The body as text, or `undefined` when it exceeds `CIMD_MAX_BYTES`. */
async function readCapped(response: Response): Promise<string | undefined> {
  const declared = Number(response.headers.get("content-length"));
  if (declared > CIMD_MAX_BYTES) return undefined;
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > CIMD_MAX_BYTES) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** `work`, or a rejection with the signal's reason once it aborts. */
function beforeDeadline<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    work
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort));
  });
}

export class CimdFetcher {
  private readonly timeoutMs: number;
  private readonly resolve: (host: string) => Promise<string[]>;
  private readonly fetchImpl: (
    url: string,
    init: RequestInit,
  ) => Promise<Response>;

  constructor(seams: CimdSeams = {}) {
    this.timeoutMs = seams.timeoutMs ?? CIMD_TIMEOUT_MS;
    this.resolve =
      seams.resolve ??
      (async (host) =>
        (await lookup(host, { all: true })).map((entry) => entry.address));
    this.fetchImpl = seams.fetch ?? fetch;
  }

  /**
   * Fetch and validate the metadata document at `clientId`. Throws an
   * `OAuthError`: `invalid_client` when the client can never work (bad URL,
   * special-use address, redirect, non-retryable status, invalid document)
   * and `temporarily_unavailable` when a retry may succeed (DNS failure,
   * network error, timeout, 408/429/5xx).
   */
  async fetch(clientId: string, base: string): Promise<FetchedClient> {
    const url = assertClientIdUrl(clientId, base);
    // One deadline for the lookup and the fetch.
    const signal = AbortSignal.timeout(this.timeoutMs);
    await this.assertPublicHost(url.hostname, signal);

    let response: Response;
    try {
      response = await this.fetchImpl(clientId, {
        method: "GET",
        headers: { Accept: "application/json" },
        redirect: "manual",
        credentials: "omit",
        signal,
      });
    } catch (error) {
      log.warn({ clientId, err: String(error) }, "CIMD fetch failed");
      throw transient(FETCH_FAILED);
    }
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => {});
      const retry =
        [408, 429].includes(response.status) || response.status >= 500;
      log.warn(
        { clientId, status: response.status },
        "CIMD fetch answered a non-200 status",
      );
      const fail = retry ? transient : permanent;
      throw fail(FETCH_FAILED);
    }

    let text: string | undefined;
    try {
      text = await readCapped(response);
    } catch {
      throw transient("The client metadata document could not be read");
    }
    if (text === undefined) {
      throw permanent(
        `The client metadata document is larger than ${CIMD_MAX_BYTES} bytes`,
      );
    }
    return {
      metadata: validateDocument(text, clientId, url.host),
      ttlMs: ttlOf(response),
    };
  }

  private async assertPublicHost(
    hostname: string,
    signal: AbortSignal,
  ): Promise<void> {
    const literal = hostname.replace(/^\[|\]$/g, "");
    let addresses: string[];
    if (isIP(literal)) {
      addresses = [literal];
    } else {
      try {
        addresses = await beforeDeadline(this.resolve(hostname), signal);
      } catch (error) {
        if ((error as { code?: string }).code === "ENOTFOUND") {
          throw permanent("The client_id host does not exist");
        }
        log.warn({ hostname, err: String(error) }, "CIMD DNS lookup failed");
        throw transient("The client_id host could not be resolved");
      }
    }
    if (addresses.length === 0) {
      throw permanent("The client_id host does not resolve");
    }
    if (addresses.some(isSpecialUseAddress)) {
      throw permanent("The client_id host resolves to a non-public address");
    }
  }
}

function validateDocument(
  text: string,
  clientId: string,
  host: string,
): ClientMetadata {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    throw permanent("The client metadata document is not valid JSON");
  }
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) {
    throw permanent("The client metadata document is not a JSON object");
  }
  const fields = doc as Record<string, unknown>;
  if (fields.client_id !== clientId) {
    throw permanent("client_id in the document does not match its URL");
  }
  if (
    "client_secret" in fields ||
    "client_secret_expires_at" in fields ||
    (fields.token_endpoint_auth_method !== undefined &&
      fields.token_endpoint_auth_method !== "none")
  ) {
    throw permanent("Only public clients (no client secret) are supported");
  }
  const supported = fields.token_endpoint_auth_methods_supported;
  if (
    supported !== undefined &&
    !(Array.isArray(supported) && supported.includes("none"))
  ) {
    throw permanent("The client must support token_endpoint_auth_method none");
  }
  try {
    return parseClientMetadata(fields, host);
  } catch (error) {
    if (error instanceof OAuthError) throw permanent(error.description);
    throw error;
  }
}
