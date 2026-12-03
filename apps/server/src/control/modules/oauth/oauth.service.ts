/**
 * Atelier as an OAuth 2.1 authorization server: clients, authorization
 * requests, codes, grants and tokens. Framework-agnostic: `api/` parses the
 * HTTP request, passes the issuer (`base`, never request-derived here) and
 * maps the typed results and `OAuthError`s back to responses.
 */
import { ForbiddenError, NotFoundError } from "../../../shared/errors.ts";
import { createChildLogger } from "../../../shared/lib/logger.ts";
import type {
  OAuthClientKind,
  OAuthResourceClass,
  OAuthScope,
} from "../../db/schema.ts";
import type { User } from "../../types.ts";
import {
  assertClientIdUrl,
  type CimdFetcher,
  isMetadataDocumentId,
} from "./cimd-fetcher.ts";
import { parseClientMetadata } from "./client-metadata.ts";
import {
  ACCESS_TOKEN_TTL_SECONDS,
  CODE_TTL_MS,
  collapseScopes,
  isLoopbackRedirect,
  isValidCodeChallenge,
  newAccessToken,
  newAuthorizationCode,
  newDynamicClientId,
  newRefreshToken,
  newRequestId,
  normalizeResource,
  parseScopes,
  REFRESH_REUSE_GRACE_MS,
  REFRESH_TOKEN_TTL_MS,
  REQUEST_TTL_MS,
  redirectUriMatches,
  resolveGrantScope,
  SCOPE_DESCRIPTIONS,
  scopeCovers,
  sha256Hex,
  verifyPkceS256,
} from "./oauth.helpers.ts";
import type {
  OAuthClientRow,
  OAuthRepository,
  OAuthTokenRow,
  SweepCounts,
} from "./oauth.repository.ts";
import { OAuthError } from "./oauth-error.ts";

const log = createChildLogger("oauth-service");

const TOUCH_THROTTLE_MS = 5 * 60 * 1000;
const CLIENT_IDLE_MS = 30 * 24 * 60 * 60 * 1000;

/** Query of `GET /oauth/authorize`, as received (every field optional). */
export interface AuthorizeParams {
  response_type?: string;
  client_id?: string;
  redirect_uri?: string;
  state?: string;
  code_challenge?: string;
  code_challenge_method?: string;
  scope?: string;
  /** RFC 8707 allows repeats: pass all the values received. */
  resource?: string | readonly string[];
}

export type StartAuthorizationResult =
  /** Send the browser to `{base}/connect?request=<requestId>`. */
  | { kind: "consent"; requestId: string }
  /** Redirect the browser to `redirectTo` (it carries error, description,
   * state and iss). */
  | {
      kind: "client-error";
      redirectTo: string;
      error: string;
      description: string;
    }
  /** Never redirect to the client: send the browser to
   * `{base}/connect?error=…&error_description=…`. `error` is
   * `invalid_client`, `invalid_redirect_uri` or `temporarily_unavailable`. */
  | { kind: "fatal"; error: string; description: string };

interface ClientSummary {
  id: string;
  name: string;
  kind: OAuthClientKind;
  /** The client_id host of a metadata document client (a verified domain),
   * null for a dynamically registered one. */
  host: string | null;
  uri: string | null;
  logoUri: string | null;
}

export interface ConsentView {
  id: string;
  client: ClientSummary;
  redirect: { uri: string; host: string; loopback: boolean };
  scopes: { name: OAuthScope; description: string }[];
  resource: string;
  expiresAt: string;
}

export interface GrantView {
  id: string;
  client: ClientSummary;
  scope: OAuthScope;
  resource: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface TokenResponse {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
  scope: OAuthScope;
}

export interface ValidatedAccessToken {
  userId: string;
  grantId: string;
  scope: OAuthScope;
  resourceClass: OAuthResourceClass;
}

export interface OAuthServiceDeps {
  repository: OAuthRepository;
  users: { getById(id: string): User | undefined };
  cimd: CimdFetcher;
  now?: () => Date;
}

const invalidGrant = (description: string) =>
  new OAuthError("invalid_grant", description);

function clientSummary(row: OAuthClientRow): ClientSummary {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    host: row.kind === "metadata_document" ? new URL(row.id).host : null,
    uri: row.clientUri,
    logoUri: row.logoUri,
  };
}

