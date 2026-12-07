import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createPiCliExtension } from "../index.js";
import { reportBackFixture } from "../../__tests__/fixtures/report-back.js";
import type { HistoryEvent, RuntimeRunParams, StreamEvent } from "../../local-cli/runtime.js";

let dir: string;
let binary: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "yoplai-pi-test-"));
  binary = join(dir, "pi");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

async function fakePi(script: string, file = binary) {
  await writeFile(file, `#!/usr/bin/env node
const fs = require("node:fs");
const input = fs.readFileSync(0, "utf8");
const args = process.argv.slice(2);
const emit = (event) => console.log(JSON.stringify(event));
const reply = (text) => emit({ type: "message_end", message: {
  role: "assistant", provider: "fixture", model: "fixture-v1", stopReason: "stop",
  content: [{ type: "text", text }],
} });
${script}
`, { mode: 0o755 });
}

async function setup(config: { path?: string } = { path: binary }) {
  const extension = createPiCliExtension();
  await extension.start({ getConfig: () => ({ extensions: { "pi-cli": config } }) });
  const [runtime] = extension.getRuntimes();
  const events: StreamEvent[] = [];
  const history: HistoryEvent[] = [];
  const sessionMeta = new Map<string, unknown>();
  const params: RuntimeRunParams = {
    agent: { model: { model: "default" } },
    workspaceDir: dir,
    message: "Use bash to check the sample.",
    abortSignal: new AbortController().signal,
    host: {
      sessionMeta: {
        read: async (key) => sessionMeta.get(key),
        async write(key, value) { sessionMeta.set(key, value); },
      },
      systemPrompt: async () => ({ text: "System instructions" }),
      normalizeAttachments: async (files) => files,
    },
    onEvent: (event) => events.push(event),
    onHistoryEvent: (event) => history.push(event),
  };
  return { runtime, params, events, history, sessionMeta };
}

test("passes report-back context to a nested Pi command but not status", async () => {
  const reportBack = await reportBackFixture(dir);
  await fakePi(`
if (args[0] === "--version") {
  ${reportBack.recordProbe}
  console.log("1.8.0");
} else {
  ${reportBack.invoke}
  reply("Done.");
}
`);
  const { runtime, params } = await setup();
  expect(await runtime.run({ ...params, env: reportBack.env })).toEqual({ text: "Done." });
  await reportBack.expectNestedEnv();
  expect(await runtime.status()).toMatchObject({ version: "1.8.0" });
  await reportBack.expectProbeEnv();
});

test("streams the recorded Pi turn and saves the last assistant reply", async () => {
  // Native Pi 1.8.0, using a local model endpoint and an invented prompt.
  const fixture = await readFile(new URL("./fixtures/pi-1.8.0.jsonl", import.meta.url), "utf8");
  await fakePi(`process.stdout.write(${JSON.stringify(fixture)});`);
  const { runtime, params, events, history } = await setup();
  expect(await runtime.run(params)).toEqual({ text: "A blue tulip." });
  const call = { id: "call_fixture_bash", name: "bash" };
  const args = { command: "printf 'A blue tulip.'" };
  const result = { ...call, content: "A blue tulip.", isError: false };
  expect(events).toEqual([
    { type: "thinking", data: "I should check the sample." },
    { type: "text", data: "Checking the sample." },
    { type: "tool_start", toolName: "bash" },
    { type: "tool_call", ...call, arguments: args },
    { type: "tool_end", toolName: "bash", isError: false },
    { type: "tool_result", ...result },
    { type: "thinking", data: "I should check the sample." },
    { type: "text", data: "A blue tulip." },
  ]);
  expect(history.map(({ timestamp, ...event }) => event)).toEqual([
    { type: "user", text: "Use bash to check the sample." },
    { type: "system_prompt", text: "System instructions" },
    { type: "assistant_thinking", text: "I should check the sample." },
    { type: "assistant_text", text: "Checking the sample." },
    { type: "meta", provider: "fixture", model: "fixture-v1", stopReason: "toolUse", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, total: 0 } } },
    { type: "tool_call", ...call, args },
    { type: "tool_result", ...result },
    { type: "assistant_thinking", text: "I should check the sample." },
    { type: "assistant_text", text: "A blue tulip." },
    { type: "meta", provider: "fixture", model: "fixture-v1", stopReason: "stop", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, total: 0 } } },
    { type: "turn_end" },
  ]);
});

