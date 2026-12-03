/**
 * The server's public base URL: the OAuth issuer, the resource identifier,
 * the origin consent redirects and `WWW-Authenticate` challenges point to.
 *
 * Production reads the configured dashboard URL: an issuer must never follow
 * a request header. Local mode has no configured public host (the console is
 * reached as `localhost:5174` through Vite or `127.0.0.1:8080` through nginx),
 * so the base is what the caller used: the proxy's `X-Forwarded-*` headers,
 * else the request itself.
 */
import { dashboardUrl, isProduction } from "../../shared/lib/config.ts";

/** A bare host (with optional port) or bracketed IPv6: no path, no userinfo. */
const HOST_PATTERN = /^[a-z0-9.-]+(:\d{1,5})?$|^\[[0-9a-f:]+\](:\d{1,5})?$/i;

/** First value of a possibly comma-joined forwarded header. */
function firstValue(value: string | null): string | undefined {
  return value?.split(",")[0]?.trim() || undefined;
}

export function publicBaseUrl(request: Request): string {
  if (isProduction()) return dashboardUrl;
  const url = new URL(request.url);
  const forwardedProto = firstValue(request.headers.get("x-forwarded-proto"));
  const proto =
    forwardedProto === "http" || forwardedProto === "https"
      ? forwardedProto
      : url.protocol.slice(0, -1);
  const forwardedHost =
    firstValue(request.headers.get("x-forwarded-host")) ??
    firstValue(request.headers.get("host"));
  const host =
    forwardedHost && HOST_PATTERN.test(forwardedHost)
      ? forwardedHost
      : url.host;
  return `${proto}://${host.toLowerCase()}`;
}

/** Whether `url` is an http(s) URL on the base's origin, without userinfo:
 * a post-login destination that stays on the console. */
export function isBaseOriginUrl(url: string, base: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return false;
    }
    if (parsed.username || parsed.password) return false;
    return parsed.origin === new URL(base).origin;
  } catch {
    return false;
  }
}