/** `uri` with `params` set (an existing query is kept); undefined values are
 * omitted. */
function redirectWith(
  uri: string,
  params: Record<string, string | undefined>,
): string {
  const url = new URL(uri);
  for (const [name, value] of Object.entries(params)) {
    if (value !== undefined) url.searchParams.set(name, value);
  }
  return url.toString();
}

export class OAuthService {
  private readonly repository: OAuthRepository;
  private readonly users: OAuthServiceDeps["users"];
  private readonly cimd: CimdFetcher;
  private readonly now: () => Date;

  constructor(deps: OAuthServiceDeps) {
    this.repository = deps.repository;
    this.users = deps.users;
    this.cimd = deps.cimd;
    this.now = deps.now ?? (() => new Date());
  }

  private nowIso(): string {
    return this.now().toISOString();
  }

  private later(ms: number): string {
    return new Date(this.now().getTime() + ms).toISOString();
  }

  // -- Dynamic Client Registration (RFC 7591) ---------------------------------

  /** Register a public client. Throws `OAuthError` (`invalid_redirect_uri`,
   * `invalid_client_metadata`). Unknown fields are ignored and the auth
   * method is always `none`. Returns the 201 body. */
  registerClient(metadata: unknown): Record<string, unknown> {
    if (
      typeof metadata !== "object" ||
      metadata === null ||
      Array.isArray(metadata)
    ) {
      throw new OAuthError(
        "invalid_client_metadata",
        "The body must be a JSON object",
      );
    }
    const doc = metadata as Record<string, unknown>;
    const parsed = parseClientMetadata(doc, "Unnamed app");
    const now = this.now();
    const id = newDynamicClientId();
    this.repository.upsertClient({
      id,
      kind: "dynamic",
      name: parsed.name,
      clientUri: parsed.clientUri,
      logoUri: parsed.logoUri,
      redirectUris: parsed.redirectUris,
      applicationType: parsed.applicationType,
      softwareId: parsed.softwareId,
      softwareVersion: parsed.softwareVersion,
      createdAt: now.toISOString(),
      lastUsedAt: null,
      fetchedAt: null,
      cacheExpiresAt: null,
    });
    log.info({ clientId: id, name: parsed.name }, "OAuth client registered");
    return {
      client_id: id,
      client_id_issued_at: Math.floor(now.getTime() / 1000),
      client_name: parsed.name,
      redirect_uris: parsed.redirectUris,
      ...(parsed.clientUri && { client_uri: parsed.clientUri }),
      ...(parsed.logoUri && { logo_uri: parsed.logoUri }),
      application_type: parsed.applicationType,
      ...(parsed.softwareId && { software_id: parsed.softwareId }),
      ...(parsed.softwareVersion && {
        software_version: parsed.softwareVersion,
      }),
      ...(typeof doc.scope === "string" && { scope: doc.scope }),
      token_endpoint_auth_method: "none",
      grant_types: parsed.grantTypes,
      response_types: parsed.responseTypes,
    };
  }

  // -- Authorization request --------------------------------------------------

  /** The client row for a client_id: a registered one, or a metadata
   * document (cached, else fetched). Throws `OAuthError`. */
  private async resolveClientForAuthorize(
    clientId: string,
    base: string,
  ): Promise<OAuthClientRow> {
    if (!isMetadataDocumentId(clientId)) {
      const row = this.repository.getClient(clientId);
      if (row?.kind !== "dynamic") {
        throw new OAuthError("invalid_client", "Unknown client_id");
      }
      return row;
    }
    assertClientIdUrl(clientId, base);
    const cached = this.repository.getClient(clientId);
    if (cached?.cacheExpiresAt && cached.cacheExpiresAt > this.nowIso()) {
      return cached;
    }
    const { metadata, ttlMs } = await this.cimd.fetch(clientId, base);
    const row: OAuthClientRow = {
      id: clientId,
      kind: "metadata_document",
      name: metadata.name,
      clientUri: metadata.clientUri,
      logoUri: metadata.logoUri,
      redirectUris: metadata.redirectUris,
      applicationType: metadata.applicationType,
      softwareId: metadata.softwareId,
      softwareVersion: metadata.softwareVersion,
      createdAt: cached?.createdAt ?? this.nowIso(),
      lastUsedAt: cached?.lastUsedAt ?? null,
      fetchedAt: this.nowIso(),
      cacheExpiresAt: this.later(ttlMs),
    };
    this.repository.upsertClient(row);
    return row;
  }