test("fills in only unstreamed blocks and ignores protocol chatter", async () => {
  await fakePi(`
console.log("not JSON");
emit({ type: "unknown" });
emit({ type: "message_end", message: { role: "system", content: [{ type: "text", text: "Internal prompt" }] } });
reply("An earlier reply.");
emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "NO_" } });
emit({ type: "message_end", message: {
  role: "assistant", provider: "fixture", model: "fixture-v1", stopReason: "stop",
  content: [{ type: "thinking", thinking: "Stay quiet." }, { type: "text", text: "NO_" }, { type: "text", text: "REPLY" }],
} });
emit({ type: "agent_settled" });
emit({ type: "agent_settled" });
`);
  const { runtime, params, events, history } = await setup();
  expect(await runtime.run(params)).toEqual({ text: "NO_REPLY" });
  expect(events).toEqual([
    { type: "text", data: "An earlier reply." },
    { type: "text", data: "NO_" },
    { type: "thinking", data: "Stay quiet." },
    { type: "text", data: "REPLY" },
  ]);
  expect(history.filter(({ type }) => type === "turn_end")).toHaveLength(1);
});

test("persists its session before spawn and passes runtime inputs through the child process", async () => {
  await fakePi(`
const file = args[args.indexOf("--append-system-prompt") + 1];
fs.writeFileSync("invocation.json", JSON.stringify({
  args, input, cwd: process.cwd(), saved: JSON.parse(fs.readFileSync("session.json", "utf8")),
  prompt: fs.readFileSync(file, "utf8"), mode: fs.statSync(file).mode & 0o777,
}));
reply("Done.");
`);
  const first = await setup();
  first.sessionMeta.set("cliSession", { runtime: "claude-code", id: "another-runtime" });
  first.params.host.sessionMeta.write = async (key, value) => {
    first.sessionMeta.set(key, value);
    await writeFile(join(dir, "session.json"), JSON.stringify(value));
  };
  first.params.agent.model = { provider: "fixture", model: "fixture-v1" };
  first.params.thinkLevel = "low";
  first.params.message = "--a message that starts with a flag";
  first.params.nudge = "Keep it short.";
  first.params.attachments = [{ path: "uploads/sample.txt", mimeType: "text/plain" }];
  first.params.host.normalizeAttachments = async () => [{ path: "/workspace/Files/sample.txt", mimeType: "text/plain" }];
  first.params.host.systemPrompt = async () => ({ text: "Private instructions", renderedContext: "From Ada" });
  first.params.context = { sender: "Ada" };
  expect(await first.runtime.run(first.params)).toEqual({ text: "Done." });
  const invocation = JSON.parse(await readFile(join(dir, "invocation.json"), "utf8"));
  const file = invocation.args.at(-1);
  expect(invocation).toEqual({
    args: [
      "--mode", "json", "--session-id", expect.stringMatching(/^[\da-f-]{36}$/),
      "--model", "fixture/fixture-v1", "--thinking", "low", "--append-system-prompt", file,
    ],
    cwd: await realpath(dir),
    input: "--a message that starts with a flag\n\nAttached files:\n- /workspace/Files/sample.txt\n\nKeep it short.",
    saved: { runtime: "pi-cli", id: invocation.args[3] },
    prompt: "Private instructions",
    mode: 0o600,
  });
  await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
  expect(first.history.slice(0, 3).map(({ timestamp, ...event }) => event)).toEqual([
    { type: "user", text: "--a message that starts with a flag", attachments: [{ path: "uploads/sample.txt", mimeType: "text/plain" }] },
    { type: "system_prompt", text: "Private instructions" },
    { type: "system_context", context: { sender: "Ada" }, rendered: "From Ada" },
  ]);

  const later = await setup();
  later.params.host.sessionMeta = first.params.host.sessionMeta;
  later.params.thinkLevel = "unknown";
  await later.runtime.run(later.params);
  const resumed = JSON.parse(await readFile(join(dir, "invocation.json"), "utf8"));
  expect(resumed.args).toEqual(["--mode", "json", "--session-id", invocation.saved.id, "--append-system-prompt", expect.any(String)]);
  expect(resumed.prompt).toBe("System instructions");
  await expect(readFile(resumed.args.at(-1))).rejects.toMatchObject({ code: "ENOENT" });
});

