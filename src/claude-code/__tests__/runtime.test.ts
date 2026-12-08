import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createClaudeCodeExtension } from "../index.js";
import { bluePng, redPng } from "../../__tests__/fixtures/inline-images.js";
import { reportBackFixture } from "../../__tests__/fixtures/report-back.js";
import type { HistoryEvent, RuntimeRunParams, StreamEvent } from "../../local-cli/runtime.js";

let dir: string;
let binary: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "yoplai-claude-test-"));
  binary = join(dir, "claude");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

async function fakeClaude(script: string, file = binary, readInput = true) {
  await writeFile(file, `#!/usr/bin/env node
const fs = require("node:fs");
const input = ${readInput ? 'fs.readFileSync(0, "utf8")' : '""'};
const args = process.argv.slice(2);
const emit = (event) => console.log(JSON.stringify(event));
${script}
`);
  await chmod(file, 0o755);
}

async function setup(config: { path?: string } = { path: binary }) {
  const extension = createClaudeCodeExtension();
  await extension.start({ getConfig: () => ({ extensions: { "claude-code": config } }) });
  const [runtime] = extension.getRuntimes();
  const events: StreamEvent[] = [];
  const history: HistoryEvent[] = [];
  const sessionMeta = new Map<string, unknown>();
  const params: RuntimeRunParams = {
    agent: { model: { model: "default" } },
    message: "  [Ada]\nSay hello.\n",
    workspaceDir: dir,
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
    abortSignal: new AbortController().signal,
  };
  return { runtime, params, events, history, sessionMeta };
}

test("passes report-back context to a nested Claude command but not status", async () => {
  const reportBack = await reportBackFixture(dir);
  await fakeClaude(`
if (args[0] === "--version") {
  ${reportBack.recordProbe}
  console.log("2.1.336");
} else if (args[0] === "auth") {
  console.log(JSON.stringify({ loggedIn: true }));
} else {
  ${reportBack.invoke}
  emit({ type: "result", result: "Done." });
}
`);
  const { runtime, params } = await setup();
  expect(await runtime.run({ ...params, env: reportBack.env })).toEqual({ text: "Done." });
  await reportBack.expectNestedEnv();
  expect(await runtime.status()).toMatchObject({ version: "2.1.336", signedIn: true });
  await reportBack.expectProbeEnv();
});

test("sends the original message on stdin, streams Claude's answer, and records the turn", async () => {
  await fakeClaude(`
fs.writeFileSync("invocation.json", JSON.stringify({ args, input, cwd: process.cwd() }));
emit({ type: "system", subtype: "init", model: "claude-example" });
emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "Consider" } } });
emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Hel" } } });
emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "lo!" } } });
emit({ type: "assistant", message: { content: [{ type: "thinking", thinking: "Consider" }, { type: "text", text: "Hello!" }], stop_reason: "end_turn" } });
emit({ type: "result", result: "Hello!" });
`);
  const { runtime, params, events, history } = await setup();
  expect(await runtime.run(params)).toEqual({ text: "Hello!" });
  expect(JSON.parse(await readFile(join(dir, "invocation.json"), "utf8"))).toEqual({
    args: [
      "--print", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
      "--permission-mode", "bypassPermissions", "--system-prompt-snapshot", "off", "--append-system-prompt", "System instructions",
    ],
    input: "  [Ada]\nSay hello.\n",
    cwd: await realpath(dir),
  });
  expect(events[0]).toEqual({ type: "thinking", data: "Consider" });
  const textDeltas = events.slice(1).map((event) => event.type === "text" ? event.data : undefined);
  expect(textDeltas).not.toContain(undefined);
  expect(textDeltas.join("")).toBe("Hello!");
  expect(history.map(({ timestamp, ...event }) => event)).toEqual([
    { type: "user", text: "  [Ada]\nSay hello.\n" },
    { type: "system_prompt", text: "System instructions" },
    { type: "assistant_thinking", text: "Consider" },
    ...textDeltas.map((text) => ({ type: "assistant_text", text })),
    { type: "meta", provider: "claude-code", model: "claude-example", stopReason: "end_turn" },
    { type: "turn_end" },
  ]);
});

