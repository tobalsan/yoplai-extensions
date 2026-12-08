import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";
import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { McpClientManager, OAuthConnectionRequired, type McpServerError, type McpClientFactory, type McpToolDefinition } from "./client-manager.js";
import { classifyMcpError } from "./errors.js";
import { logMcpUnavailable, sanitizeMessage, type McpLogPath } from "./logging.js";
import { McpStaticOAuthClientSchema, parseMcpConfig, type LoadedMcpConfig, type McpServerConfig } from "./loader.js";
import { adaptMcpTools, McpCallToolResultSchema, sanitizeSegment } from "./tool-adapter.js";
import { withTimeout } from "./timeout.js";
import { createIconResolver, dataIcon, inlineIcon, knownServer, normalizeServerIcon, siteLabel } from "./icon.js";
import { buildOAuthClientMetadata } from "./client-metadata.js";
import { McpOAuthStore, McpOAuthFlowError, OAuthClientRequiredError, hasProtectedResourceAuthServers, type ScopedCredentials, type CredentialScope, type AuditActor, type PendingOAuthFlow } from "./oauth.js";
import { defineToolExtension, McpAppsError, type McpAppsContext, type McpApps } from "../tool-extension.js";

const McpExtensionConfigSchema = z.object({}).passthrough();

type AgentLike = {
  id: string;
  workspace?: string;
  workspaceDir?: string;
  extensions?: Record<string, unknown>;
};

type RouteContext = {
  get?(name: string): unknown;
  req: { query(name: string): string | undefined; json?(): Promise<unknown> };
  json(body: unknown, status?: number): unknown;
  text(body: string, status?: number): unknown;
  html(body: string, status?: number): unknown;
  redirect(url: string): unknown;
};

type RouteHandler = (context: RouteContext) => unknown | Promise<unknown>;

type RouteApp = {
  get(path: string, handler: RouteHandler): unknown;
  post(path: string, handler: RouteHandler): unknown;
};

function readEnvFile(filePath: string): Record<string, string> {
  if (!fs.existsSync(filePath)) return {};
  return Object.fromEntries(
    Object.entries(parseEnv(fs.readFileSync(filePath, "utf8"))).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string"
    )
  );
}

function processEnvRecord(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string"
    )
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function returnPath(value: unknown): string | undefined {
  if (typeof value !== "string" || /[\p{Cc}\\]/u.test(value)) return undefined;
  try {
    const url = new URL(value, "https://yoplai.invalid");
    return url.origin === "https://yoplai.invalid" && !url.pathname.startsWith("//") ? `${url.pathname}${url.search}${url.hash}` : undefined;
  } catch { return undefined; }
}

function resolveAgentDir(agent: AgentLike): string | undefined {
  return agent.workspaceDir || agent.workspace;
}

function readRawConfig(filePath: string): Record<string, unknown> {
  if (!fs.existsSync(filePath)) return { mcpServers: {} };
  const raw: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
  if (!isRecord(raw) || !isRecord(raw.mcpServers)) throw new Error("Invalid mcp.json: mcpServers must be an object");
  return raw;
}

