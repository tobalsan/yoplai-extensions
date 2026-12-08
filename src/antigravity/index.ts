import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { z } from "zod";
import { acpPrompt, AcpError, AcpExited, choices, configOption, probe, redactDiagnostic, respondToPermission, startAcp } from "../local-cli/acp.js";
import { AcpTurn } from "../local-cli/acp-events.js";
import { configuredBinary, findBinary } from "../local-cli/binary.js";
import { redact, UserFacingError } from "../local-cli/errors.js";
import { runCli } from "../local-cli/process.js";
import type { AgentRuntime, RuntimeAgent } from "../local-cli/runtime.js";
import { defineToolExtension } from "../tool-extension.js";
import { parseUsage } from "./usage.js";

const id = "antigravity";
const displayName = "Antigravity";
const loginCommand = "agy acp --login";
const acpArgs = ["acp", "--disable-telemetry"];
const configSchema = z.object({ path: z.string().optional() });
const sessionMetaSchema = z.object({ runtime: z.literal(id), id: z.string().min(1) });
const newSessionSchema = z.object({ sessionId: z.string().min(1) });
const promptSchema = z.object({ stopReason: z.string() });
type ExtensionConfig = { extensions?: Record<string, unknown> };
/** The first `agy` that understands `-p /usage`; older ones would send it to the model as a prompt. */
const minUsageVersion = [1, 1, 11];
const usageArgs = ["-p", "/usage", "--output-format", "json", "--print-timeout", "90s"];
const usageCaptureLimit = 1024 * 1024;

const atLeast = (version: string, minimum: number[]) => {
  const parts = version.split(".").map(Number);
  for (const [index, wanted] of minimum.entries()) {
    const part = parts[index] ?? 0;
    if (part !== wanted) return part > wanted;
  }
  return true;
};

