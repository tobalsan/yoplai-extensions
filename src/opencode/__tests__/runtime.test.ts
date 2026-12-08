import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { acpImageCases } from "../../__tests__/fixtures/inline-images.js";
import { reportBackFixture } from "../../__tests__/fixtures/report-back.js";
import type { HistoryEvent, RuntimeRunParams, StreamEvent } from "../../local-cli/runtime.js";
import { createOpenCodeExtension } from "../index.js";

let dir: string;
let binary: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "yoplai-opencode-test-"));
  binary = join(dir, "opencode");
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

async function fakeOpenCode(script = "", path = binary) {
  await writeFile(path, `#!/usr/bin/env node
const fs = require("node:fs");
const emit = (packet) => console.log(JSON.stringify({ jsonrpc: "2.0", ...packet }));
const update = (update) => emit({ method: "session/update", params: { sessionId: "fresh", update } });
const chunk = (messageId, text) => update({ sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text } });
if (process.argv[2] === "--version") { console.log("opencode v2.4.5"); process.exit(); }
if (process.argv[2] !== "acp") process.exit(9);
let configOptions = [];
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(join(dir, "requests.jsonl"))}, line + "\\n");
  const { id, method, params } = request;
  const reply = (result) => emit({ id, result });
  const fail = (code, message) => emit({ id, error: { code, message } });
  ${script}
  if (method === "initialize") reply({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { delete: {} } } });
  if (method === "session/new") reply({ sessionId: "fresh", configOptions });
  if (method === "session/resume" || method === "session/set_config_option") reply({ configOptions });
  if (method === "session/prompt") {
    chunk("first", "Checking. ");
    chunk("second", "Hel");
    chunk("second", "lo!");
    reply({ stopReason: "end_turn" });
  }
  if (method === "session/delete") reply({});
});
`, { mode: 0o755 });
}

