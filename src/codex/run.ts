import { z } from "zod";
import { redact, UserFacingError } from "../local-cli/errors.js";
import type { CliBinary } from "../local-cli/process.js";
import type { AgentRuntime, RuntimeImage, RuntimeRunParams } from "../local-cli/runtime.js";
import { AppServerExited, startAppServer } from "./app-server.js";
import { CodexEvents } from "./events.js";

const id = "codex";
const sessionSchema = z.object({ runtime: z.literal(id), id: z.string().min(1) });
const missingRollout = /no rollout found for thread id/i;
const efforts = new Set(["low", "medium", "high", "xhigh", "max"]);
type ThreadResponse = { thread: { id: string }; model: string };
type TurnFailure = { message?: string; codexErrorInfo?: unknown };
type TurnStatus = { id?: string; status: string; error?: TurnFailure | null };
type TurnNotification = { threadId?: string; turnId?: string; turn?: TurnStatus; error?: TurnFailure; willRetry?: boolean };
const activeTurns = new WeakMap<object, {
  threadId: string;
  turnId: string;
  request: ReturnType<typeof startAppServer>["request"];
}>();

function promptInput(message: string, images?: RuntimeImage[]) {
  return [
    { type: "text", text: message },
    ...(images ?? []).map(({ mimeType, data }) => ({ type: "image", url: `data:${mimeType};base64,${data}` })),
  ];
}

export const steerCodex: NonNullable<AgentRuntime["steer"]> = async (handle, message, images) => {
  const turn = activeTurns.get(handle as object);
  if (!turn) return "rejected";
  try {
    const result = await turn.request<{ turnId: string }>("turn/steer", {
      threadId: turn.threadId,
      expectedTurnId: turn.turnId,
      input: promptInput(message, images),
    });
    return result?.turnId === turn.turnId ? "accepted" : "rejected";
  } catch {
    return "rejected";
  }
};

function isUnauthorized(error?: TurnFailure | null) {
  const info = error?.codexErrorInfo;
  const status401 = (value: unknown) => !!value && typeof value === "object"
    && "httpStatusCode" in value && value.httpStatusCode === 401;
  return info === "unauthorized" || status401(info)
    || (!!info && typeof info === "object" && Object.values(info).some(status401))
    || /not logged in|log ?in again|sign in again|unauthorized/i.test(error?.message ?? "");
}

function signedOutError() {
  return new UserFacingError(`Codex is not signed in: run \`codex login\` on this machine`);
}