test("shows tool activity and keeps an earlier message visible when the final answer is NO_REPLY", async () => {
  await fakeClaude(`
emit({ type: "assistant", message: { content: [{ type: "text", text: "Checking the file." }] } });
emit({ type: "assistant", parent_tool_use_id: "outer", message: { content: [
  { type: "tool_use", id: "read-1", name: "Read", input: { file_path: "sample.txt" } },
] } });
emit({ type: "user", parent_tool_use_id: "outer", message: { content: [
  { type: "tool_result", tool_use_id: "read-1", content: [{ type: "text", text: "Missing file" }], is_error: true },
] } });
emit({ type: "assistant", message: { content: [{ type: "text", text: "NO_REPLY" }] } });
emit({ type: "result", result: "NO_REPLY" });
`);
  const { runtime, params, events, history } = await setup();
  expect(await runtime.run(params)).toEqual({ text: "NO_REPLY" });
  expect(events).toEqual([
    { type: "text", data: "Checking the file." },
    { type: "tool_start", toolName: "Read" },
    { type: "tool_call", id: "read-1", name: "Read", arguments: { file_path: "sample.txt" }, parentToolCallId: "outer" },
    { type: "tool_end", toolName: "Read", isError: true },
    { type: "tool_result", id: "read-1", name: "Read", content: "Missing file", isError: true, parentToolCallId: "outer" },
    { type: "text", data: "NO_REPLY" },
  ]);
  expect(history.slice(2, 6).map(({ timestamp, ...event }) => event)).toEqual([
    { type: "assistant_text", text: "Checking the file." },
    { type: "tool_call", id: "read-1", name: "Read", args: { file_path: "sample.txt" }, parentToolCallId: "outer" },
    { type: "tool_result", id: "read-1", name: "Read", content: "Missing file", isError: true, parentToolCallId: "outer" },
    { type: "assistant_text", text: "NO_REPLY" },
  ]);
});

test("streams nested deltas once and still shows the main message without deltas", async () => {
  await fakeClaude(`
emit({ type: "stream_event", parent_tool_use_id: "search", event: { type: "message_start", message: { id: "nested" } } });
emit({ type: "stream_event", parent_tool_use_id: "search", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Found it." } } });
emit({ type: "assistant", parent_tool_use_id: "search", message: { id: "nested", content: [{ type: "text", text: "Found it." }] } });
emit({ type: "assistant", message: { id: "main", content: [{ type: "text", text: "Done." }] } });
emit({ type: "result", result: "Done." });
`);
  const { runtime, params, events, history } = await setup();
  expect(await runtime.run(params)).toEqual({ text: "Done." });
  expect(events).toEqual([
    { type: "text", data: "Found it." },
    { type: "text", data: "Done." },
  ]);
  expect(history.filter((event) => event.type === "assistant_text")).toEqual([
    expect.objectContaining({ text: "Found it." }),
    expect.objectContaining({ text: "Done." }),
  ]);
});

test("passes normalized attachment paths, the turn's model and effort, and history context", async () => {
  await fakeClaude(`
fs.writeFileSync("invocation.json", JSON.stringify({ args, input }));
emit({ type: "result", result: "Read it." });
`);
  const { runtime, params, history } = await setup();
  const original = { path: "upload/photo.png", mimeType: "image/png" };
  params.attachments = [original];
  params.host.normalizeAttachments = async ([file]) => [{ ...file, path: "/workspace/Files/photo.png" }];
  params.host.systemPrompt = async () => ({ text: "System instructions", renderedContext: "From Ada" });
  params.context = { kind: "web", name: "Ada" };
  params.message = "Read the photo.";
  params.nudge = "Keep the answer short.";
  params.model = { model: "opus" };
  params.thinkLevel = "high";
  await runtime.run(params);
  expect(JSON.parse(await readFile(join(dir, "invocation.json"), "utf8"))).toEqual({
    args: [
      "--print", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
      "--model", "opus", "--effort", "high", "--permission-mode", "bypassPermissions", "--system-prompt-snapshot", "off",
      "--append-system-prompt", "System instructions",
    ],
    input: "Read the photo.\n\nAttached files:\n- /workspace/Files/photo.png\n\nKeep the answer short.",
  });
  expect(history.slice(0, 3).map(({ timestamp, ...event }) => event)).toEqual([
    { type: "user", text: "Read the photo.", attachments: [{ path: "upload/photo.png", mimeType: "image/png" }] },
    { type: "system_prompt", text: "System instructions" },
    { type: "system_context", context: { kind: "web", name: "Ada" }, rendered: "From Ada" },
  ]);
});

