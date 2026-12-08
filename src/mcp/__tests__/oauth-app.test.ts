import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { parseEnv } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";

import { credentials } from "./credentials.js";
import { createMcpExtension } from "../index.js";
import { bodyContext, routeApp, tempDirs } from "./harness.js";

const dirs = tempDirs();
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await dirs.cleanup();
});

const SERVER = "https://slack.test/mcp";
const AUTH = "https://auth.slack.test";
const REDIRECT = "http://localhost:4000/api/mcp/oauth/callback";
const SECRET = "xoxs-invented-secret-1";

type Provider = { token: () => Response; authMetadata?: Record<string, unknown>; siteIcon?: boolean | "stalled" };

/** A fake OAuth provider without dynamic client registration. */
function fakeProvider(provider: Partial<Provider> = {}) {
  /** What each token request sent: its form body and its Authorization header. */
  const tokenRequests: string[] = [];
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("oauth-protected-resource")) return Response.json({ resource: SERVER, authorization_servers: [AUTH] });
    if (url.includes(".well-known")) return Response.json({ issuer: AUTH, authorization_endpoint: `${AUTH}/authorize`, token_endpoint: `${AUTH}/token`, response_types_supported: ["code"], code_challenge_methods_supported: ["S256"], ...provider.authMetadata });
    if (url === `${AUTH}/token`) {
      tokenRequests.push(`${String(init?.body)} ${new Headers(init?.headers).get("authorization") ?? ""}`);
      return (provider.token ?? (() => Response.json({ access_token: "access", refresh_token: "refresh", token_type: "Bearer", expires_in: 3600 })))();
    }
    if (provider.siteIcon === "stalled" && (url === "https://slack.test/" || url === "https://slack.test/favicon.ico")) return new Promise<Response>(() => {});
    if (provider.siteIcon && url === "https://slack.test/") return new Response('<link rel="icon" href="/icon.gif">', { headers: { "content-type": "text/html" } });
    if (provider.siteIcon && url === "https://slack.test/icon.gif") return new Response(Buffer.from("GIF89a"), { headers: { "content-type": "image/gif" } });
    return new Response(null, { status: 401 });
  });
  vi.stubGlobal("fetch", fetchMock);
  return { tokenRequests };
}

/** A fake host hook that writes the agent .env like the gateway does. */
function envHost(dir: string, behavior: { failWrites?: boolean } = {}) {
  const file = path.join(dir, ".env");
  const calls: { set?: Record<string, string>; remove?: string[] }[] = [];
  const updateAgentEnv = vi.fn(async (_agent: string, patch: { set?: Record<string, string>; remove?: string[] }) => {
    if (behavior.failWrites) throw new Error("env write failed");
    calls.push(patch);
    const current = await fs.readFile(file, "utf8").then((text) => parseEnv(text), () => ({} as Record<string, string>));
    for (const [key, value] of Object.entries(patch.set ?? {})) current[key] = value;
    for (const key of patch.remove ?? []) delete current[key];
    await fs.writeFile(file, Object.entries(current).map(([key, value]) => `${key}=${JSON.stringify(value)}`).join("\n") + "\n");
  });
  return { calls, updateAgentEnv, read: () => fs.readFile(file, "utf8").then((text) => parseEnv(text), () => ({} as Record<string, string>)) };
}