  /**
   * Validate an authorize request and persist it for consent. The client and
   * redirect URI are checked first: while either is unproven, an error must
   * never be redirected (`fatal`). Everything after is the client's to hear
   * about (`client-error`).
   */
  async startAuthorization(
    params: AuthorizeParams,
    base: string,
  ): Promise<StartAuthorizationResult> {
    const fatal = (error: string, description: string) =>
      ({ kind: "fatal", error, description }) as const;

    if (!params.client_id) return fatal("invalid_client", "Missing client_id");
    let client: OAuthClientRow;
    try {
      client = await this.resolveClientForAuthorize(params.client_id, base);
    } catch (error) {
      if (error instanceof OAuthError) {
        return fatal(error.code, error.description);
      }
      throw error;
    }

    const redirectUri = params.redirect_uri || undefined;
    if (redirectUri) {
      if (
        !client.redirectUris.some((u) => redirectUriMatches(u, redirectUri))
      ) {
        return fatal(
          "invalid_redirect_uri",
          "redirect_uri is not registered for this client",
        );
      }
    } else if (client.redirectUris.length !== 1) {
      return fatal("invalid_redirect_uri", "Missing redirect_uri");
    }
    const target = redirectUri ?? (client.redirectUris[0] as string);

    const clientError = (error: string, description: string) =>
      ({
        kind: "client-error",
        redirectTo: redirectWith(target, {
          error,
          error_description: description,
          state: params.state,
          iss: base,
        }),
        error,
        description,
      }) as const;

    if (params.response_type !== "code") {
      return clientError(
        "unsupported_response_type",
        "response_type must be code",
      );
    }
    if (
      !params.code_challenge ||
      !isValidCodeChallenge(params.code_challenge)
    ) {
      return clientError(
        "invalid_request",
        "code_challenge is required (43 to 128 characters of A-Z a-z 0-9 - . _ ~)",
      );
    }
    if (params.code_challenge_method !== "S256") {
      return clientError(
        "invalid_request",
        "code_challenge_method must be S256",
      );
    }

    const sent = [params.resource ?? []].flat().filter((r) => r !== "");
    const normalized = sent.map((raw) => normalizeResource(raw, base));
    const invalid = normalized.some((r) => r === undefined);
    const distinct = new Set(normalized.map((r) => r?.resource));
    if (invalid || distinct.size > 1) {
      return clientError(
        "invalid_target",
        distinct.size > 1 && !invalid
          ? "Only one resource is supported"
          : "resource must be the server URL, its /mcp or its /mcp/admin",
      );
    }
    const resolved = normalized[0] ?? {
      resource: base,
      resourceClass: "root" as const,
    };
    const scope = resolveGrantScope(
      parseScopes(params.scope),
      resolved.resourceClass,
      sent.length > 0,
    );

    const requestId = newRequestId();
    this.repository.createRequest({
      id: requestId,
      clientId: client.id,
      redirectUri: target,
      state: params.state ?? null,
      codeChallenge: params.code_challenge,
      scope,
      resource: resolved.resource,
      resourceClass: resolved.resourceClass,
      createdAt: this.nowIso(),
      expiresAt: this.later(REQUEST_TTL_MS),
    });
    this.repository.touchClient(client.id, this.nowIso());
    return { kind: "consent", requestId };
  }

  /** What the consent page shows, or undefined when the request is unknown
   * or expired. The signed-in user is the caller's to add. */
  getConsentView(requestId: string): ConsentView | undefined {
    const request = this.repository.getRequest(requestId);
    if (!request || request.expiresAt <= this.nowIso()) return undefined;
    const client = this.repository.getClient(request.clientId);
    if (!client) return undefined;
    return {
      id: request.id,
      client: clientSummary(client),
      redirect: {
        uri: request.redirectUri,
        host: new URL(request.redirectUri).host,
        loopback: isLoopbackRedirect(request.redirectUri),
      },
      scopes: [
        { name: request.scope, description: SCOPE_DESCRIPTIONS[request.scope] },
      ],
      resource: request.resource,
      expiresAt: request.expiresAt,
    };
  }