test("uses host metadata to resume a previous turn and leaves a new conversation independent", async () => {
  await fakeClaude(`
const priorId = args.includes("--resume") ? args[args.indexOf("--resume") + 1] : undefined;
emit({ type: "system", subtype: "init", session_id: priorId ?? input });
emit({ type: "result", result: priorId ? "Resumed " + priorId : "Started fresh" });
`);
  const first = await setup();
  first.params.message = "session-sky";
  expect(await first.runtime.run(first.params)).toEqual({ text: "Started fresh" });
  expect(first.sessionMeta.get("cliSession")).toEqual({ runtime: "claude-code", id: "session-sky" });

  const later = await setup();
  later.params.host.sessionMeta = first.params.host.sessionMeta;
  later.params.message = "Does this continue?";
  expect(await later.runtime.run(later.params)).toEqual({ text: "Resumed session-sky" });

  const fresh = await setup();
  fresh.sessionMeta.set("cliSession", { runtime: "another-cli", id: "session-elsewhere" });
  fresh.params.message = "session-garden";
  expect(await fresh.runtime.run(fresh.params)).toEqual({ text: "Started fresh" });
  expect(fresh.sessionMeta.get("cliSession")).toEqual({ runtime: "claude-code", id: "session-garden" });
});

test("shows the last five stderr lines with inherited and turn-only credentials redacted", async () => {
  vi.stubEnv("ANTHROPIC_API_KEY", "fake-inherited-credential");
  await fakeClaude(`
console.error("x".repeat(8192));
console.error("Hide this sixth line");
console.error("Unable to start");
console.error("api_key=fake-api-key");
console.error("Authorization: Bearer fake-header-token");
console.error("Request used Bearer fake-bearer-token");
console.error("Credentials were fake-inherited-credential and " + process.env.ANTHROPIC_API_KEY);
process.exitCode = 1;
`);
  const { runtime, params, events } = await setup();
  await expect(runtime.run({ ...params, env: { ANTHROPIC_API_KEY: "fake-turn-credential" } })).rejects.toMatchObject({
    userFacing: true,
    message: [
      "Claude Code failed: Unable to start",
      "api_key=[REDACTED]",
      "Authorization: [REDACTED]",
      "Request used Bearer [REDACTED]",
      "Credentials were [REDACTED] and [REDACTED]",
    ].join("\n"),
  });
  expect(events).toEqual([]);
});

test("turns an unsuccessful Claude result into a login instruction even with exit code zero", async () => {
  await fakeClaude(`
emit({ type: "assistant", error: "authentication_failed", is_api_error_message: true, message: {
  content: [{ type: "text", text: "Not logged in" }],
} });
emit({ type: "result", subtype: "success", is_error: true, result: "Not logged in" });
`);
  const { runtime, params, events } = await setup();
  await expect(runtime.run(params)).rejects.toMatchObject({
    userFacing: true,
    message: "Claude Code is not signed in: run \`claude auth login\` on this machine",
  });
  expect(events).toEqual([]);
});