async function setup(options: { env?: ((dir: string) => ReturnType<typeof envHost>) | false; mcp?: unknown; multiUser?: boolean; credentials?: ReturnType<typeof credentials> } = {}) {
  vi.stubEnv("BASE_URL", "");
  const dir = await dirs.make("mcp-oauth-app-");
  const file = path.join(dir, "mcp.json");
  if (options.mcp) await fs.writeFile(file, JSON.stringify(options.mcp));
  const env = options.env === false ? undefined : options.env ? options.env(dir) : envHost(dir);
  const record = vi.fn();
  const factory = vi.fn(async (server: { name: string }, token?: string) => {
    if (!token) throw Object.assign(new Error("401 Unauthorized"), { code: 401 });
    return {
      async listTools() { return [{ server: server.name, name: "ping", description: "Ping", visibility: ["model" as const, "app" as const], inputSchema: { type: "object" } }]; },
      async readResource() { return { contents: [] }; },
      async callTool() { return "pong"; }, async close() {},
    };
  });
  const extension = createMcpExtension(factory);
  await extension.start({
    credentials: options.credentials ?? credentials(), audit: { record }, getDataDir: () => dir,
    getConfig: () => (options.multiUser ? { extensions: { multiUser: { enabled: true } } } : {}),
    getAgent: () => ({ id: "agent-a", workspaceDir: dir }),
    ...(env ? { updateAgentEnv: env.updateAgentEnv } : {}),
  });
  const routes = routeApp();
  extension.registerRoutes(routes);
  const call = (route: string, query: Record<string, string>, body?: unknown, ctx: Parameters<typeof bodyContext>[2] = {}) => routes.routes.get(route)!(bodyContext({ agent: "agent-a", ...query }, body, ctx));
  const disk = async () => JSON.parse(await fs.readFile(file, "utf8")) as { mcpServers: Record<string, Record<string, any>> };
  const exists = () => fs.stat(file).then(() => true, () => false);
  return { dir, extension, call, disk, exists, env, record, factory, cleanup: () => extension.stop() };
}

const stateOf = (authorizationUrl: string) => new URL(authorizationUrl).searchParams.get("state")!;
const add = (t: Awaited<ReturnType<typeof setup>>, body: Record<string, unknown> = {}, ctx: Parameters<typeof bodyContext>[2] = {}) => t.call("POST /mcp/servers", {}, { url: SERVER, credentialScope: "team", ...body }, ctx);

