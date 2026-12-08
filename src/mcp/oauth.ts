import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { raceTimeout, withTimeout } from "./timeout.js";

import {
  discoverOAuthServerInfo,
  discoverAuthorizationServerMetadata,
  discoverOAuthProtectedResourceMetadata,
  exchangeAuthorization,
  refreshAuthorization,
  registerClient,
  startAuthorization,
} from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthClientInformationFull, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";

import { resolveAccountLabel } from "./account.js";
import type { McpStaticOAuthClient } from "./loader.js";
import type { McpTokenResult } from "./client-manager.js";
import { classifyMcpError } from "./errors.js";
import { checkGatewayReachability } from "./gateway-reachability.js";
import { logMcpRefresh, logMcpUnavailable, type McpLogContext, type McpLogPath } from "./logging.js";

export type CredentialScope = { type: "team" } | { type: "personal"; userId: string };
export interface CredentialKey { agentId: string; integration: string; scope: CredentialScope }
export interface ScopedCredentials {
  get<T>(key: CredentialKey): T | undefined;
  save<T>(key: CredentialKey, payload: T): T;
  delete(key: CredentialKey): void;
  resolve<T>(request: { agentId: string; integration: string; requesterUserId?: string; connectUrl: string }): { connected: true; payload: T; scope: CredentialScope } | { connected: false; reason: "not_connected"; connectUrl: string };
}
const TEAM: CredentialScope = { type: "team" };
// Personal grants follow the user across agents, so they live under a fixed agent id.
const SHARED_AGENT = "_shared";

export interface McpServerIdentity { url: string; clientId?: string }
export type ServerIdentityResolver = (agent: string, server: string) => McpServerIdentity | undefined;

/** Normalized URL (lowercase scheme/host, default port and trailing slash dropped) plus the static OAuth client id. */
function identityOf({ url, clientId }: McpServerIdentity): string {
  const parsed = new URL(url);
  const normalized = `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, "")}${parsed.search}`;
  return clientId ? `${normalized}#${clientId}` : normalized;
}

/** RFC 9728 lookup using the same SDK discovery as `begin()`; true when the resource lists authorization servers. */
export async function hasProtectedResourceAuthServers(url: string, signal?: AbortSignal): Promise<boolean> {
  try {
    const metadata = await discoverOAuthProtectedResourceMetadata(url, undefined, (input, init) => {
      signal?.throwIfAborted();
      return (signal ? fetch : oauthFetch)(input, { ...init, signal: signal && init?.signal ? AbortSignal.any([signal, init.signal]) : signal ?? init?.signal });
    });
    signal?.throwIfAborted();
    return (metadata.authorization_servers?.length ?? 0) > 0;
  } catch {
    signal?.throwIfAborted();
    // Missing or malformed metadata gives no OAuth evidence.
    return false;
  }
}

export type OAuthState = "connected" | "disconnected" | "needs_reconnect";

export interface OAuthConnection {
  client: OAuthClientInformationFull;
  clientSource?: "cimd";
  tokens: OAuthTokens;
  connectedAt: string;
  issuedAt?: string;
  authorizationServerUrl: string;
  expiresAt?: string;
  state?: OAuthState;
  /** Email or name of the connected account, when the provider reveals it. */
  account?: string;
  /** Normalized url+clientId the grant was issued for; a different current identity invalidates it. */
  identity?: string;
}

export interface AuditActor {
  actorUserId?: string;
  actorEmail?: string;
  impersonatorUserId?: string;
}

interface Tombstone { tombstone: true; deletedAt: string }

export interface PendingOAuthFlow {
  returnTo?: string;
  actor?: AuditActor;
  onComplete?: (targetId: string) => Promise<void>;
  scope: CredentialScope;
  agent: string;
  server: string;
  url: string;
  identity: McpServerIdentity;
  codeVerifier: string;
  createdAt: number;
  client: OAuthClientInformationFull;
  clientSource?: "cimd";
  /** Runs after the code exchange succeeded and before the grant is stored; a throw fails the flow. */
  persist?: () => Promise<void>;
}

