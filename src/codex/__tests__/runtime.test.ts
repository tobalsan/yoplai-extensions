import { copyFile, chmod, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { bluePng, redPng } from "../../__tests__/fixtures/inline-images.js";
import { reportBackFixture } from "../../__tests__/fixtures/report-back.js";
import type { HistoryEvent, RuntimeRunParams, StreamEvent } from "../../local-cli/runtime.js";
import { createCodexExtension } from "../index.js";

const directories: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function setup(scenario: Record<string, unknown> = {}) {
  const workspaceDir = await mkdtemp(join(tmpdir(), "yoplai-codex-test-"));
  directories.push(workspaceDir);
  const path = join(workspaceDir, "codex");
  await copyFile(new URL("./fake-codex.cjs", import.meta.url), path);
  await chmod(path, 0o700);
  await writeFile(join(workspaceDir, "scenario.json"), JSON.stringify(scenario));
  const extension = createCodexExtension();
  const runtime = extension.getRuntimes()[0];
  const abort = new AbortController();
  const meta = new Map<string, unknown>();
  const stream: StreamEvent[] = [];
  const history: HistoryEvent[] = [];
  const params: RuntimeRunParams = {
    workspaceDir,
    agent: { model: { model: "default" }, extensions: { codex: { path } } },
    message: "Use the synthetic file tool.",
    abortSignal: abort.signal,
    host: {
      sessionMeta: {
        async read(key) { return meta.get(key); },
        async write(key, value) { meta.set(key, value); },
      },
      async systemPrompt() { return { text: "Synthetic instructions", renderedContext: "Test context" }; },
      async normalizeAttachments(list) { return list; },
    },
    onEvent(event) { stream.push(event); },
    onHistoryEvent(event) { history.push(event); },
  };
  return { extension, runtime, params, stream, history, abort, meta, path };
}

test("passes report-back context to a nested Codex command but not model listing", async () => {
  const { extension, runtime, params, path } = await setup();
  const reportBack = await reportBackFixture(params.workspaceDir);
  await writeFile(join(params.workspaceDir, "scenario.json"), JSON.stringify({
    reportBack: reportBack.command, envKeys: reportBack.envKeys,
  }));
  await extension.start({ getConfig: () => ({ extensions: { codex: { path } } }) });
  params.host.mcp = async () => ({
    url: "http://127.0.0.1:29999/mcp",
    token: "synthetic-token",
    resolveTool: () => undefined,
  });
  await runtime.run({ ...params, env: { ...reportBack.env, YOPLAI_MCP_TOKEN: undefined } });
  await reportBack.expectNestedEnv();
  const [processInfo] = await calls(params.workspaceDir);
  expect(processInfo.hasToken).toBe(true);
  expect(await runtime.listModels()).toContainEqual({ id: "invented-one", label: "Invented One" });
  const probes = (await calls(params.workspaceDir)).filter(({ method }) => method === "probe-env");
  expect(probes.map(({ env }) => env)).toStrictEqual([reportBack.probeEnv, reportBack.probeEnv]);
});

test("replays the recorded Codex turn and returns only its final answer", async () => {
  const lines = await readFile(new URL("./fixtures/codex-0.174.0.jsonl", import.meta.url), "utf8");
  const { runtime, params, stream, history, meta } = await setup({
    events: lines.trim().split("\n").map((line) => JSON.parse(line)),
  });
  const reply = await runtime.run(params);
  expect(reply).toEqual({ text: "Synthetic file acknowledged." });
  expect(stream.every((event) => event.type === "text")).toBe(true);
  expect(stream.map((event) => event.type === "text" ? event.data : "").join(""))
    .toBe("I’ll call the requested stub tool.\n\nSynthetic file acknowledged.");
  expect(history.map(({ timestamp, ...event }) => event)).toEqual([
    { type: "user", text: "Use the synthetic file tool.", attachments: undefined },
    { type: "system_prompt", text: "Synthetic instructions" },
    { type: "system_context", context: undefined, rendered: "Test context" },
    ...["I", "’ll", " call", " the", " requested", " stub", " tool", ".", "\n\n", "Synthetic", " file", " acknowledged", "."]
      .map((text) => ({ type: "assistant_text", text })),
    { type: "meta", provider: "codex", model: "invented-model", stopReason: "completed" },
    { type: "turn_end" },
  ]);
  expect(meta.get("cliSession")).toEqual({ runtime: "codex", id: "thread-fixture" });
  const [processInfo] = await calls(params.workspaceDir);
  expect(() => process.kill(-processInfo.pid, 0)).toThrow(/ESRCH/);
});

async function calls(workspaceDir: string) {
  const log = await readFile(join(workspaceDir, "calls.jsonl"), "utf8");
  return log.trim().split("\n").map((line) => JSON.parse(line));
}

test("resumes a saved native thread and sends the current instructions and turn input", async () => {
  const { runtime, params, history } = await setup();
  await runtime.run(params);
  const restartedRuntime = createCodexExtension().getRuntimes()[0];
  const attachment = { path: "/incoming/example.txt", mimeType: "text/plain" };
  await restartedRuntime.run({
    ...params,
    message: "  Keep these spaces.\n",
    nudge: "Synthetic nudge",
    attachments: [attachment],
    model: { model: "invented-override" },
    thinkLevel: "high",
    host: {
      ...params.host,
      async systemPrompt() { return { text: "Updated instructions" }; },
      async normalizeAttachments(list) { return [{ ...list[0], path: "/workspace/example.txt" }]; },
    },
  });
  const requests = await calls(params.workspaceDir);
  expect(requests.find((entry) => entry.method === "thread/start").params).toEqual({
    cwd: params.workspaceDir, approvalPolicy: "never", sandbox: "danger-full-access",
    developerInstructions: "Synthetic instructions", serviceName: "yoplai",
  });
  expect(requests.find((entry) => entry.method === "thread/resume")?.params).toEqual({
    threadId: "thread-fixture", cwd: params.workspaceDir, model: "invented-override",
    approvalPolicy: "never", sandbox: "danger-full-access", developerInstructions: "Updated instructions",
  });
  const turns = requests.filter((entry) => entry.method === "turn/start");
  expect(turns[0].params).not.toHaveProperty("model");
  expect(turns[0].params).not.toHaveProperty("effort");
  expect(turns[1].params).toEqual({
    threadId: "thread-fixture", cwd: params.workspaceDir, model: "invented-override", effort: "high",
    approvalPolicy: "never", sandboxPolicy: { type: "dangerFullAccess" },
    input: [{ type: "text", text: "  Keep these spaces.\n\n\nAttached files:\n- /workspace/example.txt\n\nSynthetic nudge" }],
  });
  expect(history.filter((event) => event.type === "user").at(-1)).toMatchObject({
    text: "  Keep these spaces.\n", attachments: [attachment],
  });
});

test("starts a fresh thread after a rollout miss and records the user once", async () => {
  const { runtime, params, stream, history, meta } = await setup({ missingRollout: true });
  meta.set("cliSession", { runtime: "codex", id: "missing-thread" });
  const result = await runtime.run(params);
  const requests = await calls(params.workspaceDir);
  expect(requests.filter(({ method }) => method?.startsWith("thread/")).map(({ method }) => method))
    .toEqual(["thread/resume", "thread/start"]);
  expect(history.filter(({ type }) => type === "user")).toHaveLength(1);
  expect(stream).toEqual([
    { type: "text", data: "_Note: the previous Codex thread was not found; started a new one._\n\n" },
  ]);
  expect(result).toEqual({ text: "" });
  expect(meta.get("cliSession")).toEqual({ runtime: "codex", id: "thread-fixture" });
});

test("Stop interrupts Codex and retains the accepted thread for the next turn", async () => {
  const { runtime, params, abort, meta } = await setup({
    waitForInterrupt: true,
    events: [{ method: "item/agentMessage/delta", params: { itemId: "partial", delta: "Partial" } }],
  });
  const result = await runtime.run({
    ...params,
    onEvent(event) { if (event.type === "text") abort.abort(); },
  });
  expect(result).toEqual({ text: "Partial", aborted: true });
  const requests = await calls(params.workspaceDir);
  expect(requests.find((entry) => entry.method === "turn/interrupt")?.params).toEqual({
    threadId: "thread-fixture", turnId: "turn-fixture",
  });
  expect(meta.get("cliSession")).toEqual({ runtime: "codex", id: "thread-fixture" });
  expect(() => process.kill(-requests[0].pid, 0)).toThrow(/ESRCH/);
}, 10_000);

test("uses a turn-scoped MCP bearer through the environment and lets the bridge own Yoplai events", async () => {
  const yoplaiItem = { type: "mcpToolCall", id: "yoplai-1", server: "yoplai", tool: "send_file", arguments: { path: "/example.txt" } };
  const otherItem = { type: "mcpToolCall", id: "notes-1", server: "notes", tool: "lookup", arguments: { key: "example" } };
  const { runtime, params, stream, history } = await setup({
    events: [yoplaiItem, otherItem].flatMap((item) => [
      { method: "item/started", params: { item } },
      { method: "item/completed", params: { item: { ...item, status: "completed", result: { content: [{ type: "text", text: "Found" }] } } } },
    ]),
  });
  const token = "invented-per-turn-bearer";
  params.host.mcp = async () => ({
    url: "http://127.0.0.1:29999/mcp",
    token,
    resolveTool: () => { throw new Error("The current bridge cannot resolve a Codex item ID"); },
  });
  await runtime.run(params);
  const [processInfo] = await calls(params.workspaceDir);
  expect(processInfo).toMatchObject({ cwd: await realpath(params.workspaceDir), hasToken: true });
  expect(processInfo.argv).toEqual([
    "-c", 'mcp_servers.yoplai.url="http://127.0.0.1:29999/mcp"',
    "-c", 'mcp_servers.yoplai.bearer_token_env_var="YOPLAI_MCP_TOKEN"', "app-server",
  ]);
  expect(JSON.stringify(processInfo)).not.toContain(token);
  expect(stream).toEqual([
    { type: "tool_start", toolName: "notes__lookup" },
    { type: "tool_call", id: "notes-1", name: "notes__lookup", arguments: { key: "example" } },
    { type: "tool_end", toolName: "notes__lookup", isError: false },
    { type: "tool_result", id: "notes-1", name: "notes__lookup", content: "Found", isError: false },
  ]);
  expect(history.filter(({ type }) => type.startsWith("tool_")).map(({ timestamp, ...event }) => event)).toEqual([
    { type: "tool_call", id: "notes-1", name: "notes__lookup", args: { key: "example" } },
    { type: "tool_result", id: "notes-1", name: "notes__lookup", content: "Found", isError: false },
  ]);
  delete params.host.mcp;
  await runtime.run(params);
  const [withoutMcp] = (await calls(params.workspaceDir)).filter((entry) => entry.pid).slice(-1);
  expect(withoutMcp.argv).toEqual(["app-server"]);
});

test("streams reasoning summaries and tool activity while retaining final NO_REPLY", async () => {
  const events: { method: string; params: unknown }[] = [
    { method: "item/reasoning/summaryTextDelta", params: { itemId: "reason-1", summaryIndex: 0, delta: "Check." } },
    { method: "item/reasoning/textDelta", params: { itemId: "reason-1", delta: "Raw reasoning" } },
    { method: "item/reasoning/summaryTextDelta", params: { itemId: "reason-1", summaryIndex: 1, delta: "Then act." } },
    { method: "item/completed", params: { item: { type: "agentMessage", id: "preface", phase: "commentary", text: "Checking." } } },
  ];
  const tools = [
    { type: "commandExecution", id: "sh", command: "printf synthetic", cwd: "/example", status: "completed", exitCode: 1, aggregatedOutput: "synthetic" },
    { type: "fileChange", id: "patch", changes: [{ path: "/example/test.txt" }], status: "failed" },
    { type: "webSearch", id: "web", query: "invented term" },
    { type: "dynamicToolCall", id: "dynamic", tool: "sample", arguments: { count: 2 }, status: "completed", success: true, contentItems: [{ type: "inputText", text: "Two" }] },
  ];
  for (const item of tools) {
    events.push({ method: "item/started", params: { item } }, { method: "item/completed", params: { item } });
  }
  events.push({ method: "item/completed", params: { item: { type: "agentMessage", id: "final", phase: "final_answer", text: "NO_REPLY" } } });
  const { runtime, params, stream, history } = await setup({ events });
  expect(await runtime.run(params)).toEqual({ text: "NO_REPLY" });
  expect(stream.filter(({ type }) => type === "thinking" || type === "text")).toEqual([
    { type: "thinking", data: "Check." },
    { type: "thinking", data: "\n\nThen act." },
    { type: "text", data: "Checking." },
    { type: "text", data: "\n\n" },
    { type: "text", data: "NO_REPLY" },
  ]);
  expect(stream.filter(({ type }) => type === "tool_call")).toEqual([
    { type: "tool_call", id: "sh", name: "shell", arguments: { command: "printf synthetic", cwd: "/example" } },
    { type: "tool_call", id: "patch", name: "apply_patch", arguments: { paths: ["/example/test.txt"] } },
    { type: "tool_call", id: "web", name: "web_search", arguments: { query: "invented term" } },
    { type: "tool_call", id: "dynamic", name: "sample", arguments: { count: 2 } },
  ]);
  expect(stream.filter(({ type }) => type === "tool_result")).toEqual([
    { type: "tool_result", id: "sh", name: "shell", content: "synthetic", isError: true },
    { type: "tool_result", id: "patch", name: "apply_patch", content: "", isError: true },
    { type: "tool_result", id: "web", name: "web_search", content: "", isError: false },
    { type: "tool_result", id: "dynamic", name: "sample", content: "Two", isError: false },
  ]);
  expect(history.flatMap((event) => event.type === "assistant_thinking" ? [event.text] : []))
    .toEqual(["Check.", "\n\nThen act."]);
});

test.each(["account", "retry-401"] as const)("shows the login command when Codex is signed out (%s)", async (mode) => {
  const { runtime, params, stream } = await setup({
    signedOut: mode === "account",
    waitForInterrupt: mode === "retry-401",
    events: mode === "retry-401" ? [{
      method: "error", params: {
        willRetry: true, error: {
          message: "Reconnecting... 2/5", codexErrorInfo: { responseStreamConnectionFailed: { httpStatusCode: 401 } },
        },
      },
    }] : [],
  });
  const timeout = setTimeout(() => abort.abort(), 1500);
  const abort = new AbortController();
  try {
    await expect(runtime.run({ ...params, abortSignal: abort.signal })).rejects.toMatchObject({
      userFacing: true, message: "Codex is not signed in: run `codex login` on this machine",
    });
  } finally {
    clearTimeout(timeout);
  }
  expect(stream).toEqual([]);
  const requests = await calls(params.workspaceDir);
  expect(requests.some(({ method }) => method === "turn/start")).toBe(mode === "retry-401");
  expect(() => process.kill(-requests[0].pid, 0)).toThrow(/ESRCH/);
}, 3000);

test.each([
  ["turn-failed", "Codex failed: Model is unavailable"],
  ["stderr-tail", "Codex failed: diagnostic 2\ndiagnostic 3\ndiagnostic 4\ndiagnostic 5\nlast diagnostic: [REDACTED]"],
  ["exit-mid-turn", "Codex failed: Unexpected app-server shutdown"],
])("reports %s failures as redacted user-facing errors", async (failure, message) => {
  const { runtime, params, stream } = await setup({ failure });
  params.host.mcp = async () => ({ url: "http://127.0.0.1:29999/mcp", token: "invented-bearer", resolveTool: () => undefined });
  await expect(runtime.run(params)).rejects.toMatchObject({ userFacing: true, message });
  expect(stream).toEqual([]);
});

test("continues after a retryable error unrelated to sign-in", async () => {
  const { runtime, params } = await setup({
    events: [
      { method: "error", params: { willRetry: true, error: { message: "Temporary network error" } } },
      { method: "item/completed", params: { item: { type: "agentMessage", id: "answer", phase: "final_answer", text: "Recovered." } } },
    ],
  });
  expect(await runtime.run(params)).toEqual({ text: "Recovered." });
});

test("accepts command and edit approvals, rejects elicitation, and logs only request methods", async () => {
  const { runtime, params } = await setup({ approvals: true });
  const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    await runtime.run(params);
    const requests = await calls(params.workspaceDir);
    expect(requests.filter((entry) => entry.id && !entry.method)).toEqual([
      { jsonrpc: "2.0", id: 4, result: { decision: "accept" } },
      { jsonrpc: "2.0", id: "edit", result: { decision: "accept" } },
      { jsonrpc: "2.0", id: "elicitation", error: { code: -32601, message: "Unsupported Codex server request" } },
    ]);
    expect(warnings.mock.calls).toEqual([
      ["Codex server request: item/commandExecution/requestApproval"],
      ["Codex server request: item/fileChange/requestApproval"],
      ["Codex server request: item/tool/requestUserInput"],
    ]);
  } finally {
    warnings.mockRestore();
  }
});

