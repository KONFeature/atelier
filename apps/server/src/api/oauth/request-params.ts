/**
 * Hand parsing of the public OAuth endpoints' requests. They carry no Elysia
 * schema on purpose: a schema failure answers Elysia's own 422 shape, and
 * clients match on the exact RFC error codes.
 */
import { OAuthError } from "../../control/index.ts";

/** Registration bodies are capped; token and revoke bodies are tiny. */
const MAX_REGISTRATION_BYTES = 16 * 1024;
const MAX_FORM_BYTES = 16 * 1024;

/** The body as text, never reading more than `maxBytes` (a declared length
 * over the cap is refused without reading at all). */
async function readCappedText(
  request: Request,
  maxBytes: number,
  tooLarge: () => OAuthError,
): Promise<string> {
  const declared = Number(request.headers.get("content-length"));
  if (declared > maxBytes) throw tooLarge();
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > maxBytes) {
      await reader.cancel();
      throw tooLarge();
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

function contentTypeOf(request: Request): string {
  return (request.headers.get("content-type") ?? "")
    .split(";")[0]
    ?.trim()
    .toLowerCase() as string;
}

/** The string fields of a form or JSON body (other JSON types are dropped:
 * every parameter these endpoints read is a string). */
export async function readParams(
  request: Request,
): Promise<Record<string, string>> {
  const badRequest = (description: string) =>
    new OAuthError("invalid_request", description);
  const text = await readCappedText(request, MAX_FORM_BYTES, () =>
    badRequest("Request body too large"),
  );
  const contentType = contentTypeOf(request);
  const params: Record<string, string> = {};
  if (contentType === "application/json") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw badRequest("Body is not valid JSON");
    }
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      throw badRequest("Body must be a JSON object");
    }
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "string") params[key] = value;
    }
    return params;
  }
  if (contentType === "application/x-www-form-urlencoded") {
    for (const [key, value] of new URLSearchParams(text)) {
      if (!(key in params)) params[key] = value;
    }
    return params;
  }
  throw badRequest(
    "Content-Type must be application/x-www-form-urlencoded or application/json",
  );
}

/** The registration document: any JSON, validated by the service. */
export async function readRegistrationDocument(
  request: Request,
): Promise<unknown> {
  const text = await readCappedText(request, MAX_REGISTRATION_BYTES, () => {
    return new OAuthError(
      "invalid_client_metadata",
      "Registration body too large",
      413,
    );
  });
  if (contentTypeOf(request) !== "application/json") {
    throw new OAuthError(
      "invalid_client_metadata",
      "Content-Type must be application/json",
    );
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new OAuthError("invalid_client_metadata", "Body is not valid JSON");
  }
}

/**
 * The client of a token or revocation request. Atelier only has public
 * clients: `client_id` comes from the body, or from the username of a `Basic`
 * header when the body lacks it. A client that authenticates (a secret, an
 * assertion) is refused: it would be trusting a credential we never issued.
 */
export function clientIdOf(
  request: Request,
  params: Record<string, string>,
): string | undefined {
  const refuse = () =>
    new OAuthError(
      "invalid_client",
      "Atelier clients are public: no client authentication is supported",
      401,
    );
  if (params.client_secret || params.client_assertion) throw refuse();
  const authorization = request.headers.get("authorization");
  if (!authorization?.toLowerCase().startsWith("basic ")) {
    return params.client_id || undefined;
  }
  let decoded: string;
  try {
    decoded = atob(authorization.slice(6).trim());
  } catch {
    throw refuse();
  }
  const separator = decoded.indexOf(":");
  const username = separator === -1 ? decoded : decoded.slice(0, separator);
  const password = separator === -1 ? "" : decoded.slice(separator + 1);
  if (password) throw refuse();
  let id = username;
  try {
    id = decodeURIComponent(username);
  } catch {
    // Not percent-encoded: the username is the id as is.
  }
  if (params.client_id && params.client_id !== id) throw refuse();
  return params.client_id || id || undefined;
}
