import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { configuredBinary, findBinary } from "../local-cli/binary.js";
import { redact, UserFacingError } from "../local-cli/errors.js";
import { runCli } from "../local-cli/process.js";
import type { AgentRuntime, RuntimeAgent, RuntimeSteerImage } from "../local-cli/runtime.js";
import { defineToolExtension } from "../tool-extension.js";
import { acpImageCapabilitiesSchema, acpPrompt, AcpError, AcpExited, choices, configOption, probe, redactDiagnostic, respondToPermission, startAcp } from "../local-cli/acp.js";
import { AcpTurn } from "../local-cli/acp-events.js";

const id = "opencode";
const displayName = "OpenCode";
const loginCommand = "opencode auth login";
const configSchema = z.object({ path: z.string().optional() });
const sessionMetaSchema = z.object({ runtime: z.literal(id), id: z.string().min(1) });
const newSessionSchema = z.object({ sessionId: z.string().min(1) });
const promptSchema = z.object({ stopReason: z.string() });
const initializeSchema = acpImageCapabilitiesSchema.extend({
  _meta: z.object({ steering: z.object({ supported: z.boolean().optional() }).optional() }).optional(),
});
const steerResultSchema = z.object({ outcome: z.literal("injected") });
type ExtensionConfig = { extensions?: Record<string, unknown> };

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

export function createOpenCodeExtension() {
  let host: { getConfig(): ExtensionConfig } | undefined;
  const activeTurns = new WeakMap<object, { client: ReturnType<typeof startAcp>; sessionId: string; image: boolean }>();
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
    capabilities: { queueWhileStreaming: false, steering: true, interrupt: false, toolEvents: true, fullHistory: true },
    async steer(handle, message, images?: RuntimeSteerImage[]) {
      const active = activeTurns.get(handle as object);
      if (!active || (images?.length && !active.image)) return "rejected";
      try {
        const reply = await active.client.request("_session/steering", {
          sessionId: active.sessionId,
          prompt: [{ type: "text", text: message }, ...(images ?? [])],
        });
        return steerResultSchema.safeParse(reply).success ? "accepted" : "rejected";
      } catch {
        return "rejected";
      }
    },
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
          const acp = startAcp(binary, { cwd, args: ["acp"] });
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
          : typeof configured === "string" ? `extensions.opencode.path ${redact(configured, params.env)}` : "extensions.opencode.path";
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
      const turn = new AcpTurn(params);
      turn.history({ type: "user", text: params.message, attachments: params.attachments });
      turn.history({ type: "system_prompt", text });
      if (renderedContext !== undefined) turn.history({ type: "system_context", context: params.context, rendered: renderedContext });
      const cwd = params.workspaceDir;
      const temporaryDir = await mkdtemp(join(tmpdir(), "yoplai-opencode-"));
      const handle = {};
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
          args: ["acp"],
          env: { ...params.env, OPENCODE_CONFIG_CONTENT: JSON.stringify({ instructions: [promptFile] }) },
          bearerToken: mcp?.token,
          onNotification: (method, data) => turn.accept(method, data),
          onRequest: (method, data) => method === "session/request_permission" ? respondToPermission(displayName, data, mcp?.token, params.env) : undefined,
        });
        acp = client;
        abortSignal.addEventListener("abort", stop, { once: true });
        const initialization = await acp.initialize();
        const initialized = initializeSchema.safeParse(initialization).data;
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
        const prompt = acp.request("session/prompt", {
          sessionId, prompt: acpPrompt(input, params.images, initialization),
        });
        if (initialized?._meta?.steering?.supported) {
          activeTurns.set(handle, { client, sessionId, image: initialized.agentCapabilities?.promptCapabilities?.image === true });
          params.onSessionHandle?.(handle);
        }
        ({ stopReason } = promptSchema.parse(await prompt));
      } catch (error) {
        failure = { error };
      } finally {
        activeTurns.delete(handle);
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
      turn.history({ type: "meta", provider: id, model: modelUsed, stopReason, usage: turn.usage() });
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
        throw new UserFacingError(`OpenCode failed: ${redactDiagnostic(detail, mcp?.token, params.env)}`);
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
