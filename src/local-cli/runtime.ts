export type RuntimeModel = { id: string; label?: string };
export type RuntimeStatus = {
  installed: boolean;
  binaryPath?: string;
  version?: string;
  signedIn?: boolean;
  loginCommand?: string;
};

type Model = { model: string; provider?: string };
export type RuntimeAgent = {
  model: Model;
  extensions?: Record<string, unknown>;
};

type FileAttachment = { path: string; mimeType: string; filename?: string; size?: number };
export type RuntimeHost = {
  sessionMeta: {
    read(key: string): Promise<unknown>;
    write(key: string, value: unknown): Promise<void>;
  };
  systemPrompt(): Promise<{ text: string; renderedContext?: string }>;
  normalizeAttachments(list: FileAttachment[]): Promise<FileAttachment[]>;
};

type ToolIdentity = { id: string; name: string; parentToolCallId?: string };
type ToolResult = ToolIdentity & { content: string; isError: boolean };
export type StreamEvent =
  | { type: "text" | "thinking"; data: string }
  | { type: "tool_start"; toolName: string }
  | { type: "tool_end"; toolName: string; isError: boolean }
  | ({ type: "tool_call"; arguments: unknown } & ToolIdentity)
  | ({ type: "tool_result" } & ToolResult);

export type HistoryEvent = { timestamp: number } & (
  | { type: "user"; text: string; attachments?: FileAttachment[] }
  | { type: "system_prompt" | "assistant_text" | "assistant_thinking"; text: string }
  | { type: "system_context"; context: unknown; rendered: string }
  | ({ type: "tool_call"; args: unknown } & ToolIdentity)
  | ({ type: "tool_result" } & ToolResult)
  | { type: "meta"; provider: string; model?: string; stopReason?: string }
  | { type: "turn_end" }
);

export type RuntimeRunParams = {
  agent: RuntimeAgent;
  workspaceDir: string;
  message: string;
  nudge?: string;
  attachments?: FileAttachment[];
  model?: Model;
  thinkLevel?: string;
  context?: unknown;
  abortSignal: AbortSignal;
  host: RuntimeHost;
  onEvent(event: StreamEvent): void;
  onHistoryEvent(event: HistoryEvent): void;
};

export type AgentRuntime = {
  id: string;
  displayName: string;
  singleUserOnly: boolean;
  capabilities: {
    queueWhileStreaming: boolean;
    interrupt: boolean;
    toolEvents: boolean;
    fullHistory: boolean;
  };
  resolveDisplayModel(agent: RuntimeAgent): Model;
  validateAgentConfig?(agent: RuntimeAgent): { valid: boolean; errors: string[] };
  status?(): Promise<RuntimeStatus>;
  listModels?(): Promise<RuntimeModel[]>;
  run(params: RuntimeRunParams): Promise<{ text: string; aborted?: boolean }>;
};
