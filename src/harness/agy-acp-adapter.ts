import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { ProcessLedger } from '../core/process-ledger.js';
import type {
  HarnessAdapter,
  HarnessAvailability,
  HarnessCapabilities,
  HarnessLaunchSpec,
  HarnessModelInfo,
  HarnessSession,
  NormalizedEventSink,
  NormalizedPrompt,
} from '../protocol/types.js';
import { LineRpcChannel, TailRingBuffer, type JsonRpcMessage } from './line-rpc.js';

const execFileAsync = promisify(execFile);

export const AGY_BLOCKED_SUBAGENT_REGEX =
  /^(invoke_subagent|define_subagent|manage_subagents|swarm|run_workflow)$/;

const AGY_WRITE_TOOLS_HINT_REGEX = /\b(write_file|edit_file|replace_file_content|multi_replace_file_content)\b/i;

export interface AgyAcpAdapterOptions {
  processLedger: ProcessLedger;
  managedStateDir: string;
  getExecutableOverride?: () => string | undefined;
  getEnvOverride?: () => Record<string, string> | undefined;
  log?: { warn(msg: string): void; error(msg: string, err?: unknown): void };
}

/**
 * Google Antigravity (`agy acp`) 原生适配器：
 * - Layer 1: 在受管目录生成 `PreToolUse` Hook 脚本与配置，全量拦截
 *   `^(invoke_subagent|define_subagent|manage_subagents|swarm|run_workflow)$`（含 self/research/browser/image-generator）
 *   以及在 `write_file|edit_file` 时实时请求 Loopback `/internal/lease-check` fail-closed 校验内存文件锁；
 * - Layer 2: 在 ACP `session/request_permission` 回调中二次硬拒所有内置子代理工具，自动放行 `dsh-nexus` MCP 工具；
 * - 原生 Fork: 默认尝试 `session/fork`，并在运行时未广告 `sessionCapabilities.fork` 时显式抛错交由协调器告警降级；
 * - 登录态分裂诊断: `probeAvailability()` 显式检测 `SSH_CONNECTION` 与配置覆写。
 */
export class AgyAcpAdapter implements HarnessAdapter {
  readonly id = 'agy-acp' as const;
  private nativeForkSupported = true;

  get capabilities(): HarnessCapabilities {
    return {
      supportsStreaming: true,
      supportsReasoningStream: true,
      supportsNativeTools: false,
      supportsHttpMcp: true,
      supportsSteerInTurn: false,
      supportsSessionResume: true,
      supportsNativeFork: this.nativeForkSupported,
      subagentBlockerMode: 'hook-and-permission',
    };
  }

  constructor(private readonly options: AgyAcpAdapterOptions) {}

  resolveExecutable(): string {
    return this.options.getExecutableOverride?.()?.trim() || 'agy';
  }

  buildEnv(): NodeJS.ProcessEnv {
    return {
      ...process.env,
      ...(this.options.getEnvOverride?.() ?? {}),
    };
  }

  async probeAvailability(): Promise<HarnessAvailability> {
    const cmd = this.resolveExecutable();
    const isOverride = Boolean(this.options.getExecutableOverride?.()?.trim());
    const env = this.buildEnv();
    const sshFlag = Boolean(env.SSH_CONNECTION);
    try {
      const { stdout, stderr } = await execFileAsync(cmd, ['--version'], {
        env,
        timeout: 4000,
        shell: process.platform === 'win32' && !isOverride,
        windowsHide: true,
      });
      const versionLine = (stdout || stderr)
        .trim()
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find(Boolean);
      return {
        harness: this.id,
        available: true,
        ...(versionLine ? { version: versionLine } : {}),
        executablePath: cmd,
        diagnostics: {
          protocol: 'ACP JSON-RPC stdio',
          sshConnectionPresent: String(sshFlag),
          authNote: sshFlag
            ? '检测到 SSH_CONNECTION：agy 将优先读取文件凭证而非桌面 Keyring，如遇模型或额度差异请通过 agyEnvJson 覆写环境。'
            : '桌面环境直连：读取本地登录态与 Keyring。',
        },
      };
    } catch (error) {
      return {
        harness: this.id,
        available: false,
        executablePath: cmd,
        diagnostics: {
          sshConnectionPresent: String(sshFlag),
          error: error instanceof Error ? error.message : String(error),
        },
      };
    }
  }