test("starts fresh after an early resume miss and emits one note without replaying the input in history", async () => {
  await fakeClaude(`
fs.appendFileSync("attempts.jsonl", JSON.stringify({ args, input }) + "\\n");
if (args.includes("--resume")) {
  console.error("No conversation found with session ID: session-gone");
  process.exitCode = 1;
} else {
  emit({ type: "system", subtype: "init", session_id: "session-new" });
  emit({ type: "assistant", message: { content: [{ type: "text", text: "Fresh reply" }] } });
  emit({ type: "result", result: "Fresh reply" });
}
`);
  const { runtime, params, events, history, sessionMeta } = await setup();
  sessionMeta.set("cliSession", { runtime: "claude-code", id: "session-gone" });
  params.message = "Try again.";
  expect(await runtime.run(params)).toEqual({ text: "Fresh reply" });
  const attempts = (await readFile(join(dir, "attempts.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  expect(attempts.map(({ args, input }) => [args.includes("--resume"), input])).toEqual([
    [true, "Try again."], [false, "Try again."],
  ]);
  expect(events).toEqual([
    { type: "text", data: "_Note: the previous Claude Code session was not found; started a new one._\n\n" },
    { type: "text", data: "Fresh reply" },
  ]);
  expect(history.filter(({ type }) => type === "user" || type === "turn_end").map(({ type }) => type))
    .toEqual(["user", "turn_end"]);
  expect(sessionMeta.get("cliSession")).toEqual({ runtime: "claude-code", id: "session-new" });
});

test("Stop keeps the partial reply and session ID and terminates Claude's process group", async () => {
  await fakeClaude(`
const { spawn } = require("node:child_process");
emit({ type: "system", subtype: "init", session_id: "session-stopped" });
const child = spawn(process.execPath, ["-e", ${JSON.stringify(`
  const fs = require("node:fs");
  process.on("SIGTERM", () => fs.writeFileSync("term", "received"));
  fs.writeFileSync("group.json", JSON.stringify({ leader: process.ppid, child: process.pid }));
  console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Working..." } } }));
  setTimeout(() => {}, 4200);
`)}], { stdio: ["ignore", "inherit", "inherit"] });
process.on("SIGTERM", () => {});
child.on("exit", () => {});
`);
  const { runtime, params, sessionMeta } = await setup();
  const controller = new AbortController();
  params.abortSignal = controller.signal;
  params.onEvent = (event) => {
    if (event.type === "text") controller.abort();
  };
  expect(await runtime.run(params)).toEqual({ text: "Working...", aborted: true });
  expect(sessionMeta.get("cliSession")).toEqual({ runtime: "claude-code", id: "session-stopped" });
  expect(await readFile(join(dir, "term"), "utf8")).toBe("received");
  const { leader, child } = JSON.parse(await readFile(join(dir, "group.json"), "utf8"));
  await vi.waitFor(() => {
    expect(() => process.kill(leader, 0)).toThrow(/ESRCH/);
    expect(() => process.kill(child, 0)).toThrow(/ESRCH/);
  });
}, 9000);

test("uses a configured agent binary ahead of the gateway default and diagnoses an invalid override", async () => {
  const agentBinary = join(dir, "agent-claude");
  await fakeClaude('emit({ type: "result", result: "Gateway binary" });');
  await fakeClaude('emit({ type: "result", result: "Agent binary" });', agentBinary);
  const { runtime, params } = await setup();
  params.agent.extensions = { "claude-code": { path: agentBinary } };
  expect(runtime.validateAgentConfig(params.agent)).toEqual({ valid: true, errors: [] });
  expect(await runtime.run(params)).toEqual({ text: "Agent binary" });
  await chmod(agentBinary, 0o644);
  expect(runtime.validateAgentConfig(params.agent)).toMatchObject({
    valid: false, errors: [expect.stringContaining("extensions.claude-code.path")],
  });
  await expect(runtime.run(params)).rejects.toMatchObject({
    userFacing: true,
    message: `Claude Code is not installed (looked in: extensions.claude-code.path ${agentBinary})`,
  });
});

test("uses a cached login-shell PATH when the gateway cannot find Claude on its own PATH", async () => {
  const shell = join(dir, "login-shell");
  const gatewayPath = join(process.execPath, "..");
  const calls = join(dir, "shell-calls");
  await writeFile(shell, `#!/bin/sh
printf '%s\\n' "$1" >> "${calls}"
printf 'Shell banner\\n'
export PATH="${dir}"
exec /bin/sh -c "$2"
`);
  await chmod(shell, 0o755);
  vi.stubEnv("SHELL", shell);
  vi.stubEnv("PATH", gatewayPath);
  await fakeClaude(`
fs.writeFileSync("invocation.json", JSON.stringify({ args, input }));
emit({ type: "result", result: process.env.PATH });
`);
  const { runtime, params } = await setup({});
  params.message = "Image: /workspace/photo.png\n\nDocument text.";
  params.thinkLevel = "minimal";
  params.host.normalizeAttachments = async () => { throw new Error("Durable has already handled attachments"); };
  expect(await runtime.run(params)).toEqual({ text: `${dir}:${gatewayPath}` });
  expect(JSON.parse(await readFile(join(dir, "invocation.json"), "utf8"))).toEqual({
    args: [
      "--print", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
      "--permission-mode", "bypassPermissions", "--system-prompt-snapshot", "off", "--append-system-prompt", "System instructions",
    ],
    input: "Image: /workspace/photo.png\n\nDocument text.",
  });
  const later = await setup({});
  expect(await later.runtime.run(later.params)).toEqual({ text: `${dir}:${gatewayPath}` });
  expect(await readFile(calls, "utf8")).toBe("-ilc\n");
  await rm(binary);
  await expect(later.runtime.run(later.params)).rejects.toMatchObject({
    userFacing: true,
    message: "Claude Code is not installed (looked in: PATH | login-shell PATH)",
  });
});

// Reads stdin by line (the probe waits for the reply before closing stdin) and answers the initialize request.
async function fakeProbe(reply: string, file = binary) {
  await fakeClaude(`
if (process.env.PID_FILE) fs.writeFileSync(process.env.PID_FILE, String(process.pid));
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  if (request.request?.subtype !== "initialize") return;
  const requestId = request.request_id;
  ${reply}
});
`, file, false);
}

const model = (value: string, displayName: string, resolvedModel?: string) => ({
  value, displayName, description: "free text", ...(resolvedModel ? { resolvedModel } : {}), supportsEffort: true,
});
const success = (models: unknown[]) =>
  `console.log(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: requestId, response: { models: ${JSON.stringify(models)} } } }));`;
const fallbackModels = [
  { id: "default", label: "CLI default" },
  { id: "sonnet", label: "Sonnet" },
  { id: "opus", label: "Opus" },
  { id: "haiku", label: "Haiku" },
  { id: "fable", label: "Fable" },
];

test("lists the models the installed CLI reports, with full names from resolvedModel", async () => {
  await fakeProbe(success([
    model("default", "Default (recommended)", "claude-opus-5-5"),
    model("opus", "Opus", "claude-opus-5-5"),
    model("claude-fable-5-2[1m]", "Fable", "claude-fable-5-2"),
    model("sonnet", "Sonnet", "claude-sonnet-5-5"),
    model("haiku", "Haiku", "claude-haiku-5-5-20261001"),
    model("mystery", "Mystery"),
    model("other", "Other", "gpt-x"),
  ]));
  const { runtime } = await setup();
  expect(await runtime.listModels()).toEqual([
    { id: "default", label: "CLI default" },
    { id: "opus", label: "Claude Opus 5.5" },
    { id: "claude-fable-5-2[1m]", label: "Claude Fable 5.2" },
    { id: "sonnet", label: "Claude Sonnet 5.5" },
    { id: "haiku", label: "Claude Haiku 5.5" },
    { id: "mystery", label: "Mystery" },
    { id: "other", label: "Other" },
  ]);
});

test("a CLI that reports only default lists only CLI default", async () => {
  await fakeProbe(success([model("default", "Default (recommended)")]));
  const { runtime } = await setup();
  expect(await runtime.listModels()).toEqual([{ id: "default", label: "CLI default" }]);
});

test.each([
  ["a non-success response", `console.log(JSON.stringify({ type: "control_response", response: { subtype: "error", request_id: requestId, error: "no" } }));`],
  ["an empty model list", success([])],
  ["a malformed reply", `console.log("not json"); process.exit(0);`],
  ["a non-zero exit", "process.exit(3);"],
])("falls back to the fixed list on %s", async (_name, reply) => {
  await fakeProbe(reply);
  const { runtime } = await setup();
  expect(await runtime.listModels()).toEqual(fallbackModels);
});

test("falls back when the CLI is missing", async () => {
  const { runtime } = await setup({ path: join(dir, "nowhere") });
  expect(await runtime.listModels()).toEqual(fallbackModels);
});

test("falls back after 5 s when the CLI never answers, and kills it", async () => {
  const pidFile = join(dir, "pid");
  vi.stubEnv("PID_FILE", pidFile);
  await fakeProbe("");
  const { runtime } = await setup();
  const started = Date.now();
  expect(await runtime.listModels()).toEqual(fallbackModels);
  expect(Date.now() - started).toBeLessThan(6500);
  const pid = Number(await readFile(pidFile, "utf8"));
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 4000 });
}, 15000);

