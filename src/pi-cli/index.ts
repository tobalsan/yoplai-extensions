import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { z } from "zod";
import { defineToolExtension } from "../tool-extension.js";
import { configuredBinary, findBinary } from "../local-cli/binary.js";
import { redact, UserFacingError } from "../local-cli/errors.js";
import { runCli } from "../local-cli/process.js";
import type { AgentRuntime, RuntimeAgent, RuntimeModel, RuntimeSteerImage } from "../local-cli/runtime.js";
import { PiTurn } from "./events.js";
import { PiRpcTurn } from "./rpc.js";

const id = "pi-cli";
const displayName = "Pi CLI";
const loginCommand = "pi auth login <provider>";
const signedOut = /no api key found|\/login|invalid (api key|bearer)|authentication_error|oauth.*(expired|revoked)/i;
const configSchema = z.object({ path: z.string().optional() });
const sessionSchema = z.object({ runtime: z.literal(id), id: z.string().min(1) });
const thinkingLevels = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const probeTimeout = 5000;
const newSessionWarning = /Warning: No project session found with id '[^'\r\n]*'; creating a new session with that id\./g;
type ExtensionConfig = { extensions?: Record<string, unknown> };

export function createPiCliExtension() {
  let host: { getConfig(): ExtensionConfig } | undefined;
  const activeTurns = new WeakMap<object, PiRpcTurn>();
  const readPath = (agent?: RuntimeAgent) => {
    const local = (agent?.extensions?.[id] as { path?: unknown } | undefined)?.path;
    const global = (host?.getConfig().extensions?.[id] as { path?: unknown } | undefined)?.path;
    return local === undefined ? global : local;
  };
  const resolveBinary = (path: unknown) => path === undefined || typeof path === "string"
    ? findBinary("pi", path) : undefined;
  const extension = defineToolExtension({
    id,
    displayName,
    description: "Run an agent on the Pi CLI installed on this device",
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
      return activeTurns.get(handle as object)?.steer(message, images) ?? "rejected";
    },
    resolveDisplayModel: (agent) => agent.model,
    validateAgentConfig(agent) {
      const path = readPath(agent);
      if (path === undefined || (typeof path === "string" && configuredBinary(path))) {
        return { valid: true, errors: [] };
      }
      return { valid: false, errors: ["extensions.pi-cli.path must point to an executable file"] };
    },
    async status() {
      const binary = await resolveBinary(readPath());
      if (!binary) return { installed: false, loginCommand };
      const result = await runCli(binary, ["--version"], { signal: AbortSignal.timeout(probeTimeout) });
      const version = result.stdout.trim();
      if (result.code === 0 && !result.aborted && /^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(version)) {
        return { installed: true, version, loginCommand };
      }
      return { installed: true, loginCommand };
    },
    async listModels() {
      const binary = await resolveBinary(readPath());
      if (!binary) return [];
      const models: RuntimeModel[] = [];
      let sawHeader = false;
      const result = await runCli(binary, ["--list-models"], {
        signal: AbortSignal.timeout(probeTimeout),
        onLine(line) {
          const [provider, model, context] = line.trim().split(/\s+/);
          if (provider === "provider" && model === "model" && context === "context") {
            sawHeader = true;
          } else if (sawHeader && provider && model && context && /^(?:\d+(?:\.\d+)?[kmbt]?|-)$/i.test(context)) {
            // Several providers can serve the same model ID, so the label names the provider.
            models.push({ id: `${provider}/${model}`, label: `${provider} / ${model}` });
          }
        },
      });
      return result.code === 0 && !result.aborted && !result.errorCode ? models : [];
    },
    async run(params) {
      if (params.abortSignal.aborted) return { text: "", aborted: true };
      const configured = readPath(params.agent);
      const binary = await resolveBinary(configured);
      if (params.abortSignal.aborted) return { text: "", aborted: true };
      if (!binary) {
        const lookedIn = configured === undefined ? "PATH | login-shell PATH"
          : typeof configured === "string" ? `extensions.pi-cli.path ${redact(configured, params.env)}`
          : "extensions.pi-cli.path";
        throw new UserFacingError(`Pi CLI is not installed (looked in: ${lookedIn})`);
      }
      const savedSession = sessionSchema.safeParse(await params.host.sessionMeta.read("cliSession")).data;
      const sessionId = savedSession?.id ?? randomUUID();
      const { text, renderedContext } = await params.host.systemPrompt();
      const attachments = params.attachments?.length
        ? await params.host.normalizeAttachments(params.attachments)
        : [];
      let input = params.message;
      if (attachments.length) {
        input += "\n\nAttached files:\n" + attachments.map(({ path }) => `- ${path}`).join("\n");
      }
      if (params.nudge) input += `\n\n${params.nudge}`;
      params.onHistoryEvent({ type: "user", text: params.message, attachments: params.attachments, timestamp: Date.now() });
      params.onHistoryEvent({ type: "system_prompt", text, timestamp: Date.now() });
      if (renderedContext !== undefined) {
        params.onHistoryEvent({
          type: "system_context", context: params.context, rendered: renderedContext, timestamp: Date.now(),
        });
      }
      const args = ["--mode", "rpc", "--session-id", sessionId];
      const { provider, model } = params.model ?? params.agent.model;
      // The model picker saves this runtime's id as the provider and Pi's `<provider>/<model>` as the model.
      // A bare model ID keeps the earlier meaning: a Pi provider that happens to be named `pi-cli`.
      const piProvider = provider === id && model?.includes("/") ? undefined : provider;
      if (model && model !== "default") args.push("--model", piProvider ? `${piProvider}/${model}` : model);
      if (params.thinkLevel && thinkingLevels.has(params.thinkLevel)) args.push("--thinking", params.thinkLevel);

      const turn = new PiTurn(params);
      const handle = {};
      const rpc = new PiRpcTurn(() => {
        activeTurns.set(handle, rpc);
        params.onSessionHandle?.(handle);
      }, params.abortSignal);
      const dir = await mkdtemp(join(tmpdir(), "yoplai-pi-"));
      let result: Awaited<ReturnType<typeof runCli>>;
      try {
        const file = join(dir, "prompt.txt");
        await writeFile(file, text, { mode: 0o600 });
        if (!savedSession) await params.host.sessionMeta.write("cliSession", { runtime: id, id: sessionId });
        result = await runCli(binary, [...args, "--append-system-prompt", file], {
          cwd: params.workspaceDir, env: params.env, signal: params.abortSignal,
          onInput: (stdin) => rpc.start(stdin, input, params.images),
          onLine(line) {
            let event: unknown;
            try { event = JSON.parse(line); } catch { return; }
            rpc.accept(event);
            turn.accept(event);
          },
        });
      } finally {
        rpc.exited();
        activeTurns.delete(handle);
        await rm(dir, { recursive: true, force: true });
      }
      if (result.aborted) return { text: turn.text, aborted: true };
      if (result.code !== 0 || result.errorCode || turn.failure || rpc.promptError) {
        const { code, errorCode, stderr } = result;
        const diagnostic = rpc.promptError ?? turn.failure?.message;
        if (signedOut.test(stderr) || (diagnostic && signedOut.test(diagnostic))) {
          throw new UserFacingError(`Pi CLI is not signed in: run \`${loginCommand}\` on this machine`);
        }
        // Pi warns on stderr, in color when forced, each time it creates the session for a new chat.
        // That warning is not the failure: remove it and keep any other text on the same line.
        const lines = stripVTControlCharacters(stderr).replace(newSessionWarning, "").split(/\r?\n/)
          .map((line) => line.trim()).filter(Boolean);
        const detail = diagnostic || lines.slice(-5).join("\n")
          || errorCode || (code === null ? "process terminated" : `exit code ${code}`);
        throw new UserFacingError(`Pi CLI failed: ${redact(detail, params.env)}`);
      }
      if (savedSession && result.stderr.includes(`No project session found with id '${sessionId}';`)) {
        params.onEvent({ type: "text", data: "\n\n_Note: the previous Pi session was not found; started a new one._" });
      }
      return { text: turn.text };
    },
  } satisfies AgentRuntime;
  return {
    ...extension,
    async start(ctx: { getConfig(): ExtensionConfig }) { host = ctx; },
    getRuntimes: () => [runtime],
  };
}

export default createPiCliExtension();