test("notes a missing saved session once without retrying or warning on a first turn", async () => {
  await fakePi(`
const id = args[args.indexOf("--session-id") + 1];
fs.appendFileSync("attempts", id + "\\n");
console.error("Warning: No project session found with id '" + id + "'; creating a new session with that id.");
reply("A fresh answer.");
`);
  const first = await setup();
  expect(await first.runtime.run(first.params)).toEqual({ text: "A fresh answer." });
  expect(first.events).toEqual([{ type: "text", data: "A fresh answer." }]);

  const resumed = await setup();
  resumed.sessionMeta.set("cliSession", { runtime: "pi-cli", id: "session-missing" });
  expect(await resumed.runtime.run(resumed.params)).toEqual({ text: "A fresh answer." });
  expect(resumed.events).toEqual([
    { type: "text", data: "A fresh answer." },
    { type: "text", data: "\n\n_Note: the previous Pi session was not found; started a new one._" },
  ]);
  const attempts = (await readFile(join(dir, "attempts"), "utf8")).trim().split("\n");
  expect(attempts).toEqual([expect.stringMatching(/^[\da-f-]{36}$/), "session-missing"]);
  expect(resumed.sessionMeta.get("cliSession")).toEqual({ runtime: "pi-cli", id: "session-missing" });
});

test.each([
  ["a failed assistant with exit zero", `
emit({ type: "message_end", message: {
  role: "assistant", provider: "fixture", model: "fixture-v1", content: [], stopReason: "error",
  errorMessage: "404 not_found_error",
} });
`, "Pi CLI failed: 404 not_found_error"],
  ["signed-out stderr", `
console.error("No API key found for anthropic. Use /login.");
process.exitCode = 1;
`, "Pi CLI is not signed in: run \`pi auth login <provider>\` on this machine"],
  ["a nonzero exit with a long diagnostic", `
console.error("x".repeat(8192));
console.error("Hide this sixth line");
console.error("Could not start");
console.error("Retry later");
console.error("api_key=invented-key");
console.error("Request used Bearer invented-bearer");
console.error("Credential was " + process.env.TEST_PI_API_KEY);
process.exitCode = 3;
`, "Pi CLI failed: Could not start\nRetry later\napi_key=[REDACTED]\nRequest used Bearer [REDACTED]\nCredential was [REDACTED]"],
  ["a first turn that fails after Pi creates its session", `
console.error("Warning: No project session found with id 'example-id'; creating a new session with that id.");
console.error('Error: Model "fixture/missing" not found. Use --list-models to see available models.');
process.exitCode = 1;
`, 'Pi CLI failed: Error: Model "fixture/missing" not found. Use --list-models to see available models.'],
  ["a colored new-session warning with a diagnostic on the same line", `
process.stderr.write("\\u001b[33mWarning: No project session found with id 'example-id'; creating a new session with that id.\\u001b[39mfetch failed\\n");
process.exitCode = 1;
`, "Pi CLI failed: fetch failed"],
])("throws a user-facing error for %s", async (_scenario, script, message) => {
  vi.stubEnv("TEST_PI_API_KEY", "invented-environment-credential");
  await fakePi(script);
  const { runtime, params, events } = await setup();
  await expect(runtime.run(params)).rejects.toMatchObject({ userFacing: true, message });
  expect(events).toEqual([]);
});