  /**
   * Settle a pending request (single use, approved or not). Throws
   * `NotFoundError` when it is unknown, expired or already settled, and
   * `ForbiddenError` for anyone but a human. `redirectTo` carries the code
   * (or `access_denied`), `state` when the client sent one, and `iss`.
   */
  decide(
    requestId: string,
    userId: string,
    approve: boolean,
    base: string,
  ): { redirectTo: string } {
    if (this.users.getById(userId)?.kind !== "human") {
      throw new ForbiddenError("Only a person can authorize an app");
    }
    const request = this.repository.takeRequest(requestId);
    if (!request || request.expiresAt <= this.nowIso()) {
      throw new NotFoundError("OAuthRequest", requestId);
    }
    const state = request.state ?? undefined;
    if (!approve) {
      return {
        redirectTo: redirectWith(request.redirectUri, {
          error: "access_denied",
          error_description: "The user denied the request",
          state,
          iss: base,
        }),
      };
    }
    const code = newAuthorizationCode();
    this.repository.createCode({
      codeHash: sha256Hex(code),
      userId,
      clientId: request.clientId,
      redirectUri: request.redirectUri,
      codeChallenge: request.codeChallenge,
      scope: request.scope,
      resource: request.resource,
      resourceClass: request.resourceClass,
      createdAt: this.nowIso(),
      expiresAt: this.later(CODE_TTL_MS),
      usedAt: null,
      grantId: null,
    });
    log.info({ userId, clientId: request.clientId }, "OAuth request approved");
    return {
      redirectTo: redirectWith(request.redirectUri, { code, state, iss: base }),
    };
  }

  // -- Token endpoint -----------------------------------------------------------

  /** The client of a token request, from the stored row (the token endpoint
   * never fetches a metadata document). */
  private requireClient(clientId: string | undefined): OAuthClientRow {
    if (!clientId) throw new OAuthError("invalid_request", "Missing client_id");
    const client = this.repository.getClient(clientId);
    if (!client) throw new OAuthError("invalid_client", "Unknown client", 401);
    return client;
  }

  /** Check a `resource` sent to the token endpoint against the grant's. */
  private assertResource(
    raw: string | undefined,
    resourceClass: OAuthResourceClass,
    base: string,
  ): void {
    if (!raw) return;
    if (normalizeResource(raw, base)?.resourceClass !== resourceClass) {
      throw new OAuthError(
        "invalid_target",
        "resource does not match the authorized resource",
      );
    }
  }

  private isActiveHuman(userId: string): boolean {
    return this.users.getById(userId)?.kind === "human";
  }

  /** Insert an access and a refresh token for a grant. */
  private issueTokens(
    grantId: string,
    accessScope: OAuthScope,
    refreshScope: OAuthScope,
  ): TokenResponse & { refreshHash: string } {
    const access = newAccessToken();
    const refresh = newRefreshToken();
    const refreshHash = sha256Hex(refresh);
    const createdAt = this.nowIso();
    this.repository.createToken({
      tokenHash: sha256Hex(access),
      grantId,
      kind: "access",
      scope: accessScope,
      createdAt,
      expiresAt: this.later(ACCESS_TOKEN_TTL_SECONDS * 1000),
      rotatedAt: null,
      replacedBy: null,
    });
    this.repository.createToken({
      tokenHash: refreshHash,
      grantId,
      kind: "refresh",
      scope: refreshScope,
      createdAt,
      expiresAt: this.later(REFRESH_TOKEN_TTL_MS),
      rotatedAt: null,
      replacedBy: null,
    });
    return {
      access_token: access,
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_TTL_SECONDS,
      refresh_token: refresh,
      scope: accessScope,
      refreshHash,
    };
  }

