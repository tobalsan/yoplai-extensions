import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, vi } from "vitest";

export async function reportBackFixture(dir: string) {
  const turnEnv = {
    YOPLAI_CONVERSATION_AGENT_ID: "agent-1",
    YOPLAI_CONVERSATION_OWNER_ID: "owner-1",
    YOPLAI_CONVERSATION_REF: "conversation-1",
  };
  const probeEnv = { YOPLAI_TEST_INHERITED: "inherited" };
  for (const key of Object.keys(turnEnv)) vi.stubEnv(key, undefined);
  vi.stubEnv("YOPLAI_TEST_INHERITED", probeEnv.YOPLAI_TEST_INHERITED);

  const envKeys = [...Object.keys(turnEnv), ...Object.keys(probeEnv)];
  const snapshot = `JSON.stringify(Object.fromEntries(${JSON.stringify(envKeys)}
    .filter((key) => process.env[key] !== undefined).map((key) => [key, process.env[key]])))`;
  const path = join(dir, "yoplai");
  const args = ["subagents", "start", "--report-back"];
  const turnFile = join(dir, "report-back-env.json");
  const probeFile = join(dir, "probe-env.json");
  // Only the nested fixture inspects turn env. It never routes to a gateway.
  await writeFile(path, `#!/usr/bin/env node
if (JSON.stringify(process.argv.slice(2)) !== ${JSON.stringify(JSON.stringify(args))}) process.exit(1);
require("node:fs").writeFileSync(${JSON.stringify(turnFile)}, ${snapshot});
`, { mode: 0o755 });

  return {
    env: { ...turnEnv, YOPLAI_TEST_INHERITED: undefined },
    envKeys,
    probeEnv,
    command: { path, args },
    invoke: `require("node:child_process").execFileSync(${JSON.stringify(path)}, ${JSON.stringify(args)});`,
    recordProbe: `fs.writeFileSync(${JSON.stringify(probeFile)}, ${snapshot});`,
    async expectNestedEnv() {
      expect(JSON.parse(await readFile(turnFile, "utf8"))).toStrictEqual(turnEnv);
    },
    async expectProbeEnv() {
      expect(JSON.parse(await readFile(probeFile, "utf8"))).toStrictEqual(probeEnv);
    },
  };
}
