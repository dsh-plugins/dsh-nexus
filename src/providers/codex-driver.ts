import type { ChildProcess } from 'node:child_process';
import { tmpdir } from 'node:os';
import { BridgeToolServer, type CapturedToolCall } from '../bridge/mcp-tool-bridge.js';
import { execCliFile, spawnCli } from '../cli/cli-spawn.js';
import { LineRpcChannel, TailRingBuffer, type JsonRpcMessage } from '../cli/line-rpc.js';
import type { DiscoveredCliModel, DiscoveredReasoningEffort } from '../shared/types.js';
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

export const FALLBACK_CODEX_MODELS: readonly DiscoveredCliModel[] = [
  {
    id: 'gpt-5.4',
    name: 'GPT-5.4',
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
    reasoningEffortOptions: [
      { id: 'low', name: 'Low' },
      { id: 'medium', name: 'Medium' },
      { id: 'high', name: 'High' },
      { id: 'xhigh', name: 'XHigh' },
    ],
    defaultReasoningEffort: 'medium',
  },
  {
    id: 'gpt-5.3-codex',
    name: 'GPT-5.3 Codex',
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
    reasoningEffortOptions: [
      { id: 'low', name: 'Low' },
      { id: 'medium', name: 'Medium' },
      { id: 'high', name: 'High' },
      { id: 'xhigh', name: 'XHigh' },
    ],
    defaultReasoningEffort: 'medium',
  },
  {
    id: 'gpt-5-codex',
    name: 'GPT-5 Codex',
    reasoningEfforts: ['low', 'medium', 'high'],
    reasoningEffortOptions: [
      { id: 'low', name: 'Low' },
      { id: 'medium', name: 'Medium' },
      { id: 'high', name: 'High' },
    ],
    defaultReasoningEffort: 'medium',
  },
];

export function resolveCodexCommand(binPath?: string): string {
  const clean = binPath?.trim();
  return clean || 'codex';
}

export async function probeCodexCli(binPath?: string): Promise<CliProbeResult> {
  const command = resolveCodexCommand(binPath);
  let version: string | undefined;
  let executable = command;
  try {
    const res = await execCliFile(command, ['--version'], { env: process.env, timeout: 8_000 });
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
    const items = await probeLiveCodexModels(command);
    const models = parseCodexModelList(items);
    if (models.length > 0) {
      return {
        installed: true,
        ...(version ? { version } : {}),
        executable,
        models,
      };
    }
    return {
      installed: true,
      ...(version ? { version } : {}),
      executable,
      error: 'codex app-server model/list 未返回模型，已使用默认列表。',
      models: [...FALLBACK_CODEX_MODELS],
    };
  } catch (err) {
    return {
      installed: true,
      ...(version ? { version } : {}),
      executable,
      error: `实时探测 Codex 模型列表失败，已回退默认列表：${err instanceof Error ? err.message : String(err)}`,
      models: [...FALLBACK_CODEX_MODELS],
    };
  }
}

