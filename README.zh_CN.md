# `@dsh-plugin/dsh-nexus`

[English](./README.md) | 简体中文

面向 **DeepSeek Harness（DSH）** 的去中心化**平级网状多 Agent 编排器**。无需中心主控代理或外置数据库，在同一工作区内通过统一 `nexus_*` 工具总线并行驱动 **DeepSeek (`dsh-native`)**、**OpenAI Codex (`codex`)**、**Google Antigravity (`agy-acp`)** 与 **Anthropic Claude Code (`claude-code`)**，并将全部节点的思考过程、工具卡片、分叉血缘与跨节点审批直接融入 DSH 原生对话界面。

---

## 界面与运行效果预览

以下截图均采集自真实 **DSH Web UI** 多智能体端到端协作流程：

### 1. 全局入口、新建协作网与原生工具卡片
通过左侧全局导航「Nexus 网状协同」、页脚快捷入口或会话顶栏 `Nexus · <alias>` 徽标打开面板；创建 `LiveE2EMesh` 后，`lead` 依次调用 `nexus_list_peers`、`nexus_board(create_task)` 与 `nexus_board(acquire_lock)`，右侧 `节点` 页签实时显示持锁徽标。

![Nexus 全局入口与 lead 首轮工具调用](./docs/img/01-nexus-panel-and-lead-turn.png)

### 2. 共享工作区写租约拦截与跨节点协调 (`nexus_send`)
当 `worker` 尝试写入已被 `lead` 锁定的 `locked.txt` 时，写锁守卫实时拦截（`Write · Error`），`worker` 随后通过 `nexus_send` 异步发送协调请求并唤醒 `lead` 完成锁交接。

![worker 触发写锁拦截与 nexus_send 跨节点协调](./docs/img/02-worker-lease-blocked-and-send.png)

### 3. `one-shot` 上下文分叉与多引擎节点列表
从 `lead` 创建 `one-shot` 生命周期分叉节点 `scout` 后，其基于继承上下文执行单轮核验并自动向 `lead` 汇报且归档为灰色嵌套条目；同时支持按需接入 `ext-codex` 等外部 Harness 节点。

![one-shot 上下文分叉与多引擎节点列表](./docs/img/03-fork-scout-and-peers-tab.png)

### 4. SVG 平级协同拓扑图 (`拓扑` 页签)
实时绘制活跃平级节点、分支血缘（紫色虚线）、近期消息流向（蓝色实线箭头）与 `Wait-For` 等待边（橙色点线），点击任意圆环可直接跳转至对应节点的原生会话。

![SVG 平级协同拓扑图](./docs/img/04-topology-graph.png)

### 5. 共享黑板任务与契约笔记 (`黑板` 页签)
集中展示所有节点通过 `nexus_board` 创建的任务卡片（状态、标题、创建人与认领人）以及接口契约/审计笔记。

![共享黑板任务视图](./docs/img/05-blackboard-tasks.png)

### 6. 内存文件写租约锁与人工解锁 (`文件锁` 页签)
实时查看当前共享工作区内持有的路径前缀写锁、持有节点别名、剩余 TTL 倒计时，并支持一键「强制解锁」人工介入。

![内存文件写租约锁管理视图](./docs/img/06-file-leases.png)

---

## 核心特性

1. **去中心化平级网状架构（Peer Mesh）**
   所有节点彼此平等，无固定“主/从”层级限制；任意节点均可查看同伴列表、拉起新节点、按需分叉、互发消息、读写共享黑板或协同持有工作区写锁。
2. **四大原生 Harness 引擎协同驱动**
   在各自的官方/原生协议中运行并实时翻译为标准 DSH `SessionEvent` 日志：支持流式思考（Reasoning）、原生工具调用渲染、历史完整回放与会话持久化。
3. **禁用各家碎片化 Subagent，统一收口 `nexus_*` 总线**
   自动屏蔽各运行时自带的 subagent / spawn / fork / swarm / workflow 工具，强制全部节点创建与分叉统一走 `nexus_spawn_peer` / `nexus_fork_peer`。
4. **同引擎原生分叉（Prefix Cache Friendly）与跨引擎平滑降级**
   `nexus_fork_peer` 自动识别源与目标引擎：同引擎走原生分叉协议（`branchSession` / `thread/fork` / `session/fork` / `forkSession`），最大限度复用前缀缓存；跨引擎自动从最后一个已闭合 `turn/end` 提取紧凑摘要快照并安全截断悬空工具调用，作为 `cross-harness-seed` 播种。