export async function runCodex(binary: CliBinary, params: RuntimeRunParams) {
  const { abortSignal } = params;
  const saved = sessionSchema.safeParse(await params.host.sessionMeta.read("cliSession")).data;
  const { text, renderedContext } = await params.host.systemPrompt();
  const attachments = params.attachments?.length
    ? await params.host.normalizeAttachments(params.attachments)
    : [];
  const mcp = await params.host.mcp?.();
  if (abortSignal.aborted) return { text: "", aborted: true };
  let input = params.message;
  if (attachments.length) {
    input += "\n\nAttached files:\n" + attachments.map(({ path }) => `- ${path}`).join("\n");
  }
  if (params.nudge) input += `\n\n${params.nudge}`;
  const events = new CodexEvents(params);
  events.history({ type: "user", text: params.message, attachments: params.attachments });
  events.history({ type: "system_prompt", text });
  if (renderedContext !== undefined) {
    events.history({ type: "system_context", context: params.context, rendered: renderedContext });
  }
  const handle = {};
  let outcome: TurnStatus | undefined;
  let complete: (status: TurnStatus) => void = () => {};
  const completed = new Promise<TurnStatus>((resolve) => { complete = resolve; });
  const finish = (status: TurnStatus) => {
    activeTurns.delete(handle);
    outcome = status;
    complete(status);
  };
  const cwd = params.workspaceDir;
  let threadId: string | undefined;
  let turnId: string | undefined;
  let interrupted = false;
  let interruptDeadline: NodeJS.Timeout | undefined;
  const server = startAppServer(binary, {
    cwd, mcp, env: params.env,
    onNotification(method, data) {
      const notification = (data ?? {}) as TurnNotification;
      if (!threadId || outcome || (notification.threadId && notification.threadId !== threadId)
        || (turnId && notification.turnId && notification.turnId !== turnId)) return;
      if (method === "turn/started" && notification.turn) {
        turnId ??= notification.turn.id;
        interrupt();
      } else if (method === "turn/completed" && notification.turn) {
        if (!turnId || notification.turn.id === turnId) finish(notification.turn);
      } else if (method === "error") {
        if (isUnauthorized(notification.error) || !notification.willRetry) {
          finish({ status: "failed", error: notification.error });
          server.terminate();
        }
      } else {
        events.accept(method, data);
      }
    },
  });
  function interrupt() {
    if (!abortSignal.aborted || outcome || interrupted || !turnId) return;
    interrupted = true;
    void server.request("turn/interrupt", { threadId, turnId }).catch(() => {
      // The completion notification or shutdown deadline determines the outcome.
    });
  }
  const stop = () => {
    if (!threadId) {
      server.terminate();
      return;
    }
    interruptDeadline = setTimeout(server.terminate, 5000);
    interrupt();
  };
  abortSignal.addEventListener("abort", stop, { once: true });
  if (abortSignal.aborted) stop();
  let modelUsed: string | undefined;
  let stopReason: string | undefined;
  let failed: { error: unknown } | undefined;
  let aborted = false;
  let diagnostics: Awaited<ReturnType<typeof server.close>>;
  try {
    await server.initialize();
    abortSignal.throwIfAborted();
    const account = await server.request<{ account: unknown; requiresOpenaiAuth: boolean }>("account/read", {});
    if (account.account === null && account.requiresOpenaiAuth) throw signedOutError();
    abortSignal.throwIfAborted();
    const selected = params.model?.model ?? params.agent.model?.model;
    const model = selected === "default" ? undefined : selected;
    const reasoning = params.thinkLevel ?? params.agent.reasoning;
    const effort = reasoning && efforts.has(reasoning) ? reasoning : undefined;
    const threadParams = { cwd, model, approvalPolicy: "never", sandbox: "danger-full-access", developerInstructions: text };
    const start = () => server.request<ThreadResponse>("thread/start", { ...threadParams, serviceName: "yoplai" });
    const started = saved
      ? await server.request<ThreadResponse>("thread/resume", { ...threadParams, threadId: saved.id })
        .catch(async (error: unknown) => {
          abortSignal.throwIfAborted();
          if (!(error instanceof Error && missingRollout.test(error.message))) throw error;
          await params.host.sessionMeta.write("cliSession", undefined);
          params.onEvent({ type: "text", data: "_Note: the previous Codex thread was not found; started a new one._\n\n" });
          return start();
        })
      : await start();
    abortSignal.throwIfAborted();
    threadId = started.thread.id;
    modelUsed = started.model;
    const accepted = await server.request<{ turn: { id: string } }>("turn/start", {
      threadId, input: promptInput(input, params.images), cwd, model, effort,
      approvalPolicy: "never", sandboxPolicy: { type: "dangerFullAccess" },
    });
    turnId = accepted.turn.id;
    interrupt();
    if (!outcome && !abortSignal.aborted) {
      activeTurns.set(handle, { threadId, turnId, request: server.request });
      void server.closed.then(() => activeTurns.delete(handle));
      params.onSessionHandle?.(handle);
    }
    await params.host.sessionMeta.write("cliSession", { runtime: id, id: threadId });
    const result = await Promise.race([
      completed,
      server.closed.then(() => { throw new AppServerExited(); }),
    ]);
    stopReason = result.status;
    if (isUnauthorized(result.error)) throw signedOutError();
    aborted = abortSignal.aborted || stopReason === "interrupted";
  } catch (error) {
    stopReason = outcome?.status;
    if (abortSignal.aborted) {
      stopReason = "interrupted";
      aborted = true;
    } else {
      failed = { error };
    }
  } finally {
    activeTurns.delete(handle);
    abortSignal.removeEventListener("abort", stop);
    clearTimeout(interruptDeadline);
    diagnostics = await server.close();
    events.history({ type: "meta", provider: id, model: modelUsed, stopReason, usage: events.usage() });
    events.history({ type: "turn_end" });
  }
  if (failed || (!aborted && stopReason === "failed")) {
    const error = failed?.error;
    if (error instanceof UserFacingError) throw error;
    if (isUnauthorized(outcome?.error)) throw signedOutError();
    const stderr = diagnostics.stderr.trim().split(/\r?\n/).slice(-5).join("\n");
    const detail = outcome?.error?.message
      || (error && !(error instanceof AppServerExited) ? (error instanceof Error ? error.message : String(error)) : "")
      || stderr || diagnostics.errorCode || (stopReason === "failed" ? "turn failed" : "app-server exited before the turn completed");
    if (isUnauthorized({ message: detail })) throw signedOutError();
    throw new UserFacingError(`Codex failed: ${redact(mcp?.token ? detail.replaceAll(mcp.token, "[REDACTED]") : detail, params.env)}`);
  }
  return aborted ? { ...events.reply(), aborted: true } : events.reply();
}
