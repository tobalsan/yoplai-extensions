# MCP extension

Connect an Yoplai agent to standard MCP servers declared in its `mcp.json`. Exposed tools are named `mcp__<server>__<tool>` (non-alphanumeric characters become `_`).

The agent's **My connections** tab lists your personal MCP OAuth connections and team availability. Disconnect deletes your credential immediately; the next request uses the team connection or asks you to connect. Provider revocation runs separately and cannot delay local removal.

## MCP Apps

Tool-serving connections always advertise the stable UI extension, `io.modelcontextprotocol/ui`, with `mimeTypes: ["text/html;profile=mcp-app"]`. The account-label client does not advertise it. No extra server configuration is needed. Older platforms ignore the additive fields and continue receiving raw tool results; a UI-aware server may choose its UI variant and must retain meaningful text.

Discovery preserves tool `_meta`. A view uses `_meta.ui.resourceUri`, falling back to deprecated `_meta["ui/resourceUri"]`; only a valid `ui://` URI identifies a view. Visibility is separate: absent `_meta.ui.visibility` means `["model", "app"]`; malformed visibility permits only `"model"`. App-only helpers remain hidden even without a valid view. The full catalog is adapted before model filtering, preserving existing names and collision suffixes. Model tools carry `mcp: { server, tool, ui? }` with configured server and raw upstream tool names. This filters every model path fed by this extension, including deferred tools, tool search, codemode and container inventories. The platform's separate `capabilities.list` discovery requires ALG-544.

The extension's optional host interface mirrors ALG-544 without importing platform types:

```ts
mcpApps.readResource({ agentId, userId?, signal? }, server, uri)
  // Promise<{ contents: { uri, mimeType?, text?, blob?, _meta? }[] }>
mcpApps.callTool({ agentId, userId?, signal? }, server, tool, args)
  // Promise<Record<string, unknown>> — raw CallToolResult
```

Both operations resolve the current agent configuration and use the viewer's personal OAuth grant, or team grant when no personal grant exists. A personal grant requiring reconnect refuses without team fallback. Only enabled servers are reachable; resource requests go to the named server. App calls resolve the raw tool name in that server's current private catalog and require `"app"` visibility, including for tools without a view. There is no public catalog-list operation.

One total deadline covers credentials/refresh, connection, catalog listing, auth recovery and request: 10 seconds for reads, 25 seconds for calls. Abort rejects immediately. No subsequent call or retry starts after abort/deadline; late connections close in the background. Cleanup never delays rejection. Raw resource contents, including CSP metadata, and raw tool results, including `structuredContent`, `_meta` and upstream `isError: true`, pass through unchanged.

Host-side failures reject with `name: "McpAppsError"` and a string `reason`: `unknown_agent`, `unknown_server`, `unknown_tool`, `not_app_visible`, `not_connected`, `needs_reconnect`, `timeout`, `aborted` or `upstream`. Connection refusals include `authorizeUrl` when available. Upstream JSON-RPC failures reject as `upstream`; tool results with `isError: true` resolve normally.

Agent tool calls to a connected OAuth server that cannot be reached (rate limit, network error, timeout, tool no longer listed) return `isError: true` with `reason: "unavailable"` and the sanitized upstream text, without `connected: false` or a connect link; only auth failures return the `not_connected` refusal.

Agent tool calls to an OAuth server share one connection, hence one MCP session, per requester, server and stored access token: the first call connects and lists the server's tools, later and concurrent calls only send `tools/call`. A changed credential (connect, disconnect, refresh, another scope) opens a new connection at the next call. A connection closes after 5 idle minutes, after a failed call (the next call reconnects), and on stop. A call refused by the Streamable HTTP transport because the server no longer knows a reused session (HTTP 404) is resent once on a new connection; an application error carrying code 404 is not. Apart from that and the existing OAuth recovery (a 401 refreshes the token and resends once), failures are not retried. An auth refresh closes the replaced connection only after the calls still running on it end. A call with no usable grant, a grant needing reconnect, or a token within a minute of expiry still uses a single-use connection, which refreshes or refuses as before.

This slice provides MCP facts and operations only. HTML/CSP validation, resource caching, web view hosting, capture/history and relay routes belong to the platform; deploy this extension with or before ALG-544.

## Install

```bash
pnpm install
pnpm build
ln -sfn "$PWD/dist/mcp" ~/.yoplai/extensions/mcp
```

## Enable an agent

MCP is available automatically when the agent workspace contains `mcp.json` or the shared catalog (below) is non-empty; an `enabled` flag is optional. The extension reads each agent's local server entries from that workspace.