/** The server has no dynamic client registration and the entry has no OAuth app: the user must supply one. */
export class OAuthClientRequiredError extends Error {
  constructor() {
    super("OAuth server does not support dynamic client registration; set oauth.clientId (and oauth.clientSecret if the provider requires one) on this server in mcp.json");
    this.name = "OAuthClientRequiredError";
  }
}

export type FailureKind = "client" | "redirect" | "other";
export interface FailedAttempt { url: string; kind: FailureKind; at: number }

/** Provider callback `error` codes and SDK exchange errors, mapped to the field the user must fix. Never keeps provider text. */
function classifyFailure(error: unknown): FailureKind {
  if (typeof error === "string") {
    if (error === "invalid_client" || error === "unauthorized_client") return "client";
    if (error === "redirect_uri_mismatch" || error === "invalid_redirect_uri") return "redirect";
    return "other";
  }
  if (!(error instanceof Error)) return "other";
  const code = "errorCode" in error && typeof error.errorCode === "string" ? error.errorCode : undefined;
  if (error.name === "InvalidClientError" || error.name === "UnauthorizedClientError" || code === "invalid_client" || code === "unauthorized_client") return "client";
  if (code === "redirect_uri_mismatch" || code === "invalid_redirect_uri" || /redirect[_ ]?uri/i.test(error.message)) return "redirect";
  return "other";
}

export class McpOAuthFlowError extends Error {
  constructor(error: unknown, readonly flow: PendingOAuthFlow) {
    // A provider can echo the rejected client secret in its error text; it must not reach the callback page.
    const secret = flow.client.client_secret;
    const message = error instanceof Error ? error.message : "OAuth connection failed";
    super(secret ? message.split(secret).join("[redacted]") : message, { cause: error });
  }
}

function filePart(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function expiry(tokens: OAuthTokens): string | undefined {
  return tokens.expires_in ? new Date(Date.now() + tokens.expires_in * 1000).toISOString() : undefined;
}

const oauthFetch: typeof fetch = async (input, init) => {
  const controller = new AbortController();
  const signal = init?.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      (async () => {
        const response = await fetch(input, { ...init, signal });
        if (!response.body) return response;
        // The SDK reads JSON after fetch returns; keep slow bodies inside the deadline.
        const body = await response.arrayBuffer();
        return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
      })(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(new Error("MCP OAuth request timed out")); }, 10_000);
      }),
    ]);
  } finally { clearTimeout(timer); }
};

export class McpOAuthStore {
  private readonly pending = new Map<string, PendingOAuthFlow>();
  private readonly refreshes = new Map<string, Promise<McpTokenResult>>();
  private readonly accountLookups = new Map<string, Promise<string | undefined>>();
  private readonly failures = new Map<string, FailedAttempt & { agent: string; scope: CredentialScope }>();
  private lastFailureAt = 0;

  constructor(private readonly dataDir: string, private readonly redirectUri: string, private readonly credentials?: ScopedCredentials, private readonly identify?: ServerIdentityResolver, private readonly clientMetadataUrl?: string) {}

  private legacyKey(agent: string, server: string, scope: CredentialScope): CredentialKey {
    return { agentId: agent, integration: `mcp:${server}`, scope };
  }

  private sharedIdentity(agent: string, server: string, identity?: McpServerIdentity): string | undefined {
    try {
      const known = this.identify ? identity ?? this.identify(agent, server) : undefined;
      return known ? identityOf(known) : undefined;
    } catch { return undefined; }
  }

  /** MCP server URL the grant is bound to (RFC 8707 `resource`); `resolve()` drops grants issued for another URL. */
  private resource(agent: string, server: string): URL | undefined {
    try {
      const url = this.identify?.(agent, server)?.url;
      return url ? new URL(url) : undefined;
    } catch { return undefined; }
  }

  private key(agent: string, server: string, scope: CredentialScope, identity?: McpServerIdentity): CredentialKey {
    const shared = scope.type === "personal" ? this.sharedIdentity(agent, server, identity) : undefined;
    return shared ? { agentId: SHARED_AGENT, integration: `mcp-url:${shared}`, scope } : this.legacyKey(agent, server, scope);
  }

