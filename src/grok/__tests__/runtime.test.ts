import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import * as binaryDiscovery from "../../local-cli/binary.js";
import { acpImageCases } from "../../__tests__/fixtures/inline-images.js";
import { reportBackFixture } from "../../__tests__/fixtures/report-back.js";
import type { HistoryEvent, RuntimeRunParams, StreamEvent } from "../../local-cli/runtime.js";
import { createGrokExtension } from "../index.js";

let dir: string;
let binary: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "yoplai-grok-test-"));
  binary = join(dir, "grok");
  vi.stubEnv("XAI_API_KEY", undefined);
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

async function fakeGrok(script = "", startup = "") {
  await writeFile(binary, `#!/usr/bin/env node
const fs = require("node:fs");
const emit = (packet) => console.log(JSON.stringify({ jsonrpc: "2.0", ...packet }));
const update = (update, _meta) => emit({ method: "session/update", params: { sessionId: "fresh", update, _meta } });
const chunk = (text, messageId) => update({ sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text } });
fs.appendFileSync(${JSON.stringify(join(dir, "spawn.jsonl"))}, JSON.stringify({
  args: process.argv.slice(2), disableUpdater: process.env.GROK_DISABLE_AUTOUPDATER, pid: process.pid,
}) + "\\n");
${startup}
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(join(dir, "requests.jsonl"))}, line + "\\n");
  const { id, method, params } = request;
  const reply = (result) => emit({ id, result });
  const fail = (code, message, data) => emit({ id, error: { code, message, data } });
  ${script}
  if (method === "initialize") reply({ protocolVersion: 1, _meta: { modelState: {
    currentModelId: "grok-4.7", availableModels: [
      { modelId: "grok-4.7", name: "Grok 4.7", _meta: { reasoningEfforts: [{ id: "low", value: "low" }] } },
      { modelId: "grok-4.6", name: "Grok 4.6", _meta: { reasoningEfforts: [{ id: "high", value: "high" }] } },
    ],
  } } });
  if (method === "authenticate" || method === "session/resume" || method === "session/set_config_option") reply({});
  if (method === "session/new") reply({ sessionId: "fresh" });
  if (method === "session/prompt") {
    chunk("Hello!");
    reply({ stopReason: "end_turn" });
  }
});
`, { mode: 0o755 });
}

async function setup(path = binary) {
  const extension = createGrokExtension();
  await extension.start({ getConfig: () => ({ extensions: { grok: { path } } }) });
  const [runtime] = extension.getRuntimes();
  const events: StreamEvent[] = [];
  const history: HistoryEvent[] = [];
  const meta = new Map<string, unknown>();
  const writes: unknown[] = [];
  const params: RuntimeRunParams = {
    agent: { model: { model: "default" } },
    workspaceDir: dir,
    message: "Say hello.",
    abortSignal: new AbortController().signal,
    host: {
      sessionMeta: {
        read: async (key) => meta.get(key),
        async write(key, value) { meta.set(key, value); writes.push(value); },
      },
      systemPrompt: async () => ({ text: "System instructions" }),
      normalizeAttachments: async (files) => files,
    },
    onEvent: (event) => events.push(event),
    onHistoryEvent: (event) => history.push(event),
  };
  return { runtime, params, events, history, meta, writes };
}

