# `@dsh-plugin/dsh-nexus`

English | [简体中文](./README.zh_CN.md)

Register locally installed **OpenAI Codex CLI (`codex`)**, **Anthropic Claude Code CLI (`claude`)**, and **Google Antigravity CLI (`agy`)** as first-class **DeepSeek Harness (DSH)** `LlmAdapter` model providers.

Once enabled, their live-discovered models and reasoning effort levels appear directly inside DSH's native bottom-right **Model Selector**. **Codex CLI** and **Claude Code CLI** continue to run through `BridgeToolServer` across DSH modes, while **Antigravity CLI (`agy-cli`)** drives its own native `agy acp` execution loop with DSH acting as the streaming UI and verbatim `session/request_permission` approval frontend.

---

## Highlights

- **Antigravity Native ACP Loop & Verbatim Permission Forwarding**
  `agy acp` runs directly in the session's real working directory with no `BridgeToolServer` or `PreToolUse` tool-blocking hook. DSH intercepts `agent/pre-step` when `agy-cli` is selected, streams `agent_thought_chunk`, `agent_message_chunk`, `tool_call`, `tool_call_update`, `plan`, and `usage_update` updates into the chat UI, and forwards every `session/request_permission` request and its original `options` verbatim to the user in the composer.
- **Native DSH Provider Architecture (`ctx.llm.registerAdapter`)**
  Exposes `codex-cli` (**Codex CLI**), `claude-cli` (**Claude Code CLI**), and `agy-cli` (**Antigravity CLI**) alongside native DSH providers.
- **Live Model & Reasoning Effort Discovery**
  Queries real models and supported reasoning/thinking levels directly from each CLI's native protocol (`codex app-server --stdio`, `claude stream-json`, `agy acp`) without manual model ID typing.
- **Standard & PTC Mode Compatibility for Codex / Claude (`BridgeToolServer`)**
  For `codex-cli` and `claude-cli`, CLI built-in tools are locked out and DSH's active tool schemas (such as `read`, `write`, `bash`, `run_code`) are bridged per turn over an ephemeral, bearer-token-authenticated loopback MCP server.
- **Zero `dsh-loader` Dependency**
  Standalone native Cordis bundle with Settings UI built directly using `@dsh-plugin/dsh-ui-components`.
- **Strictly Reuses User-Installed CLIs**
  Never bundles or auto-downloads external CLIs. Missing or disabled CLIs are cleanly excluded from DSH's model selector.

---

## Supported Providers

| Provider ID | Display Name | Underlying CLI & Protocol | Availability Policy |
| --- | --- | --- | --- |
| `codex-cli` | Codex CLI | `codex app-server --stdio` (JSON-RPC v2) | Local `codex` on `PATH` or configured `binPath` |
| `claude-cli` | Claude Code CLI | `claude -p --input-format stream-json --output-format stream-json` | Local `claude` on `PATH` or configured `binPath` |
| `agy-cli` | Antigravity CLI | `agy acp` (ACP JSON-RPC stdio) | Local `agy` on `PATH` or configured `binPath` + optional `envJson` |

---

## Configuration

Open **Settings -> CLI Providers** (or open `@dsh-plugin/dsh-nexus` on the **Plugins** page) to:
- Toggle any CLI provider on/off (updates DSH's model selector live without restarting)
- Set explicit executable paths when CLIs are installed outside `PATH`
- Supply optional extra environment variables (`envJson`) for Antigravity
- Inspect live-discovered models and supported reasoning levels
- Run an inline connectivity smoke test against any discovered model

Configuration persists atomically at `$DSH_HOME/dsh-nexus-providers.json` (defaulting to `~/.dsh/dsh-nexus-providers.json`).

---

## Development

```bash
pnpm install
pnpm check
npm pack --dry-run
```
