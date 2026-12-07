import { afterEach, expect, test, vi } from "vitest";
import { runCli } from "../process.js";

afterEach(() => vi.unstubAllEnvs());

test.each(["process.env", "binary.env"])("sets and deletes child environment entries from %s", async (source) => {
  const base = { YOPLAI_TEST_OVERRIDE: "original", YOPLAI_TEST_CLEAR: "inherited", YOPLAI_TEST_KEEP: "preserved" };
  const binary = { path: process.execPath, env: source === "binary.env" ? { ...base } : undefined };
  if (!binary.env) for (const [key, value] of Object.entries(base)) vi.stubEnv(key, value);
  const script = `console.log(JSON.stringify({
    added: process.env.YOPLAI_TEST_ADD,
    overridden: process.env.YOPLAI_TEST_OVERRIDE,
    kept: process.env.YOPLAI_TEST_KEEP,
    hasCleared: Object.hasOwn(process.env, "YOPLAI_TEST_CLEAR"),
  }));`;
  const result = await runCli(binary, ["-e", script], {
    env: { YOPLAI_TEST_ADD: "added", YOPLAI_TEST_OVERRIDE: "replacement", YOPLAI_TEST_CLEAR: undefined },
  });
  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({
    added: "added", overridden: "replacement", kept: "preserved", hasCleared: false,
  });
  expect(binary.env ?? process.env).toMatchObject(base);
});

test("splits child stdout on LF while preserving Unicode separators in JSON records", async () => {
  const script = [
    'process.stdout.write(JSON.stringify({ text: "A\\u2028B\\u2029C" }) + "\\r\\n");',
    'process.stdout.write(JSON.stringify({ text: "last record" }));',
  ].join("\n");
  const lines: string[] = [];
  const result = await runCli({ path: process.execPath }, ["-e", script], {
    onLine: (line) => { lines.push(line); },
  });
  expect(result.code).toBe(0);
  expect(lines).toEqual(['{"text":"A\u2028B\u2029C"}', '{"text":"last record"}']);
});

test("keeps stdin open for successive replies and ends it on request", async () => {
  const script = [
    'const lines = require("node:readline").createInterface({ input: process.stdin });',
    'lines.on("line", (line) => console.log(process.env.YOPLAI_TEST_PREFIX + ":" + process.env.YOPLAI_TEST_BINARY + ":" + line));',
  ].join("\n");
  const lines: string[] = [];
  let input: { write(line: string): void; end(): void };
  const result = await runCli({ path: process.execPath, env: { YOPLAI_TEST_BINARY: "base" } }, ["-e", script], {
    signal: AbortSignal.timeout(2000),
    env: { YOPLAI_TEST_PREFIX: "echo" },
    onInput(stdin) {
      input = stdin;
      stdin.write("first");
    },
    onLine(line) {
      lines.push(line);
      if (lines.length === 1) input.write("second");
      else input.end();
    },
  });
  expect(result.code).toBe(0);
  expect(lines).toEqual(["echo:base:first", "echo:base:second"]);
});
