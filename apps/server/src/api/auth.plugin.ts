/**
 * The Elysia binding around control's framework-agnostic `AuthService`. Kept
 * in `api/` (the HTTP shell) — control has no Elysia dependency by design.
 */

import { Elysia } from "elysia";
import type { AuthUser, ControlContainer } from "../control/index.ts";
import { ForbiddenError, UnauthorizedError } from "../shared/errors.ts";
import { publicBaseUrl } from "./oauth/base-url.ts";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Refuse a write or a WebSocket another site makes with the browser's own
 * credentials: the cookie is `SameSite=None`, and CORS hides the answer to a
 * form post but still runs it. A request that only carries an `Authorization`
 * header is exempt: no browser adds one on its own.
 */
export function refuseCrossSite(request: Request, hasCookie: boolean): void {
  const isUpgrade =
    request.headers.get("upgrade")?.toLowerCase() === "websocket";
  if (SAFE_METHODS.has(request.method) && !isUpgrade) return;
  if (!hasCookie && request.headers.has("authorization")) return;
  const origin = request.headers.get("origin");
  // No cookie and no origin is a script calling local mode.
  if (origin === null && !hasCookie) return;
  if (origin !== new URL(publicBaseUrl(request)).origin) {
    throw new ForbiddenError("Cross-origin request refused");
  }
}

/** The person behind the session cookie. An API key, in a header or in the
 * cookie, is refused: an agent holding one must not decide for a person. */
export async function browserSession(
  control: Pick<ControlContainer, "authService">,
  request: Request,
  token: unknown,
): Promise<AuthUser> {
  if (request.headers.has("authorization")) {
    throw new ForbiddenError("Only a browser session can do this, not a token");
  }
  const user =
    typeof token === "string" && token
      ? await control.authService.verifySession(token)
      : null;
  if (!user) throw new UnauthorizedError("Invalid or expired session");
  return user;
}

export function createAuthPlugin(control: ControlContainer) {
  return new Elysia({ name: "auth-guard" })
    .resolve(
      async ({
        cookie,
        headers,
        request,
      }): Promise<{
        user: AuthUser;
      }> => {
        // biome-ignore lint/suspicious/noExplicitAny: Elysia cookie type is Cookie<unknown>
        let token = (cookie as Record<string, any>).sandbox_token?.value as
          | string
          | undefined;
        refuseCrossSite(request, Boolean(token));
        if (!token) {
          const authHeader = headers.authorization;
          // The scheme name is case-insensitive (RFC 7235 2.1).
          if (authHeader && /^bearer\s+/i.test(authHeader)) {
            token = authHeader.replace(/^bearer\s+/i, "");
          }
        }
        const user = await control.authService.resolveToken(token);
        return { user };
      },
    )
    .as("scoped");
}
