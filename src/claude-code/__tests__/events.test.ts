import { expect, test } from "vitest";
import type { HistoryEvent, StreamEvent } from "../../local-cli/runtime.js";
import { ClaudeTurn } from "../events.js";

const prefix = "sk-";
const suffix = "demo-A19";
const credential = prefix + suffix;
const frame = (type: string, parent_tool_use_id?: string) => ({ type: "stream_event", parent_tool_use_id, event: { type } });
const delta = (text: string, parent_tool_use_id?: string) => ({ type: "stream_event", parent_tool_use_id, event: {
  type: "content_block_delta", delta: { type: "text_delta", text },
} });

function setup(env: NodeJS.ProcessEnv = { ANTHROPIC_API_KEY: credential }) {
  const abort = new AbortController();
  const stream: StreamEvent[] = [];
  const history: Omit<HistoryEvent, "timestamp">[] = [];
  const turn = new ClaudeTurn({
    agent: { model: { model: "default" } }, workspaceDir: "", message: "",
    env, abortSignal: abort.signal,
    host: {
      sessionMeta: { read: async () => undefined, write: async () => {} },
      systemPrompt: async () => ({ text: "" }),
      normalizeAttachments: async (files) => files,
    },
    onEvent: (event) => stream.push(event),
    onHistoryEvent: ({ timestamp: _, ...event }) => history.push(event),
  });
  const accept = (event: unknown) => turn.accept(JSON.stringify(event));
  const expectText = (chunks: string[]) => {
    expect(stream).toEqual(chunks.map((data) => ({ type: "text", data })));
    expect(history.filter(({ type }) => type === "assistant_text")).toEqual(
      chunks.map((text) => ({ type: "assistant_text", text })),
    );
  };
  return { abort, accept, turn, stream, history, expectText };
}

test.each(["full", "split"])("redacts a %s environment credential in both Claude callbacks without duplicating text", async (mode) => {
  const { accept, turn, expectText } = setup();
  const raw = `Before ${credential} after.`;
  await accept({ type: "stream_event", event: { type: "message_start", message: { id: "msg" } } });
  if (mode === "split") {
    await accept(delta(`Before ${prefix}`));
    expectText(["Before "]);
    await accept(delta(suffix.slice(0, 3)));
    expectText(["Before "]);
    await accept(delta(`${suffix.slice(3)} after.`));
  } else {
    await accept(delta(raw));
  }
  await accept({ type: "stream_event", event: { type: "content_block_stop" } });
  await accept({ type: "assistant", message: { id: "msg", content: [{ type: "text", text: raw }] } });
  await accept({ type: "result", result: raw });
  turn.finish();
  expectText(mode === "split" ? ["Before ", "[REDACTED]", " after."] : ["Before [REDACTED] after."]);
  expect(turn.reply()).toEqual({ text: "Before [REDACTED] after." });
});

test("redacts complete assistant text and thinking even without deltas", async () => {
  const { accept, stream, history } = setup();
  await accept({ type: "assistant", message: { content: [
    { type: "thinking", thinking: `Saw ${credential}.` },
    { type: "text", text: `Used ${credential}.` },
  ] } });
  expect(stream).toEqual([
    { type: "thinking", data: "Saw [REDACTED]." }, { type: "text", data: "Used [REDACTED]." },
  ]);
  expect(history).toEqual([
    { type: "assistant_thinking", text: "Saw [REDACTED]." }, { type: "assistant_text", text: "Used [REDACTED]." },
  ]);
});

test("releases a buffered prefix as soon as the next delta rules out a credential", async () => {
  const { accept, expectText } = setup();
  await accept(delta(`Before ${prefix}`));
  expectText(["Before "]);
  await accept(delta(" is not a credential."));
  expectText(["Before ", prefix, " is not a credential."]);
});

test("releases each unmatched fragment at its original position across nested deltas", async () => {
  const { accept, expectText } = setup();
  await accept(delta(`Before ${prefix}`));
  await accept(delta(" (first)", "nested"));
  await accept(delta("demo"));
  await accept(delta(" (second)", "nested"));
  expectText(["Before "]);
  await accept(delta(" is not a credential."));
  expectText(["Before ", prefix, " (first)", "demo", " (second)", " is not a credential."]);
});

