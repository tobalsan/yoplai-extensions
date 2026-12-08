import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { defineToolExtension } from "../tool-extension.js";
import { configuredBinary, findBinary } from "../local-cli/binary.js";
import { redact, UserFacingError } from "../local-cli/errors.js";
import { runCli, type CliInput } from "../local-cli/process.js";
import type { AgentRuntime, RuntimeAgent, RuntimeModel } from "../local-cli/runtime.js";
import { ClaudeTurn } from "./events.js";

const id = "claude-code";
const displayName = "Claude Code";
const loginCommand = "claude auth login";
const signedOut = /not logged in|please run \/login|claude auth login|session expired|invalid api key/i;
const missingSession = /no conversation found with session id:/i;
const efforts = new Set(["low", "medium", "high", "xhigh", "max"]);
const configSchema = z.object({ path: z.string().optional() });
const sessionSchema = z.object({ runtime: z.literal(id), id: z.string().min(1) });
const authStatusSchema = z.object({ loggedIn: z.boolean() });
const controlResponseSchema = z.object({
  type: z.literal("control_response"),
  response: z.object({
    subtype: z.string(),
    request_id: z.string(),
    response: z.object({
      models: z.array(z.object({
        value: z.string(), displayName: z.string(), resolvedModel: z.string().optional(),
      })),
    }).optional(),
  }),
});
const fallbackModels: RuntimeModel[] = [
  { id: "default", label: "CLI default" },
  { id: "sonnet", label: "Sonnet" },
  { id: "opus", label: "Opus" },
  { id: "haiku", label: "Haiku" },
  { id: "fable", label: "Fable" },
];

function fullName(resolvedModel: string | undefined) {
  const match = resolvedModel?.match(/^claude-([a-z]+)-(\d+)-(\d+)(?:-\d{8})?$/);
  return match ? `Claude ${match[1]![0]!.toUpperCase()}${match[1]!.slice(1)} ${match[2]}.${match[3]}` : undefined;
}

function cliModels(entries: { value: string; displayName: string; resolvedModel?: string | undefined }[]) {
  const models = new Map<string, RuntimeModel>();
  for (const entry of entries) {
    if (entry.value !== "default" && !models.has(entry.value)) {
      models.set(entry.value, { id: entry.value, label: fullName(entry.resolvedModel) ?? entry.displayName });
    }
  }
  return [...models.values()];
}

type ExtensionConfig = { extensions?: Record<string, unknown> };