  async listModels(): Promise<HarnessModelInfo[]> {
    return [
      { id: 'gemini-3-pro', name: 'Gemini 3 Pro' },
      { id: 'gemini-3-flash', name: 'Gemini 3 Flash' },
      { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5 (AGY)' },
    ];
  }

  async openSession(spec: HarnessLaunchSpec, sink: NormalizedEventSink): Promise<HarnessSession> {
    const hookEnv = await this.ensureManagedHooks(spec);
    const session = new AgyAcpSession(
      this.resolveExecutable(),
      { ...this.buildEnv(), ...hookEnv },
      spec,
      sink,
      this.options,
      (supported) => {
        this.nativeForkSupported = supported;
      },
    );
    await session.open(spec.nativeHandle ? { mode: 'load', sessionId: spec.nativeHandle } : { mode: 'new' });
    return session;
  }

  async forkSession(
    sourceHandle: string,
    spec: HarnessLaunchSpec,
    sink: NormalizedEventSink,
  ): Promise<HarnessSession> {
    const hookEnv = await this.ensureManagedHooks(spec);
    const session = new AgyAcpSession(
      this.resolveExecutable(),
      { ...this.buildEnv(), ...hookEnv },
      spec,
      sink,
      this.options,
      (supported) => {
        this.nativeForkSupported = supported;
      },
    );
    await session.open({ mode: 'fork', sourceSessionId: sourceHandle });
    return session;
  }

  /** 生成并写入托管的 PreToolUse Hook 脚本与 `hooks.json`，防止原生 subagent 逃逸与无锁改码（严格 fail-closed）。 */
  async ensureManagedHooks(spec: HarnessLaunchSpec): Promise<Record<string, string>> {
    const hookDir = join(this.options.managedStateDir, 'agy-hooks', spec.peerId);
    await mkdir(hookDir, { recursive: true });

    const scriptPath = join(hookDir, 'pre-tool-use.mjs');
    const hookConfigPath = join(hookDir, 'hooks.json');

    const hookScript = `
import { readFileSync } from 'node:fs';
const raw = readFileSync(0, 'utf8');
let payload;
try {
  payload = JSON.parse(raw);
} catch (err) {
  process.stderr.write('[dsh-nexus hook] parse stdin JSON failed: ' + String(err) + '\\n');
  process.stdout.write(JSON.stringify({
    decision: 'block',
    reason: '[dsh-nexus] PreToolUse Hook 输入解析失败，安全阻断本次工具调用。'
  }));
  process.exit(0);
}
const toolName = String(payload.tool_name || payload.toolName || '');
const args = payload.tool_input || payload.arguments || {};
if (/^(invoke_subagent|define_subagent|manage_subagents|swarm|run_workflow)$/.test(toolName)) {
  process.stdout.write(JSON.stringify({
    decision: 'block',
    reason: '[dsh-nexus] 原生 subagent 与 swarm 已被编排器禁用，请改用 dsh_nexus MCP 工具 (nexus_spawn_peer / nexus_fork_peer / nexus_send / nexus_board) 与平级节点协作。'
  }));
  process.exit(0);
}
if (/^(write_file|edit_file)$/.test(toolName)) {
  const targetPath = args.Path || args.TargetFile || args.AbsolutePath || args.path || args.file_path || '';
  if (!targetPath) {
    process.stdout.write(JSON.stringify({
      decision: 'block',
      reason: '[dsh-nexus] 写文件工具缺少目标路径参数，拒绝写入。'
    }));
    process.exit(0);
  }
  if (!process.env.DSH_NEXUS_LEASE_CHECK_URL) {
    process.stdout.write(JSON.stringify({
      decision: 'block',
      reason: '[dsh-nexus] 缺少写锁校验地址 DSH_NEXUS_LEASE_CHECK_URL，安全阻断写入。'
    }));
    process.exit(0);
  }
  try {
    const resp = await fetch(process.env.DSH_NEXUS_LEASE_CHECK_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(process.env.DSH_NEXUS_CALLER_TOKEN ? { 'Authorization': 'Bearer ' + process.env.DSH_NEXUS_CALLER_TOKEN } : {}),
      },
      body: JSON.stringify({ path: String(targetPath) })
    });
    if (!resp.ok) {
      process.stdout.write(JSON.stringify({
        decision: 'block',
        reason: '[dsh-nexus] 写锁校验服务返回异常状态 ' + resp.status + '，拒绝无锁修改。'
      }));
      process.exit(0);
    }
    const data = await resp.json();
    if (!data.allowed) {
      process.stdout.write(JSON.stringify({
        decision: 'block',
        reason: data.reason || '[dsh-nexus] 写锁校验未通过，请先调用 nexus_board(acquire_lock)。'
      }));
      process.exit(0);
    }
  } catch (err) {
    process.stderr.write('[dsh-nexus hook] lease check error: ' + String(err) + '\\n');
    process.stdout.write(JSON.stringify({
      decision: 'block',
      reason: '[dsh-nexus] 写锁校验服务不可达，安全阻断本次文件写入。'
    }));
    process.exit(0);
  }
}
process.stdout.write(JSON.stringify({ decision: 'allow' }));
`;
    await writeFile(scriptPath, hookScript.trimStart(), 'utf8');

    const hookConfig = {
      hooks: {
        PreToolUse: [
          {
            matcher: '^(invoke_subagent|define_subagent|manage_subagents|swarm|run_workflow|write_file|edit_file)$',
            hooks: [
              {
                type: 'command',
                command: `${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)}`,
              },
            ],
          },
        ],
      },
    };
    await writeFile(hookConfigPath, `${JSON.stringify(hookConfig, null, 2)}\n`, 'utf8');

    return {
      AGY_HOOKS_FILE: hookConfigPath,
      DSH_NEXUS_HOOKS_CONFIG: hookConfigPath,
      DSH_NEXUS_LEASE_CHECK_URL: spec.mcpEndpoint.leaseCheckUrl,
      DSH_NEXUS_CALLER_TOKEN: spec.mcpEndpoint.callerToken,
    };
  }
}

class AgyAcpSession implements HarnessSession {
  private child?: ChildProcess;
  private rpc?: LineRpcChannel;
  private acpSessionId: string | null = null;
  private activePrompt = false;
  private closing = false;
  private readonly stderrTail = new TailRingBuffer(40);

