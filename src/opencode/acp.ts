import { z } from "zod";
import { runCli, type CliBinary, type CliInput } from "../local-cli/process.js";

const packetSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.number(), z.string()]).nullish(),
  method: z.string().optional(),
  params: z.unknown(),
  result: z.unknown(),
  error: z.object({ code: z.number(), message: z.string() }).optional(),
});

export class AcpError extends Error {
  constructor(readonly code: number, message: string) { super(message); }
}

export class AcpExited extends Error {
  constructor() { super("ACP process exited before responding"); }
}

export function startAcp(binary: CliBinary, options: {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  bearerToken?: string;
  onNotification?(method: string, params: unknown): void;
  onRequest?(method: string, params: unknown): object | undefined;
}) {
  const controller = new AbortController();
  const terminate = () => controller.abort();
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  let stdin: CliInput | undefined;
  let nextId = 0;
  let exited = false;
  const send = (packet: object) => stdin?.write(JSON.stringify({ jsonrpc: "2.0", ...packet }));
  const closed = runCli(binary, ["acp"], {
    cwd: options.cwd,
    env: options.env,
    signal: controller.signal,
    onInput: (input) => { stdin = input; },
    onLine(line) {
      let raw: unknown;
      try {
        raw = JSON.parse(options.bearerToken ? line.replaceAll(options.bearerToken, "[REDACTED]") : line);
      } catch {
        return;
      }
      const { data: packet } = packetSchema.safeParse(raw);
      if (!packet) return;
      if (packet.method !== undefined) {
        if (packet.id != null) {
          const result = options.onRequest?.(packet.method, packet.params);
          if (result === undefined) {
            send({ id: packet.id, error: { code: -32601, message: "Unsupported ACP client method" } });
          } else {
            send({ id: packet.id, result });
          }
        } else {
          options.onNotification?.(packet.method, packet.params);
        }
        return;
      }
      if (typeof packet.id !== "number") return;
      const request = pending.get(packet.id);
      if (!request) return;
      pending.delete(packet.id);
      if (packet.error) request.reject(new AcpError(packet.error.code, packet.error.message));
      else request.resolve(packet.result);
    },
  }).catch((error: unknown) => ({
    code: null, errorCode: error instanceof Error ? error.message : String(error),
    stderr: "", stdout: "", aborted: controller.signal.aborted,
  })).finally(() => {
    exited = true;
    for (const request of pending.values()) request.reject(new AcpExited());
    pending.clear();
  });

  async function request(method: string, params: object): Promise<unknown> {
    if (exited) throw new AcpExited();
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      send({ id, method, params });
    });
  }

  return {
    request,
    terminate,
    notify: (method: string, params: object) => send({ method, params }),
    initialize: () => request("initialize", { protocolVersion: 1, clientCapabilities: {} }),
    async close() {
      stdin?.end();
      const timeout = setTimeout(terminate, 2000);
      try {
        return await closed;
      } finally {
        clearTimeout(timeout);
      }
    },
  };
}