export function createAntigravityExtension(options: { usageDeadlineMs?: number } = {}) {
  const usageDeadlineMs = options.usageDeadlineMs ?? 95_000;
  const versionCache = new Map<string, boolean>();
  let host: { getConfig(): ExtensionConfig } | undefined;
  const readPath = (agent?: RuntimeAgent) => {
    const local = (agent?.extensions?.[id] as { path?: unknown } | undefined)?.path;
    if (local !== undefined && (typeof local !== "string" || local.trim())) return local;
    const global = (host?.getConfig().extensions?.[id] as { path?: unknown } | undefined)?.path;
    return typeof global === "string" && !global.trim() ? undefined : global;
  };
  const resolveBinary = (path: unknown) => path === undefined || typeof path === "string" ? findBinary("agy", path) : undefined;
  const extension = defineToolExtension({
    id,
    displayName,
    description: "Run an agent on the Antigravity CLI installed on this device",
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
      return { valid: false, errors: ["extensions.antigravity.path must point to an executable file"] };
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
    async quota(signal?: AbortSignal) {
      try {
        const binary = await resolveBinary(readPath());
        if (!binary || signal?.aborted) return undefined;
        const { mtimeMs, size } = await stat(binary.path);
        const cacheKey = `${binary.path}:${mtimeMs}:${size}`;
        let supported = versionCache.get(cacheKey);
        if (supported === undefined) {
          const result = await runCli(binary, ["--version"], { signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(10_000)]) });
          const version = result.code === 0 ? result.stdout.match(/\d+\.\d+\.\d+/)?.[0] : undefined;
          if (!version) return undefined;
          supported = atLeast(version, minUsageVersion);
          versionCache.set(cacheKey, supported);
        }
        if (!supported) return undefined;
        // A signed-out `agy` may start Google sign-in through `open`, `xdg-open` or $BROWSER; fail those silently.
        const scratch = await mkdtemp(join(tmpdir(), "yoplai-antigravity-usage-"));
        try {
          const stubs = join(scratch, "bin");
          const cwd = join(scratch, "cwd");
          await Promise.all([mkdir(stubs), mkdir(cwd)]);
          for (const name of ["open", "xdg-open"]) await writeFile(join(stubs, name), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
          const result = await runCli(binary, usageArgs, {
            cwd,
            env: { PATH: [stubs, binary.env?.PATH ?? process.env.PATH].filter(Boolean).join(delimiter), BROWSER: join(stubs, "open") },
            captureLimit: usageCaptureLimit,
            signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(usageDeadlineMs)]),
          });
          return result.code === 0 ? parseUsage(result.stdout) : undefined;
        } finally {
          await rm(scratch, { recursive: true, force: true });
        }
      } catch {
        return undefined;
      }
    },
    async listModels() {
      return await probe(5000, async (signal) => {
        const binary = await resolveBinary(readPath());
        if (!binary || signal.aborted) return [];
        const cwd = await mkdtemp(join(tmpdir(), "yoplai-antigravity-models-"));
        try {
          signal.throwIfAborted();
          const client = startAcp(binary, { cwd, args: acpArgs });
          signal.addEventListener("abort", client.terminate, { once: true });
          try {
            await client.initialize();
            const response = await client.request("session/new", { cwd, mcpServers: [] });
            const { sessionId } = newSessionSchema.parse(response);
            await client.request("session/close", { sessionId }).catch(() => undefined);
            return [
              { id: "default", label: "CLI default" },
              ...choices(response, "model").map(({ value, name }) => ({ id: value, label: name })),
            ];
          } finally {
            await client.close();
            signal.removeEventListener("abort", client.terminate);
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
          : typeof configured === "string" ? `extensions.antigravity.path ${redact(configured, params.env)}` : "extensions.antigravity.path";
        throw new UserFacingError(`Antigravity is not installed (looked in: ${lookedIn})`);
      }
      const { text, renderedContext } = await params.host.systemPrompt();
      const saved = sessionMetaSchema.safeParse(await params.host.sessionMeta.read("cliSession")).data;
      const attachments = params.attachments?.length ? await params.host.normalizeAttachments(params.attachments) : [];
      let input = params.message;
      if (attachments.length) input += "\n\nAttached files:\n" + attachments.map(({ path }) => `- ${path}`).join("\n");
      if (params.nudge) input += `\n\n${params.nudge}`;
      const mcp = await params.host.mcp?.();
      if (abortSignal.aborted) return { text: "", aborted: true };
      // The gateway's MCP bridge emits the Yoplai tool activity and views.
      const turn = new AcpTurn(params, (name) => !name.startsWith("mcp_yoplai_"));
      turn.history({ type: "user", text: params.message, attachments: params.attachments });
      turn.history({ type: "system_prompt", text });
      if (renderedContext !== undefined) turn.history({ type: "system_context", context: params.context, rendered: renderedContext });
      if (abortSignal.aborted) return { text: "", aborted: true };
      const cwd = params.workspaceDir;
      const client = startAcp(binary, {
        cwd,
        env: params.env,
        args: mcp ? [...acpArgs, "--process-per-session"] : acpArgs,
        bearerToken: mcp?.token,
        onNotification: (method, data) => turn.accept(method, data),
        onRequest: (method, data) => method === "session/request_permission"
          ? respondToPermission(displayName, data, mcp?.token, params.env) : undefined,
      });
      let promptSessionId: string | undefined;
      let cancelDeadline: NodeJS.Timeout | undefined;
      const stop = () => {
        if (!promptSessionId) {
          client.terminate();
          return;
        }
        client.notify("session/cancel", { sessionId: promptSessionId });
        cancelDeadline = setTimeout(client.terminate, 3000);
      };
      abortSignal.addEventListener("abort", stop, { once: true });
      let stopReason: string | undefined;
      let modelUsed = "default";
      let note = "";
      let failure: { error: unknown } | undefined;
      let diagnostics: Awaited<ReturnType<typeof client.close>>;
      try {
        const initialized = await client.initialize();
        abortSignal.throwIfAborted();
        const sessionParams = {
          cwd,
          mcpServers: mcp ? [{
            type: "http", name: "yoplai", url: mcp.url,
            headers: [{ name: "Authorization", value: `Bearer ${mcp.token}` }],
          }] : [],
          _meta: { antigravity: { systemPrompt: { append: text } } },
        };
        let sessionId = saved?.id;
        let configuration: unknown;
        if (sessionId) {
          try {
            configuration = await client.request("session/resume", { ...sessionParams, sessionId });
          } catch (error) {
            abortSignal.throwIfAborted();
            if (!(error instanceof AcpError && error.code === -32603 && error.message.startsWith("Failed to read session"))) throw error;
            await params.host.sessionMeta.write("cliSession", undefined);
            sessionId = undefined;
          }
        }
        if (!sessionId) {
          configuration = await client.request("session/new", sessionParams);
          ({ sessionId } = newSessionSchema.parse(configuration));
          await params.host.sessionMeta.write("cliSession", { runtime: id, id: sessionId });
          if (saved) {
            note = "_Note: the previous Antigravity session was not found; started a new one._\n\n";
            params.onEvent({ type: "text", data: note });
            turn.history({ type: "assistant_text", text: note });
          }
        }
        abortSignal.throwIfAborted();
        const model = params.model?.model ?? params.agent.model?.model ?? "default";
        const setOption = (configId: string, value: string) => client.request("session/set_config_option", { sessionId, configId, value });
        if (model !== "default" && choices(configuration, "model").some(({ value }) => value === model)) {
          configuration = await setOption("model", model);
        }
        abortSignal.throwIfAborted();
        const reasoning = params.thinkLevel ?? params.agent.reasoning;
        if (reasoning && reasoning !== "off") {
          const levels = choices(configuration, "thought_level").map(({ value }) => value);
          const effort = reasoning === "max" && !levels.includes("max") ? "xhigh" : reasoning;
          if (levels.includes(effort)) await setOption("thought_level", effort);
        }
        abortSignal.throwIfAborted();
        const currentModel = configOption(configuration, "model")?.currentValue;
        if (typeof currentModel === "string") modelUsed = currentModel;
        promptSessionId = sessionId;
        ({ stopReason } = promptSchema.parse(await client.request("session/prompt", {
          sessionId, prompt: acpPrompt(input, params.images, initialized),
        })));
      } catch (error) {
        failure = { error };
      } finally {
        abortSignal.removeEventListener("abort", stop);
        clearTimeout(cancelDeadline);
        diagnostics = await client.close();
      }
      const aborted = abortSignal.aborted || stopReason === "cancelled";
      turn.history({ type: "meta", provider: id, model: modelUsed, stopReason: aborted ? "cancelled" : stopReason, usage: turn.usage() });
      turn.history({ type: "turn_end" });
      const reply = { text: note + turn.reply().text };
      if (aborted) return { ...reply, aborted: true };
      if (failure) {
        const { error } = failure;
        if (error instanceof AcpError && error.code === -32000 && /authentication required/i.test(error.message)) {
          throw new UserFacingError(`Antigravity is not signed in: run \`${loginCommand}\` on this machine, or set GEMINI_API_KEY`);
        }
        const message = error instanceof AcpExited ? undefined : error instanceof Error ? error.message : String(error);
        const stderr = diagnostics.stderr.trim().split(/\r?\n/).slice(-5).join("\n");
        const detail = message || stderr || diagnostics.errorCode
          || (diagnostics.code == null ? "process terminated" : `exit code ${diagnostics.code}`);
        throw new UserFacingError(`Antigravity failed: ${redactDiagnostic(detail, mcp?.token, params.env)}`);
      }
      return reply;
    },
  } satisfies AgentRuntime;
  return {
    ...extension,
    async start(ctx: { getConfig(): ExtensionConfig }) { host = ctx; },
    getRuntimes: () => [runtime],
  };
}

export default createAntigravityExtension();
