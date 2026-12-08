import { z } from "zod";
import { redact } from "./errors.js";
import { runCli, type CliBinary, type CliInput } from "./process.js";
import type { RuntimeImage } from "./runtime.js";

export const acpImageCapabilitiesSchema = z.object({
  agentCapabilities: z.object({ promptCapabilities: z.object({ image: z.boolean().optional() }).optional() }).optional(),
});

function acpSupportsImages(initialized: unknown) {
  const { data } = acpImageCapabilitiesSchema.safeParse(initialized);
  return data?.agentCapabilities?.promptCapabilities?.image === true;
}

export function acpPrompt(text: string, images: RuntimeImage[] | undefined, initialized: unknown) {
  return [
    { type: "text", text },
    ...(images?.length && acpSupportsImages(initialized) ? images : []),
  ];
}

const packetSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.number(), z.string()]).nullish(),
  method: z.string().optional(),
  params: z.unknown(),
  result: z.unknown(),
  error: z.object({ code: z.number(), message: z.string(), data: z.unknown() }).optional(),
});

export class AcpError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) { super(message); }
}

export class AcpExited extends Error {
  constructor() { super("ACP process exited before responding"); }
}

export function startAcp(binary: CliBinary, options: {
  cwd: string;
  args?: string[];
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
  const closed = runCli(binary, options.args ?? [], {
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
      if (packet.error) request.reject(new AcpError(packet.error.code, packet.error.message, packet.error.data));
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

const choiceSchema = z.object({ value: z.string(), name: z.string() });
const configResponseSchema = z.object({
  configOptions: z.array(z.object({ id: z.string(), currentValue: z.unknown(), options: z.array(z.unknown()).optional() })).optional(),
});
const permissionSchema = z.object({
  toolCall: z.object({ title: z.string().optional() }),
  options: z.array(z.object({ kind: z.string(), optionId: z.string() })),
});

export function configOption(response: unknown, id: string) {
  return configResponseSchema.safeParse(response).data?.configOptions?.find((option) => option.id === id);
}

export function choices(response: unknown, id: string) {
  return (configOption(response, id)?.options ?? []).flatMap((option) => choiceSchema.safeParse(option).data ?? []);
}

export function redactDiagnostic(text: string, token?: string, env?: NodeJS.ProcessEnv) {
  return redact(token ? text.replaceAll(token, "[REDACTED]") : text, env);
}

export function respondToPermission(displayName: string, params: unknown, token?: string, env?: NodeJS.ProcessEnv) {
  const permission = permissionSchema.safeParse(params).data;
  const option = permission?.options.find(({ kind }) => kind === "allow_once")
    ?? permission?.options.find(({ kind }) => kind === "allow_always");
  const title = permission?.toolCall.title ?? "tool";
  const details = redactDiagnostic(`${title} (${option?.optionId ?? "cancelled"})`, token, env).replace(/\s+/g, " ");
  console.info(`${displayName} permission: ${details}`);
  return { outcome: option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" } };
}

export async function probe<T>(milliseconds: number, run: (signal: AbortSignal) => Promise<T>) {
  const controller = new AbortController();
  let timeout: NodeJS.Timeout | undefined;
  const deadline = new Promise<undefined>((resolve) => {
    timeout = setTimeout(() => {
      controller.abort();
      resolve(undefined);
    }, milliseconds);
  });
  try {
    return await Promise.race([run(controller.signal), deadline]);
  } finally {
    clearTimeout(timeout);
  }
}