test("reports the CLI's version and login state and advertises Claude model aliases", async () => {
  await fakeClaude(`
if (args[0] === "--version") console.log("2.1.336 (Claude Code)");
if (args.join(" ") === "auth status") {
  const loggedIn = process.env.TEST_CLAUDE_SIGNED_OUT !== "1";
  console.log(JSON.stringify({ loggedIn, authMethod: loggedIn ? "claude.ai" : "none" }));
  if (!loggedIn) process.exitCode = 1;
}
`);
  const { runtime, params } = await setup();
  expect(runtime.resolveDisplayModel(params.agent)).toEqual({ provider: "claude-code", model: "default" });
  expect(await runtime.status()).toEqual({
    installed: true, binaryPath: binary, version: "2.1.336", signedIn: true, loginCommand: "claude auth login",
  });
  vi.stubEnv("TEST_CLAUDE_SIGNED_OUT", "1");
  expect(await runtime.status()).toEqual({
    installed: true, binaryPath: binary, version: "2.1.336", signedIn: false, loginCommand: "claude auth login",
  });
  await rm(binary);
  expect(await runtime.status()).toEqual({ installed: false, loginCommand: "claude auth login" });
});

test("treats blank gateway and agent paths as absent and detects Claude on PATH", async () => {
  vi.stubEnv("PATH", [dir, process.env.PATH].join(delimiter));
  await fakeClaude('emit({ type: "result", result: "Detected Claude" });');
  const { runtime, params } = await setup({ path: "  " });
  params.agent.extensions = { "claude-code": { path: "" } };

  expect(runtime.validateAgentConfig(params.agent)).toEqual({ valid: true, errors: [] });
  expect(await runtime.status()).toMatchObject({ installed: true, binaryPath: binary });
  expect(await runtime.run(params)).toEqual({ text: "Detected Claude" });
});

