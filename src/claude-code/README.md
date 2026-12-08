# Claude Code

Run a Yoplai agent in its workspace with the Claude Code CLI installed on the gateway machine. The CLI uses its own login, settings, tools, hooks, and `CLAUDE.md` files.

Catalog installation requires a gateway with extension runtime support that reports version `0.30.0-0` or later, including `0.30.0-dev`.

1. Install Claude Code 2.1.257 or later and run `claude auth login` on the gateway machine.
2. Install **Claude Code** from **Admin → Extensions** on the gateway.
3. Pick a Claude Code CLI model from the model picker's **Device** tab.

Installing the extension makes its runtime available to all agents on supported gateways. You can also select it in `agent.yaml`:

```yaml
id: field-notes
name: Field notes
sdk: claude-code
model:
  model: opus
reasoning: high
```

The model picker asks the installed CLI for its models and falls back to a fixed list if it cannot.

Omit `model` to use the CLI default. Supported effort values are `low`, `medium`, `high`, `xhigh`, and `max`. The available levels depend on your CLI and model. `off` and `minimal` leave the CLI default in effect.

Yoplai searches the gateway's PATH, then the login shell's PATH. For a CLI installed elsewhere, open the Claude Code row in **Admin → Extensions** and set the optional **Binary path** to its absolute path. Clear the override to restore detection.

You can also set `extensions.claude-code.path` in `yoplai.json`. A nonblank path in `agent.yaml` takes precedence for that agent.

```json
{
  "extensions": {
    "claude-code": { "path": "/opt/homebrew/bin/claude" }
  }
}
```

## Runs and permissions

Claude Code 2.1.337 accepts inline images on normal turns through streaming JSON input, including on resumed sessions.

- Use a single-user gateway on macOS or Linux. Claude Code runs directly on the host with full tool permissions in the agent workspace.
- Model routing, fallback models, codemode, tool deferral, managed skill selection, and web compaction are Pi features.
- Each chat retains its Claude session across gateway restarts. A new chat or Durable thread fork starts its own Claude session.
- The CLI inherits the gateway environment. Leave `ANTHROPIC_API_KEY` unset to use a signed-in Claude subscription.
- On gateways with the runtime MCP bridge, Claude Code can call Yoplai tools such as enabled extensions, `send_file`, and `skill_save`, plus project tools in project chats. Your configured Claude Code MCP servers stay available.
- Legacy web chat can show files sent with `send_file` when the CLI supplies the tool-use ID. Claude Code 2.1.336 was verified. Durable chats register sent files and show tool activity.
