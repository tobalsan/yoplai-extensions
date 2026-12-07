import { z } from "zod";
import { environmentCredentials, redact } from "../local-cli/errors.js";
import type { ModelUsage, RuntimeMcp, RuntimeRunParams } from "../local-cli/runtime.js";
import { modelUsage } from "../local-cli/usage.js";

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

// Values are checked by modelUsage, so a bad field never drops the event and its text.
const usage = z.object({
  input_tokens: z.unknown(),
  output_tokens: z.unknown(),
  cache_read_input_tokens: z.unknown(),
  cache_creation_input_tokens: z.unknown(),
}).optional().catch(undefined);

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
    usage,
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
type TextSlot = { kind: DeltaKind; safe: string; pending: string };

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
  private lastUsage?: ModelUsage;
  failure?: string;
  hasContent = false;
  private readonly tools = new Map<string, { name: string; bridgeName?: string; parentToolCallId?: string }>();

  private readonly credentials: string[];
  private readonly pending = new Map<string | null, Map<DeltaKind, TextSlot[]>>();
  private readonly emissions: (TextSlot | (() => void))[] = [];

  constructor(private readonly params: RuntimeRunParams, private sessionId?: string, private readonly mcp?: RuntimeMcp) {
    this.credentials = environmentCredentials(params.env);
  }

  private redactToolText(text: string): string {
    for (const credential of this.credentials) text = text.replaceAll(credential, "[REDACTED]");
    return text;
  }

  private redactToolArguments(value: unknown): unknown {
    if (typeof value === "string") return this.redactToolText(value);
    if (typeof value === "number" && this.credentials.includes(String(value))) return "[REDACTED]";
    if (Array.isArray(value)) return value.map((item) => this.redactToolArguments(item));
    if (value !== null && typeof value === "object") {
      const entries = Object.entries(value).map(([key, item]) => ({ key, item, redactedKey: this.redactToolText(key) }));
      const usedKeys = new Set(entries.filter(({ key, redactedKey }) => key === redactedKey).map(({ key }) => key));
      return Object.fromEntries(entries.map(({ key, item, redactedKey }) => {
        let outputKey = redactedKey;
        if (key !== redactedKey) {
          for (let suffix = 2; usedKeys.has(outputKey); suffix++) outputKey = `${redactedKey}-${suffix}`;
          usedKeys.add(outputKey);
        }
        return [outputKey, this.redactToolArguments(item)];
      }));
    }
    return value;
  }

  private emit(type: DeltaKind, data: string) {
    this.params.onEvent({ type, data });
    this.params.onHistoryEvent({
      type: type === "text" ? "assistant_text" : "assistant_thinking",
      text: data,
      timestamp: Date.now(),
    });
  }

  private drainEmissions() {
    let index = 0;
    for (; index < this.emissions.length; index++) {
      const slot = this.emissions[index];
      if (typeof slot === "function") {
        slot();
        continue;
      }
      if (slot.safe) {
        this.emit(slot.kind, slot.safe);
        slot.safe = "";
      }
      // Later streams and tools must wait behind this unresolved text.
      if (slot.pending && !this.params.abortSignal.aborted) break;
    }
    this.emissions.splice(0, index);
    if (this.params.abortSignal.aborted) this.pending.clear();
  }

  private endText(parent: string | null) {
    const pending = this.pending.get(parent);
    this.pending.delete(parent);
    if (pending && !this.params.abortSignal.aborted) {
      for (const slots of pending.values()) this.resolveText(slots, true);
    }
  }

  private endAllText() {
    for (const parent of this.pending.keys()) this.endText(parent);
    this.drainEmissions();
  }

  private resolveText(slots: TextSlot[], final: boolean) {
    const text = slots.map((slot) => slot.pending).join("");
    let index = 0;
    let position = 0;
    let slotEnd = slots[0].pending.length;
    // Keep literal characters at their original delta positions. A replacement
    // belongs to the slot where the credential started, even across many deltas.
    const consume = (end: number, redacted = false) => {
      if (redacted) slots[index].safe += "[REDACTED]";
      while (position < end) {
        const next = Math.min(end, slotEnd);
        const slot = slots[index];
        if (!redacted) slot.safe += text.slice(position, next);
        position = next;
        if (position === slotEnd) {
          slot.pending = "";
          slotEnd += slots[++index]?.pending.length ?? 0;
        }
      }
    };
    let offset = 0;
    while (offset < text.length) {
      const remaining = text.length - offset;
      const credential = this.credentials.find((value) => value.length <= remaining
        ? text.startsWith(value, offset)
        : !final && value.startsWith(text.slice(offset)));
      if (!credential) {
        offset++;
      } else if (remaining < credential.length) {
        // A longer match may still complete; at message end only complete matches count.
        break;
      } else {
        consume(offset);
        offset += credential.length;
        consume(offset, true);
      }
    }
    consume(offset);
    if (index < slots.length) slots[index].pending = text.slice(position, slotEnd);
    slots.splice(0, index);
  }

  private emitText(parent: string | null, kind: DeltaKind, data: string) {
    this.hasContent = true;
    if (this.params.abortSignal.aborted) return;
    const slot = { kind, safe: "", pending: data };
    this.emissions.push(slot);
    const kinds = this.pending.get(parent) ?? new Map<DeltaKind, TextSlot[]>();
    const slots = kinds.get(kind) ?? [];
    slots.push(slot);
    this.resolveText(slots, false);
    if (slots.length) kinds.set(kind, slots);
    else kinds.delete(kind);
    if (kinds.size) this.pending.set(parent, kinds);
    else this.pending.delete(parent);
    this.drainEmissions();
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
    if (this.params.abortSignal.aborted) {
      this.drainEmissions();
      return;
    }
    const parent = event.parent_tool_use_id || null;
    const main = parent === null;
    if (event.type === "system" && event.subtype === "init") this.model = event.model;
    // Claude's assistant events can be block snapshots, not message boundaries.
    if (event.type === "stream_event" && (
      event.event?.type === "message_start" || event.event?.type === "message_stop"
    )) {
      this.endText(parent);
      this.drainEmissions();
    }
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
      this.emitText(parent, kind, data);
    }
    if (event.type === "assistant") {
      if (event.is_api_error_message) {
        this.apiError = resultText(event.message?.content);
        return;
      }
      const id = event.message?.id;
      // Each main-thread call carries its own usage; the last one is the context size. `result.usage` is a turn sum.
      const callUsage = main ? modelUsage({
        input: event.message?.usage?.input_tokens, output: event.message?.usage?.output_tokens,
        cacheRead: event.message?.usage?.cache_read_input_tokens, cacheWrite: event.message?.usage?.cache_creation_input_tokens,
      }) : undefined;
      // A final call without usable usage must not leave an earlier call's size behind.
      if (main) this.lastUsage = callUsage;
      const streamed = this.streamed.get(parent);
      const kinds = streamed && streamed.messageId === id ? streamed.kinds : undefined;
      if (main) {
        if (!id || id !== this.messageId) this.text = "";
        this.messageId = id;
      }
      for (const block of event.message?.content ?? []) {
        if (block.type === "text" && block.text) {
          if (main) this.text += block.text;
          if (!kinds?.has("text")) this.emitText(parent, "text", block.text);
        }
        if (block.type === "thinking" && block.thinking && !kinds?.has("thinking")) {
          this.emitText(parent, "thinking", block.thinking);
        }
        if (block.type === "tool_use" && block.id && block.name) {
          this.hasContent = true;
          const bridgeName = block.name.startsWith(yoplaiToolPrefix) ? block.name.slice(yoplaiToolPrefix.length) : undefined;
          const display = bridgeName ? this.mcp?.resolveTool(bridgeName, block.id, "call") : undefined;
          if (display?.hidden) continue;
          const tool = { name: display?.name ?? block.name, parentToolCallId: parent ?? undefined, bridgeName };
          this.tools.set(block.id, tool);
          const identity = { id: block.id, name: tool.name, ...(parent ? { parentToolCallId: parent } : {}), ...(display?.view ? { view: display.view } : {}) };
          const args = this.redactToolArguments(block.input);
          this.emissions.push(() => {
            this.params.onEvent({ type: "tool_start", toolName: tool.name });
            this.params.onEvent({ type: "tool_call", ...identity, arguments: args });
            this.params.onHistoryEvent({ type: "tool_call", ...identity, args, timestamp: Date.now() });
          });
          this.drainEmissions();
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
          id, name: display?.name ?? tool.name, content: this.redactToolText(resultText(block.content)), isError: block.is_error === true,
          ...(tool.parentToolCallId ? { parentToolCallId: tool.parentToolCallId } : {}),
          ...(display?.view ? { view: display.view } : {}),
        };
        this.emissions.push(() => {
          this.params.onEvent({ type: "tool_end", toolName: result.name, isError: result.isError });
          this.params.onEvent({ type: "tool_result", ...result });
          this.params.onHistoryEvent({ type: "tool_result", ...result, timestamp: Date.now() });
        });
        this.drainEmissions();
      }
    }
    if (event.type === "result") {
      this.endAllText();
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
    this.endAllText();
    if (!this.receivedResult) return;
    this.params.onHistoryEvent({
      type: "meta", provider: "claude-code", model: this.model, stopReason: this.stopReason,
      usage: this.lastUsage, timestamp: Date.now(),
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
