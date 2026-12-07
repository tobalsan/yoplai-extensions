import type { ModelUsage } from "./runtime.js";

const count = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

/**
 * Builds the usage of one model call. `input` is the fresh (non-cached) prompt tokens.
 * Bad or negative numbers count as missing; without a derivable `input` there is no usage.
 */
export function modelUsage(tokens: { input: unknown; output: unknown; cacheRead?: unknown; cacheWrite?: unknown }): ModelUsage | undefined {
  const input = count(tokens.input);
  if (input === undefined) return undefined;
  const output = count(tokens.output) ?? 0;
  const cacheRead = count(tokens.cacheRead) ?? 0;
  const cacheWrite = count(tokens.cacheWrite) ?? 0;
  // A prompt of zero tokens (e.g. a synthetic reply) is no usable report.
  if (input + cacheRead + cacheWrite === 0) return undefined;
  return { input, output, cacheRead, cacheWrite, totalTokens: input + output + cacheRead + cacheWrite };
}
