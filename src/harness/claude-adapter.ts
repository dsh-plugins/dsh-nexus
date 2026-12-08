import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface, type Interface } from 'node:readline';
import { promisify } from 'node:util';
import type { FileLeaseManager } from '../core/file-lease-manager.js';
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
import { TailRingBuffer } from './line-rpc.js';

const execFileAsync = promisify(execFile);

export const CLAUDE_DISALLOWED_SUBAGENT_TOOLS = [
  'Agent',
  'Task',
  'TeamCreate',
  'SendMessage',
  'Subagent',
  'TaskOutput',
  'TaskStop',
  'Workflow',
  'ListAgents',
  'SubagentHandback',
  'TaskCreate',
  'TaskGet',
  'TaskList',
  'TaskUpdate',
  'EnterWorktree',
  'ExitWorktree',
] as const;

const CLAUDE_DISALLOWED_SET = new Set<string>(CLAUDE_DISALLOWED_SUBAGENT_TOOLS);
const CLAUDE_WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

export interface ClaudeAdapterOptions {
  processLedger: ProcessLedger;
  leaseManager: FileLeaseManager;
  getExecutableOverride?: () => string | undefined;
  getPermissionMode?: () => 'default' | 'acceptEdits' | 'bypassPermissions' | 'dontAsk';
  log?: { warn(msg: string): void; error(msg: string, err?: unknown): void };
}

/**
 * Anthropic Claude Code 原生适配器（直接驱动用户本机已安装的 `claude` CLI `stream-json` 协议）：
 * - 不下载也不内置 SDK/二进制；优先使用 `claudeBin` 覆写，否则从 `PATH` 解析 `claude`；
 * - Layer 1: `--disallowedTools` 硬剥离 Agent/Task/TeamCreate/SendMessage/Subagent/TaskOutput/TaskStop；
 * - Layer 2: `control_request(can_use_tool)` 再次拒绝禁用工具，对文件写工具强制校验内存文件锁，其余权限桥接 `ctx.approval`；
 * - MCP 注入: `--mcp-config` 传递 HTTP Bearer Header 且设置 `alwaysLoad: true`；
 * - 初始化握手: 发送 `control_request(initialize)` 注入 `appendSystemPrompt`；
 * - 原生 Fork: `--resume <id> --fork-session`（同时维持 `can_use_tool` 在线拦截）；
 * - 中断安全边界: `cancelTurn()` 发送 `control_request(interrupt)`。
 */
export class ClaudeCodeAdapter implements HarnessAdapter {
  readonly id = 'claude-code' as const;
  readonly capabilities: HarnessCapabilities = {
    supportsStreaming: true,
    supportsReasoningStream: true,
    supportsNativeTools: false,
    supportsHttpMcp: true,
    supportsSteerInTurn: true,
    supportsSessionResume: true,
    supportsNativeFork: true,
    subagentBlockerMode: 'sdk-disallow',
  };

  constructor(private readonly options: ClaudeAdapterOptions) {}

  resolveExecutable(): { command: string; isOverride: boolean } {
    const override = this.options.getExecutableOverride?.()?.trim();
    if (override) {
      return { command: override, isOverride: true };
    }
    return { command: 'claude', isOverride: false };
  }