export function createClaudeCodeExtension() {
  let host: { getConfig(): ExtensionConfig } | undefined;
  const readPath = (agent?: RuntimeAgent) => {
    const local = (agent?.extensions?.[id] as { path?: unknown } | undefined)?.path;
    if (local !== undefined && (typeof local !== "string" || local.trim())) return local;
    const global = (host?.getConfig().extensions?.[id] as { path?: unknown } | undefined)?.path;
    return typeof global === "string" && !global.trim() ? undefined : global;
  };
  const resolveBinary = (path: unknown) => path === undefined || typeof path === "string"
    ? findBinary("claude", path) : undefined;
  const extension = defineToolExtension({
    id,
    displayName,
    description: "Run an agent on the Claude Code CLI installed on this device",
    configSchema,
    requiredSecrets: [],
    createTools: () => [],
  });
  const runtime = {
    id,
    displayName,
    singleUserOnly: true,
    capabilities: { queueWhileStreaming: false, interrupt: false, toolEvents: true, fullHistory: true },
    resolveDisplayModel: (agent) => ({ provider: id, model: agent.model.model }),
    validateAgentConfig(agent) {
      const path = readPath(agent);
      if (path === undefined || (typeof path === "string" && configuredBinary(path))) {
        return { valid: true, errors: [] };
      }
      return { valid: false, errors: ["extensions.claude-code.path must point to an executable file"] };
    },
    async status() {
      // Leave time for runCli's shutdown escalation within the gateway's status deadline.
      const signal = AbortSignal.timeout(4000);
      const binary = await resolveBinary(readPath());
      if (!binary) return { installed: false, loginCommand };
      const [versionResult, auth] = await Promise.all([
        runCli(binary, ["--version"], { signal }),
        runCli(binary, ["auth", "status"], { signal }),
      ]);
      const version = versionResult.code === 0 ? versionResult.stdout.match(/^\s*(\d+\.\d+\.\d+(?:-\S+)?)/)?.[1] : undefined;
      let signedIn: boolean | undefined;
      try {
        signedIn = authStatusSchema.safeParse(JSON.parse(auth.stdout)).data?.loggedIn;
      } catch {
        // A probe that times out or returns no JSON leaves the login state unknown.
      }
      return {
        installed: true, binaryPath: binary.path, loginCommand, ...(version ? { version } : {}),
        ...(signedIn === undefined ? {} : { signedIn }),
      };
    },
    async listModels() {
      const controller = new AbortController();
      let timeout: NodeJS.Timeout | undefined;
      const deadline = new Promise<RuntimeModel[]>((resolve) => {
        timeout = setTimeout(() => {
          controller.abort();
          resolve(fallbackModels);
        }, 5000);
      });
      const probe = async () => {
        const binary = await resolveBinary(readPath());
        if (!binary || controller.signal.aborted) return fallbackModels;
        const requestId = randomUUID();
        let models: RuntimeModel[] | undefined;
        let input: CliInput | undefined;
        await runCli(binary, ["--print", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"], {
          signal: controller.signal,
          onInput(stdin) {
            input = stdin;
            stdin.write(JSON.stringify({
              type: "control_request", request_id: requestId, request: { subtype: "initialize" },
            }));
          },
          onLine(line) {
            if (models) return;
            let parsed;
            try {
              parsed = controlResponseSchema.safeParse(JSON.parse(line));
            } catch {
              return;
            }
            if (!parsed.success || parsed.data.response.request_id !== requestId) return;
            const entries = parsed.data.response.subtype === "success"
              ? parsed.data.response.response?.models ?? [] : [];
            if (entries.length) models = cliModels(entries);
            input?.end();
            controller.abort();
          },
        });
        return models ? [{ id: "default", label: "CLI default" }, ...models] : fallbackModels;
      };
      try {
        return await Promise.race([probe().catch(() => fallbackModels), deadline]);
      } finally {
        clearTimeout(timeout);
      }
    },
    async run(params) {
      if (params.abortSignal.aborted) return { text: "", aborted: true };
      const configured = readPath(params.agent);
      const binary = await resolveBinary(configured);
      if (params.abortSignal.aborted) return { text: "", aborted: true };
      if (!binary) {
        const lookedIn = configured === undefined ? "PATH | login-shell PATH"
          : typeof configured === "string" ? `extensions.claude-code.path ${redact(configured, params.env)}`
          : "extensions.claude-code.path";
        throw new UserFacingError(`Claude Code is not installed (looked in: ${lookedIn})`);
      }
      const savedSession = sessionSchema.safeParse(await params.host.sessionMeta.read("cliSession"));
      const { text, renderedContext } = await params.host.systemPrompt();
      const attachments = params.attachments?.length
        ? await params.host.normalizeAttachments(params.attachments)
        : [];
      let input = params.message;
      if (attachments.length) {
        input += "\n\nAttached files:\n" + attachments.map(({ path }) => `- ${path}`).join("\n");
      }
      if (params.nudge) input += `\n\n${params.nudge}`;
      params.onHistoryEvent({
        type: "user", text: params.message, attachments: params.attachments, timestamp: Date.now(),
      });
      params.onHistoryEvent({ type: "system_prompt", text, timestamp: Date.now() });
      if (renderedContext !== undefined) {
        params.onHistoryEvent({
          type: "system_context", context: params.context, rendered: renderedContext, timestamp: Date.now(),
        });
      }
      const model = params.model?.model ?? params.agent.model.model;
      const args = [
        "--print", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
      ];
      if (params.images?.length) {
        args.push("--input-format", "stream-json");
        input = JSON.stringify({
          type: "user",
          message: {
            role: "user",
            content: [
              { type: "text", text: input },
              ...params.images.map(({ mimeType, data }) => ({
                type: "image", source: { type: "base64", media_type: mimeType, data },
              })),
            ],
          },
        }) + "\n";
      }
      if (model !== "default") args.push("--model", model);
      if (params.thinkLevel && efforts.has(params.thinkLevel)) args.push("--effort", params.thinkLevel);
      args.push("--permission-mode", "bypassPermissions", "--system-prompt-snapshot", "off");
      const mcp = await params.host.mcp?.();
      let temporaryDir: string | undefined;
      const temporaryFile = async (name: string, contents: string) => {
        temporaryDir ??= await mkdtemp(join(tmpdir(), "yoplai-claude-"));
        const file = join(temporaryDir, name);
        await writeFile(file, contents, { mode: 0o600 });
        return file;
      };
      try {
        if (mcp) {
          const file = await temporaryFile("mcp.json", JSON.stringify({
            mcpServers: { yoplai: { type: "http", url: mcp.url, headers: { Authorization: `Bearer ${mcp.token}` } } },
          }));
          args.push("--mcp-config", file);
        }
        const attempt = async (sessionId?: string) => {
          const turn = new ClaudeTurn(params, sessionId, mcp);
          const turnArgs = [...args, ...(sessionId ? ["--resume", sessionId] : [])];
          const run = (flag: string, value: string) => runCli(binary, [...turnArgs, flag, value], {
            cwd: params.workspaceDir, env: params.env, input, onLine: (line) => turn.accept(line), signal: params.abortSignal,
          });
          let result = await run("--append-system-prompt", text);
          if (result.errorCode === "E2BIG" && !result.aborted) {
            const file = await temporaryFile("prompt.txt", text);
            result = await run("--append-system-prompt-file", file);
          }
          return { ...result, turn, failed: result.code !== 0 || !!result.errorCode || turn.failure !== undefined };
        };
        let completed = await attempt(savedSession.data?.id);
        if (savedSession.success && !completed.aborted && completed.failed && !completed.turn.hasContent &&
            [completed.turn.failure, completed.stderr].some((value) => value && missingSession.test(value))) {
          await params.host.sessionMeta.write("cliSession", undefined);
          params.onEvent({ type: "text", data: "_Note: the previous Claude Code session was not found; started a new one._\n\n" });
          completed = await attempt();
        }
        const { code, errorCode, stderr, turn } = completed;
        const reply = turn.reply();
        turn.finish();
        if (completed.aborted) return { ...reply, aborted: true };
        if (completed.failed) {
          const diagnostic = turn.diagnostic();
          if ([diagnostic, stderr].some((value) => value && signedOut.test(value))) {
            throw new UserFacingError(`Claude Code is not signed in: run \`${loginCommand}\` on this machine`);
          }
          const detail = diagnostic || stderr.trim().split(/\r?\n/).slice(-5).join("\n")
            || errorCode || (code === null ? "process terminated" : `exit code ${code}`);
          throw new UserFacingError(`Claude Code failed: ${redact(mcp ? detail.replaceAll(mcp.token, "[REDACTED]") : detail, params.env)}`);
        }
        return reply;
      } finally {
        if (temporaryDir) await rm(temporaryDir, { recursive: true, force: true });
      }
    },
  } satisfies AgentRuntime;
  return {
    ...extension,
    async start(ctx: { getConfig(): ExtensionConfig }) { host = ctx; },
    getRuntimes: () => [runtime],
  };
}

export default createClaudeCodeExtension();