## Configure servers

`~/.yoplai/agents/research/mcp.json`:

```json
{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"]
    },
    "docs": {
      "url": "https://mcp.example.com/sse",
      "headers": {
        "Authorization": "Bearer ${DOCS_MCP_TOKEN}"
      }
    }
  }
}
```

Use `command` for stdio servers, or `url` for HTTP/SSE servers. URLs ending in `/sse` use SSE; other HTTP URLs use Streamable HTTP.

Environment variables in `mcp.json` use `${NAME}` syntax. Put agent-specific values in the adjacent `.env` file:

```bash
DOCS_MCP_TOKEN=...
```

The extension also reads process environment, root `env`, and `$YOPLAI_HOME/.env` (agent `.env` takes precedence).

Unavailable or invalid servers are logged and skipped; tools from healthy servers remain available.

For agents with writable sandboxes, place `mcp.json` in the workspace before the container starts so the gateway can mount it read-only. Use `{"mcpServers":{}}` when the agent has no local servers.

## OAuth servers

For an OAuth-protected remote MCP server such as Claap, configure only its URL:

```json
{ "mcpServers": { "claap": { "url": "https://api.claap.io/mcp" } } }
```

In multi-user mode, agent managers can add, enable, disable, edit or remove shared server entries, refresh their icons and manage team OAuth grants. **Just me** on a new server keeps its OAuth grant personal while the server entry is shared. Members can connect or disconnect their own OAuth grant for an existing server.

The agent's extension list at `/agents/<agent-id>/edit` shows every configured MCP server as its own card. **Add custom extension** accepts an HTTP(S) URL and **Just me** or **Whole team**; a detected OAuth server starts authorization immediately, unless **Just me** is chosen and you already have a usable personal connection for that URL from another agent. A server without OAuth is connected directly. Existing stdio and hand-configured HTTP servers also appear as cards with their configuration read-only. **Disconnect** deletes the selected OAuth credential but keeps the server; **Remove** deletes the server from the shared `mcp.json` for everyone, after confirmation in the UI. HTTP servers without a server-provided icon get the website icon of their host, then of its root domain (e.g. `api.claap.io` → `claap.io`); hits are cached in `<YOPLAI_HOME>/mcp/icons.json`. Servers added from the UI get a readable key from their site (`mcp.linear.app` → `linear`, then `linear_2`), and cards show the server-reported name and description (`serverInfo.title`/`description`; sentence-like titles are split at the first colon or dash) once connected, saved as `displayName`/`description` on UI-added `mcp.json` entries. Any server entry, stdio included, may set optional `displayName` and `description` to override the card label (yoplai-only keys; other MCP clients ignore them). A small built-in table labels hosted servers whose serverInfo is generic (`calendarmcp.googleapis.com` → Google Calendar with its icon); `displayName` still wins. Servers without an icon show the official MCP logo. Missing app icons use the generic MCP icon. Tool refusals link back to that agent edit page.

`GET /mcp/servers/personal-status?agent=&url=` returns `{ connected }`: true only when the signed-in user already has a usable personal grant for that URL (shared from another agent), so the UI can skip authorization when adding the server "Just me".

`GET /mcp/servers?agent=&live=0` returns all card metadata immediately, with `state: "disconnected"` and `status: "pending"`, using stored labels, account labels, grant states and cached icons only. It makes no network calls. A requester’s personal grant, team or legacy grant, explicit OAuth configuration, or earlier OAuth detection preserves the OAuth UI even when a server is offline. Shared catalog cards follow the same rules, including disabled entries and their saved server titles.

`GET /mcp/servers?agent=&server=` checks one named server with a single 10-second deadline covering token refresh, connection and tool listing. It makes no OAuth probe or second connection attempt; cached icons and stored account labels avoid extra lookups, and cleanup runs in the background. Network failures and timeouts return `state: "unreachable"`; protocol/configuration failures return `disconnected` with `error`, and authentication failures requiring a new grant return `needs_reconnect`. Missing OAuth grants remain disconnected. Status and tool callers share one refresh per grant, using the newest stored refresh token. Caller cancellation or timeout stops waiting while the refresh continues (up to its own 30-second deadline); issued tokens are saved unless the grant changed meanwhile. Transient status refresh failures leave stored grants unchanged. A 401 against a replaced access token returns the newer token without refreshing. An `invalid_grant` within 15 minutes of `issuedAt` leaves the grant connected; older grants and grants without `issuedAt` require reconnect on that refusal. Revocation detection is demand-driven. Each token request emits one structured info log with HTTP status, OAuth error code, save/drop outcome and 8-character SHA-256 refresh-token fingerprints, never token values. A successful connection with no tools is connected. Unreachable results are not cached, so Retry makes a fresh attempt.