test("Stop returns partial text, keeps the session and terminates the child process group", async () => {
  const tool = `
const fs = require("node:fs");
process.on("SIGTERM", () => { fs.writeFileSync("term", "received"); process.exit(); });
fs.writeFileSync("processes.json", JSON.stringify({ leader: process.ppid, tool: process.pid }));
console.log(JSON.stringify({ type: "message_update", assistantMessageEvent: {
  type: "text_delta", contentIndex: 0, delta: "Working...",
} }));
setInterval(() => {}, 1000);
`;
  await fakePi(`
const { spawn } = require("node:child_process");
spawn(process.execPath, ["-e", ${JSON.stringify(tool)}], { stdio: ["ignore", "inherit", "inherit"] });
process.on("SIGTERM", () => {});
setInterval(() => {}, 1000);
`);
  const { runtime, params, sessionMeta } = await setup();
  const controller = new AbortController();
  params.abortSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(4500)]);
  params.onEvent = (event) => {
    if (event.type === "text") controller.abort();
  };
  expect(await runtime.run(params)).toEqual({ text: "Working...", aborted: true });
  expect(sessionMeta.get("cliSession")).toEqual({ runtime: "pi-cli", id: expect.stringMatching(/^[\da-f-]{36}$/) });
  expect(await readFile(join(dir, "term"), "utf8")).toBe("received");
  const { leader, tool: child } = JSON.parse(await readFile(join(dir, "processes.json"), "utf8"));
  expect(() => process.kill(leader, 0)).toThrow(/ESRCH/);
  expect(() => process.kill(child, 0)).toThrow(/ESRCH/);
}, 9000);

test("uses the agent executable in preference to the gateway default and validates the override", async () => {
  const agentBinary = join(dir, "agent-pi");
  await fakePi('reply("Gateway binary");');
  await fakePi('reply("Agent binary");', agentBinary);
  const { runtime, params } = await setup();
  params.agent.extensions = { "pi-cli": { path: agentBinary } };
  expect(runtime.validateAgentConfig(params.agent)).toEqual({ valid: true, errors: [] });
  expect(await runtime.run(params)).toEqual({ text: "Agent binary" });
  await chmod(agentBinary, 0o644);
  expect(runtime.validateAgentConfig(params.agent)).toEqual({
    valid: false, errors: ["extensions.pi-cli.path must point to an executable file"],
  });
  await expect(runtime.run(params)).rejects.toMatchObject({
    userFacing: true,
    message: `Pi CLI is not installed (looked in: extensions.pi-cli.path ${agentBinary})`,
  });
});

test("discovers all models in a table larger than the captured stdout tail", async () => {
  await fakePi(`
if (args[0] !== "--list-models") process.exit(1);
console.log("not-in-table  ignore-me  32K");
console.log("provider  model  context  max-out  thinking  images");
for (let i = 0; i < 180; i++) console.log("fixture   orchard-" + i + "   32K   8K   yes   no");
console.log("unexpected trailing text");
`);
  const { runtime } = await setup();
  expect(await runtime.listModels()).toEqual(Array.from({ length: 180 }, (_, index) => ({
    id: `fixture/orchard-${index}`, label: `fixture / orchard-${index}`,
  })));
});

test.each([
  ["a header with no rows", 'console.log("provider  model  context  max-out  thinking  images");'],
  ["login guidance", 'console.log("No models available. Use /login or set an API key.");'],
  ["unrecognized output", 'console.log("fixture  sample-model  32K");'],
  ["a nonzero exit", `
console.log("provider  model  context");
console.log("fixture   partial-model  32K");
process.exitCode = 1;
`],
  ["a timed-out listing", `
console.log("provider  model  context");
console.log("fixture   partial-model  32K");
setTimeout(() => {}, 6500);
`],
])("returns no models for %s", async (_scenario, script) => {
  await fakePi(script);
  const { runtime } = await setup();
  expect(await runtime.listModels()).toEqual([]);
}, 8000);

test("reports the installed Pi version and login command with no provider-wide sign-in claim", async () => {
  await fakePi(`
if (args.join(" ") !== "--version") throw new Error("Unexpected status probe");
console.log("1.8.0");
`);
  const { runtime } = await setup();
  const loginCommand = "pi auth login <provider>";
  expect(await runtime.status()).toEqual({ installed: true, version: "1.8.0", loginCommand });
  await rm(binary);
  expect(await runtime.status()).toEqual({ installed: false, loginCommand });
});

test("passes a model chosen in the model picker to Pi unchanged", async () => {
  await fakePi(`reply(args[args.indexOf("--model") + 1]);`);
  const { runtime, params } = await setup();
  params.agent.model = { provider: "pi-cli", model: "openrouter/anthropic/claude-haiku-5.5" };
  expect(await runtime.run(params)).toEqual({ text: "openrouter/anthropic/claude-haiku-5.5" });
  params.model = { provider: "pi-cli", model: "opencode-go/claude-haiku-5-5" };
  expect(await runtime.run(params)).toEqual({ text: "opencode-go/claude-haiku-5-5" });
  params.model = { provider: "openrouter", model: "anthropic/claude-haiku-5.5" };
  expect(await runtime.run(params)).toEqual({ text: "openrouter/anthropic/claude-haiku-5.5" });
  params.model = { provider: "pi-cli", model: "gpt-4o-mini" };
  expect(await runtime.run(params)).toEqual({ text: "pi-cli/gpt-4o-mini" });
});

