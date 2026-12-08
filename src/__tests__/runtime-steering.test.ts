import { expect, test } from "vitest";
import antigravity from "../antigravity/index.js";
import claudeCode from "../claude-code/index.js";
import grok from "../grok/index.js";
import type { AgentRuntime } from "../local-cli/runtime.js";

const runtimes = [antigravity, claudeCode, grok].flatMap<AgentRuntime>((extension) => extension.getRuntimes());

test.each(runtimes)("$id keeps follow-ups queued", (runtime) => {
  expect(runtime.capabilities.steering).not.toBe(true);
  expect(runtime.steer).toBeUndefined();
});