async function probeLiveCodexModels(command: string): Promise<unknown[]> {
  const args = [
    'app-server',
    '--stdio',
    '-c',
    'features.multi_agent=false',
    '-c',
    'features.multi_agent_v2=false',
  ];
  const { child } = spawnCli(command, args, {
    cwd: tmpdir(),
    env: process.env,
  });

  if (!child.stdin || !child.stdout) {
    await terminateChildProcess(child);
    throw new Error('codex app-server 未提供标准输入输出流。');
  }

  const stderrTail = new TailRingBuffer(20);
  child.stderr?.on('data', (chunk) => stderrTail.pushChunk(chunk));
  child.stdin.on('error', () => {});

  let rpc: LineRpcChannel | undefined;
  let onExit: ((code: number | null, signal: NodeJS.Signals | null) => void) | undefined;
  let onError: ((err: Error) => void) | undefined;

  try {
    const earlyExit = new Promise<never>((_resolve, reject) => {
      onError = (err) => reject(err);
      onExit = (code, signal) => {
        const tail = stderrTail.summary();
        reject(
          new Error(
            `codex app-server 在返回 model/list 前退出 (code=${code ?? 'null'}, signal=${signal ?? 'null'})${tail ? `\n${tail}` : ''}`,
          ),
        );
      };
      child.once('error', onError);
      child.once('exit', onExit);
    });

    rpc = new LineRpcChannel(child.stdout, child.stdin, () => {}, () => {});

    await Promise.race([
      rpc.request(
        'initialize',
        {
          clientInfo: { name: 'dsh-nexus', title: 'DSH Nexus Providers', version: '0.1.1' },
          capabilities: { experimentalApi: true },
        },
        8_000,
      ),
      earlyExit,
    ]);
    rpc.notify('initialized', {});

    const allItems: unknown[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 5; page += 1) {
      const res = await Promise.race([
        rpc.request('model/list', { limit: 100, ...(cursor ? { cursor } : {}) }, 8_000),
        earlyExit,
      ]);
      const rec = asRecord(res);
      const batch = Array.isArray(rec.data)
        ? rec.data
        : Array.isArray(rec.models)
          ? rec.models
          : [];
      allItems.push(...batch);
      const next = typeof rec.nextCursor === 'string' && rec.nextCursor.trim() ? rec.nextCursor.trim() : undefined;
      if (!next || batch.length === 0) break;
      cursor = next;
    }

    return allItems;
  } finally {
    if (onError) child.removeListener('error', onError);
    if (onExit) child.removeListener('exit', onExit);
    rpc?.close();
    await terminateChildProcess(child);
  }
}

const CODEX_APP_SERVER_ARGS = [
  'app-server',
  '--stdio',
  '-c',
  'features.multi_agent=false',
  '-c',
  'features.multi_agent_v2=false',
] as const;

interface CodexActiveTurnHandler {
  onNotification(method: string, params: Record<string, unknown>): void;
  onBridgeToolCalls(calls: readonly CapturedToolCall[]): void;
  onProcessError(err: Error): void;
  onProcessExit(code: number | null, signal: NodeJS.Signals | null): void;
}

export function buildCodexSessionSignature(params: {
  readonly binPath?: string;
  readonly model: string;
  readonly systemPrompt: string;
  readonly tools?: readonly ToolSchema[];
}): string {
  return computeStableHash({
    kind: 'codex',
    binPath: resolveCodexCommand(params.binPath),
    model: params.model,
    systemHash: computeStableHash(params.systemPrompt),
    toolsFingerprint: computeToolsFingerprint(params.tools),
  });
}

function handleCodexServerRequest(
  rpc: LineRpcChannel,
  id: string | number,
  method: string,
  params: Record<string, unknown>,
): void {
  if (
    method === 'item/commandExecution/requestApproval'
    || method === 'item/fileChange/requestApproval'
  ) {
    rpc.replyResult(id, { decision: 'decline' });
    return;
  }
  if (method === 'item/permissions/requestApproval') {
    rpc.replyResult(id, { permissions: {}, scope: 'turn' });
    return;
  }
  if (method === 'mcpServer/elicitation/request') {
    const serverName = typeof params.serverName === 'string' ? params.serverName : '';
    rpc.replyResult(id, {
      action: serverName === 'dsh_bridge' || serverName === 'dsh-bridge' ? 'accept' : 'decline',
    });
    return;
  }
  rpc.replyError(id, -32601, `Unsupported server request: ${method}`);
}

export interface CreateCodexSessionParams {
  readonly providerId: string;
  readonly sessionId: string;
  readonly sessionSignature: string;
  readonly binPath?: string;
  readonly model: string;
  readonly systemPrompt: string;
  readonly tools?: readonly ToolSchema[];
  readonly reasoningEffort?: string;
  readonly includeThreadReasoningEffort?: boolean;
  readonly startupTimeoutMs: number;
  readonly signal?: AbortSignal;
}

