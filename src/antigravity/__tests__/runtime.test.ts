import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { acpImageCases } from "../../__tests__/fixtures/inline-images.js";
import { reportBackFixture } from "../../__tests__/fixtures/report-back.js";
import type { HistoryEvent, RuntimeRunParams, StreamEvent } from "../../local-cli/runtime.js";
import { createAntigravityExtension } from "../index.js";

let dir: string;
let binary: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "yoplai-agy-test-"));
  binary = join(dir, "agy");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

async function fakeAgy(script = "", startup = "") {
  await writeFile(binary, `#!/usr/bin/env node
const fs = require("node:fs");
const emit = (packet) => console.log(JSON.stringify({ jsonrpc: "2.0", ...packet }));
const update = (update) => emit({ method: "session/update", params: { sessionId: "session-1", update } });
const chunk = (sessionUpdate, text) => update({ sessionUpdate, content: { type: "text", text } });
${startup}
if (process.argv[2] === "--version") { console.log("1.5.25"); process.exit(); }
if (process.argv[2] !== "acp") process.exit(9);
const log = (packet) => fs.appendFileSync(${JSON.stringify(join(dir, "requests.jsonl"))}, JSON.stringify(packet) + "\\n");
log({ method: "argv", args: process.argv.slice(2) });
const sessionId = "session-1";
const configOptions = [
  { id: "model", type: "select", currentValue: "gemini-4-neon", options: [
    { value: "gemini-4-neon", name: "Gemini Neon" }, { value: "claude-opus-5-5", name: "Claude Opus" },
  ] },
  { id: "thought_level", type: "select", currentValue: "medium", options:
    ["low", "medium", "high", "xhigh"].map((value) => ({ value, name: value })) },
  { id: "mode", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }] },
];
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  log(request);
  const { id, method, params } = request;
  const reply = (result) => emit({ id, result });
  const fail = (code, message) => emit({ id, error: { code, message } });
  ${script}
  if (method === "initialize") reply({
    protocolVersion: 1,
    agentInfo: { name: "antigravity", version: "1.5.25" },
    agentCapabilities: { sessionCapabilities: { resume: {}, load: {}, close: {}, list: {}, fork: {} } },
    authMethods: ["oauth-personal", "oauth-business", "gemini-api-key", "agent-platform"].map((id) => ({ id, name: id })),
  });
  if (method === "session/new") reply({
    sessionId, configOptions, models: { availableModels: [{ modelId: "gemini-4-neon-high", name: "Gemini Neon (High)" }] },
  });
  if (method === "session/resume" && params.sessionId !== sessionId) {
    fail(-32603, "Failed to read session " + params.sessionId + "; retry, or load it with session/load");
  } else if (method === "session/resume" || method === "session/set_config_option") reply({ configOptions });
  if (method === "session/prompt") {
    chunk("agent_thought_chunk", "Checking. ");
    chunk("agent_message_chunk", "Hel");
    chunk("agent_message_chunk", "lo!");
    reply({ stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 3 } });
  }
  if (method === "session/close") reply({});
});
`, { mode: 0o755 });
}

