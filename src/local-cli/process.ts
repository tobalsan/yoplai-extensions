import { spawn } from "node:child_process";
import type { Readable } from "node:stream";

export type CliBinary = { path: string; env?: NodeJS.ProcessEnv };

export type CliInput = { write(line: string): void; end(): void };
type CliOptions = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  onInput?(stdin: CliInput): void;
  input?: string;
  onLine?(line: string): void | Promise<void>;
  signal?: AbortSignal;
  /** Bytes of stdout and stderr kept (the last ones). Default 4096. */
  captureLimit?: number;
};

function mergeEnv(base: NodeJS.ProcessEnv, overrides: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const merged = { ...base };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete merged[key];
    else merged[key] = value;
  }
  return merged;
}

async function* stdoutLines(stdout: Readable) {
  let pending = "";
  stdout.setEncoding("utf8");
  for await (const chunk of stdout) {
    const lines = (pending + chunk).split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) yield line.replace(/\r$/, "");
  }
  if (pending) yield pending.replace(/\r$/, "");
}

export async function runCli(binary: CliBinary, args: string[], options: CliOptions) {
  const { signal } = options;
  if (signal?.aborted) return { code: null, stdout: "", stderr: "", aborted: true };
  const captureLimit = options.captureLimit ?? 4096;
  const tail = (buffer: Buffer, chunk: Buffer) => Buffer.from(
    (chunk.length >= captureLimit ? chunk : Buffer.concat([buffer, chunk])).subarray(-captureLimit),
  );
  let child;
  try {
    child = spawn(binary.path, args, {
      cwd: options.cwd,
      env: options.env ? mergeEnv(binary.env ?? process.env, options.env) : binary.env,
      detached: true,
      stdio: "pipe",
    });
  } catch (error) {
    return { code: null, errorCode: (error as NodeJS.ErrnoException).code, stdout: "", stderr: "", aborted: false };
  }
  let errorCode: string | undefined;
  const signalGroup = (groupSignal: NodeJS.Signals | 0) => {
    if (!child.pid) return false;
    try {
      process.kill(-child.pid, groupSignal);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ESRCH") errorCode = code;
      return false;
    }
  };
  let escalation: NodeJS.Timeout | undefined;
  let escalationDone: Promise<void> | undefined;
  const abort = () => {
    if (!escalation && signalGroup("SIGTERM")) {
      escalationDone = new Promise((resolve) => {
        escalation = setTimeout(() => {
          signalGroup("SIGKILL");
          resolve();
        }, 3000);
        if (!options.onInput) escalation.unref();
      });
    }
  };
  // An app-server descendant may keep the pipes open after the leader exits.
  if (options.onInput) child.once("exit", abort);
  child.on("error", (failure: NodeJS.ErrnoException) => { errorCode = failure.code ?? "spawn error"; });
  child.stdin.on("error", (failure: NodeJS.ErrnoException) => {
    if (failure.code !== "EPIPE") errorCode = failure.code;
  });
  let stderr: Buffer = Buffer.alloc(0);
  let stderrTruncated = false;
  child.stderr.on("data", (chunk: Buffer) => {
    stderrTruncated ||= stderr.length + chunk.length > captureLimit;
    stderr = tail(stderr, chunk);
  });
  let stdout: Buffer = Buffer.alloc(0);
  if (!options.onLine) child.stdout.on("data", (chunk: Buffer) => { stdout = tail(stdout, chunk); });
  const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
  signal?.addEventListener("abort", abort, { once: true });
  try {
    if (options.onInput) {
      options.onInput({
        write: (line) => { if (!child.stdin.writableEnded) child.stdin.write(line + "\n"); },
        end: () => { child.stdin.end(); },
      });
    } else {
      child.stdin.end(options.input);
    }
    if (options.onLine) for await (const line of stdoutLines(child.stdout)) await options.onLine(line);
  } catch (error) {
    signalGroup("SIGKILL");
    throw error;
  } finally {
    await closed;
    signal?.removeEventListener("abort", abort);
    // A descendant can survive its leader and close its own pipes.
    if (escalation && !signalGroup(0)) clearTimeout(escalation);
    else if (options.onInput) await escalationDone;
  }
  const code = await closed;
  if (stderrTruncated) {
    const firstNewline = stderr.indexOf(10);
    // The clipped prefix may have contained the key for a sensitive value.
    stderr = stderr.subarray(firstNewline < 0 ? stderr.length : firstNewline + 1);
  }
  return { code, errorCode, stdout: stdout.toString("utf8"), stderr: stderr.toString("utf8"), aborted: signal?.aborted === true };
}
