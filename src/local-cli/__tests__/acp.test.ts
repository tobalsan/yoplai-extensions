import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { AcpError, startAcp } from "../acp.js";

test("passes child arguments and preserves JSON-RPC error data", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "yoplai-acp-test-"));
  const path = join(cwd, "agent");
  await writeFile(path, `#!/usr/bin/env node
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  const payload = method === "initialize"
    ? { result: { argv: process.argv.slice(2) } }
    : { error: { code: -32603, message: "Path not found.", data: { code: "FS_NOT_FOUND" } } };
  console.log(JSON.stringify({ jsonrpc: "2.0", id, ...payload }));
});
`, { mode: 0o755 });
  const options = { cwd, args: ["--example", "stdio"] };
  const acp = startAcp({ path }, options);
  try {
    expect(await acp.initialize()).toEqual({ argv: ["--example", "stdio"] });
    const resume = acp.request("session/resume", { sessionId: "missing" });
    await expect(resume).rejects.toBeInstanceOf(AcpError);
    await expect(resume).rejects.toMatchObject({ code: -32603, message: "Path not found.", data: { code: "FS_NOT_FOUND" } });
  } finally {
    await acp.close();
    await rm(cwd, { recursive: true, force: true });
  }
});