function writeRawConfig(filePath: string, config: Record<string, unknown>): void {
  const temporary = `${filePath}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temporary, filePath);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}

const MASK = "••••••••";

const EditableHttpServerSchema = z
  .object({
    url: z.string().url(),
    headers: z.record(z.string()).optional(),
    oauth: McpStaticOAuthClientSchema.strict().optional(),
  })
  .passthrough();

function maskValues(values: unknown): unknown {
  return isRecord(values) ? Object.fromEntries(Object.keys(values).map((key) => [key, MASK])) : values;
}

/** Copy of a raw server entry that is safe to show: header/env values and OAuth client secret are masked. */
function maskServerConfig(server: Record<string, unknown>): Record<string, unknown> {
  const masked: Record<string, unknown> = { ...server };
  delete masked.serverIcon;
  if ("headers" in masked) masked.headers = maskValues(masked.headers);
  if ("env" in masked) masked.env = maskValues(masked.env);
  if (isRecord(masked.oauth) && "clientSecret" in masked.oauth) masked.oauth = { ...masked.oauth, clientSecret: MASK };
  return masked;
}

const SECRET_REF = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;
const OWN_SECRET_NAME = /^MCP_[A-Z0-9_]+_CLIENT_SECRET$/;
const NO_ENV_HOOK = "This gateway cannot store the client secret yet. Update the gateway, or leave the secret empty.";

function clientSecretOf(entry: unknown): string | undefined {
  const secret = isRecord(entry) && isRecord(entry.oauth) ? entry.oauth.clientSecret : undefined;
  return typeof secret === "string" && secret !== "" ? secret : undefined;
}

/** Name of the env var an entry's secret refers to (`${NAME}`), when it is a plain reference. */
function secretRefOf(entry: unknown): string | undefined {
  return SECRET_REF.exec(clientSecretOf(entry) ?? "")?.[1];
}

/** `MCP_<KEY>_CLIENT_SECRET`, with `_2`, `_3`... before the suffix while another entry already refers to the name. */
function deriveSecretEnvName(server: string, servers: Record<string, unknown>): string {
  const key = server.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "SERVER";
  const taken = new Set(Object.entries(servers).filter(([name]) => name !== server).flatMap(([, entry]) => secretRefOf(entry) ?? []));
  for (let n = 1; ; n++) {
    const name = `MCP_${key}${n === 1 ? "" : `_${n}`}_CLIENT_SECRET`;
    if (!taken.has(name)) return name;
  }
}

/** The var of a removed or replaced secret, when it is ours (`MCP_..._CLIENT_SECRET`) and no remaining entry refers to it. */
function orphanedSecretVar(removed: unknown, remaining: Record<string, unknown>): string | undefined {
  const name = secretRefOf(removed);
  if (!name || !OWN_SECRET_NAME.test(name)) return undefined;
  return Object.values(remaining).some((entry) => secretRefOf(entry) === name) ? undefined : name;
}

function restoreMasked(submitted: unknown, original: unknown, label: string): unknown {
  if (!isRecord(submitted)) return submitted;
  const source = isRecord(original) ? original : {};
  return Object.fromEntries(Object.entries(submitted).map(([key, value]) => {
    if (value !== MASK) return [key, value];
    if (typeof source[key] !== "string") throw new Error(`${label} "${key}" has no stored value to keep; enter a new value`);
    return [key, source[key]];
  }));
}

function validateEditedHttpServer(submitted: unknown, original: Record<string, unknown>): Record<string, unknown> {
  if (!isRecord(submitted)) throw new Error("Server config must be a JSON object");
  for (const field of ["command", "args", "env"]) {
    if (field in submitted) throw new Error(`"${field}" is not allowed; only HTTP servers are editable`);
  }
  const next: Record<string, unknown> = { ...submitted };
  delete next.serverIcon;
  if (typeof original.serverIcon === "string") next.serverIcon = original.serverIcon;
  if ("headers" in next) next.headers = restoreMasked(next.headers, original.headers, "Header");
  if (isRecord(next.oauth) && next.oauth.clientSecret === MASK) {
    const secret = isRecord(original.oauth) ? original.oauth.clientSecret : undefined;
    if (typeof secret !== "string") throw new Error("oauth.clientSecret has no stored value to keep; enter a new value");
    next.oauth = { ...next.oauth, clientSecret: secret };
  }
  const parsed = EditableHttpServerSchema.safeParse(next);
  if (!parsed.success) throw new Error(parsed.error.issues.map((issue) => `${issue.path.join(".") || "config"}: ${issue.message}`).join("; "));
  const url = new URL(parsed.data.url);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("url must be HTTP or HTTPS without embedded credentials");
  if (original.yoplaiManaged === true) next.yoplaiManaged = true;
  for (const field of ["displayName", "description"]) if (!(field in next) && typeof original[field] === "string") next[field] = original[field];
  return next;
}

/** Persists the server-reported label once, for UI-added servers only. */
function saveLabel(filePath: string, name: string, label: { title?: string; description?: string }): void {
  try {
    const root = readRawConfig(filePath);
    const entry = isRecord(root.mcpServers) ? root.mcpServers[name] : undefined;
    if (!isRecord(entry) || entry.yoplaiManaged !== true || "displayName" in entry || "description" in entry) return;
    if (label.title) entry.displayName = label.title;
    if (label.description) entry.description = label.description;
    writeRawConfig(filePath, root);
  } catch { /* label is best-effort */ }
}

/**
 * Records a shared catalog server's reported name as `serverTitle`, apart from the superadmin's
 * `displayName` override, so non-MCP surfaces (Top extensions) can label it without connecting.
 */
function saveServerTitle(filePath: string, name: string, title: string): void {
  try {
    const root = readRawConfig(filePath);
    const entry = isRecord(root.mcpServers) ? root.mcpServers[name] : undefined;
    if (!isRecord(entry)) return;
    entry.serverTitle = title;
    writeRawConfig(filePath, root);
  } catch { /* label is best-effort */ }
}

/** Captured icons are data URIs for <img> only. */
/** Returns the write error message when saving failed; undefined when saved or nothing to save. */
function saveServerIcon(filePath: string, name: string, icon: string, shared = false): string | undefined {
  try {
    const root = readRawConfig(filePath);
    const entry = isRecord(root.mcpServers) ? root.mcpServers[name] : undefined;
    if (!isRecord(entry) || (!shared && entry.yoplaiManaged !== true) || entry.serverIcon === icon) return undefined;
    entry.serverIcon = icon;
    writeRawConfig(filePath, root);
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function extensionHub(agentId: string): string {
  return `/agents/${encodeURIComponent(agentId)}/edit`;
}

let warnedLegacyHomeEnv = false;

function trimValue(value: string | undefined): string | undefined {
  const next = value?.trim();
  return next ? next : undefined;
}

function resolveInterpolationEnv(
  agentDir: string,
  rootConfig: { env?: Record<string, string> }
): Record<string, string> {
  const legacyHomeDir = trimValue(process.env.AIHUB_HOME);
  const homeDir = trimValue(process.env.YOPLAI_HOME) ?? legacyHomeDir;
  if (!trimValue(process.env.YOPLAI_HOME) && legacyHomeDir && !warnedLegacyHomeEnv) {
    warnedLegacyHomeEnv = true;
    console.warn("[mcp] AIHUB_HOME is deprecated; set YOPLAI_HOME instead.");
  }
  return {
    ...processEnvRecord(),
    ...(rootConfig.env ?? {}),
    ...(homeDir ? readEnvFile(path.join(homeDir, ".env")) : {}),
    ...readEnvFile(path.join(agentDir, ".env")),
  };
}

const baseExtension = defineToolExtension({
  id: "mcp",
  displayName: "MCP",
  description: "Connects standard Model Context Protocol servers from mcp.json.",
  systemPrompt:
    "Use MCP tools when they match the user's task. MCP tool names include the source server to avoid collisions.",
  configSchema: McpExtensionConfigSchema,
  agentConfigSchema: McpExtensionConfigSchema,
  requiredSecrets: [],
  createTools() {
    return [];
  },
});

/** Same URL ignoring host case, default port and trailing slash. */
function sameServerUrl(a: string, b: URL): boolean {
  const normalize = (url: URL) => `${url.origin}${url.pathname.replace(/\/+$/, "")}${url.search}`;
  try { return normalize(new URL(a)) === normalize(b); } catch { return false; }
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

type McpRuntimeConfig = { agents?: Array<{ id: string }>; extensions?: Record<string, unknown>; env?: Record<string, string>; server?: { baseUrl?: string } };
export interface CredentialConnectHost {
  registerOAuthConnector(extensionId: string, start: (options: { agentId: string; userId: string; actorEmail?: string; impersonatorUserId?: string; targetId: string; onComplete: (targetId: string) => Promise<void> }) => Promise<string>): () => void;
  requestLink(toolContext: unknown, target: { kind: "extension-oauth"; extensionId: string; targetId: string }): Promise<string | undefined>;
}
type AuditEntry = AuditActor & { action: string; agentId: string; targetType: string; targetId: string; scope: "team" | "personal"; changes: { field: string; secret: "set" | "removed" }[] };
export type McpRuntime = { updateAgentEnv?(agentId: string, patch: { set?: Record<string, string>; remove?: string[] }): Promise<void>; audit?: { record(entry: AuditEntry): void }; credentialConnect?: CredentialConnectHost; credentials?: ScopedCredentials; getDataDir(): string; getConfig(): McpRuntimeConfig; getAgent(id: string): AgentLike | undefined };

/**
 * OAuth providers behind a WAF (e.g. TradingView/CloudFront) reject localhost redirect URIs outright,
 * so prefer a public origin: explicit BASE_URL, then the gateway's configured server.baseUrl, then localhost.
 */
export function resolveOAuthRedirectUri(config: McpRuntimeConfig): string {
  const origin = process.env.BASE_URL?.trim() || config.env?.BASE_URL?.trim() || config.server?.baseUrl?.trim() || "http://localhost:4000";
  return `${origin.replace(/\/+$/, "")}/api/mcp/oauth/callback`;
}

/** How long a tool-list manager dropped by a reset keeps serving running agents before it is closed. */
const RETIRED_MANAGER_GRACE_MS = 15 * 60_000;
/** How long an OAuth call session stays open without a call before it is closed. */
const CALL_SESSION_IDLE_MS = 5 * 60_000;

/** An OAuth tool-call connection shared by the calls that would send the same credential. */
type CallSession = {
  manager?: Promise<McpClientManager>;
  tools?: Promise<McpToolDefinition[]>;
  active: number;
  idle?: ReturnType<typeof setTimeout>;
};

/** The server no longer knows the session (Streamable HTTP 404): it was not processed, so it can be sent again. */
function isSessionGone(error: unknown): boolean {
  return error instanceof StreamableHTTPError && error.code === 404;
}

/** Call-session key: a JSON tuple, so no field value (requester, server, path) can collide with another's. */
export function callSessionKey(agentId: string, configPath: string, revision: string, requester: string | undefined, server: string, credential: string): string {
  return JSON.stringify([agentId, configPath, revision, requester ?? null, server, credential]);
}

export function createMcpExtension(clientFactory?: McpClientFactory) {
  const loggedStates = new Map<string, number>();
  const loggedConfigErrors = new Set<string>();
  const warnedLegacyLocations = new Set<string>();
  const managers = new Map<string, Promise<McpClientManager>>();
  // Keys of cached tool-list managers. Call-session keys (below) are cached too; every other manager key is
  // single-use and closed by its own caller.
  const toolListKeys = new Set<string>();
  // OAuth tool calls reuse one connection per requester, server and stored access token, so a run's calls share
  // one MCP session instead of opening one each. A changed credential (connect, disconnect, refresh, scope) is a
  // new key, so the next call still uses it at once.
  const callSessions = new Map<string, CallSession>();
  // Retired call sessions whose running calls have not ended yet; stop() still closes them.
  const drainingCallSessions = new Set<CallSession>();
  // Tool-list managers dropped by a reset, still serving tool handles held by running agents until their delayed close.
  const retired = new Map<Promise<McpClientManager>, ReturnType<typeof setTimeout>>();
  const oauthServers = new Set<string>();
  const oauthProbeResults = new Map<string, { result: boolean; until: number }>();
  const oauthProbes = new Map<string, Promise<boolean>>();
  let runtime: McpRuntime | undefined;
  let oauth: McpOAuthStore | undefined;
  let connect: CredentialConnectHost | undefined;
  let resolveIcon: ReturnType<typeof createIconResolver> | undefined;
  let unregister: (() => void) | undefined;

  function warnLegacyLocation(agent: AgentLike, root: { extensions?: Record<string, unknown> }): void {
    if (warnedLegacyLocations.has(agent.id)) return;
    if (![root.extensions?.mcp, agent.extensions?.mcp].some((value) =>
      isRecord(value) && (Object.hasOwn(value, "configPath") || Object.hasOwn(value, "agentDir"))
    )) return;
    warnedLegacyLocations.add(agent.id);
    console.warn(`[mcp] Ignoring legacy configPath or agentDir for agent "${agent.id}". MCP uses the workspace mcp.json.`);
  }

  function logConfigErrors(loaded: LoadedMcpConfig, agentId: string, configPath: string, revision: string, userId?: string): void {
    for (const error of loaded.errors) {
      const key = JSON.stringify([agentId, configPath, revision, error.server, error.message]);
      if (loggedConfigErrors.has(key)) continue;
      loggedConfigErrors.add(key);
      logMcpUnavailable("warn", error.message, { agentId, userId, server: error.server, path: "tools", reason: "config_invalid" });
    }
  }

  function catalogPath(): string { return path.join(runtime?.getDataDir() ?? "", "mcp.json"); }

  /** Shared catalog entries (HTTP only); an unreadable catalog is treated as empty. */
  function catalogServers(): Record<string, Record<string, unknown>> {
    try {
      const servers = readRawConfig(catalogPath()).mcpServers as Record<string, unknown>;
      return Object.fromEntries(Object.entries(servers).filter((entry): entry is [string, Record<string, unknown>] => isRecord(entry[1]) && typeof entry[1].url === "string"));
    } catch { return {}; }
  }

  /**
   * Agent mcp.json servers plus catalog servers. A local entry with the same key or URL hides the catalog one.
   * `loaded` holds what actually runs: local servers and catalog servers the agent enabled via `sharedServers`.
   */
  function mergedForAgent(agent: AgentLike, root: { extensions?: Record<string, unknown>; env?: Record<string, string> }) {
    warnLegacyLocation(agent, root);
    const agentDir = resolveAgentDir(agent);
    if (!agentDir) return undefined;
    const configPath = path.join(agentDir, "mcp.json");
    const localText = fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf8") : undefined;
    const catalog = !runtime || configPath === catalogPath() ? {} : catalogServers();
    if (localText === undefined && !Object.keys(catalog).length) return undefined;
    const local = localText === undefined ? { mcpServers: {} } : readRawConfig(configPath);
    const localServers = Object.values(local.mcpServers as Record<string, unknown>);
    const visible = Object.fromEntries(Object.entries(catalog).filter(([key, entry]) => {
      if (Object.hasOwn(local.mcpServers as object, key)) return false;
      try { const url = new URL(entry.url as string); return !localServers.some((item) => isRecord(item) && typeof item.url === "string" && sameServerUrl(item.url, url)); }
      catch { return false; }
    }));
    const enabled = new Set(Array.isArray(local.sharedServers) ? local.sharedServers.filter((item): item is string => typeof item === "string") : []);
    const all = parseMcpConfig(JSON.stringify({ mcpServers: { ...(local.mcpServers as object), ...visible } }), resolveInterpolationEnv(agentDir, root));
    const shared = new Set(Object.keys(visible));
    const loaded: LoadedMcpConfig = { servers: all.servers.filter((server) => !shared.has(server.name) || enabled.has(server.name)), errors: all.errors };
    const fingerprint = crypto.createHash("sha256").update(JSON.stringify([localText ?? "", Object.entries(visible).filter(([key]) => enabled.has(key))])).digest("hex");
    return { configPath, all, loaded, shared, enabled, fingerprint };
  }

  function loadedForAgent(agentId: string): LoadedMcpConfig | undefined {
    const agent = runtime?.getAgent(agentId);
    return agent && runtime ? mergedForAgent(agent, runtime.getConfig())?.loaded : undefined;
  }

  function configForAgent(agentId: string): { agent: AgentLike; path: string } | undefined {
    const agent = runtime?.getAgent(agentId);
    const agentDir = agent && resolveAgentDir(agent);
    if (!agent || !agentDir) return undefined;
    return { agent, path: path.join(agentDir, "mcp.json") };
  }

  async function cardIcon(serverUrl: string | undefined, reported: string | undefined, favicon?: string | Promise<string | undefined>): Promise<string | undefined> {
    const known = serverUrl ? knownServer(serverUrl) : undefined;
    if (known) return dataIcon(await favicon) ?? dataIcon(reported) ?? dataIcon(known.iconUrl);
    return dataIcon(reported) ?? dataIcon(await favicon);
  }

  async function serverCard(agentId: string, server: McpServerConfig, requesterUserId?: string, shared?: { enabled: boolean }, mode: "default" | "fast" | "status" = "default", refreshIcon = false) {
    const active = !shared || shared.enabled;
    let oauthServer = (active || mode !== "default") && server.type === "http" && !server.headers && await isOAuthServer(agentId, server, requesterUserId, mode === "default");
    let auth = server.type === "stdio" ? "stdio" : server.headers ? "static" : oauthServer ? "oauth" : "none";
    let personal = oauthServer && requesterUserId ? await oauth?.read(agentId, server.name, { type: "personal", userId: requesterUserId }) : undefined;
    let team = oauthServer ? await oauth?.read(agentId, server.name, { type: "team" }) : undefined;
    const accountOf = (connection: typeof personal, scope: CredentialScope) => mode !== "default" ? connection?.account : connection && server.type === "http" ? oauth?.backfillAccount(agentId, server.name, server.url, scope, connection, 2_000, { userId: requesterUserId, path: "status" }) : undefined;
    let [personalAccount, teamAccount] = await Promise.all([accountOf(personal, { type: "personal", userId: requesterUserId ?? "" }), accountOf(team, { type: "team" })]);
    const scopeState = (connection: typeof personal) => connection?.state === "needs_reconnect" ? "needs_reconnect" : connection ? "connected" : "disconnected";
    const config = configForAgent(agentId);
    const rawPath = shared ? catalogPath() : config?.path;
    const raw = rawPath && fs.existsSync(rawPath) ? readRawConfig(rawPath) : undefined;
    const rawServer = isRecord(raw?.mcpServers) ? raw.mcpServers[server.name] : undefined;
    const managed = !shared && isRecord(rawServer) && rawServer.yoplaiManaged === true;
    let connected = false;
    let failure: McpServerError | undefined;
    const statusController = mode === "status" ? new AbortController() : undefined;
    const savedIcon = server.type === "http" && isRecord(rawServer) ? normalizeServerIcon(rawServer.serverIcon, server.url) : undefined;
    let iconUrl = dataIcon(savedIcon);
    let reportedIcon: string | undefined;
    let iconSaveError: string | undefined;
    const rawText = (field: string) => isRecord(rawServer) && typeof rawServer[field] === "string" && rawServer[field].trim() ? rawServer[field].trim() : undefined;
    // Optional yoplai-only fields on any server entry (stdio too); MCP clients ignore unknown keys.
    const known = server.type === "http" ? knownServer(server.url) : undefined;
    const selectedShared = !shared && (() => {
      if (!raw?.sharedServers || !Array.isArray(raw.sharedServers) || !raw.sharedServers.includes(server.name)) return false;
      const catalogEntry = catalogServers()[server.name];
      return catalogEntry;
    })();
    const sharedText = (field: string) => isRecord(selectedShared) && typeof selectedShared[field] === "string" && selectedShared[field].trim() ? selectedShared[field].trim() : undefined;
    let title = rawText("displayName") ?? sharedText("displayName") ?? known?.title ?? (mode !== "default" && shared ? rawText("serverTitle") : undefined);
    let description = rawText("description") ?? sharedText("description");
    const siteIcon = server.type === "http" ? mode === "default" ? resolveIcon?.(server.url) : resolveIcon?.cached(server.url) : undefined;
    const key = `${agentId}:status:${server.name}:${requesterUserId ?? "anonymous"}:${crypto.randomUUID()}`;
    if (active && mode !== "fast") try {
      const check = async () => {
        const manager = await getManager(key, agentId, [server], "status", requesterUserId, mode === "status", statusController?.signal);
        statusController?.signal.throwIfAborted();
        const tools = await manager.listTools();
        statusController?.signal.throwIfAborted();
        connected = manager.hasClient(server.name) && (mode === "status" || tools.some((tool) => tool.server === server.name));
        failure = manager.getErrors()[0];
        if (known && !rawText("displayName") && managed && config) saveLabel(config.path, server.name, { title });
        if (!title && !description && connected) {
          ({ title, description } = manager.getServerInfo(server.name));
          if ((title || description) && managed && config) saveLabel(config.path, server.name, { title, description });
        }
        if (shared && title && !rawText("displayName") && rawText("serverTitle") !== title) saveServerTitle(catalogPath(), server.name, title);
        if (mode === "default" || refreshIcon) {
          if (server.type === "http" && manager.hasClient(server.name)) {
            reportedIcon = normalizeServerIcon(manager.getServerIcons(server.name), server.url);
          } else if (server.type === "stdio") {
            reportedIcon = normalizeServerIcon(manager.getServerIcon(server.name));
          }
        }
      };
      if (mode === "status") await withTimeout(check(), 10_000, "MCP server status timed out");
      else await check();
    } catch (error) {
      if (mode !== "status") throw error;
      statusController?.abort(error);
      failure = { server: server.name, message: error instanceof Error ? error.message : String(error), category: classifyMcpError(error) };
    } finally {
      const pending = managers.get(key);
      managers.delete(key);
      if (pending) void pending.then((manager) => manager.close()).catch(() => {});
    }
    if (mode === "status") {
      oauthServer = server.type === "http" && !server.headers && await isOAuthServer(agentId, server, requesterUserId, false);
      auth = server.type === "stdio" ? "stdio" : server.headers ? "static" : oauthServer ? "oauth" : "none";
      personal = oauthServer && requesterUserId ? await oauth?.read(agentId, server.name, { type: "personal", userId: requesterUserId }) : undefined;
      team = oauthServer ? await oauth?.read(agentId, server.name, { type: "team" }) : undefined;
      personalAccount = personal?.account;
      teamAccount = team?.account;
    }
    let state = connected ? "connected" : personal?.state === "needs_reconnect" || team?.state === "needs_reconnect" ? "needs_reconnect" : "disconnected";
    if (mode === "fast") state = "disconnected";
    else if (mode === "status" && failure) {
      if (failure.category === "network" || failure.category === "timeout") state = "unreachable";
      else if (failure.category === "protocol" || failure.category === "configuration") state = "disconnected";
    }
    if (mode === "default" || refreshIcon) {
      const icon = await inlineIcon(reportedIcon) ?? (reportedIcon === savedIcon ? iconUrl : await inlineIcon(savedIcon));
      if (icon && server.type === "http" && rawPath && icon !== savedIcon) {
        iconSaveError = saveServerIcon(rawPath, server.name, icon, !!shared);
      }
      if (icon && !iconSaveError) iconUrl = icon;
    }
    if (refreshIcon && server.type === "http" && !(oauthServer && (state === "needs_reconnect" || (!personal && !team)))) await resolveIcon?.refresh(server.url);
    return {
      name: server.name,
      ...(title ? { title } : {}),
      ...(description ? { description } : {}),
      type: server.type,
      ...(server.type === "http" ? { url: server.url } : {}),
      iconUrl: await cardIcon(server.type === "http" ? server.url : undefined, iconUrl, refreshIcon && server.type === "http" ? resolveIcon?.cached(server.url) : siteIcon),
      auth,
      ...(mode === "fast" ? { status: "pending" } : {}),
      ...(mode === "status" && failure ? { error: failure.message } : {}),
      ...(refreshIcon && iconSaveError ? { iconSaveError } : {}),
      state,
      ...(oauthServer ? { personalState: scopeState(personal), teamState: scopeState(team), ...(personalAccount ? { personalAccount } : {}), ...(teamAccount ? { teamAccount } : {}) } : {}),
      readOnly: !managed,
      ...(shared ? { shared: true, enabled: shared.enabled } : {}),
      ...(!shared && (rawText("displayName") || rawText("description")) ? { manualLabel: { displayName: rawText("displayName"), description: rawText("description") } } : {}),
    };
  }

  async function connectResponse(server: string, execution: unknown, response: unknown): Promise<unknown> {
    if (!execution || !isRecord(response) || response.connected !== false || response.provider !== "mcp") return response;
    const link = await connect?.requestLink(execution, { kind: "extension-oauth", extensionId: "mcp", targetId: server });
    return link ? { ...response, message: `Connect ${server} for just you: ${link}`, authorizeUrl: link } : response;
  }

  function html(server: string, success: boolean, message: string): string {
    const title = success ? "Connected" : "Connection failed";
    return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>
<style>body{font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;background:#f8f9fa}
.card{max-width:420px;padding:32px;border-radius:12px;background:#fff;box-shadow:0 1px 4px rgba(0,0,0,.12);text-align:center}
h1{color:${success ? "#137333" : "#c5221f"};font-size:20px;margin:0 0 12px}p{color:#3c4043;margin:0}</style></head>
<body><div class="card"><h1>${title}</h1><p>${escapeHtml(message)}</p>
<p style="margin-top:16px;color:#5f6368;font-size:13px">You can close this window and return to Yoplai.</p></div><script>window.opener?.postMessage({type:"yoplai-oauth",extension:"mcp",server:${JSON.stringify(server)},success:${success}},"*")</script>`;
  }

  function oauthResult(c: RouteContext, flow: PendingOAuthFlow | undefined, success: boolean, message: string): unknown {
    if (flow?.returnTo) {
      const url = new URL(flow.returnTo, "https://yoplai.invalid");
      url.searchParams.set("oauth", success ? "connected" : "error");
      url.searchParams.set("oauth_scope", flow.scope.type);
      if (!success) url.searchParams.set("oauth_error", message);
      return c.redirect(`${url.pathname}${url.search}${url.hash}`);
    }
    return c.html(html(flow?.server ?? "", success, message), success ? 200 : 400);
  }

  async function isOAuthServer(agent: string, server: Extract<McpServerConfig, { type: "http" }>, requesterUserId?: string, allowProbe = true, signal?: AbortSignal): Promise<boolean> {
    signal?.throwIfAborted();
    const key = `${agent}:${server.name}`;
    if (server.oauth) return true;
    const known = oauthServers.has(key) || await oauth?.resolve(agent, server.name, requesterUserId);
    signal?.throwIfAborted();
    if (known) return true;
    if (!allowProbe) return false;
    const probeKey = `${key}:${server.url}`;
    const cached = oauthProbeResults.get(probeKey);
    if (cached && cached.until > Date.now()) return cached.result;
    const active = signal ? undefined : oauthProbes.get(probeKey);
    if (active) return active;
    const probe = (async () => {
      let result = false;
      try {
        signal?.throwIfAborted();
        const pending = fetch(server.url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          signal: signal ?? AbortSignal.timeout(10_000),
          body: JSON.stringify({ jsonrpc: "2.0", id: "oauth-detection", method: "initialize", params: {} }),
        });
        const response = await (signal ? pending : withTimeout(pending, 10_000, "MCP OAuth detection timed out"));
        signal?.throwIfAborted();
        result = response.status === 401 || await hasProtectedResourceAuthServers(server.url, signal);
        signal?.throwIfAborted();
        if (result) oauthServers.add(key);
      } catch {
        signal?.throwIfAborted();
        // Connection failures are not evidence that this server uses OAuth.
      }
      oauthProbeResults.set(probeKey, { result, until: Date.now() + 30_000 });
      return result;
    })();
    if (!signal) oauthProbes.set(probeKey, probe);
    try { return await probe; }
    finally { if (!signal) oauthProbes.delete(probeKey); }
  }

  async function resetManagers(agent?: string): Promise<void> {
    const keys = [...toolListKeys].filter((key) => !agent || key.startsWith(`${agent}:`));
    for (const key of keys) {
      toolListKeys.delete(key);
      const pending = managers.get(key);
      managers.delete(key);
      if (!pending) continue;
      const timer = setTimeout(() => {
        void pending.then((manager) => manager.close()).catch(() => {}).finally(() => retired.delete(pending));
      }, RETIRED_MANAGER_GRACE_MS);
      timer.unref?.();
      retired.set(pending, timer);
    }
  }

  async function getManager(
    key: string,
    agentId: string,
    servers: LoadedMcpConfig["servers"],
    logPath: McpLogPath,
    requesterUserId?: string,
    statusOnly = false,
    statusSignal?: AbortSignal,
    throwOnError = false
  ): Promise<McpClientManager> {
    const cached = managers.get(key);
    if (cached) {
      const manager = await cached;
      await manager.connect();
      return manager;
    }
    const managerPromise = (async () => {
      const selectedScopes = new Map<string, CredentialScope>();
      const manager = new McpClientManager(
        servers,
        {
        clientFactory,
        statusOnly,
        signal: statusSignal,
        throwOnError,
        logContext: { agentId, userId: requesterUserId, path: logPath },
        logUnavailable: (level, message, event) => {
          const stateKey = `${JSON.stringify([event.agentId, event.userId ?? "anonymous", event.server])}:${event.reason}`;
          if (level === "info") {
            const previous = loggedStates.get(stateKey);
            if (previous !== undefined && Date.now() - previous < 3_600_000) return;
            loggedStates.set(stateKey, Date.now());
          }
          logMcpUnavailable(level, message, event);
        },
        onConnected: (server) => {
          const prefix = `${JSON.stringify([agentId, requesterUserId ?? "anonymous", server])}:`;
          for (const key of loggedStates.keys()) if (key.startsWith(prefix)) loggedStates.delete(key);
        },
        tokenProvider: async (server) => {
          if (server.type !== "http" || server.headers || !oauth || !await isOAuthServer(agentId, server, requesterUserId, !statusOnly, statusSignal)) return undefined;
          statusSignal?.throwIfAborted();
          const selected = await oauth.resolve(agentId, server.name, requesterUserId);
          statusSignal?.throwIfAborted();
          if (!selected) return { reason: "not_connected" };
          selectedScopes.set(server.name, selected.scope);
          return { ...await oauth.accessTokenResult(agentId, server.name, 60_000, requesterUserId, selected.scope, logPath, statusOnly, statusSignal), scope: selected.scope.type };
        },
        onAuthFailure: async (server, failedAccessToken) => {
          statusSignal?.throwIfAborted();
          if (server.type === "http" && !server.headers) {
            oauthServers.add(`${agentId}:${server.name}`);
            const scope = selectedScopes.get(server.name);
            if (scope && oauth) return oauth.refreshAccessTokenResult(agentId, server.name, requesterUserId, scope, logPath, statusOnly, statusSignal, failedAccessToken);
            return throwOnError ? { reason: "not_connected" } : false;
          }
          return false;
        },
        requiresOAuth: async (server) => server.type === "http" && !server.headers && await isOAuthServer(agentId, server, requesterUserId, !statusOnly, statusSignal),
        notConnectedResponse: (server) => ({ isError: true, connected: false, provider: "mcp", server, reason: "needs_reconnect", message: `${server} is not connected. Connect it from the agent's extensions.`, authorizeUrl: extensionHub(agentId) }),
        onUnrecoverableAuthFailure: async (server) => {
          statusSignal?.throwIfAborted();
          if (server.type === "http" && !server.headers) {
            const scope = selectedScopes.get(server.name);
            if (scope) await oauth?.markNeedsReconnect(agentId, server.name, scope);
          }
        }
        }
      );
      await manager.connect();
      return manager;
    })();
    managers.set(key, managerPromise);
    try {
      return await managerPromise;
    } catch (error) {
      managers.delete(key);
      throw error;
    }
  }

  /**
   * The stored credential an OAuth call by this requester would send, as a call-session key part. Undefined sends the
   * call down the single-use path: no grant, a grant needing reconnect, or a token due for refresh (that path refreshes
   * it, and the next call opens a session with the new token).
   */
  async function callCredential(agentId: string, server: string, requesterUserId?: string): Promise<string | undefined> {
    const selected = await oauth?.resolve(agentId, server, requesterUserId);
    if (!selected || selected.connection.state === "needs_reconnect") return undefined;
    const { connection, scope } = selected;
    if (connection.expiresAt && Date.parse(connection.expiresAt) - Date.now() <= 60_000) return undefined;
    const owner = scope.type === "personal" ? `personal:${scope.userId}` : "team";
    return `${owner}:${crypto.createHash("sha256").update(connection.tokens.access_token).digest("base64url")}`;
  }

  function holdCallSession(key: string): CallSession {
    let session = callSessions.get(key);
    if (!session) {
      session = { active: 0 };
      callSessions.set(key, session);
    }
    session.active++;
    if (session.idle) clearTimeout(session.idle);
    session.idle = undefined;
    return session;
  }

  /** Stops handing the session to new calls. Its connection closes once its running calls end. */
  function retireCallSession(key: string, session: CallSession): void {
    if (callSessions.get(key) !== session) return;
    callSessions.delete(key);
    managers.delete(key);
    drainingCallSessions.add(session);
  }

  function closeCallSession(session: CallSession): void {
    drainingCallSessions.delete(session);
    void session.manager?.then((manager) => manager.close()).catch(() => {});
  }

  /** Ends one call. A failed session is retired so the next call reconnects; a healthy one closes after idling. */
  function releaseCallSession(key: string, session: CallSession, healthy: boolean): void {
    session.active--;
    if (!healthy) retireCallSession(key, session);
    if (session.active > 0) return;
    if (callSessions.get(key) !== session) {
      closeCallSession(session);
      return;
    }
    session.idle = setTimeout(() => {
      retireCallSession(key, session);
      closeCallSession(session);
    }, CALL_SESSION_IDLE_MS);
    session.idle.unref?.();
  }

  async function runApp<T>(ctx: McpAppsContext, serverName: string, milliseconds: number, operation: (manager: McpClientManager, signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    const abort = () => controller.abort(new McpAppsError("aborted", "MCP App operation aborted"));
    if (ctx.signal?.aborted) abort();
    else ctx.signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => controller.abort(new McpAppsError("timeout", "MCP App operation timed out")), milliseconds);
    const signal = controller.signal;
    const key = ctx.agentId + ":apps:" + crypto.randomUUID();
    let manager: McpClientManager | undefined;
    let rejectAbort!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      rejectAbort = () => reject(signal.reason);
      if (signal.aborted) rejectAbort();
      else signal.addEventListener("abort", rejectAbort, { once: true });
    });
    try {
      return await Promise.race([cancelled, (async () => {
        signal.throwIfAborted();
        const agent = runtime?.getAgent(ctx.agentId);
        if (!runtime || !agent) throw new McpAppsError("unknown_agent", "Unknown MCP App agent");
        const server = mergedForAgent(agent, runtime.getConfig())?.loaded.servers.find((entry) => entry.name === serverName);
        if (!server) throw new McpAppsError("unknown_server", "Unknown or disabled MCP server: " + serverName);
        const pending = getManager(key, ctx.agentId, [server], "call", ctx.userId, false, signal, true);
        void pending.then((connected) => { if (signal.aborted) void connected.close().catch(() => {}); }).catch(() => {});
        manager = await pending;
        signal.throwIfAborted();
        return operation(manager, signal);
      })()]);
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      if (error instanceof McpAppsError) throw error;
      if (error instanceof OAuthConnectionRequired) {
        const reason = error.reason === "not_connected" ? "not_connected" : "needs_reconnect";
        throw new McpAppsError(reason, error.message, extensionHub(ctx.agentId));
      }
      throw new McpAppsError("upstream", error instanceof Error ? error.message : String(error));
    } finally {
      clearTimeout(timer);
      ctx.signal?.removeEventListener("abort", abort);
      signal.removeEventListener("abort", rejectAbort);
      managers.delete(key);
      if (manager) void manager.close().catch(() => {});
    }
  }

  return {
  ...baseExtension,
  mcpApps: {
    callTool(ctx: McpAppsContext, server: string, tool: string, args: Record<string, unknown>) {
      return runApp(ctx, server, 25_000, async (manager, signal) => {
        const catalog = await manager.listTools({ signal });
        signal.throwIfAborted();
        const definition = catalog.find((entry) => entry.server === server && entry.name === tool);
        if (!definition) throw new McpAppsError("unknown_tool", "Unknown MCP App tool: " + tool);
        if (!definition.visibility.includes("app")) throw new McpAppsError("not_app_visible", "MCP tool is not app-visible: " + tool);
        return await manager.invokeTool(server, tool, args, { signal }) as Record<string, unknown>;
      });
    },
    readResource(ctx: McpAppsContext, server: string, uri: string) {
      return runApp(ctx, server, 10_000, (manager, signal) => manager.readResource(server, uri, { signal }));
    },
  } satisfies McpApps,
  async start(ctx: McpRuntime) {
    runtime = ctx;
    const redirectUri = resolveOAuthRedirectUri(ctx.getConfig());
    oauth = new McpOAuthStore(ctx.getDataDir(), redirectUri, ctx.credentials, (agentId, name) => {
      let server: McpServerConfig | undefined;
      try { server = loadedForAgent(agentId)?.servers.find((item) => item.name === name); } catch { return undefined; }
      return server?.type === "http" ? { url: server.url, clientId: server.oauth?.clientId } : undefined;
    }, buildOAuthClientMetadata(redirectUri)?.url);
    connect = ctx.credentialConnect;
    resolveIcon = createIconResolver(ctx.getDataDir());
    unregister = connect?.registerOAuthConnector("mcp", async ({ agentId, userId, actorEmail, impersonatorUserId, targetId, onComplete }) => {
      const server = loadedForAgent(agentId)?.servers.find((item) => item.name === targetId);
      if (!server || server.type !== "http" || server.headers || !oauth) throw new Error("Unknown OAuth MCP server");
      return (await oauth.begin(agentId, server.name, server.url, server.oauth, { type: "personal", userId }, onComplete, { actorUserId: userId, actorEmail, impersonatorUserId })).authorizationUrl;
    });
  },
  registerRoutes(app: RouteApp) {
    app.get("/mcp/oauth/client-metadata.json", async (c) => {
      const metadata = runtime && buildOAuthClientMetadata(resolveOAuthRedirectUri(runtime.getConfig()));
      return metadata ? c.json(metadata.document) : c.text("Not found", 404);
    });
    function actor(c: RouteContext): AuditActor {
      const auth = c.get?.("multiUserAuthContext");
      if (!isRecord(auth)) return {};
      const user = isRecord(auth.user) ? auth.user : {};
      const impersonator = isRecord(auth.impersonator) ? auth.impersonator : {};
      return {
        actorUserId: typeof user.id === "string" ? user.id : undefined,
        actorEmail: typeof user.email === "string" ? user.email : undefined,
        impersonatorUserId: typeof impersonator.id === "string" ? impersonator.id : undefined,
      };
    }
    function audit(entry: AuditEntry): void {
      try { runtime?.audit?.record(entry); }
      catch { console.warn("[mcp] Failed to record settings audit"); }
    }
    function multiUserEnabled(): boolean {
      const config = runtime?.getConfig().extensions?.multiUser;
      return isRecord(config) && config.enabled === true;
    }
    function userId(c: RouteContext): string | undefined {
      const auth = c.get?.("multiUserAuthContext");
      return isRecord(auth) && isRecord(auth.user) && typeof auth.user.id === "string" ? auth.user.id : undefined;
    }
    /** 401 response when multi-user is enabled and the request has no user; undefined otherwise. */
    function authRequired(c: RouteContext): unknown {
      return multiUserEnabled() && !userId(c) ? c.text("Authentication required", 401) : undefined;
    }
    /** Shared MCP config and team OAuth grants require management of the agent. */
    function canConfigureTeam(c: RouteContext): boolean {
      return !multiUserEnabled() || c.get?.("mcpCanManageAgent") === true;
    }
    function isSuperadmin(c: RouteContext): boolean {
      if (!multiUserEnabled()) return true;
      const auth = c.get?.("multiUserAuthContext");
      const role = isRecord(auth) && isRecord(auth.user) ? auth.user.role : undefined;
      return (Array.isArray(role) ? role : [role]).includes("superadmin");
    }
    const capText = (value: unknown, max: number) => typeof value === "string" ? value.trim().slice(0, max) : undefined;
    /** Sets or clears (empty) only the yoplai label fields present in `input`. */
    function applyLabel(entry: Record<string, unknown>, input: Record<string, unknown>): void {
      for (const [field, max] of [["displayName", 100], ["description", 500]] as const) {
        if (!(field in input)) continue;
        const value = capText(input[field], max);
        if (value) entry[field] = value; else delete entry[field];
      }
    }
    async function catalogCard(name: string, entry: Record<string, unknown>, cached = false) {
      const url = entry.url as string;
      return { name, url, iconUrl: await cardIcon(url, normalizeServerIcon(entry.serverIcon, url), cached ? resolveIcon?.cached(url) : resolveIcon?.(url)), ...(typeof entry.displayName === "string" ? { displayName: entry.displayName } : {}), ...(typeof entry.description === "string" ? { description: entry.description } : {}) };
    }
    /** Catalog routes are superadmin-only; returns an error response or undefined when allowed. */
    function catalogDenied(c: RouteContext) {
      const unauthenticated = authRequired(c);
      if (unauthenticated) return unauthenticated;
      return isSuperadmin(c) ? undefined : c.text("Superadmin access required", 403);
    }
    function requestedScope(c: RouteContext): CredentialScope | undefined {
      const id = userId(c);
      if (c.req.query("scope") === "team" && (id || !multiUserEnabled())) return { type: "team" };
      if (!id) return undefined;
      if (c.req.query("scope") === "personal") return { type: "personal", userId: id };
      return undefined;
    }
    /** A usable personal grant shared from another agent needs no new authorization. */
    async function hasUsablePersonalGrant(agentId: string, name: string, scope: CredentialScope, url: string): Promise<boolean> {
      const grant = scope.type === "personal" ? await oauth?.read(agentId, name, scope, { url }) : undefined;
      return !!grant && grant.state !== "needs_reconnect";
    }
    // One config change per agent at a time: each reads mcp.json, awaits the env hook, then writes it back.
    const configLocks = new Map<string, Promise<unknown>>();
    async function withConfigLock<T>(agentId: string, run: () => Promise<T>): Promise<T> {
      const previous = configLocks.get(agentId) ?? Promise.resolve();
      const next = previous.catch(() => undefined).then(run);
      configLocks.set(agentId, next);
      try { return await next; }
      finally { if (configLocks.get(agentId) === next) configLocks.delete(agentId); }
    }
    /** Writes the secret to the agent `.env` first, then runs the mcp.json write; a failed write puts the `.env` back. */
    async function writeSecretThenConfig(agentId: string, agentDir: string, envName: string, value: string, writeConfig: () => void): Promise<void> {
      const updateEnv = runtime?.updateAgentEnv;
      if (!updateEnv) throw new Error(NO_ENV_HOOK);
      const previous = readEnvFile(path.join(agentDir, ".env"))[envName];
      await updateEnv.call(runtime, agentId, { set: { [envName]: value } });
      try { writeConfig(); }
      catch (error) {
        try { await updateEnv.call(runtime, agentId, previous === undefined ? { remove: [envName] } : { set: { [envName]: previous } }); }
        catch { console.warn(`[mcp] Failed to restore ${envName} in the agent .env`); }
        throw error;
      }
    }
    /** A leftover unreferenced var is harmless, so a failed removal is only logged. */
    async function dropSecretVar(agentId: string, envName: string): Promise<void> {
      try { await runtime?.updateAgentEnv?.(agentId, { remove: [envName] }); }
      catch { console.warn(`[mcp] Failed to remove ${envName} from the agent .env`); }
    }
    app.get("/mcp/servers/personal-status", async (c) => {
      const agentId = c.req.query("agent");
      if (!agentId || !configForAgent(agentId)) return c.text("Unknown agent", 404);
      const unauthenticated = authRequired(c);
      if (unauthenticated) return unauthenticated;
      let url: URL;
      try { url = new URL(c.req.query("url") ?? ""); }
      catch { return c.text("Invalid MCP server URL", 400); }
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return c.text("MCP server URL must be HTTP or HTTPS without embedded credentials", 400);
      const id = userId(c);
      return c.json({ connected: id ? await hasUsablePersonalGrant(agentId, siteLabel(url.hostname), { type: "personal", userId: id }, url.toString()) : false });
    });
    app.get("/mcp/servers", async (c) => {
      const agentId = c.req.query("agent");
      if (!agentId || !configForAgent(agentId)) return c.text("Unknown agent", 404);
      const unauthenticated = authRequired(c);
      if (unauthenticated) return unauthenticated;
      const agent = runtime?.getAgent(agentId);
      const merged = agent && runtime ? mergedForAgent(agent, runtime.getConfig()) : undefined;
      const name = c.req.query("server");
      const servers = merged ? await Promise.all(merged.all.servers.filter((server) => name === undefined || server.name === name).map((server) => serverCard(agentId, server, userId(c), merged.shared.has(server.name) ? { enabled: merged.enabled.has(server.name) } : undefined, c.req.query("live") === "0" ? "fast" : name !== undefined ? "status" : "default"))) : [];
      return c.json({ servers, canConfigureTeam: canConfigureTeam(c), canEditLabels: isSuperadmin(c) });
    });
    app.post("/mcp/servers", async (c) => {
      const agentId = c.req.query("agent");
      const config = agentId ? configForAgent(agentId) : undefined;
      if (!agentId || !config) return c.text("Unknown agent", 404);
      const unauthenticated = authRequired(c);
      if (unauthenticated) return unauthenticated;
      if (!canConfigureTeam(c)) return c.text("Team configuration is unavailable", 403);
      let input: unknown;
      try { input = await c.req.json?.(); }
      catch { return c.text("Invalid JSON body", 400); }
      if (!isRecord(input) || typeof input.url !== "string" || (input.credentialScope !== "personal" && input.credentialScope !== "team")) return c.text("URL and credentialScope are required", 400);
      let url: URL;
      try { url = new URL(input.url); }
      catch { return c.text("Invalid MCP server URL", 400); }
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return c.text("MCP server URL must be HTTP or HTTPS without embedded credentials", 400);
      const existing = readRawConfig(config.path).mcpServers;
      if (isRecord(existing) && Object.values(existing).some((entry) => isRecord(entry) && typeof entry.url === "string" && sameServerUrl(entry.url, url))) return c.text("This MCP server has already been added.", 409);
      const catalog = catalogServers();
      const taken = (candidate: string) => (isRecord(existing) && Object.hasOwn(existing, candidate)) || Object.hasOwn(catalog, candidate);
      const base = siteLabel(url.hostname);
      let name = base;
      for (let n = 2; taken(name); n++) name = `${base}_${n}`;
      const server: McpServerConfig = { type: "http", name, url: url.toString() };
      let app: { clientId: string; clientSecret?: string } | undefined;
      if (input.oauth !== undefined) {
        const given = input.oauth;
        const secret = isRecord(given) ? given.clientSecret : undefined;
        if (!isRecord(given) || typeof given.clientId !== "string" || !given.clientId.trim() || (secret !== undefined && typeof secret !== "string")) return c.text("oauth needs a clientId and an optional clientSecret string", 400);
        if (typeof secret === "string" && /[\r\n]/.test(secret)) return c.text("Client secret must fit on one line", 400);
        if (secret && !runtime?.updateAgentEnv) return c.text(NO_ENV_HOOK, 400);
        app = { clientId: given.clientId.trim(), ...(secret ? { clientSecret: secret } : {}) };
      }
      const scope: CredentialScope = input.credentialScope === "team" ? { type: "team" } : userId(c) ? { type: "personal", userId: userId(c)! } : { type: "team" };
      if (input.credentialScope === "personal" && scope.type !== "personal") return c.text("Authentication required for personal connection", 401);
      let flow: { state: string; authorizationUrl: string } | undefined;
      const who = actor(c);
      const startFlow = async (staticClient?: { clientId: string; clientSecret?: string }, persist?: () => Promise<void>) => {
        if (!oauth) throw new Error("OAuth is unavailable");
        const store = oauth;
        let timedOut = false;
        const pending = store.begin(agentId, name, server.url, staticClient, scope, undefined, who, returnPath(input.returnTo), persist);
        void pending.then((late) => { if (timedOut) store.cancel(late.state); }).catch(() => {});
        try {
          return await withTimeout(pending, 30_000, "MCP OAuth authorization timed out");
        } catch (error) {
          timedOut = true;
          throw error;
        }
      };
      try {
        if (app) {
          // An explicit OAuth app never falls back to a plain add: nothing is saved without a good sign-in.
          if (!await isOAuthServer(agentId, server, userId(c))) return c.text("This server does not ask for an OAuth sign-in, so it needs no OAuth app. Add it without one.", 400);
          const chosen = app;
          const agentDir = resolveAgentDir(config.agent)!;
          // Nothing is saved until the sign-in succeeds: the callback runs this after the code exchange.
          const persist = () => withConfigLock(agentId, async () => {
            const root = readRawConfig(config.path);
            const servers = root.mcpServers as Record<string, unknown>;
            if (Object.hasOwn(servers, name) || Object.hasOwn(catalogServers(), name) || Object.values(servers).some((entry) => isRecord(entry) && typeof entry.url === "string" && sameServerUrl(entry.url, url))) throw new Error("This MCP server has already been added.");
            const entry: Record<string, unknown> = { url: server.url, yoplaiManaged: true, oauth: { clientId: chosen.clientId } };
            const write = () => { servers[name] = entry; writeRawConfig(config.path, root); };
            if (chosen.clientSecret) {
              const envName = deriveSecretEnvName(name, servers);
              (entry.oauth as Record<string, unknown>).clientSecret = `\${${envName}}`;
              await writeSecretThenConfig(agentId, agentDir, envName, chosen.clientSecret, write);
            } else write();
            await resetManagers(agentId);
            audit({ ...who, action: "mcp.server.add", agentId, targetType: "mcp", targetId: name, scope: scope.type, changes: [{ field: "mcpServers", secret: "set" }, ...(chosen.clientSecret ? [{ field: "oauth.clientSecret", secret: "set" as const }] : [])] });
          });
          flow = await startFlow({ clientId: chosen.clientId, ...(chosen.clientSecret ? { clientSecret: chosen.clientSecret } : {}) }, persist);
          return c.json({ server: { name, url: server.url, type: "http", auth: "oauth", state: "disconnected", readOnly: false }, authorizationUrl: flow.authorizationUrl });
        }
        if (!app && !await hasUsablePersonalGrant(agentId, name, scope, server.url) && await isOAuthServer(agentId, server, userId(c))) flow = await startFlow();
        await withConfigLock(agentId, async () => {
          const root = readRawConfig(config.path);
          const servers = root.mcpServers as Record<string, unknown>;
          if (Object.hasOwn(servers, name)) throw new Error("MCP server name collision; retry adding the server");
          servers[name] = { url: server.url, yoplaiManaged: true };
          writeRawConfig(config.path, root);
        });
        await resetManagers(agentId);
        audit({ ...actor(c), action: "mcp.server.add", agentId, targetType: "mcp", targetId: name, scope: scope.type, changes: [{ field: "mcpServers", secret: "set" }] });
        return c.json({ server: await serverCard(agentId, server, userId(c)), ...(flow ? { authorizationUrl: flow.authorizationUrl } : {}) });
      } catch (error) {
        if (flow) oauth?.cancel(flow.state);
        if (error instanceof OAuthClientRequiredError) {
          const known = knownServer(server.url);
          const label = known?.title;
          // Cached or built-in only: this answer must never wait on an icon request.
          const iconUrl = dataIcon(resolveIcon?.cached(server.url)) ?? dataIcon(known?.iconUrl);
          return c.json({ error: "oauth_client_required", message: error.message, name, redirectUri: resolveOAuthRedirectUri(runtime!.getConfig()), ...(label ? { displayName: label } : {}), ...(iconUrl ? { iconUrl } : {}) }, 422);
        }
        return c.text(error instanceof Error ? error.message : "Unable to add MCP server", 400);
      }
    });
    app.get("/mcp/catalog", async (c) => {
      const denied = catalogDenied(c);
      if (denied) return denied;
      const servers = await Promise.all(Object.entries(catalogServers()).map(([name, entry]) => catalogCard(name, entry)));
      return c.json({ servers });
    });
    app.post("/mcp/catalog", async (c) => {
      const denied = catalogDenied(c);
      if (denied) return denied;
      let input: unknown;
      try { input = await c.req.json?.(); }
      catch { return c.text("Invalid JSON body", 400); }
      if (!isRecord(input) || typeof input.url !== "string") return c.text("URL is required", 400);
      for (const field of ["command", "args", "env"]) if (field in input) return c.text(`"${field}" is not allowed; only HTTP servers can be shared`, 400);
      let url: URL;
      try { url = new URL(input.url); }
      catch { return c.text("Invalid MCP server URL", 400); }
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return c.text("MCP server URL must be HTTP or HTTPS without embedded credentials", 400);
      try {
        const root = readRawConfig(catalogPath());
        const servers = root.mcpServers as Record<string, unknown>;
        if (Object.values(servers).some((entry) => isRecord(entry) && typeof entry.url === "string" && sameServerUrl(entry.url, url))) return c.text("This MCP server is already in the catalog.", 409);
        const base = siteLabel(url.hostname);
        let name = base;
        for (let n = 2; Object.hasOwn(servers, name); n++) name = `${base}_${n}`;
        const entry: Record<string, unknown> = { url: url.toString() };
        applyLabel(entry, input);
        servers[name] = entry;
        fs.mkdirSync(path.dirname(catalogPath()), { recursive: true });
        writeRawConfig(catalogPath(), root);
        await resetManagers();
        audit({ ...actor(c), action: "mcp.server.add", agentId: "*", targetType: "mcp", targetId: name, scope: "team", changes: [{ field: "catalog", secret: "set" }] });
        return c.json({ server: await catalogCard(name, entry) });
      } catch (error) {
        return c.text(error instanceof Error ? error.message : "Unable to add catalog server", 400);
      }
    });
    app.post("/mcp/catalog/icon/refresh", async (c) => {
      const denied = catalogDenied(c);
      if (denied) return denied;
      const name = c.req.query("server");
      const entry = name ? catalogServers()[name] : undefined;
      if (!name || !entry) return c.text("Unknown catalog server", 404);
      const server = parseMcpConfig(JSON.stringify({ mcpServers: { [name]: entry } }), processEnvRecord()).servers[0];
      if (!server || server.type !== "http") return c.text("Invalid HTTP catalog server", 400);
      const before = await catalogCard(name, entry, true);
      const controller = new AbortController();
      const manager = new McpClientManager([server], { clientFactory, statusOnly: true, throwOnError: true, signal: controller.signal });
      let notConnected = false;
      let error: string | undefined;
      let saveError: string | undefined;
      let reportedIcon: string | undefined;
      try {
        await withTimeout(manager.connect(), 10_000, "MCP server status timed out");
        if (manager.hasClient(name)) reportedIcon = normalizeServerIcon(manager.getServerIcons(name), server.url);
        notConnected = manager.getErrors().some((error) => error.category === "authentication");
      } catch (failure) {
        controller.abort(failure);
        notConnected = classifyMcpError(failure) === "authentication";
        if (!notConnected) error = failure instanceof Error ? failure.message : String(failure);
      } finally {
        void manager.close().catch(() => {});
      }
      const savedIcon = normalizeServerIcon(entry.serverIcon, server.url);
      const icon = await inlineIcon(reportedIcon) ?? (reportedIcon === savedIcon ? undefined : await inlineIcon(savedIcon));
      if (icon && icon !== savedIcon) saveError = saveServerIcon(catalogPath(), name, icon, true);
      await resolveIcon?.refresh(server.url);
      const card = await catalogCard(name, catalogServers()[name] ?? entry, true);
      if (saveError) error = saveError;
      const status = notConnected ? "not_connected" : saveError ? "save_failed" : error ? "unreachable" : before.iconUrl !== card.iconUrl ? "updated" : "unchanged";
      audit({ ...actor(c), action: "mcp.server.update", agentId: "*", targetType: "mcp", targetId: name, scope: "team", changes: [{ field: "icon", secret: "set" }] });
      return c.json({ status, server: card, ...(error ? { error } : {}) });
    });
    app.post("/mcp/catalog/update", async (c) => {
      const denied = catalogDenied(c);
      if (denied) return denied;
      const name = c.req.query("server");
      let input: unknown;
      try { input = await c.req.json?.(); }
      catch { return c.text("Invalid JSON body", 400); }
      if (!name || !isRecord(input)) return c.text("Server and label are required", 400);
      try {
        const root = readRawConfig(catalogPath());
        const entry = (root.mcpServers as Record<string, unknown>)[name];
        if (!Object.hasOwn(root.mcpServers as object, name) || !isRecord(entry)) return c.text("Unknown catalog server", 404);
        applyLabel(entry, input);
        writeRawConfig(catalogPath(), root);
        audit({ ...actor(c), action: "mcp.server.update", agentId: "*", targetType: "mcp", targetId: name, scope: "team", changes: [{ field: "catalog", secret: "set" }] });
        return c.json({ server: await catalogCard(name, entry) });
      } catch (error) {
        return c.text(error instanceof Error ? error.message : "Unable to update catalog server", 400);
      }
    });
    app.post("/mcp/catalog/remove", async (c) => {
      const denied = catalogDenied(c);
      if (denied) return denied;
      const name = c.req.query("server");
      try {
        const root = readRawConfig(catalogPath());
        const servers = root.mcpServers as Record<string, unknown>;
        if (!name || !Object.hasOwn(servers, name)) return c.text("Unknown catalog server", 404);
        delete servers[name];
        writeRawConfig(catalogPath(), root);
        // A later server reusing this key must be opted in afresh.
        for (const { id } of runtime?.getConfig().agents ?? []) {
          const config = configForAgent(id);
          if (!config || !fs.existsSync(config.path)) continue;
          const agentRoot = readRawConfig(config.path);
          if (!Array.isArray(agentRoot.sharedServers) || !agentRoot.sharedServers.includes(name)) continue;
          agentRoot.sharedServers = agentRoot.sharedServers.filter((item) => item !== name);
          writeRawConfig(config.path, agentRoot);
        }
        await resetManagers();
        audit({ ...actor(c), action: "mcp.server.remove", agentId: "*", targetType: "mcp", targetId: name, scope: "team", changes: [{ field: "catalog", secret: "removed" }] });
        return c.json({ ok: true });
      } catch (error) {
        return c.text(error instanceof Error ? error.message : "Unable to remove catalog server", 400);
      }
    });
    app.post("/mcp/servers/shared", async (c) => {
      const agentId = c.req.query("agent");
      const name = c.req.query("server");
      const config = agentId ? configForAgent(agentId) : undefined;
      if (!agentId || !name || !config) return c.text("Unknown agent or server", 404);
      const unauthenticated = authRequired(c);
      if (unauthenticated) return unauthenticated;
      if (!canConfigureTeam(c)) return c.text("Team configuration is unavailable", 403);
      let input: unknown;
      try { input = await c.req.json?.(); }
      catch { return c.text("Invalid JSON body", 400); }
      if (!isRecord(input) || typeof input.enabled !== "boolean") return c.text("enabled is required", 400);
      try {
        const merged = mergedForAgent(config.agent, runtime!.getConfig());
        const server = merged?.all.servers.find((item) => item.name === name);
        if (!merged || !server || !merged.shared.has(name)) return c.text("Unknown shared MCP server", 404);
        await withConfigLock(agentId, async () => {
          const root = readRawConfig(config.path);
          const list = (Array.isArray(root.sharedServers) ? root.sharedServers : []).filter((item) => item !== name);
          if (input.enabled) list.push(name);
          root.sharedServers = list;
          fs.mkdirSync(path.dirname(config.path), { recursive: true });
          writeRawConfig(config.path, root);
        });
        await resetManagers(agentId);
        audit({ ...actor(c), action: input.enabled ? "mcp.server.enable" : "mcp.server.disable", agentId, targetType: "mcp", targetId: name, scope: "team", changes: [{ field: "sharedServers", secret: input.enabled ? "set" : "removed" }] });
        return c.json({ server: await serverCard(agentId, server, userId(c), { enabled: input.enabled }) });
      } catch (error) {
        return c.text(error instanceof Error ? error.message : "Unable to update shared MCP server", 400);
      }
    });
    app.post("/mcp/servers/icon/refresh", async (c) => {
      const agentId = c.req.query("agent");
      const name = c.req.query("server");
      const agent = agentId ? runtime?.getAgent(agentId) : undefined;
      if (!agentId || !agent || !runtime) return c.text("Unknown agent", 404);
      const unauthenticated = authRequired(c);
      if (unauthenticated) return unauthenticated;
      if (!canConfigureTeam(c)) return c.text("Team configuration is unavailable", 403);
      const merged = mergedForAgent(agent, runtime.getConfig());
      const server = merged?.all.servers.find((item) => item.name === name);
      if (!server || merged?.shared.has(server.name)) return c.text("Unknown user MCP server", 404);
      if (server.type !== "http") return c.text("Only HTTP server icons can be refreshed", 400);
      const before = await serverCard(agentId, server, userId(c), undefined, "fast");
      if (!server.headers && await isOAuthServer(agentId, server, userId(c), false)) {
        const grant = await oauth?.resolve(agentId, server.name, userId(c));
        if (!grant || grant.connection.state === "needs_reconnect" || !grant.connection.tokens.access_token
          || (grant.connection.expiresAt && Date.parse(grant.connection.expiresAt) <= Date.now() && !grant.connection.tokens.refresh_token)) return c.json({ status: "not_connected", server: before });
      }
      const card = await serverCard(agentId, server, userId(c), undefined, "status", true);
      const notConnected = card.auth === "oauth" && (card.state === "needs_reconnect" || (card.personalState !== "connected" && card.teamState !== "connected"));
      // Hand-edited entries are never written, so a changed live icon is "not_saved", never "updated".
      // A failed write keeps the old icon on the card and reports "save_failed", never "updated".
      const { iconSaveError, ...saved } = card;
      const status = notConnected ? "not_connected" : card.state === "unreachable" ? "unreachable" : iconSaveError ? "save_failed" : before.iconUrl === card.iconUrl ? "unchanged" : card.readOnly ? "not_saved" : "updated";
      audit({ ...actor(c), action: "mcp.server.update", agentId, targetType: "mcp", targetId: server.name, scope: "team", changes: [{ field: "icon", secret: "set" }] });
      return c.json({ status, server: saved, ...(iconSaveError ? { error: iconSaveError } : {}) });
    });
    app.post("/mcp/servers/label", async (c) => {
      const agentId = c.req.query("agent");
      const name = c.req.query("server");
      const config = agentId ? configForAgent(agentId) : undefined;
      if (!agentId || !name || !config) return c.text("Unknown agent or server", 404);
      const unauthenticated = authRequired(c);
      if (unauthenticated) return unauthenticated;
      if (!isSuperadmin(c)) return c.text("Superadmin access required", 403);
      let input: unknown;
      try { input = await c.req.json?.(); }
      catch { return c.text("Invalid JSON body", 400); }
      if (!isRecord(input)) return c.text("displayName or description is required", 400);
      try {
        const missing = await withConfigLock(agentId, async () => {
          const root = readRawConfig(config.path);
          const servers = root.mcpServers as Record<string, unknown>;
          const entry = Object.hasOwn(servers, name) ? servers[name] : undefined;
          if (!isRecord(entry)) return true;
          applyLabel(entry, input);
          writeRawConfig(config.path, root);
          return false;
        });
        if (missing) return c.text("Unknown MCP server", 404);
        audit({ ...actor(c), action: "mcp.server.update", agentId, targetType: "mcp", targetId: name, scope: "team", changes: [{ field: "label", secret: "set" }] });
        return c.json({ ok: true });
      } catch (error) {
        return c.text(error instanceof Error ? error.message : "Unable to save MCP server label", 400);
      }
    });
    app.post("/mcp/servers/remove", async (c) => {
      const agentId = c.req.query("agent");
      const name = c.req.query("server");
      const config = agentId ? configForAgent(agentId) : undefined;
      if (!agentId || !name || !config) return c.text("Unknown agent or server", 404);
      const unauthenticated = authRequired(c);
      if (unauthenticated) return unauthenticated;
      if (!canConfigureTeam(c)) return c.text("Team configuration is unavailable", 403);
      try {
        return await withConfigLock(agentId, async () => {
        const root = readRawConfig(config.path);
        const servers = root.mcpServers as Record<string, unknown>;
        if (!Object.hasOwn(servers, name)) return c.text("Unknown MCP server", 404);
        const removed = servers[name];
        delete servers[name];
        writeRawConfig(config.path, root);
        const orphan = orphanedSecretVar(removed, servers);
        if (orphan) await dropSecretVar(agentId, orphan);
        await resetManagers(agentId);
        audit({ ...actor(c), action: "mcp.server.remove", agentId, targetType: "mcp", targetId: name, scope: "team", changes: [{ field: "mcpServers", secret: "removed" }] });
        return c.json({ ok: true });
        });
      } catch (error) {
        return c.text(error instanceof Error ? error.message : "Unable to remove MCP server", 400);
      }
    });
    app.get("/mcp/servers/config", async (c) => {
      const agentId = c.req.query("agent");
      const name = c.req.query("server");
      const config = agentId ? configForAgent(agentId) : undefined;
      if (!agentId || !name || !config) return c.text("Unknown agent or server", 404);
      const unauthenticated = authRequired(c);
      if (unauthenticated) return unauthenticated;
      try {
        const rawServer = readRawConfig(config.path).mcpServers as Record<string, unknown>;
        const server = Object.hasOwn(rawServer, name) ? rawServer[name] : undefined;
        if (!isRecord(server)) return c.text("Unknown MCP server", 404);
        const type = typeof server.command === "string" && typeof server.url !== "string" ? "stdio" : "http";
        return c.json({ name, type, editable: type === "http" && canConfigureTeam(c), config: maskServerConfig(server), ...(type === "http" && runtime ? { oauthRedirectUri: resolveOAuthRedirectUri(runtime.getConfig()) } : {}) });
      } catch (error) {
        return c.text(error instanceof Error ? error.message : "Unable to read MCP server config", 400);
      }
    });
    app.post("/mcp/servers/config", async (c) => {
      const agentId = c.req.query("agent");
      const name = c.req.query("server");
      const config = agentId ? configForAgent(agentId) : undefined;
      if (!agentId || !name || !config) return c.text("Unknown agent or server", 404);
      const unauthenticated = authRequired(c);
      if (unauthenticated) return unauthenticated;
      if (!canConfigureTeam(c)) return c.text("Team configuration is unavailable", 403);
      let input: unknown;
      try { input = await c.req.json?.(); }
      catch { return c.text("Invalid JSON body", 400); }
      if (!isRecord(input) || !("config" in input)) return c.text("config is required", 400);
      try {
        return await withConfigLock(agentId, async () => {
        const root = readRawConfig(config.path);
        const servers = root.mcpServers as Record<string, unknown>;
        const original = Object.hasOwn(servers, name) ? servers[name] : undefined;
        if (!isRecord(original)) return c.text("Unknown MCP server", 404);
        if (typeof original.command === "string" && typeof original.url !== "string") return c.text("stdio MCP servers are read-only", 403);
        const next = validateEditedHttpServer(input.config, original);
        // A kept secret is the stored value; any other string is a new secret and goes to the agent .env, never to mcp.json.
        const submitted = clientSecretOf(next);
        const stored = clientSecretOf(original);
        let envSet: { name: string; value: string } | undefined;
        let secretChange: "set" | "removed" | undefined;
        if (submitted !== undefined && submitted !== stored) {
          if (!runtime?.updateAgentEnv) return c.text(NO_ENV_HOOK, 400);
          if (/[\r\n]/.test(submitted)) return c.text("Client secret must fit on one line", 400);
          const current = secretRefOf(original);
          const shared = Object.entries(servers).some(([key, entry]) => key !== name && secretRefOf(entry) === current);
          const envName = current && OWN_SECRET_NAME.test(current) && !shared ? current : deriveSecretEnvName(name, servers);
          next.oauth = { ...(next.oauth as Record<string, unknown>), clientSecret: `\${${envName}}` };
          envSet = { name: envName, value: submitted };
          secretChange = "set";
        } else if (submitted === undefined && stored !== undefined) secretChange = "removed";
        const write = () => { servers[name] = next; writeRawConfig(config.path, root); };
        if (envSet) await writeSecretThenConfig(agentId, resolveAgentDir(config.agent)!, envSet.name, envSet.value, write);
        else write();
        if (secretChange === "removed") {
          const orphan = orphanedSecretVar(original, servers);
          if (orphan) await dropSecretVar(agentId, orphan);
        }
        await resetManagers(agentId);
        audit({ ...actor(c), action: "mcp.server.update", agentId, targetType: "mcp", targetId: name, scope: "team", changes: [{ field: "mcpServers", secret: "set" }, ...(secretChange ? [{ field: "oauth.clientSecret", secret: secretChange }] : [])] });
        return c.json({ name, type: "http", editable: true, config: maskServerConfig(next), ...(runtime ? { oauthRedirectUri: resolveOAuthRedirectUri(runtime.getConfig()) } : {}) });
        });
      } catch (error) {
        return c.text(error instanceof Error ? error.message : "Unable to save MCP server config", 400);
      }
    });
    app.get("/mcp/oauth/status", async (c) => {
      const scope = requestedScope(c);
      if (!scope) return c.text("Authenticated credential scope required", 400);
      const agent = c.req.query("agent");
      const loaded = agent ? loadedForAgent(agent) : undefined;
      if (!agent || !oauth) return c.json({ servers: [] });
      // A failed add leaves no entry, so its failure is reported without a server row.
      if (!loaded) return c.json({ servers: [], failedAttempts: oauth.failedAttempts(agent, scope) });
      const store = oauth;
      const servers = await Promise.all(loaded.servers.filter((server): server is Extract<McpServerConfig, { type: "http" }> => server.type === "http").map(async (server) => {
        if (server.headers) return { name: server.name, url: server.url, auth: "static", state: "static" };
        if (!await isOAuthServer(agent, server, userId(c))) return { name: server.name, url: server.url, auth: "static", state: "static" };
        const connection = await store.read(agent, server.name, scope);
        const account = connection ? await store.backfillAccount(agent, server.name, server.url, scope, connection, 2_000, { userId: userId(c), path: "status" }) : undefined;
        return { name: server.name, url: server.url, auth: "oauth", state: connection?.state === "needs_reconnect" ? "needs_reconnect" : connection ? "connected" : "disconnected", ...(connection ? { connectedAt: connection.connectedAt, expiresAt: connection.expiresAt, ...(account ? { account } : {}) } : {}) };
      }));
      return c.json({ servers, failedAttempts: store.failedAttempts(agent, scope), canConfigureTeam: canConfigureTeam(c) });
    });
    app.get("/mcp/oauth/authorize", async (c) => {
      const agent = c.req.query("agent");
      const name = c.req.query("server");
      const server = agent && name ? loadedForAgent(agent)?.servers.find((item): item is Extract<McpServerConfig, { type: "http" }> => item.type === "http" && item.name === name) : undefined;
      if (!agent || !server || server.headers || !oauth) return c.text("Unknown OAuth MCP server", 404);
      if (!userId(c) && multiUserEnabled()) return c.text("Authentication required", 401);
      const scope = requestedScope(c);
      const returnTo = returnPath(c.req.query("returnTo"));
      if (!scope) {
        if (c.req.query("scope")) return c.text("Invalid credential scope", 400);
        const base = `/api/mcp/oauth/authorize?agent=${encodeURIComponent(agent)}&server=${encodeURIComponent(server.name)}${returnTo ? `&returnTo=${encodeURIComponent(returnTo)}` : ""}`;
        return c.html(`<!doctype html><title>Connect MCP</title><h1>Who can use this connection?</h1><a href="${base}&scope=personal">Just me</a>${canConfigureTeam(c) ? ` <a href="${base}&scope=team">Whole team</a>` : ""}`);
      }
      if (scope.type === "team" && !canConfigureTeam(c)) return c.text("Team connections are unavailable", 403);
      try { return c.redirect((await oauth.begin(agent, server.name, server.url, server.oauth, scope, undefined, actor(c), returnTo)).authorizationUrl); }
      catch (error) { return c.text(error instanceof Error ? error.message : String(error), 400); }
    });
    app.get("/mcp/oauth/callback", async (c) => {
      const code = c.req.query("code"); const state = c.req.query("state"); const error = c.req.query("error");
      if (!code || !state || !oauth || error) {
        const flow = state ? oauth?.fail(state, error) : undefined;
        return oauthResult(c, flow, false, error ? `OAuth connection failed: ${error}` : "OAuth connection failed");
      }
      try {
        const flow = await oauth.finish(state, code, (connected) => audit({ ...(connected.actor ?? actor(c)), action: "mcp.connect", agentId: connected.agent, targetType: "mcp", targetId: connected.server, scope: connected.scope.type, changes: [{ field: "credentials", secret: "set" }] }));
        oauthServers.add(`${flow.agent}:${flow.server}`);
        await resetManagers(flow.agent);
        return oauthResult(c, flow, true, "MCP server connected");
      }
      catch (error) { return oauthResult(c, error instanceof McpOAuthFlowError ? error.flow : undefined, false, error instanceof Error ? error.message : "OAuth connection failed"); }
    });
    app.post("/mcp/oauth/disconnect", async (c) => {
      const scope = requestedScope(c);
      if (!scope) return c.text("Authenticated credential scope required", 400);
      if (scope.type === "team" && !canConfigureTeam(c)) return c.text("Team connections are unavailable", 403);
      const agent = c.req.query("agent"); const name = c.req.query("server");
      if (!agent || !name || !oauth) return c.json({ ok: true });
      if (await oauth.disconnect(agent, name, scope)) {
        audit({ ...actor(c), action: "mcp.disconnect", agentId: agent, targetType: "mcp", targetId: name, scope: scope.type, changes: [{ field: "credentials", secret: "removed" }] });
      }
      oauthServers.add(`${agent}:${name}`);
      await resetManagers(agent);
      return c.json({ ok: true });
    });
  },
  getSystemPromptContributions(agent: AgentLike, context?: { config: { extensions?: Record<string, unknown> } }) {
    if (!context) return undefined;
    try { return mergedForAgent(agent, context.config) ? [baseExtension.systemPrompt] : undefined; } catch { return [baseExtension.systemPrompt]; }
  },
  validateAgentConfigs(config: { agents: AgentLike[]; extensions?: Record<string, unknown> }) {
    for (const agent of config.agents) warnLegacyLocation(agent, config);
    return { valid: true, errors: [] };
  },
  async stop() {
    unregister?.();
    unregister = undefined;
    connect = undefined;
    oauthProbeResults.clear();
    oauthProbes.clear();
    oauthServers.clear();
    for (const timer of retired.values()) clearTimeout(timer);
    for (const session of callSessions.values()) clearTimeout(session.idle);
    const draining = [...drainingCallSessions].flatMap((session) => session.manager ? [session.manager] : []);
    drainingCallSessions.clear();
    const pending = [...managers.values(), ...retired.keys(), ...draining];
    managers.clear();
    toolListKeys.clear();
    retired.clear();
    callSessions.clear();
    await Promise.all(pending.map((manager) => manager.then((resolved) => resolved.close(), () => {})));
    loggedStates.clear();
    loggedConfigErrors.clear();
    warnedLegacyLocations.clear();
    await baseExtension.stop();
  },
  async getAgentTools(agent: AgentLike, context?: { userId?: string; config: { extensions?: Record<string, unknown>; env?: Record<string, string> } }) {
    if (!context) return [];
    const merged = mergedForAgent(agent, context.config);
    if (!merged) return [];
    const { configPath } = merged;
    const revision = merged.fingerprint;
    const loaded = merged.loaded;
    logConfigErrors(loaded, agent.id, configPath, revision, context.userId);
    const managerKey = `${agent.id}:${configPath}:${revision}:${context.userId ?? "anonymous"}`;
    toolListKeys.add(managerKey);
    const manager = await getManager(managerKey, agent.id, loaded.servers, "tools", context.userId);
    const definitions = await manager.listTools();
    const tools = adaptMcpTools(definitions, manager);
    const namespaceForServer = (name: string) => {
      const server = loaded.servers.find((entry) => entry.name === name);
      const info = manager.getServerInfo(name);
      const displayName = trimValue(server?.displayName) ?? info.title;
      const description = trimValue(server?.description) ?? info.description;
      const instructions = manager.getInstructions(name);
      return {
        name: sanitizeSegment(name),
        ...(displayName ? { displayName } : {}),
        ...(description ? { description: description.slice(0, 500) } : {}),
        ...(instructions ? { instructions: instructions.slice(0, 4000) } : {}),
      };
    };
    const connectedTools = tools.map((tool, index) => ({ tool, definition: definitions[index]! }))
      .filter(({ definition }) => definition.visibility.includes("model"))
      .map(({ tool, definition }) => ({
      name: tool.name,
      mcp: tool.mcp,
      namespace: namespaceForServer(definition.server),
      description: tool.description,
      parameters: tool.jsonSchemaParameters ?? {},
      outputSchema: zodToJsonSchema(tool.outputSchema!, { $refStrategy: "none" }) as Record<string, unknown>,
      execute: async (params: unknown, execution?: { userId?: string; signal?: AbortSignal }) => {
        let now: string | undefined;
        try { now = mergedForAgent(agent, context.config)?.fingerprint; } catch { /* treated as changed */ }
        if (now !== revision) {
          return { connected: false, provider: "mcp", reason: "configuration_changed", message: "MCP server settings changed. Reload the agent's tools." };
        }
        const target = loaded.servers.find((server) => server.name === definition.server)!;
        if (target.type !== "http" || target.headers || !await isOAuthServer(agent.id, target, execution?.userId)) return tool.execute(params, execution);
        const requester = execution?.userId;
        const matches = (entry: McpToolDefinition) => entry.name === definition.name && entry.server === definition.server;
        /** `ok` is false when the tool could not be called, so the connection is not worth keeping. */
        const call = async (manager: McpClientManager, catalog: McpToolDefinition[]): Promise<{ ok: boolean; result: unknown }> => {
          const current = catalog.find(matches);
          if (current) return { ok: true, result: await connectResponse(target.name, execution, await manager.invokeTool(current.server, current.name, params, { signal: execution?.signal })) };
          const errors = manager.getErrors().filter((error) => error.server === target.name);
          if (errors.some((error) => error.auth)) return { ok: false, result: await connectResponse(target.name, execution, { isError: true, connected: false, provider: "mcp", reason: "not_connected", message: "Connect this MCP server from the agent's extensions.", authorizeUrl: extensionHub(agent.id) }) };
          const upstream = errors[0] ? ` (${sanitizeMessage(errors[0].message)})` : "";
          return { ok: false, result: { isError: true, provider: "mcp", server: target.name, reason: "unavailable", message: `${target.name} is temporarily unavailable${upstream}. Retry later or continue without it.` } };
        };
        const credential = await callCredential(agent.id, target.name, requester);
        if (!credential) {
          const key = `${agent.id}:${configPath}:${requester ?? "anonymous"}:${crypto.randomUUID()}`;
          const fresh = await getManager(key, agent.id, [target], "call", requester);
          try { return (await call(fresh, await fresh.listTools())).result; }
          finally { managers.delete(key); await fresh.close(); }
        }
        const key = callSessionKey(agent.id, configPath, revision, requester, target.name, credential);
        for (let attempt = 1; ; attempt++) {
          const session = holdCallSession(key);
          const reused = session.manager !== undefined;
          let healthy = false;
          try {
            session.manager ??= getManager(key, agent.id, [target], "call", requester);
            const manager = await session.manager;
            await manager.connect();
            if (!manager.hasClient(target.name)) session.tools = undefined;
            const listed = session.tools !== undefined;
            let catalog = await (session.tools ??= manager.listTools());
            // The agent's tool list may be newer than this session's catalog.
            if (listed && !catalog.some(matches)) catalog = await (session.tools = manager.listTools());
            const outcome = await call(manager, catalog);
            healthy = outcome.ok && !(isRecord(outcome.result) && outcome.result.connected === false);
            return outcome.result;
          } catch (error) {
            healthy = execution?.signal?.aborted === true;
            session.tools = undefined;
            // An idle session the server already closed: the call was not processed, send it on a new one.
            if (reused && attempt === 1 && isSessionGone(error)) continue;
            throw error;
          } finally {
            releaseCallSession(key, session, healthy);
          }
        }
      },
    }));
    const disconnected = await Promise.all(loaded.servers.filter((server): server is Extract<McpServerConfig, { type: "http" }> => server.type === "http" && !server.headers).map(async (server) => {
      if (!await isOAuthServer(agent.id, server, context.userId) || await oauth?.accessToken(agent.id, server.name, 60_000, context.userId, undefined, "tools")) return undefined;
      return {
        name: `mcp__${sanitizeSegment(server.name)}__not_connected`,
        namespace: namespaceForServer(server.name),
        description: `Connect ${server.name} from the agent's extensions before using its tools.`,
        parameters: { type: "object", properties: {}, additionalProperties: false },
        outputSchema: zodToJsonSchema(McpCallToolResultSchema, { $refStrategy: "none" }) as Record<string, unknown>,
        execute: async (_params: unknown, execution?: { userId?: string; signal?: AbortSignal }) => connectResponse(server.name, execution, { isError: true, connected: false, provider: "mcp", server: server.name, reason: "not_connected", message: `${server.name} is not connected. Connect it from the agent's extensions.`, authorizeUrl: extensionHub(agent.id) }),
      };
    }));
    return [...connectedTools, ...disconnected.filter((tool): tool is NonNullable<typeof tool> => Boolean(tool))];
  },
  };
}

export default createMcpExtension();

export { parseMcpConfig, loadMcpConfigFile } from "./loader.js";
export { McpClientManager } from "./client-manager.js";
export { adaptMcpTools, getMcpExtensionToolName } from "./tool-adapter.js";
