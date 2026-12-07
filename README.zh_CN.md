# `@dsh-plugin/dsh-nexus`

面向 DeepSeek Harness（DSH）的去中心化**平级网状多 Agent 编排器**。

## 核心能力

1. **原生对话过程可视化**：将异构运行时事件流实时翻译为 DSH 原生 `SessionEvent` 并桥接 `ctx.approval` / `ctx.userQuestions`，直接在 DSH Web UI 中呈现流式思考、工具调用卡片、权限审批与完整历史回放。
2. **原生 Harness 驱动**：
   - `dsh-native`：复用 DSH 原生 `ReactLoopAgent` 与独立无 subagent 预设 `nexus-dsh`。
   - `codex`：驱动 `codex app-server --stdio`（JSON-RPC v2 + `thread/fork` + `turn/steer`）。
   - `agy-acp`：驱动 `agy acp`（ACP JSON-RPC stdio + `session/fork` + PreToolUse Hook/权限双拦截）。
   - `claude-code`：驱动 `@anthropic-ai/claude-agent-sdk`（`disallowedTools` + `canUseTool` + `forkSession` + `alwaysLoad` MCP）。
3. **全量禁用原生 Subagent，统一平级调度与分叉**：禁止各家自带 subagent / spawn / fork / swarm / workflow 工具，统一收口到 `nexus_list_peers`、`nexus_spawn_peer`、`nexus_fork_peer`、`nexus_send`、`nexus_wait`、`nexus_read_peer`、`nexus_board`、`nexus_control_peer`。
4. **纯内存锁/总线 + 零数据库轻量存储**：共享目录采用纯内存路径前缀写租约锁、2 秒静默窗合批总线与 DFS 死锁判环；元数据与子进程账本以原子写 JSON 落盘。

## 安装与校验

```bash
dsh plugin add @dsh-plugin/dsh-loader@next
dsh plugin add @dsh-plugin/dsh-nexus@next
```

```bash
pnpm install
pnpm check
```