describe("adding a server without dynamic client registration", () => {
  it("answers 422 at once with no icon request for a cold unknown host", async () => {
    fakeProvider({ siteIcon: true });
    const t = await setup();
    const fetchSpy = vi.mocked(globalThis.fetch);
    const before = fetchSpy.mock.calls.filter(([u]) => /slack\.test\/(favicon|icon|$)/.test(String(u instanceof Request ? u.url : u))).length;
    const answer = await add(t);
    const after = fetchSpy.mock.calls.filter(([u]) => /slack\.test\/(favicon|icon|$)/.test(String(u instanceof Request ? u.url : u))).length;
    expect(answer).toMatchObject({ status: 422, body: { error: "oauth_client_required" } });
    expect((answer as { body: Record<string, unknown> }).body).not.toHaveProperty("iconUrl");
    expect(after).toBe(before);
    await t.cleanup();
  });

  it("brands the 422 for mcp.slack.com with the built-in icon and zero icon requests", async () => {
    fakeProvider({ siteIcon: true });
    const t = await setup();
    const fetchSpy = vi.mocked(globalThis.fetch);
    const answer = await t.call("POST /mcp/servers", {}, { url: "https://mcp.slack.com/mcp", credentialScope: "team" });
    expect(answer).toMatchObject({ status: 422, body: { error: "oauth_client_required", displayName: "Slack", iconUrl: expect.stringMatching(/^data:image\/svg\+xml/) } });
    expect(fetchSpy.mock.calls.some(([u]) => /favicon|icon\.gif|^https:\/\/mcp\.slack\.com\/?$/.test(String(u instanceof Request ? u.url : u)))).toBe(false);
    await t.cleanup();
  });

  it("answers 422 with the redirect URL and writes nothing", async () => {
    fakeProvider();
    const t = await setup();
    const answer = await add(t);
    expect(answer).toMatchObject({ status: 422, body: { error: "oauth_client_required", name: "slack", redirectUri: REDIRECT, message: expect.stringContaining("dynamic client registration") } });
    expect(await t.exists()).toBe(false);
    await t.cleanup();
  });

  it("writes mcp.json and .env only after a good callback, keeping the secret out of mcp.json", async () => {
    const provider = fakeProvider();
    const t = await setup();
    const started = await add(t, { oauth: { clientId: "cid-1", clientSecret: SECRET } });
    expect(started).toMatchObject({ server: { name: "slack", url: SERVER, type: "http", auth: "oauth", state: "disconnected" }, authorizationUrl: expect.stringMatching(/^https:\/\/auth\.slack\.test\/authorize\?/) });
    expect(new URL(started.authorizationUrl).searchParams.get("client_id")).toBe("cid-1");
    expect(await t.exists()).toBe(false);
    expect(t.env!.calls).toEqual([]);
    const done = await t.call("GET /mcp/oauth/callback", { state: stateOf(started.authorizationUrl), code: "code" });
    expect(done).toMatchObject({ status: 200 });
    // The SDK sends the secret in the form body or as HTTP Basic, never in the URL.
    const sent = provider.tokenRequests[0]!;
    expect(sent.includes(SECRET) || sent.includes(Buffer.from(`cid-1:${SECRET}`).toString("base64"))).toBe(true);
    expect((await t.disk()).mcpServers.slack).toEqual({ url: SERVER, yoplaiManaged: true, oauth: { clientId: "cid-1", clientSecret: "${MCP_SLACK_CLIENT_SECRET}" } });
    expect(await t.disk().then((d) => JSON.stringify(d))).not.toContain(SECRET);
    expect(await t.env!.read()).toEqual({ MCP_SLACK_CLIENT_SECRET: SECRET });
    expect(t.env!.calls).toEqual([{ set: { MCP_SLACK_CLIENT_SECRET: SECRET } }]);
    // The saved entry connects through the interpolated secret.
    const list = await t.call("GET /mcp/servers", {});
    expect(list.servers[0]).toMatchObject({ name: "slack", state: "connected" });
    const status = await t.call("GET /mcp/oauth/status", {}, undefined);
    expect(status.servers).toEqual([expect.objectContaining({ name: "slack", url: SERVER, state: "connected" })]);
    expect(t.record).toHaveBeenCalledWith(expect.objectContaining({ action: "mcp.server.add", targetId: "slack" }));
    expect(JSON.stringify([started, done, list, status, t.record.mock.calls])).not.toContain(SECRET);
    await t.cleanup();
  });

  it("saves a public client without a secret and needs no host hook", async () => {
    fakeProvider();
    const t = await setup({ env: false });
    const started = await add(t, { oauth: { clientId: "cid-1", clientSecret: "" } });
    await t.call("GET /mcp/oauth/callback", { state: stateOf(started.authorizationUrl), code: "code" });
    expect((await t.disk()).mcpServers.slack).toEqual({ url: SERVER, yoplaiManaged: true, oauth: { clientId: "cid-1" } });
    await t.cleanup();
  });

  it("refuses a secret on a host without the env hook and writes nothing", async () => {
    fakeProvider();
    const t = await setup({ env: false });
    const answer = await add(t, { oauth: { clientId: "cid-1", clientSecret: SECRET } });
    expect(answer).toMatchObject({ status: 400, body: "This gateway cannot store the client secret yet. Update the gateway, or leave the secret empty." });
    expect(await t.exists()).toBe(false);
    await t.cleanup();
  });

  it.each([
    [{ clientId: "  " }], [{ clientId: 5 }], [{ clientId: "c", clientSecret: 5 }], ["text"],
  ])("rejects the malformed oauth value %j", async (oauth) => {
    fakeProvider();
    const t = await setup();
    expect(await add(t, { oauth })).toMatchObject({ status: 400 });
    expect(await t.exists()).toBe(false);
    await t.cleanup();
  });

  it("refuses a member and leaves the agent untouched", async () => {
    fakeProvider();
    const t = await setup({ multiUser: true });
    const answer = await add(t, { oauth: { clientId: "cid-1" } }, { managesAgent: false });
    expect(answer).toMatchObject({ status: 403 });
    expect(await t.exists()).toBe(false);
    await t.cleanup();
  });

  it("starts a sign-in even when a usable personal grant exists, while a plain add skips it", async () => {
    fakeProvider();
    const host = credentials();
    host.save({ agentId: "_shared", integration: `mcp-url:${SERVER}`, scope: { type: "personal", userId: "user-a" } }, {
      client: { client_id: "dcr", redirect_uris: [] }, tokens: { access_token: "valid", refresh_token: "r", token_type: "Bearer" },
      connectedAt: "2026-01-01T00:00:00Z", authorizationServerUrl: AUTH, state: "connected", identity: SERVER,
    });
    const t = await setup({ credentials: host });
    const withApp = await add(t, { credentialScope: "personal", oauth: { clientId: "cid-1" } });
    expect(withApp.authorizationUrl).toEqual(expect.any(String));
    expect(await t.exists()).toBe(false);
    const plain = await add(t, { credentialScope: "personal" });
    expect(plain.authorizationUrl).toBeUndefined();
    expect((await t.disk()).mcpServers.slack).toEqual({ url: SERVER, yoplaiManaged: true });
    await t.cleanup();
  });
});