export interface CodexRunTurnParams {
  readonly options: GenerateOptions;
  readonly promptText: string;
  readonly timeoutMs: number;
  readonly emitter: StreamChunkChannel;
}

export class CodexPersistentSession implements ManagedCliSession {
  readonly kind = 'codex' as const;
  readonly providerId: string;
  readonly sessionId: string;
  readonly remoteSessionId: string;
  readonly pid: number | undefined;
  readonly sessionSignature: string;

  private readonly child: ChildProcess;
  private readonly rpc: LineRpcChannel;
  private readonly bridge: BridgeToolServer | undefined;
  private readonly stderrTail: TailRingBuffer;

  private activeTurnHandler: CodexActiveTurnHandler | undefined;
  private disposed = false;
  private exited = false;
  private rpcClosed = false;
  private disposePromise: Promise<void> | undefined;

  private constructor(params: {
    providerId: string;
    sessionId: string;
    remoteSessionId: string;
    sessionSignature: string;
    child: ChildProcess;
    rpc: LineRpcChannel;
    bridge: BridgeToolServer | undefined;
    stderrTail: TailRingBuffer;
  }) {
    this.providerId = params.providerId;
    this.sessionId = params.sessionId;
    this.remoteSessionId = params.remoteSessionId;
    this.pid = params.child.pid;
    this.sessionSignature = params.sessionSignature;
    this.child = params.child;
    this.rpc = params.rpc;
    this.bridge = params.bridge;
    this.stderrTail = params.stderrTail;

    this.child.stdout?.once('close', () => {
      this.rpcClosed = true;
    });
    this.child.on('error', (err) => {
      this.exited = true;
      this.activeTurnHandler?.onProcessError(err);
    });
    this.child.on('exit', (code, signal) => {
      this.exited = true;
      this.activeTurnHandler?.onProcessExit(code, signal);
    });

    if (this.bridge) {
      this.bridge
        .waitForCapturedCalls()
        .then((calls) => {
          this.activeTurnHandler?.onBridgeToolCalls(calls);
        })
        .catch(() => {});
    }
  }

