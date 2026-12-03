/**
 * Client metadata shared by Dynamic Client Registration (RFC 7591) and
 * Client ID Metadata Documents: the same fields, the same rules.
 */

import { parseRedirectUri } from "./oauth.helpers.ts";
import { OAuthError } from "./oauth-error.ts";

export interface ClientMetadata {
  name: string;
  clientUri: string | null;
  logoUri: string | null;
  redirectUris: string[];
  applicationType: "native" | "web";
  softwareId: string | null;
  softwareVersion: string | null;
  grantTypes: string[];
  responseTypes: string[];
}

const MAX_REDIRECT_URIS = 10;
const MAX_NAME_LENGTH = 100;
const MAX_FIELD_LENGTH = 200;
const SUPPORTED_GRANT_TYPES = ["authorization_code", "refresh_token"];

const asString = (value: unknown, max = MAX_FIELD_LENGTH) =>
  typeof value === "string" && value.trim() !== ""
    ? value.trim().slice(0, max)
    : null;

/** An https URL for display (client and logo URIs); anything else is dropped. */
function httpsUri(value: unknown): string | null {
  const text = asString(value, 2048);
  if (!text) return null;
  try {
    const url = new URL(text);
    return url.protocol === "https:" && !url.username && !url.password
      ? text
      : null;
  } catch {
    return null;
  }
}

/** The requested types intersected with what is supported; `undefined` when
 * the client asks for types and none of them is. */
function supportedTypes(
  requested: unknown,
  supported: string[],
): string[] | undefined {
  if (requested === undefined) return supported;
  if (!Array.isArray(requested)) return undefined;
  const kept = supported.filter((type) => requested.includes(type));
  return kept.length > 0 ? kept : undefined;
}

/**
 * Validate and normalize client metadata. Unknown fields are ignored (some
 * clients send many), credentials are the caller's concern. Throws an
 * `OAuthError` with `invalid_redirect_uri` or `invalid_client_metadata`.
 */
export function parseClientMetadata(
  doc: Record<string, unknown>,
  fallbackName: string,
): ClientMetadata {
  const uris = doc.redirect_uris;
  if (
    !Array.isArray(uris) ||
    uris.length === 0 ||
    uris.length > MAX_REDIRECT_URIS ||
    !uris.every((uri) => parseRedirectUri(uri))
  ) {
    throw new OAuthError(
      "invalid_redirect_uri",
      `redirect_uris must hold 1 to ${MAX_REDIRECT_URIS} https or loopback http URLs without fragment`,
    );
  }
  const grantTypes = supportedTypes(doc.grant_types, SUPPORTED_GRANT_TYPES);
  const responseTypes = supportedTypes(doc.response_types, ["code"]);
  if (!grantTypes || !responseTypes) {
    throw new OAuthError(
      "invalid_client_metadata",
      "Only the authorization_code and refresh_token grants with the code response type are supported",
    );
  }
  return {
    name: asString(doc.client_name, MAX_NAME_LENGTH) ?? fallbackName,
    clientUri: httpsUri(doc.client_uri),
    logoUri: httpsUri(doc.logo_uri),
    redirectUris: uris as string[],
    applicationType: doc.application_type === "web" ? "web" : "native",
    softwareId: asString(doc.software_id),
    softwareVersion: asString(doc.software_version),
    grantTypes,
    responseTypes,
  };
}
