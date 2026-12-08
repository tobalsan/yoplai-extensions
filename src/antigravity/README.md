# Antigravity

Run a Yoplai agent in its workspace with Google's Antigravity CLI (`agy`) on the gateway machine.

1. Install Antigravity CLI 1.5.0 or later on the gateway machine and configure its sign-in. Run `agy acp --login` for Google sign-in. If the CLI uses an API key, set `GEMINI_API_KEY` in the gateway's environment. Yoplai also uses existing Gemini Enterprise and Gemini Enterprise Agent Platform sign-ins.
2. Install **Antigravity** from **Admin → Extensions** on a single-user gateway reporting `0.30.0-0` or later.
3. Enable Durable mode and set the agent's runtime in `agent.yaml`.

```yaml
id: field-notes
name: Field notes
sdk: antigravity
model:
  model: gemini-4-neon
reasoning: high
```

Omit `model` or use `model.model: default` for the CLI's default. Use a model ID offered by Antigravity without a reasoning suffix. Antigravity applies advertised reasoning levels. `max` uses `xhigh` when `max` is unavailable, and `off` leaves the CLI's reasoning setting alone.

Yoplai searches the gateway's PATH and then the login shell's PATH. Set **Binary path** on the Antigravity row in **Admin → Extensions** if you installed the CLI elsewhere. You can also set `extensions.antigravity.path` in `yoplai.json` or `agent.yaml`. A nonblank agent override takes precedence.

## Runs and permissions

Antigravity CLI 1.5.26 supports inline images on normal turns. The runtime sends the text prompt with attachment paths when Antigravity does not advertise ACP image support.

- Each Durable chat keeps its Antigravity session across gateway restarts. A new chat or thread fork starts a fresh session.
- Antigravity receives Yoplai's system prompt when the session starts. With the Yoplai tool bridge enabled, a resumed session may keep its original prompt after a configuration change. Start a new chat to apply the updated prompt.
- Antigravity runs tools directly on the gateway. Yoplai automatically allows ACP permission requests that offer an allow option and logs the tool title and choice.
- Antigravity can call Yoplai tools through the gateway's tool bridge. Yoplai shows the bridge's activity and file cards for `send_file` alongside native Antigravity tool activity.

## Quota rings

On a gateway with `modelQuota.enabled` and quota-hook support, the nav rail shows one ring per Antigravity model group (Gemini; Claude/GPT) with its 5-hour and weekly windows. Yoplai runs `agy -p /usage --output-format json` every few minutes with a private empty working directory and no browser sign-in, so a signed-out CLI never opens a page.

The ring needs `agy` 1.1.11 or later (older versions would send `/usage` to the model), a signed-in CLI and a gateway that supports the `quota()` runtime hook. Otherwise there is no ring. After failures Yoplai polls less often until `agy` works again.

## Troubleshooting

**Account → Local CLIs** shows whether Antigravity is installed, plus the version and resolved path. If a chat turn reports a sign-in failure, check the CLI's configured sign-in as described in step 1. For other ACP failures, check `~/.gemini/antigravity-cli/log/acp-*.log` on the gateway machine.

[Antigravity CLI ACP documentation](https://antigravity.google/docs/cli/acp/)
