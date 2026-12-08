import { z } from "zod";
import { defineToolExtension } from "../tool-extension.js";
import { configuredBinary, findBinary } from "../local-cli/binary.js";
import { redact, UserFacingError } from "../local-cli/errors.js";
import { runCli } from "../local-cli/process.js";
import type { AgentRuntime, RuntimeAgent, RuntimeModel } from "../local-cli/runtime.js";
import { startAppServer } from "./app-server.js";
import { runCodex, steerCodex } from "./run.js";

const id = "codex";
const displayName = "Codex";
const loginCommand = "codex login";
const configSchema = z.object({ path: z.string().optional() });
const modelPageSchema = z.object({
  data: z.array(z.object({ model: z.string(), displayName: z.string(), hidden: z.boolean().optional() })),
  nextCursor: z.string().nullish(),
});
type ExtensionConfig = { extensions?: Record<string, unknown> };

export function createCodexExtension() {
  let host: { getConfig(): ExtensionConfig } | undefined;
  const readPath = (agent?: RuntimeAgent) => {
    const local = (agent?.extensions?.[id] as { path?: unknown } | undefined)?.path;
    if (local !== undefined && (typeof local !== "string" || local.trim())) return local;
    const global = (host?.getConfig().extensions?.[id] as { path?: unknown } | undefined)?.path;
    return typeof global === "string" && !global.trim() ? undefined : global;
  };
  const resolveBinary = (path: unknown) => path === undefined || typeof path === "string"
    ? findBinary(id, path) : undefined;
  const extension = defineToolExtension({
    id,
    displayName,
    description: "Run an agent on the Codex CLI installed on this device",
    configSchema,
    requiredSecrets: [],
    createTools: () => [],
  });
  const runtime = {
    id,
    displayName,
    singleUserOnly: true,
    capabilities: { queueWhileStreaming: false, steering: true, interrupt: false, toolEvents: true, fullHistory: true },
    steer: steerCodex,
    resolveDisplayModel: (agent) => ({ provider: id, model: agent.model?.model ?? "default" }),
    validateAgentConfig(agent) {
      const path = readPath(agent);
      if (path === undefined || (typeof path === "string" && configuredBinary(path))) {
        return { valid: true, errors: [] };
      }
      return { valid: false, errors: ["extensions.codex.path must point to an executable file"] };
    },
    async status() {
      const signal = AbortSignal.timeout(4000);
      const binary = await resolveBinary(readPath());
      if (!binary) return { installed: false, loginCommand };
      const [versionResult, auth] = await Promise.all([
        runCli(binary, ["--version"], { signal }),
        runCli(binary, ["login", "status"], { signal }),
      ]);
      const version = versionResult.code === 0 ? versionResult.stdout.match(/^\s*codex-cli\s+(\S+)/)?.[1] : undefined;
      const signedIn = auth.code === 0 ? true
        : auth.code !== null && /not logged in/i.test(auth.stderr) ? false : undefined;
      return {
        installed: true, binaryPath: binary.path, loginCommand,
        ...(version ? { version } : {}),
        ...(signedIn === undefined ? {} : { signedIn }),
      };
    },
    async listModels() {
      const defaults: RuntimeModel[] = [{ id: "default", label: "CLI default" }];
      const controller = new AbortController();
      let timeout: NodeJS.Timeout | undefined;
      const deadline = new Promise<RuntimeModel[]>((resolve) => {
        timeout = setTimeout(() => {
          controller.abort();
          resolve(defaults);
        }, 5000);
      });
      const probe = async () => {
        const binary = await resolveBinary(readPath());
        if (!binary || controller.signal.aborted) return defaults;
        const server = startAppServer(binary, {});
        controller.signal.addEventListener("abort", server.terminate, { once: true });
        try {
          await server.initialize();
          const models = new Map(defaults.map((model) => [model.id, model]));
          let cursor: string | null | undefined;
          do {
            const page = modelPageSchema.parse(await server.request("model/list", { cursor }));
            for (const model of page.data) {
              if (!model.hidden && !models.has(model.model)) {
                models.set(model.model, { id: model.model, label: model.displayName });
              }
            }
            cursor = page.nextCursor;
          } while (cursor);
          return [...models.values()];
        } finally {
          controller.signal.removeEventListener("abort", server.terminate);
          await server.close();
        }
      };
      try {
        return await Promise.race([probe().catch(() => defaults), deadline]);
      } finally {
        clearTimeout(timeout);
      }
    },
    async run(params) {
      const { abortSignal } = params;
      if (abortSignal.aborted) return { text: "", aborted: true };
      const path = readPath(params.agent);
      const binary = await resolveBinary(path);
      if (abortSignal.aborted) return { text: "", aborted: true };
      if (!binary) {
        const lookedIn = path === undefined ? "PATH | login-shell PATH"
          : typeof path === "string" ? `extensions.codex.path ${redact(path, params.env)}` : "extensions.codex.path";
        throw new UserFacingError(`Codex is not installed (looked in: ${lookedIn})`);
      }
      return runCodex(binary, params);
    },
  } satisfies AgentRuntime;
  return {
    ...extension,
    async start(ctx: { getConfig(): ExtensionConfig }) { host = ctx; },
    getRuntimes: () => [runtime],
  };
}

export default createCodexExtension();
