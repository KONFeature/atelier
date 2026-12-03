# OAuth sign-in for MCP clients and integrations

Atelier is an OAuth 2.1 authorization server and the resource server on one
origin. Point an MCP client at `https://<host>/mcp`, sign in with GitHub in the
browser, approve the app, and the client holds a token. No API key to copy.
GitHub stays the identity provider behind the console login; a GitHub token is
never handed to an OAuth client.

It follows the MCP authorization spec (2026-07-28): protected resource metadata
(RFC 9728), authorization server metadata (RFC 8414), PKCE `S256` only, resource
indicators (RFC 8707), `iss` on the authorization response (RFC 9207), client ID
metadata documents, and dynamic client registration (RFC 7591) as the
fallback. Not supported: OpenID Connect (no `id_token`, no `openid` scope),
confidential clients and client secrets, custom-scheme redirects such as
`cursor://`.

## Connect an MCP client

Give the client the MCP URL and nothing else:

```bash
claude mcp add --transport http atelier https://atelier.example.com/mcp
```

Claude Code opens the browser. Cursor, VS Code, Claude Desktop and other
clients that take an MCP server URL work the same way: add the URL, start the
sign-in when the client offers it. Codex: declare the server in
`~/.codex/config.toml` (`[mcp_servers.atelier]`, `url =
"https://atelier.example.com/mcp"`), then run `codex mcp login atelier`.

The client reads the 401 of `/mcp`, finds the authorization server, registers
itself, and sends you to the console. If you are not signed in, you sign in
with GitHub first and come back to the same page. The consent page names the
app, where it will send you, and what it gets. **Allow** issues the grant.

For `/mcp/admin` (server admins only) use `https://<host>/mcp/admin`: the token
needs the `full` scope, which the client asks for from that endpoint's
metadata.

Agents that run unattended (CI, shared bots) keep using API keys, ideally a
[service account](service-accounts.md)'s: OAuth grants are a person's, made in
a browser.

## Build an integration

An integration that wants a token for the HTTP API (herdr-style) does the same
dance against the base URL.

1. **Discover.** `GET {base}/.well-known/oauth-protected-resource` names the
   authorization server; `GET {base}/.well-known/oauth-authorization-server`
   lists the endpoints.