test("finds Pi on the login-shell PATH and accepts a providerless model override", async () => {
  const gatewayPath = join(dir, "gateway-bin");
  await mkdir(gatewayPath);
  await symlink(process.execPath, join(gatewayPath, "node"));
  const shell = join(dir, "login-shell");
  await writeFile(shell, `#!/bin/sh
export PATH="${dir}"
exec /bin/sh -c "$2"
`, { mode: 0o755 });
  vi.stubEnv("SHELL", shell);
  vi.stubEnv("PATH", gatewayPath);
  await fakePi(`
const model = args[args.indexOf("--model") + 1];
const thinking = args[args.indexOf("--thinking") + 1];
reply(model + ":" + thinking);
`);
  const { runtime, params } = await setup({});
  params.agent.model = { provider: "fixture", model: "fixture-v1" };
  params.model = { model: "other-model" };
  params.thinkLevel = "off";
  expect(runtime.resolveDisplayModel(params.agent)).toEqual({ provider: "fixture", model: "fixture-v1" });
  expect(await runtime.run(params)).toEqual({ text: "other-model:off" });
});

const metaUsages = (history: HistoryEvent[]) => history.flatMap((event) => event.type === "meta" ? [event.usage] : []);

test("forwards each call's usage, with cost trimmed to input/output/total", async () => {
  await fakePi(`
const usage = (input, cacheRead, extra = {}) => ({
  input, output: 7, cacheRead, cacheWrite: 3, totalTokens: input + 7 + cacheRead + 3, ...extra,
});
const end = (stopReason, usage) => emit({ type: "message_end", message: {
  role: "assistant", provider: "fixture", model: "fixture-v1", stopReason, content: [{ type: "text", text: "Hi" }], usage,
} });
end("toolUse", usage(100, 400));
end("stop", usage(150, 500, { cost: { input: 0.25, output: 0.5, cacheRead: 0.125, cacheWrite: 0.0625, total: 0.9375 } }));
`);
  const { runtime, params, history } = await setup();
  await runtime.run(params);
  expect(metaUsages(history)).toEqual([
    { input: 100, output: 7, cacheRead: 400, cacheWrite: 3, totalTokens: 510 },
    { input: 150, output: 7, cacheRead: 500, cacheWrite: 3, totalTokens: 660, cost: { input: 0.25, output: 0.5, total: 0.9375 } },
  ]);
});

test.each([
  ["missing", "undefined"],
  ["malformed", JSON.stringify({ input: "many", output: 1 })],
])("omits usage on a call with %s usage, keeps its text, and the earlier call's usage stays", async (_name, usage) => {
  await fakePi(`
emit({ type: "message_end", message: { role: "assistant", provider: "fixture", model: "fixture-v1", stopReason: "toolUse",
  content: [{ type: "text", text: "First" }], usage: { input: 5, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 6 } } });
emit({ type: "message_end", message: { role: "assistant", provider: "fixture", model: "fixture-v1", stopReason: "stop",
  content: [{ type: "text", text: "Second" }], usage: ${usage} } });
`);
  const { runtime, params, history } = await setup();
  expect(await runtime.run(params)).toEqual({ text: "Second" });
  expect(metaUsages(history)).toEqual([{ input: 5, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 6 }, undefined]);
  expect(history).toContainEqual(expect.objectContaining({ type: "assistant_text", text: "Second" }));
});

test("omits usage when the call ended in an error", async () => {
  await fakePi(`
emit({ type: "message_end", message: { role: "assistant", provider: "fixture", model: "fixture-v1", stopReason: "error",
  errorMessage: "boom", content: [], usage: { input: 5, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 6 } } });
`);
  const { runtime, params, history } = await setup();
  await runtime.run(params).catch(() => undefined);
  expect(metaUsages(history)).toEqual([undefined]);
});
