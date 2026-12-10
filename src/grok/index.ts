import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { acpPrompt, AcpError, AcpExited, probe, redactDiagnostic, respondToPermission, startAcp } from "../local-cli/acp.js";
import { configuredBinary, findBinary } from "../local-cli/binary.js";
import { redact, UserFacingError } from "../local-cli/errors.js";
import { runCli } from "../local-cli/process.js";
import type { AgentRuntime, ModelUsage, RuntimeAgent } from "../local-cli/runtime.js";
import { modelUsage } from "../local-cli/usage.js";
import { defineToolExtension } from "../tool-extension.js";
import { GrokTurn } from "./events.js";

const id = "grok";
const displayName = "Grok";
const loginCommand = "grok login";
const signedOut = `Grok is not signed in: run \`${loginCommand}\` on this machine, or set XAI_API_KEY`;
const hasApiKey = (key: string | undefined) => Boolean(key?.trim());
const configSchema = z.object({ path: z.string().optional() });
const sessionMetaSchema = z.object({ runtime: z.literal(id), id: z.string().min(1) });
const newSessionSchema = z.object({ sessionId: z.string().min(1) });
const tokens = z.number().finite().optional().catch(undefined);
const promptSchema = z.object({
  stopReason: z.string(),
  _meta: z.object({
    totalTokens: z.number().finite().positive().optional().catch(undefined),
    inputTokens: tokens,
    outputTokens: tokens,
    cachedReadTokens: tokens,
    usage: z.object({ inputTokens: tokens, modelCalls: tokens }).optional().catch(undefined),
  }).optional().catch(undefined),
});

function promptUsage(meta: z.infer<typeof promptSchema>["_meta"]): ModelUsage | undefined {
  if (meta?.totalTokens !== undefined) return modelUsage({ input: meta.totalTokens, output: 0 });
  if (meta?.inputTokens === undefined || meta.inputTokens < 0) return undefined;
  const turnInput = meta.usage?.inputTokens;
  // Grok 2.0 repeats turn-wide input in both fields. Older Grok versions report distinct counts.
  if ((meta.usage?.modelCalls ?? 1) > 1
    && (turnInput === undefined || turnInput < 0 || meta.inputTokens === turnInput)) return undefined;
  const cached = Math.max(meta.cachedReadTokens ?? 0, 0);
  return modelUsage({ input: Math.max(meta.inputTokens - cached, 0), output: meta.outputTokens, cacheRead: cached });
}
const missingSession = z.object({ code: z.literal("FS_NOT_FOUND") });
const authMethodsSchema = z.object({ authMethods: z.array(z.object({ id: z.string() })) });
// Grok puts the cause of a generic JSON-RPC error in data: { message } or a plain string.
const errorDataSchema = z.union([
  z.object({ message: z.string().trim().min(1) }).transform(({ message }) => ({ message, replaces: true })),
  z.string().trim().min(1).transform((message) => ({ message, replaces: false })),
]);
const acpCause = (error: AcpError) => {
  const data = errorDataSchema.safeParse(error.data).data;
  if (!data) return error.message;
  // Drop the model, auth, and version details that Grok appends after a blank line.
  const cause = data.message.split(/\r?\n\s*\r?\n/)[0].trim();
  return data.replaces ? cause : `${error.message}: ${cause}`;
};
// An expired login reaches the prompt as -32603 "Internal error" with data { message: "Unauthorized (401) ...
// Invalid or expired credentials ...", http_status: 401 }.
const authFailureData = z.union([
  z.object({ http_status: z.literal(401) }),
  z.object({ message: z.string().regex(/invalid or expired credentials/i) }),
  z.string().regex(/invalid or expired credentials/i),
]);
const credentialsExpired = /invalid or expired credentials|unauthorized \(401\)/i;
const initializeSchema = z.object({ _meta: z.object({ modelState: z.object({
  currentModelId: z.string().optional(),
  availableModels: z.array(z.object({
    modelId: z.string(),
    name: z.string(),
    _meta: z.object({ reasoningEfforts: z.array(z.object({ id: z.string() })).optional() }).optional(),
  })).optional(),
}) }) });
const processOptions = {
  args: ["--no-auto-update", "agent", "--no-leader", "--always-approve", "stdio"],
  env: { GROK_DISABLE_AUTOUPDATER: "1" },
};
type ExtensionConfig = { extensions?: Record<string, unknown> };