test("keeps independent credential prefixes across nested frames, content kinds and adjacent text blocks", async () => {
  const { accept, turn, stream, history } = setup();
  await accept({ type: "stream_event", event: { type: "message_start", message: { id: "msg" } } });
  await accept(delta(`Before ${prefix}`));
  await accept(frame("message_start", "nested"));
  await accept(delta(`Nested ${prefix}`, "nested"));
  await accept({ type: "stream_event", event: {
    type: "content_block_delta", delta: { type: "thinking_delta", thinking: `Thinking ${prefix}` },
  } });
  await accept({ type: "assistant", message: { id: "msg", content: [{ type: "text", text: `Before ${prefix}` }] } });
  await accept(frame("content_block_stop"));
  await accept(frame("content_block_start"));
  expect(stream).toEqual([{ type: "text", data: "Before " }]);
  expect(history).toEqual([{ type: "assistant_text", text: "Before " }]);
  await accept(delta(`${suffix} after.`));
  await accept(delta(`${suffix} done.`, "nested"));
  await accept(frame("message_stop", "nested"));
  await accept({ type: "stream_event", event: {
    type: "content_block_delta", delta: { type: "thinking_delta", thinking: `${suffix}.` },
  } });
  await accept(frame("message_stop"));
  turn.finish();
  const expected = [
    { type: "text", data: "Before " },
    { type: "text", data: "[REDACTED]" },
    { type: "text", data: "Nested " },
    { type: "text", data: "[REDACTED]" },
    { type: "thinking", data: "Thinking " },
    { type: "thinking", data: "[REDACTED]" },
    { type: "text", data: " after." },
    { type: "text", data: " done." },
    { type: "thinking", data: "." },
  ];
  expect(stream).toEqual(expected);
  expect(history).toEqual(expected.map(({ type, data }) => ({ type: `assistant_${type}`, text: data })));
});

test.each(["message_stop", "result", "finish"])("releases an unmatched credential prefix unchanged at %s", async (end) => {
  const { accept, turn, expectText } = setup();
  await accept(delta("It works"));
  await accept(delta(" (nested).", "nested"));
  await accept(frame("message_stop", "nested"));
  expectText(["It work"]);
  if (end === "message_stop") await accept(frame("message_stop"));
  if (end === "result") await accept({ type: "result" });
  if (end === "finish") turn.finish();
  expectText(["It work", "s", " (nested)."]);
  turn.finish();
  expectText(["It work", "s", " (nested)."]);
});

test.each([
  ["sk-demo", "[REDACTED]"],
  ["demo", "sk-[REDACTED]"],
])("redacts the complete %s credential hidden in a longer pending prefix at message end", async (shorter, redacted) => {
  const { accept, expectText } = setup({ ANTHROPIC_API_KEY: credential, SHORTER_API_KEY: shorter });
  await accept(delta("Before sk-demo"));
  expectText(["Before "]);
  await accept(frame("message_stop"));
  expectText(["Before ", redacted]);
});

test("redacts Claude tool arguments and result content in both callbacks", async () => {
  const otherCredential = "demo-token-B20";
  const numericPin = "482913";
  const { accept, stream, history } = setup({ ANTHROPIC_API_KEY: credential, OTHER_TOKEN: otherCredential, DEVICE_PASSWORD: numericPin });
  const input = {
    values: ["unchanged", 42, Number(numericPin), true, null, {
      [`key-${credential}`]: `Before ${credential} after.`,
      [`key-${otherCredential}`]: `Also ${otherCredential}.`,
      "key-[REDACTED]": "Harmless sibling.",
      "key-[REDACTED]-2": "Harmless suffixed sibling.",
    }],
    pin: Number(numericPin),
    ["__proto__"]: { value: credential },
  };
  const args = {
    values: ["unchanged", 42, "[REDACTED]", true, null, {
      "key-[REDACTED]-3": "Before [REDACTED] after.",
      "key-[REDACTED]-4": "Also [REDACTED].",
      "key-[REDACTED]": "Harmless sibling.",
      "key-[REDACTED]-2": "Harmless suffixed sibling.",
    }],
    pin: "[REDACTED]",
    ["__proto__"]: { value: "[REDACTED]" },
  };
  await accept({ type: "assistant", message: { content: [{ type: "tool_use", id: "tool", name: "Read", input }] } });
  await accept({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tool", content: [
    { type: "text", text: `Read ${credential}.` }, { type: "text", text: "Unchanged." },
  ] }] } });
  const result = { type: "tool_result", id: "tool", name: "Read", content: "Read [REDACTED].\nUnchanged.", isError: false };
  expect(stream).toStrictEqual([
    { type: "tool_start", toolName: "Read" },
    { type: "tool_call", id: "tool", name: "Read", arguments: args },
    { type: "tool_end", toolName: "Read", isError: false },
    result,
  ]);
  expect(history).toStrictEqual([{ type: "tool_call", id: "tool", name: "Read", args }, result]);
});

