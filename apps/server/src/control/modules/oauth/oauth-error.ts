/**
 * A protocol error with an RFC 6749 / 7591 / 8707 code, answered as
 * `{error, error_description}`. Deliberately not a `SandboxError`: the
 * global error mapping would turn it into `{error: "UNAUTHORIZED"}` and
 * clients match on the exact code (`invalid_grant`, `invalid_target`...).
 */
export class OAuthError extends Error {
  constructor(
    readonly code: string,
    readonly description: string,
    readonly status = 400,
  ) {
    super(`${code}: ${description}`);
    this.name = "OAuthError";
  }

  /** The JSON body of the error response. */
  body(): { error: string; error_description: string } {
    return { error: this.code, error_description: this.description };
  }
}