  static async create(params: CreateCodexSessionParams): Promise<CodexPersistentSession> {
    if (params.signal?.aborted) {
      const err = new Error('Request aborted before spawning Codex CLI');
      err.name = 'AbortError';
      throw err;
    }

    const command = resolveCodexCommand(params.binPath);
    const bridge = params.tools && params.tools.length > 0 ? new BridgeToolServer(params.tools) : undefined;
    const stderrTail = new TailRingBuffer(40);
    const rpcTimeoutMs = Math.max(100, Math.min(15_000, params.startupTimeoutMs));

    let child: ChildProcess | undefined;
    let rpc: LineRpcChannel | undefined;
    let sessionRef: CodexPersistentSession | undefined;
    let onAbort: (() => void) | undefined;
    let onStartupError: ((err: Error) => void) | undefined;
    let onStartupExit: ((code: number | null, signal: NodeJS.Signals | null) => void) | undefined;

    try {
      if (bridge) {
        await bridge.start();
        if (params.signal?.aborted) {
          const err = new Error('Request aborted before spawning Codex CLI');
          err.name = 'AbortError';
          throw err;
        }
      }

      child = spawnCli(command, [...CODEX_APP_SERVER_ARGS], { cwd: tmpdir(), env: process.env }).child;
      if (!child.stdin || !child.stdout) {
        throw new Error('codex app-server 未提供标准输入输出流。');
      }

      child.stdin.on('error', () => {});
      child.stderr?.on('data', (chunk) => stderrTail.pushChunk(chunk));

      const startupInterrupt = new Promise<never>((_resolve, reject) => {
        onStartupError = (err) => {
          const tail = stderrTail.summary();
          reject(new Error(`Codex CLI 启动失败: ${err.message}${tail ? `\n${tail}` : ''}`));
        };
        onStartupExit = (code, signal) => {
          const tail = stderrTail.summary();
          reject(
            new Error(
              `Codex CLI 意外退出 (code=${code ?? 'null'}, signal=${signal ?? 'null'})${tail ? `\n${tail}` : ''}`,
            ),
          );
        };
        onAbort = () => {
          const err = new Error('Request aborted while starting Codex session');
          err.name = 'AbortError';
          reject(err);
        };
        child!.once('error', onStartupError);
        child!.once('exit', onStartupExit);
        params.signal?.addEventListener('abort', onAbort, { once: true });
      });
      startupInterrupt.catch(() => {});

      rpc = new LineRpcChannel(
        child.stdout,
        child.stdin,
        (msg) => {
          if (sessionRef) {
            sessionRef.handleRpcMessage(msg);
            return;
          }
          if (msg.method && msg.id !== undefined && rpc) {
            handleCodexServerRequest(rpc, msg.id, msg.method, asRecord(msg.params));
          }
        },
        () => {},
      );

      await Promise.race([
        rpc.request(
          'initialize',
          {
            clientInfo: { name: 'dsh-nexus', title: 'DSH Nexus Providers', version: '0.1.1' },
            capabilities: { experimentalApi: true },
          },
          rpcTimeoutMs,
        ),
        startupInterrupt,
      ]);
      rpc.notify('initialized', {});

      const threadConfig: Record<string, unknown> = {
        ...(bridge
          ? {
              mcp_servers: {
                dsh_bridge: {
                  url: bridge.url,
                  http_headers: { Authorization: `Bearer ${bridge.token}` },
                  enabled: true,
                },
              },
            }
          : {}),
        ...(params.includeThreadReasoningEffort && params.reasoningEffort
          ? { model_reasoning_effort: params.reasoningEffort }
          : {}),
      };

      const threadRes = await Promise.race([
        rpc.request(
          'thread/start',
          {
            ephemeral: true,
            threadSource: 'user',
            cwd: tmpdir(),
            approvalPolicy: 'on-request',
            sandbox: 'read-only',
            model: params.model,
            ...(params.systemPrompt ? { developerInstructions: params.systemPrompt } : {}),
            config: threadConfig,
          },
          rpcTimeoutMs,
        ),
        startupInterrupt,
      ]);

      const threadObj = asRecord(asRecord(threadRes).thread);
      const threadId = typeof threadObj.id === 'string' ? threadObj.id : undefined;
      if (!threadId) {
        throw new Error('codex app-server 未返回 thread.id。');
      }

      if (onStartupError) child.removeListener('error', onStartupError);
      if (onStartupExit) child.removeListener('exit', onStartupExit);
      if (onAbort) params.signal?.removeEventListener('abort', onAbort);

      sessionRef = new CodexPersistentSession({
        providerId: params.providerId,
        sessionId: params.sessionId,
        remoteSessionId: threadId,
        sessionSignature: params.sessionSignature,
        child,
        rpc,
        bridge,
        stderrTail,
      });
      return sessionRef;
    } catch (err) {
      if (child && onStartupError) child.removeListener('error', onStartupError);
      if (child && onStartupExit) child.removeListener('exit', onStartupExit);
      if (onAbort) params.signal?.removeEventListener('abort', onAbort);
      rpc?.close();
      await terminateChildProcess(child);
      await bridge?.stop();
      throw err;
    }
  }

  isAlive(): boolean {
    return (
      !this.disposed
      && !this.exited
      && !this.rpcClosed
      && this.child.exitCode === null
      && this.child.signalCode === null
      && !this.child.killed
    );
  }

  dispose(): Promise<void> {
    if (!this.disposePromise) {
      this.disposed = true;
      this.activeTurnHandler = undefined;
      this.disposePromise = (async () => {
        this.rpc.close();
        await terminateChildProcess(this.child);
        await this.bridge?.stop();
      })();
    }
    return this.disposePromise;
  }

