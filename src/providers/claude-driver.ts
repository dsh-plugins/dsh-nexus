import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { createInterface, type Interface } from 'node:readline';
import { BridgeToolServer, type CapturedToolCall } from '../bridge/mcp-tool-bridge.js';
import { execCliFile, spawnCli } from '../cli/cli-spawn.js';
import { TailRingBuffer } from '../cli/line-rpc.js';
import type { DiscoveredCliModel } from '../shared/types.js';
import { classifyCliFailureCode, type GenerateOptions, type ToolSchema } from './dsh-llm-types.js';
import { asRecord, extractFirstLine, pickPositiveInt, pickStr, terminateChildProcess, type CliProbeResult, type DriverTurnContext } from './driver-types.js';
import {
  computeStableHash,
  computeToolsFingerprint,
  createStopSequenceFilter,
  extractSystemAndMessages,
  serializeGenerateOptions,
  serializeMessagesDelta,
} from './prompt-serializer.js';
import { CliSessionManager, type ManagedCliSession, type SessionTurnOutcome } from './session-manager.js';
import type { StreamChunkChannel } from './stream-emitter.js';

export const CLAUDE_BUILTIN_TOOLS_BLOCKLIST = [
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
  'Bash',
  'Read',
  'Edit',
  'Write',
  'MultiEdit',
  'NotebookEdit',
  'Glob',
  'Grep',
  'WebFetch',
  'WebSearch',
  'TodoWrite',
  'AskUserQuestion',
] as const;

export const FALLBACK_CLAUDE_MODELS: readonly DiscoveredCliModel[] = [
  { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
  {
    id: 'claude-opus-4-6',
    name: 'Claude Opus 4.6',
    reasoningEfforts: ['low', 'medium', 'high', 'max'],
    reasoningEffortOptions: [
      { id: 'low', name: 'Low' },
      { id: 'medium', name: 'Medium' },
      { id: 'high', name: 'High' },
      { id: 'max', name: 'Max' },
    ],
  },
  { id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5' },
];

export function resolveClaudeCommand(binPath?: string): string {
  const clean = binPath?.trim();
  return clean || 'claude';
}

function buildClaudeEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (!env.CLAUDE_CODE_ENTRYPOINT) {
    env.CLAUDE_CODE_ENTRYPOINT = 'sdk-ts';
  }
  delete env.NODE_OPTIONS;
  return env;
}

export async function probeClaudeCli(binPath?: string): Promise<CliProbeResult> {
  const command = resolveClaudeCommand(binPath);
  let version: string | undefined;
  let executable = command;
  try {
    const res = await execCliFile(command, ['--version'], { env: buildClaudeEnv(), timeout: 8_000 });
    version = extractFirstLine(res.stdout, res.stderr);
    executable = res.displayPath;
  } catch (err) {
    return {
      installed: false,
      executable,
      error: err instanceof Error ? err.message : String(err),
      models: [],
    };
  }

  try {
    const payload = await probeLiveClaudeInitialize(command);
    const parsed = parseClaudeInitializeModels(payload);
    if (parsed.models.length > 0) {
      return {
        installed: true,
        ...(version ? { version } : {}),
        executable,
        models: parsed.models,
      };
    }
    return {
      installed: true,
      ...(version ? { version } : {}),
      executable,
      error: 'Claude Code CLI initialize 未返回可用模型，已使用默认列表。',
      models: [...FALLBACK_CLAUDE_MODELS],
    };
  } catch (err) {
    return {
      installed: true,
      ...(version ? { version } : {}),
      executable,
      error: `实时探测 Claude 模型列表失败，已回退默认列表：${err instanceof Error ? err.message : String(err)}`,
      models: [...FALLBACK_CLAUDE_MODELS],
    };
  }
}

async function probeLiveClaudeInitialize(command: string): Promise<Record<string, unknown>> {
  const { child } = spawnCli(
    command,
    ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'],
    { cwd: tmpdir(), env: buildClaudeEnv() },
  );

  if (!child.stdin || !child.stdout) {
    await terminateChildProcess(child);
    throw new Error('Claude Code CLI 未提供 stdio 管道。');
  }

  const stderrTail = new TailRingBuffer(20);
  child.stderr?.on('data', (chunk) => stderrTail.pushChunk(chunk));
  child.stdin.on('error', () => {});

  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  try {
    const requestId = `probe-init-${randomUUID().slice(0, 8)}`;
    const responsePromise = new Promise<Record<string, unknown>>((resolvePromise, rejectPromise) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        rl.removeListener('line', onLine);
        child.removeListener('error', onError);
        child.removeListener('exit', onExit);
      };
      const finishResolve = (val: Record<string, unknown>) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolvePromise(val);
      };
      const finishReject = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectPromise(err);
      };
      const timer = setTimeout(() => {
        finishReject(new Error('Claude Code CLI initialize 模型查询超时 (10s)。'));
      }, 10_000);
      timer.unref?.();

      const onError = (err: Error) => finishReject(err);
      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        const tail = stderrTail.summary();
        finishReject(
          new Error(
            `Claude Code CLI 在返回 initialize 前退出 (code=${code ?? 'null'}, signal=${signal ?? 'null'})${tail ? `\n${tail}` : ''}`,
          ),
        );
      };
      const onLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          return;
        }
        if (msg.type === 'control_response') {
          const resp = asRecord(msg.response);
          if (resp.request_id !== requestId) return;
          if (resp.subtype === 'error') {
            finishReject(new Error(typeof resp.error === 'string' ? resp.error : 'Claude initialize 失败'));
            return;
          }
          finishResolve(asRecord(resp.response));
        }
      };

      rl.on('line', onLine);
      child.once('error', onError);
      child.once('exit', onExit);
    });

    child.stdin.write(
      `${JSON.stringify({
        type: 'control_request',
        request_id: requestId,
        request: { subtype: 'initialize' },
      })}\n`,
      'utf8',
    );
    return await responsePromise;
  } finally {
    rl.close();
    await terminateChildProcess(child);
  }
}

