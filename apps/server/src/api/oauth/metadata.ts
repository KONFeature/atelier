/**
 * The discovery documents: RFC 8414 authorization server metadata and RFC 9728
 * protected resource metadata. Pure functions of the base URL.
 */

export function authorizationServerMetadata(base: string) {
  return {
    issuer: base,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/oauth/token`,
    registration_endpoint: `${base}/oauth/register`,
    revocation_endpoint: `${base}/oauth/revoke`,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    scopes_supported: ["mcp", "full"],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
  };
}

/** The three protected resources, by their path under the base URL. */
const PROTECTED_RESOURCES = {
  "": { scope: "full", name: "Atelier" },
  "/mcp": { scope: "mcp", name: "Atelier sandbox MCP" },
  "/mcp/admin": { scope: "full", name: "Atelier admin MCP" },
} as const;

export type ProtectedResourcePath = keyof typeof PROTECTED_RESOURCES;

export function protectedResourceMetadata(
  base: string,
  path: ProtectedResourcePath,
) {
  const { scope, name } = PROTECTED_RESOURCES[path];
  return {
    resource: `${base}${path}`,
    authorization_servers: [base],
    scopes_supported: [scope],
    bearer_methods_supported: ["header"],
    resource_name: name,
  };
}