  private handleRpcMessage(msg: JsonRpcMessage): void {
    if (!msg.method) return;
    const params = asRecord(msg.params);

    if (msg.id !== undefined) {
      handleCodexServerRequest(this.rpc, msg.id, msg.method, params);
      return;
    }

    if (typeof params.threadId === 'string' && this.remoteSessionId && params.threadId !== this.remoteSessionId) {
      return;
    }

    this.activeTurnHandler?.onNotification(msg.method, params);
  }

  async runTurn(params: CodexRunTurnParams): Promise<SessionTurnOutcome> {
    const { options, promptText, timeoutMs, emitter } = params;
    if (options.signal?.aborted) {
      emitter.finishAborted('Request aborted before starting Codex turn');
      return { keepSession: false };
    }
    if (!this.isAlive()) {
      emitter.finishError('TRANSPORT', 'Codex persistent session is no longer alive');
      return { keepSession: false };
    }

    const stopFilter = createStopSequenceFilter(options.stop);
    let activeTurnId: string | undefined;
    let timedOut = false;
    let hitStopSequence = false;
    let hitToolHandoff = false;
    let hitErrorOrAbort = false;
    let completedCleanly = false;
    let lastAgentItemId: string | undefined;
    let hasTextInCurrentItem = false;
    let lastAgentTailChar = '';

    let resolveTurnDone!: () => void;
    let rejectTurnDone!: (err: Error) => void;
    const turnDone = new Promise<void>((resolve, reject) => {
      resolveTurnDone = resolve;
      rejectTurnDone = reject;
    });
    turnDone.catch(() => {});

    const sendInterrupt = () => {
      if (!activeTurnId) return;
      void this.rpc
        .request('turn/interrupt', { threadId: this.remoteSessionId, turnId: activeTurnId }, 3_000)
        .catch(() => {});
    };

    const onAbort = () => {
      hitErrorOrAbort = true;
      sendInterrupt();
      emitter.finishAborted('Request aborted by caller');
      rejectTurnDone(new Error('ABORTED'));
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      hitErrorOrAbort = true;
      sendInterrupt();
      emitter.finishError('TIMEOUT', `Codex request timed out after ${timeoutMs}ms`);
      rejectTurnDone(new Error('TIMEOUT'));
    }, timeoutMs);
    timeoutTimer.unref?.();

    options.signal?.addEventListener('abort', onAbort, { once: true });