interface PendingControlRequest {
  readonly resolve: (val: Record<string, unknown>) => void;
  readonly reject: (err: Error) => void;
  readonly timer: NodeJS.Timeout;
}

interface ActiveClaudeTurn {
  readonly handleMessage: (msg: Record<string, unknown>) => void;
  readonly onBridgeToolCalls: (calls: readonly CapturedToolCall[]) => void;
  readonly onProcessFailure: (detail: string) => void;
  readonly onDisposed: () => void;
}

export interface ClaudeSessionInitOptions {
  readonly providerId: string;
  readonly sessionId: string;
  readonly sessionSignature: string;
  readonly command: string;
  readonly model: string;
  readonly reasoningEffort?: string;
  readonly systemPrompt: string;
  readonly tools?: readonly ToolSchema[];
}

export interface ClaudeTurnExecutionParams {
  readonly options: GenerateOptions;
  readonly userPrompt: string;
  readonly isContinuation: boolean;
  readonly timeoutMs: number;
  readonly emitter: StreamChunkChannel;
}

export function computeClaudeSessionSignature(params: {
  readonly binPath: string;
  readonly model: string;
  readonly reasoningEffort?: string;
  readonly systemPrompt: string;
  readonly tools?: readonly ToolSchema[];
}): string {
  return computeStableHash({
    driver: 'claude',
    binPath: params.binPath,
    model: params.model,
    reasoningEffort: params.reasoningEffort ?? '',
    systemPromptHash: computeStableHash(params.systemPrompt),
    toolsFingerprint: computeToolsFingerprint(params.tools),
  });
}

function createAbortError(message: string): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function handleTurnStartupError(
  err: unknown,
  signal: AbortSignal | undefined,
  emitter: StreamChunkChannel,
): void {
  if (emitter.hasEnded) return;
  if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
    const msg = err instanceof Error && err.message ? err.message : 'Claude request aborted';
    emitter.finishAborted(msg);
    return;
  }
  const msg = err instanceof Error ? err.message : String(err);
  const classified = classifyCliFailureCode(msg);
  emitter.finishError(classified.code, classified.message);
}