  /** `grant_type=authorization_code`. A code works once: presenting it again
   * revokes the grant it produced. */
  exchangeCode(
    params: {
      client_id?: string;
      code?: string;
      code_verifier?: string;
      redirect_uri?: string;
      resource?: string;
    },
    base: string,
  ): TokenResponse {
    const client = this.requireClient(params.client_id);
    if (!params.code || !params.code_verifier) {
      throw new OAuthError(
        "invalid_request",
        "code and code_verifier are required",
      );
    }
    // Before the code is consumed: a malformed attempt must not burn it.
    if (!isValidCodeChallenge(params.code_verifier)) {
      throw invalidGrant("code_verifier is malformed");
    }
    const codeHash = sha256Hex(params.code);
    const code = this.repository.consumeCode(codeHash, this.nowIso());
    if (!code) {
      const used = this.repository.getCode(codeHash);
      if (used?.grantId) {
        this.repository.deleteGrant(used.grantId);
        log.warn(
          { grantId: used.grantId, clientId: used.clientId },
          "Authorization code replayed: grant revoked",
        );
      }
      throw invalidGrant("Unknown, expired or already used code");
    }
    if (code.expiresAt <= this.nowIso()) throw invalidGrant("Code expired");
    if (code.clientId !== client.id) {
      throw invalidGrant("Code was issued to another client");
    }
    if (params.redirect_uri && params.redirect_uri !== code.redirectUri) {
      throw invalidGrant(
        "redirect_uri does not match the authorization request",
      );
    }
    if (!verifyPkceS256(params.code_verifier, code.codeChallenge)) {
      throw invalidGrant("code_verifier does not match the code_challenge");
    }
    this.assertResource(params.resource, code.resourceClass, base);
    if (!this.isActiveHuman(code.userId)) {
      throw invalidGrant("The user no longer exists");
    }

    return this.repository.transaction(() => {
      const grantId = newRequestId();
      this.repository.createGrant({
        id: grantId,
        userId: code.userId,
        clientId: code.clientId,
        scope: code.scope,
        resource: code.resource,
        resourceClass: code.resourceClass,
        createdAt: this.nowIso(),
        lastUsedAt: null,
      });
      this.repository.setCodeGrant(codeHash, grantId);
      const { refreshHash: _hash, ...response } = this.issueTokens(
        grantId,
        code.scope,
        code.scope,
      );
      return response;
    });
  }

  /** Whether a rotated refresh token was just superseded and its successor
   * not used yet: two installs sharing a credential store refreshing at
   * once, not a stolen token. */
  private isBenignReuse(token: OAuthTokenRow): boolean {
    if (!token.rotatedAt || !token.replacedBy) return false;
    if (
      this.now().getTime() - Date.parse(token.rotatedAt) >
      REFRESH_REUSE_GRACE_MS
    ) {
      return false;
    }
    const successor = this.repository.getToken(token.replacedBy);
    return successor !== undefined && successor.rotatedAt === null;
  }

  /** `grant_type=refresh_token`: rotate the refresh token. Presenting a
   * rotated one again revokes the grant (unless it is a benign concurrent
   * refresh, answered `invalid_grant` without revoking). */
  refresh(
    params: {
      client_id?: string;
      refresh_token?: string;
      scope?: string;
      resource?: string;
    },
    base: string,
  ): TokenResponse {
    const client = this.requireClient(params.client_id);
    if (!params.refresh_token) {
      throw new OAuthError("invalid_request", "refresh_token is required");
    }
    const oldHash = sha256Hex(params.refresh_token);
    const token = this.repository.getToken(oldHash);
    if (token?.kind !== "refresh" || token.expiresAt <= this.nowIso()) {
      throw invalidGrant("Unknown or expired refresh token");
    }
    const grant = this.repository.getGrant(token.grantId);
    if (!grant) throw invalidGrant("The grant was revoked");
    if (grant.clientId !== client.id) {
      throw invalidGrant("Refresh token was issued to another client");
    }
    if (token.rotatedAt) {
      if (!this.isBenignReuse(token)) {
        this.repository.deleteGrant(grant.id);
        log.warn(
          { grantId: grant.id, clientId: grant.clientId },
          "Refresh token reused: grant revoked",
        );
      }
      throw invalidGrant("Refresh token was already used");
    }
    if (!this.isActiveHuman(grant.userId)) {
      this.repository.deleteGrant(grant.id);
      throw invalidGrant("The user no longer exists");
    }
    const asked = collapseScopes(parseScopes(params.scope));
    if (asked && !scopeCovers(grant.scope, asked)) {
      throw new OAuthError("invalid_scope", "scope exceeds the grant");
    }
    this.assertResource(params.resource, grant.resourceClass, base);

    return this.repository.transaction(() => {
      const { refreshHash, ...response } = this.issueTokens(
        grant.id,
        asked ?? grant.scope,
        grant.scope,
      );
      if (!this.repository.markRotated(oldHash, this.nowIso(), refreshHash)) {
        throw invalidGrant("Refresh token was already used");
      }
      return response;
    });
  }