describe("failed sign-ins", () => {
  it.each([
    ["a provider invalid_client", { error: "invalid_client" }, "client"],
    ["a provider redirect_uri_mismatch", { error: "redirect_uri_mismatch" }, "redirect"],
    ["a provider access_denied", { error: "access_denied" }, "other"],
  ])("reports %s and leaves both files untouched, then a retry succeeds", async (_name, query, kind) => {
    fakeProvider();
    const t = await setup();
    const first = await add(t, { oauth: { clientId: "cid-1", clientSecret: SECRET } });
    await t.call("GET /mcp/oauth/callback", { state: stateOf(first.authorizationUrl), ...query });
    const status = await t.call("GET /mcp/oauth/status", {});
    expect(status.failedAttempts).toEqual([{ url: SERVER, kind, at: expect.any(Number) }]);
    expect(JSON.stringify(status)).not.toContain(SECRET);
    expect(await t.exists()).toBe(false);
    expect(t.env!.calls).toEqual([]);
    const retry = await add(t, { oauth: { clientId: "cid-1", clientSecret: SECRET } });
    expect((await t.call("GET /mcp/oauth/status", {})).failedAttempts).toEqual([]);
    await t.call("GET /mcp/oauth/callback", { state: stateOf(retry.authorizationUrl), code: "code" });
    expect((await t.disk()).mcpServers.slack).toBeDefined();
    expect((await t.call("GET /mcp/oauth/status", {})).failedAttempts).toEqual([]);
    await t.cleanup();
  });

  it("reports a wrong secret from the token endpoint as a client failure and saves nothing", async () => {
    fakeProvider({ token: () => Response.json({ error: "invalid_client" }, { status: 401 }) });
    const t = await setup();
    const started = await add(t, { oauth: { clientId: "cid-1", clientSecret: "wrong" } });
    await t.call("GET /mcp/oauth/callback", { state: stateOf(started.authorizationUrl), code: "code" });
    expect((await t.call("GET /mcp/oauth/status", {})).failedAttempts).toEqual([{ url: SERVER, kind: "client", at: expect.any(Number) }]);
    expect(await t.exists()).toBe(false);
    expect(t.env!.calls).toEqual([]);
    await t.cleanup();
  });

  it("classifies an exchange error that names the redirect URI as a redirect failure", async () => {
    fakeProvider({ token: () => Response.json({ error: "invalid_request", error_description: "Invalid redirect_uri" }, { status: 400 }) });
    const t = await setup();
    const started = await add(t, { oauth: { clientId: "cid-1" } });
    await t.call("GET /mcp/oauth/callback", { state: stateOf(started.authorizationUrl), code: "code" });
    expect((await t.call("GET /mcp/oauth/status", {})).failedAttempts).toMatchObject([{ kind: "redirect" }]);
    await t.cleanup();
  });

  it("never shows the submitted secret when the provider echoes it", async () => {
    fakeProvider({ token: () => Response.json({ error: "invalid_client", error_description: `bad secret ${SECRET}` }, { status: 401 }) });
    const t = await setup();
    const started = await add(t, { oauth: { clientId: "cid-1", clientSecret: SECRET } });
    const done = await t.call("GET /mcp/oauth/callback", { state: stateOf(started.authorizationUrl), code: "code" });
    expect(JSON.stringify(done)).not.toContain(SECRET);
    await t.cleanup();
  });

  it("refuses an explicit OAuth app for a server that shows no OAuth sign-in and writes nothing", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 200 })));
    const t = await setup();
    expect(await add(t, { oauth: { clientId: "cid-1" } })).toMatchObject({ status: 400 });
    expect(await t.exists()).toBe(false);
    await t.cleanup();
  });

  it("fails the flow when the name or URL was taken between the add and the callback", async () => {
    fakeProvider();
    const t = await setup();
    const started = await add(t, { oauth: { clientId: "cid-1", clientSecret: SECRET } });
    const taken = { mcpServers: { other: { url: "https://slack.test/mcp/" } } };
    await fs.writeFile(path.join(t.dir, "mcp.json"), JSON.stringify(taken));
    const done = await t.call("GET /mcp/oauth/callback", { state: stateOf(started.authorizationUrl), code: "code" });
    expect(done).toMatchObject({ status: 400 });
    expect(await t.disk()).toEqual(taken);
    expect(t.env!.calls).toEqual([]);
    await t.cleanup();
  });

  it("leaves mcp.json untouched when the .env write fails", async () => {
    fakeProvider();
    const t = await setup({ env: (dir) => envHost(dir, { failWrites: true }) });
    const started = await add(t, { oauth: { clientId: "cid-1", clientSecret: SECRET } });
    expect(await t.call("GET /mcp/oauth/callback", { state: stateOf(started.authorizationUrl), code: "code" })).toMatchObject({ status: 400 });
    expect(await t.exists()).toBe(false);
    await t.cleanup();
  });

  it("puts the .env back as it was when the mcp.json write fails", async () => {
    fakeProvider();
    const t = await setup();
    await fs.writeFile(path.join(t.dir, ".env"), "KEEP=1\nMCP_SLACK_CLIENT_SECRET=previous\n");
    const started = await add(t, { oauth: { clientId: "cid-1", clientSecret: SECRET } });
    const realRename = fsSync.renameSync;
    vi.spyOn(fsSync, "renameSync").mockImplementation((from, to) => {
      if (String(to).endsWith("mcp.json")) throw new Error("disk full");
      return realRename(from, to);
    });
    expect(await t.call("GET /mcp/oauth/callback", { state: stateOf(started.authorizationUrl), code: "code" })).toMatchObject({ status: 400 });
    vi.restoreAllMocks();
    expect(await t.env!.read()).toEqual({ KEEP: "1", MCP_SLACK_CLIENT_SECRET: "previous" });
    expect(await t.exists()).toBe(false);
    await t.cleanup();
  });

  it("keeps the saved entry, shown as Disconnected, when only the grant write fails", async () => {
    fakeProvider();
    const host = credentials();
    const failing = { ...host, save: () => { throw new Error("credential store down"); } };
    const t = await setup({ credentials: failing as typeof host });
    const started = await add(t, { oauth: { clientId: "cid-1", clientSecret: SECRET } });
    expect(await t.call("GET /mcp/oauth/callback", { state: stateOf(started.authorizationUrl), code: "code" })).toMatchObject({ status: 400 });
    expect((await t.disk()).mcpServers.slack.oauth).toEqual({ clientId: "cid-1", clientSecret: "${MCP_SLACK_CLIENT_SECRET}" });
    expect(await t.env!.read()).toEqual({ MCP_SLACK_CLIENT_SECRET: SECRET });
    const list = await t.call("GET /mcp/servers", {});
    expect(list.servers[0]).toMatchObject({ name: "slack", state: "disconnected" });
    await t.cleanup();
  });
});