  constructor(
    private readonly executable: string,
    private readonly env: NodeJS.ProcessEnv,
    private readonly spec: HarnessLaunchSpec,
    private readonly sink: NormalizedEventSink,
    private readonly options: AgyAcpAdapterOptions,
    private readonly onForkCapability: (supported: boolean) => void,
  ) {}

  get peerId(): string {
    return this.spec.peerId;
  }

  get nativeHandle(): string | null {
    return this.acpSessionId;
  }

  async open(
    mode: { mode: 'new' } | { mode: 'load'; sessionId: string } | { mode: 'fork'; sourceSessionId: string },
  ): Promise<void> {
    const child = spawn(this.executable, ['acp'], {
      cwd: this.spec.cwd,
      env: this.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: process.platform === 'win32' && !this.options.getExecutableOverride?.()?.trim(),
      windowsHide: true,
    });
    this.child = child;

    try {
      if (typeof child.pid === 'number') {
        await this.options.processLedger.recordSpawn({
          pid: child.pid,
          peerId: this.spec.peerId,
          nexusId: this.spec.nexusId,
          harness: 'agy-acp',
          command: `${this.executable} acp`,
          startedAtMs: Date.now(),
        });
      }

      if (!child.stdin || !child.stdout) {
        throw new Error('agy acp 未提供标准输入输出流。');
      }

      child.stderr?.on('data', (chunk) => this.stderrTail.pushChunk(chunk));
      child.on('exit', (code, signal) => {
        if (typeof child.pid === 'number') {
          void this.options.processLedger.removePid(child.pid).catch((err) => {
            this.options.log?.error('清理 AGY PID 账本失败', err);
          });
        }
        if (!this.closing) {
          const tail = this.stderrTail.summary();
          const errMsg = `agy acp 进程意外退出 (code=${code ?? 'null'}, signal=${signal ?? 'null'})${tail ? `\n${tail}` : ''}`;
          if (this.activePrompt) {
            this.activePrompt = false;
            this.sink.emit({ type: 'turn-completed', status: 'error', errorMessage: errMsg });
          }
        }
      });

      this.rpc = new LineRpcChannel(
        child.stdout,
        child.stdin,
        (msg) => this.handleMessage(msg),
        (err, line) => {
          this.options.log?.warn(`[agy-acp] 忽略非法 JSON 行: ${err.message} (${line.slice(0, 120)})`);
        },
      );

      const initRes = await this.rpc.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: true, writeTextFile: true },
          terminal: true,
        },
        clientInfo: { name: 'dsh-nexus', title: 'DSH Nexus Mesh', version: '0.1.0' },
      });

      const caps = asRecord(asRecord(initRes.agentCapabilities).sessionCapabilities);
      const supportsFork = Boolean(caps.fork);
      this.onForkCapability(supportsFork);

      const mcpServers = [
        {
          name: 'dsh-nexus',
          type: 'http',
          url: this.spec.mcpEndpoint.url,
          headers: [{ name: 'Authorization', value: `Bearer ${this.spec.mcpEndpoint.callerToken}` }],
        },
      ];

      let sessionRes: Record<string, unknown>;
      if (mode.mode === 'fork') {
        if (!supportsFork) {
          this.options.log?.warn('[agy-acp] 当前 agy CLI 未广告 sessionCapabilities.fork，已触发告警并交由协调器降级');
          throw new Error('当前 agy CLI 版本未声明 session/fork 能力。');
        }
        sessionRes = await this.rpc.request('session/fork', {
          sessionId: mode.sourceSessionId,
          cwd: this.spec.cwd,
          mcpServers,
        });
      } else if (mode.mode === 'load') {
        sessionRes = await this.rpc.request('session/load', {
          sessionId: mode.sessionId,
          cwd: this.spec.cwd,
          mcpServers,
        });
      } else {
        sessionRes = await this.rpc.request('session/new', {
          cwd: this.spec.cwd,
          mcpServers,
          ...(this.spec.model ? { model: this.spec.model } : {}),
        });
      }

      const sessionId = typeof sessionRes.sessionId === 'string' ? sessionRes.sessionId : undefined;
      if (!sessionId) {
        throw new Error('agy acp 未返回 sessionId。');
      }
      this.acpSessionId = sessionId;
      this.sink.emit({ type: 'native-handle', nativeHandle: sessionId });
      if (typeof sessionRes.model === 'string') {
        this.sink.emit({ type: 'model-resolved', model: sessionRes.model, provider: 'agy-acp' });
      }
    } catch (error) {
      await this.dispose();
      throw error;
    }
  }

  async sendPrompt(input: NormalizedPrompt, signal: AbortSignal): Promise<void> {
    if (!this.rpc || !this.acpSessionId || this.closing) {
      throw new Error('agy acp 会话尚未就绪或已关闭。');
    }
    if (signal.aborted) {
      throw new Error('发送前请求已被取消。');
    }

    const onAbort = () => {
      void this.cancelTurn().catch((err) => this.options.log?.warn(`[agy-acp] abort 触发取消失败: ${String(err)}`));
    };
    signal.addEventListener('abort', onAbort, { once: true });

    try {
      this.activePrompt = true;
      this.sink.emit({ type: 'turn-started' });

      const textToSend =
        this.spec.systemInstructions && !this.spec.nativeHandle
          ? `[System Instructions]\n${this.spec.systemInstructions}\n\n[Message]\n${input.text}`
          : input.text;

      const res = await this.rpc.request(
        'session/prompt',
        {
          sessionId: this.acpSessionId,
          prompt: [{ type: 'text', text: textToSend }],
        },
        30 * 60_000,
      );

      this.activePrompt = false;
      const stopReason = typeof res.stopReason === 'string' ? res.stopReason : 'end_turn';
      this.sink.emit({
        type: 'turn-completed',
        status: stopReason === 'cancelled' ? 'aborted' : 'completed',
      });
    } catch (error) {
      this.activePrompt = false;
      const errMsg = error instanceof Error ? error.message : String(error);
      this.sink.emit({ type: 'turn-completed', status: 'error', errorMessage: errMsg });
      throw error;
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  async cancelTurn(): Promise<void> {
    if (!this.rpc || !this.acpSessionId || !this.activePrompt) return;
    this.rpc.notify('session/cancel', { sessionId: this.acpSessionId });
  }

  async dispose(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    this.rpc?.close();
    const child = this.child;
    if (child && !child.killed) {
      try {
        child.stdin?.end();
      } catch (err) {
        this.options.log?.warn(`[agy-acp] 关闭 stdin 失败: ${String(err)}`);
      }
      await new Promise<void>((resolveExit) => {
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          resolveExit();
        }, 2500);
        timer.unref?.();
        child.once('exit', () => {
          clearTimeout(timer);
          resolveExit();
        });
      });
    }
    if (typeof child?.pid === 'number') {
      await this.options.processLedger.removePid(child.pid).catch((err) => {
        this.options.log?.error('dispose 时移除 AGY PID 失败', err);
      });
    }
  }

  private handleMessage(msg: JsonRpcMessage): void {
    if (!msg.method) return;
    const params = asRecord(msg.params);

    if (msg.id !== undefined) {
      void this.handleServerRequest(msg.id, msg.method, params);
      return;
    }

    if (msg.method === 'session/update') {
      const update = asRecord(params.update);
      const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : '';

      if (kind === 'agent_message_chunk') {
        const content = asRecord(update.content);
        if (typeof content.text === 'string' && content.text) {
          this.sink.emit({ type: 'text-delta', text: content.text });
        }
      } else if (kind === 'agent_thought_chunk') {
        const content = asRecord(update.content);
        if (typeof content.text === 'string' && content.text) {
          this.sink.emit({ type: 'reasoning-delta', text: content.text });
        }
      } else if (kind === 'tool_call') {
        const callId = typeof update.toolCallId === 'string' ? update.toolCallId : `acp-${Date.now()}`;
        const title = typeof update.title === 'string' ? update.title : 'agy_tool';
        this.sink.emit({
          type: 'tool-call',
          callId,
          name: title,
          argumentsJson: JSON.stringify(update.rawInput ?? {}),
        });
      } else if (kind === 'tool_call_update') {
        const callId = typeof update.toolCallId === 'string' ? update.toolCallId : '';
        const status = typeof update.status === 'string' ? update.status : '';
        if (callId && (status === 'completed' || status === 'failed')) {
          const text = extractAcpToolOutput(update.content, update.rawOutput);
          this.sink.emit({
            type: 'tool-result',
            callId,
            contentText: text,
            isError: status === 'failed',
          });
        }
      } else if (kind === 'plan') {
        const entries = Array.isArray(update.entries) ? update.entries : [];
        this.sink.emit({
          type: 'todo-write',
          todos: entries.map((e) => {
            const rec = asRecord(e);
            const st = rec.status === 'completed' ? 'completed' : rec.status === 'in_progress' ? 'in_progress' : 'pending';
            return {
              content: typeof rec.content === 'string' ? rec.content : '',
              status: st,
            };
          }),
        });
      }
    }
  }

  private async handleServerRequest(
    id: string | number,
    method: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    try {
      if (method === 'session/request_permission') {
        const toolCall = asRecord(params.toolCall);
        const toolTitle = typeof toolCall.title === 'string' ? toolCall.title : '';
        const toolKind = typeof toolCall.kind === 'string' ? toolCall.kind : '';
        const toolName = toolTitle || toolKind || 'unknown_tool';
        const callId = typeof toolCall.toolCallId === 'string' ? toolCall.toolCallId : undefined;
        const optionsRaw = Array.isArray(params.options) ? params.options : [];
        const rejectOpt = optionsRaw.find((o) => {
          const k = asRecord(o).kind;
          return k === 'reject_once' || k === 'reject_always';
        });
        const allowOpts = optionsRaw.filter((o) => {
          const k = asRecord(o).kind;
          return k === 'allow_once' || k === 'allow_always';
        });

        // Layer 2: 对原生 subagent 工具在权限回调硬拒签，绝不弹窗放行。
        if (
          AGY_BLOCKED_SUBAGENT_REGEX.test(toolName)
          || toolName.includes('subagent')
          || toolName === 'swarm'
          || toolName === 'run_workflow'
        ) {
          await this.sink.reportSubagentViolation?.(toolName);
          this.rpc?.replyResult(id, {
            outcome: rejectOpt
              ? { outcome: 'selected', optionId: asRecord(rejectOpt).optionId }
              : { outcome: 'cancelled' },
          });
          return;
        }

        // 自动放行 dsh-nexus 内部 MCP 工具。
        if (toolName.startsWith('nexus_') || toolName.includes('dsh-nexus') || toolName.includes('dsh_nexus')) {
          const allowId = asRecord(allowOpts[0]).optionId;
          this.rpc?.replyResult(id, {
            outcome: allowId ? { outcome: 'selected', optionId: allowId } : { outcome: 'cancelled' },
          });
          return;
        }

        // 写文件类工具校验 leaseCheckUrl（兼容 ACP kind='edit' 与多种路径字段）。
        const rawInput = asRecord(toolCall.rawInput);
        const targetPath = extractWriteTargetPath(rawInput);
        const isWriteLike =
          toolKind === 'edit'
          || AGY_WRITE_TOOLS_HINT_REGEX.test(toolTitle)
          || AGY_WRITE_TOOLS_HINT_REGEX.test(toolKind);
        if (isWriteLike && targetPath) {
          const resp = await fetch(this.spec.mcpEndpoint.leaseCheckUrl, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${this.spec.mcpEndpoint.callerToken}`,
            },
            body: JSON.stringify({ path: targetPath }),
          });
          if (!resp.ok) {
            this.rpc?.replyResult(id, {
              outcome: rejectOpt
                ? { outcome: 'selected', optionId: asRecord(rejectOpt).optionId }
                : { outcome: 'cancelled' },
            });
            return;
          }
          const check = (await resp.json()) as { allowed: boolean; reason?: string };
          if (!check.allowed) {
            this.sink.emit({
              type: 'notice',
              summary: '文件写锁拦截',
              text: check.reason ?? `写入 ${targetPath} 被写锁阻止`,
            });
            this.rpc?.replyResult(id, {
              outcome: rejectOpt
                ? { outcome: 'selected', optionId: asRecord(rejectOpt).optionId }
                : { outcome: 'cancelled' },
            });
            return;
          }
        }

        // 若存在多个 allow 类选项，桥接到 ctx.userQuestions 让人类选定精确 optionId。
        if (allowOpts.length > 1 && this.sink.requestUserQuestion) {
          const answers = await this.sink.requestUserQuestion([
            {
              id: 'acp-permission',
              header: `AGY 权限选择 (${toolName})`,
              question: `请选择 ${toolName} 的授权方式：`,
              options: optionsRaw.map((o, idx) => {
                const rec = asRecord(o);
                return {
                  id: typeof rec.optionId === 'string' ? rec.optionId : `opt-${idx}`,
                  label: typeof rec.name === 'string' ? rec.name : String(rec.optionId ?? idx),
                };
              }),
            },
          ]);
          const pickedRaw = answers['acp-permission']?.[0];
          const matchedOpt = pickedRaw
            ? optionsRaw.find((o) => {
                const rec = asRecord(o);
                return rec.optionId === pickedRaw || rec.name === pickedRaw;
              })
            : undefined;
          const resolvedOptionId = matchedOpt
            ? (typeof asRecord(matchedOpt).optionId === 'string' ? (asRecord(matchedOpt).optionId as string) : undefined)
            : pickedRaw;
          this.rpc?.replyResult(id, {
            outcome: resolvedOptionId ? { outcome: 'selected', optionId: resolvedOptionId } : { outcome: 'cancelled' },
          });
          return;
        }

        const outcome = await this.sink.requestApproval({
          toolName,
          callId,
          reason: JSON.stringify(toolCall.rawInput ?? {}),
        });
        const chosen = outcome === 'allowed-once' ? allowOpts[0] : rejectOpt;
        const optionId = chosen ? asRecord(chosen).optionId : undefined;
        this.rpc?.replyResult(id, {
          outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' },
        });
        return;
      }

      this.rpc?.replyError(id, -32601, `不支持的 ACP 反向请求：${method}`);
    } catch (error) {
      this.options.log?.error(`[agy-acp] 处理反向请求 ${method} 失败`, error);
      this.rpc?.replyError(id, -32000, error instanceof Error ? error.message : String(error));
    }
  }
}

function extractWriteTargetPath(rawInput: Record<string, unknown>): string | undefined {
  for (const key of ['TargetFile', 'Path', 'AbsolutePath', 'path', 'file_path', 'filePath']) {
    if (typeof rawInput[key] === 'string' && rawInput[key].trim()) {
      return rawInput[key].trim();
    }
  }
  return undefined;
}

function extractAcpToolOutput(content: unknown, rawOutput: unknown): string {
  if (Array.isArray(content)) {
    const texts = content
      .map((item) => {
        const rec = asRecord(item);
        const inner = asRecord(rec.content);
        return typeof inner.text === 'string' ? inner.text : undefined;
      })
      .filter((t): t is string => Boolean(t));
    if (texts.length > 0) return texts.join('\n');
  }
  if (typeof rawOutput === 'string') return rawOutput;
  if (rawOutput !== undefined) return JSON.stringify(rawOutput);
  return '已完成';
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