Both modes filter on `server` before building cards; unknown names return an empty `servers` list with the usual permissions envelope. `server=&live=0` returns one fast card. Omitting both options keeps the full live list behavior; runtime tool connections and add-server OAuth discovery keep their existing policies.

Settings connections pass `returnTo` to `GET /mcp/oauth/authorize`, or in the JSON body of `POST /mcp/servers`. Only same-site paths without control characters or backslashes are accepted. Scope selection preserves the path. After OAuth, the callback redirects there with `oauth=connected|error`, `oauth_scope=personal|team`, and `oauth_error` on failure, preserving existing query values and fragments. Missing, expired, or unknown flows and callers without a safe return path retain the popup result page; chat and Slack links keep that behavior.

Each card opens a config page. OAuth servers offer the usual Just me / Whole team connect, reconnect and disconnect. Other HTTP servers offer a JSON editor for their entry in `mcp.json`, backed by `GET/POST /mcp/servers/config?agent=&server=`: it is team-wide, requires the same authentication as the other server routes, validates the HTTP schema (`url` must be http/https without credentials; `command`/`args`/`env` are rejected), keeps other servers and unknown file fields, resets MCP managers and records `mcp.server.update`. Header values, `env` values and `oauth.clientSecret` are returned as `••••••••`; a submitted mask keeps the stored value. stdio servers are shown read-only because editing them would allow command execution.

The extension discovers OAuth servers, dynamically registers clients, and stores connections in the host's shared encrypted credential store (`ctx.credentials`). Tool execution resolves the authenticated requester's personal connection first, then the team connection; unattended runs use team only. Personal connections follow the user across agents for the same server URL (plus static `oauth.clientId`, regardless of the `mcp.json` key), so connecting once covers every agent that configures that server; team connections remain per agent. A personal connection needing reconnect never falls back to another account. Existing per-agent OAuth files migrate as team connections after encrypted persistence succeeds; files remain readable until encryption is configured. New authorizations require the host credential store. Status and disconnect target the selected scope, and refresh/reconnect are isolated per credential. An agent member with access may select either scope.

**Connected as.** After connecting, the extension makes a best-effort, 5-second-bounded lookup of the account behind each connection, stores it as `account` on the credential (never the token), and shows "Connected as <account>" on the server page (`personalAccount`/`teamAccount` in `GET /mcp/servers`, `account` in `GET /mcp/oauth/status`). Order: `id_token` claims (`email`, else `name`/`preferred_username`); an `email` claim in a JWT access token; the authorization server's OIDC `userinfo_endpoint`; a built-in table by MCP host (`mcp.pipedrive.ai` → REST `api.pipedrive.com/api/v1/users/me`, `mcp.notion.com` → tool `notion-get-users {user_id:"self"}`, `mcp.linear.app` → tool `get_user {query:"me"}`); then, for any server, a read-only whoami-style tool (`whoami`, `me`, `get_current_user`, `userinfo`, `viewer`, …) that takes no required arguments. Failures just leave the label out. Connections made before this feature are looked up once per process when status is read.

Servers that answer an unauthenticated `initialize` with 200 are still treated as OAuth when their RFC 9728 protected-resource metadata (`/.well-known/oauth-protected-resource<path>`, then the root) lists `authorization_servers`. The client is chosen in this order: static per-server `oauth.clientId` in `mcp.json` (`clientSecret` and `${ENV}` refs allowed); otherwise a Client ID Metadata Document (CIMD) when the authorization server advertises `client_id_metadata_document_supported: true` and the gateway has a public HTTPS origin; otherwise dynamic client registration (DCR) when offered. Without any of these, connecting fails with the existing error asking for `oauth.clientId` and `oauth.clientSecret` on that server. Existing DCR connections keep their registered client. The host `yoplai.json` `oauth.providers` entries are not used. All clients request the server's `scopes_supported` unless `oauth.scopes` is set. Dynamic registration registers the same scopes. Pre-registered clients also send `access_type=offline` and `prompt=consent` for refresh tokens. Example: Slack does not support dynamic registration, so configure it in `mcp.json` and register `${BASE_URL}/api/mcp/oauth/callback` as a redirect URI on the Slack app:

