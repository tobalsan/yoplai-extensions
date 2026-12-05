# Yoplai Tool Extensions

Self-contained agent tool packages for external APIs, used with [Yoplai](https://github.com/algodyn/yoplai).

## OAuth providers

Extensions that use OAuth ship their provider descriptor via `oauthProviders` (see `OAuthProviderDescriptor` in `src/tool-extension.ts`); the host registers it at load. The flow, client secrets (`oauth.providers.<id>`) and token store stay in the host.

Descriptors may set `tokenRequestFormat: "json"` for providers (e.g. Notion) whose token, refresh and revoke endpoints accept JSON only; default is form-encoded.

## Extension catalog

The source directory names the manual build directory in `dist/`. The extension ID names the release bundle and the key under `extensions` in Yoplai configuration.

| Source directory | Extension ID | Purpose | Required setup |
| --- | --- | --- | --- |
| [`claude-code`](src/claude-code/README.md) | `claude-code` | Run an agent on the Claude Code CLI | Claude Code installed and signed in on a single-user gateway |
| [`codex`](src/codex/README.md) | `codex` | Run an agent on the Codex CLI | Codex installed and signed in on a single-user gateway |
| [`antigravity`](src/antigravity/README.md) | `antigravity` | Run an agent on the Antigravity CLI | Antigravity CLI installed and signed in on a single-user gateway |
| [`opencode`](src/opencode/README.md) | `opencode` | Run an agent on the OpenCode CLI | OpenCode installed on a single-user gateway |
| [`grok`](src/grok/README.md) | `grok` | Run an agent on the Grok CLI | Grok installed on a single-user gateway |
| `confluence` | `confluence` | Confluence search, pages, labels, and attachments | Atlassian subdomain, email, and API token |
| `exa` | `exa` | Exa search, content, and research tasks | API key |
| `firecrawl` | `firecrawl` | Web scraping, crawling, mapping, and extraction | API key |
| [`google-calendar`](src/google-calendar/README.md) | `googleCalendar` | Google Calendar events and availability | Host-managed Google OAuth |
| [`gmail`](src/gmail/README.md) | `gmail` | Gmail threads, attachment downloads, drafts with files, labels, and opt-in sending | Host-managed Google OAuth |
| [`google-drive`](src/google-drive/README.md) | `googleDrive` | Drive search, file round-trips, and native Slides creation/editing/rendering; writes opt in with `allowWrite` | Host-managed Google OAuth |
| [`google-search-console`](src/google-search-console/README.md) | `googleSearchConsole` | Read-only search analytics, period comparisons, URL inspection and sitemap health | Host-managed Google OAuth and Search Console property access |
| [`google-analytics`](src/google-analytics/README.md) | `googleAnalytics` | Read-only GA4 discovery, reports and page period comparisons | Host-managed Google OAuth and GA4 property access |
| `gsheets` | `gsheets` | Spreadsheet discovery, reads, row appends, and range updates | Google service-account JSON |
| `hiveage` | `hiveage` | Hiveage invoices, estimates, payments, and related records | Account subdomain and API key |
| [`interview`](src/interview/README.md) | `interview` | Batch question forms with drafts, inline assistance, and same-session continuation | Gateway extension page hooks |
| [`jira`](docs/specs/jira-extension-prd.md) | `jira` | Scoped Jira reads and guarded writes | Atlassian subdomain, email, and API token |
| `lusha` | `lusha` | Fallback email, opt-in phone, and company enrichment after People Enrich found nothing; free usage/pricing and validation | Separate Lusha API key and credits |
| [`mcp`](src/mcp/README.md) | `mcp` | Tools discovered from stdio or remote MCP servers | Agent `mcp.json` or non-empty shared catalog |
| [`notion`](docs/2026-04-18-hr-triage-notion-connector-skill.md) | `notion` | Notion data sources, pages, blocks, and file extraction | OAuth (`oauth.providers.notion`, default) or integration API key |
| [`pennylane`](docs/specs/pennylane-api-reference.md) | `pennylane` | Pennylane billing reads; guarded draft/quote writes are opt-in (`allowWrite`) | API token |
| `people-enrich` | `people_enrich` | Find people and companies, then enrich with profiles, work emails, and mobile numbers (paid; mobile needs cost approval) | API key |
| [`pi-cli`](src/pi-cli/README.md) | `pi-cli` | Run an agent on the local Pi CLI | Pi installed and signed in on a single-user gateway |
| [`pipedrive`](src/pipedrive/README.md) | `pipedrive` | Pipedrive CRM reads and custom-field normalization; confirmed record writes are opt-in (`allowWrite`) | Company domain and API token |
| `zendesk` | `zendesk` | Zendesk ticket listing, search, comments, triage, internal notes, and Help Center article discovery, drafts, revisions, image attachments, publishing, and draft archiving | OAuth (`oauth.providers.zendesk`, default; reconnect for Help Center scopes) or subdomain, email, and API key |

In multi-user Yoplai, credentials can be personal or shared: each user can add their own API token or Google connection (**Just me**, used only for their requests), and admins set the shared fallback (**Whole team**). Requests use the requester's own credentials first, then the team's.

Extension-specific operational documentation stays beside the owning slice or under `docs/specs/`. The authoritative host extension contract is maintained in the Yoplai repository rather than copied here.

### Release assets

On each push to `main`, the release workflow builds and tests the extensions before it publishes the archives, icons, and catalog. Yoplai reads [`catalog.json`](https://github.com/tobalsan/yoplai-extensions/releases/latest/download/catalog.json) from the latest release. Each archive URL includes its release tag.

When an extension changes version, update `src/<folder>/extension.json`. Use `catalog: false` to keep an archive out of the catalog. Interview stays out of the catalog because it needs gateway hooks that its version field does not describe.

Use Node 24 and pnpm 11 for a local release build.

```bash
pnpm install --frozen-lockfile
GATEWAY_PDFJS_VERSION=5.4.296 pnpm build
pnpm test
node scripts/release.mjs
node scripts/release-smoke.mjs
```

The release script replaces `release/`. It does not publish to GitHub. For a local catalog test, set the asset URL with `node scripts/release.mjs --base-url http://127.0.0.1:8000`.

## Usage

Open **Admin → Extensions** to install an extension from the catalog. In
multi-user mode, only a superadmin on the selected gateway can use the catalog.
An ordinary admin cannot use it. Use the symlink method for manual installs and
development.

Build and symlink (or copy) individual built extension directories into `$YOPLAI_HOME/extensions` (`~/.yoplai/extensions` by default), or set `extensionsPath` in `yoplai.json`. `pnpm build` generates the ignored `dist/` tree and copies each available slice icon into its built directory; edit `src/`, not `dist/`.

A pre-rename install under `~/.aihub` still works, with a one-time deprecation warning, but the two kinds of fallback trigger differently:

- `YOPLAI_HOME` env var, falling back to `AIHUB_HOME` **when `YOPLAI_HOME` isn't set** (`src/mcp/index.ts`)
- `YOPLAI_WORKSPACE_DIR` env var, falling back to `AIHUB_WORKSPACE_DIR` **when `YOPLAI_WORKSPACE_DIR` isn't set** (`src/pipedrive/field-registry.ts`)
- On-disk default state paths under `~/.local/state/yoplai/extensions/...`, read from the legacy `~/.local/state/aihub/extensions/...` file only **when the new file doesn't exist yet**, for the pipedrive field-registry cache. Every write goes to the new path, so the legacy file goes inert after the first write; it can be deleted once the new file exists.

New installs should use `~/.yoplai` / `YOPLAI_*`.

```bash
pnpm install
GATEWAY_ROOT=/path/to/yoplai/apps/gateway pnpm build
mkdir -p ~/.yoplai/extensions
ln -sfn "$PWD/dist/hiveage" ~/.yoplai/extensions/hiveage
ln -sfn "$PWD/dist/pipedrive" ~/.yoplai/extensions/pipedrive
ln -sfn "$PWD/dist/pennylane" ~/.yoplai/extensions/pennylane
```

### PDF.js compatibility

Drive, Notion and Confluence load PDF.js in the gateway process. Their exact
`pdfjs-dist` pin must match the PDF.js dependency used by the gateway's
`pdf-parse` (currently `5.4.296` for `pdf-parse@2.4.5`). The first step of
`pnpm build` checks both the extension API/worker pair and the gateway version,
without network access.

Set `GATEWAY_ROOT` to the directory whose installed dependencies include the
gateway's `pdf-parse` (`apps/gateway` in a platform checkout). The guard resolves
PDF.js from that installed parser, including pnpm overrides. It fails if the
gateway cannot be resolved or any version differs; it never guesses a deploy
layout. Deploy builds should use this mode against the gateway being deployed.

For standalone builds without an installed gateway, explicitly assert the
gateway's verified version: `GATEWAY_PDFJS_VERSION=5.4.296 pnpm build`. This is an
operator assertion, not gateway discovery; CI uses it and it must be updated
when the gateway's pin changes. `GATEWAY_ROOT` takes precedence if both are set,
so a broken path cannot silently fall back to the assertion. With neither
variable, the build fails. After deployment, restart the gateway to load the
aligned dependencies, then verify Drive and `extract_document` PDF reads in
both orders across fresh gateway lifetimes.

Yoplai v3 keeps agent config in each agent workspace. Root `yoplai.json` only discovers agent folders and can hold shared extension defaults.

`~/.yoplai/yoplai.json`:

```json
{
  "version": 3,
  "agents": "./agents/*"
}
```

Configure extension access in the agent folder's `agent.yaml`. Presence under `extensions` opts the agent in; `enabled: true` is optional.

`~/.yoplai/agents/sales-admin/agent.yaml`:

```yaml
id: sales-admin
name: Sales Admin
model:
  provider: anthropic
  model: claude-sonnet-4
extensions:
  pipedrive:
    apiToken: "$env:PIPEDRIVE_API_TOKEN"
    domain: "$env:PIPEDRIVE_DOMAIN"
  pennylane:
    apiToken: "$env:PENNYLANE_API_TOKEN"
  gsheets:
    serviceAccountJson: "$env:GOOGLE_SERVICE_ACCOUNT_JSON"
```

Agent-local `.env` files next to `agent.yaml` can provide those variables:

`~/.yoplai/agents/sales-admin/.env`:

```bash
PIPEDRIVE_API_TOKEN=...
PIPEDRIVE_DOMAIN=your-company-subdomain
PENNYLANE_API_TOKEN=...
GOOGLE_SERVICE_ACCOUNT_JSON={...}
```

You can still put shared defaults at the root and override or add secrets per agent.

`~/.yoplai/yoplai.json`:

```json
{
  "version": 3,
  "agents": "./agents/*",
  "extensions": {
    "pipedrive": {
      "domain": "$env:PIPEDRIVE_DOMAIN"
    },
    "hiveage": {
      "subdomain": "$env:HIVEAGE_SUBDOMAIN"
    }
  }
}
```

`~/.yoplai/agents/billing/agent.yaml`:

```yaml
id: billing
name: Billing
model:
  provider: anthropic
  model: claude-sonnet-4
extensions:
  pipedrive:
    apiToken: "$env:PIPEDRIVE_API_TOKEN"
  hiveage:
    apiKey: "$env:HIVEAGE_API_KEY"
```

To disable a shared extension for one agent:

```yaml
extensions:
  pipedrive:
    enabled: false
```