  async probeAvailability(): Promise<HarnessAvailability> {
    const execInfo = this.resolveExecutable();
    try {
      const { stdout, stderr } = await execFileAsync(execInfo.command, ['--version'], {
        env: process.env,
        timeout: 4000,
        shell: process.platform === 'win32' && !execInfo.isOverride,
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
        executablePath: execInfo.command,
        diagnostics: { protocol: 'Claude Code CLI (stream-json stdio)' },
      };
    } catch (error) {
      return {
        harness: this.id,
        available: false,
        executablePath: execInfo.command,
        diagnostics: { error: error instanceof Error ? error.message : String(error) },
      };
    }
  }

  async listModels(): Promise<HarnessModelInfo[]> {
    return [
      { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
      { id: 'claude-opus-4-6', name: 'Claude Opus 4.6' },
      { id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5' },
    ];
  }

  async openSession(spec: HarnessLaunchSpec, sink: NormalizedEventSink): Promise<HarnessSession> {
    const session = new ClaudeHarnessSession(this.resolveExecutable(), spec, sink, this.options);
    await session.open(spec.nativeHandle ? { resume: spec.nativeHandle, forkSession: false } : {});
    return session;
  }

  async forkSession(
    sourceHandle: string,
    spec: HarnessLaunchSpec,
    sink: NormalizedEventSink,
  ): Promise<HarnessSession> {
    const session = new ClaudeHarnessSession(this.resolveExecutable(), spec, sink, this.options);
    await session.open({ resume: sourceHandle, forkSession: true });
    return session;
  }
}

class ClaudeHarnessSession implements HarnessSession {
  private child?: ChildProcess;
  private rl?: Interface;
  private readonly stderrTail = new TailRingBuffer(40);
  private readonly pendingControlRequests = new Map<
    string,
    {
      resolve: (value: Record<string, unknown>) => void;
      reject: (err: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();
  private readonly incomingControlAborts = new Map<string, AbortController>();
  private claudeSessionId: string | null = null;
  private activeTurn = false;
  private interrupted = false;
  private closing = false;
  private turnWaiter?: { resolve: () => void; reject: (err: Error) => void };
  private readonly activeToolCalls = new Set<string>();

  constructor(
    private readonly execInfo: { command: string; isOverride: boolean },
    private readonly spec: HarnessLaunchSpec,
    private readonly sink: NormalizedEventSink,
    private readonly options: ClaudeAdapterOptions,
  ) {}

  get peerId(): string {
    return this.spec.peerId;
  }

  get nativeHandle(): string | null {
    return this.claudeSessionId;
  }

  async open(resumeOpts: { resume?: string; forkSession?: boolean }): Promise<void> {
    const permissionMode = this.options.getPermissionMode?.() ?? 'default';
    const mcpConfig = JSON.stringify({
      mcpServers: {
        'dsh-nexus': {
          type: 'http',
          url: this.spec.mcpEndpoint.url,
          headers: { Authorization: `Bearer ${this.spec.mcpEndpoint.callerToken}` },
          alwaysLoad: true,
        },
      },
    });

    const args: string[] = [
      '--output-format',
      'stream-json',
      '--verbose',
      '--input-format',
      'stream-json',
      '--permission-prompt-tool=stdio',
      '--disallowedTools',
      CLAUDE_DISALLOWED_SUBAGENT_TOOLS.join(','),
      '--mcp-config',
      mcpConfig,
      '--permission-mode',
      permissionMode,
      '--include-partial-messages',
    ];
    if (permissionMode === 'bypassPermissions') {
      args.push('--allow-dangerously-skip-permissions');
    }
    if (this.spec.model) {
      args.push('--model', this.spec.model);
    }
    if (resumeOpts.resume) {
      args.push('--resume', resumeOpts.resume);
    }
    if (resumeOpts.forkSession) {
      args.push('--fork-session');
    }

    const env: NodeJS.ProcessEnv = { ...process.env };
    if (!env.CLAUDE_CODE_ENTRYPOINT) {
      env.CLAUDE_CODE_ENTRYPOINT = 'sdk-ts';
    }
    delete env.NODE_OPTIONS;

    const child = spawn(this.execInfo.command, args, {
      cwd: this.spec.cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: process.platform === 'win32' && !this.execInfo.isOverride,
      windowsHide: true,
    });
    this.child = child;

    try {
      if (typeof child.pid === 'number') {
        await this.options.processLedger.recordSpawn({
          pid: child.pid,
          peerId: this.spec.peerId,
          nexusId: this.spec.nexusId,
          harness: 'claude-code',
          command: this.execInfo.command,
          startedAtMs: Date.now(),
        });
      }

      if (!child.stdin || !child.stdout) {
        throw new Error('Claude Code CLI 子进程未提供 stdio 管道。');
      }

      child.stdin.on('error', (err) => {
        if (!this.closing) {
          this.options.log?.warn(`[claude] stdin 写入失败: ${err.message}`);
        }
      });
      child.stderr?.on('data', (chunk) => this.stderrTail.pushChunk(chunk));

      const failAll = (reason: string) => {
        const err = new Error(reason);
        for (const [reqId, pending] of this.pendingControlRequests.entries()) {
          clearTimeout(pending.timer);
          this.pendingControlRequests.delete(reqId);
          pending.reject(err);
        }
        if (this.activeTurn) {
          this.activeTurn = false;
          this.sink.emit({ type: 'turn-completed', status: 'error', errorMessage: reason });
        }
        const waiter = this.turnWaiter;
        this.turnWaiter = undefined;
        waiter?.reject(err);
      };

      child.on('error', (err) => {
        if (!this.closing) {
          const tail = this.stderrTail.summary();
          failAll(`Claude Code CLI 启动或运行失败: ${err.message}${tail ? `\n${tail}` : ''}`);
        }
      });

      child.on('exit', (code, signal) => {
        if (typeof child.pid === 'number') {
          void this.options.processLedger.removePid(child.pid).catch((err) => {
            this.options.log?.error('清理 Claude PID 账本失败', err);
          });
        }
        if (!this.closing) {
          const tail = this.stderrTail.summary();
          failAll(
            `Claude Code CLI 进程意外退出 (code=${code ?? 'null'}, signal=${signal ?? 'null'})${tail ? `\n${tail}` : ''}`,
          );
        }
      });

      this.rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
      this.rl.on('line', (line) => this.handleStdoutLine(line));

      await this.sendControlRequest(
        {
          subtype: 'initialize',
          ...(this.spec.systemInstructions ? { appendSystemPrompt: this.spec.systemInstructions } : {}),
        },
        30_000,
        'Claude Code CLI 初始化超时 (30s)。',
      );
    } catch (error) {
      await this.dispose();
      throw error;
    }
  }

  async sendPrompt(input: NormalizedPrompt, signal?: AbortSignal): Promise<void> {
    if (!this.child?.stdin || this.closing) {
      throw new Error('Claude Code 会话已关闭。');
    }
    if (signal?.aborted) {
      throw new Error('发送前请求已被取消。');
    }

    const onAbort = () => {
      void this.cancelTurn().catch((err) => this.options.log?.warn(`[claude] abort 触发取消失败: ${String(err)}`));
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const done = new Promise<void>((resolveWait, rejectWait) => {
        this.turnWaiter = { resolve: resolveWait, reject: rejectWait };
      });
      this.activeTurn = true;
      this.sink.emit({ type: 'turn-started' });
      this.writeJsonLine({
        type: 'user',
        session_id: this.claudeSessionId ?? '',
        parent_tool_use_id: null,
        uuid: randomUUID(),
        message: { role: 'user', content: input.text },
      });
      await done;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  async steerTurn(input: NormalizedPrompt): Promise<'accepted' | 'unavailable'> {
    if (!this.child?.stdin || this.child.stdin.destroyed || !this.activeTurn || this.closing) {
      return 'unavailable';
    }
    this.writeJsonLine({
      type: 'user',
      session_id: this.claudeSessionId ?? '',
      parent_tool_use_id: null,
      uuid: randomUUID(),
      message: { role: 'user', content: input.text },
    });
    return 'accepted';
  }

  async cancelTurn(): Promise<void> {
    if (!this.child?.stdin || !this.activeTurn || this.closing) return;
    this.interrupted = true;
    await this.sendControlRequest({ subtype: 'interrupt' }, 5000, 'Claude interrupt 超时').catch((err) => {
      this.options.log?.warn(`[claude] interrupt 请求失败：${String(err)}`);
    });
  }

  async dispose(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    const closeErr = new Error('Claude Code 会话已关闭。');
    for (const [reqId, pending] of this.pendingControlRequests.entries()) {
      clearTimeout(pending.timer);
      this.pendingControlRequests.delete(reqId);
      pending.reject(closeErr);
    }
    for (const ac of this.incomingControlAborts.values()) {
      ac.abort();
    }
    this.incomingControlAborts.clear();
    const waiter = this.turnWaiter;
    this.turnWaiter = undefined;
    waiter?.reject(closeErr);
    this.rl?.close();
    try {
      this.child?.stdin?.end();
    } catch {
      // ignore closed pipe
    }
    if (this.child && this.child.exitCode === null && !this.child.killed) {
      this.child.kill('SIGTERM');
    }
  }

  private writeJsonLine(payload: unknown): void {
    const stdin = this.child?.stdin;
    if (!stdin || stdin.destroyed || stdin.writableEnded) {
      throw new Error('Claude Code CLI stdin 不可写。');
    }
    stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private sendControlRequest(
    request: Record<string, unknown>,
    timeoutMs: number,
    timeoutMessage: string,
  ): Promise<Record<string, unknown>> {
    const requestId = randomUUID();
    return new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        this.pendingControlRequests.delete(requestId);
        rejectReq(new Error(timeoutMessage));
      }, timeoutMs);
      timer.unref?.();

      this.pendingControlRequests.set(requestId, {
        resolve: resolveReq,
        reject: rejectReq,
        timer,
      });

      try {
        this.writeJsonLine({
          type: 'control_request',
          request_id: requestId,
          request,
        });
      } catch (err) {
        clearTimeout(timer);
        this.pendingControlRequests.delete(requestId);
        rejectReq(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private handleStdoutLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      this.options.log?.warn(`[claude] 忽略非 JSON 输出行: ${trimmed.slice(0, 120)}`);
      return;
    }

    if (msg.type === 'control_response') {
      const resp = asRecord(msg.response);
      const reqId = typeof resp.request_id === 'string' ? resp.request_id : '';
      const pending = this.pendingControlRequests.get(reqId);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pendingControlRequests.delete(reqId);
      if (resp.subtype === 'success') {
        pending.resolve(asRecord(resp.response));
      } else {
        const errText = typeof resp.error === 'string' ? resp.error : 'Claude CLI control_request 返回失败。';
        pending.reject(new Error(errText));
      }
      return;
    }

    if (msg.type === 'control_request') {
      void this.handleIncomingControlRequest(msg);
      return;
    }

    if (msg.type === 'control_cancel_request') {
      const reqId = typeof msg.request_id === 'string' ? msg.request_id : '';
      this.incomingControlAborts.get(reqId)?.abort();
      return;
    }

    if (typeof msg.session_id === 'string' && msg.session_id) {
      if (this.claudeSessionId !== msg.session_id) {
        this.claudeSessionId = msg.session_id;
        this.sink.emit({ type: 'native-handle', nativeHandle: msg.session_id });
      }
    }

    if (msg.type === 'system' && msg.subtype === 'init' && typeof msg.model === 'string') {
      this.sink.emit({ type: 'model-resolved', model: msg.model, provider: 'claude-code' });
    } else if (msg.type === 'stream_event') {
      this.handleStreamEvent(asRecord(msg.event));
    } else if (msg.type === 'assistant') {
      this.handleAssistantMessage(asRecord(msg.message));
    } else if (msg.type === 'user') {
      this.handleUserToolResults(asRecord(msg.message));
    } else if (msg.type === 'result') {
      const terminalReason = typeof msg.terminal_reason === 'string' ? msg.terminal_reason : '';
      const status: 'completed' | 'aborted' | 'error' =
        terminalReason === 'aborted_streaming' || terminalReason === 'aborted_tools' || (!terminalReason && this.interrupted)
          ? 'aborted'
          : msg.subtype === 'success' && !msg.is_error
            ? 'completed'
            : 'error';
      this.interrupted = false;
      this.activeTurn = false;
      const usage = asRecord(msg.usage);
      const errors = Array.isArray(msg.errors) ? msg.errors.map(String).join('\n') : undefined;
      this.sink.emit({
        type: 'turn-completed',
        status,
        answerText: typeof msg.result === 'string' ? msg.result : undefined,
        errorMessage: status === 'error' ? errors || (typeof msg.result === 'string' ? msg.result : 'Claude 执行失败') : undefined,
        usage: {
          inputTokens: typeof usage.input_tokens === 'number' ? usage.input_tokens : 0,
          outputTokens: typeof usage.output_tokens === 'number' ? usage.output_tokens : 0,
          cacheReadTokens: typeof usage.cache_read_input_tokens === 'number' ? usage.cache_read_input_tokens : undefined,
          cacheWriteTokens: typeof usage.cache_creation_input_tokens === 'number' ? usage.cache_creation_input_tokens : undefined,
          inputIncludesCacheRead: false,
        },
      });
      const waiter = this.turnWaiter;
      this.turnWaiter = undefined;
      waiter?.resolve();
    }
  }

  private async handleIncomingControlRequest(msg: Record<string, unknown>): Promise<void> {
    const requestId = typeof msg.request_id === 'string' ? msg.request_id : '';
    const req = asRecord(msg.request);
    if (!requestId) return;

    const ac = new AbortController();
    this.incomingControlAborts.set(requestId, ac);
    try {
      let responsePayload: Record<string, unknown>;
      if (req.subtype === 'can_use_tool') {
        const decision = await this.evaluateCanUseTool(req);
        const toolUseId = typeof req.tool_use_id === 'string' ? req.tool_use_id : undefined;
        responsePayload = {
          ...decision,
          ...(toolUseId ? { toolUseID: toolUseId } : {}),
        };
      } else {
        throw new Error(`不支持的 Claude control_request 子类型: ${String(req.subtype ?? 'unknown')}`);
      }

      if (!this.closing && !ac.signal.aborted) {
        this.writeJsonLine({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: requestId,
            response: responsePayload,
          },
        });
      }
    } catch (error) {
      if (!this.closing && !ac.signal.aborted) {
        try {
          this.writeJsonLine({
            type: 'control_response',
            response: {
              subtype: 'error',
              request_id: requestId,
              error: error instanceof Error ? error.message : String(error),
            },
          });
        } catch {
          // ignore write error during shutdown
        }
      }
    } finally {
      this.incomingControlAborts.delete(requestId);
    }
  }

  private async evaluateCanUseTool(req: Record<string, unknown>): Promise<Record<string, unknown>> {
    const toolName = typeof req.tool_name === 'string' ? req.tool_name : '';
    const toolInput = asRecord(req.input);
    const toolUseId = typeof req.tool_use_id === 'string' ? req.tool_use_id : undefined;

    if (CLAUDE_DISALLOWED_SET.has(toolName)) {
      await this.sink.reportSubagentViolation?.(toolName);
      return {
        behavior: 'deny',
        message: 'Use dsh-nexus tools (nexus_spawn_peer / nexus_fork_peer / nexus_send) instead.',
      };
    }

    if (toolName.startsWith('mcp__dsh-nexus__') || toolName.startsWith('nexus_')) {
      return { behavior: 'allow', updatedInput: toolInput };
    }

    if (CLAUDE_WRITE_TOOLS.has(toolName)) {
      const targetPath =
        typeof toolInput.file_path === 'string'
          ? toolInput.file_path
          : typeof toolInput.notebook_path === 'string'
            ? toolInput.notebook_path
            : undefined;
      if (targetPath) {
        const check = this.options.leaseManager.checkWriteAccess(
          this.spec.nexusId,
          this.spec.cwd,
          this.spec.peerId,
          targetPath,
          true,
        );
        if (!check.allowed) {
          return { behavior: 'deny', message: check.reason };
        }
      }
    }

    if (toolName === 'AskUserQuestion' && this.sink.requestUserQuestion && Array.isArray(toolInput.questions)) {
      const mapped = (toolInput.questions as Array<Record<string, unknown>>).map((q, idx) => ({
        id: `q-${idx}`,
        header: typeof q.header === 'string' ? q.header : undefined,
        question: typeof q.question === 'string' ? q.question : '请回答',
        multiSelect: Boolean(q.multiSelect),
        options: Array.isArray(q.options)
          ? (q.options as Array<Record<string, unknown>>).map((o, oIdx) => ({
              id: typeof o.label === 'string' ? o.label : `opt-${oIdx}`,
              label: typeof o.label === 'string' ? o.label : String(o),
              description: typeof o.description === 'string' ? o.description : undefined,
            }))
          : [],
      }));
      const answers = await this.sink.requestUserQuestion(mapped);
      return { behavior: 'allow', updatedInput: { ...toolInput, answers } };
    }

    const outcome = await this.sink.requestApproval({
      toolName,
      callId: toolUseId,
      reason: JSON.stringify(toolInput),
    });
    return outcome === 'allowed-once'
      ? { behavior: 'allow', updatedInput: toolInput }
      : { behavior: 'deny', message: '用户在 DSH 审批栏拒绝了本次工具调用。' };
  }

  private handleStreamEvent(ev: Record<string, unknown>): void {
    if (ev.type === 'content_block_delta') {
      const delta = asRecord(ev.delta);
      if (delta.type === 'text_delta' && typeof delta.text === 'string') {
        this.sink.emit({ type: 'text-delta', text: delta.text });
      } else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
        this.sink.emit({ type: 'reasoning-delta', text: delta.thinking });
      }
    }
  }

  private handleAssistantMessage(message: Record<string, unknown>): void {
    const content = Array.isArray(message.content) ? message.content : [];
    for (const block of content) {
      const rec = asRecord(block);
      if (rec.type === 'tool_use' && typeof rec.id === 'string' && typeof rec.name === 'string') {
        if (!this.activeToolCalls.has(rec.id)) {
          this.activeToolCalls.add(rec.id);
          this.sink.emit({
            type: 'tool-call',
            callId: rec.id,
            name: rec.name,
            argumentsJson: JSON.stringify(rec.input ?? {}),
          });
        }
      }
    }
  }

  private handleUserToolResults(message: Record<string, unknown>): void {
    const content = Array.isArray(message.content) ? message.content : [];
    for (const block of content) {
      const rec = asRecord(block);
      if (rec.type === 'tool_result' && typeof rec.tool_use_id === 'string') {
        this.activeToolCalls.delete(rec.tool_use_id);
        const rawContent = rec.content;
        const text = typeof rawContent === 'string'
          ? rawContent
          : Array.isArray(rawContent)
            ? rawContent
                .map((c) => {
                  const cRec = asRecord(c);
                  return typeof cRec.text === 'string' ? cRec.text : JSON.stringify(c);
                })
                .join('\n')
            : JSON.stringify(rawContent ?? '');
        this.sink.emit({
          type: 'tool-result',
          callId: rec.tool_use_id,
          contentText: text,
          isError: Boolean(rec.is_error),
        });
      }
    }
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