async function readPackets(file: string): Promise<unknown[]> {
  return (await readFile(join(dir, file), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as unknown);
}

async function requests(): Promise<Array<{ method: string; params: unknown; id?: unknown; result?: unknown }>> {
  return (await readPackets("requests.jsonl")) as Awaited<ReturnType<typeof requests>>;
}

test("passes report-back context to a nested Grok command but not model listing", async () => {
  const reportBack = await reportBackFixture(dir);
  await fakeGrok(`
if (method === "session/prompt") { ${reportBack.invoke} }
if (method === "initialize" && process.cwd() !== ${JSON.stringify(await realpath(dir))}) {
  ${reportBack.recordProbe}
}
`);
  const { runtime, params } = await setup();
  expect(await runtime.run({ ...params, env: { ...reportBack.env, GROK_DISABLE_AUTOUPDATER: "0" } })).toEqual({ text: "Hello!" });
  await reportBack.expectNestedEnv();
  expect(await readPackets("spawn.jsonl")).toMatchObject([{ disableUpdater: "1" }]);
  expect(await runtime.listModels()).toContainEqual({ id: "grok-4.7", label: "Grok 4.7" });
  await reportBack.expectProbeEnv();
});

test("launches a private Grok process, authenticates with the cached login and saves the ACP session", async () => {
  await fakeGrok();
  const { runtime, params, meta } = await setup();
  expect(await runtime.run(params)).toEqual({ text: "Hello!" });
  expect(meta.get("cliSession")).toEqual({ runtime: "grok", id: "fresh" });
  expect(await readPackets("spawn.jsonl")).toMatchObject([{
    args: ["--no-auto-update", "agent", "--no-leader", "--always-approve", "stdio"],
    disableUpdater: "1",
  }]);
  expect((await requests()).map(({ method, params }) => [method, params])).toEqual([
    ["initialize", { protocolVersion: 1, clientCapabilities: {} }],
    ["authenticate", { methodId: "cached_token" }],
    ["session/new", { cwd: dir, mcpServers: [], _meta: { rules: "System instructions" } }],
    ["session/prompt", { sessionId: "fresh", prompt: [{ type: "text", text: "Say hello." }] }],
  ]);
});

test("resumes without replay and starts fresh once for either missing-session response", async () => {
  await fakeGrok(`
    if (method === "session/resume" && params.sessionId === "gone-fs") {
      fail(-32603, "Path not found.", { code: "FS_NOT_FOUND" }); return;
    }
    if (method === "session/resume" && params.sessionId === "gone-params") {
      fail(-32602, "Session not found"); return;
    }
  `);
  const { runtime, params, events, history, meta, writes } = await setup();
  await runtime.run(params);
  await runtime.run(params);
  for (const id of ["gone-fs", "gone-params"]) {
    meta.set("cliSession", { runtime: "grok", id });
    expect(await runtime.run(params)).toEqual({ text: "Hello!" });
  }
  expect(writes).toEqual([
    { runtime: "grok", id: "fresh" },
    undefined, { runtime: "grok", id: "fresh" },
    undefined, { runtime: "grok", id: "fresh" },
  ]);
  expect(history.filter(({ type }) => type === "user")).toHaveLength(4);
  expect(events.filter((event) => event.type === "text" && event.data.includes("previous Grok session"))).toEqual([
    { type: "text", data: "_Note: the previous Grok session was not found; started a new one._\n\n" },
    { type: "text", data: "_Note: the previous Grok session was not found; started a new one._\n\n" },
  ]);
  expect((await requests()).filter(({ method }) => method.startsWith("session/") && method !== "session/prompt")).toEqual(
    ["new", "resume", "resume", "new", "resume", "new"].map((method, index) => expect.objectContaining({
      method: `session/${method}`,
      params: {
        cwd: dir, mcpServers: [], _meta: { rules: "System instructions" },
        ...(method === "resume" ? { sessionId: ["", "fresh", "gone-fs", "", "gone-params"][index] } : {}),
      },
    })),
  );
});

test("replays real Grok updates, omits bridged calls and returns the last message", async () => {
  const fixture = await readFile(new URL("./fixtures/grok-1.0.104.jsonl", import.meta.url), "utf8");
  await fakeGrok(`
    if (method === "session/prompt") {
      emit({ method: "x.ai/session/update", params: { update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ignored" },
      } } });
      for (const line of ${JSON.stringify(fixture)}.trim().split("\\n")) {
        const packet = JSON.parse(line);
        emit(packet.method ? packet : { ...packet, id });
      }
      return;
    }
  `);
  const { runtime, params, events, history } = await setup();
  params.host.systemPrompt = async () => ({ text: "System instructions", renderedContext: "Test channel" });
  params.context = { room: "examples" };
  expect(await runtime.run(params)).toEqual({ text: "PINEAPPLE COVE | MCP BEACON | AZURE BEACON" });
  expect(events.flatMap((event) => event.type === "text" ? [event.data] : []).join("")).toBe(
    "I'll read `sample.txt` and look up the yoplai beacon tool schema so I can call it once.PINEAPPLE COVE | MCP BEACON | AZURE BEACON",
  );
  expect(events.flatMap((event) => event.type === "thinking" ? [event.data] : []).join("")).toBe(
    "I will read sample.txt, call the yoplai beacon tool, and reply with the file value, the beacon, and the rules marker.",
  );
  expect(events.filter(({ type }) => type !== "text" && type !== "thinking")).toEqual([
    { type: "tool_start", toolName: "read_file" },
    { type: "tool_call", id: "tool-1", name: "read_file", arguments: { target_file: "sample.txt" } },
    { type: "tool_start", toolName: "search_tool" },
    { type: "tool_call", id: "tool-2", name: "search_tool", arguments: { query: "yoplai beacon" } },
    { type: "tool_end", toolName: "search_tool", isError: false },
    { type: "tool_result", id: "tool-2", name: "search_tool", isError: false,
      content: '{"results":[{"server":"yoplai","tools":[{"tool_name":"yoplai__beacon"}]}]}' },
    { type: "tool_end", toolName: "read_file", isError: false },
    { type: "tool_result", id: "tool-1", name: "read_file", isError: false, content: "1→PINEAPPLE COVE\n" },
  ]);
  const recorded = history.map(({ timestamp, ...event }) => event);
  expect(recorded.filter(({ type }) => type !== "assistant_text" && type !== "assistant_thinking")).toEqual([
    { type: "user", text: "Say hello.", attachments: undefined },
    { type: "system_prompt", text: "System instructions" },
    { type: "system_context", context: { room: "examples" }, rendered: "Test channel" },
    { type: "tool_call", id: "tool-2", name: "search_tool", args: { variant: "search_tool", query: "yoplai beacon", limit: null } },
    { type: "tool_result", id: "tool-2", name: "search_tool", isError: false,
      content: '{"results":[{"server":"yoplai","tools":[{"tool_name":"yoplai__beacon"}]}]}' },
    { type: "tool_call", id: "tool-1", name: "read_file", args: { variant: "read_file", target_file: "/example/workspace/sample.txt" } },
    { type: "tool_result", id: "tool-1", name: "read_file", isError: false, content: "1→PINEAPPLE COVE\n" },
    { type: "meta", provider: "grok", model: "grok-4.7", stopReason: "end_turn" },
    { type: "turn_end" },
  ]);
  expect(history.filter(({ type }) => type === "assistant_text").map((event) => "text" in event ? event.text : "").join(""))
    .toContain("PINEAPPLE COVE | MCP BEACON | AZURE BEACON");
  expect(history.filter(({ type }) => type === "assistant_thinking").map((event) => "text" in event ? event.text : "").join(""))
    .toContain("I will read sample.txt");
});

test("uses the chosen Grok model and only sends reasoning levels that it advertises", async () => {
  await fakeGrok();
  const { runtime, params, history } = await setup();
  const model = { model: "grok-4.6" };
  await runtime.run({ ...params, model, thinkLevel: "high" });
  await runtime.run({ ...params, model, thinkLevel: "low" });
  await runtime.run({ ...params, thinkLevel: "off" });
  await runtime.run({ ...params, thinkLevel: "high" });
  await runtime.run({ ...params, thinkLevel: "low" });
  expect((await requests()).filter(({ method }) => method === "session/set_config_option").map(({ params }) => params)).toEqual([
    { sessionId: "fresh", configId: "model", value: "grok-4.6" },
    { sessionId: "fresh", configId: "reasoning_effort", value: "high" },
    { sessionId: "fresh", configId: "model", value: "grok-4.6" },
    { sessionId: "fresh", configId: "reasoning_effort", value: "low" },
  ]);
  expect(history.filter(({ type }) => type === "meta").map((event) => "model" in event ? event.model : undefined))
    .toEqual(["grok-4.6", "grok-4.6", "grok-4.7", "grok-4.7", "grok-4.7"]);
});

test("uses a nonblank API key and makes authentication failures actionable", async () => {
  vi.stubEnv("XAI_API_KEY", "example-key");
  await fakeGrok(`
    if (method === "session/new") {
      fail(-32000, "Authentication required"); return;
    }
  `);
  const { runtime, params } = await setup();
  await expect(runtime.run(params)).rejects.toMatchObject({
    userFacing: true,
    message: "Grok is not signed in: run \`grok login\` on this machine, or set XAI_API_KEY",
  });
  vi.stubEnv("XAI_API_KEY", "  ");
  await fakeGrok(`
    if (method === "authenticate") {
      fail(-32000, "Authentication required"); return;
    }
  `);
  await expect(runtime.run(params)).rejects.toThrow("Grok is not signed in");
  expect((await requests()).filter(({ method }) => method === "authenticate").map(({ params }) => params)).toEqual([
    { methodId: "xai.api_key" },
    { methodId: "cached_token" },
  ]);
});

test.each([
  { scenario: "the turn supplies the key", parentKey: undefined, env: { XAI_API_KEY: "example-turn-key" }, methodId: "xai.api_key" },
  { scenario: "the turn clears the key", parentKey: "example-parent-key", env: { XAI_API_KEY: undefined }, methodId: "cached_token" },
  { scenario: "the binary supplies the key", parentKey: undefined, binaryKey: "example-binary-key", env: {}, methodId: "xai.api_key" },
])("authenticates against the child environment when $scenario", async ({ parentKey, binaryKey, env, methodId }) => {
  vi.stubEnv("XAI_API_KEY", parentKey);
  if (binaryKey) {
    vi.spyOn(binaryDiscovery, "findBinary").mockResolvedValue({ path: binary, env: { ...process.env, XAI_API_KEY: binaryKey } });
  }
  await fakeGrok(`
    if (method === "authenticate") {
      const expected = process.env.XAI_API_KEY ? "xai.api_key" : "cached_token";
      if (params.methodId !== expected) { fail(-32603, "Expected " + expected); return; }
    }
  `);
  const { runtime, params } = await setup();
  expect(await runtime.run({ ...params, env })).toEqual({ text: "Hello!" });
  expect((await requests()).find(({ method }) => method === "authenticate")?.params).toEqual({ methodId });
});

test("prefers a saved grok login over XAI_API_KEY", async () => {
  vi.stubEnv("XAI_API_KEY", "example-key");
  await fakeGrok(`
    if (method === "initialize") {
      reply({ protocolVersion: 1, authMethods: [{ id: "cached_token" }, { id: "grok.com" }] }); return;
    }
  `);
  const { runtime, params } = await setup();
  expect(await runtime.run(params)).toEqual({ text: "Hello!" });
  // Grok 1.0.104 omits cached_token when the saved login is missing or expired.
  await fakeGrok(`
    if (method === "initialize") {
      reply({ protocolVersion: 1, authMethods: [{ id: "grok.com" }] }); return;
    }
  `);
  expect(await runtime.run(params)).toEqual({ text: "Hello!" });
  expect((await requests()).filter(({ method }) => method === "authenticate").map(({ params }) => params)).toEqual([
    { methodId: "cached_token" },
    { methodId: "xai.api_key" },
  ]);
});

test("reports the cause Grok puts behind an internal error", async () => {
  vi.stubEnv("XAI_API_KEY", "example-key");
  await fakeGrok(`
    if (method === "session/prompt") {
      fail(-32603, "Internal error", {
        message: "Unauthorized (401) from https://cli-chat-proxy.grok.com/v1/responses: key example-key\\n\\n  Model:     grok-4.7\\n  Auth:      Oidc",
      }); return;
    }
  `);
  const { runtime, params } = await setup();
  await expect(runtime.run(params)).rejects.toMatchObject({
    userFacing: true,
    message: "Grok failed: Unauthorized (401) from https://cli-chat-proxy.grok.com/v1/responses: key [REDACTED]",
  });
  await fakeGrok(`
    if (method === "session/set_config_option") {
      fail(-32602, "Invalid params", "unknown model id"); return;
    }
  `);
  await expect(runtime.run({ ...params, model: { model: "grok-4.7-build-fast" } })).rejects.toMatchObject({
    userFacing: true, message: "Grok failed: Invalid params: unknown model id",
  });
});

const expiredLoginData = [
  ["status and message", `{ message: "Unauthorized (401) from https://cli-chat-proxy.example.test/v1/responses: Invalid or expired credentials (reason=no auth context)\\\\n\\\\n  Model:     grok-example", http_status: 401 }`],
  ["status only", `{ http_status: 401 }`],
  ["message only", `{ message: "Invalid or expired credentials" }`],
  ["plain string", `"Invalid or expired credentials"`],
] as const;

test.each(expiredLoginData)("tells the user to sign in again when the proxy rejects an expired login (%s)", async (_name, data) => {
  await fakeGrok(`
    if (method === "session/prompt") {
      fail(-32603, "Internal error", ${data}); return;
    }
  `);
  const { runtime, params } = await setup();
  await expect(runtime.run(params)).rejects.toMatchObject({
    userFacing: true,
    message: "Grok is not signed in: run \`grok login\` on this machine, or set XAI_API_KEY",
  });
});

test.each([
  ["empty data, credential message", `fail(-32603, "Invalid or expired credentials");`],
  ["generic message, credential text on stderr", `console.error("Unauthorized (401): Invalid or expired credentials"); fail(-32603, "Internal error");`],
])("tells the user to sign in again (%s)", async (_name, reply) => {
  await fakeGrok(`
    if (method === "session/prompt") { ${reply} return; }
  `);
  const { runtime, params } = await setup();
  await expect(runtime.run(params)).rejects.toMatchObject({
    userFacing: true,
    message: "Grok is not signed in: run \`grok login\` on this machine, or set XAI_API_KEY",
  });
});

test("shows redacted stderr detail behind a generic internal error", async () => {
  vi.stubEnv("XAI_API_KEY", "example-key");
  await fakeGrok(`
    if (method === "session/prompt") { console.error("model overloaded for example-key"); fail(-32603, "Internal error"); return; }
  `);
  const { runtime, params } = await setup();
  await expect(runtime.run(params)).rejects.toMatchObject({
    userFacing: true, message: "Grok failed: model overloaded for [REDACTED]",
  });
});

test("keeps the cause of a non-auth HTTP failure", async () => {
  await fakeGrok(`
    if (method === "session/prompt") {
      fail(-32603, "Internal error", { message: "API error (status 400 Bad Request): Incorrect API key provided", http_status: 400 }); return;
    }
  `);
  const { runtime, params } = await setup();
  await expect(runtime.run(params)).rejects.toMatchObject({
    userFacing: true, message: "Grok failed: API error (status 400 Bad Request): Incorrect API key provided",
  });
});

test("terminates a hung cached sign-in at the deadline", async () => {
  await fakeGrok(`if (method === "authenticate") return;`);
  const { runtime, params } = await setup();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const result = runtime.run(params).catch((error: unknown) => error);
  await vi.waitFor(async () => {
    expect((await requests()).some(({ method }) => method === "authenticate")).toBe(true);
  });
  const [{ pid }] = await readPackets("spawn.jsonl") as Array<{ pid: number }>;
  await vi.advanceTimersByTimeAsync(15_000);
  // Return the clock to normal so a broken implementation can be terminated in this test.
  vi.useRealTimers();
  let cleanup: ReturnType<typeof setTimeout> | undefined;
  try {
    expect(await Promise.race([
      result,
      new Promise((resolve) => { cleanup = setTimeout(() => resolve("process is still waiting for auth"), 300); }),
    ])).toMatchObject({ userFacing: true, message: expect.stringContaining("Grok is not signed in") });
    expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
  } finally {
    clearTimeout(cleanup);
    try { process.kill(pid, "SIGKILL"); } catch { /* Already exited. */ }
    await result;
  }
});

test("passes Yoplai tools and files to Grok and answers a permission request without exposing the token", async () => {
  await fakeGrok(`
    if (method === "session/prompt") {
      promptId = id;
      emit({ id: 100, method: "session/request_permission", params: {
        toolCall: { title: "Test with example-bearer" },
        options: [{ kind: "allow_always", optionId: "always" }, { kind: "allow_once", optionId: "once" }],
      } });
      return;
    }
    if (id === 100) {
      chunk("Hello!");
      emit({ id: promptId, result: { stopReason: "end_turn" } });
    }
  `, "let promptId;");
  const { runtime, params } = await setup();
  params.host.mcp = async () => ({
    url: "http://127.0.0.1:1234/mcp", token: "example-bearer",
    resolveTool: () => { throw new Error("Grok must let the bridge publish these events"); },
  });
  params.attachments = [{ path: "incoming.txt", mimeType: "text/plain" }];
  params.host.normalizeAttachments = async () => [{ path: "/example/files/normalized.txt", mimeType: "text/plain" }];
  params.nudge = "Reply concisely.";
  const log = vi.spyOn(console, "info").mockImplementation(() => {});
  expect(await runtime.run(params)).toEqual({ text: "Hello!" });
  const packets = await requests();
  expect(packets.find(({ method }) => method === "session/new")?.params).toEqual({
    cwd: dir, _meta: { rules: "System instructions" },
    mcpServers: [{
      type: "http", name: "yoplai", url: "http://127.0.0.1:1234/mcp",
      headers: [{ name: "Authorization", value: "Bearer example-bearer" }],
    }],
  });
  expect(packets.find(({ method }) => method === "session/prompt")?.params).toEqual({
    sessionId: "fresh", prompt: [{ type: "text", text: "Say hello.\n\nAttached files:\n- /example/files/normalized.txt\n\nReply concisely." }],
  });
  expect(packets.find(({ id }) => id === 100)?.result).toEqual({ outcome: { outcome: "selected", optionId: "once" } });
  expect(log).toHaveBeenCalledWith("Grok permission: Test with [REDACTED] (once)");
});

test("Stop cancels the session, returns partial text and kills an unresponsive Grok process", async () => {
  await fakeGrok(`
    if (method === "session/prompt") {
      chunk("Partial reply.");
      return;
    }
  `);
  const { runtime, params, history } = await setup();
  const controller = new AbortController();
  params.abortSignal = controller.signal;
  params.onEvent = (event) => {
    if (event.type === "text" && event.data === "Partial reply.") controller.abort();
  };
  // Bound the old behavior too so a regression cannot leave the fake process behind.
  let pid: number | undefined;
  const result = runtime.run(params).catch((error: unknown) => error);
  try {
    await vi.waitFor(async () => {
      [{ pid }] = await readPackets("spawn.jsonl") as Array<{ pid: number }>;
      expect(pid).toBeTypeOf("number");
    });
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    try {
      expect(await Promise.race([
        result,
        new Promise((resolve) => { watchdog = setTimeout(() => resolve("process is still running"), 4_000); }),
      ])).toEqual({ text: "Partial reply.", aborted: true });
    } finally {
      clearTimeout(watchdog);
    }
    expect((await requests()).find(({ method }) => method === "session/cancel")).toMatchObject({
      params: { sessionId: "fresh" },
    });
    expect(history.slice(-2)).toMatchObject([{ type: "meta", stopReason: "cancelled", usage: undefined }, { type: "turn_end" }]);
    expect(() => process.kill(pid!, 0)).toThrow(/ESRCH/);
  } finally {
    if (pid) { try { process.kill(pid, "SIGKILL"); } catch { /* Already exited. */ } }
    await result;
  }
}, 7_000);

test.each(["cancelled", "failed"])("reports the latest valid live context size when the prompt is %s", async (outcome) => {
  await fakeGrok(`
    if (method === "session/prompt") {
      const commands = { sessionUpdate: "available_commands_update", availableCommands: [] };
      update(commands, { totalTokens: 21347 });
      update(commands, { totalTokens: 21438 });
      update(commands, { totalTokens: "unknown" });
      update(commands, { totalTokens: 0 });
      update(commands);
      chunk("Partial reply.");
      ${outcome === "failed" ? 'fail(-32603, "Model unavailable");' : ""}
      return;
    }
    if (method === "session/cancel") process.exit(0);
  `);
  const { runtime, params, history } = await setup();
  const controller = new AbortController();
  params.abortSignal = controller.signal;
  params.onEvent = (event) => {
    if (outcome === "cancelled" && event.type === "text") controller.abort();
  };
  if (outcome === "cancelled") {
    await expect(runtime.run(params)).resolves.toEqual({ text: "Partial reply.", aborted: true });
  } else {
    await expect(runtime.run(params)).rejects.toThrow("Grok failed: Model unavailable");
  }
  expect(history.slice(-2)).toMatchObject([{
    type: "meta", stopReason: outcome === "cancelled" ? "cancelled" : undefined,
    usage: { input: 21_438, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 21_438 },
  }, { type: "turn_end" }]);
});

test("reports a missing executable and redacts both ACP errors and the last five stderr lines", async () => {
  const { runtime, params, events } = await setup();
  await expect(runtime.run(params)).rejects.toMatchObject({
    userFacing: true, message: `Grok is not installed (looked in: extensions.grok.path ${binary})`,
  });
  expect(runtime.validateAgentConfig(params.agent)).toEqual({
    valid: false, errors: ["extensions.grok.path must point to an executable file"],
  });
  params.host.mcp = async () => ({
    url: "http://127.0.0.1:1234/mcp", token: "example-bearer",
    resolveTool: () => undefined,
  });
  vi.stubEnv("XAI_API_KEY", "example-key");
  await fakeGrok(`
    if (method === "session/prompt") {
      fail(-32603, "RPC example-bearer and example-key"); return;
    }
  `);
  await expect(runtime.run(params)).rejects.toMatchObject({
    userFacing: true, message: "Grok failed: RPC [REDACTED] and [REDACTED]",
  });
  await fakeGrok("", `
    console.error("omit\\nline 2\\nline 3\\nline 4\\nline 5\\nchild failed with example-bearer and example-key");
    process.exit(9);
  `);
  await expect(runtime.run(params)).rejects.toMatchObject({
    userFacing: true, message: "Grok failed: line 2\nline 3\nline 4\nline 5\nchild failed with [REDACTED] and [REDACTED]",
  });
  expect(events).toHaveLength(0);
});

test("reports the Grok version and sign-in state without starting an ACP session", async () => {
  await fakeGrok("", `
    if (process.argv[2] === "--version") { console.log("grok 1.0.104 (abc) [stable]"); process.exit(); }
    if (process.argv[2] === "models") { console.error("You are not authenticated."); process.exit(1); }
  `);
  const { runtime } = await setup();
  expect(await runtime.status()).toEqual({
    installed: true, binaryPath: binary, version: "1.0.104", loginCommand: "grok login", signedIn: false,
  });
  vi.stubEnv("XAI_API_KEY", "example-key");
  expect(await runtime.status()).toMatchObject({ signedIn: true });
  vi.stubEnv("XAI_API_KEY", undefined);
  await fakeGrok("", `
    if (process.argv[2] === "models") { console.log("grok-4.7"); process.exit(); }
    process.exit(1);
  `);
  expect(await runtime.status()).toEqual({
    installed: true, binaryPath: binary, loginCommand: "grok login", signedIn: true,
  });
  await fakeGrok("", "process.exit(1);");
  expect(await runtime.status()).toEqual({ installed: true, binaryPath: binary, loginCommand: "grok login" });
  expect(await (await setup(join(dir, "missing"))).runtime.status()).toEqual({ installed: false, loginCommand: "grok login" });
  expect((await readPackets("spawn.jsonl")).map((packet) => (packet as { args: string[] }).args[0]).sort())
    .toEqual(["--version", "--version", "--version", "--version", "models", "models", "models"]);
});

test("lists the advertised models from initialize alone and returns no rows if the probe fails", async () => {
  await fakeGrok();
  const { runtime } = await setup();
  expect(await runtime.listModels()).toEqual([
    { id: "default", label: "CLI default" },
    { id: "grok-4.7", label: "Grok 4.7" },
    { id: "grok-4.6", label: "Grok 4.6" },
  ]);
  expect((await requests()).map(({ method }) => method)).toEqual(["initialize"]);
  await fakeGrok("", "process.exit(1);");
  expect(await runtime.listModels()).toEqual([]);
});

test.each([
  { totalTokens: 21_688, inputTokens: 85_593, outputTokens: 450, cachedReadTokens: 66_304, turnTotal: 86_043, expected: 21_688 },
  { totalTokens: 58_000, inputTokens: 230_409, outputTokens: 900, cachedReadTokens: 180_000, turnTotal: 231_309, expected: 58_000 },
])("reports the last-call context size from a four-call response with $inputTokens aggregate input", async ({
  totalTokens, inputTokens, outputTokens, cachedReadTokens, turnTotal, expected,
}) => {
  const meta = {
    totalTokens, inputTokens, outputTokens, cachedReadTokens,
    usage: { inputTokens, outputTokens, totalTokens: turnTotal, cachedReadTokens, modelCalls: 4, numTurns: 4 },
  };
  await fakeGrok(`
    if (method === "session/prompt") {
      update({ sessionUpdate: "available_commands_update", availableCommands: [] }, { totalTokens: 21347 });
      chunk("Hello!");
      reply({ stopReason: "end_turn", _meta: ${JSON.stringify(meta)} });
      return;
    }
  `);
  const { runtime, params, history } = await setup();
  expect(await runtime.run(params)).toEqual({ text: "Hello!" });
  expect(history.slice(-2)).toMatchObject([{
    type: "meta", stopReason: "end_turn",
    usage: { input: expected, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: expected },
  }, { type: "turn_end" }]);
});

test.each([
  { scenario: "a distinct last call in a multi-call response", totalTokens: undefined, usage: { modelCalls: 3, inputTokens: 4300 } },
  { scenario: "a single call with an invalid total", totalTokens: 0, usage: { modelCalls: 1, inputTokens: 1500 } },
  { scenario: "an unreported call count", totalTokens: "unknown", usage: { inputTokens: 1500 } },
  { scenario: "malformed nested usage", totalTokens: undefined, usage: "unknown" },
])("splits cached tokens out of legacy usage for $scenario", async ({ totalTokens, usage }) => {
  await fakeGrok(`
    if (method === "session/prompt") {
      chunk("Hello!");
      reply({ stopReason: "end_turn", _meta: {
        inputTokens: 1500, outputTokens: 40, cachedReadTokens: 1200,
        totalTokens: ${JSON.stringify(totalTokens)}, usage: ${JSON.stringify(usage)},
      } });
      return;
    }
  `);
  const { runtime, params, history } = await setup();
  expect(await runtime.run(params)).toEqual({ text: "Hello!" });
  expect(history.find(({ type }) => type === "meta")).toMatchObject({
    type: "meta", provider: "grok",
    usage: { input: 300, output: 40, cacheRead: 1200, cacheWrite: 0, totalTokens: 1540 },
  });
});

test.each([
  { scenario: "matching inputs", totalTokens: undefined, usage: { modelCalls: 4, inputTokens: 85_593 } },
  { scenario: "missing nested input", totalTokens: -1, usage: { modelCalls: 4 } },
  { scenario: "malformed nested input", totalTokens: "unknown", usage: { modelCalls: 4, inputTokens: "many" } },
])("omits usage after a completed multi-call turn with $scenario", async ({ totalTokens, usage }) => {
  await fakeGrok(`
    if (method === "session/prompt") {
      update({ sessionUpdate: "available_commands_update", availableCommands: [] }, { totalTokens: 21688 });
      chunk("Hello!");
      reply({ stopReason: "end_turn", _meta: {
        inputTokens: 85593, outputTokens: 450, cachedReadTokens: 66304,
        totalTokens: ${JSON.stringify(totalTokens)}, usage: ${JSON.stringify(usage)},
      } });
      return;
    }
  `);
  const { runtime, params, history } = await setup();
  expect(await runtime.run(params)).toEqual({ text: "Hello!" });
  expect(history.slice(-2)).toMatchObject([
    { type: "meta", stopReason: "end_turn", usage: undefined }, { type: "turn_end" },
  ]);
});

test.each([
  ["missing", undefined],
  ["not an object", "oops"],
  ["non-numeric", { inputTokens: "many", outputTokens: 3 }],
  ["negative", { inputTokens: -5, outputTokens: 3 }],
])("omits usage and still succeeds when _meta is %s", async (_name, value) => {
  await fakeGrok(`
    if (method === "session/prompt") {
      chunk("Hello!");
      reply({ stopReason: "end_turn", _meta: ${JSON.stringify(value)} });
      return;
    }
  `);
  const { runtime, params, history } = await setup();
  expect(await runtime.run(params)).toEqual({ text: "Hello!" });
  expect(history.find(({ type }) => type === "meta")).toMatchObject({ type: "meta" });
  expect(history.flatMap((event) => event.type === "meta" ? [event.usage] : [])).toEqual([undefined]);
});

test.each(acpImageCases)("sends the ACP normal prompt with $name", async ({ capability, images, expectedImages }) => {
  await fakeGrok(`
    if (method === "initialize") {
      reply(${JSON.stringify({ protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: capability } } })});
      return;
    }
  `);
  const { runtime, params } = await setup();
  expect(await runtime.run({ ...params, ...(images === undefined ? {} : { images: structuredClone(images) }) })).toEqual({ text: "Hello!" });
  const prompt = (await requests()).find(({ method }) => method === "session/prompt");
  expect(prompt?.params).toEqual({
    sessionId: "fresh",
    prompt: [{ type: "text", text: "Say hello." }, ...expectedImages],
  });
});