test("uses a configured agent executable ahead of the gateway path and validates bad overrides", async () => {
  const agent = await setup();
  const gateway = await setup();
  const extension = createCodexExtension();
  await extension.start({ getConfig: () => ({ extensions: { codex: { path: gateway.path } } }) });
  const runtime = extension.getRuntimes()[0];
  expect(runtime.validateAgentConfig(agent.params.agent)).toEqual({ valid: true, errors: [] });
  await runtime.run(agent.params);
  expect((await calls(agent.params.workspaceDir)).some((entry) => entry.method === "turn/start")).toBe(true);
  await expect(calls(gateway.params.workspaceDir)).rejects.toMatchObject({ code: "ENOENT" });
  const invalid = { ...agent.params.agent, extensions: { codex: { path: "/missing/codex" } } };
  expect(runtime.validateAgentConfig(invalid)).toEqual({
    valid: false, errors: ["extensions.codex.path must point to an executable file"],
  });
  await expect(runtime.run({ ...agent.params, agent: invalid })).rejects.toMatchObject({
    userFacing: true, message: "Codex is not installed (looked in: extensions.codex.path /missing/codex)",
  });
});

test("uses PATH and then the login-shell PATH when the configured path is blank", async () => {
  const { path, params } = await setup();
  const workspace = params.workspaceDir;
  const shell = join(workspace, "login-shell");
  await writeFile(shell, `#!/bin/sh\nprintf '%s' '__YOPLAI_PATH_START__${workspace}:${dirname(process.execPath)}__YOPLAI_PATH_END__'\n`, { mode: 0o700 });
  const extension = createCodexExtension();
  await extension.start({ getConfig: () => ({ extensions: { codex: { path: "  " } } }) });
  const runtime = extension.getRuntimes()[0];
  vi.stubEnv("PATH", `${workspace}:${dirname(process.execPath)}`);
  vi.stubEnv("SHELL", shell);
  try {
    expect(await runtime.status()).toMatchObject({ installed: true, binaryPath: path });
    vi.stubEnv("PATH", "");
    expect(await runtime.status()).toMatchObject({ installed: true, binaryPath: path });
  } finally {
    vi.unstubAllEnvs();
  }
});