test("keeps tool calls and results at their original positions relative to held text", async () => {
  const { accept, stream, history, expectText } = setup();
  await accept(delta(`Before ${prefix}`));
  await accept({ type: "assistant", message: { content: [{ type: "tool_use", id: "tool", name: "Read", input: {} }] } });
  await accept(delta(" (nested).", "tool"));
  await accept({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tool", content: "done" }] } });
  expectText(["Before "]);
  await accept(delta(`${suffix} after.`));
  expect(stream).toEqual([
    { type: "text", data: "Before " },
    { type: "text", data: "[REDACTED]" },
    { type: "tool_start", toolName: "Read" },
    { type: "tool_call", id: "tool", name: "Read", arguments: {} },
    { type: "text", data: " (nested)." },
    { type: "tool_end", toolName: "Read", isError: false },
    { type: "tool_result", id: "tool", name: "Read", content: "done", isError: false },
    { type: "text", data: " after." },
  ]);
  expect(history).toEqual([
    { type: "assistant_text", text: "Before " },
    { type: "assistant_text", text: "[REDACTED]" },
    { type: "tool_call", id: "tool", name: "Read", args: {} },
    { type: "assistant_text", text: " (nested)." },
    { type: "tool_result", id: "tool", name: "Read", content: "done", isError: false },
    { type: "assistant_text", text: " after." },
  ]);
});

test.each([false, true])("on abort drops possible credentials but retains queued safe output (extra frame: %s)", async (extraFrame) => {
  const { abort, accept, turn, expectText } = setup();
  await accept(delta(`Before ${prefix}`));
  await accept(delta(`Nested ${prefix}`, "nested"));
  await accept(delta(" (other).", "other"));
  expectText(["Before "]);
  abort.abort();
  if (extraFrame) await accept(delta(suffix));
  turn.finish();
  expectText(["Before ", "Nested ", " (other)."]);
});

const usageOf = (history: { type: string; usage?: unknown }[]) =>
  history.flatMap((event) => event.type === "meta" ? [event.usage] : []);
const assistant = (usage: unknown, parent_tool_use_id?: string, text = "ok") => ({
  type: "assistant", parent_tool_use_id, message: { id: "msg", content: [{ type: "text", text }], usage },
});

test("reports the last main-thread call's usage, ignoring sub-agent calls and the result sum", async () => {
  const { accept, turn, history } = setup();
  await accept(assistant({ input_tokens: 2, output_tokens: 10, cache_read_input_tokens: 1000, cache_creation_input_tokens: 500 }));
  await accept(assistant({ input_tokens: 3, output_tokens: 20, cache_read_input_tokens: 1800, cache_creation_input_tokens: 200 }));
  await accept(assistant({ input_tokens: 9, output_tokens: 99, cache_read_input_tokens: 9999, cache_creation_input_tokens: 9999 }, "toolu_sub"));
  await accept({ type: "result", result: "ok", usage: { input_tokens: 14, output_tokens: 129, cache_read_input_tokens: 12799, cache_creation_input_tokens: 10699 } });
  turn.finish();
  expect(usageOf(history)).toEqual([
    { input: 3, output: 20, cacheRead: 1800, cacheWrite: 200, totalTokens: 2023 },
  ]);
});

test.each([
  ["missing", undefined],
  ["malformed", { input_tokens: "lots", cache_read_input_tokens: -1 }],
  ["all zero (synthetic)", { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }],
])("omits usage but keeps the text when usage is %s", async (_name, usage) => {
  const { accept, turn, history } = setup();
  await accept(assistant(usage, undefined, "Kept text"));
  await accept({ type: "result", result: "Kept text" });
  turn.finish();
  expect(usageOf(history)).toEqual([undefined]);
  expect(history).toContainEqual({ type: "assistant_text", text: "Kept text" });
});

test("omits usage when the final main-thread call has all-zero usage", async () => {
  const { accept, turn, history } = setup();
  await accept(assistant({ input_tokens: 2, output_tokens: 10, cache_read_input_tokens: 1000, cache_creation_input_tokens: 500 }));
  await accept({ type: "assistant", message: { id: "msg2", content: [{ type: "text", text: "done" }], usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } });
  await accept({ type: "result", result: "done" });
  turn.finish();
  expect(usageOf(history)).toEqual([undefined]);
});
