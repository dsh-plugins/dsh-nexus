# `dsh-nexus` 架构说明

`dsh-nexus` 采用 Host + Client 双面插件设计，并通过 `@dsh-plugin/dsh-loader` 对接 DSH 宿主服务：

- **协议层 (`src/protocol/`)**：统一跨 Harness 领域模型、长度定界防注入信封 (`<nexus-message ... length="N"/>`)、Token 净输入口径规整与 `completedTurnPrefix` 截断。
- **编排内核 (`src/core/`)**：`NexusCoordinator`、`PeerMessageBus`（2s 静默窗合批）、`DeadlockDetector`（Wait-For DFS 判环）、`FileLeaseManager`（纯内存路径前缀租约锁）、`ProcessLedger`（崩溃后孤儿进程精确对账清理）与 `AtomicJsonStore`。
- **Harness 适配层 (`src/harness/`)**：`OpenBracketTracker`、`EventTranslator` 与四大运行时适配器（`dsh-native` / `codex` / `agy-acp` / `claude-code`）。
- **MCP 网关 (`src/mcp/`)**：基于动态内存随机 Token 的 Caller-Scoped Loopback HTTP/SSE MCP Server 与 `/internal/lease-check` Hook 校验接口。
- **DSH 宿主层 (`src/host/`)**：`CompositeAgentFactory` 路由、`ExternalHarnessAgent` 实现、`nexusPeer` 投影单元、4 套预设动态注册与同源 HTTP/SSE 接口。
- **DSH 前端层 (`src/client/`)**：侧栏 Nexus 标签页、协作拓扑 SVG 视图、共享黑板与文件写锁管理、全局跨节点待审批横幅、工具卡片与新建/分叉弹窗。