    const handler: CodexActiveTurnHandler = {
      onNotification: (method, notifParams) => {
        switch (method) {
          case 'turn/started': {
            const turn = asRecord(notifParams.turn);
            if (typeof turn.id === 'string') {
              activeTurnId = turn.id;
            }
            return;
          }
          case 'item/reasoning/summaryTextDelta':
          case 'item/reasoning/textDelta': {
            const delta = typeof notifParams.delta === 'string' ? notifParams.delta : '';
            if (delta) emitter.pushReasoningDelta(delta);
            return;
          }
          case 'item/agentMessage/delta': {
            const delta = typeof notifParams.delta === 'string' ? notifParams.delta : '';
            if (!delta) return;
            const itemId = pickStr(notifParams.itemId, notifParams.item_id);
            let chunk = delta;
            if (itemId && lastAgentItemId && itemId !== lastAgentItemId && hasTextInCurrentItem) {
              if (lastAgentTailChar !== '\n' && !delta.startsWith('\n')) {
                chunk = `\n${delta}`;
              }
            }
            if (itemId && itemId !== lastAgentItemId) {
              lastAgentItemId = itemId;
              hasTextInCurrentItem = false;
            }
            hasTextInCurrentItem = true;
            lastAgentTailChar = delta[delta.length - 1];

            const filtered = stopFilter.push(chunk);
            if (filtered.emit) emitter.pushTextDelta(filtered.emit);
            if (filtered.hitStop && !emitter.hasEnded) {
              hitStopSequence = true;
              sendInterrupt();
              emitter.finishStop();
              resolveTurnDone();
            }
            return;
          }
          case 'thread/tokenUsage/updated': {
            const last = asRecord(asRecord(notifParams.tokenUsage).last);
            const rawInput = typeof last.inputTokens === 'number' ? last.inputTokens : 0;
            const cached = typeof last.cachedInputTokens === 'number' ? last.cachedInputTokens : undefined;
            const output = typeof last.outputTokens === 'number' ? last.outputTokens : 0;
            const reasoning = typeof last.reasoningOutputTokens === 'number' ? last.reasoningOutputTokens : undefined;
            const uncachedInput = cached !== undefined ? Math.max(0, rawInput - cached) : rawInput;
            emitter.setUsage({
              inputTokens: uncachedInput,
              outputTokens: output,
              ...(cached !== undefined ? { cacheReadTokens: cached } : {}),
              ...(reasoning !== undefined ? { reasoningTokens: reasoning } : {}),
            });
            return;
          }
          case 'turn/completed': {
            activeTurnId = undefined;
            if (emitter.hasEnded) {
              resolveTurnDone();
              return;
            }
            if (this.bridge?.hasCapturedCalls()) {
              hitToolHandoff = true;
              emitter.emitToolCalls(this.bridge.getCapturedCalls());
              emitter.finishToolCalls();
              resolveTurnDone();
              return;
            }
            const turn = asRecord(notifParams.turn);
            const status = typeof turn.status === 'string' ? turn.status : 'completed';
            if (status === 'interrupted' || options.signal?.aborted) {
              hitErrorOrAbort = true;
              emitter.finishAborted('Codex turn interrupted');
              resolveTurnDone();
              return;
            }
            if (status !== 'completed') {
              hitErrorOrAbort = true;
              const errMsg = typeof asRecord(turn.error).message === 'string'
                ? (asRecord(turn.error).message as string)
                : 'Codex turn failed';
              const classified = classifyCliFailureCode(errMsg);
              emitter.finishError(classified.code, classified.message);
              resolveTurnDone();
              return;
            }
            const flushed = stopFilter.flush();
            if (flushed) emitter.pushTextDelta(flushed);
            emitter.finishStop();
            completedCleanly = true;
            resolveTurnDone();
            return;
          }
          case 'error': {
            const errRec = asRecord(notifParams.error);
            const errMsg = typeof errRec.message === 'string' ? errRec.message : '';
            if (errMsg && !emitter.hasEnded) {
              const classified = classifyCliFailureCode(errMsg);
              if (classified.code !== 'TRANSPORT') {
                hitErrorOrAbort = true;
                emitter.finishError(classified.code, classified.message);
                resolveTurnDone();
              }
            }
            return;
          }
        }
      },
      onBridgeToolCalls: (calls) => {
        if (!emitter.hasEnded && calls.length > 0) {
          hitToolHandoff = true;
          emitter.emitToolCalls(calls);
          emitter.finishToolCalls();
          sendInterrupt();
          resolveTurnDone();
        }
      },
      onProcessError: (err) => {
        hitErrorOrAbort = true;
        if (!this.disposed && !emitter.hasEnded) {
          const tail = this.stderrTail.summary();
          const detail = `Codex CLI 启动失败: ${err.message}${tail ? `\n${tail}` : ''}`;
          const classified = classifyCliFailureCode(detail);
          emitter.finishError(classified.code, classified.message);
          rejectTurnDone(err);
        }
      },
      onProcessExit: (code, signal) => {
        hitErrorOrAbort = true;
        if (!this.disposed && !emitter.hasEnded) {
          const tail = this.stderrTail.summary();
          const detail = `Codex CLI 意外退出 (code=${code ?? 'null'}, signal=${signal ?? 'null'})${tail ? `\n${tail}` : ''}`;
          const classified = classifyCliFailureCode(detail);
          emitter.finishError(classified.code, classified.message);
          rejectTurnDone(new Error(detail));
        }
      },
    };

    this.activeTurnHandler = handler;

