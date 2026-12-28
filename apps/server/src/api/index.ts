/**
 * The HTTP shell (docs/archive/design.md §3.1): `/v1/* → runtime` (through control's
 * authn + enrichment), `/api/* → control CRUD`, `/sessions/* → sessions`,
 * `/mcp → same three`.
 */
import { cors } from "@elysiajs/cors";
import { openapi } from "@elysiajs/openapi";
import { Elysia } from "elysia";
import { dashboardUrl } from "../shared/lib/config.ts";
import { createAuthRoutes } from "./auth.routes.ts";
import type { ServerContainer } from "./container.ts";
import { createControlRoutes } from "./control.routes.ts";
import { apiErrorHandler } from "./error-handler.ts";
import { healthRoutes } from "./health.routes.ts";
import { createInboxRoutes } from "./inbox.routes.ts";
import { longRequests } from "./long-requests.ts";
import { createMcpRoutes } from "./mcp/index.ts";
import { createOAuthRoutes } from "./oauth.routes.ts";
import { createOAuthConsoleRoutes } from "./oauth-console.routes.ts";
import { createProjectsRoutes } from "./projects.routes.ts";
import { createPushRoutes } from "./push.routes.ts";
import { createServiceAccountRoutes } from "./service-accounts.routes.ts";
import { createSessionsRoutes } from "./sessions.routes.ts";
import { createV1Routes } from "./v1.routes.ts";

/** What MCP clients and integrations call from any origin (a browser-based
 * client such as MCP Inspector): discovery and the token, registration and
 * revocation endpoints. None reads a cookie, so credentials are harmless
 * there. `/oauth/authorize` is a navigation, `/api/oauth/*` the console's. */
function isPublicOAuthPath(pathname: string): boolean {
  return (
    pathname.startsWith("/.well-known/oauth-") ||
    pathname === "/oauth/token" ||
    pathname === "/oauth/register" ||
    pathname === "/oauth/revoke"
  );
}

/** Any origin on the public OAuth paths, the dashboard alone elsewhere. */
function isAllowedOrigin(request: Request): boolean {
  if (isPublicOAuthPath(new URL(request.url).pathname)) return true;
  return request.headers.get("origin") === dashboardUrl;
}

export function createApp(container: ServerContainer) {
  return new Elysia()
    .use(cors({ origin: isAllowedOrigin, credentials: true }))
    .use(
      // Keep the historical `/swagger` path: the console nginx proxies it and
      // operators have it bookmarked. The spec itself is at `/swagger/json`.
      openapi({
        path: "/swagger",
        documentation: {
          info: {
            title: "Atelier Server API",
            version: "0.1.0",
            description:
              "A headless sandbox runtime. /v1 is mechanism, /api is policy, " +
              "/sessions is the agent app-tier.",
          },
          tags: [
            { name: "health", description: "Health check" },
            {
              name: "v1",
              description: "Runtime: prebuild/boot/pause/resume/destroy",
            },
            {
              name: "api",
              description: "Control: identity, secrets",
            },
            {
              name: "sessions",
              description: "Agent app-tier: ACP sessions, terminal",
            },
          ],
        },
      }),
    )
    .use(apiErrorHandler)
    .use(longRequests)
    .use(healthRoutes)
    .use(createAuthRoutes(container))
    .use(createV1Routes(container))
    .use(createControlRoutes(container))
    .use(createServiceAccountRoutes(container))
    .use(createSessionsRoutes(container))
    .use(createProjectsRoutes(container))
    .use(createInboxRoutes(container))
    .use(createPushRoutes(container))
    .use(createMcpRoutes(container))
    .use(createOAuthRoutes(container))
    .use(createOAuthConsoleRoutes(container))
    .get("/", () => ({
      name: "Atelier Server",
      version: "0.1.0",
      docs: "/swagger",
    }));
}