5. **纯内存安全协调与零数据库存储**
   - **路径前缀写租约锁**：防止多个节点并发修改同一文件或目录子树导致冲突（支持进程内 Tool Guard 与外部 Harness PreToolUse Hook 双重拦截）；
   - **2 秒静默窗消息总线**：自动合批突发连续消息、支持 `queue` / `steer`（轮中纠偏）/ `interrupt` 三种投递模式与长度定界防注入信封；
   - **Wait-For 有向图 DFS 死锁检测**：`nexus_wait` 形成闭环等待时毫秒级返回 `DEADLOCK_DETECTED` 完整环路；
   - **轻量原子 JSON 落盘**：无需 SQLite 或外置数据库，元数据、黑板与子进程账本保存在 `$DSH_HOME/data/dsh-nexus/`，重启自动识别清理异常残留子进程。

---

## 支持引擎与内置预设

安装后插件会自动注册 4 套隔离且禁用原生子代理的工具预设，无需手动修改提示词或配置文件：

| Harness ID | 内置预设 ID | 原生协议 / 驱动方式 | 原生上下文分叉 | 原生 Subagent 拦截策略 | 运行前提 |
| --- | --- | --- | --- | --- | --- |
| `dsh-native` | `nexus-dsh` | 复用 DSH 原生 `ReactLoopAgent` | 支持（基于已闭合会话历史 `isSeeded` + `inheritedEventCount` 分叉） | 禁用 `agent`、`subagent_*`、`workflow`、`ralph` 等原生工具 | DSH 已配置可用模型 Provider |
| `codex` | `nexus-codex` | 驱动用户本地 `codex app-server --stdio`（JSON-RPC v2） | 支持（`thread/fork`） | 提示词与审批/工具策略禁用 `spawn_agent` 并挂载 Loopback MCP | 本机已安装并登录 `codex` CLI（`PATH` 或配置 `codexBin`，不自动下载） |
| `agy-acp` | `nexus-agy` | 驱动用户本地 `agy acp`（ACP JSON-RPC stdio） | 支持（`session/fork`） | Hook + ACP 权限回调双层拦截原生 subagent 与无锁写入 | 本机已安装 `agy` CLI（`PATH` 或配置 `agyBin` / `agyEnvJson`） |
| `claude-code` | `nexus-claude` | 驱动用户本地 `claude` CLI（`stream-json` stdio） | 支持（`--resume` + `--fork-session`） | `--disallowedTools` 禁用原生 `Task`/`Agent` + `can_use_tool` 统一收口审批与写锁 | 本机已安装并登录 `claude` CLI（`PATH` 或配置 `claudeBin`，不自动下载） |

> **复用用户本地 CLI 策略**：`dsh-nexus` **不会**随插件下载或打包 `codex`、`claude` 或 `agy` CLI，而是直接探测本机 `PATH`（或配置的 `*Bin` 路径）。未安装对应 CLI 时，界面中的相应选项会被标记为不可选，服务端也会拒绝启动。

---

## 环境要求与安装

### 环境要求
- **Node.js**：`>= 24.9.0`
- **DeepSeek Harness (DSH)**：`>= 0.2.2-rc.1 < 0.3.0 || >= 0.2.3-alpha.0 < 0.3.0`（已在 `0.2.2-rc.5` 与 `0.2.3-alpha.4` 上实测验证）
- **运行依赖插件**：`@dsh-plugin/dsh-loader`（`^2.0.0-0`，提供稳定配置、路由与客户端槽位 API）

### 安装步骤

```bash
# 1. 安装运行时兼容层（必需前置依赖）
dsh plugin add @dsh-plugin/dsh-loader@next

# 2. 安装 dsh-nexus 插件包
dsh plugin add @dsh-plugin/dsh-nexus@next
```

> [!TIP]
> 若你使用特定 Profile（例如 Web 版默认使用 `web`），可显式指定 `--profile web`：
> `dsh plugin --profile web add @dsh-plugin/dsh-loader@next`
> `dsh plugin --profile web add @dsh-plugin/dsh-nexus@next`

安装完成后直接启动 DSH（如 `dsh --profile web`）即可在界面中看到 Nexus 入口，4 套 `nexus-*` 预设也会随宿主启动自动注册。

---

## 快速上手（Web UI 完整操作指南）

