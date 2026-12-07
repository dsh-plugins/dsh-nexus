# `@dsh-plugin/dsh-nexus`

Decentralized flat peer-mesh multi-agent orchestrator for DeepSeek Harness (DSH).

- **Native Harness Execution**: Drives DeepSeek (`dsh-native`), OpenAI Codex (`codex app-server --stdio`), Google Antigravity (`agy acp`), and Anthropic Claude Code (`@anthropic-ai/claude-agent-sdk`) with their native runtimes.
- **Native Subagents Disabled**: Blocks each runtime's built-in subagent/fork/swarm/workflow tools and routes peer spawning, context forking (`nexus_fork_peer`), messaging, blackboard tasks, and path-prefix write leases through the unified `nexus_*` bus.
- **Native DSH Conversation UI**: Translates heterogeneous runtime streams into standard DSH `SessionEvent` logs and bridges approvals/questions directly into the native DSH UI without external databases.

See [README.zh_CN.md](./README.zh_CN.md) for the Chinese documentation and [docs/architecture.md](./docs/architecture.md) for the full architecture specification.

## Installation

```bash
dsh plugin add @dsh-plugin/dsh-loader@next
dsh plugin add @dsh-plugin/dsh-nexus@next
```

## Development

```bash
pnpm install
pnpm check
```
