/**
 * `WWW-Authenticate` challenges (RFC 6750 + RFC 9728): the 401/403 of a
 * protected resource names its metadata document, which is how an MCP client
 * finds the authorization server from nothing but the URL it was given.
 */

interface ChallengeOptions {
  /** `/mcp` or `/mcp/admin`; absent for the HTTP API (the root resource). */
  resourcePath?: string;
  scope?: "mcp" | "full";
  error?: "invalid_token" | "insufficient_scope";
}

export function bearerChallenge(
  base: string,
  { resourcePath = "", scope, error }: ChallengeOptions = {},
): string {
  const params = [
    `resource_metadata="${base}/.well-known/oauth-protected-resource${resourcePath}"`,
  ];
  if (scope) params.push(`scope="${scope}"`);
  if (error) params.push(`error="${error}"`);
  return `Bearer ${params.join(", ")}`;
}