```json
{ "url": "https://mcp.slack.com/mcp", "oauth": { "clientId": "${SLACK_MCP_CLIENT_ID}", "clientSecret": "${SLACK_MCP_CLIENT_SECRET}" } }
```

### OAuth app from the UI

Admins, superadmins and single users can set up a server without dynamic client registration in the UI instead of editing `mcp.json`:

- `POST /mcp/servers` for such a server answers `422 { error: "oauth_client_required", message, name, redirectUri, displayName?, iconUrl? }` and writes nothing. `iconUrl` is the site icon, looked up on the spot when not cached (bounded to 5 seconds overall, so a first add of a new host still shows its icon). The caller shows `redirectUri` (register it on the provider's app) and asks for the app's client ID and optional secret.
- The same POST with `oauth: { clientId, clientSecret? }` starts the sign-in with that app and writes nothing yet. After the code exchange succeeds, the callback saves `{ url, yoplaiManaged: true, oauth: { clientId, clientSecret: "${MCP_<SERVER>_CLIENT_SECRET}" } }` in the agent's `mcp.json` (the name is already free, or the flow fails). A failed, abandoned or cancelled sign-in leaves `mcp.json` and `.env` untouched.
- The client secret is stored only in the agent's `.env`, written through the host `updateAgentEnv` hook (it also signals the env change, so the agent's Durable sandbox containers restart). `<SERVER>` is the server key upper-cased with runs of non-alphanumerics as `_`; if another entry already refers to that name, `_2`, `_3`... go before `_CLIENT_SECRET`. Existing literal secrets in `mcp.json` stay as they are; the next replace moves them to `.env`. On a gateway without the hook, a secret is refused (400); a client without a secret still works.
- `GET /mcp/servers/config` returns `oauthRedirectUri` for HTTP servers. `POST /mcp/servers/config` keeps the stored secret for the mask, writes any other submitted secret to `.env` (even a `${NAME}` look-alike), and removes the var when the secret is dropped. Removing a server removes its own `MCP_..._CLIENT_SECRET` var when no other entry refers to it; any other ref is never deleted.
- `GET /mcp/oauth/status` adds `failedAttempts: [{ url, kind, at }]` for the scope asked: the last failed sign-in per server URL, `kind` one of `client` (invalid client or secret), `redirect` (redirect URL refused) or `other`. It is kept in memory, cleared by a new attempt or a success, and holds no provider text or secret.

Migration: installs that used `oauth.providers.google` or `oauth.providers.hubspot` for an MCP server must add an `oauth` block to that server in `mcp.json`. Users connect again once.

Set `BASE_URL` to the public gateway origin so the OAuth provider can return to the gateway. Top-level `env` in `yoplai.json` is sufficient; do not include an `/api` suffix:

```json
{
  "env": {
    "BASE_URL": "https://yoplai.example.com"
  }
}
```

The callback becomes `${BASE_URL}/api/mcp/oauth/callback`. Without this variable, the extension falls back to `server.baseUrl` from `yoplai.json`, then to `http://localhost:4000`. Restart the gateway after changing it.

CIMD needs a non-loopback HTTPS `BASE_URL`. By default (`YOPLAI_MCP_OAUTH_CIMD=auto`), the gateway uses public DNS to check whether the callback hostname has a public address (or checks an IP literal directly); private or inconclusive results leave DCR in use when offered. Set `YOPLAI_MCP_OAUTH_CIMD=off` to disable CIMD, or `on` to skip the reachability check while still requiring eligible HTTPS and provider support.

The public `GET /api/mcp/oauth/client-metadata.json` route needs no login or `agent` parameter, including in multi-user mode. It contains only public client metadata: the document URL as `client_id`, the name "Yoplai MCP", the callback URI, grant/response types and authentication method `none`. The document URL is used as the client ID without a registration request; token exchange and refresh use that public client ID without a secret. Reconnect selects the current document URL and server capabilities again. HTTP and loopback origins (`localhost`, `*.localhost`, `127.0.0.0/8`, `::1`, including HTTPS) return 404 for the document, and a localhost gateway keeps DCR.

