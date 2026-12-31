# `@dsh-plugin/dsh-nexus`

[English](./README.md) | 简体中文

将本机已安装的 **OpenAI Codex CLI (`codex`)**、**Anthropic Claude Code CLI (`claude`)** 与 **Google Antigravity CLI (`agy`)** 注册为 **DeepSeek Harness（DSH）** 原生 `LlmAdapter` 模型提供方。

接入后，实时探测到的模型列表与思考/推理强度仍从 DSH 对话框右下角的「**模型选择**」中选用。**Codex CLI** 与 **Claude Code CLI** 继续通过 `BridgeToolServer` 兼容标准模式与 PTC 模式；**Antigravity CLI（`agy-cli`）** 由 `agy acp` 主导执行循环，DSH 仅作为前端渲染流式输出并原样转发 `session/request_permission` 权限审批。

---

## 核心特性

- **Antigravity 原生 ACP 执行循环与权限原样转发**
  `agy acp` 直接在会话真实工作目录运行，不再挂载 `BridgeToolServer` 或注入 `PreToolUse` 工具屏蔽 hook。用户在模型选择器选中 `agy-cli` 时，宿主拦截 `agent/pre-step`，将 `agent_thought_chunk`、`agent_message_chunk`、`tool_call`、`tool_call_update`、`plan` 与 `usage_update` 实时映射至 DSH 前端展示，并将 `session/request_permission` 及其原始 `options` 原样转发到输入框区域的审批卡片。
- **原生 DSH 模型路由（`ctx.llm.registerAdapter`）**
  分别以 `codex-cli`（**Codex CLI**）、`claude-cli`（**Claude Code CLI**）、`agy-cli`（**Antigravity CLI**）注册为原生 Provider，实时同步至 DSH 模型目录。
- **自动拉取模型列表与推理强度**
  通过各 CLI 原生控制协议（`codex app-server --stdio`、`claude stream-json`、`agy acp`）动态读取可用模型与支持的推理强度档位，无需手动填写模型 ID。
- **Codex / Claude 兼容标准模式与 PTC 模式（`BridgeToolServer`）**
  对于 `codex-cli` 与 `claude-cli`，调用期间禁用自带工具，并通过单轮临时回环鉴权 MCP 服务将当前 DSH 工具（包括标准文件/命令工具与 PTC `run_code` 等）透传给模型。
- **零 `dsh-loader` 依赖**
  直接遵循 DSH 原生 Cordis 插件与 `@dsh-plugin/dsh-ui-components` 构建前端页面。
- **仅复用本地已安装 CLI**
  绝不内置或自动下载 CLI 二进制；未检测到或已禁用的 CLI 会自动从「模型选择」中隐藏。

---

## 支持的提供方

| Provider ID | 显示名称 | 底层 CLI 与协议 | 启用前提 |
| --- | --- | --- | --- |
| `codex-cli` | Codex CLI | `codex app-server --stdio` (JSON-RPC v2) | `PATH` 中已安装并登录 `codex`，或在设置中指定路径 |
| `claude-cli` | Claude Code CLI | `claude -p --input-format stream-json --output-format stream-json` | `PATH` 中已安装并登录 `claude`，或在设置中指定路径 |
| `agy-cli` | Antigravity CLI | `agy acp` (ACP JSON-RPC stdio) | `PATH` 中已安装 `agy`，或在设置中指定路径与环境变量 |

---

## 配置说明

前往 **设置 -> CLI 模型源**（或在 **插件** 页面打开 `@dsh-plugin/dsh-nexus`）即可完成配置：
- 一键开启/关闭单个 CLI 提供方（保存后即时生效，无需重启 DSH）
- 为未加入 `PATH` 的本地 CLI 指定可执行文件路径
- 为 Antigravity 配置附加环境变量 JSON
- 查看自动发现的模型列表及各模型支持的推理强度
- 直接对任意模型发起在线连通性测试

配置文件使用原子写入保存于 `$DSH_HOME/dsh-nexus-providers.json`（默认 `~/.dsh/dsh-nexus-providers.json`）。

---

## Antigravity 运行机制与标题模型

交互式会话中，每个 DSH 会话对应一个在真实工作目录下常驻的 `agy acp` 进程（`mcpServers: []`，无 hook 注入），模型与推理档位切换通过 `session/set_config_option` 热更新，取消操作同步发送 `session/cancel` 并取消所有待审批权限请求。非交互式直接 `ctx.llm.stream()` 调用（例如连通性测试、会话标题生成）使用临时 ACP 会话且不自动放行权限请求（直接返回 `cancelled`）。

DSH 默认跟随共享辅助模型或主对话模型生成标题。要单独指定标题模型，将 [示例配置](examples/title-model.cordis.patch.yml) 合并到 Web 配置的 `cordis.patch.yml`。已有 `auxiliary-model-session-title` 时只更新该项的 `config.model`（`provider` 与 `model`）。首条用户消息会发给该服务。删除该配置即可恢复默认行为。

## 开发与校验

```bash
pnpm install
pnpm check
npm pack --dry-run
```