2. **Identify the client.** Prefer a
   [client ID metadata document](https://datatracker.ietf.org/doc/draft-ietf-oauth-client-id-metadata-document/):
   host a JSON document at an `https://` URL with a path, and use that URL as
   `client_id`. It must contain `client_id` (equal to the URL) and
   `redirect_uris`, and should contain `client_name` (the host is shown
   otherwise). Atelier fetches it at authorize time (5 s, 5 KB, no
   redirects) and shows the host as the verified domain. Otherwise
   `POST {base}/oauth/register` with a JSON body (`redirect_uris`,
   `client_name`, ...) and use the returned `client_id` (`atlc_...`). The
   registration is a public client: `token_endpoint_auth_method` is always
   `none`, and unknown fields are ignored.
3. **Redirect URI.** `https://...`, or a loopback address (`http://127.0.0.1`,
   `http://[::1]`, `http://localhost`) where the port may differ from the
   registered one. Prefer loopback for apps on a person's machine.
4. **Authorize.** Open `{base}/oauth/authorize` in the browser with
   `response_type=code`, `client_id`, `redirect_uri`, `state`,
   `code_challenge` (PKCE `S256`, required), `code_challenge_method=S256`,
   `scope` and `resource`:
   - the HTTP API: `resource={base}` and `scope=full`;
   - the sandbox MCP only: `resource={base}/mcp` and `scope=mcp`.

   The browser comes back to your `redirect_uri` with `code`, `state` and
   `iss` (check `iss` equals the issuer), or with `error`.
5. **Exchange.** `POST {base}/oauth/token`, form or JSON, with
   `grant_type=authorization_code`, `client_id`, `code`, `code_verifier` and
   the same `redirect_uri` if you sent one. The answer is
   `{access_token, token_type, expires_in, refresh_token, scope}`.
6. **Call.** `Authorization: Bearer <access_token>`. A 401 carries
   `WWW-Authenticate` with the resource metadata URL.
7. **Refresh.** `grant_type=refresh_token`, `client_id`, `refresh_token`. Every
   refresh returns a new refresh token and retires the old one: store the new
   one. Presenting a retired one again revokes the whole grant (two processes
   sharing a credential store may race: a retired token used within 30
   seconds of its rotation, while its successor is unused, only answers
   `invalid_grant`).
8. **Revoke.** `POST {base}/oauth/revoke` with `token` (and `client_id`).
   A refresh token revokes the grant, an access token only itself. Always 200.

Errors are JSON `{error, error_description}` with the RFC codes
(`invalid_request`, `invalid_client`, `invalid_grant`, `invalid_target`,
`invalid_scope`, `unsupported_grant_type`). Responses carrying a code or a token
are `Cache-Control: no-store`. Browsers may call discovery, `/oauth/token`,
`/oauth/register` and `/oauth/revoke` from any origin.

## Endpoints

| Endpoint | Purpose |
|----------|---------|
| `GET /.well-known/oauth-authorization-server` | RFC 8414 metadata (also under `/mcp` and `/mcp/admin`, for clients that insert the path) |
| `GET /.well-known/oauth-protected-resource` | RFC 9728 metadata of the API (`/mcp` and `/mcp/admin` have their own) |
| `GET /oauth/authorize` | Starts a request, redirects the browser to the console's `/connect` page; 120 per hour per address |
| `POST /oauth/token` | Code exchange and refresh |
| `POST /oauth/register` | Dynamic client registration, 20 per hour per address |
| `POST /oauth/revoke` | RFC 7009 revocation |
| `GET /api/oauth/requests/:id`, `POST /api/oauth/requests/:id/decision` | The consent page (console session only) |
| `GET /api/oauth/grants`, `DELETE /api/oauth/grants/:id` | Settings > Connected apps |

The issuer is the dashboard URL (`domain.dashboard`).

## Scopes and resources

| Scope | Gives |
|-------|-------|
| `mcp` | The sandbox MCP, `/mcp` |
| `full` | Everything the person can do: the HTTP API and both MCPs (`/mcp/admin` still needs a server admin) |

| Resource | Covers |
|----------|--------|
| `{base}` | The whole server |
| `{base}/mcp` | The sandbox MCP only |
| `{base}/mcp/admin` | The admin MCP only |

A token used where its resource does not reach is a 401 `invalid_token`. An
`mcp`-scoped token on `/mcp/admin` is a 403 `insufficient_scope` (the client
should ask for `full`); on the HTTP API it is a plain 403. A person who is not
a server admin gets a plain 403 on `/mcp/admin`: asking again won't help.
Unknown scopes (`openid`, `offline_access`...) are ignored. With no known scope
the default follows the resource: `mcp` for `/mcp`, `full` for `/mcp/admin` or
an explicit `{base}`, and `mcp` when `resource` is absent. Refreshing may ask
for less scope, never more.

## Lifetimes

| Token | Lifetime |
|-------|----------|
| Authorization code | 5 minutes, single use |
| Pending consent request | 10 minutes, single use |
| Access token (`ato_...`) | 1 hour |
| Refresh token (`atr_...`) | 90 days, renewed at each use |

A grant lives while it is refreshed. An hourly sweep deletes what has expired,
grants whose refresh token is gone, and clients without a grant that nobody
used for 30 days (metadata document clients too: they are fetched again at the
next authorize).
People see and revoke their grants in **Settings > Connected apps**. Tokens are
random and stored as SHA-256 hashes only.

## Local mode

`ATELIER_SERVER_MODE=local` needs no token on `/mcp` as before, and OAuth
works for clients that want it. The issuer is the URL you used (the console's
proxy forwards the host), over `http://`. RFC 9207 asks for an `https` issuer,
so a strict client such as Codex may refuse the local one. Production is
`https`.

## Security notes

- **Consent.** Only a console session (the `sandbox_token` cookie) can approve
  a grant: the decision endpoint refuses bearer tokens of every kind, requires
  the console's own `Origin`, and takes JSON only. The console is not framable
  (`frame-ancestors 'none'`).
- **Unverified apps.** A dynamically registered client has a name anyone can
  choose. The page says so; it shows a verified domain only for metadata
  document clients. Check the redirect host before allowing.
- **No open redirect.** An unknown client or a redirect URI that does not match
  never gets a redirect: the browser lands on the console's error page.
- **SSRF.** The metadata document fetch resolves the host first and refuses
  loopback, private, link-local, CGNAT, multicast and other special-use
  addresses, follows no redirect and caps size and time. The address is
  checked, then `fetch` resolves again: a DNS rebinding race between the two
  is accepted residual risk.
- **Replay.** A replayed authorization code or a reused refresh token revokes
  the grant it belongs to.
- **Independent of GitHub.** A grant does not depend on the person's GitHub
  token, like an API key. It ends when it is revoked (Connected apps), expires
  unused, or its user is deleted.
- **Registration and authorize abuse.** Registrations (20 an hour) and
  authorization requests (120 an hour, each can cost a metadata document fetch
  and a stored request) are limited per address, in memory (per replica, reset
  by a restart). Over the limit, `/oauth/authorize` sends the browser to the
  console's error page, never to the client. The address is the right-most
  `X-Forwarded-For` entry that is not a special-use address, else `X-Real-IP`,
  else the socket's. In k8s the chain is client, Traefik, nginx, server: the
  right-most public entry is the one the edge proxy saw, entries a client forges
  sit to its left, and the cluster hops after the edge are private. A proxy in
  front must append the address it saw.
