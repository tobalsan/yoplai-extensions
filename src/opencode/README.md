# OpenCode

Run a Yoplai agent in its workspace with OpenCode installed on the gateway machine. OpenCode uses its own settings, providers, and sign-ins. Free OpenCode models need no API key or sign-in.

1. Install OpenCode on the gateway machine. This extension was verified with OpenCode 2.4.5.
2. Install **OpenCode** from **Admin → Extensions** on a single-user gateway reporting `0.30.0-0` or later.
3. Enable Durable mode and set the agent's runtime in `agent.yaml`.

```yaml
id: field-notes
name: Field notes
sdk: opencode
model:
  model: opencode/deepseek-v4.1-flash-free
reasoning: high
```

Omit `model` or set `model.model: default` to use OpenCode's default. Use the full `provider/model` ID for an explicit choice. OpenCode applies `reasoning` when the selected model advertises that level. For models that require an account, run `opencode auth login` on the gateway machine.

Yoplai searches the gateway's PATH and then the login shell's PATH. Set **Binary path** on the OpenCode row in **Admin → Extensions** for a CLI installed elsewhere. You can also set `extensions.opencode.path` in `yoplai.json` or `agent.yaml`. A nonblank agent override takes precedence.

```json
{
  "extensions": {
    "opencode": { "path": "/opt/homebrew/bin/opencode" }
  }
}
```

## Runs and permissions

OpenCode 2.4.5 supports inline images on normal turns. The runtime sends the text prompt with attachment paths when OpenCode does not advertise ACP image support.

- OpenCode runs directly on the gateway machine with full local tool permissions. Yoplai allows permission requests automatically and logs the tool title and choice.
- Each chat keeps its OpenCode session across gateway restarts. A new chat or Durable thread fork starts a fresh OpenCode session.
- OpenCode can call Yoplai tools such as enabled extensions, `send_file`, `skill_save`, and project tools through the gateway's runtime MCP bridge. Gateways with bridge-owned tool events show those calls by name and render files sent with `send_file`.
