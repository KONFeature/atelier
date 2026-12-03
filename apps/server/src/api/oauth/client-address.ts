import { isSpecialUseAddress } from "../../control/index.ts";

/**
 * The address a rate limit counts a caller by. Every proxy appends the
 * address it saw to `X-Forwarded-For`, and a client may send the header
 * itself, so only the right end is trustworthy: in k8s the chain is
 * client -> Traefik -> nginx -> server, and the right-most public entry is
 * the one the edge proxy saw. Entries a client forges sit to its left, and
 * the hops after the edge are cluster addresses (special-use, skipped).
 * Without one, `X-Real-IP`, then the socket's address.
 */
export function clientAddress(
  request: Request,
  server: { requestIP(request: Request): { address: string } | null } | null,
): string {
  const forwarded = (request.headers.get("x-forwarded-for") ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  return (
    forwarded.reverse().find((entry) => !isSpecialUseAddress(entry)) ||
    request.headers.get("x-real-ip")?.trim() ||
    server?.requestIP(request)?.address ||
    "unknown"
  );
}