test.each([
  ["signed-in", { signedIn: true }],
  ["signed-out", { signedIn: false }],
  ["probe-error", {}],
  ["probe-hangs", {}],
])("reports binary version and login status (%s)", async (loginStatus, expectedLogin) => {
  const { path } = await setup({ loginStatus });
  const extension = createCodexExtension();
  await extension.start({ getConfig: () => ({ extensions: { codex: { path } } }) });
  expect(await extension.getRuntimes()[0].status()).toEqual({
    installed: true, binaryPath: path, version: "0.174.0", loginCommand: "codex login", ...expectedLogin,
  });
}, 6500);

test.each([
  ["paged", [{ id: "default", label: "CLI default" }, { id: "invented-one", label: "Invented One" }, { id: "invented-two", label: "Invented Two" }]],
  ["failed", [{ id: "default", label: "CLI default" }]],
  ["hangs", [{ id: "default", label: "CLI default" }]],
])("lists visible Codex models with a default fallback (%s)", async (models, expected) => {
  const { path, params } = await setup({ models });
  const extension = createCodexExtension();
  await extension.start({ getConfig: () => ({ extensions: { codex: { path } } }) });
  expect(await extension.getRuntimes()[0].listModels()).toEqual(expected);
  const requests = await calls(params.workspaceDir);
  expect(requests[0].argv).toEqual(["app-server"]);
  if (models === "paged") {
    expect(requests.filter(({ method }) => method === "model/list").map(({ params }) => params.cursor)).toEqual([undefined, "next-page"]);
  }
}, 6500);