// Grok advertises cached_token only for a usable `grok login`; it omits it when the saved
// login is missing or expired and cannot refresh. Like the CLI, a usable login wins over
// XAI_API_KEY: the key route fails at prompt time when both exist.
async function authenticate(acp: ReturnType<typeof startAcp>, initialized: unknown, apiKey: string | undefined) {
  const methods = authMethodsSchema.safeParse(initialized).data?.authMethods;
  const cachedLogin = methods?.some(({ id }) => id === "cached_token") === true;
  if (hasApiKey(apiKey) && !cachedLogin) return acp.request("authenticate", { methodId: "xai.api_key" });
  let deadline: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      acp.request("authenticate", { methodId: "cached_token" }),
      new Promise<never>((_, reject) => {
        deadline = setTimeout(() => {
          acp.terminate();
          reject(new UserFacingError(signedOut));
        }, 15_000);
      }),
    ]);
  } finally {
    clearTimeout(deadline);
  }
}

export function createGrokExtension() {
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
    description: "Run an agent on the Grok CLI installed on this device",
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
      return { valid: false, errors: ["extensions.grok.path must point to an executable file"] };
    },
    async status() {
      let binaryPath: string | undefined;
      let version: string | undefined;
      let signedIn: boolean | undefined;
      await probe(3800, async (signal) => {
        const binary = await resolveBinary(readPath());
        if (!binary || signal.aborted) return;
        binaryPath = binary.path;
        const options = { signal, env: processOptions.env };
        const getVersion = runCli(binary, ["--version"], options).then((result) => {
          if (result.code === 0) version = result.stdout.match(/\d+\.\d+\.\d+/)?.[0];
        });
        // A turn falls back to the key whenever no usable login is advertised, so a key means signed in.
        // `grok models` cannot check the login here: it reports the key route whenever the key is set.
        if (hasApiKey(process.env.XAI_API_KEY)) {
          signedIn = true;
          await getVersion;
          return;
        }
        await Promise.all([getVersion, runCli(binary, ["models"], options).then((result) => {
          if (result.aborted) return;
          if (/you are not authenticated\./i.test(`${result.stdout}\n${result.stderr}`)) signedIn = false;
          else if (result.code === 0) signedIn = true;
        })]);
      });
      return {
        installed: binaryPath !== undefined, loginCommand, ...(binaryPath ? { binaryPath } : {}),
        ...(version ? { version } : {}), ...(signedIn === undefined ? {} : { signedIn }),
      };
    },
    async listModels() {
      return await probe(5000, async (signal) => {
        const binary = await resolveBinary(readPath());
        if (!binary || signal.aborted) return [];
        const cwd = await mkdtemp(join(tmpdir(), "yoplai-grok-models-"));
        try {
          signal.throwIfAborted();
          const acp = startAcp(binary, { ...processOptions, cwd });
          signal.addEventListener("abort", acp.terminate, { once: true });
          try {
            const models = initializeSchema.safeParse(await acp.initialize()).data?._meta.modelState.availableModels;
            return models ? [
              { id: "default", label: "CLI default" },
              ...models.map(({ modelId, name }) => ({ id: modelId, label: name })),
            ] : [];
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
          : typeof configured === "string" ? `extensions.grok.path ${redact(configured, params.env)}` : "extensions.grok.path";
        throw new UserFacingError(`Grok is not installed (looked in: ${lookedIn})`);
      }
      const { text, renderedContext } = await params.host.systemPrompt();
      const saved = sessionMetaSchema.safeParse(await params.host.sessionMeta.read("cliSession")).data;
      const attachments = params.attachments?.length ? await params.host.normalizeAttachments(params.attachments) : [];
      let input = params.message;
      if (attachments.length) input += "\n\nAttached files:\n" + attachments.map(({ path }) => `- ${path}`).join("\n");
      if (params.nudge) input += `\n\n${params.nudge}`;
      const mcp = await params.host.mcp?.();
      if (abortSignal.aborted) return { text: "", aborted: true };
      const cwd = params.workspaceDir;
      const turn = new GrokTurn(params);
      turn.history({ type: "user", text: params.message, attachments: params.attachments });
      turn.history({ type: "system_prompt", text });
      if (renderedContext !== undefined) turn.history({ type: "system_context", context: params.context, rendered: renderedContext });
      const env: NodeJS.ProcessEnv = { ...params.env, ...processOptions.env };
      const apiKey = Object.hasOwn(env, "XAI_API_KEY") ? env.XAI_API_KEY : (binary.env ?? process.env).XAI_API_KEY;
      const acp = startAcp(binary, {
        ...processOptions,
        cwd,
        env,
        bearerToken: mcp?.token,
        onNotification: (method, data) => turn.accept(method, data),
        onRequest: (method, data) => method === "session/request_permission" ? respondToPermission(displayName, data, mcp?.token, params.env) : undefined,
      });
      let modelUsed: string | undefined;
      let stopReason: string | undefined;
      let usage: ModelUsage | undefined;
      let openingSession = false;
      let diagnostics: Awaited<ReturnType<typeof acp.close>>;
      let failure: { error: unknown } | undefined;
      let promptSessionId: string | undefined;
      let cancelDeadline: NodeJS.Timeout | undefined;
      const stop = () => {
        if (!promptSessionId) {
          acp.terminate();
          return;
        }
        acp.notify("session/cancel", { sessionId: promptSessionId });
        cancelDeadline = setTimeout(acp.terminate, 3000);
      };
      abortSignal.addEventListener("abort", stop, { once: true });
      if (abortSignal.aborted) stop();
      try {
        const initialized = await acp.initialize();
        const models = initializeSchema.safeParse(initialized).data?._meta.modelState;
        abortSignal.throwIfAborted();
        modelUsed = models?.currentModelId ?? "default";
        openingSession = true;
        await authenticate(acp, initialized, apiKey);
        abortSignal.throwIfAborted();
        const sessionParams = { cwd, _meta: { rules: text }, mcpServers: mcp ? [{
          type: "http", name: "yoplai", url: mcp.url,
          headers: [{ name: "Authorization", value: `Bearer ${mcp.token}` }],
        }] : [] };
        let sessionId = saved?.id;
        if (sessionId) {
          try {
            await acp.request("session/resume", { ...sessionParams, sessionId });
          } catch (error) {
            abortSignal.throwIfAborted();
            if (!(error instanceof AcpError) || (error.code !== -32602
              && !(error.code === -32603 && missingSession.safeParse(error.data).success))) throw error;
            await params.host.sessionMeta.write("cliSession", undefined);
            sessionId = undefined;
          }
        }
        if (!sessionId) {
          ({ sessionId } = newSessionSchema.parse(await acp.request("session/new", sessionParams)));
          await params.host.sessionMeta.write("cliSession", { runtime: id, id: sessionId });
          if (saved) params.onEvent({ type: "text", data: "_Note: the previous Grok session was not found; started a new one._\n\n" });
        }
        openingSession = false;
        abortSignal.throwIfAborted();
        const setOption = (configId: string, value: string) => acp.request("session/set_config_option", { sessionId, configId, value });
        const model = params.model?.model ?? params.agent.model?.model;
        if (model && model !== "default") {
          await setOption("model", model);
          modelUsed = model;
        }
        const effort = params.thinkLevel ?? params.agent.reasoning;
        const selected = models?.availableModels?.find(({ modelId }) => modelId === modelUsed);
        if (effort && effort !== "off" && selected?._meta?.reasoningEfforts?.some(({ id }) => id === effort)) {
          await setOption("reasoning_effort", effort);
        }
        abortSignal.throwIfAborted();
        promptSessionId = sessionId;
        const prompted = promptSchema.parse(await acp.request("session/prompt", {
          sessionId, prompt: acpPrompt(input, params.images, initialized),
        }));
        stopReason = prompted.stopReason;
        usage = promptUsage(prompted._meta);
      } catch (error) {
        failure = { error };
      } finally {
        abortSignal.removeEventListener("abort", stop);
        clearTimeout(cancelDeadline);
        diagnostics = await acp.close();
        if (abortSignal.aborted) stopReason ??= "cancelled";
        if (promptSessionId && (abortSignal.aborted || stopReason === "cancelled" || failure)) {
          usage ??= modelUsage({ input: turn.latestContextTokens, output: 0 });
        }
        turn.history({ type: "meta", provider: id, model: modelUsed, stopReason, usage });
        turn.history({ type: "turn_end" });
      }
      if (abortSignal.aborted || stopReason === "cancelled") return { ...turn.reply(), aborted: true };
      if (failure) {
        const { error } = failure;
        if (error instanceof UserFacingError) throw error;
        if (error instanceof AcpError && error.code === -32000 && (openingSession || /authentication required/i.test(error.message))) {
          throw new UserFacingError(signedOut);
        }
        const stderr = diagnostics.stderr.trim().split(/\r?\n/).slice(-5).join("\n");
        if (error instanceof AcpError && (authFailureData.safeParse(error.data).success
          || credentialsExpired.test(error.message) || credentialsExpired.test(stderr))) {
          throw new UserFacingError(signedOut);
        }
        const message = error instanceof AcpExited ? undefined : error instanceof AcpError ? acpCause(error)
          : error instanceof Error ? error.message : String(error);
        const generic = error instanceof AcpError && message === error.message && /^internal error$/i.test(message);
        const details = (generic ? stderr : message) || message || stderr || diagnostics.errorCode
          || (diagnostics.code == null ? "process terminated" : `exit code ${diagnostics.code}`);
        throw new UserFacingError(`Grok failed: ${redactDiagnostic(details, mcp?.token, params.env)}`);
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

export default createGrokExtension();