async function setup(config: { path?: string } = { path: binary }) {
  const extension = createOpenCodeExtension();
  await extension.start({ getConfig: () => ({ extensions: { opencode: config } }) });
  const [runtime] = extension.getRuntimes();
  const events: StreamEvent[] = [];
  const history: HistoryEvent[] = [];
  const meta = new Map<string, unknown>();
  const writes: unknown[] = [];
  const params: RuntimeRunParams = {
    agent: { model: { model: "default" } },
    workspaceDir: dir,
    message: "  Say hello.\n",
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

async function requests(): Promise<Array<{ method: string; params: unknown; id?: unknown; result?: unknown; error?: unknown }>> {
  return (await readFile(join(dir, "requests.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
}

test("passes report-back context to a nested OpenCode command but not model listing", async () => {
  const reportBack = await reportBackFixture(dir);
  await fakeOpenCode(`
if (method === "session/prompt") {
  ${reportBack.invoke}
  const [promptFile] = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT).instructions;
  fs.writeFileSync("prompt-copy.txt", fs.readFileSync(promptFile));
}
if (method === "session/new" && process.cwd() !== ${JSON.stringify(await realpath(dir))}) {
  ${reportBack.recordProbe}
}
`);
  const { runtime, params } = await setup();
  expect(await runtime.run({ ...params, env: { ...reportBack.env, OPENCODE_CONFIG_CONTENT: undefined } })).toEqual({ text: "Hello!" });
  await reportBack.expectNestedEnv();
  expect(await readFile(join(dir, "prompt-copy.txt"), "utf8")).toBe("System instructions");
  expect(await runtime.listModels()).toEqual([{ id: "default", label: "CLI default" }]);
  await reportBack.expectProbeEnv();
});

test("streams the answer and returns only the final message while saving the new session", async () => {
  await fakeOpenCode();
  const { runtime, params, events, history, meta } = await setup();
  const onSessionHandle = vi.fn();
  expect(await runtime.run({ ...params, onSessionHandle })).toEqual({ text: "Hello!" });
  expect(onSessionHandle).not.toHaveBeenCalled();
  expect(meta.get("cliSession")).toEqual({ runtime: "opencode", id: "fresh" });
  expect(events).toEqual([
    { type: "text", data: "Checking. " },
    { type: "text", data: "Hel" },
    { type: "text", data: "lo!" },
  ]);
  expect(history.map(({ timestamp, ...event }) => event)).toEqual([
    { type: "user", text: "  Say hello.\n", attachments: undefined },
    { type: "system_prompt", text: "System instructions" },
    { type: "assistant_text", text: "Checking. " },
    { type: "assistant_text", text: "Hel" },
    { type: "assistant_text", text: "lo!" },
    { type: "meta", provider: "opencode", model: "default", stopReason: "end_turn" },
    { type: "turn_end" },
  ]);
  expect((await requests()).map(({ method, params }) => [method, params])).toEqual([
    ["initialize", { protocolVersion: 1, clientCapabilities: {} }],
    ["session/new", { cwd: dir, mcpServers: [] }],
    ["session/prompt", { sessionId: "fresh", prompt: [{ type: "text", text: "  Say hello.\n" }] }],
  ]);
});

test("replays the recorded OpenCode read tool call with its completed input and output in history", async () => {
  const fixture = (await readFile(new URL("./fixtures/opencode-2.4.5.jsonl", import.meta.url), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  await fakeOpenCode(`
    if (method === "session/prompt") {
      for (const packet of ${JSON.stringify(fixture)}) {
        emit(packet.method ? { ...packet, params: { ...packet.params, sessionId: params.sessionId } } : { ...packet, id });
      }
      return;
    }
  `);
  const { runtime, params, events, history } = await setup();
  expect(await runtime.run(params)).toEqual({ text: "PINEAPPLE" });
  expect(events).toEqual([
    { type: "tool_start", toolName: "read" },
    { type: "tool_call", id: "tool-1", name: "read", arguments: {} },
    { type: "tool_end", toolName: "read", isError: false },
    { type: "tool_result", id: "tool-1", name: "read", isError: false,
      content: "Read file /example/workspace/sample.txt, lines 1-1\n1: The codeword is PINEAPPLE." },
    { type: "text", data: "PINEAPPLE" },
  ]);
  expect(history.slice(2, 4).map(({ timestamp, ...event }) => event)).toEqual([
    { type: "tool_call", id: "tool-1", name: "read", args: { path: "/example/workspace/sample.txt" } },
    { type: "tool_result", id: "tool-1", name: "read", isError: false,
      content: "Read file /example/workspace/sample.txt, lines 1-1\n1: The codeword is PINEAPPLE." },
  ]);
});

test("resumes a saved OpenCode session without replay and recovers once if it goes missing", async () => {
  await fakeOpenCode(`
    if (method === "session/resume" && params.sessionId === "gone") {
      fail(-32602, "Session not found");
      return;
    }
  `);
  const { runtime, params, events, history, meta, writes } = await setup();
  await runtime.run(params);
  await runtime.run(params);
  expect(events.flatMap((event) => event.type === "text" ? [event.data] : [])).toEqual([
    "Checking. ", "Hel", "lo!", "Checking. ", "Hel", "lo!",
  ]);
  meta.set("cliSession", { runtime: "opencode", id: "gone" });
  expect(await runtime.run(params)).toEqual({ text: "Hello!" });
  expect(writes).toEqual([{ runtime: "opencode", id: "fresh" }, undefined, { runtime: "opencode", id: "fresh" }]);
  expect(history.filter(({ type }) => type === "user")).toHaveLength(3);
  expect(events.filter((event) => event.type === "text" && event.data.startsWith("_Note"))).toEqual([
    { type: "text", data: "_Note: the previous OpenCode session was not found; started a new one._\n\n" },
  ]);
  expect((await requests()).filter(({ method }) => method !== "session/prompt" && method !== "initialize")).toMatchObject([
    { method: "session/new" },
    { method: "session/resume", params: { sessionId: "fresh", cwd: dir, mcpServers: [] } },
    { method: "session/resume", params: { sessionId: "gone", cwd: dir, mcpServers: [] } },
    { method: "session/new" },
  ]);
});

test("uses the chosen model and the effort options advertised after selecting it", async () => {
  await fakeOpenCode(`
    if (method === "session/new" || method === "session/resume") {
      configOptions = [{ id: "effort", type: "select", options: [{ value: "none", name: "None" }] }];
    }
    if (method === "session/set_config_option" && params.configId === "model") {
      configOptions = [{ id: "effort", type: "select", options: [{ value: "high", name: "High" }] }];
    }
  `);
  const { runtime, params } = await setup();
  const model = { model: "example/small-free" };
  await runtime.run({ ...params, model, thinkLevel: "high" });
  await runtime.run({ ...params, model, thinkLevel: "high" });
  await runtime.run({ ...params, thinkLevel: "off" });
  await runtime.run({ ...params, thinkLevel: "high" });
  await runtime.run({ ...params, agent: { ...params.agent, reasoning: "off" } });
  expect((await requests()).filter(({ method }) => method === "session/set_config_option").map(({ params }) => params)).toEqual([
    { sessionId: "fresh", configId: "model", value: "example/small-free" },
    { sessionId: "fresh", configId: "effort", value: "high" },
    { sessionId: "fresh", configId: "model", value: "example/small-free" },
    { sessionId: "fresh", configId: "effort", value: "high" },
    { sessionId: "fresh", configId: "effort", value: "none" },
    { sessionId: "fresh", configId: "effort", value: "none" },
  ]);
});

test("uses a private prompt file and passes attachments, nudge and the Yoplai MCP endpoint to OpenCode", async () => {
  await fakeOpenCode(`
    if (method === "session/new") {
      const [path] = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT).instructions;
      fs.writeFileSync("prompt.json", JSON.stringify({
        path, bytes: fs.statSync(path).size, mode: fs.statSync(path).mode & 0o777,
        suffix: fs.readFileSync(path, "utf8").slice(-16),
      }));
    }
  `);
  const { runtime, params, history } = await setup();
  const attachment = { path: "upload/example.txt", mimeType: "text/plain" };
  params.attachments = [attachment];
  params.nudge = "Reply concisely.";
  params.context = { room: "test" };
  params.host.normalizeAttachments = async (files) => files.map((item) => ({ ...item, path: "/workspace/example.txt" }));
  params.host.systemPrompt = async () => ({ text: "x".repeat(150_000) + "Prompt codeword!", renderedContext: "Test context" });
  params.host.mcp = async () => ({
    url: "http://127.0.0.1:1234/mcp", token: "invented-bearer", resolveTool: () => { throw new Error("OpenCode has no bridge call ID"); },
  });
  await runtime.run(params);
  const prompt = JSON.parse(await readFile(join(dir, "prompt.json"), "utf8"));
  expect(prompt).toMatchObject({ bytes: 150_016, mode: 0o600, suffix: "Prompt codeword!" });
  await expect(readFile(prompt.path, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  expect(await requests()).toMatchObject([
    { method: "initialize" },
    { method: "session/new", params: { mcpServers: [{
      type: "http", name: "yoplai", url: "http://127.0.0.1:1234/mcp",
      headers: [{ name: "Authorization", value: "Bearer invented-bearer" }],
    }] } },
    { method: "session/prompt", params: { prompt: [{ type: "text", text: "  Say hello.\n\n\nAttached files:\n- /workspace/example.txt\n\nReply concisely." }] } },
  ]);
  expect(history.slice(0, 3)).toMatchObject([
    { type: "user", attachments: [attachment] },
    { type: "system_prompt" },
    { type: "system_context", context: { room: "test" }, rendered: "Test context" },
  ]);
});

test("reports the sign-in fix for provider authentication errors and redacts other failures", async () => {
  await fakeOpenCode(`
    if (method === "session/prompt") {
      const mode = params.prompt[0].text;
      if (mode === "auth") fail(-32000, "Authentication required: provider authentication required");
      if (mode === "rpc") fail(-32001, "bridge refused invented-bearer");
      if (mode === "exit") {
        console.error("old\\none\\ntwo\\nthree\\nfour\\nbridge refused invented-bearer");
        process.exitCode = 7;
        process.stdin.destroy();
      }
      return;
    }
  `);
  const { runtime, params, events } = await setup();
  params.host.mcp = async () => ({ url: "http://127.0.0.1:1234", token: "invented-bearer", resolveTool: () => undefined });
  await expect(runtime.run({ ...params, message: "auth" })).rejects.toMatchObject({
    userFacing: true, message: "OpenCode needs a sign-in for this model: run `opencode auth login`, or pick a free model",
  });
  await expect(runtime.run({ ...params, message: "rpc" })).rejects.toMatchObject({
    userFacing: true, message: "OpenCode failed: bridge refused [REDACTED]",
  });
  await expect(runtime.run({ ...params, message: "exit" })).rejects.toMatchObject({
    userFacing: true, message: "OpenCode failed: one\ntwo\nthree\nfour\nbridge refused [REDACTED]",
  });
  expect(events).toEqual([]);
});

test("Stop cancels the ACP prompt and cleans up even if the CLI ignores the cancel", async () => {
  await fakeOpenCode(`
    if (method === "session/prompt") {
      fs.writeFileSync("child.pid", String(process.pid));
      chunk("partial", "Part of the answer");
      if (params.prompt[0].text === "hang") setInterval(() => {}, 1000);
      else globalThis.finish = () => reply({ stopReason: "cancelled" });
      return;
    }
    if (method === "session/cancel") globalThis.finish?.();
  `);
  const { runtime, params, meta } = await setup();
  for (const message of ["cancel", "hang"]) {
    const controller = new AbortController();
    let watchdogFired = false;
    const guard = setTimeout(() => {
      // Bound the failing test while the runtime has no cleanup for a stuck CLI.
      watchdogFired = true;
      void readFile(join(dir, "child.pid"), "utf8").then((pid) => {
        try { process.kill(-Number(pid), "SIGKILL"); } catch { /* Child already exited. */ }
      }).catch(() => undefined);
    }, 4200);
    try {
      expect(await runtime.run({
        ...params, message, abortSignal: controller.signal,
        onEvent: (event) => { if (event.type === "text") controller.abort(); },
      })).toEqual({ text: "Part of the answer", aborted: true });
    } finally {
      clearTimeout(guard);
    }
    expect(watchdogFired).toBe(false);
    const pid = Number(await readFile(join(dir, "child.pid"), "utf8"));
    expect(() => process.kill(-pid, 0)).toThrow(/ESRCH/);
  }
  expect(meta.get("cliSession")).toEqual({ runtime: "opencode", id: "fresh" });
  expect((await requests()).filter(({ method }) => method === "session/cancel")).toEqual([
    { jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "fresh" } },
    { jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "fresh" } },
  ]);
}, 12_000);

test("allows a one-time tool permission first, cancels when no allow option exists, and declines unknown requests", async () => {
  await fakeOpenCode(`
    if (method === "session/prompt") {
      const toolCall = { title: "Read a sample" };
      emit({ id: "allow", method: "session/request_permission", params: { toolCall, options: [
        { kind: "allow_always", optionId: "always" }, { kind: "allow_once", optionId: "once" },
      ] } });
      emit({ id: "deny", method: "session/request_permission", params: {
        toolCall, options: [{ kind: "reject_once", optionId: "deny" }],
      } });
      emit({ id: "unknown", method: "fs/read_text_file", params: {} });
      globalThis.finish = () => reply({ stopReason: "end_turn" });
      return;
    }
    if (id === "unknown" && !method) globalThis.finish();
  `);
  const log = vi.spyOn(console, "info").mockImplementation(() => undefined);
  const { runtime, params } = await setup();
  await runtime.run(params);
  expect((await requests()).filter(({ method }) => method === undefined)).toMatchObject([
    { id: "allow", result: { outcome: { outcome: "selected", optionId: "once" } } },
    { id: "deny", result: { outcome: { outcome: "cancelled" } } },
    { id: "unknown", error: { code: -32601 } },
  ]);
  expect(log.mock.calls).toEqual([
    ["OpenCode permission: Read a sample (once)"],
    ["OpenCode permission: Read a sample (cancelled)"],
  ]);
});

test("waits two seconds and retries an unavailable saved session exactly once", async () => {
  await fakeOpenCode(`
    if (method === "session/resume" && (id === 2 || params.sessionId === "busy")) {
      fail(-32000, "ServiceUnavailableError: starting");
      return;
    }
  `);
  const { runtime, params, meta } = await setup();
  meta.set("cliSession", { runtime: "opencode", id: "fresh" });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const result = runtime.run(params).catch((error: unknown) => error);
  const resumes = async () => (await requests()).filter(({ method }) => method === "session/resume");
  await vi.waitFor(async () => expect(await resumes()).toHaveLength(1));
  await vi.advanceTimersByTimeAsync(1000);
  expect(await resumes()).toHaveLength(1);
  // Let the real subprocess do its I/O while advancing the virtual delay.
  await vi.waitFor(async () => expect(await resumes()).toHaveLength(2), { timeout: 2400 });
  expect(await result).toEqual({ text: "Hello!" });
  expect(await resumes()).toHaveLength(2);
  meta.set("cliSession", { runtime: "opencode", id: "busy" });
  const failed = runtime.run(params).catch((error: unknown) => error);
  await vi.waitFor(async () => expect(await resumes()).toHaveLength(3));
  await vi.waitFor(async () => expect(await resumes()).toHaveLength(4), { timeout: 2400 });
  expect(await failed).toMatchObject({ userFacing: true, message: "OpenCode failed: ServiceUnavailableError: starting" });
  expect((await requests()).map(({ method }) => method)).toEqual([
    "initialize", "session/resume", "session/resume", "session/prompt", "initialize", "session/resume", "session/resume",
  ]);
});

test("uses a nonblank agent binary first and reports the gateway binary and version", async () => {
  const agentBinary = join(dir, "agent-opencode");
  await fakeOpenCode();
  await fakeOpenCode(`
    if (method === "session/prompt") {
      chunk("single", "Agent binary");
      reply({ stopReason: "end_turn" });
      return;
    }
  `, agentBinary);
  const { runtime, params } = await setup();
  expect(await runtime.status()).toEqual({
    installed: true, binaryPath: binary, version: "2.4.5", loginCommand: "opencode auth login",
  });
  params.agent.extensions = { opencode: { path: " " } };
  expect(await runtime.run(params)).toEqual({ text: "Hello!" });
  params.agent.extensions = { opencode: { path: agentBinary } };
  expect(runtime.validateAgentConfig(params.agent)).toEqual({ valid: true, errors: [] });
  expect(await runtime.run(params)).toEqual({ text: "Agent binary" });
  params.agent.extensions = { opencode: { path: dir } };
  expect(runtime.validateAgentConfig(params.agent)).toEqual({
    valid: false, errors: ["extensions.opencode.path must point to an executable file"],
  });
  const missing = join(dir, "missing");
  const unavailable = await setup({ path: missing });
  expect(await unavailable.runtime.status()).toEqual({ installed: false, loginCommand: "opencode auth login" });
  await expect(unavailable.runtime.run(unavailable.params)).rejects.toMatchObject({
    userFacing: true, message: `OpenCode is not installed (looked in: extensions.opencode.path ${missing})`,
  });
});

test("discovers OpenCode on the login-shell PATH when the gateway's PATH has no OpenCode", async () => {
  const shell = join(dir, "shell");
  await writeFile(shell, `#!/bin/sh
export PATH="${dir}"
exec /bin/sh -c "$2"
`, { mode: 0o755 });
  vi.stubEnv("PATH", join(process.execPath, ".."));
  vi.stubEnv("SHELL", shell);
  await fakeOpenCode();
  const { runtime, params } = await setup({ path: "   " });
  expect(await runtime.run(params)).toEqual({ text: "Hello!" });
  expect(await runtime.status()).toMatchObject({ installed: true, binaryPath: binary });
  await rm(binary);
  await expect(runtime.run(params)).rejects.toMatchObject({
    message: "OpenCode is not installed (looked in: PATH | login-shell PATH)",
  });
});

test("lists the CLI default then OpenCode's catalog labels, discarding the probe session", async () => {
  await fakeOpenCode(`
    if (method === "session/new") {
      configOptions = [{ id: "model", type: "select", options: [
        { value: "example/peach", name: "Example / Peach" },
        { value: "example/mango-free", name: "Example / Mango Free" },
      ] }];
    }
  `);
  const { runtime } = await setup();
  expect(await runtime.listModels()).toEqual([
    { id: "default", label: "CLI default" },
    { id: "example/peach", label: "Example / Peach" },
    { id: "example/mango-free", label: "Example / Mango Free" },
  ]);
  expect(await requests()).toMatchObject([
    { method: "initialize" },
    { method: "session/new", params: { mcpServers: [] } },
    { method: "session/delete", params: { sessionId: "fresh" } },
  ]);
  await fakeOpenCode('if (method === "session/new") { fail(-32000, "probe failed"); return; }');
  expect(await runtime.listModels()).toEqual([]);
});

test("streams thinking beside the reply and reports a failed tool once", async () => {
  await fakeOpenCode(`
    if (method === "session/prompt") {
      update({ sessionUpdate: "agent_thought_chunk", messageId: "reply:reasoning:1", content: { type: "text", text: "Consider." } });
      update({ sessionUpdate: "available_commands_update", availableCommands: [{ name: "local-only" }] });
      const pending = { sessionUpdate: "tool_call", toolCallId: "copy", title: "Copy a file", status: "pending" };
      update(pending);
      update(pending);
      const failed = { sessionUpdate: "tool_call_update", toolCallId: "copy", status: "failed", rawInput: { path: "missing.txt" },
        content: [
          { type: "content", content: { type: "text", text: "File missing" } },
          { type: "content", content: { type: "text", text: "Check path (invented-bearer)" } },
        ],
      };
      update(failed);
      update(failed);
      chunk("reply", "NO_REPLY");
      reply({ stopReason: "end_turn" });
      return;
    }
  `);
  const { runtime, params, events, history } = await setup();
  params.host.mcp = async () => ({ url: "http://127.0.0.1:1234", token: "invented-bearer", resolveTool: () => undefined });
  expect(await runtime.run(params)).toEqual({ text: "NO_REPLY" });
  expect(events).toEqual([
    { type: "thinking", data: "Consider." },
    { type: "tool_start", toolName: "Copy a file" },
    { type: "tool_call", id: "copy", name: "Copy a file", arguments: {} },
    { type: "tool_end", toolName: "Copy a file", isError: true },
    { type: "tool_result", id: "copy", name: "Copy a file", isError: true, content: "File missing\nCheck path ([REDACTED])" },
    { type: "text", data: "NO_REPLY" },
  ]);
  expect(history.slice(2, 6)).toMatchObject([
    { type: "assistant_thinking", text: "Consider." },
    { type: "tool_call", id: "copy", args: { path: "missing.txt" } },
    { type: "tool_result", id: "copy", isError: true, content: "File missing\nCheck path ([REDACTED])" },
    { type: "assistant_text", text: "NO_REPLY" },
  ]);
});

const usageUpdate = (used: number) => `update({ sessionUpdate: "usage_update", used: ${used}, size: 200000 });`;

test("reports the last usage_update as context size, not the summed prompt usage", async () => {
  await fakeOpenCode(`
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
    type: "meta", provider: "opencode",
    usage: { input: 5678, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 5678 },
  });
});

test("omits usage when only an empty usage_update arrives", async () => {
  await fakeOpenCode(`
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

test("publishes an OpenCode handle after writing the prompt and forwards an image steer", async () => {
  await fakeOpenCode(`
    if (method === "initialize") {
      reply({ _meta: { steering: { supported: true } }, agentCapabilities: { promptCapabilities: { image: true } } });
      return;
    }
    if (method === "session/prompt") {
      globalThis.promptId = id;
      setTimeout(() => emit({ id, result: { stopReason: "end_turn" } }), 350);
      return;
    }
    if (method === "_session/steering") {
      if (!globalThis.promptId) return fail(-32602, "No running prompt");
      reply({ outcome: "injected" });
      update({ sessionUpdate: "user_message_chunk", content: params.prompt[0] });
      chunk("answer", "Steered answer");
    }
  `);
  const { runtime, params, events } = await setup();
  let activeHandle: unknown;
  let delivery: Promise<string> | undefined;
  expect(runtime.capabilities).toMatchObject({ steering: true });
  const result = await runtime.run({
    ...params,
    onSessionHandle(handle) {
      activeHandle = handle;
      delivery = runtime.steer?.(handle, "Image instructions\n", [{ type: "image", mimeType: "image/png", data: "aW1n" }]);
    },
  });
  expect(delivery && await delivery).toBe("accepted");
  expect(result).toEqual({ text: "Steered answer" });
  expect(events).toEqual([{ type: "text", data: "Steered answer" }]);
  expect((await requests()).slice(2)).toMatchObject([
    { method: "session/prompt" },
    { method: "_session/steering", params: { sessionId: "fresh", prompt: [
      { type: "text", text: "Image instructions\n" },
      { type: "image", mimeType: "image/png", data: "aW1n" },
    ] } },
  ]);
  expect(await runtime.steer?.(activeHandle, "Too late")).toBe("rejected");
});

test.each(["no image support", "ACP error", "promptRequired"])("rejects OpenCode steering on %s", async (scenario) => {
  await fakeOpenCode(`
    if (method === "initialize") {
      reply({ _meta: { steering: { supported: true } }, agentCapabilities: { promptCapabilities: {
        image: ${scenario !== "no image support"},
      } } });
      return;
    }
    if (method === "_session/steering") {
      if (${JSON.stringify(scenario)} === "ACP error") fail(-32602, "Rejected content");
      else reply({ outcome: "promptRequired", reason: "noRunningTurn" });
    }
  `);
  const { runtime, params } = await setup();
  let delivery: Promise<string> | undefined;
  await runtime.run({
    ...params,
    onSessionHandle(handle) {
      const images = scenario === "promptRequired" ? undefined : [{ type: "image" as const, mimeType: "image/png", data: "aW1n" }];
      delivery = runtime.steer(handle, "Follow up", images);
    },
  });
  expect(delivery && await delivery).toBe("rejected");
  expect((await requests()).filter(({ method }) => method === "_session/steering")).toHaveLength(
    scenario === "no image support" ? 0 : 1,
  );
});

test.each(acpImageCases)("sends the ACP normal prompt with $name", async ({ capability, images, expectedImages }) => {
  await fakeOpenCode(`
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
    prompt: [{ type: "text", text: "  Say hello.\n" }, ...expectedImages],
  });
});
