# Changelog

## [Unreleased]

### Fixed

- Keep Durable Grok sessions from refreshing prematurely by sizing them from the last model call (ALG-966).
- Show Slack's built-in icon on MCP server details before the icon cache is populated (ALG-948).
- Enable `yoplai subagents start --report-back` in Durable Main and private threads on all six local CLI runtimes when the gateway provides conversation context. Turns outside those threads can clear inherited context.
- Show the signed-out message when Grok rejects an expired login with 401, not "Grok failed: Internal error" (ALG-931).

### Added

- Forward inline images on normal Durable turns in Codex, OpenCode, Antigravity, Grok, Pi CLI, and Claude Code (ALG-960).
- Steer active Durable turns with text and images on Codex, OpenCode, and Pi CLI (ALG-956).
- MCP: a server without dynamic client registration (Slack, HubSpot, Google) can be added with an OAuth app from the UI. `POST /mcp/servers` answers 422 `oauth_client_required` with the redirect URL, then accepts `oauth: { clientId, clientSecret? }` and saves the entry only after a good sign-in. The client secret goes to the agent `.env` through the host `updateAgentEnv` hook (`mcp.json` keeps `${MCP_<SERVER>_CLIENT_SECRET}`); `GET /mcp/oauth/status` reports `failedAttempts`, and `GET /mcp/servers/config` returns `oauthRedirectUri` (ALG-948).
- The Claude Code model list comes from the installed CLI, so new models such as Fable appear without a release, with full names such as "Claude Sonnet 5.5" (ALG-949).
- The six local CLI runtimes report the last model call's token usage on the `meta` history event, so the gateway can size CLI sessions without the `chars / 4` estimate (ALG-945).
- Antigravity reports its quota per model group through a new optional `quota()` runtime hook, so the nav rail can show Antigravity rings (ALG-936).
- Add the OpenAI icon to the Codex catalog entry (ALG-927).
- Add the Grok icon to the Grok catalog entry (ALG-927).
- Add the OpenCode icon to the OpenCode catalog entry (ALG-927).
- Add the Pi icon to the Pi CLI catalog entry (ALG-927).
- Add the Claude icon to the Claude Code catalog entry (ALG-927).
- Add the Antigravity icon to the Antigravity catalog entry (ALG-927).
- Run Yoplai agents on the local Antigravity CLI with `sdk: antigravity`, streaming, and session continuity across gateway restarts (ALG-801).
- Run a Yoplai agent on the local OpenCode CLI with `sdk: opencode`, free models, streaming, and session continuity (ALG-715).
- Run a Yoplai agent on the local Grok CLI with `sdk: grok`, streaming, and session continuity (ALG-800).
- Run a Yoplai agent on the local Codex CLI with `sdk: codex`, live streaming, and session continuity across gateway restarts (ALG-714).
- Claude Code agents can use Yoplai tools and share files in legacy web chat on gateways with the runtime MCP bridge (ALG-713).
- Run a Yoplai agent on the local Pi CLI with `sdk: pi-cli`, CLI-owned login refresh, live streaming, and session continuity (ALG-918).
- Run a Yoplai agent on the local Claude Code CLI with `sdk: claude-code`, live streaming, and session continuity across gateway restarts (ALG-712).

### Changed

- Claude Code reports its resolved binary path and treats blank path overrides as absent (ALG-924).
- MCP cards and the catalog use inline server icons, with cached reads available after restart.
- Shared MCP server settings and team OAuth grants require agent management. The MCP extension loads the agent workspace's `mcp.json` and ignores legacy `configPath` and `agentDir` settings (ALG-741).

### Fixed

- Pi CLI agents run the model chosen in the model picker instead of failing with `Model "pi-cli/…" not found`. The picker labels each Pi model with its provider, and a failed first turn no longer shows Pi's new-session warning (ALG-918).
- Grok agents use the saved `grok login` when `XAI_API_KEY` is also set, instead of failing every turn with "Grok failed: Internal error". Grok errors now show the cause that Grok reports (ALG-800).
- Preserve Unicode line separators inside local CLI JSON records, including Claude Code replies (ALG-918).
- Show streamed Claude Code subagent output once and preserve the main reply when it arrives without deltas (ALG-712).
- Continue web interviews in the originating Durable Main or private thread on supported gateways (ALG-895).
- Interview drafts, submissions, and question assistance use the loaded page path, so they work inside a linked-gateway chat frame (ALG-844).
- MCP tool discovery reads every catalog page, making tools beyond the first page available to agents (ALG-819).

