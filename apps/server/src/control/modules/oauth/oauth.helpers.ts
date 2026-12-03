/**
 * Pure OAuth rules: redirect URIs, resources, scopes, PKCE, token formats.
 * No database, no clock, no network.
 */
import { timingSafeEqual } from "node:crypto";
import { safeNanoid } from "../../../shared/lib/id.ts";
import type { OAuthResourceClass, OAuthScope } from "../../db/schema.ts";

export const ACCESS_TOKEN_TTL_SECONDS = 60 * 60;
export const REFRESH_TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000;
export const CODE_TTL_MS = 5 * 60 * 1000;
export const REQUEST_TTL_MS = 10 * 60 * 1000;
/** A rotated refresh token presented again within this window, while its
 * successor is unused, is a concurrent refresh and not a theft. */
export const REFRESH_REUSE_GRACE_MS = 30 * 1000;

// -- Random values and hashing ------------------------------------------

export const newAccessToken = () => `ato_${safeNanoid(43)}`;
export const newRefreshToken = () => `atr_${safeNanoid(43)}`;
export const newAuthorizationCode = () => safeNanoid(43);
export const newRequestId = () => safeNanoid(32);
export const newDynamicClientId = () => `atlc_${safeNanoid(24)}`;

/** The stored form of a token or code: its sha256, never the value. */
export function sha256Hex(value: string): string {
  return new Bun.CryptoHasher("sha256").update(value).digest("hex");
}

// -- PKCE -----------------------------------------------------------------

const CODE_CHALLENGE = /^[A-Za-z0-9\-._~]{43,128}$/;

/** RFC 7636 verifier and challenge share one alphabet and length range. */
export const isValidCodeChallenge = (value: string) =>
  CODE_CHALLENGE.test(value);

/** `BASE64URL(SHA256(verifier)) == challenge`, compared in constant time. */
export function verifyPkceS256(verifier: string, challenge: string): boolean {
  const computed = Buffer.from(
    new Bun.CryptoHasher("sha256").update(verifier).digest("base64url"),
  );
  const expected = Buffer.from(challenge);
  return (
    computed.length === expected.length && timingSafeEqual(computed, expected)
  );
}

// -- Redirect URIs ----------------------------------------------------------

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]", "localhost"]);

/** A redirect URI that follows the rules (absolute, https or loopback http,
 * no fragment, no userinfo), parsed; `undefined` otherwise. */
export function parseRedirectUri(uri: unknown): URL | undefined {
  if (typeof uri !== "string" || uri.length > 2048 || uri.includes("#")) {
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return undefined;
  }
  if (url.username || url.password) return undefined;
  if (url.protocol === "https:") return url;
  if (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname)) return url;
  return undefined;
}

const isLoopbackUrl = (url: URL) =>
  url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);

/**
 * Whether `requested` is allowed by the `registered` URI: an exact string
 * match, or, for loopback URIs, the same scheme, host, path and query with
 * any port (RFC 8252 §7.3). `localhost` counts as a loopback literal.
 */
export function redirectUriMatches(
  registered: string,
  requested: string,
): boolean {
  if (registered === requested) return true;
  const a = parseRedirectUri(registered);
  const b = parseRedirectUri(requested);
  if (!a || !b || !isLoopbackUrl(a) || !isLoopbackUrl(b)) return false;
  return (
    a.hostname === b.hostname &&
    a.pathname === b.pathname &&
    a.search === b.search
  );
}

export const isLoopbackRedirect = (uri: string) => {
  const url = parseRedirectUri(uri);
  return url !== undefined && isLoopbackUrl(url);
};

// -- Resources ---------------------------------------------------------------

const RESOURCE_PATH_CLASS: Record<string, OAuthResourceClass> = {
  "": "root",
  "/mcp": "mcp",
  "/mcp/admin": "mcp-admin",
};

/**
 * RFC 8707 resource in canonical form (lowercase scheme and host, no
 * trailing slash) and its class, or `undefined` when it is not one of
 * `{base}`, `{base}/mcp`, `{base}/mcp/admin` (fragment, query and userinfo
 * are refused). The class, not the string, is what a grant keeps checking:
 * a local-mode host alias must not break a token.
 */
export function normalizeResource(
  raw: string,
  base: string,
): { resource: string; resourceClass: OAuthResourceClass } | undefined {
  if (raw.includes("#") || raw.includes("?")) return undefined;
  let url: URL;
  let baseUrl: URL;
  try {
    url = new URL(raw);
    baseUrl = new URL(base);
  } catch {
    return undefined;
  }
  if (url.username || url.password || url.origin !== baseUrl.origin) {
    return undefined;
  }
  const path = url.pathname === "/" ? "" : url.pathname.replace(/\/$/, "");
  const resourceClass = RESOURCE_PATH_CLASS[path];
  if (!resourceClass) return undefined;
  return { resource: `${url.origin}${path}`, resourceClass };
}

// -- Scopes ------------------------------------------------------------------

/** The scopes Atelier knows among a space-separated `scope` value; unknown
 * ones (`openid`, `offline_access`...) are ignored. */
export function parseScopes(raw: string | undefined): OAuthScope[] {
  const known = new Set<OAuthScope>();
  for (const name of (raw ?? "").split(/\s+/)) {
    if (name === "mcp" || name === "full") known.add(name);
  }
  return [...known];
}

/** `full` wins over `mcp`; nothing known gives `undefined`. */
export function collapseScopes(scopes: OAuthScope[]): OAuthScope | undefined {
  if (scopes.includes("full")) return "full";
  return scopes.includes("mcp") ? "mcp" : undefined;
}

/** The scope to grant: the requested one, else a default by resource class
 * (`root` defaults to `full` only when the resource was sent explicitly). */
export function resolveGrantScope(
  requested: OAuthScope[],
  resourceClass: OAuthResourceClass,
  resourceSent: boolean,
): OAuthScope {
  const scope = collapseScopes(requested);
  if (scope) return scope;
  if (resourceClass === "mcp-admin") return "full";
  if (resourceClass === "root" && resourceSent) return "full";
  return "mcp";
}

/** `full` covers `mcp`. */
export const scopeCovers = (granted: OAuthScope, requested: OAuthScope) =>
  granted === "full" || granted === requested;

export const SCOPE_DESCRIPTIONS: Record<OAuthScope, string> = {
  mcp: "Use the sandbox MCP (/mcp): create and drive your sandboxes",
  full: "Everything you can do in Atelier: the HTTP API and both MCP servers",
};