test("reports the detected binary within the gateway deadline when both metadata probes stall", async () => {
  vi.stubEnv("PATH", [dir, process.env.PATH].join(delimiter));
  await fakeClaude("setInterval(() => {}, 1000);");
  const { runtime } = await setup({});
  expect(await runtime.status()).toEqual({ installed: true, binaryPath: binary, loginCommand: "claude auth login" });
}, 8_000);

test("maps the recorded Claude 2.1.336 stream, including its final stop reason", async () => {
  // Recorded from the native CLI with a loopback model endpoint and scrubbed before saving.
  const fixture = await readFile(new URL("./fixtures/claude-2.1.336.jsonl", import.meta.url), "utf8");
  await fakeClaude(`process.stdout.write(${JSON.stringify(fixture)});`);
  const { runtime, params, events, history } = await setup();
  expect(await runtime.run(params)).toEqual({ text: "A blue tulip." });
  expect(events).toEqual([
    { type: "thinking", data: "I should read the file." },
    { type: "text", data: "Checking the file." },
    { type: "tool_start", toolName: "Read" },
    { type: "tool_call", id: "toolu_fixture_read", name: "Read", arguments: { file_path: "/workspace/sample.txt" } },
    { type: "tool_end", toolName: "Read", isError: false },
    { type: "tool_result", id: "toolu_fixture_read", name: "Read", content: "A blue tulip.", isError: false },
    { type: "text", data: "A blue " },
    { type: "text", data: "tulip." },
  ]);
  expect(history.at(-2)).toMatchObject({
    type: "meta", provider: "claude-code", model: "claude-sonnet-4-6", stopReason: "end_turn",
  });
  expect(history.at(-1)).toMatchObject({ type: "turn_end" });
});

test("uses all blocks of the final main assistant message when there is no result text", async () => {
  await fakeClaude(`
emit({ type: "assistant", message: { id: "earlier", content: [{ type: "text", text: "Preface." }] } });
emit({ type: "stream_event", event: { type: "message_start", message: { id: "answer" } } });
emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "First line. " } } });
emit({ type: "assistant", message: { id: "answer", content: [{ type: "text", text: "First line. " }] } });
emit({ type: "assistant", parent_tool_use_id: "subagent", message: {
  id: "nested", content: [{ type: "text", text: "A subagent note." }],
} });
emit({ type: "assistant", message: { id: "answer", content: [{ type: "text", text: "Second line." }] } });
emit({ type: "result" });
`);
  const { runtime, params, events } = await setup();
  expect(await runtime.run(params)).toEqual({ text: "First line. Second line." });
  expect(events).toEqual([
    { type: "text", data: "Preface." },
    { type: "text", data: "First line. " },
    { type: "text", data: "A subagent note." },
    { type: "text", data: "Second line." },
  ]);
});

