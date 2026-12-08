# Codex

Run a Yoplai agent in its workspace with the Codex CLI installed on the gateway machine. Verified with `codex-cli 0.174.0`. Catalog installation requires Yoplai `0.30.0-0` or later, including `0.30.0-dev`.

1. Install Codex CLI and run `codex login` on the gateway machine.
2. Install **Codex** from **Admin → Extensions**. The runtime becomes available to all eligible agents.
3. Turn on **Durable mode** in **Account settings**. Pick a Codex model from the model picker's **Device** tab.

You can also select Codex in `agent.yaml`.

```yaml
id: field-notes
name: Field notes
sdk: codex
model:
  model: gpt-6.2-sol
reasoning: high
```

Omit `model` or select **CLI default** to use the CLI's default model. Reasoning efforts are `low`, `medium`, `high`, `xhigh`, and `max`, subject to model support. `off` and `minimal` leave the CLI default in effect.

Yoplai searches the gateway's PATH, then the login shell's PATH. **Admin → Extensions** shows **Detected** with the resolved path. Set the optional **Binary path** for a CLI installed elsewhere. Clear it to restore auto-detection.

The same setting in `yoplai.json` looks like this.

```json
{
  "extensions": {
    "codex": { "path": "/opt/homebrew/bin/codex" }
  }
}
```

A nonblank override in `agent.yaml` takes precedence for that agent.

```yaml
extensions:
  codex:
    path: /opt/homebrew/bin/codex
```

## Runs and permissions

Codex CLI 0.174.0 accepts inline images on normal turns through the app server.

- Use a single-user gateway on macOS or Linux. Codex runs on the host with full access and automatic approvals. Model routing, fallback models, codemode, and tool deferral are Pi features.
- Codex uses its own login, configuration, instructions, and MCP servers. The CLI inherits the gateway environment. Leave `OPENAI_API_KEY` unset to use a signed-in ChatGPT subscription.
- A chat keeps its Codex thread across gateway restarts. A new session or Durable thread fork starts a fresh Codex thread. Codex 0.174.0 kept the initial developer instructions on resume in testing, so start a fresh thread to apply changes to those instructions.
- On gateways with the runtime MCP bridge, Codex can call Yoplai tools such as enabled extensions, `send_file`, and `skill_save`. Codex supplies its item ID as MCP `_meta.callId`, while the bridge reads `_meta["claudecode/toolUseId"]`. Yoplai tool activity and file cards require the gateway support from ALG-926, which emits events under the bridge's call ID.
