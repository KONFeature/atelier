/**
 * The public OAuth 2.1 surface: discovery documents, `/oauth/authorize`,
 * `/oauth/token`, `/oauth/register`, `/oauth/revoke` (see
 * `control/modules/oauth/`). MCP clients and integrations call these, so they
 * answer exact RFC shapes: no Elysia schemas (a schema failure is Elysia's
 * 422) and no `SandboxError` escaping to the global `.onError` (it would say
 * `UNAUTHORIZED` where a client needs `invalid_grant`). Every handler parses
 * by hand and builds its own `Response`; protocol failures are `OAuthError`s
 * mapped here.
 *
 * The consent page and the connected-apps list are the console's, in
 * `oauth-console.routes.ts`.
 */
import { Elysia } from "elysia";
import { OAuthError } from "../control/index.ts";
import { isProduction } from "../shared/lib/config.ts";
import { createChildLogger } from "../shared/lib/logger.ts";
import type { ServerContainer } from "./container.ts";
import { publicBaseUrl } from "./oauth/base-url.ts";
import { clientAddress } from "./oauth/client-address.ts";
import {
  authorizationServerMetadata,
  type ProtectedResourcePath,
  protectedResourceMetadata,
} from "./oauth/metadata.ts";
import { RateLimiter } from "./oauth/rate-limit.ts";
import {
  clientIdOf,
  readParams,
  readRegistrationDocument,
} from "./oauth/request-params.ts";

const log = createChildLogger("oauth-routes");

/** Client registrations per address and hour. */
const REGISTRATIONS_PER_HOUR = 20;
/** Authorization requests per address and hour: each can cost a metadata
 * document fetch and a stored request. */
const AUTHORIZATIONS_PER_HOUR = 120;
const HOUR_MS = 60 * 60 * 1000;

/** Anything carrying a code, a token or a client id is never cached. */
const NO_STORE = { "cache-control": "no-store", pragma: "no-cache" };

function json(
  status: number,
  body: unknown,
  headers: Record<string, string> = NO_STORE,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

/** The RFC error response for a failure; anything unexpected is a 500
 * `server_error` (the detail stays in the log). */
function errorResponse(err: unknown): Response {
  if (!(err instanceof OAuthError)) {
    log.error({ err }, "OAuth request failed");
    return json(500, { error: "server_error" });
  }
  const headers: Record<string, string> = { ...NO_STORE };
  // RFC 6749 5.2: a 401 invalid_client names the scheme it expected.
  if (err.status === 401) headers["www-authenticate"] = 'Basic realm="atelier"';
  return json(err.status, err.body(), headers);
}

function redirect(location: string): Response {
  return new Response(null, {
    status: 302,
    headers: {
      location,
      "cache-control": "no-store",
      // The authorization request carries a state and a challenge.
      "referrer-policy": "no-referrer",
    },
  });
}

/** A console page URL: `{base}/connect?...`. */
function connectUrl(base: string, params: Record<string, string>): string {
  const url = new URL("/connect", base);
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }
  return url.toString();
}

/** The discovery documents depend on the base URL, which in local mode is the
 * request's host: they are only cacheable where it is configured. */
function document(body: unknown): Response {
  return json(200, body, {
    "cache-control": isProduction() ? "public, max-age=300" : "no-store",
  });
}

