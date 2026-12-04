import { execFile } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, resolve } from "node:path";
import { promisify } from "node:util";
import type { CliBinary } from "./process.js";

const exec = promisify(execFile);
const pathStart = "__YOPLAI_PATH_START__";
const pathEnd = "__YOPLAI_PATH_END__";
let shellPath: Promise<string | undefined> | undefined;

export function isExecutable(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function configuredBinary(path: string): string | undefined {
  if (!path) return undefined;
  const absolute = resolve(path);
  return isExecutable(absolute) ? absolute : undefined;
}

function searchPath(command: string, path: string | undefined) {
  return path?.split(delimiter).map((dir) => resolve(dir, command)).find(isExecutable);
}

async function loginShellPath() {
  if (!process.env.SHELL) return undefined;
  try {
    const { stdout } = await exec(process.env.SHELL, [
      "-ilc", `printf '\\n${pathStart}%s${pathEnd}\\n' "$PATH"`,
    ], { timeout: 5000, killSignal: "SIGKILL", maxBuffer: 128 * 1024 });
    const start = stdout.lastIndexOf(pathStart);
    const end = stdout.indexOf(pathEnd, start + pathStart.length);
    if (start >= 0 && end >= 0) return stdout.slice(start + pathStart.length, end);
  } catch {
    // Login shell is optional. Its startup output may include private data.
  }
  return undefined;
}

export async function findBinary(command: string, configured?: string): Promise<CliBinary | undefined> {
  if (configured !== undefined) {
    const path = configuredBinary(configured);
    return path ? { path } : undefined;
  }
  const processPath = process.env.PATH;
  const path = searchPath(command, processPath);
  if (path) return { path };
  shellPath ??= loginShellPath();
  const discovered = await shellPath;
  const loginBinary = searchPath(command, discovered);
  if (loginBinary) {
    const PATH = [discovered, processPath].filter(Boolean).join(delimiter);
    return { path: loginBinary, env: { ...process.env, PATH } };
  }
  return undefined;
}
