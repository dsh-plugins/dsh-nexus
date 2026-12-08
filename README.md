# `@dsh-plugin/dsh-nexus`

English | [简体中文](./README.zh_CN.md)

A decentralized, flat **peer-mesh multi-agent orchestrator** for **DeepSeek Harness (DSH)**. Without a central master agent or external database, it natively drives **DeepSeek (`dsh-native`)**, **OpenAI Codex (`codex`)**, **Google Antigravity (`agy-acp`)**, and **Anthropic Claude Code (`claude-code`)** within a shared workspace, surfacing streaming reasoning, structured tool cards, fork lineage, and cross-peer approvals directly inside the native DSH UI.

---

## Screenshots & UI Walkthrough

Captured from a live **DSH Web UI** multi-agent session:

### 1. Global Entrypoint, Mesh Creation & Native Tool Cards
Open Nexus from the left navigation rail (**Nexus 网状协同**), the sidebar footer shortcut, or the **`Nexus · <alias>`** header pill inside any session. Creating `LiveE2EMesh` launches `lead`, which executes `nexus_list_peers`, `nexus_board(create_task)`, and `nexus_board(acquire_lock)` while the docked right-hand **Peers (`节点`)** tab updates its lock badge in real time.

![Nexus global entry and lead tool cards](./docs/img/01-nexus-panel-and-lead-turn.png)

### 2. File Write-Lease Guard & Cross-Peer Coordination (`nexus_send`)
When `worker` attempts to write to `locked.txt` while `lead` holds its lease, the write guard blocks the mutation (`Write · Error`), prompting `worker` to notify `lead` asynchronously via `nexus_send` to coordinate lock handoff.

![worker write lease block and nexus_send coordination](./docs/img/02-worker-lease-blocked-and-send.png)

### 3. `one-shot` Context Forking & Multi-Harness Peer List
Forking `scout` from `lead` with `lifecycle: "one-shot"` inherits closed-turn context, runs a focused single-turn verification, auto-reports back to `lead`, and archives as a nested grey peer—alongside lazy external peers such as `ext-codex` (`codex`).

![one-shot context fork and multi-harness peers list](./docs/img/03-fork-scout-and-peers-tab.png)

### 4. Interactive SVG Peer Topology (`Topology` / `拓扑`)
Displays active peers, purple dashed fork-lineage links, blue directional `nexus_send` message arrows, and orange dotted `Wait-For` dependency edges. Click any node circle to jump straight to that peer's native DSH conversation.

![Interactive SVG topology graph](./docs/img/04-topology-graph.png)

### 5. Shared Blackboard Tasks & Contract Notes (`Blackboard` / `黑板`)
Centralizes structured tasks (status badge, creator, assignee, description) and contract/audit notes posted across peers via `nexus_board`.

![Shared blackboard tasks view](./docs/img/05-blackboard-tasks.png)

### 6. In-Memory Write Leases & Manual Override (`File Locks` / `文件锁`)
Inspect active path-prefix write leases, owner aliases, and remaining TTL countdowns, with one-click **Force Unlock (`强制解锁`)** intervention for human operators.

![In-memory file write leases view](./docs/img/06-file-leases.png)

---

## Key Features

1. **Decentralized Flat Peer Mesh**
   Every peer sits at equal rank with no rigid supervisor hierarchy. Any peer can inspect the mesh, spawn new peers, fork context, message teammates, collaborate on the shared blackboard, or coordinate write leases.
2. **Native Execution Across Four Harnesses**
   Each runtime executes natively and translates events into standard DSH `SessionEvent` streams, providing live reasoning deltas, structured tool cards, persistent history replay, and `ctx.approval` / `ctx.userQuestions` UI integration.
3. **Native Subagents Disabled & Unified on `nexus_*`**
   Built-in fragmented subagent, fork, swarm, and workflow tools are disabled per runtime so every peer creation and context branch goes through `nexus_spawn_peer` and `nexus_fork_peer`.