- MCP OAuth refresh timeouts and network errors log warnings and leave connections available for the next attempt. Refused grants still log errors and can require reconnecting (ALG-740).
- Exa search tools return page text again, `exa_search` live crawling uses the current `contents` options, and `exa_code` sends `tokensNum`, so it no longer fails with HTTP 400.
- An older release does not replace the latest catalog.
- Gmail reads, including the per-call account check, retry once after HTTP 500, 502, 503 or 504 to absorb brief Google outages (ALG-710).
- MCP OAuth refreshes share one request across status checks and tool loads, save rotated tokens after caller cancellation or timeout, and skip refreshing a token already replaced after a 401. Recent `invalid_grant` refusals keep the grant connected for a 15-minute issue window; structured refresh logs use token fingerprints only (ALG-692).

- MCP tool calls to an OAuth server reuse one connection per requester and credential instead of opening a new MCP session (`initialize`, `tools/list`, then the call) for every call, so a loop of N calls opens one session instead of N. A changed credential still applies from the next call; idle connections close after 5 minutes and failed ones at once; a call to a session the server already dropped (HTTP 404) is resent once.
- Google Analytics, Search Console and Calendar requests run until the tool deadline (the agent's `timeout`, else 300 s) instead of a fixed 30 s (Analytics) or 15 s (Search Console, Calendar), so a retry with a longer `timeout` can outlast a slow Google answer; cancelling the run aborts them. A deadline hit is now the gateway's own tool timeout (warn, 504) instead of an extension error. Without a tool deadline, the old 30 s / 15 s limits stay. Google's own HTTP errors are unchanged (ALG-601).
- Google Drive `download_file` and `read_file` wait for file bytes (export and `alt=media`, including the PPTX body) until the tool deadline (the agent's `timeout`, else 300 s) instead of a fixed 30 s, so a slow Google export can finish; cancelling the run aborts it. `read_file` now follows the tool deadline and run cancel. Without a tool deadline, file bytes stop at 300 s. Metadata and every other Google request keep 30 s (ALG-696).
- MCP OAuth token refresh sends the RFC 8707 `resource` (the MCP server URL), as the code exchange already did, so servers that bind grants to it (e.g. Remote) can accept the refresh. A refused refresh now logs `HTTP <status>: <body>` instead of `[object Response]` (ALG-689, ALG-681).
- Pipedrive input mistakes (e.g. an unknown deal field name in `list_deals`) now carry `code: "invalid_input"` and status 400, so the gateway logs them at warn and answers HTTP 400 instead of error/500. Pipedrive's own 400/409/422 keep their status; 5xx, timeouts and network errors are unchanged (ALG-659).
- Gmail `search_threads` and `list_drafts` read at most 5 threads or drafts at once instead of all of them in parallel, and Gmail reads retry once after a network `fetch failed`, so one dropped connection no longer fails the whole search. Output and order are unchanged; writes are not retried (ALG-640).
- MCP OAuth connect/disconnect and server config changes no longer cut tool calls already running for other users with `Connection closed` / `Not connected`. New OAuth calls use the new credentials at once, later tool loads pick up the new credentials and config, and replaced connections close after 15 minutes (ALG-617).
- Google Drive `sheets_inspect` reads tab header rows with a few sequential Sheets `values:batchGet` requests (up to 50 tabs each) instead of one parallel read per tab, so large workbooks no longer exhaust the Sheets read quota. Output is unchanged (ALG-637).
- Google Drive grants that had `allowWrite` on before full Drive access keep reading Drive, Sheets and Slides. Only write tools refuse with `insufficient_scope` until the user reconnects Google once. Needs a platform with OAuth `minimumScopes` support; older platforms keep refusing every tool (ALG-632).
- Google Drive saves over 5 MB no longer fail with `invalid content-length header`; the resumable upload lets `fetch` set `Content-Length` instead of duplicating it (ALG-634).
- MCP tool calls to a connected OAuth server that is rate-limited or unreachable return a transient `reason: "unavailable"` error with the upstream text instead of `not_connected`, so scheduled jobs are no longer failed with "Reconnect mcp credentials" (ALG-633).
- Drive, Notion and Confluence PDF reading uses the gateway's PDF.js version; builds reject incompatible or unknown gateway versions (ALG-620).
- Gmail `get_thread` MINIMAL and `search_threads` results include attachment metadata without requiring full message bodies (ALG-605).
- Gmail attachment downloads use stable MIME part IDs (or unique filename/size pairs) to find metadata when Gmail changes attachment IDs between reads (ALG-605).
- MCP dynamic client registration sends the requested scopes. Servers such as Scheduled gave a client with no scope an empty set, and the connect failed with `invalid_scope` (ALG-603).
- MCP clients reuse output-schema validators across connections and release caller abort listeners after requests, preventing per-call memory growth while preserving validation and cancellation (ALG-573).

### Changed

- Google Drive `allowWrite` now requests the full Drive scope instead of `drive.file`, so write tools can replace any file the user can edit, in place. Users with `allowWrite` on must reconnect Google once (ALG-621).
- Pennylane is now read-only by default: `create_customer`, `create_invoice_draft`, `update_invoice_draft`, `create_quote`, and `update_quote` are exposed only with `allowWrite: true`. Agents that write to Pennylane must set it.
- MCP servers no longer read the host `oauth.providers` config. Set `oauth.clientId` (and `oauth.clientSecret` if the provider requires one) on the server in `mcp.json`, or use dynamic client registration. Installs that used `oauth.providers.google` or `hubspot` for an MCP server must add an `oauth` block to it, and users connect again once.

### Added

- The release workflow publishes a catalog and one standalone archive for each extension after the tests pass.

- Interview forms batch an agent's questions across chat and messaging surfaces, with drafts, inline assistance, owner-only access and durable same-session continuation (ALG-708).

- MCP OAuth supports Client ID Metadata Documents (CIMD) between static clients and dynamic registration, with a public `/api/mcp/oauth/client-metadata.json` route on HTTPS gateways. Localhost gateways keep dynamic registration.

- Gmail attachment metadata and conversation-folder downloads, draft attachments with preservation on update, and email/draft sending behind the off-by-default `allowSend` checkbox. Drafts and sends use media uploads with a 25 MB attachment total and 36,700,160-byte MIME limit (ALG-605).

- Standalone Lusha V3 fallback enrichment for work emails, opt-in phones, and companies, with billed credit reporting and free account usage/pricing and validation (ALG-591).

- People Enrich retries a cascade step up to 2 more times when its provider times out (`deadline_exceeded`) without charging credits, and adds a free `credit_usage` tool showing remaining credits and the billing period.

- Read-only Google Analytics 4 property discovery, reports and page comparisons with channel and identifiable AI referrals via personal or team Google OAuth (ALG-571).

- MCP server icons persist across restarts and fast lists, support bounded image data URIs, and can be refreshed for user servers or the shared catalog; refresh reports `updated` only once the icon is saved, and `save_failed` (keeping the old icon) when the write fails (ALG-570).

- Pipedrive `list_deals` returns `add_time` and `update_time` and supports inclusive `added_from` / `added_to` creation-date filters (ALG-565).

- Read-only Google Search Console tools for property discovery, exact period comparisons, search analytics, URL inspection and sitemap health via personal or team Google OAuth (ALG-564).

- Zendesk `upload_article_attachment` uploads conversation-folder PNG, JPEG, WebP and GIF images up to 5 MB and returns an HTML snippet for article bodies (ALG-556).

- Zendesk Help Center section/article discovery, draft creation, revisions, labels, explicit publishing, and draft-only archiving (ALG-554). Existing OAuth connections must reconnect to grant the Help Center scopes; API-key connections are unchanged.

- MCP Apps capability advertisement, preserved UI metadata and raw tool identity, app-only model filtering, and viewer-scoped `mcpApps` resource reads/tool calls with visibility checks, cancellation and total deadlines (ALG-543).

- MCP server instructions from the initialize handshake reach the agent as `namespace.instructions` (capped at 4000 characters).

- Google Drive native Slides authoring, guarded edits and PNG previews, local image import, PPTX text extraction, Office-to-native conversion and PDF export (ALG-517).

- Output schemas for high-traffic Pipedrive, Zendesk, People Enrich, Google Drive and all MCP tools, so codemode scripts can read structured results. Connection/reconnection refusals carry `isError: true` (ALG-507).

- MCP tool records include server namespace metadata with labels from local or enabled shared configuration and server info (ALG-509).

- Google Drive original-file download and conversation-confined save tools preserve binary formats and round-trip native Docs/Sheets/Slides through Office files; optional writes retain `drive.file` scope (ALG-502).

- Pipedrive confirmed write tools behind an opt-in `allowWrite` toggle (default off, agent overrides root): create/update leads, deals, persons, organizations, activities and lead labels, create notes, and convert leads to deals. Writes require `requested_by` attribution, hard `confirmed: true` for record changes, code-enforced search-before-create, `expected_before` stale-edit protection, agent markers and automatic trace notes with partial-success reporting. Adds `search_persons`, `search_organizations`, `list_contact_fields`, `get_activity`, `list_activity_types`, and `output_type: "full"` on `get_person`/`get_organization`. See `src/pipedrive/README.md`.

- Google Calendar extension with nine MCP-compatible tools for events, invitations, and availability using host-managed Google OAuth (ALG-473).

- MCP servers now appear as individual extension cards, and agent members can add HTTP(S) servers from the extension list with immediate OAuth authorization or direct no-auth connection (ALG-469).

- MCP OAuth connections and removals record redacted settings audit events when the host supports auditing (ALG-470).

### Changed

- MCP cards support a network-free `live=0` list and individual 10-second status checks with retryable unreachable states, while personal OAuth grants and transient refresh failures retain the correct connection UI (ALG-529).

- MCP OAuth accepts same-site return paths for full-page settings connections, and server cards can be loaded individually without checking other servers (ALG-528).

- Agent MCP cards use shared catalog labels and descriptions as fallbacks for selected same-key local servers. Explicit local metadata remains in control.

- Extension prompt addenda omit generated and redundant literal tool catalogs while retaining usage guidance (ALG-509).

- `GET /mcp/servers/personal-status?agent=&url=` reports whether the user already has a usable shared personal grant for a server URL, so adding it "Just me" needs no OAuth popup.
- Personal MCP OAuth connections are shared across agents that configure the same server URL; team connections stay per agent.
- Servers added from the UI get a readable key from their site (`mcp.linear.app` → `linear`, then `linear_2`), and cards show the server-reported name and description (`serverInfo.title`/`description`; sentence-like titles are split at the first colon or dash) once connected, saved as `displayName`/`description` on UI-added `mcp.json` entries. Any server entry, stdio included, may set optional `displayName` and `description` to override the card label (yoplai-only keys; other MCP clients ignore them). Servers without an icon show the official MCP logo.
- MCP routes `GET/POST /mcp/servers/config?agent=&server=` read and edit one HTTP server's `mcp.json` entry (secrets masked, stdio read-only, audited as `mcp.server.update`) (ALG-469).

- HTTP MCP servers without a server-provided icon use their host's website icon, falling back to the root domain; found icons are cached in `<data dir>/mcp/icons.json` (ALG-469).

- MCP loads automatically when an agent has `mcp.json`; server cards show live connection state and app icons when available, while disconnect and removal remain separate actions (ALG-469).

- Google Drive now supports an optional `allowWrite` toggle for creating/editing files and Google Sheets, with mode-specific OAuth scopes and reconnect guidance (ALG-467). The toggle is labeled **Enable creating and writing files**; extensions can set config field labels via `configFieldTitles`.

- Gmail and Google Drive descriptions, agent instructions, and not-connected messages now say connections can be personal (**Just me**) or shared (**Whole team**) instead of "per-agent OAuth"; the READMEs describe the personal-then-team fallback and the current connect flow.

### Fixed

- Pipedrive deal filters accept `all` and legacy `all_not_deleted`, validate endpoint-specific statuses and sort fields, and support page-local `won_time` sorting; Drive saves accept nested Linux conversation paths safely, report missing paths as 400, and resume interrupted large uploads with actionable 502 errors (ALG-551).

- MCP unavailable logs include requester context and cause-based severity, suppress repeated known states for one hour, and report shared OAuth refresh failures once (ALG-521).

- MCP OAuth recovery detects empty-body HTTP 401 errors, preserving tools after token expiry (ALG-513).

- Disconnected MCP stub names use the same canonical server sanitizer as connected tools, correcting unusual keys such as `--a__b--` and all-punctuation keys without changing normal names or collision suffixes (ALG-509).

- MCP tool calls forward gateway cancellation signals, including OAuth refresh retries (ALG-488).

- MCP disconnect removes the selected credential immediately; provider revocation runs in the background so outages cannot block team fallback (ALG-460).

- MCP OAuth refusals in Slack offer one personal connect link, reusing host pairing and confirming the originating thread after authorization.

- MCP **Whole team** connections can only be connected or disconnected by admins in multi-user mode; status reports `canConfigureTeam` so the UI can hide the option.
- Google OAuth tool extensions (Gmail, Google Drive) now resolve the requesting user's personal "Just me" connection before the team one, instead of always reporting not connected.
- MCP OAuth transports now force-refresh and reconnect after a 401, so cached agents keep their MCP tools through token expiry.
- Concurrent MCP OAuth token requests now share one refresh, preserving rotated refresh tokens and avoiding duplicate provider calls.
- Zendesk configuration now rejects invalid subdomains that could redirect API credentials to another host.
- Pipedrive concurrent field-registry cache misses now share one rebuild, preventing duplicate API fetches and cache-write races.
- Pipedrive configuration now rejects invalid domains that could redirect API tokens to another host.
- Pennylane creation requests are no longer automatically replayed after ambiguous server failures, preventing duplicate invoices or quotes; callers can reconcile by `external_reference` before retrying.
- MCP OAuth routes now honor merged root/agent `configPath` settings, and clients that fail tool discovery are closed.
- Jira configuration now rejects invalid subdomains that could redirect API credentials, structured searches enforce the configured project allowlist, and user search pagination is forwarded.
- Hiveage configuration now rejects invalid subdomains that could redirect API credentials to another host.
- Google Sheets requests now honor the configured timeout, and spreadsheet listings can consume their returned pagination token.
- Firecrawl crawl creation now rejects malformed successful responses that omit the job id instead of returning an unusable monitoring instruction.
- Exa research task creation now rejects malformed successful responses that omit the task id instead of returning an unusable polling instruction.
- Scoped Confluence page listings now reject a numeric space id outside the configured space.
- HTTP client errors now retain truncated upstream response bodies with status and endpoint details for actionable diagnostics.

### Added

- MCP OAuth connections support personal or team credentials in the host encrypted store, with requester-specific resolution and legacy team migration (ALG-455).

- Pipedrive Leads inbox read support: `list_leads` (lean projection, `archived_status`/`owner_id`/`person_id`/`organization_id`/`filter_id`/`sort` filters), `get_lead` (full detail with custom fields normalized through the same deal-field schema/registry as `get_deal`), `search_leads`, `list_lead_labels`, `list_lead_sources`, `list_lead_notes`, and `list_lead_activities` (v2 API). A lead's `person_id`/`organization_id` resolve via the existing `get_person`/`get_organization`.

- Pennylane `create_customer` tool for company and individual customers (ALG-421).

- MCP OAuth connection routes and per-agent token persistence (ALG-392).

- `gmail` extension with Gmail MCP parity for drafts, threads, labels, and Gmail query search via host-managed Google OAuth.

- `googleDrive` read tools (ALG-358): adds `list_files` (optional name-substring filter + `pageSize`/`pageToken` pagination), `search_files` (Drive `q` query syntax), and `read_file` (downloads a file and extracts text — Google Docs/Sheets/Slides are exported to text/CSV, PDF and DOCX are text-extracted) alongside the existing `validate`. All tools consume the injected fresh OAuth token and return the documented not-connected signal (never a raw 401) when no valid connection exists. Read-only only — no write scopes, no mutating tools.

- `googleDrive` extension (ALG-357 tracer bullet): declares an `oauth` requirement for Google (Drive read-only + userinfo.email) and exposes a single `validate` tool that returns connected + the Google account when the host injects a fresh access token, or the documented not-connected signal otherwise. `defineToolExtension` now supports the `oauth: { provider, scopes }` requirement and injects the host-resolved token into `createTools` config.

- Pennylane quote-write path: `create_quote` (creates a `pending` quote — the draft-equivalent, since Pennylane quotes have no draft state — and accepts `external_reference` for correlation/dedup) and `update_quote` (re-reads the target and routes it through the existing `DraftGuard`, refusing to edit any non-`pending` quote; `invoice_lines` uses the `{ create, update, delete }` diff object). No quote finalize/accept/send/status tool is exposed.
- Pennylane draft-write path: `DraftGuard` deep module (pure, synchronous gate that permits mutation only of `draft: true` invoices and `pending` quotes, refusing finalized invoices and accepted/sent quotes; boundary loosens via a constructor parameter), plus `create_invoice_draft` (always creates with `draft: true`, accepts `external_reference` for correlation/dedup) and `update_invoice_draft` (re-reads the target and routes it through `DraftGuard`, refusing to edit a finalized invoice). No finalize or send tool is exposed.
- Pennylane read surface: `get_invoice`, `list_quotes` / `search_quotes` / `get_quote`, `list_customers` / `search_customers` / `get_customer`, `list_products` / `search_products` / `get_product`, and `list_vat_rates`. Quotes are matched on `external_reference` client-side (filtered by `customer_id` server-side); customers are fetchable by id or `external_reference`. Zod schemas added for quote, customer, product, line items, and the VAT rate enum reference.