test.each([true, false])("Stop reaps descendants even when Codex acknowledges the interrupt (%s)", async (ignoreInterrupt) => {
  const { runtime, params, abort, meta } = await setup({
    waitForInterrupt: true,
    ignoreInterrupt,
    childIgnoresTerm: true,
    events: [{ method: "item/agentMessage/delta", params: { itemId: "partial", delta: "Stopping" } }],
  });
  const result = await runtime.run({
    ...params,
    onEvent(event) { if (event.type === "text") abort.abort(); },
  });
  expect(result).toEqual({ text: "Stopping", aborted: true });
  const requests = await calls(params.workspaceDir);
  expect(requests.some(({ method }) => method === "turn/interrupt")).toBe(true);
  expect(meta.get("cliSession")).toEqual({ runtime: "codex", id: "thread-fixture" });
  const group = -requests[0].pid;
  try {
    await expect.poll(() => {
      try { process.kill(group, 0); return "running"; } catch (error) {
        return (error as NodeJS.ErrnoException).code;
      }
    }, { timeout: 500 }).toBe("ESRCH");
  } finally {
    try { process.kill(group, "SIGKILL"); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }
}, 11_000);

test("redacts the turn bearer from tool diagnostics before stream and history delivery", async () => {
  const item = { type: "mcpToolCall", id: "sample-call", server: "sample", tool: "lookup", arguments: {} };
  const { runtime, params, stream, history } = await setup({
    events: [
      { method: "item/started", params: { item } },
      { method: "item/completed", params: { item: { ...item, status: "failed", error: { message: "Failed to fetch: invented-tool-bearer" } } } },
    ],
  });
  const token = "invented-tool-bearer";
  params.host.mcp = async () => ({ url: "http://127.0.0.1:29999/mcp", token, resolveTool: () => undefined });
  await runtime.run(params);
  const diagnostic = { type: "tool_result", name: "sample__lookup", content: "Failed to fetch: [REDACTED]", isError: true };
  expect(stream).toContainEqual(expect.objectContaining(diagnostic));
  expect(history).toContainEqual(expect.objectContaining(diagnostic));
  expect(JSON.stringify({ stream, history })).not.toContain(token);
});

const tokenUsage = (last: Record<string, unknown>, totalTokens: number) => ({
  method: "thread/tokenUsage/updated",
  params: {
    threadId: "thread-fixture", turnId: "turn-fixture",
    tokenUsage: {
      total: { inputTokens: totalTokens, cachedInputTokens: 0, outputTokens: 0, totalTokens },
      last, modelContextWindow: 258400,
    },
  },
});

test("reports the last call's usage with cached tokens split out, not the cumulative total", async () => {
  const { runtime, params, history } = await setup({ events: [
    tokenUsage({ inputTokens: 1000, cachedInputTokens: 800, cacheWriteInputTokens: 0, outputTokens: 10, totalTokens: 1010 }, 1010),
    tokenUsage({ inputTokens: 1100, cachedInputTokens: 900, cacheWriteInputTokens: 0, outputTokens: 20, totalTokens: 1120 }, 2130),
    tokenUsage({ inputTokens: 1200, cachedInputTokens: 1000, cacheWriteInputTokens: 50, outputTokens: 30, totalTokens: 1230 }, 3360),
  ] });
  await runtime.run(params);
  expect(history.filter(({ type }) => type === "meta")).toMatchObject([{
    usage: { input: 200, output: 30, cacheRead: 1000, cacheWrite: 50, totalTokens: 1280 },
  }]);
});

test("omits usage when the final update is unusable after a valid one", async () => {
  const { runtime, params, history } = await setup({ events: [
    tokenUsage({ inputTokens: 1000, cachedInputTokens: 800, outputTokens: 10 }, 1010),
    tokenUsage({ inputTokens: "unknown" }, 2000),
  ] });
  await runtime.run(params);
  expect(history.flatMap((event) => event.type === "meta" ? [event.usage] : [])).toEqual([undefined]);
  expect(history.at(-1)).toMatchObject({ type: "turn_end" });
});

test("omits usage when the final update has a null last after a valid one", async () => {
  const { runtime, params, history } = await setup({ events: [
    tokenUsage({ inputTokens: 1000, cachedInputTokens: 800, outputTokens: 10 }, 1010),
    { method: "thread/tokenUsage/updated", params: { threadId: "thread-fixture", turnId: "turn-fixture", tokenUsage: { last: null } } },
  ] });
  await runtime.run(params);
  expect(history.flatMap((event) => event.type === "meta" ? [event.usage] : [])).toEqual([undefined]);
  expect(history.at(-1)).toMatchObject({ type: "turn_end" });
});

test.each([
  ["no update", []],
  ["a non-numeric last", [tokenUsage({ inputTokens: "many", cachedInputTokens: 1 }, 5)]],
  ["a negative last", [tokenUsage({ inputTokens: -4, outputTokens: 2 }, 5)]],
  ["no last", [{ method: "thread/tokenUsage/updated", params: { threadId: "thread-fixture", turnId: "turn-fixture", tokenUsage: {} } }]],
])("omits usage and still completes with %s", async (_name, events) => {
  const { runtime, params, history } = await setup({ events });
  await runtime.run(params);
  expect(history.flatMap((event) => event.type === "meta" ? [event.usage] : [])).toEqual([undefined]);
  expect(history.at(-1)).toMatchObject({ type: "turn_end" });
});

test("steers the started Codex turn with text and images without rendering the echoed user item", async () => {
  const { runtime, params, stream } = await setup({ steer: "accept" });
  let handle: unknown;
  let delivery: Promise<string> | undefined;
  const reply = await runtime.run({
    ...params,
    onSessionHandle(value) {
      handle = value;
      delivery = runtime.steer?.(value, "  Read this image.\n", [{ type: "image", mimeType: "image/png", data: "aW1n" }]);
    },
  });
  expect(delivery && await delivery).toBe("accepted");
  expect(reply).toEqual({ text: "Updated answer." });
  expect(stream).toEqual([{ type: "text", data: "Updated answer." }]);
  const requests = (await calls(params.workspaceDir)).filter(({ method }) => method?.startsWith("turn/"));
  expect(requests.map(({ method }) => method)).toEqual(["turn/start", "turn/steer"]);
  expect(requests[1].params).toEqual({
    threadId: "thread-fixture",
    expectedTurnId: "turn-fixture",
    input: [
      { type: "text", text: "  Read this image.\n" },
      { type: "image", url: "data:image/png;base64,aW1n" },
    ],
  });
  expect(await runtime.steer?.(handle, "Too late")).toBe("rejected");
});

test.each(["error", "exit"])("rejects a text steer when Codex responds with %s", async (steer) => {
  const { runtime, params } = await setup({ steer });
  let delivery: Promise<string> | undefined;
  const run = runtime.run({
    ...params,
    onSessionHandle(handle) { delivery = runtime.steer(handle, "Follow up"); },
  });
  if (steer === "exit") await expect(run).rejects.toThrow("app-server exited");
  else await expect(run).resolves.toEqual({ text: "" });
  expect(delivery && await delivery).toBe("rejected");
  const request = (await calls(params.workspaceDir)).find(({ method }) => method === "turn/steer");
  expect(request?.params.input).toEqual([{ type: "text", text: "Follow up" }]);
});

test.each([
  { name: "one image", red: true, blue: false },
  { name: "two images", red: true, blue: true },
  { name: "omitted images", red: undefined, blue: false },
  { name: "empty images", red: false, blue: false },
])("sends the Codex normal prompt with $name", async ({ red, blue }) => {
  const { runtime, params, history } = await setup();
  const images = [
    ...(red ? [{ type: "image" as const, mimeType: "image/png", data: redPng }] : []),
    ...(blue ? [{ type: "image" as const, mimeType: "image/png", data: bluePng }] : []),
  ];
  await runtime.run({ ...params, ...(red === undefined ? {} : { images }) });
  const start = (await calls(params.workspaceDir)).find(({ method }) => method === "turn/start");
  expect(start?.params.input).toEqual([
    { type: "text", text: "Use the synthetic file tool." },
    ...(red ? [{ type: "image", url: `data:image/png;base64,${redPng}` }] : []),
    ...(blue ? [{ type: "image", url: `data:image/png;base64,${bluePng}` }] : []),
  ]);
  expect(history.find(({ type }) => type === "user")).toEqual({
    type: "user", timestamp: expect.any(Number), text: "Use the synthetic file tool.", attachments: undefined,
  });
});