4. **Native Same-Harness Forking & Safe Cross-Harness Seeding**
   `nexus_fork_peer` uses native runtime forking (`branchSession` / `thread/fork` / `session/fork` / `forkSession`) for same-harness calls—maximizing prefix cache reuse—while cross-harness forks safely truncate to the last closed `turn/end` (`completedTurnPrefix`), discard dangling tool calls, and seed a structured summary snapshot (`cross-harness-seed`).
5. **In-Memory Safety Primitives & Zero-DB Storage**
   - **Path-Prefix File Write Leases**: Protects concurrent shared-workspace edits via both in-process DSH tool guards and external PreToolUse Hook checks;
   - **Coalescing Message Bus (2s Quiet Window)**: Batches burst messages, supports `queue` / `steer` (mid-turn guidance) / `interrupt`, and wraps payloads in byte-length-delimited anti-injection envelopes;
   - **Wait-For DFS Deadlock Detection**: `nexus_wait` immediately detects circular waits and returns `DEADLOCK_DETECTED` with the full cycle;
   - **Atomic JSON Persistence**: Zero SQLite/database dependency—stores state and subprocess ledgers under `$DSH_HOME/data/dsh-nexus/` with automatic orphan-process reconciliation on restart.

---

## Supported Harnesses & Built-in Presets

`dsh-nexus` automatically registers 4 isolated agent presets with native subagents disabled:

| Harness ID | Built-in Preset ID | Native Runtime Driver | Context Forking | Subagent Blocking Strategy | Prerequisites |
| --- | --- | --- | --- | --- | --- |
| `dsh-native` | `nexus-dsh` | DSH native `ReactLoopAgent` | Supported (seeded history replay via `isSeeded` + `inheritedEventCount`) | Denies native `agent`, `subagent_*`, `workflow`, `ralph`, etc. | Configured model provider in DSH |
| `codex` | `nexus-codex` | `codex app-server --stdio` (JSON-RPC v2) | Supported (`thread/fork`) | Blocks `spawn_agent` and injects Caller-Scoped Loopback MCP | User-installed `codex` CLI on `PATH` (or set `codexBin`; never auto-downloaded) |
| `agy-acp` | `nexus-agy` | `agy acp` (ACP JSON-RPC stdio) | Supported (`session/fork`) | Dual interception via Hook + ACP permission handler | User-installed `agy` CLI on `PATH` (or set `agyBin` / `agyEnvJson`) |
| `claude-code` | `nexus-claude` | User-installed `claude` CLI (`stream-json` stdio) | Supported (`--resume` + `--fork-session`) | `--disallowedTools` (`Task`/`Agent`) + `can_use_tool` lease/approval bridge | User-installed `claude` CLI on `PATH` (or set `claudeBin`; never auto-downloaded) |

> **Local CLI Reuse Policy**: `dsh-nexus` does **not** bundle or download `codex`, `claude`, or `agy` CLIs. It probes your local environment (`PATH` or configured `*Bin` override) and automatically disables missing CLI options in the UI and rejects unavailable harnesses on the server.

---

## Requirements & Installation

### Requirements
- **Node.js**: `>= 24.9.0`
- **DeepSeek Harness (DSH)**: `>= 0.2.2-rc.1 < 0.3.0 || >= 0.2.3-alpha.0 < 0.3.0` (verified on `0.2.2-rc.5` and `0.2.3-alpha.4`)
- **Required Companion Plugin**: `@dsh-plugin/dsh-loader` (`^2.0.0-0`)

### Install

```bash
# 1. Install the runtime compatibility shim (required dependency)
dsh plugin add @dsh-plugin/dsh-loader@next

# 2. Install @dsh-plugin/dsh-nexus
dsh plugin add @dsh-plugin/dsh-nexus@next
```

