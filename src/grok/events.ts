import { z } from "zod";
import type { HistoryEvent, RuntimeRunParams } from "../local-cli/runtime.js";

const updateSchema = z.object({
  sessionUpdate: z.string(),
  messageId: z.string().optional(),
  toolCallId: z.string().optional(),
  name: z.string().optional(),
  title: z.string().optional(),
  status: z.string().optional(),
  rawInput: z.unknown(),
  content: z.unknown(),
});
const notificationSchema = z.object({
  _meta: z.object({ totalTokens: z.number().finite().positive() }).optional().catch(undefined),
  update: updateSchema.optional().catch(undefined),
});
const textSchema = z.object({ type: z.literal("text"), text: z.string() });
const toolContentSchema = z.array(z.object({ content: z.unknown() }).passthrough());
const mcpInputSchema = z.object({ tool_name: z.string() });
type Update = z.infer<typeof updateSchema>;
type UntimedHistoryEvent<T = HistoryEvent> = T extends HistoryEvent ? Omit<T, "timestamp"> : never;

export class GrokTurn {
  private contextTokens?: number;
  private messageId?: string;
  private text = "";
  private toolSinceText = false;
  private readonly bridgedCalls = new Set<string>();
  private readonly tools = new Map<string, { name: string; args: unknown; finished: boolean }>();

  constructor(private readonly params: RuntimeRunParams) {}

  history(event: UntimedHistoryEvent) {
    this.params.onHistoryEvent({ ...event, timestamp: Date.now() });
  }

  get latestContextTokens() { return this.contextTokens; }

  accept(method: string, params: unknown) {
    if (method !== "session/update") return;
    const notification = notificationSchema.safeParse(params).data;
    const total = notification?._meta?.totalTokens;
    if (total !== undefined) this.contextTokens = total;
    const update = notification?.update;
    if (!update) return;
    if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      this.tool(update);
      return;
    }
    const thinking = update.sessionUpdate === "agent_thought_chunk";
    if (!thinking && update.sessionUpdate !== "agent_message_chunk") return;
    const data = textSchema.safeParse(update.content).data?.text;
    if (!data) return;
    if (thinking) {
      this.params.onEvent({ type: "thinking", data });
      this.history({ type: "assistant_thinking", text: data });
      return;
    }
    if (update.messageId !== this.messageId || (update.messageId === undefined && this.toolSinceText)) {
      this.messageId = update.messageId;
      this.text = "";
    }
    this.toolSinceText = false;
    this.text += data;
    this.params.onEvent({ type: "text", data });
    this.history({ type: "assistant_text", text: data });
  }

  private tool(update: Update) {
    const id = update.toolCallId;
    if (!id || this.bridgedCalls.has(id)) return;
    if (update.sessionUpdate === "tool_call" && !this.tools.has(id)) {
      this.toolSinceText = true;
      // Grok wraps MCP calls in use_tool. The gateway already streams calls to the Yoplai server.
      if (mcpInputSchema.safeParse(update.rawInput).data?.tool_name.startsWith("yoplai__")) {
        this.bridgedCalls.add(id);
        return;
      }
      const name = update.name || update.title || "tool";
      const args = update.rawInput ?? {};
      this.tools.set(id, { name, args, finished: false });
      this.params.onEvent({ type: "tool_start", toolName: name });
      this.params.onEvent({ type: "tool_call", id, name, arguments: args });
    }
    const tool = this.tools.get(id);
    if (!tool || tool.finished) return;
    if (update.rawInput !== undefined) tool.args = update.rawInput;
    if (update.status !== "completed" && update.status !== "failed") return;

    tool.finished = true;
    const { name, args } = tool;
    const content = (toolContentSchema.safeParse(update.content).data ?? [])
      .flatMap((block) => textSchema.safeParse(block.content).data?.text ?? []).join("\n");
    const result = { id, name, content, isError: update.status === "failed" };
    this.history({ type: "tool_call", id, name, args });
    this.params.onEvent({ type: "tool_end", toolName: name, isError: result.isError });
    this.params.onEvent({ type: "tool_result", ...result });
    this.history({ type: "tool_result", ...result });
  }

  reply() { return { text: this.text }; }
}
