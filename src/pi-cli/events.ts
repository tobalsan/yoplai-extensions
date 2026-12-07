import { z } from "zod";
import type { HistoryEvent, ModelUsage, RuntimeRunParams } from "../local-cli/runtime.js";

const content = z.object({
  type: z.string(),
  text: z.string().optional(),
  thinking: z.string().optional(),
});
const num = z.number().finite().nonnegative();
// Same shape as Pi's own usage. A bad shape must not drop the whole message_end.
const usage = z.object({
  input: num, output: num, cacheRead: num, cacheWrite: num, totalTokens: num,
  cost: z.object({ input: num, output: num, total: num }).optional().catch(undefined),
}).optional().catch(undefined);
const toolIdentity = { toolCallId: z.string(), toolName: z.string() };
const output = z.discriminatedUnion("type", [
  z.object({ type: z.literal("message_start"), message: z.object({ role: z.literal("assistant") }) }),
  z.object({
    type: z.literal("message_update"),
    assistantMessageEvent: z.object({
      type: z.enum(["text_delta", "thinking_delta"]),
      contentIndex: z.number(),
      delta: z.string(),
    }),
  }),
  z.object({
    type: z.literal("message_end"),
    message: z.object({
      role: z.literal("assistant"),
      content: z.array(content),
      provider: z.string(),
      model: z.string(),
      stopReason: z.string(),
      errorMessage: z.string().optional(),
      usage,
    }),
  }),
  z.object({ type: z.literal("tool_execution_start"), ...toolIdentity, args: z.unknown() }),
  z.object({
    type: z.literal("tool_execution_end"),
    ...toolIdentity,
    result: z.object({ content: z.array(content) }),
    isError: z.boolean(),
  }),
  z.object({ type: z.literal("agent_settled") }),
]);

type WithoutTimestamp<Event> = Event extends HistoryEvent ? Omit<Event, "timestamp"> : never;

export class PiTurn {
  failure?: { message?: string };
  private lastText = "";
  private partialText?: string;
  private readonly streamed = new Set<number>();
  private settled = false;

  constructor(private readonly params: RuntimeRunParams) {}

  get text() {
    return this.partialText ?? this.lastText;
  }

  private history(event: WithoutTimestamp<HistoryEvent>) {
    this.params.onHistoryEvent({ ...event, timestamp: Date.now() });
  }

  private emit(type: "text" | "thinking", data: string) {
    this.params.onEvent({ type, data });
    this.history({ type: type === "text" ? "assistant_text" : "assistant_thinking", text: data });
  }

  accept(line: string) {
    if (this.params.abortSignal.aborted) return;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return;
    }
    const parsed = output.safeParse(value);
    if (!parsed.success) return;
    const event = parsed.data;
    switch (event.type) {
      case "message_start":
        this.partialText = "";
        this.streamed.clear();
        break;
      case "message_update": {
        const { type, contentIndex, delta } = event.assistantMessageEvent;
        if (!delta) break;
        this.streamed.add(contentIndex);
        if (type === "text_delta") this.partialText = (this.partialText ?? "") + delta;
        this.emit(type === "text_delta" ? "text" : "thinking", delta);
        break;
      }
      case "message_end": {
        const { content, provider, model, stopReason, errorMessage, usage } = event.message;
        this.failure = stopReason === "error" ? { message: errorMessage } : undefined;
        this.lastText = content.flatMap((block) => block.type === "text" ? block.text ?? [] : []).join("");
        this.partialText = undefined;
        for (const [index, block] of content.entries()) {
          if (this.streamed.has(index)) continue;
          if (block.type === "text" && block.text) this.emit("text", block.text);
          if (block.type === "thinking" && block.thinking) this.emit("thinking", block.thinking);
        }
        this.streamed.clear();
        // One meta per model call: the gateway keeps the last usage, as for native Pi.
        const callUsage: ModelUsage | undefined = stopReason === "error" ? undefined : usage;
        this.history({ type: "meta", provider, model, stopReason, usage: callUsage });
        break;
      }
      case "tool_execution_start": {
        const { toolCallId: id, toolName: name, args } = event;
        this.params.onEvent({ type: "tool_start", toolName: name });
        this.params.onEvent({ type: "tool_call", id, name, arguments: args });
        this.history({ type: "tool_call", id, name, args });
        break;
      }
      case "tool_execution_end": {
        const { toolCallId: id, toolName: name, result, isError } = event;
        const content = result.content.flatMap((block) => block.text ?? []).join("\n");
        this.params.onEvent({ type: "tool_end", toolName: name, isError });
        this.params.onEvent({ type: "tool_result", id, name, content, isError });
        this.history({ type: "tool_result", id, name, content, isError });
        break;
      }
      case "agent_settled":
        if (!this.settled) this.history({ type: "turn_end" });
        this.settled = true;
        break;
    }
  }
}