### 1. 打开 Nexus 协同面板
可以通过以下任意方式进入 Nexus 协同界面：
- **零会话 / 全局浏览**：点击左侧栏全局导航中的 **「Nexus 网状协同」**，或点击侧栏底部的 **「Nexus 网状协同」** 快捷按钮；
- **会话内并排协作**：在任意活跃会话顶部标题栏点击 **`Nexus · <节点别名>`**（或「Nexus 协同」），即可在当前对话右侧停靠打开 Nexus 面板。

### 2. 创建协作网络（Nexus）与首个节点
在 Nexus 面板右上角点击 **「新建」**，填写弹窗参数：
- **Nexus 名称**：例如 `RepoRefactorMesh`；
- **共享工作区根目录 (`cwd`)**：所有节点共同协作的目标代码仓库绝对路径（留空则使用当前进程工作目录）；
- **首个节点设置**：填写节点别名（如 `lead`）、选择原生 Harness 引擎（如 `DeepSeek 原生 (dsh-native)`）、职责说明 `role`、可选指定模型 ID 及首条引导指令，点击 **「确认创建」** 即自动创建协作组并打开该节点会话。

### 3. 拉入平级节点与上下文分叉
- **拉入零上下文平级节点**：点击面板工具栏 **`+ 节点`**，选择 `dsh-native` / `codex` / `agy-acp` / `claude-code` 之一。若留空「初始任务指令」，外部 Harness 节点会保持懒加载待命，直到首次打开对话或收到 `nexus_send` 时才拉起子进程；
- **执行上下文分叉**：点击 **`分叉`**，选择来源节点与分叉形态：
  - `peer`：长期驻留的平级分支节点，可持续接收后续指令与协作；
  - `one-shot`：单轮聚焦核验/调研分支，首轮执行完成后自动向来源节点发送汇总报告并关闭归档为灰色嵌套节点。

### 4. 实时监控、跳转对话与人工干预
- **节点列表 & 跳转**：在 `节点` 页签点击任意节点行，或在 `拓扑` 页签点击对应圆环，均可立即切换至该节点的 DSH 原生会话（当切换至外部节点会话时，顶部按钮变为当前节点别名）；
- **共享黑板与写锁检查**：在 `黑板` 与 `文件锁` 页签可实时审阅任务拆解、契约笔记及文件写租约；必要时可点击 **「强制解锁」** 手动释放异常或长耗时写锁；
- **跨节点全局待审批横幅**：当其他后台节点请求工具或权限审批时，当前聊天输入框上方会自动弹出全局提醒横幅，支持一键跳往该节点会话处理审批或直接就地「允许一次 / 拒绝」。

---

## 统一 `nexus_*` 工具参考

以下 8 个工具同时对 `dsh-native`（进程内直接注入）与外部 Harness（通过带动态随机 Token 的 Caller-Scoped Loopback MCP 网关暴露）生效：

| 工具名 | 作用说明 | 主要参数 |
| --- | --- | --- |
| `nexus_list_peers` | 列出当前协同网中全部平级节点、运行状态、分叉血缘与持锁列表 | `includeClosed?: boolean`（默认 `false`） |
| `nexus_spawn_peer` | 从零上下文创建并启动新的平级节点，支持任意异构 Harness | `alias`\*、`harness`\* (`dsh-native`/`codex`/`agy-acp`/`claude-code`)、`role`\*、`prompt`\*、`model?`、`reasoningEffort?` |
| `nexus_fork_peer` | 从指定节点的最近闭合回合分叉；同引擎走原生分叉，跨引擎自动降级摘要播种 | `alias`\*、`prompt`\*、`fromPeer?`（默认自身）、`harness?`、`model?`、`role?`、`lifecycle?` (`peer` \| `one-shot`) |
| `nexus_send` | 向目标节点（别名、Peer ID、数组或 `"@all"`）发送结构化防注入消息 | `to`\*、`message`\*、`mode?` (`queue` \| `steer` \| `interrupt`)、`idempotencyKey?` |
| `nexus_wait` | 阻塞等待目标节点空闲或回复，内置 Wait-For DFS 死锁检测（成环返回 `DEADLOCK_DETECTED`） | `peers`\* (`string[]`)、`condition?` (`idle` \| `reply` \| `any_change`)、`timeoutSec?` (`1..300`) |
| `nexus_read_peer` | 增量拉取指定节点的最新执行进展、修改文件清单或完整事件片段 | `peerId`\*、`cursor?`、`detail?` (`summary` \| `full`)、`maxTokens?` (`100..20000`) |
| `nexus_board` | 读写共享黑板任务、契约笔记与共享目录路径前缀写锁（冲突返回 `LEASE_CONFLICT`） | `action`\* (`list` \| `create_task` \| `claim_task` \| `update_task` \| `post_note` \| `acquire_lock` \| `release_lock` \| `renew_lock`)、`title?`、`description?`、`taskId?`、`status?` (`open`/`claimed`/`in_review`/`done`/`blocked`)、`topic?`、`content?`、`path?`、`ttlSec?`、`reason?` |
| `nexus_control_peer` | 中止某个节点当前执行轮次，或在策略允许时关闭归档节点 | `peerId`\*、`action`\* (`cancel` \| `close`)、`reason?` |