  async resolve(agent: string, server: string, requesterUserId?: string): Promise<{ connection: OAuthConnection; scope: CredentialScope } | undefined> {
    await this.read(agent, server, TEAM);
    const current = this.sharedIdentity(agent, server);
    const bound = (connection: OAuthConnection) => !current || !connection.identity || connection.identity === current;
    const personal = requesterUserId ? await this.read(agent, server, { type: "personal", userId: requesterUserId }) : undefined;
    if (personal) return { connection: personal, scope: { type: "personal", userId: requesterUserId! } };
    const result = this.credentials?.resolve<OAuthConnection>({ agentId: agent, integration: `mcp:${server}`, connectUrl: `/agents/${encodeURIComponent(agent)}/edit` });
    if (result?.connected && bound(result.payload)) return { connection: result.payload, scope: result.scope };
    const legacy = await this.readLegacy(agent, server);
    return legacy && bound(legacy) ? { connection: legacy, scope: TEAM } : undefined;
  }

  private async readLegacy(agent: string, server: string): Promise<OAuthConnection | undefined> {
    try { return JSON.parse(await fs.readFile(this.file(agent, server), "utf8")) as OAuthConnection; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  }

  private file(agent: string, server: string): string {
    return path.join(this.dataDir, "mcp", "oauth", filePart(agent), `${filePart(server)}.json`);
  }

  /** Drops a grant issued for another url/client; stamps the current identity on grants that predate it. */
  private bind(agent: string, server: string, connection: OAuthConnection | undefined, scope: CredentialScope, identity?: McpServerIdentity): OAuthConnection | undefined {
    const current = connection && this.sharedIdentity(agent, server, identity);
    if (!connection || !current) return connection;
    if (connection.identity) return connection.identity === current ? connection : undefined;
    const stamped = { ...connection, identity: current };
    try { this.credentials?.save(this.key(agent, server, scope, identity), stamped); } catch { /* best effort */ }
    return stamped;
  }

  async read(agent: string, server: string, scope: CredentialScope = TEAM, identity?: McpServerIdentity): Promise<OAuthConnection | undefined> {
    return this.bind(agent, server, await this.readStored(agent, server, scope, identity), scope, identity);
  }

  private async readStored(agent: string, server: string, scope: CredentialScope, identity?: McpServerIdentity): Promise<OAuthConnection | undefined> {
    const key = this.key(agent, server, scope, identity);
    const stored = this.credentials?.get<OAuthConnection | Tombstone>(key);
    if (stored && "tombstone" in stored) return undefined;
    if (scope.type === "personal") {
      if (stored || !this.credentials || key.agentId !== SHARED_AGENT) return stored;
      const legacyKey = this.legacyKey(agent, server, scope);
      const legacyPersonal = this.credentials.get<OAuthConnection>(legacyKey);
      if (!legacyPersonal) return undefined;
      try {
        this.credentials.save(key, legacyPersonal);
      } catch { return legacyPersonal; }
      this.credentials.delete(legacyKey);
      return legacyPersonal;
    }
    if (stored) return stored;
    const legacy = await this.readLegacy(agent, server);
    if (!legacy || !this.credentials) return legacy;
    try {
      this.credentials.save(this.key(agent, server, TEAM), legacy);
    } catch { return legacy; }
    await fs.rm(this.file(agent, server), { force: true });
    return legacy;
  }

  async write(agent: string, server: string, connection: OAuthConnection, scope: CredentialScope = TEAM, identity?: McpServerIdentity): Promise<void> {
    if (!this.credentials) throw new Error("The host scoped credential store is unavailable");
    this.credentials.save(this.key(agent, server, scope, identity), connection);
    if (scope.type === "team") await fs.rm(this.file(agent, server), { force: true });
  }

  async delete(agent: string, server: string, scope: CredentialScope = TEAM): Promise<void> {
    const key = this.key(agent, server, scope);
    // Tombstone keeps other agents' legacy personal rows from being promoted back after a disconnect.
    if (scope.type === "personal" && key.agentId === SHARED_AGENT) this.credentials?.save<Tombstone>(key, { tombstone: true, deletedAt: new Date().toISOString() });
    else this.credentials?.delete(key);
    if (scope.type === "personal") this.credentials?.delete(this.legacyKey(agent, server, scope));
    if (scope.type === "team") await fs.rm(this.file(agent, server), { force: true });
  }

  async disconnect(agent: string, server: string, scope: CredentialScope = TEAM): Promise<boolean> {
    const connection = await this.read(agent, server, scope);
    await this.delete(agent, server, scope);
    if (!connection) return false;
    void this.revokeConnection(connection);
    return true;
  }

  private async revokeConnection(connection: OAuthConnection): Promise<void> {
    try {
      const metadata = await discoverAuthorizationServerMetadata(connection.authorizationServerUrl, { fetchFn: oauthFetch });
      const endpoint = (metadata as Record<string, unknown> | undefined)?.revocation_endpoint;
      if (typeof endpoint !== "string") return;
      await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        signal: AbortSignal.timeout(10_000),
        body: new URLSearchParams({ token: connection.tokens.refresh_token ?? connection.tokens.access_token, client_id: connection.client.client_id }),
      });
    } catch {
      // Revocation is best-effort; local token deletion still disconnects the agent.
    }
  }

  async markNeedsReconnect(agent: string, server: string, scope: CredentialScope = TEAM): Promise<void> {
    const connection = await this.read(agent, server, scope);
    if (connection) await this.write(agent, server, { ...connection, state: "needs_reconnect" }, scope);
  }

  private async reachableClientMetadataUrl(): Promise<string | undefined> {
    const mode = process.env.YOPLAI_MCP_OAUTH_CIMD;
    if (!this.clientMetadataUrl || mode === "off") return undefined;
    if (mode === "on") return this.clientMetadataUrl;
    const { hostname } = new URL(this.redirectUri);
    const reachability = await checkGatewayReachability(hostname);
    if (reachability.public) return this.clientMetadataUrl;
    console.log(JSON.stringify({ level: "info", msg: "[mcp] OAuth CIMD skipped for private gateway", hostname, reason: reachability.reason }));
    return undefined;
  }

  private failureKey(agent: string, url: string, scope: CredentialScope): string {
    return JSON.stringify([agent, identityOf({ url }), scope]);
  }

  private recordFailure(flow: PendingOAuthFlow, kind: FailureKind): void {
    this.lastFailureAt = Math.max(Date.now(), this.lastFailureAt + 1);
    this.failures.set(this.failureKey(flow.agent, flow.url, flow.scope), { agent: flow.agent, scope: flow.scope, url: flow.url, kind, at: this.lastFailureAt });
  }

  /** The last failed sign-in per server URL for one agent and credential scope. */
  failedAttempts(agent: string, scope: CredentialScope): FailedAttempt[] {
    return [...this.failures.values()]
      .filter((entry) => entry.agent === agent && JSON.stringify(entry.scope) === JSON.stringify(scope))
      .map(({ url, kind, at }) => ({ url, kind, at }));
  }

  /** Ends a flow the provider answered with an error and keeps what kind of failure it was. */
  fail(state: string, providerError?: string): PendingOAuthFlow | undefined {
    const flow = this.cancel(state);
    if (flow) this.recordFailure(flow, classifyFailure(providerError));
    return flow;
  }

  async begin(agent: string, server: string, url: string, staticClient?: McpStaticOAuthClient, scope: CredentialScope = TEAM, onComplete?: (targetId: string) => Promise<void>, actor?: AuditActor, returnTo?: string, persist?: () => Promise<void>): Promise<{ state: string; authorizationUrl: string }> {
    if (!this.credentials) throw new Error("The host scoped credential store is unavailable");
    this.failures.delete(this.failureKey(agent, url, scope));
    const info = await discoverOAuthServerInfo(url, { fetchFn: oauthFetch });
    const preRegistered = staticClient;
    const identity = { url, clientId: staticClient?.clientId };
    const existing = await this.read(agent, server, scope, identity);
    const reusableClient = existing?.clientSource === "cimd" ? undefined : existing?.client;
    const cimdCandidate = info.authorizationServerMetadata?.client_id_metadata_document_supported === true && this.clientMetadataUrl;
    const cimd = !preRegistered && !reusableClient && cimdCandidate ? await this.reachableClientMetadataUrl() : undefined;
    if (!preRegistered && !info.authorizationServerMetadata?.registration_endpoint && !(cimd || (cimdCandidate && reusableClient))) {
      throw new OAuthClientRequiredError();
    }
    const clientSource = cimd ? "cimd" as const : undefined;
    // MCP scope selection: without a configured list, request every scope the resource advertises (some servers reject an empty scope).
    const scopes = staticClient?.scopes?.length ? staticClient.scopes : info.resourceMetadata?.scopes_supported ?? [];
    const client: OAuthClientInformationFull = preRegistered
      ? { client_id: preRegistered.clientId, ...(preRegistered.clientSecret ? { client_secret: preRegistered.clientSecret } : {}), redirect_uris: [this.redirectUri] }
      : reusableClient ?? (cimd ? { client_id: cimd, redirect_uris: [this.redirectUri], token_endpoint_auth_method: "none" } : await registerClient(info.authorizationServerUrl, {
        metadata: info.authorizationServerMetadata,
        fetchFn: oauthFetch,
        clientMetadata: { client_name: "Yoplai MCP", redirect_uris: [this.redirectUri], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" },
        // Register the same scopes as the authorize request: some servers (e.g. Scheduled) give a DCR client without scope an empty set.
        ...(scopes.length ? { scope: scopes.join(" ") } : {}),
      }));
    const state = crypto.randomBytes(32).toString("base64url");
    const auth = await startAuthorization(info.authorizationServerUrl, {
      metadata: info.authorizationServerMetadata,
      clientInformation: client,
      redirectUrl: this.redirectUri,
      state,
      resource: new URL(url),
      ...(scopes.length ? { scope: scopes.join(" ") } : {}),
    });
    if (preRegistered) {
      // Pre-registered clients (e.g. Google) only issue refresh tokens for offline access with explicit consent.
      auth.authorizationUrl.searchParams.set("access_type", "offline");
      auth.authorizationUrl.searchParams.set("prompt", "consent");
    }
    this.pending.set(state, { returnTo, actor, onComplete, scope, agent, server, url, identity, codeVerifier: auth.codeVerifier, createdAt: Date.now(), client, clientSource, ...(persist ? { persist } : {}) });
    return { state, authorizationUrl: auth.authorizationUrl.toString() };
  }

  cancel(state: string): PendingOAuthFlow | undefined {
    const pending = this.pending.get(state);
    this.pending.delete(state);
    return pending && Date.now() - pending.createdAt <= 10 * 60 * 1000 ? pending : undefined;
  }

  async finish(state: string, code: string, onConnected?: (flow: PendingOAuthFlow) => void): Promise<PendingOAuthFlow> {
    const pending = this.cancel(state);
    if (!pending) throw new Error("OAuth state is invalid or expired");
    try {
      const info = await discoverOAuthServerInfo(pending.url, { fetchFn: oauthFetch });
      const tokens = await exchangeAuthorization(info.authorizationServerUrl, { metadata: info.authorizationServerMetadata, clientInformation: pending.client, fetchFn: oauthFetch, authorizationCode: code, codeVerifier: pending.codeVerifier, redirectUri: this.redirectUri, resource: new URL(pending.url) });
      const issuedAt = new Date().toISOString();
      const account = await resolveAccountLabel({ serverUrl: pending.url, authorizationServerUrl: info.authorizationServerUrl, tokens });
      await pending.persist?.();
      await this.write(pending.agent, pending.server, { client: pending.client, ...(pending.clientSource ? { clientSource: pending.clientSource } : {}), tokens, issuedAt, connectedAt: new Date().toISOString(), authorizationServerUrl: info.authorizationServerUrl, expiresAt: expiry(tokens), state: "connected", identity: identityOf(pending.identity), ...(account ? { account } : {}) }, pending.scope, pending.identity);
      onConnected?.(pending);
      this.failures.delete(this.failureKey(pending.agent, pending.url, pending.scope));
      await pending.onComplete?.(pending.server);
      return pending;
    } catch (error) {
      this.recordFailure(pending, classifyFailure(error));
      throw new McpOAuthFlowError(error, pending);
    }
  }

  /** Resolves and persists the account label of a connection that predates it; one attempt per credential per process, waiting at most `waitMs`. */
  backfillAccount(agent: string, server: string, url: string, scope: CredentialScope, connection: OAuthConnection, waitMs = 2_000, logContext: Omit<McpLogContext, "agentId"> = { path: "status" }): Promise<string | undefined> {
    if (connection.account || connection.state === "needs_reconnect") return Promise.resolve(connection.account);
    const key = JSON.stringify([this.key(agent, server, scope), connection.connectedAt]);
    const lookup = this.accountLookups.get(key) ?? this.startAccountLookup(key, agent, server, url, scope, connection, logContext);
    // Slow lookups keep running and persist; this request just returns without the label.
    return raceTimeout(lookup, waitMs);
  }

  private startAccountLookup(key: string, agent: string, server: string, url: string, scope: CredentialScope, connection: OAuthConnection, logContext: Omit<McpLogContext, "agentId">): Promise<string | undefined> {
    const lookup = (async () => {
      const token = await this.accessToken(agent, server, 60_000, logContext.userId, scope, logContext.path);
      const latest = await this.read(agent, server, scope);
      if (!token || !latest || latest.connectedAt !== connection.connectedAt) return undefined;
      const account = await resolveAccountLabel({ serverUrl: url, authorizationServerUrl: latest.authorizationServerUrl, tokens: { ...latest.tokens, access_token: token } });
      const current = account ? await this.read(agent, server, scope) : undefined;
      // Skip while a refresh is in flight; refresh keeps account-only changes, so a later status call retries.
      if (account && current?.connectedAt === connection.connectedAt && current.state !== "needs_reconnect" && !this.refreshes.has(JSON.stringify(this.key(agent, server, scope)))) await this.write(agent, server, { ...current, account }, scope);
      return account;
    })().catch(() => undefined);
    this.accountLookups.set(key, lookup);
    return lookup;
  }

  private async resolveScoped(agent: string, server: string, requesterUserId?: string, exactScope?: CredentialScope): Promise<{ connection: OAuthConnection; scope: CredentialScope } | undefined> {
    if (!exactScope) return this.resolve(agent, server, requesterUserId);
    const exact = await this.read(agent, server, exactScope);
    return exact ? { connection: exact, scope: exactScope } : undefined;
  }

  private async dedupedRefresh(agent: string, server: string, scope: CredentialScope, requesterUserId?: string, logPath: McpLogPath = "tools", statusOnly = false, statusSignal?: AbortSignal, skewMs?: number, failedAccessToken?: string): Promise<McpTokenResult> {
    const expired = (): McpTokenResult => ({ reason: "refresh_failed", scope: scope.type, error: { category: "timeout", message: "MCP server status timed out" } });
    if (statusSignal?.aborted) return statusOnly ? expired() : { reason: "refresh_failed", scope: scope.type };
    const key = JSON.stringify(this.key(agent, server, scope));
    let refresh = this.refreshes.get(key);
    if (!refresh) {
      refresh = this.refreshConnection(agent, server, scope, requesterUserId, logPath, statusOnly, skewMs, failedAccessToken);
      this.refreshes.set(key, refresh);
      const pending = refresh;
      void pending.finally(() => {
        if (this.refreshes.get(key) === pending) this.refreshes.delete(key);
      }).catch(() => {});
    }
    let onAbort: (() => void) | undefined;
    try {
      const waiting = statusSignal ? Promise.race([
        refresh,
        new Promise<McpTokenResult>((resolve) => {
          onAbort = () => resolve(expired());
          statusSignal.addEventListener("abort", onAbort, { once: true });
          if (statusSignal.aborted) onAbort();
        }),
      ]) : refresh;
      const result = await (statusSignal ? waiting : withTimeout(waiting, 10_000, "OAuth refresh timed out").catch(expired));
      const { error, ...plain } = result;
      return statusOnly ? result : plain;
    } finally {
      if (onAbort) statusSignal?.removeEventListener("abort", onAbort);
    }
  }

  async accessToken(agent: string, server: string, skewMs = 60_000, requesterUserId?: string, exactScope?: CredentialScope, logPath: McpLogPath = "tools"): Promise<string | undefined> {
    return (await this.accessTokenResult(agent, server, skewMs, requesterUserId, exactScope, logPath)).token;
  }

  async accessTokenResult(agent: string, server: string, skewMs = 60_000, requesterUserId?: string, exactScope?: CredentialScope, logPath: McpLogPath = "tools", statusOnly = false, statusSignal?: AbortSignal): Promise<McpTokenResult> {
    const resolved = await this.resolveScoped(agent, server, requesterUserId, exactScope);
    if (!resolved) return { reason: "not_connected" };
    const { connection, scope } = resolved;
    if (connection.state === "needs_reconnect") return { reason: "needs_reconnect", scope: scope.type };
    if (!connection.expiresAt || Date.parse(connection.expiresAt) - Date.now() > skewMs) return { token: connection.tokens.access_token, scope: scope.type };
    return this.dedupedRefresh(agent, server, scope, requesterUserId, logPath, statusOnly, statusSignal, skewMs);
  }

  async refreshAccessToken(agent: string, server: string, requesterUserId?: string, exactScope?: CredentialScope, logPath: McpLogPath = "tools"): Promise<string | undefined> {
    return (await this.refreshAccessTokenResult(agent, server, requesterUserId, exactScope, logPath)).token;
  }

  async refreshAccessTokenResult(agent: string, server: string, requesterUserId?: string, exactScope?: CredentialScope, logPath: McpLogPath = "tools", statusOnly = false, statusSignal?: AbortSignal, failedAccessToken?: string): Promise<McpTokenResult> {
    const resolved = await this.resolveScoped(agent, server, requesterUserId, exactScope);
    return resolved ? this.dedupedRefresh(agent, server, resolved.scope, requesterUserId, logPath, statusOnly, statusSignal, undefined, failedAccessToken) : { reason: "not_connected" };
  }

  private async refreshConnection(
    agent: string,
    server: string,
    scope: CredentialScope,
    requesterUserId?: string,
    logPath: McpLogPath = "tools",
    statusOnly = false,
    skewMs?: number,
    failedAccessToken?: string,
  ): Promise<McpTokenResult> {
    const connection = await this.read(agent, server, scope);
    if (!connection) return { reason: "not_connected", scope: scope.type };
    if (connection.state === "needs_reconnect") return { reason: "needs_reconnect", scope: scope.type };
    if (failedAccessToken !== undefined && connection.tokens.access_token !== failedAccessToken) return { token: connection.tokens.access_token, scope: scope.type };
    if (skewMs !== undefined && (!connection.expiresAt || Date.parse(connection.expiresAt) - Date.now() > skewMs)) return { token: connection.tokens.access_token, scope: scope.type };
    const controller = new AbortController();
    // An account label written meanwhile is not a competing grant: compare without it and keep it on save.
    const comparable = (value?: OAuthConnection) => value ? JSON.stringify({ ...value, account: undefined }) : undefined;
    const unchanged = async () => { const latest = await this.read(agent, server, scope); return latest && comparable(latest) === comparable(connection) ? latest : undefined; };
    const reconnect = async () => {
      const latest = await unchanged();
      if (latest) await this.write(agent, server, { ...latest, state: "needs_reconnect" }, scope);
    };
    if (!connection.tokens.refresh_token) {
      await reconnect();
      return { reason: "needs_reconnect", scope: scope.type };
    }
    let refused: string | undefined;
    let requested = false;
    let status: number | undefined;
    let oauthError: string | undefined;
    let newRefreshFp: string | undefined;
    let expiresIn: number | undefined;
    let issued = false;
    let saved = false;
    try {
      const fetchFn: typeof fetch = async (input, init) => {
        refused = undefined;
        const signal = init?.signal ? AbortSignal.any([controller.signal, init.signal]) : controller.signal;
        const response = await fetch(input, { ...init, signal });
        if (requested) status = response.status;
        // Rebuild with the current global class: the SDK only reads error bodies that pass `instanceof Response`.
        const body = response.body ? await response.arrayBuffer() : null;
        if (requested && body) {
          try {
            const payload = JSON.parse(new TextDecoder().decode(body));
            if (typeof payload.error === "string" && /^[a-z_]+$/.test(payload.error)) oauthError = payload.error;
            if (typeof payload.refresh_token === "string") newRefreshFp = filePart(payload.refresh_token).slice(0, 8);
            if (typeof payload.expires_in === "number") expiresIn = payload.expires_in;
          } catch { /* The SDK reports malformed token responses. */ }
        }
        if (!response.ok) refused = `HTTP ${response.status}: ${body ? new TextDecoder().decode(body) : ""}`;
        return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
      };
      const refreshing = (async () => {
        const metadata = await discoverAuthorizationServerMetadata(connection.authorizationServerUrl, { fetchFn });
        controller.signal.throwIfAborted();
        requested = true;
        return refreshAuthorization(connection.authorizationServerUrl, { metadata, clientInformation: connection.client, refreshToken: connection.tokens.refresh_token!, resource: this.resource(agent, server), fetchFn });
      })();
      const tokens = await withTimeout(refreshing, 30_000, "OAuth refresh timed out");
      issued = true;
      const issuedAt = new Date().toISOString();
      const latest = await unchanged();
      if (!latest) return { reason: "not_connected", scope: scope.type };
      await this.write(agent, server, { ...connection, ...(latest.account ? { account: latest.account } : {}), tokens, issuedAt, expiresAt: expiry(tokens), state: "connected" }, scope);
      saved = true;
      return { token: tokens.access_token, scope: scope.type };
    } catch (error) {
      controller.abort();
      if (!oauthError && error instanceof Error) {
        const code = "errorCode" in error ? error.errorCode : /"error"\s*:\s*"([a-z_]+)"/.exec(error.message)?.[1];
        if (typeof code === "string" && /^[a-z_]+$/.test(code)) oauthError = code;
      }
      const invalidGrant = error instanceof Error && (error.name === "InvalidGrantError" || ("errorCode" in error && error.errorCode === "invalid_grant") || /\binvalid_grant\b/.test(error.message));
      // The SDK can drop the HTTP status when it parses an OAuth error body.
      const unauthorized = status === 401 && refused !== undefined;
      const category = invalidGrant || unauthorized ? "authentication" : classifyMcpError(error);
      logMcpUnavailable(category === "timeout" || category === "network" ? "warn" : "error", refused ?? (error instanceof Error ? error.message : String(error)), {
        agentId: agent, userId: requesterUserId, path: logPath, server, reason: "refresh_failed", scope: scope.type,
      });
      const recentlyIssued = connection.issuedAt && Date.now() - Date.parse(connection.issuedAt) < 15 * 60_000;
      if (category === "authentication" && !(invalidGrant && recentlyIssued)) await reconnect();
      return { reason: "refresh_failed", scope: scope.type, error: { category, message: error instanceof Error ? error.message : String(error) } };
    } finally {
      if (requested) logMcpRefresh({ agentId: agent, server, scope: scope.type, path: logPath, statusOnly,
        result: { status, error: oauthError }, expires_in: expiresIn, saved, dropped: issued && !saved,
        oldRefreshFp: filePart(connection.tokens.refresh_token).slice(0, 8), newRefreshFp });
    }
  }
}