async function setup(config: { path?: string } = { path: binary }) {
  const extension = createAntigravityExtension();
  await extension.start({ getConfig: () => ({ extensions: { antigravity: config } }) });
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

async function requests(): Promise<Array<{ method: string; args?: string[]; params?: unknown; id?: unknown; result?: unknown }>> {
  return (await readFile(join(dir, "requests.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
}

test("passes report-back context to a nested Antigravity command but not quota", async () => {
  const reportBack = await reportBackFixture(dir);
  await fakeAgy(`if (method === "session/prompt") { ${reportBack.invoke} }`, `
if (process.argv[2] === "-p" && process.argv[3] === "/usage") {
  ${reportBack.recordProbe}
  console.log(${JSON.stringify(usageReport())});
  process.exit();
}
`);
  const { runtime, params } = await setup();
  expect(await runtime.run({ ...params, env: reportBack.env })).toEqual({ text: "Hello!" });
  await reportBack.expectNestedEnv();
  expect(await runtime.quota?.()).toEqual({ groups: [geminiGroup] });
  await reportBack.expectProbeEnv();
});

test("streams thoughts and text, returns the answer and saves the ACP session", async () => {
  await fakeAgy();
  const { runtime, params, events, history, meta } = await setup();
  expect(await runtime.run(params)).toEqual({ text: "Hello!" });
  expect(meta.get("cliSession")).toEqual({ runtime: "antigravity", id: "session-1" });
  expect(events).toEqual([
    { type: "thinking", data: "Checking. " },
    { type: "text", data: "Hel" },
    { type: "text", data: "lo!" },
  ]);
  expect(history.map(({ timestamp, ...event }) => event)).toEqual([
    { type: "user", text: "Say hello.", attachments: undefined },
    { type: "system_prompt", text: "System instructions" },
    { type: "assistant_thinking", text: "Checking. " },
    { type: "assistant_text", text: "Hel" },
    { type: "assistant_text", text: "lo!" },
    { type: "meta", provider: "antigravity", model: "gemini-4-neon", stopReason: "end_turn" },
    { type: "turn_end" },
  ]);
  expect(await requests()).toEqual([
    { method: "argv", args: ["acp", "--disable-telemetry"] },
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } },
    { jsonrpc: "2.0", id: 2, method: "session/new", params: {
      cwd: dir, mcpServers: [], _meta: { antigravity: { systemPrompt: { append: "System instructions" } } },
    } },
    { jsonrpc: "2.0", id: 3, method: "session/prompt", params: {
      sessionId: "session-1", prompt: [{ type: "text", text: "Say hello." }],
    } },
  ]);
});

test("resumes across runtime instances with a fresh bridge token and recovers a stale session", async () => {
  await fakeAgy();
  const first = await setup();
  const mcp = (token: string) => async () => ({
    url: "http://127.0.0.1:1234/mcp", token,
    resolveTool: () => { throw new Error("Bridge-made tools do not have a CLI ID"); },
  });
  first.params.host.mcp = mcp("example-first");
  await first.runtime.run(first.params);

  const second = await setup();
  second.params.host.sessionMeta = first.params.host.sessionMeta;
  second.params.host.mcp = mcp("example-second");
  second.params.host.systemPrompt = async () => ({ text: "Updated system instructions", renderedContext: "Test context" });
  second.params.context = { room: "test" };
  second.params.attachments = [{ path: "upload/sample.txt", mimeType: "text/plain" }];
  second.params.host.normalizeAttachments = async () => [{ path: "/example/sample.txt", mimeType: "text/plain" }];
  second.params.nudge = "Keep the reply short.";
  expect(await second.runtime.run(second.params)).toEqual({ text: "Hello!" });
  expect(first.writes).toEqual([{ runtime: "antigravity", id: "session-1" }]);
  expect(second.history[2]).toMatchObject({ type: "system_context", context: { room: "test" }, rendered: "Test context" });

  first.meta.set("cliSession", { runtime: "antigravity", id: "gone" });
  second.events.length = 0;
  expect(await second.runtime.run(second.params)).toEqual({
    text: "_Note: the previous Antigravity session was not found; started a new one._\n\nHello!",
  });
  expect(first.writes).toEqual([
    { runtime: "antigravity", id: "session-1" }, undefined, { runtime: "antigravity", id: "session-1" },
  ]);
  expect(second.events.flatMap((event) => event.type === "text" ? [event.data] : []).join("")).toBe(
    "_Note: the previous Antigravity session was not found; started a new one._\n\nHello!",
  );

  const submitted = await requests();
  expect(submitted.filter(({ method }) => method === "argv").map(({ args }) => args)).toEqual(
    Array.from({ length: 3 }, () => ["acp", "--disable-telemetry", "--process-per-session"]),
  );
  expect(submitted.filter(({ method }) => ["session/new", "session/resume"].includes(method))
    .map(({ method, params }) => [method, params])).toEqual([
    ["session/new", {
      cwd: dir, mcpServers: [{
        type: "http", name: "yoplai", url: "http://127.0.0.1:1234/mcp",
        headers: [{ name: "Authorization", value: "Bearer example-first" }],
      }], _meta: { antigravity: { systemPrompt: { append: "System instructions" } } },
    }],
    ...["session-1", "gone", undefined].map((sessionId) => [sessionId ? "session/resume" : "session/new", {
      ...(sessionId ? { sessionId } : {}), cwd: dir, mcpServers: [{
        type: "http", name: "yoplai", url: "http://127.0.0.1:1234/mcp",
        headers: [{ name: "Authorization", value: "Bearer example-second" }],
      }], _meta: { antigravity: { systemPrompt: { append: "Updated system instructions" } } },
    }]),
  ]);
  expect(submitted.filter(({ method }) => method === "session/prompt").at(-1)?.params).toEqual({
    sessionId: "session-1",
    prompt: [{ type: "text", text: "Say hello.\n\nAttached files:\n- /example/sample.txt\n\nKeep the reply short." }],
  });
});

test("uses advertised model and thought options, with per-turn reasoning and max fallback", async () => {
  await fakeAgy(`
    if (method === "session/set_config_option" && params.configId === "model") {
      configOptions[0].currentValue = params.value;
      configOptions[1].options = [{ value: "xhigh", name: "Very high" }];
      reply({ configOptions });
      return;
    }
  `);
  const { runtime, params, history } = await setup();
  const agent = { model: { model: "claude-opus-5-5" }, reasoning: "low" };
  await runtime.run({ ...params, agent, thinkLevel: "max" });
  await runtime.run({ ...params, thinkLevel: "off" });
  await runtime.run({ ...params, agent: { model: { model: "gemini-4-neon-high" }, reasoning: "low" } });
  await runtime.run({ ...params, agent: { ...params.agent, reasoning: "unavailable" } });
  expect(history.flatMap((event) => event.type === "meta" ? [event.model] : [])).toEqual([
    "claude-opus-5-5", "gemini-4-neon", "gemini-4-neon", "gemini-4-neon",
  ]);
  expect((await requests()).filter(({ method }) => method === "session/set_config_option").map(({ params }) => params)).toEqual([
    { sessionId: "session-1", configId: "model", value: "claude-opus-5-5" },
    { sessionId: "session-1", configId: "thought_level", value: "xhigh" },
    { sessionId: "session-1", configId: "thought_level", value: "low" },
  ]);
});

test("reports the CLI path and version and validates optional overrides", async () => {
  await fakeAgy();
  const configured = await setup();
  const missing = await setup({ path: join(dir, "missing-agy") });
  expect(await configured.runtime.status()).toEqual({
    installed: true, binaryPath: binary, version: "1.5.25", loginCommand: "agy acp --login",
  });
  expect(await missing.runtime.status()).toEqual({ installed: false, loginCommand: "agy acp --login" });
  expect(missing.runtime.validateAgentConfig(missing.params.agent)).toEqual({
    valid: false, errors: ["extensions.antigravity.path must point to an executable file"],
  });
  const agent = { ...missing.params.agent, extensions: { antigravity: { path: binary } } };
  expect(missing.runtime.validateAgentConfig(agent)).toEqual({ valid: true, errors: [] });
  expect(await missing.runtime.run({ ...missing.params, agent })).toEqual({ text: "Hello!" });
  expect(configured.runtime.validateAgentConfig({
    ...agent, extensions: { antigravity: { path: "  " } },
  })).toEqual({ valid: true, errors: [] });
});

test("lists the advertised model IDs and closes the temporary ACP session", async () => {
  await fakeAgy(`
    if (method === "session/close") {
      fail(-32603, "Close failed");
      return;
    }
  `);
  const { runtime } = await setup();
  expect(await runtime.listModels()).toEqual([
    { id: "default", label: "CLI default" },
    { id: "gemini-4-neon", label: "Gemini Neon" },
    { id: "claude-opus-5-5", label: "Claude Opus" },
  ]);
  const submitted = await requests();
  expect(submitted).toMatchObject([
    { method: "argv", args: ["acp", "--disable-telemetry"] },
    { method: "initialize" },
    { method: "session/new", params: { cwd: expect.stringContaining("yoplai-antigravity-models-"), mcpServers: [] } },
    { method: "session/close", params: { sessionId: "session-1" } },
  ]);
  expect(await (await setup({ path: join(dir, "missing-agy") })).runtime.listModels()).toEqual([]);
});

test("allows ACP tool permission and streams native tools once alongside bridge-owned history", async () => {
  await fakeAgy(`
    if (method === "session/prompt") {
      const name = "mcp_yoplai_send_file";
      const toolCall = { toolCallId: "call_bridge", name, title: "Run " + name,
        rawInput: { path: "sample.txt", toolSummary: "Send sample" }, status: "pending" };
      update({ sessionUpdate: "tool_call", ...toolCall });
      emit({ id: "permit", method: "session/request_permission", params: {
        sessionId,
        toolCall: { ...toolCall, title: "Send sample example-bridge-credential" },
        options: [{ optionId: "persist", kind: "allow_always" }, { optionId: "allow", kind: "allow_once" },
          { optionId: "deny", kind: "reject_once" }],
      } });
      fs.writeFileSync("pending-prompt", String(id));
      return;
    }
    if (id === "permit") {
      if (request.result?.outcome?.optionId !== "allow") {
        emit({ id: Number(fs.readFileSync("pending-prompt", "utf8")), error: { code: -32603, message: "Permission was not allowed once" } });
        return;
      }
      update({ sessionUpdate: "tool_call_update", toolCallId: "call_bridge", status: "completed",
        content: [{ type: "content", content: { type: "text", text: "Sent sample.txt" } }] });
      update({ sessionUpdate: "tool_call", toolCallId: "call_native", name: "run_command", title: "Run run_command",
        rawInput: { command: "printf ok" }, status: "in_progress" });
      update({ sessionUpdate: "tool_call_update", toolCallId: "call_native", status: "completed", rawOutput: { stdout: "ok" },
        content: [{ type: "content", content: { type: "text", text: "ok" } }] });
      chunk("agent_message_chunk", "Done.");
      emit({ id: Number(fs.readFileSync("pending-prompt", "utf8")), result: { stopReason: "end_turn", usage: {} } });
    }
  `);
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  const { runtime, params, events, history } = await setup();
  params.host.mcp = async () => ({
    url: "http://127.0.0.1:1234/mcp", token: "example-bridge-credential",
    resolveTool: () => { throw new Error("Bridge-made tools do not have a CLI ID"); },
  });
  expect(await runtime.run(params)).toEqual({ text: "Done." });
  expect(info.mock.calls).toEqual([["Antigravity permission: Send sample [REDACTED] (allow)"]]);
  expect(events).toEqual([
    { type: "tool_start", toolName: "run_command" },
    { type: "tool_call", id: "call_native", name: "run_command", arguments: { command: "printf ok" } },
    { type: "tool_end", toolName: "run_command", isError: false },
    { type: "tool_result", id: "call_native", name: "run_command", content: "ok", isError: false },
    { type: "text", data: "Done." },
  ]);
  expect(history.filter(({ type }) => type === "tool_call" || type === "tool_result")
    .map(({ timestamp, ...event }) => event)).toEqual([
    { type: "tool_call", id: "call_bridge", name: "mcp_yoplai_send_file", args: { path: "sample.txt", toolSummary: "Send sample" } },
    { type: "tool_result", id: "call_bridge", name: "mcp_yoplai_send_file", content: "Sent sample.txt", isError: false },
    { type: "tool_call", id: "call_native", name: "run_command", args: { command: "printf ok" } },
    { type: "tool_result", id: "call_native", name: "run_command", content: "ok", isError: false },
  ]);
});

test("turns missing CLI, authentication failures and process diagnostics into safe chat errors", async () => {
  const absent = await setup({ path: join(dir, "missing-agy") });
  await expect(absent.runtime.run(absent.params)).rejects.toMatchObject({
    userFacing: true, message: `Antigravity is not installed (looked in: extensions.antigravity.path ${dir}/missing-agy)`,
  });

  const signedOut = await readFile(new URL("./fixtures/agy-1.5.25-signed-out.jsonl", import.meta.url), "utf8");
  await fakeAgy(`
    if (method === process.env.AGY_TEST_FAILURE) {
      if (method === "session/new") emit(JSON.parse(${JSON.stringify(signedOut)}));
      else fail(-32000, "Authentication required");
      return;
    }
    if (method === "session/resume" && process.env.AGY_TEST_FAILURE === "unrelated") {
      fail(-32603, "Another failure with example-bridge-credential");
      return;
    }
    if (method === "session/prompt") {
      console.error("First line\\nSecond\\nThird\\nFourth\\nFifth\\nBridge failed for example-bridge-credential and example-api-credential");
      process.exit(1);
    }
  `);
  const { runtime, params, meta, writes } = await setup();
  params.host.mcp = async () => ({
    url: "http://127.0.0.1:1234/mcp", token: "example-bridge-credential", resolveTool: () => undefined,
  });
  vi.stubEnv("GEMINI_API_KEY", "example-api-credential");
  for (const stage of ["initialize", "session/new", "session/resume", "session/prompt"]) {
    vi.stubEnv("AGY_TEST_FAILURE", stage);
    if (stage === "session/resume") meta.set("cliSession", { runtime: "antigravity", id: "session-1" });
    await expect(runtime.run(params)).rejects.toMatchObject({
      userFacing: true,
      message: "Antigravity is not signed in: run \`agy acp --login\` on this machine, or set GEMINI_API_KEY",
    });
  }
  vi.stubEnv("AGY_TEST_FAILURE", "unrelated");
  await expect(runtime.run(params)).rejects.toMatchObject({
    userFacing: true, message: "Antigravity failed: Another failure with [REDACTED]",
  });
  expect(writes).toEqual([]);

  vi.stubEnv("AGY_TEST_FAILURE", undefined);
  await expect(runtime.run(params)).rejects.toMatchObject({
    userFacing: true,
    message: "Antigravity failed: Second\nThird\nFourth\nFifth\nBridge failed for [REDACTED] and [REDACTED]",
  });
});

test("Stop cancels a hung prompt and the next turn resumes successfully", async () => {
  await fakeAgy(`
    if (method === "session/prompt" && params.prompt[0].text === "Hang.") {
      chunk("agent_message_chunk", "Started. ");
      return;
    }
    if (method === "session/prompt" && params.prompt[0].text === "Cancel.") {
      reply({ stopReason: "cancelled" });
      return;
    }
  `);
  const { runtime, params, history } = await setup();
  const controller = new AbortController();
  expect(await runtime.run({
    ...params, message: "Hang.", abortSignal: controller.signal, onEvent: () => controller.abort(),
  })).toEqual({ text: "Started. ", aborted: true });
  expect((await requests()).filter(({ method }) => method === "session/cancel")).toEqual([
    { jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "session-1" } },
  ]);
  expect(history.at(-2)).toMatchObject({ type: "meta", stopReason: "cancelled" });
  expect(await runtime.run(params)).toEqual({ text: "Hello!" });
  expect(await runtime.run({ ...params, message: "Cancel." })).toEqual({ text: "", aborted: true });
}, 8000);

test("replays Antigravity's recorded native tool and Yoplai tool updates", async () => {
  const fixture = await readFile(new URL("./fixtures/agy-1.5.25.jsonl", import.meta.url), "utf8");
  await fakeAgy(`
    if (method === "session/prompt") {
      for (const line of ${JSON.stringify(fixture.trim().split("\n"))}) {
        const packet = JSON.parse(line);
        emit(packet.method ? packet : { ...packet, id });
      }
      return;
    }
  `);
  const { runtime, params, events, history } = await setup();
  expect(await runtime.run(params)).toEqual({ text: "Orchid report sent." });
  expect(events).toMatchObject([
    { type: "tool_start", toolName: "run_command" },
    { type: "tool_call", id: "call_1", name: "run_command", arguments: { toolSummary: "Write the orchid report" } },
    { type: "tool_end", toolName: "run_command", isError: false },
    { type: "tool_result", id: "call_1", name: "run_command", isError: false,
      content: "Command exited with code 0.\n\nNo output from the command." },
    { type: "text", data: "Orchid report sent." },
  ]);
  expect(history.filter(({ type }) => type === "tool_result")).toMatchObject([
    { type: "tool_result", id: "call_1", name: "run_command", isError: false },
    { type: "tool_result", id: "call_2", name: "mcp_yoplai_send_file", isError: false, content: "File sent to user" },
  ]);
});

const usageReport = (padding = 0) => JSON.stringify({
  conversation_id: "", status: "SUCCESS", response: "x".repeat(padding),
  command: { name: "usage", data: { groups: [
    { name: "Gemini Models", buckets: [
      { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.75, reset_time: "2026-12-13T14:09:03Z" },
      { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.9, reset_time: "2026-12-06T19:09:03Z" },
    ] },
  ] } },
});
const geminiGroup = {
  id: "gemini", label: "Gemini", windows: [
    { kind: "weekly", usedPercent: 25, resetAt: 1797170943, windowSeconds: 604800 },
    { kind: "five-hour", usedPercent: 10, resetAt: 1796584143, windowSeconds: 18000 },
  ],
};

/** A fake `agy` for `--version` and `-p /usage`; `body` runs for /usage after the call is logged. */
async function fakeUsageAgy(version: string, body: string) {
  await writeFile(binary, `#!/usr/bin/env node
const fs = require("node:fs");
const log = (entry) => fs.appendFileSync(${JSON.stringify(join(dir, "calls.jsonl"))}, JSON.stringify(entry) + "\\n");
if (process.argv[2] === "--version") { log({ version: true }); console.log(${JSON.stringify(version)}); process.exit(); }
log({ args: process.argv.slice(2), cwd: process.cwd(), path: process.env.PATH.split(":")[0], browser: process.env.BROWSER });
${body}
`, { mode: 0o755 });
}
async function calls(): Promise<Array<Record<string, unknown>>> {
  try {
    return (await readFile(join(dir, "calls.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  } catch { return []; }
}

test("quota runs /usage on agy 1.1.11+ and returns the groups", async () => {
  await fakeUsageAgy("1.5.25", `console.log(${JSON.stringify(usageReport())});`);
  const { runtime } = await setup();
  expect(await runtime.quota?.()).toEqual({ groups: [geminiGroup] });
  const usage = (await calls()).find((call) => call.args);
  expect(usage?.args).toEqual(["-p", "/usage", "--output-format", "json", "--print-timeout", "90s"]);
  expect(usage?.cwd).not.toBe(process.cwd());
});

test("quota parses a report longer than the 4096-byte capture default", async () => {
  await fakeUsageAgy("1.5.25", `console.log(${JSON.stringify(usageReport(200_000))});`);
  const { runtime } = await setup();
  expect(await runtime.quota?.()).toEqual({ groups: [geminiGroup] });
});

test.each(["1.1.10", "1.0.9", "0.9.99"])("quota never sends /usage to agy %s", async (version) => {
  await fakeUsageAgy(version, `console.log(${JSON.stringify(usageReport())});`);
  const { runtime } = await setup();
  expect(await runtime.quota?.()).toBeUndefined();
  expect((await calls()).filter((call) => call.args)).toEqual([]);
});

test("quota is undefined and runs nothing when agy is missing", async () => {
  const { runtime } = await setup({ path: join(dir, "absent") });
  expect(await runtime.quota?.()).toBeUndefined();
  expect(await calls()).toEqual([]);
});

test("quota checks the version once per binary", async () => {
  await fakeUsageAgy("1.5.25", `console.log(${JSON.stringify(usageReport())});`);
  const { runtime } = await setup();
  await runtime.quota?.();
  await runtime.quota?.();
  expect((await calls()).filter((call) => call.version)).toHaveLength(1);
});

test("quota is undefined when agy fails or prints something else", async () => {
  await fakeUsageAgy("1.5.25", "console.error('not signed in'); process.exit(1);");
  expect(await (await setup()).runtime.quota?.()).toBeUndefined();
  await fakeUsageAgy("1.5.25", "console.log('Quota:\\nGemini Models 100%');");
  expect(await (await setup()).runtime.quota?.()).toBeUndefined();
});

test("quota opens no browser when agy tries to sign in, and removes its stub directory", async () => {
  await fakeUsageAgy("1.5.25", `
const { spawnSync } = require("node:child_process");
const opened = ["open", "xdg-open", process.env.BROWSER].map((command) => spawnSync(command, ["https://accounts.example.test/sign-in"]).status);
fs.writeFileSync(${JSON.stringify(join(dir, "opened.json"))}, JSON.stringify(opened));
process.exit(1);
`);
  const { runtime } = await setup();
  expect(await runtime.quota?.()).toBeUndefined();
  expect(JSON.parse(await readFile(join(dir, "opened.json"), "utf8"))).toEqual([1, 1, 1]);
  const usage = (await calls()).find((call) => call.args);
  await expect(readFile(join(String(usage?.path), "open"))).rejects.toThrow();
});

test("quota kills a hung agy at the deadline", async () => {
  await fakeUsageAgy("1.5.25", "setInterval(() => {}, 1000);");
  const extension = createAntigravityExtension({ usageDeadlineMs: 300 });
  await extension.start({ getConfig: () => ({ extensions: { antigravity: { path: binary } } }) });
  const [runtime] = extension.getRuntimes();
  const started = Date.now();
  expect(await runtime.quota?.()).toBeUndefined();
  expect(Date.now() - started).toBeLessThan(10_000);
});

test("quota stops when the caller aborts", async () => {
  await fakeUsageAgy("1.5.25", "setInterval(() => {}, 1000);");
  const { runtime } = await setup();
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 200);
  expect(await runtime.quota?.(controller.signal)).toBeUndefined();
});

const usageUpdate = (used: number) => `update({ sessionUpdate: "usage_update", used: ${used}, size: 200000 });`;

test("reports the last usage_update as context size, not the summed prompt usage", async () => {
  await fakeAgy(`
    if (method === "session/prompt") {
      ${usageUpdate(0)}
      ${usageUpdate(4321)}
      ${usageUpdate(5678)}
      reply({ stopReason: "end_turn", usage: { inputTokens: 13000, outputTokens: 70, cachedReadTokens: 14000, totalTokens: 27070 } });
      return;
    }
  `);
  const { runtime, params, history } = await setup();
  await runtime.run(params);
  expect(history.find(({ type }) => type === "meta")).toMatchObject({
    type: "meta", provider: "antigravity",
    usage: { input: 5678, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 5678 },
  });
});

test("omits usage when only an empty usage_update arrives", async () => {
  await fakeAgy(`
    if (method === "session/prompt") {
      ${usageUpdate(0)}
      reply({ stopReason: "end_turn", usage: { inputTokens: 13000, outputTokens: 70 } });
      return;
    }
  `);
  const { runtime, params, history } = await setup();
  expect(await runtime.run(params)).toEqual({ text: "" });
  expect(history.find(({ type }) => type === "meta")).toMatchObject({ type: "meta" });
  expect(history.flatMap((event) => event.type === "meta" ? [event.usage] : [])).toEqual([undefined]);
});

test.each(acpImageCases)("sends the ACP normal prompt with $name", async ({ capability, images, expectedImages }) => {
  await fakeAgy(`
    if (method === "initialize") {
      reply(${JSON.stringify({ protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: capability } } })});
      return;
    }
  `);
  const { runtime, params } = await setup();
  expect(await runtime.run({ ...params, ...(images === undefined ? {} : { images: structuredClone(images) }) })).toEqual({ text: "Hello!" });
  const prompt = (await requests()).find(({ method }) => method === "session/prompt");
  expect(prompt?.params).toEqual({
    sessionId: "session-1",
    prompt: [{ type: "text", text: "Say hello." }, ...expectedImages],
  });
});
