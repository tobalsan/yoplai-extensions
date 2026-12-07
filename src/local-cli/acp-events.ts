import { z } from "zod";
import type { HistoryEvent, ModelUsage, RuntimeRunParams } from "./runtime.js";

const updateSchema = z.object({
  update: z.object({
    sessionUpdate: z.string(),
    messageId: z.string().optional(),
    toolCallId: z.string().optional(),
    name: z.string().optional(),
    title: z.string().optional(),
    status: z.string().optional(),
    used: z.unknown(),
    rawInput: z.unknown(),
    content: z.unknown(),
  }),
});
const textSchema = z.object({ type: z.literal("text"), text: z.string() });
const toolContentSchema = z.array(z.object({ content: z.unknown() }).passthrough());
type Update = z.infer<typeof updateSchema>["update"];
type UntimedHistoryEvent<T = HistoryEvent> = T extends HistoryEvent ? Omit<T, "timestamp"> : never;

export class AcpTurn {
  private messageId?: string;
  private text = "";
  private used = 0;
  private readonly tools = new Map<string, { name: string; args: unknown; finished: boolean; stream: boolean }>();

  constructor(
    private readonly params: RuntimeRunParams,
    private readonly shouldStreamTool: (name: string) => boolean = () => true,
  ) {}

  history(event: UntimedHistoryEvent) {
    this.params.onHistoryEvent({ ...event, timestamp: Date.now() });
  }

  accept(method: string, params: unknown) {
    if (method !== "session/update") return;
    const update = updateSchema.safeParse(params).data?.update;
    if (!update) return;
    if (update.sessionUpdate === "usage_update") {
      // `used` is the context size of the last model call; the prompt response only has a turn-wide sum.
      const used = z.number().positive().finite().safeParse(update.used).data;
      if (used !== undefined) this.used = used;
      return;
    }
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
    if (update.messageId !== this.messageId) {
      this.messageId = update.messageId;
      this.text = "";
    }
    this.text += data;
    this.params.onEvent({ type: "text", data });
    this.history({ type: "assistant_text", text: data });
  }

  private tool(update: Update) {
    const id = update.toolCallId;
    if (!id) return;
    if (update.sessionUpdate === "tool_call" && !this.tools.has(id)) {
      const name = update.name || update.title || "tool";
      const args = update.rawInput ?? {};
      const stream = this.shouldStreamTool(name);
      this.tools.set(id, { name, args, finished: false, stream });
      if (stream) {
        this.params.onEvent({ type: "tool_start", toolName: name });
        this.params.onEvent({ type: "tool_call", id, name, arguments: args });
      }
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
    if (tool.stream) {
      this.params.onEvent({ type: "tool_end", toolName: name, isError: result.isError });
      this.params.onEvent({ type: "tool_result", ...result });
    }
    this.history({ type: "tool_result", ...result });
  }

  usage(): ModelUsage | undefined {
    return this.used > 0 ? { input: this.used, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: this.used } : undefined;
  }

  reply() { return { text: this.text }; }
}
