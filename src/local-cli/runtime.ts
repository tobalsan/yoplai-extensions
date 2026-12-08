export type RuntimeModel = { id: string; label?: string };
export type RuntimeStatus = {
  installed: boolean;
  binaryPath?: string;
  version?: string;
  signedIn?: boolean;
  loginCommand?: string;
};

export type RuntimeQuotaWindow = {
  kind: "five-hour" | "weekly";
  /** 0 to 100. */
  usedPercent: number;
  /** Epoch seconds. */
  resetAt: number;
  windowSeconds: number;
};
export type RuntimeQuota = { groups: { id: string; label: string; windows: RuntimeQuotaWindow[] }[] };

type Model = { model: string; provider?: string };
export type RuntimeAgent = {
  model: Model;
  reasoning?: string;
  extensions?: Record<string, unknown>;
};

type FileAttachment = { path: string; mimeType: string; filename?: string; size?: number };
export type RuntimeImage = {
  type: "image";
  mimeType: string;
  /** Base64 image bytes without a data URL prefix. */
  data: string;
};
export type RuntimeSteerImage = RuntimeImage;
type ToolView = { server: string; tool: string; resourceUri: string };
type ToolViewReference = ToolView & {
  recordId: string;
  file?: { fileId: string; filename: string; mimeType: string; size: number; title?: string };
  key?: string;
  title?: string;
};
type ToolDisplay<View> = { name: string; view?: View; hidden?: boolean };
export type RuntimeMcp = {
  url: string;
  token: string;
  resolveTool(name: string, callId: string, phase: "call"): ToolDisplay<ToolView> | undefined;
  resolveTool(name: string, callId: string, phase: "result"): ToolDisplay<ToolViewReference> | undefined;
};
export type RuntimeHost = {
  sessionMeta: {
    read(key: string): Promise<unknown>;
    write(key: string, value: unknown): Promise<void>;
  };
  systemPrompt(): Promise<{ text: string; renderedContext?: string }>;
  normalizeAttachments(list: FileAttachment[]): Promise<FileAttachment[]>;
  mcp?(): Promise<RuntimeMcp>;
};

type ToolIdentity = { id: string; name: string; parentToolCallId?: string };
type ToolResult = ToolIdentity & { content: string; isError: boolean; view?: ToolViewReference };
export type StreamEvent =
  | { type: "text" | "thinking"; data: string }
  | { type: "tool_start"; toolName: string }
  | { type: "tool_end"; toolName: string; isError: boolean }
  | ({ type: "tool_call"; arguments: unknown; view?: ToolView } & ToolIdentity)
  | ({ type: "tool_result" } & ToolResult);

export type ModelUsage = {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  totalTokens: number;
  cost?: { input: number; output: number; total: number };
};

export type HistoryEvent = { timestamp: number } & (
  | { type: "user"; text: string; attachments?: FileAttachment[] }
  | { type: "system_prompt" | "assistant_text" | "assistant_thinking"; text: string }
  | { type: "system_context"; context: unknown; rendered: string }
  | ({ type: "tool_call"; args: unknown; view?: ToolView } & ToolIdentity)
  | ({ type: "tool_result" } & ToolResult)
  | { type: "meta"; provider: string; model?: string; stopReason?: string; usage?: ModelUsage }
  | { type: "turn_end" }
);

export type RuntimeRunParams = {
  agent: RuntimeAgent;
  workspaceDir: string;
  message: string;
  nudge?: string;
  attachments?: FileAttachment[];
  /**
   * Inline base64 image blocks from newly consumed user inputs in this Durable turn.
   * `undefined` when there are none. `message` still includes `Image: <filename>\nPath: <path>`
   * so runtimes without inline image support can ignore this field and use the file path.
   */
  images?: RuntimeImage[];
  model?: Model;
  thinkLevel?: string;
  context?: unknown;
  env?: Record<string, string | undefined>;
  abortSignal: AbortSignal;
  host: RuntimeHost;
  onEvent(event: StreamEvent): void;
  onHistoryEvent(event: HistoryEvent): void;
  onSessionHandle?: (handle: unknown) => void;
};

export type AgentRuntime = {
  id: string;
  displayName: string;
  singleUserOnly: boolean;
  capabilities: {
    queueWhileStreaming: boolean;
    steering?: boolean;
    interrupt: boolean;
    toolEvents: boolean;
    fullHistory: boolean;
  };
  resolveDisplayModel(agent: RuntimeAgent): Model;
  validateAgentConfig?(agent: RuntimeAgent): { valid: boolean; errors: string[] };
  status?(): Promise<RuntimeStatus>;
  listModels?(): Promise<RuntimeModel[]>;
  /** Quota per model group; `undefined` when there is nothing to show. */
  quota?(signal?: AbortSignal): Promise<RuntimeQuota | undefined>;
  run(params: RuntimeRunParams): Promise<{ text: string; aborted?: boolean }>;
  steer?(handle: unknown, message: string, images?: RuntimeSteerImage[]): Promise<"accepted" | "rejected">;
};