test("uses a private prompt file when the prompt exceeds the OS argument limit and removes it afterward", async () => {
  await fakeClaude(`
const file = args[args.indexOf("--append-system-prompt-file") + 1];
fs.writeFileSync("prompt-path.txt", file);
const prompt = fs.readFileSync(file, "utf8");
const mode = fs.statSync(file).mode & 0o777;
emit({ type: "result", result: [prompt.length, prompt.slice(0, 5), prompt.slice(-4), mode].join(" ") });
`);
  const { runtime, params } = await setup();
  params.host.systemPrompt = async () => ({ text: "First" + "x".repeat(2 * 1024 * 1024) + "Last" });
  expect(await runtime.run(params)).toEqual({ text: "2097161 First Last 384" });
  const file = await readFile(join(dir, "prompt-path.txt"), "utf8");
  await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
});

test("keeps quoted credentials and the clipped part of a long stderr line out of chat", async () => {
  await fakeClaude(`
console.error("Authorization: " + "x".repeat(8192));
console.error('{"api_key":"invented-key","Authorization":"opaque-value","message":"Unavailable"}');
process.exitCode = 1;
`);
  const { runtime, params } = await setup();
  await expect(runtime.run(params)).rejects.toMatchObject({
    userFacing: true,
    message: 'Claude Code failed: {"api_key":"[REDACTED]","Authorization":"[REDACTED]","message":"Unavailable"}',
  });
});

test("opens the host MCP endpoint with a private temporary config while keeping user servers available", async () => {
  await fakeClaude(`
const at = args.indexOf("--mcp-config");
const file = at < 0 ? null : args[at + 1];
fs.writeFileSync("mcp-invocation.json", JSON.stringify({
  file, strict: args.includes("--strict-mcp-config"),
  mode: file && (fs.statSync(file).mode & 0o777),
  config: file && JSON.parse(fs.readFileSync(file, "utf8")),
}));
emit({ type: "result", result: "Done." });
`);
  const { runtime, params } = await setup();
  params.host.mcp = async () => ({ url: "http://127.0.0.1:41234/mcp", token: "invented-token", resolveTool: () => undefined });
  expect(await runtime.run(params)).toEqual({ text: "Done." });
  const invocation = JSON.parse(await readFile(join(dir, "mcp-invocation.json"), "utf8"));
  expect(invocation).toMatchObject({
    strict: false, mode: 0o600, config: {
      mcpServers: { yoplai: { type: "http", url: "http://127.0.0.1:41234/mcp", headers: { Authorization: "Bearer invented-token" } } },
    },
  });
  await expect(readFile(invocation.file)).rejects.toMatchObject({ code: "ENOENT" });
});