export class ClaudePersistentSession implements ManagedCliSession {
  readonly kind = 'claude' as const;
  readonly providerId: string;
  readonly sessionId: string;
  readonly sessionSignature: string;

  private readonly command: string;
  private readonly model: string;
  private readonly reasoningEffort: string | undefined;
  private readonly systemPrompt: string;
  private readonly tools: readonly ToolSchema[] | undefined;

  private bridge: BridgeToolServer | undefined;
  private child: ChildProcess | undefined;
  private rl: Interface | undefined;
  private readonly stderrTail = new TailRingBuffer(40);
  private readonly pendingControls = new Map<string, PendingControlRequest>();
  private activeTurn: ActiveClaudeTurn | undefined;

  private _remoteSessionId: string | undefined;
  private started = false;
  private exited = false;
  private disposed = false;
  private disposePromise: Promise<void> | undefined;

  constructor(init: ClaudeSessionInitOptions) {
    this.providerId = init.providerId;
    this.sessionId = init.sessionId;
    this.sessionSignature = init.sessionSignature;
    this.command = init.command;
    this.model = init.model;
    this.reasoningEffort = init.reasoningEffort;
    this.systemPrompt = init.systemPrompt;
    this.tools = init.tools && init.tools.length > 0 ? init.tools : undefined;
  }

