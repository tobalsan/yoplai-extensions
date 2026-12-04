import { expect, test } from "vitest";
import { runCli } from "../process.js";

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
