import { z } from "zod";
import { redact } from "../local-cli/errors.js";
import type { RuntimeRunParams } from "../local-cli/runtime.js";

const content = z.object({
  type: z.string(),
  text: z.string().optional(),
  thinking: z.string().optional(),
  stop_reason: z.string().nullish(),
  id: z.string().optional(),
  name: z.string().optional(),
  input: z.unknown(),
  tool_use_id: z.string().optional(),
  content: z.unknown(),
  is_error: z.boolean().optional(),
});

const output = z.object({
  type: z.string(),
  session_id: z.string().optional(),
  subtype: z.string().optional(),
  model: z.string().optional(),
  parent_tool_use_id: z.string().nullish(),
  event: z.object({
    type: z.string(),
    delta: content.partial({ type: true }).optional(),
    message: z.object({ id: z.string() }).optional(),
  }).optional(),
  message: z.object({
    id: z.string().optional(),
    content: z.array(content).optional(),
    stop_reason: z.string().nullish(),
  }).optional(),
  result: z.string().optional(),
  stop_reason: z.string().nullish(),
  errors: z.array(z.string()).optional(),
  is_error: z.boolean().optional(),
  is_api_error_message: z.boolean().optional(),
});

function resultText(value: unknown): string {
  if (typeof value === "string") return value;
  const parsed = z.array(content).safeParse(value);
  if (parsed.success) return parsed.data.flatMap((block) => block.text ?? []).join("\n");
  return "";
}

export class ClaudeTurn {
  private messageId?: string;
  private text = "";
  private partialText = "";
  private streamed = new Set<"text" | "thinking">();
  private model?: string;
  private stopReason?: string;
  private result?: string;
  private receivedResult = false;
  private apiError?: string;
  failure?: string;
  hasContent = false;
  private readonly tools = new Map<string, { name: string; parentToolCallId?: string }>();

  constructor(private readonly params: RuntimeRunParams, private sessionId?: string) {}

  private emit(type: "text" | "thinking", data: string) {
    this.hasContent = true;
    this.params.onEvent({ type, data });
    this.params.onHistoryEvent({
      type: type === "text" ? "assistant_text" : "assistant_thinking",
      text: data,
      timestamp: Date.now(),
    });
  }

  async accept(line: string) {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return;
    }
    const parsed = output.safeParse(value);
    if (!parsed.success) return;
    const event = parsed.data;
    if (event.session_id && event.session_id !== this.sessionId) {
      await this.params.host.sessionMeta.write("cliSession", { runtime: "claude-code", id: event.session_id });
      this.sessionId = event.session_id;
    }
    if (this.params.abortSignal.aborted) return;
    if (event.type === "system" && event.subtype === "init") this.model = event.model;
    if (event.type === "stream_event" && event.event?.type === "message_start" && !event.parent_tool_use_id) {
      this.messageId = event.event.message?.id;
      this.text = "";
      this.partialText = "";
      this.streamed.clear();
    }
    if (event.type === "stream_event" && event.event?.type === "message_delta" && !event.parent_tool_use_id) {
      this.stopReason = event.event.delta?.stop_reason ?? this.stopReason;
    }
    if (event.type === "stream_event" && event.event?.type === "content_block_delta") {
      const delta = event.event.delta;
      if (delta?.type === "text_delta" && delta.text) {
        this.streamed.add("text");
        this.partialText += delta.text;
        this.emit("text", delta.text);
      }
      if (delta?.type === "thinking_delta" && delta.thinking) {
        this.streamed.add("thinking");
        this.emit("thinking", delta.thinking);
      }
    }
    if (event.type === "assistant") {
      if (event.is_api_error_message) {
        this.apiError = resultText(event.message?.content);
        return;
      }
      const main = !event.parent_tool_use_id;
      if (main) {
        const id = event.message?.id;
        if (!id || id !== this.messageId) this.text = "";
        this.messageId = id;
      }
      for (const block of event.message?.content ?? []) {
        if (block.type === "text" && block.text) {
          if (main) this.text += block.text;
          if (!main || !this.streamed.has("text")) this.emit("text", block.text);
        }
        if (block.type === "thinking" && block.thinking && (!main || !this.streamed.has("thinking"))) {
          this.emit("thinking", block.thinking);
        }
        if (block.type === "tool_use" && block.id && block.name) {
          this.hasContent = true;
          const parent = event.parent_tool_use_id;
          const tool = { name: block.name, ...(parent ? { parentToolCallId: parent } : {}) };
          this.tools.set(block.id, tool);
          const identity = { id: block.id, ...tool };
          this.params.onEvent({ type: "tool_start", toolName: tool.name });
          this.params.onEvent({ type: "tool_call", ...identity, arguments: block.input });
          this.params.onHistoryEvent({ type: "tool_call", ...identity, args: block.input, timestamp: Date.now() });
        }
      }
      if (main) {
        this.partialText = "";
        this.streamed.clear();
        this.stopReason = event.message?.stop_reason ?? this.stopReason;
      }
    }
    if (event.type === "user") {
      for (const block of event.message?.content ?? []) {
        const id = block.tool_use_id;
        if (block.type !== "tool_result" || !id) continue;
        const tool = this.tools.get(id);
        if (!tool) continue;
        this.tools.delete(id);
        const result = { id, ...tool, content: resultText(block.content), isError: block.is_error === true };
        this.params.onEvent({ type: "tool_end", toolName: tool.name, isError: result.isError });
        this.params.onEvent({ type: "tool_result", ...result });
        this.params.onHistoryEvent({ type: "tool_result", ...result, timestamp: Date.now() });
      }
    }
    if (event.type === "result") {
      this.receivedResult = true;
      this.stopReason = event.stop_reason ?? this.stopReason;
      if (event.is_error || event.subtype?.startsWith("error_")) {
        this.failure = event.result || event.errors?.join("\n") || this.apiError || "";
      } else {
        this.result = event.result;
      }
    }
  }

  finish() {
    if (!this.receivedResult) return;
    this.params.onHistoryEvent({
      type: "meta", provider: "claude-code", model: this.model, stopReason: this.stopReason, timestamp: Date.now(),
    });
    this.params.onHistoryEvent({ type: "turn_end", timestamp: Date.now() });
  }

  diagnostic() {
    return this.failure || this.result || this.apiError;
  }

  reply() {
    return { text: redact(this.result ?? this.text + this.partialText) };
  }
}
