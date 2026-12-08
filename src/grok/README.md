# Grok

Run a Yoplai agent in its workspace with Grok Build installed on the gateway machine.

1. Install Grok Build on the gateway machine with `curl -fsSL https://x.ai/cli/install.sh | bash`.
2. Run `grok login` on that machine or set `XAI_API_KEY` in the gateway process environment. A saved `grok login` takes precedence over `XAI_API_KEY`, as it does in the Grok CLI.
3. Install **Grok** from **Admin → Extensions** on a single-user gateway running Yoplai `0.30.0-0` or later. Enable Durable mode and set the agent's runtime in `agent.yaml`.

```yaml
id: field-notes
name: Field notes
sdk: grok
model:
  model: grok-4.6
reasoning: low
```

Omit `model` or set `model.model: default` to use Grok's default. Grok applies the reasoning level when the model advertises it.

Yoplai checks the gateway's PATH and then the login shell's PATH. Use **Binary path** on the Grok row in **Admin → Extensions** for a CLI installed elsewhere. You can also set `extensions.grok.path` in `yoplai.json` or `agent.yaml`. A nonblank agent override takes precedence.

## Permissions and sessions

Grok CLI 1.0.106 supports inline images on normal turns. The runtime sends the text prompt with attachment paths when Grok does not advertise ACP image support.

- Grok runs in full-auto mode with the gateway user's local permissions. It can execute commands and read or change files without asking. Use Grok with agents you trust to operate on that machine.
- A Durable chat reuses its Grok session across turns and gateway restarts.
- Grok can use Yoplai tools such as enabled extensions, `send_file`, and `skill_save` through the gateway's MCP bridge.
