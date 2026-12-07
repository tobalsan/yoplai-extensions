import { z } from "zod";
import { redact } from "../local-cli/errors.js";
import type { RuntimeMcp, RuntimeRunParams } from "../local-cli/runtime.js";

const yoplaiToolPrefix = "mcp__yoplai__";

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

type DeltaKind = "text" | "thinking";

export class ClaudeTurn {
  private messageId?: string;
  private text = "";
  private partialText = "";
  private readonly streamed = new Map<string | null, { messageId?: string; kinds: Set<DeltaKind> }>();
  private model?: string;
  private stopReason?: string;
  private result?: string;
  private receivedResult = false;
  private apiError?: string;
  failure?: string;
  hasContent = false;
  private readonly tools = new Map<string, { name: string; bridgeName?: string; parentToolCallId?: string }>();

  constructor(private readonly params: RuntimeRunParams, private sessionId?: string, private readonly mcp?: RuntimeMcp) {}

  private emit(type: DeltaKind, data: string) {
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
    const parent = event.parent_tool_use_id || null;
    const main = parent === null;
    if (event.type === "system" && event.subtype === "init") this.model = event.model;
    if (event.type === "stream_event" && event.event?.type === "message_start") {
      const messageId = event.event.message?.id;
      this.streamed.set(parent, { messageId, kinds: new Set() });
      if (main) {
        this.messageId = messageId;
        this.text = "";
        this.partialText = "";
      }
    }
    if (event.type === "stream_event" && event.event?.type === "message_delta" && main) {
      this.stopReason = event.event.delta?.stop_reason ?? this.stopReason;
    }
    if (event.type === "stream_event" && event.event?.type === "content_block_delta") {
      const delta = event.event.delta;
      if (delta?.type !== "text_delta" && delta?.type !== "thinking_delta") return;
      const kind = delta.type === "text_delta" ? "text" : "thinking";
      const data = kind === "text" ? delta.text : delta.thinking;
      if (!data) return;
      const streamed = this.streamed.get(parent) ?? { kinds: new Set<DeltaKind>() };
      streamed.kinds.add(kind);
      this.streamed.set(parent, streamed);
      if (main && kind === "text") this.partialText += data;
      this.emit(kind, data);
    }
    if (event.type === "assistant") {
      if (event.is_api_error_message) {
        this.apiError = resultText(event.message?.content);
        return;
      }
      const id = event.message?.id;
      const streamed = this.streamed.get(parent);
      const kinds = streamed && streamed.messageId === id ? streamed.kinds : undefined;
      if (main) {
        if (!id || id !== this.messageId) this.text = "";
        this.messageId = id;
      }
      for (const block of event.message?.content ?? []) {
        if (block.type === "text" && block.text) {
          if (main) this.text += block.text;
          if (!kinds?.has("text")) this.emit("text", block.text);
        }
        if (block.type === "thinking" && block.thinking && !kinds?.has("thinking")) {
          this.emit("thinking", block.thinking);
        }
        if (block.type === "tool_use" && block.id && block.name) {
          this.hasContent = true;
          const bridgeName = block.name.startsWith(yoplaiToolPrefix) ? block.name.slice(yoplaiToolPrefix.length) : undefined;
          const display = bridgeName ? this.mcp?.resolveTool(bridgeName, block.id, "call") : undefined;
          if (display?.hidden) continue;
          const tool = { name: display?.name ?? block.name, parentToolCallId: parent ?? undefined, bridgeName };
          this.tools.set(block.id, tool);
          const identity = { id: block.id, name: tool.name, ...(parent ? { parentToolCallId: parent } : {}), ...(display?.view ? { view: display.view } : {}) };
          this.params.onEvent({ type: "tool_start", toolName: tool.name });
          this.params.onEvent({ type: "tool_call", ...identity, arguments: block.input });
          this.params.onHistoryEvent({ type: "tool_call", ...identity, args: block.input, timestamp: Date.now() });
        }
      }
      // Claude can emit a complete assistant event for each block of one message.
      // Consume its deltas while keeping the message ID for the following blocks.
      kinds?.clear();
      if (main) {
        this.partialText = "";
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
        const display = tool.bridgeName ? this.mcp?.resolveTool(tool.bridgeName, id, "result") : undefined;
        if (display?.hidden) continue;
        const result = {
          id, name: display?.name ?? tool.name, content: resultText(block.content), isError: block.is_error === true,
          ...(tool.parentToolCallId ? { parentToolCallId: tool.parentToolCallId } : {}),
          ...(display?.view ? { view: display.view } : {}),
        };
        this.params.onEvent({ type: "tool_end", toolName: result.name, isError: result.isError });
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
    return { text: redact(this.result ?? this.text + this.partialText, this.params.env) };
  }
}