> [!TIP]
> When targeting a specific DSH profile (such as `web`), pass `--profile web`:
> `dsh plugin --profile web add @dsh-plugin/dsh-loader@next`
> `dsh plugin --profile web add @dsh-plugin/dsh-nexus@next`

Start DSH (for example, `dsh --profile web`) and all 4 `nexus-*` presets and Web UI extensions activate automatically.

---

## Quick Start (Web UI Guide)

### 1. Open the Nexus Panel
- **Global Panel (Zero-Session Friendly)**: Click **Nexus 网状协同** in the left navigation sidebar or sidebar footer to open the full Nexus workspace even before opening a session.
- **Docked Session Panel**: Inside any active conversation, click **`Nexus · <alias>`** (or `Nexus 协同`) in the session header to dock the Nexus panel beside the live chat.

### 2. Create a Mesh & Initial Peer
Click **新建** (`New Nexus`) in the Nexus toolbar and configure:
- **Nexus 名称**: Descriptive mesh name (e.g., `RepoRefactorMesh`);
- **共享工作区根目录 (`cwd`)**: Shared repository directory visible to all peers in the mesh (defaults to current working directory if blank);
- **Initial Peer**: Set an `alias` (e.g., `lead`), choose a harness (`dsh-native` / `codex` / `agy-acp` / `claude-code`), define `role`, optionally pick `model`, and provide an initial prompt. Submitting creates the mesh and opens the initial peer's conversation.

### 3. Spawn Additional Peers & Fork Context
- **Add Peer (`+ 节点`)**: Bring in any new zero-context peer. Leaving the initial prompt blank registers external harnesses (`codex`, `agy-acp`, `claude-code`) lazily—no subprocess spawns until you open its chat or send a message;
- **Fork Context (`分叉`)**: Select a source peer and choose a lifecycle mode:
  - `peer`: Long-lived collaborator participating in ongoing turns and messaging;
  - `one-shot`: Single-turn investigation/verification branch that automatically reports its final output back to the source peer and closes/archives itself.

### 4. Inspect, Jump & Intervene
- Switch across the **Peers (`节点`)**, **Topology (`拓扑`)**, **Blackboard (`黑板`)**, and **File Locks (`文件锁`)** tabs at any time;
- Click any peer row or SVG topology circle to open that peer's native DSH conversation;
- Respond to background peer approvals directly from the global approval banner above the message composer, abort active turns, close peers, or **Force Unlock** held file leases manually.

---

## Unified `nexus_*` Tool Reference

All 8 tools are available identically to `dsh-native` (in-process injection) and external harnesses (via the per-caller token-scoped Loopback MCP server):

| Tool | Purpose | Key Parameters |
| --- | --- | --- |
| `nexus_list_peers` | List all peers in the current mesh with status, fork lineage, and held file locks | `includeClosed?: boolean` (default `false`) |
| `nexus_spawn_peer` | Spawn a fresh zero-context peer on any supported harness and send its first prompt | `alias`\*, `harness`\* (`dsh-native`/`codex`/`agy-acp`/`claude-code`), `role`\*, `prompt`\*, `model?`, `reasoningEffort?` |
| `nexus_fork_peer` | Fork from a peer's last closed `turn/end` (native same-harness fork or snapshot seed cross-harness) | `alias`\*, `prompt`\*, `fromPeer?` (defaults to caller), `harness?`, `model?`, `role?`, `lifecycle?` (`peer` \| `one-shot`) |
| `nexus_send` | Deliver length-delimited messages to an alias, peerId, array, or `"@all"` | `to`\*, `message`\*, `mode?` (`queue` \| `steer` \| `interrupt`), `idempotencyKey?` |
| `nexus_wait` | Block until target peers become idle or reply; detects Wait-For cycles immediately (`DEADLOCK_DETECTED`) | `peers`\* (`string[]`), `condition?` (`idle` \| `reply` \| `any_change`), `timeoutSec?` (`1..300`) |
| `nexus_read_peer` | Incrementally read progress, modified files, or full transcripts from another peer | `peerId`\*, `cursor?`, `detail?` (`summary` \| `full`), `maxTokens?` (`100..20000`) |
| `nexus_board` | Manage blackboard tasks, notes, and path-prefix write leases (`LEASE_CONFLICT` on collision) | `action`\* (`list` \| `create_task` \| `claim_task` \| `update_task` \| `post_note` \| `acquire_lock` \| `release_lock` \| `renew_lock`), `title?`, `description?`, `taskId?`, `status?` (`open`/`claimed`/`in_review`/`done`/`blocked`), `topic?`, `content?`, `path?`, `ttlSec?`, `reason?` |
| `nexus_control_peer` | Cancel an in-progress turn or close/archive a peer when allowed by policy | `peerId`\*, `action`\* (`cancel` \| `close`), `reason?` |