  get remoteSessionId(): string | undefined {
    return this._remoteSessionId;
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  isAlive(): boolean {
    return (
      this.started
      && !this.disposed
      && !this.exited
      && !(this.bridge?.hasCapturedCalls())
      && Boolean(this.child)
      && this.child!.exitCode === null
      && this.child!.signalCode === null
      && Boolean(this.child!.stdin)
      && !this.child!.stdin!.destroyed
      && !this.child!.stdin!.writableEnded
    );
  }

  async start(signal?: AbortSignal, initTimeoutMs = 15_000): Promise<void> {
    if (this.disposed) {
      throw new Error('Claude session has already been disposed');
    }
    if (signal?.aborted) {
      throw createAbortError('Request aborted before starting Claude session');
    }

    try {
      if (this.tools) {
        const bridge = new BridgeToolServer(this.tools);
        this.bridge = bridge;
        await bridge.start();
        if (signal?.aborted) {
          throw createAbortError('Request aborted before spawning Claude CLI');
        }
        bridge
          .waitForCapturedCalls()
          .then((calls) => {
            if (calls.length > 0) {
              this.activeTurn?.onBridgeToolCalls(calls);
            }
          })
          .catch(() => {});
      }

      const mcpConfig = JSON.stringify({
        mcpServers: this.bridge
          ? {
              dsh_bridge: {
                type: 'http',
                url: this.bridge.url,
                headers: { Authorization: `Bearer ${this.bridge.token}` },
                alwaysLoad: true,
              },
            }
          : {},
      });

      const args: string[] = [
        '-p',
        '--output-format',
        'stream-json',
        '--verbose',
        '--input-format',
        'stream-json',
        '--include-partial-messages',
        '--permission-prompt-tool=stdio',
        '--tools',
        '',
        '--disallowedTools',
        CLAUDE_BUILTIN_TOOLS_BLOCKLIST.join(','),
        '--strict-mcp-config',
        '--mcp-config',
        mcpConfig,
        '--model',
        this.model,
      ];
      if (this.reasoningEffort) {
        args.push('--effort', this.reasoningEffort);
      }

      const child = spawnCli(this.command, args, { cwd: tmpdir(), env: buildClaudeEnv() }).child;
      this.child = child;
      if (!child.stdin || !child.stdout) {
        throw new Error('Claude Code CLI 未提供 stdio 管道。');
      }

      child.stdin.on('error', () => {});
      child.stderr?.on('data', (chunk) => this.stderrTail.pushChunk(chunk));

      child.on('error', (err) => {
        this.exited = true;
        if (this.disposed) return;
        const tail = this.stderrTail.summary();
        const detail = `Claude Code CLI 启动失败: ${err.message}${tail ? `\n${tail}` : ''}`;
        this.failPendingControls(new Error(detail));
        this.activeTurn?.onProcessFailure(detail);
      });

      child.on('exit', (code, exitSignal) => {
        this.exited = true;
        if (this.disposed) return;
        const tail = this.stderrTail.summary();
        const detail = `Claude Code CLI 意外退出 (code=${code ?? 'null'}, signal=${exitSignal ?? 'null'})${tail ? `\n${tail}` : ''}`;
        this.failPendingControls(new Error(detail));
        this.activeTurn?.onProcessFailure(detail);
      });

      this.rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
      this.rl.on('line', (line) => this.handleStdoutLine(line));

      await this.sendControlRequest(
        {
          subtype: 'initialize',
          ...(this.systemPrompt ? { systemPrompt: this.systemPrompt } : {}),
        },
        initTimeoutMs,
        signal,
      );

      this.started = true;
    } catch (err) {
      const tail = this.stderrTail.summary();
      await this.dispose();
      if (err instanceof Error && err.name === 'AbortError') {
        throw err;
      }
      const msg = err instanceof Error ? err.message : String(err);
      const combined = tail && !msg.includes(tail) ? `${msg}\n${tail}` : msg;
      throw new Error(combined);
    }
  }

  async executeTurn(params: ClaudeTurnExecutionParams): Promise<SessionTurnOutcome> {
    const { options, userPrompt, isContinuation, timeoutMs, emitter } = params;

    if (options.signal?.aborted) {
      emitter.finishAborted('Request aborted before starting Claude turn');
      return { keepSession: false };
    }
    if (!this.isAlive()) {
      emitter.finishError('TRANSPORT', 'Claude Code CLI 会话已断开。');
      return { keepSession: false };
    }
    if (this.activeTurn) {
      emitter.finishError('TRANSPORT', 'Claude Code CLI 会话已有进行中的轮次。');
      return { keepSession: false };
    }

    const stopFilter = createStopSequenceFilter(options.stop);
    let streamedAnyText = false;
    let keepSession = false;
    let settled = false;

    let resolveTurnDone!: () => void;
    const turnDone = new Promise<void>((resolve) => {
      resolveTurnDone = resolve;
    });

    const finishTurn = (keep: boolean) => {
      if (settled) return;
      settled = true;
      keepSession = keep;
      resolveTurnDone();
    };

    const onAbort = () => {
      this.sendBestEffortInterrupt();
      emitter.finishAborted('Request aborted by caller');
      finishTurn(false);
    };

    const timeoutTimer = setTimeout(() => {
      this.sendBestEffortInterrupt();
      emitter.finishError('TIMEOUT', `Claude request timed out after ${timeoutMs}ms`);
      finishTurn(false);
    }, timeoutMs);
    timeoutTimer.unref?.();

    const turn: ActiveClaudeTurn = {
      onBridgeToolCalls: (calls) => {
        if (!emitter.hasEnded && calls.length > 0) {
          emitter.emitToolCalls(calls);
          emitter.finishToolCalls();
          this.sendBestEffortInterrupt();
          finishTurn(false);
        }
      },
      onProcessFailure: (detail) => {
        if (!emitter.hasEnded) {
          const classified = classifyCliFailureCode(detail);
          emitter.finishError(classified.code, classified.message);
        }
        finishTurn(false);
      },
      onDisposed: () => {
        if (!emitter.hasEnded) {
          emitter.finishAborted('Claude session disposed');
        }
        finishTurn(false);
      },
      handleMessage: (msg) => {
        if (emitter.hasEnded) return;

        if (msg.type === 'stream_event') {
          const ev = asRecord(msg.event);
          if (ev.type === 'content_block_delta') {
            const delta = asRecord(ev.delta);
            if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
              emitter.pushReasoningDelta(delta.thinking);
            } else if (delta.type === 'text_delta' && typeof delta.text === 'string') {
              streamedAnyText = true;
              const filtered = stopFilter.push(delta.text);
              if (filtered.emit) emitter.pushTextDelta(filtered.emit);
              if (filtered.hitStop) {
                this.sendBestEffortInterrupt();
                emitter.finishStop();
                finishTurn(false);
              }
            }
          }
          return;
        }

        if (msg.type === 'assistant' && this.bridge) {
          const message = asRecord(msg.message);
          const content = Array.isArray(message.content) ? message.content : [];
          const rawToolUses: Array<{ id?: string; name: string; arguments: unknown }> = [];
          for (const block of content) {
            const rec = asRecord(block);
            if (rec.type === 'tool_use' && typeof rec.name === 'string') {
              rawToolUses.push({
                id: typeof rec.id === 'string' ? rec.id : undefined,
                name: rec.name,
                arguments: rec.input ?? {},
              });
            }
          }
          if (rawToolUses.length > 0 && !this.bridge.hasCapturedCalls()) {
            const captured = this.bridge.recordExternalCapture(rawToolUses);
            if (captured.length > 0) {
              emitter.emitToolCalls(captured);
              emitter.finishToolCalls();
              this.sendBestEffortInterrupt();
              finishTurn(false);
              return;
            }
          }
          return;
        }

        if (msg.type === 'result') {
          // result.usage reports per-turn incremental token counts (result.modelUsage is cumulative).
          const usage = asRecord(msg.usage);
          const inputTokens = typeof usage.input_tokens === 'number' ? usage.input_tokens : 0;
          const outputTokens = typeof usage.output_tokens === 'number' ? usage.output_tokens : 0;
          const cacheRead =
            typeof usage.cache_read_input_tokens === 'number' ? usage.cache_read_input_tokens : undefined;
          const cacheWrite =
            typeof usage.cache_creation_input_tokens === 'number' ? usage.cache_creation_input_tokens : undefined;
          if (typeof usage.input_tokens === 'number' || typeof usage.output_tokens === 'number') {
            emitter.setUsage({
              inputTokens,
              outputTokens,
              ...(cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {}),
              ...(cacheWrite !== undefined ? { cacheWriteTokens: cacheWrite } : {}),
            });
          }

          if (emitter.hasEnded) {
            finishTurn(false);
            return;
          }
          if (this.bridge?.hasCapturedCalls()) {
            emitter.emitToolCalls(this.bridge.getCapturedCalls());
            emitter.finishToolCalls();
            finishTurn(false);
            return;
          }

          const terminalReason = typeof msg.terminal_reason === 'string' ? msg.terminal_reason : '';
          const isAborted =
            terminalReason === 'aborted_streaming'
            || terminalReason === 'aborted_tools'
            || Boolean(options.signal?.aborted);
          if (isAborted) {
            emitter.finishAborted('Claude turn aborted');
            finishTurn(false);
            return;
          }

          const isError = msg.subtype !== 'success' || Boolean(msg.is_error);
          if (isError) {
            const errors = Array.isArray(msg.errors) ? msg.errors.map(String).join('\n') : '';
            const detail = errors || (typeof msg.result === 'string' ? msg.result : 'Claude 执行失败');
            const classified = classifyCliFailureCode(detail);
            emitter.finishError(classified.code, classified.message);
            finishTurn(false);
            return;
          }

          let hitStopInResult = false;
          if (!streamedAnyText && typeof msg.result === 'string' && msg.result) {
            const filtered = stopFilter.push(msg.result);
            if (filtered.emit) emitter.pushTextDelta(filtered.emit);
            hitStopInResult = filtered.hitStop;
          }
          if (!hitStopInResult) {
            const flushed = stopFilter.flush();
            if (flushed) emitter.pushTextDelta(flushed);
          }
          emitter.finishStop();

          const summary = emitter.getEmittedSummary();
          const cleanStop =
            !hitStopInResult
            && summary.finishKind === 'stop'
            && !emitter.hasEmittedToolCalls;
          finishTurn(cleanStop);
        }
      },
    };

    this.activeTurn = turn;
    options.signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const wrote = this.writeJsonLine({
        type: 'user',
        session_id: isContinuation ? (this._remoteSessionId ?? '') : '',
        parent_tool_use_id: null,
        uuid: randomUUID(),
        message: { role: 'user', content: userPrompt },
      });
      if (!wrote) {
        emitter.finishError('TRANSPORT', '无法向 Claude Code CLI stdin 写入请求。');
        finishTurn(false);
      }

      await turnDone;
    } finally {
      clearTimeout(timeoutTimer);
      options.signal?.removeEventListener('abort', onAbort);
      if (this.activeTurn === turn) {
        this.activeTurn = undefined;
      }
    }