> 注：带 `*` 为必填参数。

---

## 插件配置项说明

可在 DSH 设置页面的 **「Nexus 多智能体协同网」** 配置面板中实时查看并调整以下参数：

| 配置键 | 类型 | 默认值 | 取值范围 / 可选项 | 说明 |
| --- | --- | --- | --- | --- |
| `maxPeers` | `number` | `8` | `2 ~ 32` | 单个 Nexus 内允许创建的平级节点上限 |
| `defaultLeaseTtlSec` | `number` | `600` | `30 ~ 3600` | 文件路径写租约锁默认有效期（秒） |
| `quietWindowMs` | `number` | `2000` | `0 ~ 10000` | `nexus_send` 连续消息合批静默等待窗口（毫秒） |
| `maxCollectingMs` | `number` | `10000` | `500 ~ 30000` | 连续消息合批的最长累计等待上限（毫秒） |
| `canClosePeersPolicy` | `select` | `'human-only'` | `'human-only'` \| `'any-peer'` | 允许关闭并归档节点的权限策略：仅限人类 UI 操作，或允许平级节点调用 `nexus_control_peer(close)` |
| `codexBin` | `text` | `''` | 可执行文件路径 | 自定义用户本地 `codex` CLI 路径，留空时直接复用 `PATH` 中的 `codex` |
| `claudeBin` | `text` | `''` | 可执行文件路径 | 自定义用户本地 `claude` CLI 路径，留空时直接复用 `PATH` 中的 `claude` |
| `agyBin` | `text` | `''` | 可执行文件路径 | 自定义用户本地 `agy` 可执行文件路径，留空时直接从 `PATH` 解析 |
| `agyEnvJson` | `textarea` | `''` | JSON 字符串 | 为 `agy acp` 注入额外环境变量 JSON（用于消除 SSH/桌面会话态差异） |
| `claudePermissionMode` | `select` | `'default'` | `'default'` \| `'acceptEdits'` \| `'dontAsk'` \| `'bypassPermissions'` | 透传给本地 `claude` CLI 会话的权限审批模式 |

---

## 安全机制与本地存储说明

- **写操作双层租约校验**：在 2 个及以上活跃节点的协作网内，DSH 内置写入类工具（`write`、`edit`、`write_file`、`edit_file`、`str_replace_editor`、`apply_patch`、`create_file`）均受 `write-lease-gate` 校验；`codex`、`agy-acp` 与 `claude-code` 亦分别通过 Hook/审批拦截并在 `/internal/lease-check` 二次核验，未持有对应路径或目录前缀租约且未显式加锁的跨节点冲突写入会被直接拒绝。
- **Loopback 隔离鉴权与防注入信封**：每条广播给节点的协作消息均封装于 `<nexus-message ... length="N">` 字节定界信封内防止正文标签伪造；Loopback MCP 网关为每个节点签发独立内存随机 Bearer Token，浏览器 HTTP/SSE 接口（`/_dsh/dsh-nexus/*`）严格受宿主 `connection` 同源与属主权限校验保护。
- **本地存储与重启恢复**：协同元数据、黑板快照与存活进程账本以原子写方式保存在 `$DSH_HOME/data/dsh-nexus/`；进程异常重启后，插件会自动对账进程账本清理孤儿进程，并将未完成的 `running` / `waiting_approval` 节点重置为安全的 `idle` 可恢复状态。

---

## 开发与架构

```bash
# 安装依赖
pnpm install

# 执行双 tsconfig 类型检查（服务端 + 浏览器客户端）、全部单元测试与全量构建
pnpm check
```

更深入的模块职责拆分（协议层、核心编排器、Harness 适配器、MCP 网关、宿主与前端扩展）请参阅 [docs/architecture.md](./docs/architecture.md)。

## 开源协议

[MIT License](./LICENSE)
