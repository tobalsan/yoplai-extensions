import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { configuredBinary, findBinary } from "../local-cli/binary.js";
import { redact, UserFacingError } from "../local-cli/errors.js";
import { runCli } from "../local-cli/process.js";
import type { AgentRuntime, RuntimeAgent } from "../local-cli/runtime.js";
import { defineToolExtension } from "../tool-extension.js";
import { AcpError, AcpExited, startAcp } from "./acp.js";
import { OpenCodeTurn } from "./events.js";

const id = "opencode";
const displayName = "OpenCode";
const loginCommand = "opencode auth login";
const configSchema = z.object({ path: z.string().optional() });
const sessionMetaSchema = z.object({ runtime: z.literal(id), id: z.string().min(1) });
const newSessionSchema = z.object({ sessionId: z.string().min(1) });
const promptSchema = z.object({ stopReason: z.string() });
const choiceSchema = z.object({ value: z.string(), name: z.string() });
const configResponseSchema = z.object({
  configOptions: z.array(z.object({ id: z.string(), currentValue: z.unknown(), options: z.array(z.unknown()).optional() })).optional(),
});
const permissionSchema = z.object({
  toolCall: z.object({ title: z.string().optional() }),
  options: z.array(z.object({ kind: z.string(), optionId: z.string() })),
});
type ExtensionConfig = { extensions?: Record<string, unknown> };

function configOption(response: unknown, id: string) {
  return configResponseSchema.safeParse(response).data?.configOptions?.find((option) => option.id === id);
}

function choices(response: unknown, id: string) {
  return (configOption(response, id)?.options ?? []).flatMap((option) => choiceSchema.safeParse(option).data ?? []);
}

function redactDiagnostic(text: string, token?: string) {
  return redact(token ? text.replaceAll(token, "[REDACTED]") : text);
}

function respondToPermission(params: unknown, token?: string) {
  const permission = permissionSchema.safeParse(params).data;
  const option = permission?.options.find(({ kind }) => kind === "allow_once")
    ?? permission?.options.find(({ kind }) => kind === "allow_always");
  const title = permission?.toolCall.title ?? "tool";
  const details = redactDiagnostic(`${title} (${option?.optionId ?? "cancelled"})`, token).replace(/\s+/g, " ");
  console.info(`OpenCode permission: ${details}`);
  return { outcome: option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" } };
}

async function waitToResume(signal: AbortSignal) {
  signal.throwIfAborted();
  await new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timeout);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timeout = setTimeout(done, 2000);
    signal.addEventListener("abort", done, { once: true });
  });
  signal.throwIfAborted();
}