    if (keepSession && this.isAlive()) {
      const summary = emitter.getEmittedSummary();
      return {
        keepSession: true,
        assistantOutput: {
          text: summary.text,
          toolCallIds: summary.toolCallIds,
        },
      };
    }

    return { keepSession: false };
  }

  async dispose(): Promise<void> {
    if (this.disposePromise) {
      return this.disposePromise;
    }
    this.disposed = true;
    this.disposePromise = (async () => {
      this.failPendingControls(new Error('Claude session closed'));
      if (this.activeTurn) {
        const active = this.activeTurn;
        this.activeTurn = undefined;
        active.onDisposed();
      }
      this.rl?.close();
      this.rl = undefined;
      const child = this.child;
      this.child = undefined;
      await terminateChildProcess(child);
      const bridge = this.bridge;
      this.bridge = undefined;
      await bridge?.stop();
    })();
    return this.disposePromise;
  }

  private writeJsonLine(payload: unknown): boolean {
    if (!this.child?.stdin || this.child.stdin.destroyed || this.child.stdin.writableEnded) {
      return false;
    }
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
    return true;
  }

  private sendControlRequest(
    request: Record<string, unknown>,
    reqTimeoutMs: number,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (signal?.aborted) {
      return Promise.reject(createAbortError('Request aborted before sending Claude control_request'));
    }
    const requestId = randomUUID();
    return new Promise((resolveReq, rejectReq) => {
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        if (!this.pendingControls.delete(requestId)) return;
        cleanup();
        rejectReq(createAbortError('Request aborted during Claude control_request'));
      };
      const timer = setTimeout(() => {
        if (!this.pendingControls.delete(requestId)) return;
        cleanup();
        rejectReq(new Error(`Claude control_request (${String(request.subtype ?? 'unknown')}) timed out`));
      }, reqTimeoutMs);
      timer.unref?.();

      signal?.addEventListener('abort', onAbort, { once: true });
      this.pendingControls.set(requestId, {
        resolve: (val) => {
          cleanup();
          resolveReq(val);
        },
        reject: (err) => {
          cleanup();
          rejectReq(err);
        },
        timer,
      });

      const wrote = this.writeJsonLine({
        type: 'control_request',
        request_id: requestId,
        request,
      });
      if (!wrote && this.pendingControls.delete(requestId)) {
        cleanup();
        rejectReq(new Error('Claude CLI stdin is not writable'));
      }
    });
  }

  private sendBestEffortInterrupt(): void {
    void this.sendControlRequest({ subtype: 'interrupt' }, 2_000).catch(() => {});
  }

  private failPendingControls(err: Error): void {
    for (const [reqId, pending] of this.pendingControls.entries()) {
      this.pendingControls.delete(reqId);
      pending.reject(err);
    }
  }

  private handleIncomingControlRequest(msg: Record<string, unknown>): void {
    const requestId = typeof msg.request_id === 'string' ? msg.request_id : '';
    const req = asRecord(msg.request);
    if (!requestId) return;

    if (req.subtype === 'can_use_tool') {
      const toolName = typeof req.tool_name === 'string' ? req.tool_name : '';
      const toolInput = asRecord(req.input);
      const toolUseId = typeof req.tool_use_id === 'string' ? req.tool_use_id : undefined;

      const isBridged = Boolean(this.bridge?.resolveOriginalToolName(toolName));
      const decision = isBridged
        ? { behavior: 'allow', updatedInput: toolInput, ...(toolUseId ? { toolUseID: toolUseId } : {}) }
        : {
            behavior: 'deny',
            message: 'Built-in CLI tools are disabled in DSH provider mode; use dsh_bridge tools only.',
          };
      this.writeJsonLine({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: requestId,
          response: decision,
        },
      });
      return;
    }

    this.writeJsonLine({
      type: 'control_response',
      response: {
        subtype: 'error',
        request_id: requestId,
        error: `Unsupported control_request subtype: ${String(req.subtype ?? 'unknown')}`,
      },
    });
  }

  private handleStdoutLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }

    if (msg.type === 'control_response') {
      const resp = asRecord(msg.response);
      const reqId = typeof resp.request_id === 'string' ? resp.request_id : '';
      const pending = this.pendingControls.get(reqId);
      if (!pending) return;
      this.pendingControls.delete(reqId);
      if (resp.subtype === 'success') {
        pending.resolve(asRecord(resp.response));
      } else {
        pending.reject(
          new Error(typeof resp.error === 'string' ? resp.error : 'Claude CLI control_request 返回失败。'),
        );
      }
      return;
    }

    if (msg.type === 'control_request') {
      this.handleIncomingControlRequest(msg);
      return;
    }

    const incomingSessionId = pickStr(msg.session_id);
    if (incomingSessionId && (msg.type === 'system' || msg.type === 'result' || !this._remoteSessionId)) {
      this._remoteSessionId = incomingSessionId;
    }

    this.activeTurn?.handleMessage(msg);
  }
}