export function createOAuthRoutes(container: ServerContainer) {
  const oauth = container.control.oauthService;
  const registrations = new RateLimiter(REGISTRATIONS_PER_HOUR, HOUR_MS);
  const authorizations = new RateLimiter(AUTHORIZATIONS_PER_HOUR, HOUR_MS);

  const authorizationServer = ({ request }: { request: Request }) =>
    document(authorizationServerMetadata(publicBaseUrl(request)));
  const protectedResource = (request: Request, path: ProtectedResourcePath) =>
    document(protectedResourceMetadata(publicBaseUrl(request), path));

  // Handlers destructure `request` and never `body`: Elysia then leaves the
  // body stream alone and `request-params.ts` reads it (capped).
  return (
    new Elysia()
      .get("/.well-known/oauth-authorization-server", authorizationServer)
      // Some clients wrongly insert the MCP path into the RFC 8414 URL.
      .get("/.well-known/oauth-authorization-server/mcp", authorizationServer)
      .get(
        "/.well-known/oauth-authorization-server/mcp/admin",
        authorizationServer,
      )
      .get("/.well-known/oauth-protected-resource", ({ request }) =>
        protectedResource(request, ""),
      )
      .get("/.well-known/oauth-protected-resource/mcp", ({ request }) =>
        protectedResource(request, "/mcp"),
      )
      .get("/.well-known/oauth-protected-resource/mcp/admin", ({ request }) =>
        protectedResource(request, "/mcp/admin"),
      )
      .get("/oauth/authorize", async ({ request, server }) => {
        const base = publicBaseUrl(request);
        // Never a redirect to the client: nothing is validated yet.
        if (!authorizations.allow(clientAddress(request, server))) {
          return redirect(
            connectUrl(base, {
              error: "temporarily_unavailable",
              error_description: "Too many authorization requests",
            }),
          );
        }
        try {
          const query = new URL(request.url).searchParams;
          const param = (name: string) => query.get(name) ?? undefined;
          const resources = query.getAll("resource");
          const result = await oauth.startAuthorization(
            {
              response_type: param("response_type"),
              client_id: param("client_id"),
              redirect_uri: param("redirect_uri"),
              state: param("state"),
              code_challenge: param("code_challenge"),
              code_challenge_method: param("code_challenge_method"),
              scope: param("scope"),
              resource: resources.length > 0 ? resources : undefined,
            },
            base,
          );
          switch (result.kind) {
            case "consent":
              return redirect(connectUrl(base, { request: result.requestId }));
            case "client-error":
              return redirect(result.redirectTo);
            case "fatal":
              return redirect(
                connectUrl(base, {
                  error: result.error,
                  error_description: result.description,
                }),
              );
          }
        } catch (err) {
          log.error({ err }, "Authorization request failed");
          return redirect(
            connectUrl(base, {
              error: "temporarily_unavailable",
              error_description: "The authorization request failed",
            }),
          );
        }
      })
      .post("/oauth/token", async ({ request }) => {
        try {
          const params = await readParams(request);
          const clientId = clientIdOf(request, params);
          const base = publicBaseUrl(request);
          const resource = params.resource || undefined;
          switch (params.grant_type) {
            case "authorization_code":
              return json(
                200,
                oauth.exchangeCode(
                  {
                    client_id: clientId,
                    code: params.code,
                    code_verifier: params.code_verifier,
                    redirect_uri: params.redirect_uri || undefined,
                    resource,
                  },
                  base,
                ),
              );
            case "refresh_token":
              return json(
                200,
                oauth.refresh(
                  {
                    client_id: clientId,
                    refresh_token: params.refresh_token,
                    scope: params.scope || undefined,
                    resource,
                  },
                  base,
                ),
              );
            case undefined:
              throw new OAuthError("invalid_request", "grant_type is required");
            default:
              throw new OAuthError(
                "unsupported_grant_type",
                "grant_type must be authorization_code or refresh_token",
              );
          }
        } catch (err) {
          return errorResponse(err);
        }
      })
      .post("/oauth/register", async ({ request, server }) => {
        try {
          if (!registrations.allow(clientAddress(request, server))) {
            return json(
              429,
              {
                error: "invalid_request",
                error_description: "Too many registrations",
              },
              { ...NO_STORE, "retry-after": "3600" },
            );
          }
          const metadata = await readRegistrationDocument(request);
          return json(201, oauth.registerClient(metadata));
        } catch (err) {
          return errorResponse(err);
        }
      })
      .post("/oauth/revoke", async ({ request }) => {
        try {
          const params = await readParams(request);
          oauth.revoke({
            token: params.token,
            token_type_hint: params.token_type_hint,
            client_id: clientIdOf(request, params),
          });
          return json(200, {});
        } catch (err) {
          return errorResponse(err);
        }
      })
  );
}
