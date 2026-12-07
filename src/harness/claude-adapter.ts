import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import {
  query,
  type Options,
  type Query,
  type SDKUserMessage,
  type SpawnedProcess,
  type SpawnOptions,
} from '@anthropic-ai/claude-agent-sdk';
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
  getPermissionMode?: () => 'default' | 'acceptEdits' | 'bypassPermissions' | 'dontAsk';
  log?: { warn(msg: string): void; error(msg: string, err?: unknown): void };
}

/** 可撤回阻塞队列：确保 cancelTurn() 时先清空尚未被模型消费的 queued steer 消息。 */
class CancelSafeInputQueue implements AsyncIterable<SDKUserMessage> {
  private readonly items: SDKUserMessage[] = [];
  private waiter?: (result: IteratorResult<SDKUserMessage>) => void;
  private closed = false;

  push(item: SDKUserMessage): void {
    if (this.closed) return;
    if (this.waiter) {
      const resolve = this.waiter;
      this.waiter = undefined;
      resolve({ value: item, done: false });
      return;
    }
    this.items.push(item);
  }

  /** 在调用 query.interrupt() 前撤回尚未被模型读取的缓冲消息。 */
  drainPending(): SDKUserMessage[] {
    return this.items.splice(0, this.items.length);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.items.length = 0;
    if (this.waiter) {
      const resolve = this.waiter;
      this.waiter = undefined;
      resolve({ value: undefined as unknown as SDKUserMessage, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        if (this.items.length > 0) {
          return Promise.resolve({ value: this.items.shift()!, done: false });
        }
        if (this.closed) {
          return Promise.resolve({ value: undefined as unknown as SDKUserMessage, done: true });
        }
        return new Promise<IteratorResult<SDKUserMessage>>((resolve) => {
          this.waiter = resolve;
        });
      },
    };
  }
}

class LedgerTrackedClaudeProcess extends EventEmitter implements SpawnedProcess {
  readonly stdin;
  readonly stdout;
  killed = false;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  private readonly stderrTail = new TailRingBuffer(30);

  constructor(
    private readonly child: ChildProcess,
    private readonly peerId: string,
    private readonly ledger: ProcessLedger,
    private readonly log?: { warn(msg: string): void; error(msg: string, err?: unknown): void },
  ) {
    super();
    if (!child.stdin || !child.stdout) {
      throw new Error('Claude Code 子进程未提供 stdio 管道。');
    }
    this.stdin = child.stdin;
    this.stdout = child.stdout;
    child.stderr?.on('data', (chunk) => this.stderrTail.pushChunk(chunk));
    child.on('error', (err) => this.emit('error', err));
    child.on('exit', (code, signal) => {
      this.exitCode = code;
      this.signalCode = signal;
      if (typeof child.pid === 'number') {
        void this.ledger.removePid(child.pid).catch((err) => {
          this.log?.error('清理 Claude PID 账本失败', err);
        });
      }
      this.emit('exit', code, signal);
    });
  }

  getStderrSummary(): string {
    return this.stderrTail.summary();
  }