> \* Required parameters.

---

## Configuration Reference

All settings are registered in DSH Settings under **Nexus 多智能体协同网** (`@dsh-plugin/dsh-nexus`):

| Key | Type | Default | Constraints / Options | Description |
| --- | --- | --- | --- | --- |
| `maxPeers` | `number` | `8` | `2..32` | Maximum number of peers allowed in a single Nexus mesh |
| `defaultLeaseTtlSec` | `number` | `600` | `30..3600` | Default TTL in seconds for file/directory write leases |
| `quietWindowMs` | `number` | `2000` | `0..10000` | Quiet window in ms for coalescing rapid `nexus_send` bursts |
| `maxCollectingMs` | `number` | `10000` | `500..30000` | Maximum collection window in ms before flushing batched messages |
| `canClosePeersPolicy` | `select` | `'human-only'` | `'human-only'` \| `'any-peer'` | Whether only human UI actions or any peer may close peers |
| `codexBin` | `text` | `''` | Executable path | Optional override path for the user-installed `codex` CLI (empty = resolve from `PATH`) |
| `claudeBin` | `text` | `''` | Executable path | Optional override path for the user-installed `claude` CLI (empty = resolve from `PATH`) |
| `agyBin` | `text` | `''` | Executable path | Optional override path for the user-installed `agy` binary (empty = resolve from `PATH`) |
| `agyEnvJson` | `textarea` | `''` | JSON string | Extra environment variables JSON injected into `agy acp` subprocesses |
| `claudePermissionMode` | `select` | `'default'` | `'default'` \| `'acceptEdits'` \| `'dontAsk'` \| `'bypassPermissions'` | Permission mode forwarded to `claude` CLI (`stream-json`) sessions |

---

## Security & Local Storage

- **Two-Layer Write-Lease Protection**: When 2 or more active peers exist in a mesh, DSH write tools (`write`, `edit`, `write_file`, `edit_file`, `str_replace_editor`, `apply_patch`, `create_file`) pass through the host write-lease gate, while external harnesses enforce leases via PreToolUse hooks and `/internal/lease-check` verification.
- **Anti-Injection Envelopes & Same-Origin Auth**: Inter-peer deliveries use `<nexus-message ... length="N">` byte-length framing to prevent body tag spoofing. The Loopback MCP gateway mints per-peer random in-memory bearer tokens, and browser routes (`/_dsh/dsh-nexus/*`) require host `connection` owner authentication plus same-origin header validation.
- **Crash-Safe Storage**: Metadata, blackboard state, and process ledgers are written atomically as JSON under `$DSH_HOME/data/dsh-nexus/`. On host restart, orphan child processes are reconciled from the PID ledger and unfinished `running` / `waiting_approval` peers recover cleanly to `idle`.

---

## Development & Architecture

```bash
# Install dependencies
pnpm install

# Run host + client typechecks, full test suite, and build
pnpm check
```

For an overview of internal modules (`src/protocol/`, `src/core/`, `src/harness/`, `src/mcp/`, `src/host/`, `src/client/`), see [docs/architecture.md](./docs/architecture.md).

## License

[MIT](./LICENSE)
