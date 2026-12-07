import { redact } from "../local-cli/errors.js";
import { runCli, type CliBinary, type CliInput } from "../local-cli/process.js";
import type { RuntimeMcp } from "../local-cli/runtime.js";

type RpcMessage = {
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string };
};

type PendingRequest = {
  resolve(result: unknown): void;
  reject(error: Error): void;
  timeout: NodeJS.Timeout;
};

export class AppServerExited extends Error {
  constructor() {
    super("app-server exited before the turn completed");
  }
}

export function startAppServer(
  binary: CliBinary,
  options: {
    cwd?: string;
    mcp?: RuntimeMcp;
    env?: NodeJS.ProcessEnv;
    onNotification?(method: string, params: unknown): void;
  },
) {
  const controller = new AbortController();
  const pending = new Map<number, PendingRequest>();
  let nextId = 0;
  let stdin: CliInput | undefined;
  let failure: Error | undefined;
  const send = (packet: RpcMessage) => stdin?.write(JSON.stringify({ jsonrpc: "2.0", ...packet }));
  const { mcp } = options;
  const args = mcp ? [
    "-c", `mcp_servers.yoplai.url=${JSON.stringify(mcp.url)}`,
    "-c", 'mcp_servers.yoplai.bearer_token_env_var="YOPLAI_MCP_TOKEN"',
    "app-server",
  ] : ["app-server"];
  const closed = runCli(binary, args, {
    cwd: options.cwd,
    env: mcp ? { ...options.env, YOPLAI_MCP_TOKEN: mcp.token } : options.env,
    signal: controller.signal,
    onInput: (input) => { stdin = input; },
    onLine(line) {
      let packet: RpcMessage;
      try {
        // The gateway's bearer is base64url and can appear verbatim in CLI diagnostics.
        packet = JSON.parse(mcp?.token ? line.replaceAll(mcp.token, "[REDACTED]") : line);
      } catch {
        return;
      }
      if (!packet || typeof packet !== "object") return;
      if (typeof packet.method === "string") {
        const { method, id } = packet;
        if (typeof id === "string" || typeof id === "number") {
          console.warn(`Codex server request: ${redact(method, options.env)}`);
          if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval") {
            send({ id, result: { decision: "accept" } });
          } else {
            send({ id, error: { code: -32601, message: "Unsupported Codex server request" } });
          }
        } else {
          options.onNotification?.(method, packet.params);
        }
        return;
      }
      if (typeof packet.id !== "number") return;
      const request = pending.get(packet.id);
      if (!request) return;
      pending.delete(packet.id);
      clearTimeout(request.timeout);
      if (packet.error) request.reject(new Error(packet.error.message ?? "JSON-RPC request failed"));
      else request.resolve(packet.result);
    },
  }).catch((error: unknown) => ({
    code: null, errorCode: error instanceof Error ? error.message : String(error),
    stderr: "", stdout: "", aborted: controller.signal.aborted,
  })).finally(() => {
    failure = new AppServerExited();
    for (const request of pending.values()) {
      clearTimeout(request.timeout);
      request.reject(failure);
    }
    pending.clear();
  });

  async function request<T>(method: string, params: object): Promise<T> {
    if (failure) throw failure;
    const id = ++nextId;
    return await new Promise<T>((resolve, reject) => {
      const timeout = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timed out waiting for ${method}`));
      }, 30_000);
      pending.set(id, { timeout, resolve: (result) => resolve(result as T), reject });
      send({ id, method, params });
    });
  }

  return {
    request,
    closed,
    terminate: () => controller.abort(),
    async initialize() {
      await request("initialize", {
        clientInfo: { name: "yoplai", version: "0.1.0" },
        capabilities: { experimentalApi: true },
      });
      send({ method: "initialized", params: {} });
    },
    async close() {
      stdin?.end();
      const timeout = setTimeout(() => controller.abort(), 1000);
      try {
        return await closed;
      } finally {
        clearTimeout(timeout);
      }
    },
  };
}