    try {
      const turnStartTimeoutMs = Math.max(100, Math.min(15_000, timeoutMs));
      const turnStartPromise = this.rpc.request(
        'turn/start',
        {
          threadId: this.remoteSessionId,
          input: [{ type: 'text', text: promptText }],
          ...(options.reasoningEffort ? { effort: options.reasoningEffort } : {}),
        },
        turnStartTimeoutMs,
      );
      turnStartPromise.catch(() => {});

      const first = await Promise.race([
        turnStartPromise.then((res) => ({ kind: 'started' as const, res })),
        turnDone.then(() => ({ kind: 'done' as const })),
      ]);

      if (first.kind === 'started') {
        const turnObj = asRecord(asRecord(first.res).turn);
        if (!activeTurnId && typeof turnObj.id === 'string') {
          activeTurnId = turnObj.id;
        }
        await turnDone;
      }
    } catch (err) {
      hitErrorOrAbort = true;
      if (!emitter.hasEnded && !timedOut) {
        if (options.signal?.aborted) {
          emitter.finishAborted('Codex request aborted');
        } else {
          const msg = err instanceof Error ? err.message : String(err);
          const tail = this.stderrTail.summary();
          const combined = tail && !msg.includes(tail) ? `${msg}\n${tail}` : msg;
          const classified = classifyCliFailureCode(combined);
          emitter.finishError(classified.code, classified.message);
        }
      }
    } finally {
      clearTimeout(timeoutTimer);
      options.signal?.removeEventListener('abort', onAbort);
      if (this.activeTurnHandler === handler) {
        this.activeTurnHandler = undefined;
      }
    }

    const summary = emitter.getEmittedSummary();
    const keepSession =
      completedCleanly
      && !hitStopSequence
      && !hitToolHandoff
      && !hitErrorOrAbort
      && !timedOut
      && !options.signal?.aborted
      && this.isAlive()
      && summary.finishKind === 'stop';

