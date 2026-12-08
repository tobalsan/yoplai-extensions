#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");
const { join } = require("node:path");
const scenario = JSON.parse(fs.readFileSync(join(__dirname, "scenario.json"), "utf8"));
const log = (entry) => fs.appendFileSync(join(__dirname, "calls.jsonl"), JSON.stringify(entry) + "\n");
log({ pid: process.pid, argv: process.argv.slice(2), cwd: process.cwd(), hasToken: !!process.env.YOPLAI_MCP_TOKEN });
const send = (packet) => console.log(JSON.stringify(packet));
const notify = (method, params) => send({ method, params });
const result = (id, value) => send({ id, result: value });
let approvalTimer;
let approvalReplies = 0;
if (process.argv[2] === "--version") {
  console.log("codex-cli 0.174.0");
  return;
}
if (process.argv[2] === "login") {
  switch (scenario.loginStatus) {
    case "signed-out":
      console.error("Not logged in");
      process.exitCode = 1;
      break;
    case "probe-error":
      console.error("Credential service unavailable");
      process.exitCode = 1;
      break;
    case "probe-hangs":
      setInterval(() => {}, 1000);
      break;
    default:
      console.error("Logged in using ChatGPT");
  }
  return;
}
const lines = readline.createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const request = JSON.parse(line);
  log(request);
  const { method, id } = request;
  if (scenario.approvals && !method && ++approvalReplies === 3) {
    clearTimeout(approvalTimer);
    notify("turn/completed", { threadId: "thread-fixture", turn: { id: "turn-fixture", status: "completed" } });
  }
  switch (method) {
    case "initialize":
      result(id, {});
      break;
    case "model/list":
      if (scenario.envKeys) log({ method: "probe-env", env: Object.fromEntries(
        scenario.envKeys.filter((key) => process.env[key] !== undefined).map((key) => [key, process.env[key]]),
      ) });
      if (scenario.models === "hangs") break;
      if (scenario.models === "failed") {
        send({ id, error: { code: -32603, message: "Model list unavailable" } });
        break;
      }
      if (request.params.cursor === "next-page") {
        result(id, { data: [{ id: "two", model: "invented-two", displayName: "Invented Two", hidden: false }], nextCursor: null });
      } else {
        result(id, { data: [
          { id: "one", model: "invented-one", displayName: "Invented One", hidden: false },
          { id: "hidden", model: "hidden", displayName: "Hidden Model", hidden: true },
        ], nextCursor: "next-page" });
      }
      break;
    case "account/read":
      result(id, { account: scenario.signedOut ? null : { type: "chatgpt" }, requiresOpenaiAuth: true });
      break;
    case "thread/start":
    case "thread/resume":
      if (scenario.missingRollout && method === "thread/resume") {
        send({ id, error: { code: -32600, message: "no rollout found for thread id missing-thread" } });
        break;
      }
      result(id, { thread: { id: "thread-fixture" }, model: "invented-model" });
      break;
    case "turn/start":
      if (scenario.reportBack) {
        require("node:child_process").execFileSync(scenario.reportBack.path, scenario.reportBack.args);
      }
      if (scenario.childIgnoresTerm) {
        const { spawn } = require("node:child_process");
        const child = spawn(process.execPath, ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'], { stdio: "ignore" });
        child.unref();
      }
      result(id, { turn: { id: "turn-fixture" } });
      if (scenario.approvals) {
        send({ id: 4, method: "item/commandExecution/requestApproval", params: { command: "invented sensitive command" } });
        send({ id: "edit", method: "item/fileChange/requestApproval", params: { file: "invented sensitive file" } });
        send({ id: "elicitation", method: "item/tool/requestUserInput", params: { question: "invented sensitive question" } });
        approvalTimer = setTimeout(() => notify("turn/completed", { threadId: "thread-fixture", turn: { id: "turn-fixture", status: "completed" } }), 700);
        break;
      }
      for (const packet of scenario.events ?? []) send(packet);
      if (scenario.failure === "exit-mid-turn") {
        process.stderr.write("Unexpected app-server shutdown\n", () => process.exit(1));
        break;
      }
      if (scenario.failure) {
        if (scenario.failure === "stderr-tail") {
          for (let index = 1; index <= 5; index++) console.error("diagnostic " + index);
          console.error("last diagnostic: " + process.env.YOPLAI_MCP_TOKEN);
        }
        notify("turn/completed", { threadId: "thread-fixture", turn: { id: "turn-fixture", status: "failed", error: scenario.failure === "turn-failed" ? { message: "Model is unavailable" } : null } });
        break;
      }
      if (scenario.waitForInterrupt) break;
      if (scenario.steer) {
        approvalTimer = setTimeout(() => notify("turn/completed", { threadId: "thread-fixture", turn: { id: "turn-fixture", status: "completed" } }), 350);
        break;
      }
      notify("turn/completed", { threadId: "thread-fixture", turn: { id: "turn-fixture", status: "completed" } });
      break;
    case "turn/steer": {
      clearTimeout(approvalTimer);
      if (scenario.steer === "exit") {
        process.exit(1);
      }
      if (scenario.steer === "error") {
        send({ id, error: { code: -32600, message: "no active turn to steer" } });
        notify("turn/completed", { threadId: "thread-fixture", turn: { id: "turn-fixture", status: "completed" } });
        break;
      }
      result(id, { turnId: "turn-fixture" });
      const item = { id: "user-fixture", type: "userMessage", content: request.params.input };
      const turn = { threadId: "thread-fixture", turnId: "turn-fixture" };
      notify("item/started", { ...turn, item });
      notify("item/completed", { ...turn, item });
      notify("item/agentMessage/delta", { ...turn, itemId: "answer", delta: "Updated answer." });
      notify("item/completed", { ...turn, item: { id: "answer", type: "agentMessage", text: "Updated answer." } });
      notify("turn/completed", { threadId: "thread-fixture", turn: { id: "turn-fixture", status: "completed" } });
      break;
    }
    case "turn/interrupt":
      if (scenario.ignoreInterrupt) break;
      result(id, {});
      notify("turn/completed", { threadId: "thread-fixture", turn: { id: "turn-fixture", status: "interrupted" } });
      break;
  }
});