test("shows Yoplai tool names and views and hides bookkeeping in the stream and history", async () => {
  await fakeClaude(`
emit({ type: "assistant", message: { content: [
  { type: "tool_use", id: "file-1", name: "mcp__yoplai__send_file", input: { path: "orchard.txt" } },
  { type: "tool_use", id: "hidden-1", name: "mcp__yoplai__note_turn", input: {} },
  { type: "tool_use", id: "other-1", name: "mcp__notes__read", input: {} },
] } });
emit({ type: "user", message: { content: [
  { type: "tool_result", tool_use_id: "file-1", content: "File sent to user" },
  { type: "tool_result", tool_use_id: "hidden-1", content: "Private note" },
  { type: "tool_result", tool_use_id: "other-1", content: "Six pears" },
] } });
emit({ type: "result", result: "Done." });
`);
  const { runtime, params, events, history } = await setup();
  const fileView = { server: "yoplai", tool: "send_file", resourceUri: "ui://yoplai/file-viewer" };
  const reference = { ...fileView, recordId: "orchard-view" };
  function resolveTool(name: string, id: string, phase: "call"): { name: string; hidden?: boolean; view?: typeof fileView } | undefined;
  function resolveTool(name: string, id: string, phase: "result"): { name: string; hidden?: boolean; view?: typeof reference } | undefined;
  function resolveTool(name: string, id: string, phase: "call" | "result"): { name: string; hidden?: boolean; view?: typeof fileView } | undefined {
    if (name === "note_turn" && id === "hidden-1") return { name, hidden: true };
    if (name === "send_file" && id === "file-1") return { name, view: phase === "call" ? fileView : reference };
  }
  params.host.mcp = async () => ({
    url: "http://127.0.0.1:41234/mcp", token: "invented-token", resolveTool,
  });
  await runtime.run(params);
  expect(events).toEqual([
    { type: "tool_start", toolName: "send_file" },
    { type: "tool_call", id: "file-1", name: "send_file", view: fileView, arguments: { path: "orchard.txt" } },
    { type: "tool_start", toolName: "mcp__notes__read" },
    { type: "tool_call", id: "other-1", name: "mcp__notes__read", arguments: {} },
    { type: "tool_end", toolName: "send_file", isError: false },
    { type: "tool_result", id: "file-1", name: "send_file", view: reference, content: "File sent to user", isError: false },
    { type: "tool_end", toolName: "mcp__notes__read", isError: false },
    { type: "tool_result", id: "other-1", name: "mcp__notes__read", content: "Six pears", isError: false },
  ]);
  expect(history.filter(({ type }) => type === "tool_call" || type === "tool_result").map(({ timestamp, ...event }) => event)).toEqual([
    { type: "tool_call", id: "file-1", name: "send_file", view: fileView, args: { path: "orchard.txt" } },
    { type: "tool_call", id: "other-1", name: "mcp__notes__read", args: {} },
    { type: "tool_result", id: "file-1", name: "send_file", view: reference, content: "File sent to user", isError: false },
    { type: "tool_result", id: "other-1", name: "mcp__notes__read", content: "Six pears", isError: false },
  ]);
});

test.each([
  { name: "one image", data: [redPng] },
  { name: "two images", data: [redPng, bluePng] },
  { name: "omitted images", data: undefined },
  { name: "empty images", data: [] },
  { name: "an image after E2BIG and a missing session", data: [redPng], retry: true },
])("sends the Claude normal prompt with $name", async ({ data, retry }) => {
  await fakeClaude(`
    fs.appendFileSync("image-attempts.jsonl", JSON.stringify({ args, input }) + "\\n");
    if (args.includes("--resume")) {
      console.error("No conversation found with session ID: session-gone");
      process.exitCode = 1;
    } else {
      emit({ type: "result", result: "Done." });
    }
  `);
  const { runtime, params, sessionMeta } = await setup();
  if (retry) {
    sessionMeta.set("cliSession", { runtime: "claude-code", id: "session-gone" });
    params.host.systemPrompt = async () => ({ text: "x".repeat(2_000_000) });
  }
  const images = data?.map((bytes) => ({ type: "image" as const, mimeType: "image/png", data: bytes }));
  expect(await runtime.run({ ...params, ...(images === undefined ? {} : { images }) }))
    .toMatchObject({ text: expect.stringMatching(/Done\.$/) });
  const attempts = (await readFile(join(dir, "image-attempts.jsonl"), "utf8"))
    .trimEnd().split("\n").map((line) => JSON.parse(line));
  expect(attempts).toHaveLength(retry ? 2 : 1);
  for (const [index, { args, input }] of attempts.entries()) {
    expect(args).toEqual([
      "--print", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
      ...(data?.length ? ["--input-format", "stream-json"] : []),
      "--permission-mode", "bypassPermissions", "--system-prompt-snapshot", "off",
      ...(retry && index === 0 ? ["--resume", "session-gone"] : []),
      ...(retry ? ["--append-system-prompt-file", expect.stringMatching(/prompt\.txt$/)] : ["--append-system-prompt", "System instructions"]),
    ]);
    if (!data?.length) {
      expect(input).toBe("  [Ada]\nSay hello.\n");
    } else {
      const [line, end, ...rest] = input.split("\n");
      expect([end, rest]).toEqual(["", []]);
      expect(JSON.parse(line)).toEqual({
        type: "user", message: { role: "user", content: [
          { type: "text", text: "  [Ada]\nSay hello.\n" },
          ...data.map((bytes) => ({ type: "image", source: { type: "base64", media_type: "image/png", data: bytes } })),
        ] },
      });
    }
  }
});
