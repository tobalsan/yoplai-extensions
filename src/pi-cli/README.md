# Pi CLI

Run a Yoplai agent in its workspace with the Pi CLI installed on the gateway machine. Pi owns your login and refreshes OAuth credentials itself. Pi also loads its own settings, extensions, skills, MCP servers, and context files, with project-local resources governed by Pi's project trust policy.

1. Install Pi on the gateway machine and sign in with `pi auth login <provider>`. The runtime was verified with Pi 1.8.0.
2. Install **Pi CLI** from **Admin → Extensions** on a gateway reporting `0.30.0-0` or later, including `0.30.0-dev`.
3. Set `sdk: pi-cli` in the agent's `agent.yaml`.

```yaml
id: field-notes
name: Field notes
sdk: pi-cli
model:
  provider: openai
  model: gpt-4o-mini
reasoning: low
```

Set `model.model` to `default` to use Pi's configured default. A provider is optional for model IDs Pi can resolve on its own. Pi accepts `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max`, and clamps the level to the model's capabilities.

Set `extensions.pi-cli.path` in `yoplai.json` to select an executable. The same setting in `agent.yaml` takes precedence for that agent. Without a configured path, Yoplai searches the gateway PATH, then the login-shell PATH.

```json
{
  "extensions": {
    "pi-cli": { "path": "/opt/homebrew/bin/pi" }
  }
}
```

## Runs and permissions

Pi CLI 1.8.0 accepts inline images on normal turns through RPC. Use a model with image support.

- Use a single-user gateway on macOS or Linux. Pi runs directly on the host with full tool permissions in the agent's workspace and inherits the gateway environment.
- Runs use Pi's `--mode rpc` and resume the same Pi session across gateway restarts. Pi stores sessions per workspace and shows them in `pi --resume`.
- Mid-turn steering requires a Pi version with RPC steering support. Pi 1.8.0 supports text and image steers.
- The runtime cancels interactive dialogs once Pi is reading RPC input. A dialog opened by a `session_start` extension handler can still block startup.
- Model routing and fallback models, codemode, managed skill selection, and web compaction require the built-in Pi SDK runtime.
- `listModels()` reports Pi's available model IDs as `<provider>/<model>`, labeled `<provider> / <model>` because several providers can serve the same model. A model chosen in the model picker is saved with `provider: pi-cli` and Pi's full `<provider>/<model>` ID.