  kill(signal?: NodeJS.Signals): boolean {
    this.killed = true;
    return this.child.kill(signal ?? 'SIGTERM');
  }
}

/**
 * Anthropic Claude Code 原生适配器（基于 `@anthropic-ai/claude-agent-sdk`）：
 * - Layer 1: `disallowedTools` 硬剥离 Agent/Task/TeamCreate/SendMessage/Subagent/TaskOutput/TaskStop；
 * - Layer 2: `canUseTool` 再次拒绝禁用工具，对文件写工具强制校验内存文件锁，其余权限桥接 `ctx.approval`；
 * - MCP 注入: `alwaysLoad: true` 防止 Tool Search 折叠导致找不到 `nexus_*`；
 * - 原生 Fork: `{ resume: sourceHandle, forkSession: true }`（且持续保持 `canUseTool` 在线应对分叉权限重置）；
 * - 中断安全边界: `cancelTurn()` 先撤回尚未被读取的 pending steer 消息再调用 `query.interrupt()`。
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

  async probeAvailability(): Promise<HarnessAvailability> {
    return {
      harness: this.id,
      available: true,
      diagnostics: { protocol: 'Claude Agent SDK (Stream JSON)' },
    };
  }

  async listModels(): Promise<HarnessModelInfo[]> {
    return [
      { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
      { id: 'claude-opus-4-6', name: 'Claude Opus 4.6' },
      { id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5' },
    ];
  }

  async openSession(spec: HarnessLaunchSpec, sink: NormalizedEventSink): Promise<HarnessSession> {
    const session = new ClaudeHarnessSession(spec, sink, this.options);
    await session.open(spec.nativeHandle ? { resume: spec.nativeHandle, forkSession: false } : {});
    return session;
  }

  async forkSession(
    sourceHandle: string,
    spec: HarnessLaunchSpec,
    sink: NormalizedEventSink,
  ): Promise<HarnessSession> {
    const session = new ClaudeHarnessSession(spec, sink, this.options);
    await session.open({ resume: sourceHandle, forkSession: true });
    return session;
  }
}

class ClaudeHarnessSession implements HarnessSession {
  private readonly input = new CancelSafeInputQueue();
  private readonly abort = new AbortController();
  private activeQuery?: Query;
  private trackedProc?: LedgerTrackedClaudeProcess;
  private reader?: Promise<void>;
  private claudeSessionId: string | null = null;
  private activeTurn = false;
  private interrupted = false;
  private closing = false;
  private turnWaiter?: { resolve: () => void; reject: (err: Error) => void };
  private readonly activeToolCalls = new Set<string>();

  constructor(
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
    const sdkOptions: Options & Record<string, unknown> = {
      cwd: this.spec.cwd,
      env: { ...process.env },
      abortController: this.abort,
      persistSession: true,
      includePartialMessages: true,
      permissionMode,
      ...(permissionMode === 'bypassPermissions' ? { allowDangerouslySkipPermissions: true } : {}),
      ...(resumeOpts.resume ? { resume: resumeOpts.resume } : {}),
      ...(resumeOpts.forkSession ? { forkSession: true } : {}),
      ...(this.spec.model ? { model: this.spec.model } : {}),
      ...(this.spec.systemInstructions
        ? {
            systemPrompt: {
              type: 'preset' as const,
              preset: 'claude_code' as const,
              append: this.spec.systemInstructions,
            },
          }
        : {}),
      disallowedTools: [...CLAUDE_DISALLOWED_SUBAGENT_TOOLS],
      mcpServers: {
        'dsh-nexus': {
          type: 'http',
          url: this.spec.mcpEndpoint.url,
          headers: { Authorization: `Bearer ${this.spec.mcpEndpoint.callerToken}` },
          alwaysLoad: true,
        } as unknown as NonNullable<Options['mcpServers']>[string],
      },
      canUseTool: async (toolName, toolInput, extra) => {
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
          callId: extra.toolUseID,
          reason: JSON.stringify(toolInput),
        });
        return outcome === 'allowed-once'
          ? { behavior: 'allow', updatedInput: toolInput }
          : { behavior: 'deny', message: '用户在 DSH 审批栏拒绝了本次工具调用。' };
      },
      spawnClaudeCodeProcess: (spawnOpts) => this.spawnProcess(spawnOpts),
    };

    this.activeQuery = query({
      prompt: this.input,
      options: sdkOptions as Options,
    });
    this.reader = this.consumeStream(this.activeQuery);

    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.activeQuery.initializationResult(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('Claude Code SDK 初始化超时 (30s)。')), 30_000);
          timer.unref?.();
        }),
      ]);
    } catch (error) {
      await this.dispose();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async sendPrompt(input: NormalizedPrompt, signal: AbortSignal): Promise<void> {
    if (!this.activeQuery || this.closing) {
      throw new Error('Claude Code 会话已关闭。');
    }
    if (signal.aborted) {
      throw new Error('发送前请求已被取消。');
    }

    const onAbort = () => {
      void this.cancelTurn().catch((err) => this.options.log?.warn(`[claude] abort 触发取消失败: ${String(err)}`));
    };
    signal.addEventListener('abort', onAbort, { once: true });

    try {
      const done = new Promise<void>((resolveWait, rejectWait) => {
        this.turnWaiter = { resolve: resolveWait, reject: rejectWait };
      });
      this.activeTurn = true;
      this.sink.emit({ type: 'turn-started' });
      this.input.push({
        type: 'user',
        session_id: this.claudeSessionId ?? '',
        parent_tool_use_id: null,
        uuid: randomUUID(),
        message: { role: 'user', content: input.text },
      });
      await done;
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  async steerTurn(input: NormalizedPrompt): Promise<'accepted' | 'unavailable'> {
    if (!this.activeQuery || !this.activeTurn || this.closing) {
      return 'unavailable';
    }
    this.input.push({
      type: 'user',
      session_id: this.claudeSessionId ?? '',
      parent_tool_use_id: null,
      uuid: randomUUID(),
      message: { role: 'user', content: input.text },
    });
    return 'accepted';
  }

  async cancelTurn(): Promise<void> {
    if (!this.activeQuery || !this.activeTurn) return;
    // 源码级避坑：必须先撤回尚未被模型读取的缓冲 steer 消息，再执行 query.interrupt()。
    this.input.drainPending();
    this.interrupted = true;
    await this.activeQuery.interrupt().catch((err) => {
      this.options.log?.warn(`[claude] query.interrupt 失败：${String(err)}`);
    });
  }

  async dispose(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    const waiter = this.turnWaiter;
    this.turnWaiter = undefined;
    waiter?.reject(new Error('Claude Code 会话已关闭。'));
    this.input.close();
    this.activeQuery?.close();
    this.trackedProc?.kill('SIGTERM');
    await this.reader?.catch((err) => {
      this.options.log?.warn(`[claude] 读取流关闭异常：${String(err)}`);
    });
  }

  private spawnProcess(opts: SpawnOptions): SpawnedProcess {
    const child = spawn(opts.command, opts.args, {
      cwd: opts.cwd ?? this.spec.cwd,
      env: opts.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      signal: opts.signal,
      windowsHide: true,
    });
    if (typeof child.pid === 'number') {
      void this.options.processLedger
        .recordSpawn({
          pid: child.pid,
          peerId: this.spec.peerId,
          nexusId: this.spec.nexusId,
          harness: 'claude-code',
          command: opts.command,
          startedAtMs: Date.now(),
        })
        .catch((err) => {
          this.options.log?.error('写入 Claude PID 账本失败', err);
        });
    }
    this.trackedProc = new LedgerTrackedClaudeProcess(
      child,
      this.spec.peerId,
      this.options.processLedger,
      this.options.log,
    );
    return this.trackedProc;
  }

  private async consumeStream(stream: Query): Promise<void> {
    try {
      for await (const raw of stream) {
        if (this.closing) break;
        const msg = raw as unknown as Record<string, unknown>;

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
          this.turnWaiter?.resolve();
          this.turnWaiter = undefined;
        }
      }
    } catch (error) {
      if (!this.closing) {
        const tail = this.trackedProc?.getStderrSummary();
        const errMsg = `${error instanceof Error ? error.message : String(error)}${tail ? `\n${tail}` : ''}`;
        if (this.activeTurn) {
          this.activeTurn = false;
          this.sink.emit({ type: 'turn-completed', status: 'error', errorMessage: errMsg });
        }
        this.turnWaiter?.reject(new Error(errMsg));
        this.turnWaiter = undefined;
      }
    }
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