    if (keepSession) {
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
}

async function runCodexEphemeralTurn(
  options: GenerateOptions,
  binPath: string | undefined,
  timeoutMs: number,
  emitter: StreamChunkChannel,
): Promise<void> {
  if (options.signal?.aborted) {
    emitter.finishAborted('Request aborted before starting Codex turn');
    return;
  }

  const serialized = serializeGenerateOptions(options);
  let session: CodexPersistentSession | undefined;
  try {
    session = await CodexPersistentSession.create({
      providerId: options.provider,
      sessionId: options.sessionId?.trim() || 'ephemeral',
      sessionSignature: 'ephemeral',
      binPath,
      model: options.model,
      systemPrompt: serialized.systemPrompt,
      tools: serialized.hasTools ? options.tools : undefined,
      reasoningEffort: options.reasoningEffort,
      includeThreadReasoningEffort: true,
      startupTimeoutMs: timeoutMs,
      signal: options.signal,
    });
    await session.runTurn({
      options,
      promptText: serialized.userPrompt,
      timeoutMs,
      emitter,
    });
  } catch (err) {
    if (!emitter.hasEnded) {
      if (options.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
        emitter.finishAborted('Codex request aborted');
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        const classified = classifyCliFailureCode(msg);
        emitter.finishError(classified.code, classified.message);
      }
    }
  } finally {
    await session?.dispose();
  }
}

export async function runCodexStreamTurn(
  options: GenerateOptions,
  binPath: string | undefined,
  timeoutMs: number,
  emitter: StreamChunkChannel,
  turnContext?: DriverTurnContext,
): Promise<void> {
  if (options.signal?.aborted) {
    emitter.finishAborted('Request aborted before starting Codex turn');
    return;
  }

  const sessionManager = turnContext?.sessionManager;
  if (!sessionManager) {
    await runCodexEphemeralTurn(options, binPath, timeoutMs, emitter);
    return;
  }

  if (CliSessionManager.shouldIsolate(options)) {
    await sessionManager.runWithSession<CodexPersistentSession>({
      kind: 'codex',
      options,
      sessionSignature: 'isolated',
      createSession: async () => {
        throw new Error('Isolated Codex turn should not create a persistent session');
      },
      runTurn: async () => ({ keepSession: false }),
      runEphemeral: () => runCodexEphemeralTurn(options, binPath, timeoutMs, emitter),
    });
    return;
  }

  const extracted = extractSystemAndMessages(options, { includeToolBridgeDirective: true });
  const sessionSignature = buildCodexSessionSignature({
    binPath,
    model: options.model,
    systemPrompt: extracted.systemPrompt,
    tools: extracted.hasTools ? options.tools : undefined,
  });

  try {
    await sessionManager.runWithSession<CodexPersistentSession>({
      kind: 'codex',
      options,
      sessionSignature,
      createSession: () =>
        CodexPersistentSession.create({
          providerId: options.provider,
          sessionId: options.sessionId!.trim(),
          sessionSignature,
          binPath,
          model: options.model,
          systemPrompt: extracted.systemPrompt,
          tools: extracted.hasTools ? options.tools : undefined,
          includeThreadReasoningEffort: false,
          startupTimeoutMs: timeoutMs,
          signal: options.signal,
        }),
      runTurn: async ({ session, mode, deltaMessages }) => {
        const promptText = serializeMessagesDelta(deltaMessages, {
          isContinuation: mode !== 'cold',
        });
        return session.runTurn({
          options,
          promptText,
          timeoutMs,
          emitter,
        });
      },
      runEphemeral: () => runCodexEphemeralTurn(options, binPath, timeoutMs, emitter),
    });
  } catch (err) {
    if (!emitter.hasEnded) {
      if (options.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
        emitter.finishAborted('Codex request aborted');
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        const classified = classifyCliFailureCode(msg);
        emitter.finishError(classified.code, classified.message);
      }
    }
  }
}

export function parseCodexModelList(items: readonly unknown[]): DiscoveredCliModel[] {
  const seen = new Set<string>();
  const models: DiscoveredCliModel[] = [];

  for (const raw of items) {
    const rec = asRecord(raw);
    if (rec.hidden === true) continue;
    const id = pickStr(rec.id, rec.model);
    if (!id || seen.has(id)) continue;
    seen.add(id);

    const name = pickStr(rec.displayName, rec.name, id) ?? id;
    const description = pickStr(rec.description);
    const isDefault = Boolean(rec.isDefault);
    const defaultReasoningEffort = pickStr(rec.defaultReasoningEffort);
    const contextWindow = pickPositiveInt(rec.contextWindow, rec.maxContextTokens, rec.context_window);

    const effortsRaw = Array.isArray(rec.supportedReasoningEfforts)
      ? rec.supportedReasoningEfforts
      : Array.isArray(rec.reasoningEfforts)
        ? rec.reasoningEfforts
        : [];
    const seenEfforts = new Set<string>();
    const reasoningEffortOptions: DiscoveredReasoningEffort[] = [];
    for (const effortEntry of effortsRaw) {
      if (typeof effortEntry === 'string' && effortEntry.trim()) {
        const eid = effortEntry.trim();
        if (!seenEfforts.has(eid)) {
          seenEfforts.add(eid);
          reasoningEffortOptions.push({ id: eid });
        }
        continue;
      }
      const eRec = asRecord(effortEntry);
      const eid = pickStr(eRec.reasoningEffort, eRec.effort, eRec.id);
      if (!eid || seenEfforts.has(eid)) continue;
      seenEfforts.add(eid);
      const ename = pickStr(eRec.displayName, eRec.name);
      const edesc = pickStr(eRec.description);
      reasoningEffortOptions.push({
        id: eid,
        ...(ename ? { name: ename } : {}),
        ...(edesc ? { description: edesc } : {}),
      });
    }

    models.push({
      id,
      name,
      ...(description ? { description } : {}),
      ...(isDefault ? { isDefault: true } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(reasoningEffortOptions.length > 0
        ? {
            reasoningEfforts: reasoningEffortOptions.map((o) => o.id),
            reasoningEffortOptions,
          }
        : {}),
      ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
    });
  }

  return models;
}
