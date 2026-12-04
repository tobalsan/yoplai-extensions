# Claude Code

Run a Yoplai agent in its workspace with the Claude Code CLI installed on the gateway machine. The CLI uses its own login, settings, tools, hooks, and `CLAUDE.md` files.

Catalog installation requires a gateway with extension runtime support that reports version `0.30.0-0` or later, including `0.30.0-dev`.

1. Install Claude Code 2.1.257 or later and run `claude auth login` on the gateway machine.
2. Install **Claude Code** from **Admin → Extensions** on the gateway.
3. Set `sdk: claude-code` in the agent's `agent.yaml`.

```yaml
id: field-notes
name: Field notes
sdk: claude-code
model:
  model: opus
reasoning: high
```

Omit `model` to use the CLI default. Supported effort values are `low`, `medium`, `high`, `xhigh`, and `max`. The available levels depend on your CLI and model. `off` and `minimal` leave the CLI default in effect.

Set `extensions.claude-code.path` in `yoplai.json` to specify an executable. The same setting in `agent.yaml` takes precedence for that agent. Without it, Yoplai searches the gateway's PATH, then the login shell's PATH. Use an absolute path on gateways that have neither.

```json
{
  "extensions": {
    "claude-code": { "path": "/opt/homebrew/bin/claude" }
  }
}
```

## Runs and permissions

- Use a single-user gateway on macOS or Linux. Claude Code runs directly on the host with full tool permissions in the agent workspace.
- Model routing, fallback models, codemode, tool deferral, managed skill selection, and web compaction are Pi features.
- Each chat retains its Claude session across gateway restarts. A new chat or Durable thread fork starts its own Claude session.
- The CLI inherits the gateway environment. Leave `ANTHROPIC_API_KEY` unset to use a signed-in Claude subscription.
