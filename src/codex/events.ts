import type { HistoryEvent, ModelUsage, RuntimeRunParams } from "../local-cli/runtime.js";
import { modelUsage } from "../local-cli/usage.js";

type AgentMessage = { type: "agentMessage"; id: string; text: string; phase?: string | null };
type TextBlock = { type: string; text?: string };
type McpTool = {
  type: "mcpToolCall"; id: string; server: string; tool: string; arguments: unknown; status: string;
  result?: { content?: TextBlock[] } | null; error?: { message?: string } | null;
};
type ToolItem = McpTool
  | { type: "commandExecution"; id: string; command: string; cwd: string; status: string; aggregatedOutput?: string | null; exitCode?: number | null }
  | { type: "fileChange"; id: string; changes: { path: string }[]; status: string }
  | { type: "webSearch"; id: string; query: string }
  | { type: "dynamicToolCall"; id: string; tool: string; arguments: unknown; status: string; success?: boolean | null; contentItems?: TextBlock[] | null };
type Notification = {
  itemId?: string;
  delta?: string;
  summaryIndex?: number;
  item?: AgentMessage | ToolItem;
  tokenUsage?: { last?: Record<string, unknown> | null } | null;
};
type HistoryData<T = HistoryEvent> = T extends HistoryEvent ? Omit<T, "timestamp"> : never;

function textBlocks(blocks: TextBlock[] | null | undefined, type: string) {
  return blocks?.filter((block) => block.type === type).map((block) => block.text).join("\n") ?? "";
}

function describeTool(item: ToolItem) {
  switch (item.type) {
    case "commandExecution":
      return {
        name: "shell", args: { command: item.command, cwd: item.cwd }, content: item.aggregatedOutput ?? "",
        isError: item.status !== "completed" || (item.exitCode != null && item.exitCode !== 0),
      };
    case "fileChange":
      return {
        name: "apply_patch", args: { paths: item.changes.map(({ path }) => path) }, content: "",
        isError: item.status !== "completed",
      };
    case "webSearch":
      return { name: "web_search", args: { query: item.query }, content: "", isError: false };
    case "dynamicToolCall":
      return {
        name: item.tool, args: item.arguments, content: textBlocks(item.contentItems, "inputText"),
        isError: item.status !== "completed" || item.success === false,
      };
    case "mcpToolCall":
      // The gateway owns Yoplai tool events because it assigns those call IDs.
      if (item.server === "yoplai") return;
      return {
        name: `${item.server}__${item.tool}`, args: item.arguments,
        content: item.error?.message ?? textBlocks(item.result?.content, "text"),
        isError: item.status !== "completed",
      };
  }
}

export class CodexEvents {
  private lastStreamed?: string;
  private streamed = new Map<string, string>();
  private latest?: AgentMessage;
  private final?: AgentMessage;
  private lastUsage?: ModelUsage;
  private readonly summaries = new Map<string, number>();

  constructor(private readonly params: RuntimeRunParams) {}

  history(event: HistoryData) {
    this.params.onHistoryEvent({ ...event, timestamp: Date.now() });
  }

  accept(method: string, data: unknown) {
    const { itemId, delta, item, summaryIndex, tokenUsage } = (data ?? {}) as Notification;
    if (method === "thread/tokenUsage/updated") {
      // `last` is the latest model call; `total` is cumulative. Codex's inputTokens includes the cached tokens.
      const last = tokenUsage?.last;
      const input = last?.inputTokens;
      const cached = typeof last?.cachedInputTokens === "number" && last.cachedInputTokens >= 0 ? last.cachedInputTokens : 0;
      const usage = typeof input === "number" && input >= 0 ? modelUsage({
        input: Math.max(input - cached, 0), output: last?.outputTokens, cacheRead: cached, cacheWrite: last?.cacheWriteInputTokens,
      }) : undefined;
      if (usage) this.lastUsage = usage;
      return;
    }
    if (method === "item/agentMessage/delta" && itemId && delta) {
      this.text(itemId, delta);
    }
    if (method === "item/reasoning/summaryTextDelta" && itemId && delta && summaryIndex !== undefined) {
      const previous = this.summaries.get(itemId);
      this.summaries.set(itemId, summaryIndex);
      const text = previous !== undefined && previous !== summaryIndex ? "\n\n" + delta : delta;
      this.params.onEvent({ type: "thinking", data: text });
      this.history({ type: "assistant_thinking", text });
    }
    if (method === "item/completed" && item?.type === "agentMessage") {
      if (!this.streamed.has(item.id)) this.text(item.id, item.text);
      this.latest = item;
      if (item.phase === "final_answer") this.final = item;
    }
    if (item && item.type !== "agentMessage" && (method === "item/started" || method === "item/completed")) {
      const tool = describeTool(item);
      if (!tool) return;
      if (method === "item/started") this.toolCall(item.id, tool.name, tool.args);
      else this.toolResult(item.id, tool.name, tool.content, tool.isError);
    }
  }

  usage() { return this.lastUsage; }

  reply() {
    return { text: (this.final ?? this.latest)?.text ?? this.streamed.get(this.lastStreamed ?? "") ?? "" };
  }

  private text(id: string, data: string) {
    if (!data) return;
    if (this.lastStreamed && this.lastStreamed !== id && !this.streamed.has(id)) this.emitText("\n\n");
    this.lastStreamed = id;
    this.streamed.set(id, (this.streamed.get(id) ?? "") + data);
    this.emitText(data);
  }

  private emitText(data: string) {
    this.params.onEvent({ type: "text", data });
    this.history({ type: "assistant_text", text: data });
  }

  private toolCall(id: string, name: string, args: unknown) {
    this.params.onEvent({ type: "tool_start", toolName: name });
    this.params.onEvent({ type: "tool_call", id, name, arguments: args });
    this.history({ type: "tool_call", id, name, args });
  }

  private toolResult(id: string, name: string, content: string, isError: boolean) {
    const event = { type: "tool_result", id, name, content, isError } as const;
    this.params.onEvent({ type: "tool_end", toolName: name, isError });
    this.params.onEvent(event);
    this.history(event);
  }
}