async function probe<T>(milliseconds: number, run: (signal: AbortSignal) => Promise<T>) {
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

export function createOpenCodeExtension() {
  let host: { getConfig(): ExtensionConfig } | undefined;
  const readPath = (agent?: RuntimeAgent) => {
    const local = (agent?.extensions?.[id] as { path?: unknown } | undefined)?.path;
    if (local !== undefined && (typeof local !== "string" || local.trim())) return local;
    const global = (host?.getConfig().extensions?.[id] as { path?: unknown } | undefined)?.path;
    return typeof global === "string" && !global.trim() ? undefined : global;
  };
  const resolveBinary = (path: unknown) => path === undefined || typeof path === "string" ? findBinary(id, path) : undefined;
  const extension = defineToolExtension({
    id,
    displayName,
    description: "Run an agent on the OpenCode CLI installed on this device",
    configSchema,
    requiredSecrets: [],
    createTools: () => [],
  });
  const runtime = {
    id,
    displayName,
    singleUserOnly: true,
    capabilities: { queueWhileStreaming: false, interrupt: false, toolEvents: true, fullHistory: true },
    resolveDisplayModel: (agent) => ({ provider: id, model: agent.model?.model ?? "default" }),
    validateAgentConfig(agent) {
      const path = readPath(agent);
      if (path === undefined || (typeof path === "string" && configuredBinary(path))) {
        return { valid: true, errors: [] };
      }
      return { valid: false, errors: ["extensions.opencode.path must point to an executable file"] };
    },
    async status() {
      let binaryPath: string | undefined;
      const version = await probe(4000, async (signal) => {
        const binary = await resolveBinary(readPath());
        if (!binary || signal.aborted) return undefined;
        binaryPath = binary.path;
        const result = await runCli(binary, ["--version"], { signal });
        return result.code === 0 ? result.stdout.match(/\d+\.\d+\.\d+/)?.[0] : undefined;
      });
      return {
        installed: binaryPath !== undefined, loginCommand, ...(binaryPath ? { binaryPath } : {}), ...(version ? { version } : {}),
      };
    },
    async listModels() {
      return await probe(5000, async (signal) => {
        const binary = await resolveBinary(readPath());
        if (!binary || signal.aborted) return [];
        const cwd = await mkdtemp(join(tmpdir(), "yoplai-opencode-models-"));
        try {
          signal.throwIfAborted();
          const acp = startAcp(binary, { cwd });
          signal.addEventListener("abort", acp.terminate, { once: true });
          try {
            await acp.initialize();
            const response = await acp.request("session/new", { cwd, mcpServers: [] });
            const { sessionId } = newSessionSchema.parse(response);
            await acp.request("session/delete", { sessionId }).catch(() => undefined);
            return [
              { id: "default", label: "CLI default" },
              ...choices(response, "model").map(({ value, name }) => ({ id: value, label: name })),
            ];
          } finally {
            await acp.close();
            signal.removeEventListener("abort", acp.terminate);
          }
        } finally {
          await rm(cwd, { recursive: true, force: true });
        }
      }).catch(() => undefined) ?? [];
    },
    async run(params) {
      const { abortSignal } = params;
      if (abortSignal.aborted) return { text: "", aborted: true };
      const configured = readPath(params.agent);
      const binary = await resolveBinary(configured);
      if (abortSignal.aborted) return { text: "", aborted: true };
      if (!binary) {
        const lookedIn = configured === undefined ? "PATH | login-shell PATH"
          : typeof configured === "string" ? `extensions.opencode.path ${redact(configured)}` : "extensions.opencode.path";
        throw new UserFacingError(`OpenCode is not installed (looked in: ${lookedIn})`);
      }
      const { text, renderedContext } = await params.host.systemPrompt();
      const saved = sessionMetaSchema.safeParse(await params.host.sessionMeta.read("cliSession")).data;
      const attachments = params.attachments?.length ? await params.host.normalizeAttachments(params.attachments) : [];
      let input = params.message;
      if (attachments.length) input += "\n\nAttached files:\n" + attachments.map(({ path }) => `- ${path}`).join("\n");
      if (params.nudge) input += `\n\n${params.nudge}`;
      const mcp = await params.host.mcp?.();
      if (abortSignal.aborted) return { text: "", aborted: true };
      const turn = new OpenCodeTurn(params);
      turn.history({ type: "user", text: params.message, attachments: params.attachments });
      turn.history({ type: "system_prompt", text });
      if (renderedContext !== undefined) turn.history({ type: "system_context", context: params.context, rendered: renderedContext });
      const cwd = params.workspaceDir;
      const temporaryDir = await mkdtemp(join(tmpdir(), "yoplai-opencode-"));
      let acp: ReturnType<typeof startAcp> | undefined;
      let diagnostics: Awaited<ReturnType<ReturnType<typeof startAcp>["close"]>> | undefined;
      let failure: { error: unknown } | undefined;
      let promptSessionId: string | undefined;
      let stopReason: string | undefined;
      let cancelDeadline: NodeJS.Timeout | undefined;
      const stop = () => {
        if (!acp) return;
        if (!promptSessionId) {
          acp.terminate();
          return;
        }
        acp.notify("session/cancel", { sessionId: promptSessionId });
        cancelDeadline = setTimeout(acp.terminate, 3000);
      };
      const model = params.model?.model ?? params.agent.model?.model ?? "default";
      let modelUsed = model;
      try {
        const promptFile = join(temporaryDir, "prompt.txt");
        await writeFile(promptFile, text, { mode: 0o600 });
        abortSignal.throwIfAborted();
        const client = startAcp(binary, {
          cwd,
          env: { OPENCODE_CONFIG_CONTENT: JSON.stringify({ instructions: [promptFile] }) },
          bearerToken: mcp?.token,
          onNotification: (method, data) => turn.accept(method, data),
          onRequest: (method, data) => method === "session/request_permission" ? respondToPermission(data, mcp?.token) : undefined,
        });
        acp = client;
        abortSignal.addEventListener("abort", stop, { once: true });
        await acp.initialize();
        abortSignal.throwIfAborted();
        const sessionParams = { cwd, mcpServers: mcp ? [{
          type: "http", name: "yoplai", url: mcp.url,
          headers: [{ name: "Authorization", value: `Bearer ${mcp.token}` }],
        }] : [] };
        let sessionId = saved?.id;
        let configuration: unknown;
        if (sessionId) {
          const resume = () => client.request("session/resume", { ...sessionParams, sessionId });
          try {
            configuration = await resume();
          } catch (error) {
            abortSignal.throwIfAborted();
            if (error instanceof AcpError && error.message.includes("ServiceUnavailableError")) {
              await waitToResume(abortSignal);
              configuration = await resume();
            } else if (error instanceof AcpError && error.code === -32602) {
              await params.host.sessionMeta.write("cliSession", undefined);
              sessionId = undefined;
            } else {
              throw error;
            }
          }
        }
        if (!sessionId) {
          configuration = await acp.request("session/new", sessionParams);
          ({ sessionId } = newSessionSchema.parse(configuration));
          await params.host.sessionMeta.write("cliSession", { runtime: id, id: sessionId });
          if (saved) {
            params.onEvent({ type: "text", data: "_Note: the previous OpenCode session was not found; started a new one._\n\n" });
          }
        }
        abortSignal.throwIfAborted();
        const setOption = (configId: string, value: string) => client.request("session/set_config_option", { sessionId, configId, value });
        if (model !== "default") configuration = await setOption("model", model);
        abortSignal.throwIfAborted();
        const reasoning = params.thinkLevel ?? params.agent.reasoning;
        const effort = reasoning === "off" ? "none" : reasoning;
        if (effort && choices(configuration, "effort").some(({ value }) => value === effort)) {
          await setOption("effort", effort);
        }
        abortSignal.throwIfAborted();
        const currentModel = configOption(configuration, "model")?.currentValue;
        if (model === "default" && typeof currentModel === "string") modelUsed = currentModel;
        promptSessionId = sessionId;
        ({ stopReason } = promptSchema.parse(await acp.request("session/prompt", {
          sessionId, prompt: [{ type: "text", text: input }],
        })));
      } catch (error) {
        failure = { error };
      } finally {
        abortSignal.removeEventListener("abort", stop);
        clearTimeout(cancelDeadline);
        try {
          diagnostics = await acp?.close();
        } finally {
          await rm(temporaryDir, { recursive: true, force: true });
        }
      }
      const aborted = abortSignal.aborted || stopReason === "cancelled";
      if (aborted) stopReason ??= "cancelled";
      turn.history({ type: "meta", provider: id, model: modelUsed, stopReason });
      turn.history({ type: "turn_end" });
      if (aborted) return { ...turn.reply(), aborted: true };
      if (failure) {
        const { error } = failure;
        if (promptSessionId && error instanceof AcpError && error.code === -32000 && /authentication required/i.test(error.message)) {
          throw new UserFacingError(`OpenCode needs a sign-in for this model: run \`${loginCommand}\`, or pick a free model`);
        }
        const message = error instanceof AcpExited ? undefined : error instanceof Error ? error.message : String(error);
        const stderr = diagnostics?.stderr.trim().split(/\r?\n/).slice(-5).join("\n");
        const detail = message || stderr || diagnostics?.errorCode
          || (diagnostics?.code == null ? "process terminated" : `exit code ${diagnostics.code}`);
        throw new UserFacingError(`OpenCode failed: ${redactDiagnostic(detail, mcp?.token)}`);
      }
      return turn.reply();
    },
  } satisfies AgentRuntime;
  return {
    ...extension,
    async start(ctx: { getConfig(): ExtensionConfig }) { host = ctx; },
    getRuntimes: () => [runtime],
  };
}

export default createOpenCodeExtension();