  /** RFC 7009. A refresh token revokes its whole grant, an access token
   * only itself; an unknown token, or one the given client does not own, is
   * a no-op. Throws `invalid_request` when `token` is missing. */
  revoke(params: {
    token?: string;
    token_type_hint?: string;
    client_id?: string;
  }): void {
    if (!params.token) {
      throw new OAuthError("invalid_request", "token is required");
    }
    const hash = sha256Hex(params.token);
    const token = this.repository.getToken(hash);
    if (!token) return;
    if (params.client_id) {
      const grant = this.repository.getGrant(token.grantId);
      if (grant?.clientId !== params.client_id) return;
    }
    if (token.kind === "refresh") this.repository.deleteGrant(token.grantId);
    else this.repository.deleteToken(hash);
  }

  // -- Resource server ----------------------------------------------------------

  /** The principal behind a raw `ato_` access token, or null when it is
   * unknown, expired or its grant is revoked. Touches the grant's
   * `last_used_at` (throttled). The user and the audience are the caller's
   * to check. */
  validateAccessToken(raw: string): ValidatedAccessToken | null {
    const token = this.repository.getToken(sha256Hex(raw));
    if (token?.kind !== "access") return null;
    if (token.expiresAt <= this.nowIso()) return null;
    const grant = this.repository.getGrant(token.grantId);
    if (!grant) return null;
    if (
      !grant.lastUsedAt ||
      this.now().getTime() - Date.parse(grant.lastUsedAt) > TOUCH_THROTTLE_MS
    ) {
      this.repository.touchGrant(grant.id, this.nowIso());
    }
    return {
      userId: grant.userId,
      grantId: grant.id,
      scope: token.scope,
      resourceClass: grant.resourceClass,
    };
  }

  // -- Connected apps -----------------------------------------------------------

  /** A person's grants, newest first. */
  listGrants(userId: string): GrantView[] {
    return this.repository.listGrantsByUser(userId).map((grant) => {
      const client = this.repository.getClient(grant.clientId);
      return {
        id: grant.id,
        client: client
          ? clientSummary(client)
          : {
              id: grant.clientId,
              name: grant.clientId,
              kind: "dynamic",
              host: null,
              uri: null,
              logoUri: null,
            },
        scope: grant.scope,
        resource: grant.resource,
        createdAt: grant.createdAt,
        lastUsedAt: grant.lastUsedAt,
      };
    });
  }

  /** Revoke one of the person's grants (its tokens go with it). Throws
   * `NotFoundError` for an unknown id or someone else's grant. */
  revokeGrant(id: string, userId: string): void {
    const grant = this.repository.getGrant(id);
    if (grant?.userId !== userId) throw new NotFoundError("OAuthGrant", id);
    this.repository.deleteGrant(id);
    log.info({ userId, grantId: id }, "OAuth grant revoked");
  }

  /** Retention: delete expired requests, codes and tokens, grants without a
   * live refresh token, and clients with no grant that nobody has used for
   * 30 days. Call it periodically (hourly). */
  sweep(now: Date = this.now()): SweepCounts {
    const counts = this.repository.sweep(
      now.toISOString(),
      new Date(now.getTime() - CLIENT_IDLE_MS).toISOString(),
    );
    if (Object.values(counts).some((n) => n > 0)) {
      log.info(counts, "OAuth sweep");
    }
    return counts;
  }
}