describe("secret storage on the server page", () => {
  const entry = (secret?: string) => ({ url: SERVER, yoplaiManaged: true, oauth: { clientId: "cid-1", ...(secret ? { clientSecret: secret } : {}), scopes: ["chat:write"] } });
  const save = (t: Awaited<ReturnType<typeof setup>>, oauth: Record<string, unknown> | undefined, name = "slack") => t.call("POST /mcp/servers/config", { server: name }, { config: { url: SERVER, ...(oauth ? { oauth } : {}) } });

  it("shows the mask and the redirect URL and never the secret", async () => {
    const t = await setup({ mcp: { mcpServers: { slack: entry("${MCP_SLACK_CLIENT_SECRET}") } } });
    const view = await t.call("GET /mcp/servers/config", { server: "slack" });
    expect(view).toMatchObject({ type: "http", oauthRedirectUri: REDIRECT, config: { oauth: { clientId: "cid-1", clientSecret: "••••••••", scopes: ["chat:write"] } } });
    await t.cleanup();
  });

  it("keeps the stored ref, with no .env write, for the mask", async () => {
    const t = await setup({ mcp: { mcpServers: { slack: entry("${MCP_SLACK_CLIENT_SECRET}") } } });
    await save(t, { clientId: "cid-2", clientSecret: "••••••••", scopes: ["chat:write"] });
    expect((await t.disk()).mcpServers.slack.oauth).toEqual({ clientId: "cid-2", clientSecret: "${MCP_SLACK_CLIENT_SECRET}", scopes: ["chat:write"] });
    expect(t.env!.calls).toEqual([]);
    await t.cleanup();
  });

  it("replaces the secret in .env and keeps the ref in mcp.json", async () => {
    const t = await setup({ mcp: { mcpServers: { slack: entry("${MCP_SLACK_CLIENT_SECRET}") } } });
    const answer = await save(t, { clientId: "cid-1", clientSecret: "new-secret-2" });
    expect(JSON.stringify(answer)).not.toContain("new-secret-2");
    expect((await t.disk()).mcpServers.slack.oauth).toEqual({ clientId: "cid-1", clientSecret: "${MCP_SLACK_CLIENT_SECRET}" });
    expect(await t.env!.read()).toEqual({ MCP_SLACK_CLIENT_SECRET: "new-secret-2" });
    await t.cleanup();
  });

  it("moves a legacy literal to .env on the next replace and adds a secret to an app without one", async () => {
    const t = await setup({ mcp: { mcpServers: { slack: entry("old-literal") } } });
    await save(t, { clientId: "cid-1", clientSecret: "new-secret-2" });
    expect((await t.disk()).mcpServers.slack.oauth.clientSecret).toBe("${MCP_SLACK_CLIENT_SECRET}");
    expect(JSON.stringify(await t.disk())).not.toContain("old-literal");
    const none = await setup({ mcp: { mcpServers: { slack: entry() } } });
    await save(none, { clientId: "cid-1", clientSecret: "added-secret" });
    expect((await none.disk()).mcpServers.slack.oauth.clientSecret).toBe("${MCP_SLACK_CLIENT_SECRET}");
    expect(await none.env!.read()).toEqual({ MCP_SLACK_CLIENT_SECRET: "added-secret" });
    await t.cleanup(); await none.cleanup();
  });

  it("removes the ref and then the .env var when the secret is dropped", async () => {
    const t = await setup({ mcp: { mcpServers: { slack: entry("${MCP_SLACK_CLIENT_SECRET}") } } });
    await fs.writeFile(path.join(t.dir, ".env"), "KEEP=1\nMCP_SLACK_CLIENT_SECRET=old\n");
    await save(t, { clientId: "cid-1" });
    expect((await t.disk()).mcpServers.slack.oauth).toEqual({ clientId: "cid-1" });
    expect(await t.env!.read()).toEqual({ KEEP: "1" });
    expect(t.env!.calls).toEqual([{ remove: ["MCP_SLACK_CLIENT_SECRET"] }]);
    await t.cleanup();
  });

  it("never deletes a hand-written ref to another var, and Replace switches to a derived name", async () => {
    const t = await setup({ mcp: { mcpServers: { slack: entry("${MY_OWN_SECRET}") } } });
    await fs.writeFile(path.join(t.dir, ".env"), "MY_OWN_SECRET=mine\n");
    await save(t, { clientId: "cid-1" });
    expect(t.env!.calls).toEqual([]);
    expect(await t.env!.read()).toEqual({ MY_OWN_SECRET: "mine" });
    const again = await setup({ mcp: { mcpServers: { slack: entry("${MY_OWN_SECRET}") } } });
    await fs.writeFile(path.join(again.dir, ".env"), "MY_OWN_SECRET=mine\n");
    await save(again, { clientId: "cid-1", clientSecret: "fresh" });
    expect((await again.disk()).mcpServers.slack.oauth.clientSecret).toBe("${MCP_SLACK_CLIENT_SECRET}");
    expect(await again.env!.read()).toEqual({ MY_OWN_SECRET: "mine", MCP_SLACK_CLIENT_SECRET: "fresh" });
    await t.cleanup(); await again.cleanup();
  });

  it("stores a submitted ${NAME} look-alike as a literal secret in .env", async () => {
    const t = await setup({ mcp: { mcpServers: { slack: entry("${MCP_SLACK_CLIENT_SECRET}") } } });
    await save(t, { clientId: "cid-1", clientSecret: "${GATEWAY_API_KEY}" });
    expect((await t.disk()).mcpServers.slack.oauth.clientSecret).toBe("${MCP_SLACK_CLIENT_SECRET}");
    expect(await t.env!.read()).toEqual({ MCP_SLACK_CLIENT_SECRET: "${GATEWAY_API_KEY}" });
    await t.cleanup();
  });

  it("keeps both of two concurrent saves", async () => {
    const t = await setup({ mcp: { mcpServers: { slack: entry("${MCP_SLACK_CLIENT_SECRET}"), other: { url: "https://other.example.test/mcp", oauth: { clientId: "x" } } } } });
    await Promise.all([
      save(t, { clientId: "cid-1", clientSecret: "first" }),
      save(t, { clientId: "x", clientSecret: "second" }, "other"),
    ]);
    const disk = await t.disk();
    expect(disk.mcpServers.slack.oauth.clientSecret).toBe("${MCP_SLACK_CLIENT_SECRET}");
    expect(disk.mcpServers.other.oauth.clientSecret).toBe("${MCP_OTHER_CLIENT_SECRET}");
    expect(await t.env!.read()).toEqual({ MCP_SLACK_CLIENT_SECRET: "first", MCP_OTHER_CLIENT_SECRET: "second" });
    await t.cleanup();
  });

  it("keeps a label edit made while a secret save waits on the .env write", async () => {
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const inHook = new Promise<void>((resolve) => { entered = resolve; });
    const t = await setup({ mcp: { mcpServers: { slack: entry("${MCP_SLACK_CLIENT_SECRET}") } }, env: (dir) => {
      const host = envHost(dir);
      const inner = host.updateAgentEnv.getMockImplementation()!;
      host.updateAgentEnv.mockImplementation(async (agent, patch) => { entered(); await gate; return inner(agent, patch); });
      return host;
    } });
    const saving = save(t, { clientId: "cid-2", clientSecret: "new-secret-3" });
    await inHook;
    const labelling = t.call("POST /mcp/servers/label", { server: "slack" }, { displayName: "Team Slack" });
    release();
    expect(await labelling).toEqual({ ok: true });
    expect(await saving).toMatchObject({ name: "slack" });
    const slack = (await t.disk()).mcpServers.slack;
    expect(slack.oauth.clientId).toBe("cid-2");
    expect(slack.displayName).toBe("Team Slack");
    expect(await t.env!.read()).toEqual({ MCP_SLACK_CLIENT_SECRET: "new-secret-3" });
    await t.cleanup();
  });

  it("gives two servers whose keys derive the same name different vars", async () => {
    const t = await setup({ mcp: { mcpServers: { "my-app": entry("${MCP_MY_APP_CLIENT_SECRET}"), my_app: entry() } } });
    await save(t, { clientId: "cid-1", clientSecret: "second" }, "my_app");
    expect((await t.disk()).mcpServers.my_app.oauth.clientSecret).toBe("${MCP_MY_APP_2_CLIENT_SECRET}");
    expect((await t.disk()).mcpServers["my-app"].oauth.clientSecret).toBe("${MCP_MY_APP_CLIENT_SECRET}");
    expect(await t.env!.read()).toEqual({ MCP_MY_APP_2_CLIENT_SECRET: "second" });
    await t.cleanup();
  });

  it("leaves mcp.json untouched when the .env write fails, and refuses a new secret with no hook", async () => {
    const t = await setup({ mcp: { mcpServers: { slack: entry("${MCP_SLACK_CLIENT_SECRET}") } } });
    const before = JSON.stringify(await t.disk());
    const failing = await setup({ mcp: { mcpServers: { slack: entry("${MCP_SLACK_CLIENT_SECRET}") } }, env: (dir) => envHost(dir, { failWrites: true }) });
    expect(await save(failing, { clientId: "cid-1", clientSecret: "new" })).toMatchObject({ status: 400 });
    expect(JSON.stringify(await failing.disk())).toBe(before);
    const noHook = await setup({ mcp: { mcpServers: { slack: entry("${MCP_SLACK_CLIENT_SECRET}") } }, env: false });
    expect(await save(noHook, { clientId: "cid-1", clientSecret: "new" })).toMatchObject({ status: 400, body: expect.stringContaining("cannot store the client secret") });
    expect(JSON.stringify(await noHook.disk())).toBe(before);
    // Without a secret change the save still works with no hook.
    await save(noHook, { clientId: "cid-2", clientSecret: "••••••••", scopes: ["chat:write"] });
    expect((await noHook.disk()).mcpServers.slack.oauth.clientId).toBe("cid-2");
    await t.cleanup(); await failing.cleanup(); await noHook.cleanup();
  });

  it("removes the .env var with the server, but only for our own ref", async () => {
    const t = await setup({ mcp: { mcpServers: { slack: entry("${MCP_SLACK_CLIENT_SECRET}"), mine: { url: "https://mine.example.test/mcp", oauth: { clientId: "x", clientSecret: "${MY_OWN_SECRET}" } } } } });
    await fs.writeFile(path.join(t.dir, ".env"), "MCP_SLACK_CLIENT_SECRET=a\nMY_OWN_SECRET=b\n");
    await t.call("POST /mcp/servers/remove", { server: "slack" });
    await t.call("POST /mcp/servers/remove", { server: "mine" });
    expect(await t.env!.read()).toEqual({ MY_OWN_SECRET: "b" });
    expect(t.env!.calls).toEqual([{ remove: ["MCP_SLACK_CLIENT_SECRET"] }]);
    await t.cleanup();
  });
});