export async function runClaudeStreamTurn(
  options: GenerateOptions,
  binPath: string | undefined,
  timeoutMs: number,
  emitter: StreamChunkChannel,
  turnContext?: DriverTurnContext,
): Promise<void> {
  if (options.signal?.aborted) {
    emitter.finishAborted('Request aborted before starting Claude turn');
    return;
  }

  const command = resolveClaudeCommand(binPath);
  const initTimeoutMs = Math.min(15_000, Math.max(1_000, timeoutMs));
  const sessionManager = turnContext?.sessionManager;

  const runEphemeral = async (): Promise<void> => {
    const serialized = serializeGenerateOptions(options);
    const session = new ClaudePersistentSession({
      providerId: options.provider,
      sessionId: options.sessionId?.trim() || '',
      sessionSignature: '',
      command,
      model: options.model,
      reasoningEffort: options.reasoningEffort,
      systemPrompt: serialized.systemPrompt,
      tools: serialized.hasTools ? options.tools : undefined,
    });
    try {
      await session.start(options.signal, initTimeoutMs);
      await session.executeTurn({
        options,
        userPrompt: serialized.userPrompt,
        isContinuation: false,
        timeoutMs,
        emitter,
      });
    } catch (err) {
      handleTurnStartupError(err, options.signal, emitter);
    } finally {
      await session.dispose();
    }
  };

  if (!sessionManager) {
    await runEphemeral();
    return;
  }

  const shouldIsolate = CliSessionManager.shouldIsolate(options);
  const extracted = shouldIsolate
    ? undefined
    : extractSystemAndMessages(options, { includeToolBridgeDirective: true });
  const sessionSignature = extracted
    ? computeClaudeSessionSignature({
        binPath: command,
        model: options.model,
        reasoningEffort: options.reasoningEffort,
        systemPrompt: extracted.systemPrompt,
        tools: options.tools,
      })
    : '';

  try {
    await sessionManager.runWithSession<ClaudePersistentSession>({
      kind: 'claude',
      options,
      sessionSignature,
      createSession: async () => {
        const currentExtracted =
          extracted ?? extractSystemAndMessages(options, { includeToolBridgeDirective: true });
        const session = new ClaudePersistentSession({
          providerId: options.provider,
          sessionId: options.sessionId!.trim(),
          sessionSignature,
          command,
          model: options.model,
          reasoningEffort: options.reasoningEffort,
          systemPrompt: currentExtracted.systemPrompt,
          tools: currentExtracted.hasTools ? options.tools : undefined,
        });
        await session.start(options.signal, initTimeoutMs);
        return session;
      },
      runTurn: async ({ session, mode, deltaMessages }) => {
        const isContinuation = mode !== 'cold';
        const userPrompt = serializeMessagesDelta(deltaMessages, { isContinuation });
        return session.executeTurn({
          options,
          userPrompt,
          isContinuation,
          timeoutMs,
          emitter,
        });
      },
      runEphemeral,
    });
  } catch (err) {
    handleTurnStartupError(err, options.signal, emitter);
  }
}

