/**
 * `/api/oauth/*`: what the console needs around OAuth. Not protocol
 * endpoints, so they use the normal schemas and error mapping, and they sit in
 * the exported app so the console's Eden types see them.
 *
 *  - the consent page reads a pending request and settles it. Only a browser
 *    session may: approving mints a grant, so a bearer token of any kind (API
 *    key, OAuth token) is refused, and the POST must come from our own origin
 *    (CSRF: the cookie is `SameSite=None` in production);
 *  - the connected-apps list and its revoke, for the signed-in person.
 */
import { Elysia, t } from "elysia";
import {
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from "../shared/errors.ts";
import { browserSession, createAuthPlugin } from "./auth.plugin.ts";
import type { ServerContainer } from "./container.ts";
import { publicBaseUrl } from "./oauth/base-url.ts";
import { refuseServiceAccount } from "./refuse-service-account.ts";

export function createOAuthConsoleRoutes(container: ServerContainer) {
  const { control } = container;
  const { oauthService: oauth } = control;

  const requestRoutes = new Elysia({ prefix: "/requests" })
    .get("/:id", async ({ params, request, cookie }) => {
      const token = cookie.sandbox_token?.value;
      const user = await browserSession(control, request, token);
      const view = oauth.getConsentView(params.id);
      if (!view) throw new NotFoundError("OAuthRequest", params.id);
      return {
        ...view,
        user: { username: user.username, avatarUrl: user.avatarUrl },
      };
    })
    .post(
      "/:id/decision",
      async ({ params, body, request, cookie }) => {
        const origin = request.headers.get("origin");
        if (origin !== new URL(publicBaseUrl(request)).origin) {
          throw new ForbiddenError("Cross-origin request refused");
        }
        if (
          !request.headers.get("content-type")?.includes("application/json")
        ) {
          throw new ValidationError("A JSON body is required");
        }
        const token = cookie.sandbox_token?.value;
        const user = await browserSession(control, request, token);
        return oauth.decide(
          params.id,
          user.id,
          body.approve,
          publicBaseUrl(request),
        );
      },
      { body: t.Object({ approve: t.Boolean() }) },
    );

  const grantRoutes = new Elysia({ prefix: "/grants" })
    .use(createAuthPlugin(control))
    .onBeforeHandle(({ user }) => refuseServiceAccount(user, "connected apps"))
    .get("/", ({ user }) => oauth.listGrants(user.id))
    .delete("/:id", ({ user, params, set }) => {
      oauth.revokeGrant(params.id, user.id);
      set.status = 204;
    });

  return new Elysia({ prefix: "/api/oauth" })
    .use(requestRoutes)
    .use(grantRoutes);
}