Use a public (non-localhost) origin whenever possible: some providers sit behind a WAF that rejects `localhost` / `127.0.0.1` redirect URIs outright (TradingView's CloudFront returns a 403 on the sign-in page), so the default only works for providers that tolerate loopback callbacks.

Claap can instead use a workspace API key, which remains the unchanged static-header path:

```json
{ "mcpServers": { "claap": { "url": "https://api.claap.io/mcp", "headers": { "Authorization": "Bearer ${CLAAP_API_KEY}" } } } }
```

## Shared server catalog

Superadmins manage a host-wide catalog in `<YOPLAI_HOME>/mcp.json` (same `{ "mcpServers": {...} }` shape, HTTP servers only) from the admin **MCP servers** tab: `GET/POST /mcp/catalog`, `POST /mcp/catalog/update?server=` (displayName/description) and `POST /mcp/catalog/remove?server=`. Plain admins get 403; `command`/`args`/`env` are rejected; keys are derived from the URL like UI-added servers (`linear`, `linear_2`). Audit uses `mcp.server.add|update|remove`. Removing a server stops it on every agent; stale keys in agent files are ignored. There is no OAuth connection from the admin page.

Every agent lists catalog servers on its extensions page, even without its own `mcp.json`, as cards with `shared: true` and `enabled`. They are **off by default**: no connection is started and no tools are exposed until a member enables one (`POST /mcp/servers/shared?agent=&server=` with `{ "enabled": true|false }`), which records the key in the yoplai-only `"sharedServers": ["linear"]` field of the agent's `mcp.json` (created if missing; other fields are preserved; audit `mcp.server.enable|disable`). Enabled servers behave like local ones, including Just me / Whole team OAuth; team grants stay per agent and server key. A local entry with the same key or the same URL wins and hides the catalog entry for that agent, so existing grants are untouched. Agent cards offer Enable/Disable (not Remove) for shared servers.

## Server icons

Cards and catalog rows use this order: known server icon, saved or live server-reported icon, website favicon, then the client placeholder. Icons are returned as data URIs. A live check saves a usable reported icon as `serverIcon` in managed agent entries or the shared catalog. Capture and refresh preserve hand-edited agent entries. Fast `live=0` reads and named `?server=` status checks use saved inline icons without downloading icons, including after restart. Live checks and refreshes migrate older icon URLs to data URIs when available.

`serverIcon` is internal metadata, hidden from the JSON editor and preserved on save. Reported HTTP(S) icon addresses are limited to 2048 characters. Embedded PNG, JPEG, GIF, WebP and ICO must be base64. SVG may be base64 or percent-encoded, with script, foreign-object, event-handler and JavaScript-URL content rejected. The full data URI is limited to 64 KiB of UTF-8. Consumers must render icons through `<img>` only.

`POST /mcp/servers/icon/refresh?agent=&server=` refreshes an existing local HTTP server with the requester's effective credentials. `POST /mcp/catalog/icon/refresh?server=` is superadmin-only and tries an unauthenticated connection because catalog entries hold no credentials. Both bypass favicon hits and memoized misses, preserve an old favicon on failure, audit `mcp.server.update` on field `icon`, and return `{ status: "updated" | "unchanged" | "not_connected", server }`. User OAuth servers without a usable connection return `not_connected` without refreshing; a sign-in-only catalog server still refreshes its website favicon and captures its own icon when an agent later connects.

Agent managers can use **Refresh icon** on local HTTP server details. Superadmins can refresh icons in the catalog.

## Label overrides

`displayName` and `description` set manually always win over server-reported `serverInfo` and the built-in host table, and automatic label saving never overwrites them. Superadmins can set or clear them for any local server (including OAuth and stdio; labels only) from a collapsed "Edit MCP details" section on the server page, backed by `POST /mcp/servers/label?agent=&server=` and `{ displayName?, description? }` (trimmed, capped at 100/500 characters; empty removes the field so the server-reported label is used again; audit `mcp.server.update`). Catalog servers are labeled on the admin page and shared cards use those labels.

## Personal connections from Slack

On hosts exposing `ctx.credentialConnect`, missing or unusable MCP credentials return the requester’s single connect link. The host verifies Slack ownership and pairs if needed before invoking MCP authorization; the grant is always **Just me**. MCP uses the trusted `mcpServers` configuration key (`server.name`) as the hook’s `targetId`, binds it and the personal owner to expiring CSRF/PKCE state, and confirms the original thread only after storing the grant. Provider denial, exchange failure, invalid/expired state, and replay never confirm. Existing team connections and hosts without the hook keep their normal behavior.

This uses the context hook introduced by platform ALG-458 (PR #129, commit `2c56a866`); it does not import or bundle `@yoplai/shared`. Live Slack and Claap consent must be verified in a real workspace after deployment.

## Cancellation

MCP tool calls forward the gateway's cancellation signal to the MCP client, including OAuth refresh retries. Cancellation is cooperative: a timeout does not prove that a remote side effect did not happen.