export function parseClaudeInitializeModels(payload: Record<string, unknown>): {
  models: DiscoveredCliModel[];
  defaultModelId?: string;
} {
  // Never inspect or expose payload.account; read only models[] metadata.
  const rawModels = Array.isArray(payload.models) ? payload.models : [];
  let defaultEntry: Record<string, unknown> | undefined;
  let defaultResolvedModel: string | undefined;

  for (const item of rawModels) {
    const rec = asRecord(item);
    if (pickStr(rec.value) === 'default') {
      defaultEntry = rec;
      defaultResolvedModel = pickStr(rec.resolvedModel);
      break;
    }
  }

  const models: DiscoveredCliModel[] = [];
  const seen = new Set<string>();
  let defaultModelId: string | undefined;

  for (const item of rawModels) {
    const rec = asRecord(item);
    const value = pickStr(rec.value, rec.id);
    if (!value || value === 'default' || seen.has(value)) continue;
    seen.add(value);

    const resolvedModel = pickStr(rec.resolvedModel);
    const displayName = pickStr(rec.displayName, rec.name);
    const name = displayName || resolvedModel || value;
    const rawDescription = pickStr(rec.description);
    const description =
      rawDescription || (resolvedModel && resolvedModel !== value ? resolvedModel : undefined);
    const contextWindow = pickPositiveInt(rec.contextWindow, rec.maxContextTokens, rec.context_window);

    const efforts = Array.isArray(rec.supportedEffortLevels)
      ? [...new Set(
          rec.supportedEffortLevels
            .filter((lvl): lvl is string => typeof lvl === 'string' && lvl.trim().length > 0)
            .map((lvl) => lvl.trim()),
        )]
      : [];

    const matchesDefault =
      !defaultModelId
      && Boolean(defaultResolvedModel)
      && (resolvedModel === defaultResolvedModel || value === defaultResolvedModel);
    if (matchesDefault) {
      defaultModelId = value;
    }

    models.push({
      id: value,
      name,
      ...(description ? { description } : {}),
      ...(matchesDefault ? { isDefault: true } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(efforts.length > 0
        ? {
            reasoningEfforts: efforts,
            reasoningEffortOptions: efforts.map((id) => ({ id })),
          }
        : {}),
    });
  }

  if (models.length === 0 && defaultEntry && defaultResolvedModel) {
    const efforts = Array.isArray(defaultEntry.supportedEffortLevels)
      ? [...new Set(
          defaultEntry.supportedEffortLevels
            .filter((lvl): lvl is string => typeof lvl === 'string' && lvl.trim().length > 0)
            .map((lvl) => lvl.trim()),
        )]
      : [];
    const name = pickStr(defaultEntry.displayName) || defaultResolvedModel;
    models.push({
      id: defaultResolvedModel,
      name,
      isDefault: true,
      ...(efforts.length > 0
        ? {
            reasoningEfforts: efforts,
            reasoningEffortOptions: efforts.map((id) => ({ id })),
          }
        : {}),
    });
    defaultModelId = defaultResolvedModel;
  }

  return {
    models,
    ...(defaultModelId ? { defaultModelId } : {}),
  };
}
