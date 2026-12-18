/**
 * The HTTP error contract: `{ error, message }` with the status of the
 * `SandboxError` thrown, 400 `VALIDATION_ERROR` for a request that fails its
 * schema, 404 for an unknown route, 500 otherwise. A global plugin so a test
 * app can mount it in front of the routes it exercises.
 */
import { Elysia, ValidationError } from "elysia";
import { SandboxError, UnauthorizedError } from "../shared/errors.ts";
import { isProduction } from "../shared/lib/config.ts";
import { logger } from "../shared/lib/logger.ts";
import { publicBaseUrl } from "./oauth/base-url.ts";
import { bearerChallenge } from "./oauth/challenge.ts";

/** Where a request failed its schema and why (`/timeoutMs: Expected
 * number`). Never Elysia's `message`, `all` or `detail()`: they carry the
 * offending value, or the whole body (`found`), and a body can hold secrets
 * (`env` on exec). */
function validationMessage(error: unknown): string {
  const first = error instanceof ValidationError ? error.valueError : undefined;
  if (!first) return "Validation failed";
  return `${first.path || "/"}: ${first.message}`;
}

export const apiErrorHandler = new Elysia().onError(
  { as: "global" },
  ({ code, error, set, request }) => {
    if (error instanceof SandboxError) {
      set.status = error.statusCode;
      // Tells an OAuth client where to sign in; the body is unchanged.
      if (error instanceof UnauthorizedError) {
        // A credential that was sent and refused is `invalid_token`.
        set.headers["www-authenticate"] = bearerChallenge(
          publicBaseUrl(request),
          request.headers.has("authorization")
            ? { error: "invalid_token" }
            : undefined,
        );
      }
      return { error: error.code, message: error.message };
    }
    switch (code) {
      case "VALIDATION": {
        set.status = 400;
        return { error: "VALIDATION_ERROR", message: validationMessage(error) };
      }
      case "NOT_FOUND": {
        set.status = 404;
        return { error: "NOT_FOUND", message: "Endpoint not found" };
      }
      default: {
        const message = error instanceof Error ? error.message : String(error);
        logger.error({ code, error: message }, "Unhandled error");
        set.status = 500;
        return {
          error: "INTERNAL_ERROR",
          message: isProduction() ? "Internal server error" : message,
        };
      }
    }
  },
);
