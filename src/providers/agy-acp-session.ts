import { spawnCli } from '../cli/cli-spawn.js';
import { LineRpcChannel, TailRingBuffer, type JsonRpcMessage } from '../cli/line-rpc.js';
import { parseEnvJsonOverride } from '../shared/types.js';
import {
  DEFAULT_AGY_CONTEXT_WINDOW,
  applyAgyModelAndEffort,
  readAcpUsage,
  readOccupancy,
  resolveAgyCommand,
  type AgyAcpPromptBlock,
} from './agy-driver.js';
import { AgyAcpTurnMapper, type AgyAssistantStreamFrame, type SessionAppendResult } from './agy-acp-mapper.js';
import type { AgyPermissionBroker } from './agy-permission-broker.js';
import type { CliProviderRegistry } from './cli-llm-adapter.js';
import { asRecord, pickStr, terminateChildProcess } from './driver-types.js';
import type { AttachmentStoreLike, FileBlock, ImageBlock, TokenUsage } from './dsh-llm-types.js';
import { formatImagePlaceholder, loadImageBlock } from './image-loader.js';

const HANDSHAKE_TIMEOUT_MS = 15_000;
const CANCEL_SETTLE_TIMEOUT_MS = 1_500;
const MAX_PROMPT_TIMEOUT_MS = 24 * 60 * 60 * 1_000;
const DEFAULT_IDLE_TTL_MS = 30 * 60_000;
const MAX_PRIOR_CONVERSATION_CHARS = 24_000;

export interface AgentLogger {
  info?(msg: string): void;
  warn(msg: string): void;
  error(msg: string, err?: unknown): void;
}

export interface AgentMessageLike {
  readonly id?: string;
  readonly role?: string;
  readonly content?: unknown;
  readonly source?: { readonly kind?: string; readonly [key: string]: unknown };
  readonly [key: string]: unknown;
}

export interface AgentModelSelectionLike {
  readonly provider: string;
  readonly model: string;
  readonly reasoningEffort?: string;
}

export interface AgentPreStepPayloadLike {
  readonly agent?: AgentHandleLike;
  readonly messages: readonly AgentMessageLike[];
  readonly turn: number;
  readonly step: number;
  readonly signal: AbortSignal;
  readonly modelSelection: AgentModelSelectionLike;
}

export type AgentPreStepDecisionLike =
  | { readonly kind: 'reject' }
  | {
      readonly kind: 'enter';
      readonly messages: readonly AgentMessageLike[];
      readonly startsRequestSeries?: true;
    };

export interface AgentSessionLike {
  readonly id?: string;
  readonly header?: { readonly cwd?: string };
  append(
    type: string,
    data: Record<string, unknown>,
    options?: { readonly surfaceOp?: 'append' },
  ): SessionAppendResult | undefined;
  requestHeader?():
    | {
        readonly config?: {
          readonly provider?: string;
          readonly model?: string;
          readonly reasoningEffort?: string;
        };
      }
    | undefined;
  requestContext?():
    | {
        readonly provider?: string;
        readonly model?: string;
        readonly contextWindow?: number;
      }
    | undefined;
  deriveMessages?(): readonly AgentMessageLike[];
}

export interface AgentScopeLike {
  effect?(
    fn: () => void | (() => void | Promise<void>) | Promise<() => void | Promise<void>>,
    name?: string,
  ): () => void;
  on(event: string, listener: (...args: any[]) => any): () => void;
}

export interface AgentHandleLike {
  readonly id: string;
  readonly ctx: AgentScopeLike;
  readonly session: AgentSessionLike;
  readonly inbox?: { readonly hasPending?: boolean };
  wake?(): void;
}

export interface WorkingDirectoryProviderLike {
  ensure(agent: AgentHandleLike, signal: AbortSignal): Promise<string>;
}

export interface AgentsRegistryLike {
  list?(): readonly AgentHandleLike[];
}

export interface AgyHostContextLike {
  get?<T = unknown>(name: string): T | undefined;
  on?(event: string, listener: (...args: any[]) => any): () => void;
  emit?(...args: any[]): unknown;
  effect(
    fn: () => void | (() => void | Promise<void>) | Promise<() => void | Promise<void>>,
    name?: string,
  ): () => void;
}

export interface AgyAcpSessionOptions {
  readonly dshSessionId: string;
  readonly cwd: string;
  readonly command: string;
  readonly env: NodeJS.ProcessEnv;
  readonly broker: AgyPermissionBroker;
  readonly log: AgentLogger;
}

export interface AgyPromptRunInput {
  readonly prompt: readonly AgyAcpPromptBlock[];
  readonly model?: string;
  readonly reasoningEffort?: string;
  readonly mapper: AgyAcpTurnMapper;
  readonly signal: AbortSignal;
}

export interface AgyPromptRunResult {
  readonly stopReason: string;
  readonly usage?: TokenUsage;
}

interface ActiveTurnState {
  readonly mapper: AgyAcpTurnMapper;
  readonly signal: AbortSignal;
}

export class AgyAcpSession {
  readonly dshSessionId: string;
  readonly cwd: string;
  readonly command: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly broker: AgyPermissionBroker;
  private readonly log: AgentLogger;

  private child: ReturnType<typeof spawnCli>['child'] | undefined;
  private rpc: LineRpcChannel | undefined;
  private stderrTail = new TailRingBuffer(40);
  private exitError: Error | undefined;
  private exitWaiters = new Set<(err: Error) => void>();
  private exitPromise: Promise<never> | undefined;
  private closing = false;
  private started = false;
  private disposed = false;

  private remoteSessionId: string | undefined;
  private sessionRes: Record<string, unknown> = {};
  private appliedModel: string | undefined;
  private appliedEffort: string | undefined;
  private _supportsImageInput = false;
  private activeTurn: ActiveTurnState | undefined;
  lastUsedAt = Date.now();

  constructor(options: AgyAcpSessionOptions) {
    this.dshSessionId = options.dshSessionId;
    this.cwd = options.cwd;
    this.command = options.command;
    this.env = options.env;
    this.broker = options.broker;
    this.log = options.log;
  }

  get supportsImageInput(): boolean {
    return this._supportsImageInput;
  }

  get acpSessionId(): string | undefined {
    return this.remoteSessionId;
  }

  get isAlive(): boolean {
    return (
      !this.disposed
      && !this.closing
      && this.exitError === undefined
      && Boolean(this.child && this.child.exitCode === null && !this.child.killed)
    );
  }

  async start(initialModel?: string, initialEffort?: string, signal?: AbortSignal): Promise<void> {
    if (this.started) {
      return;
    }
    this.started = true;
    if (signal?.aborted) {
      throw createAbortError('Request aborted before starting Antigravity ACP session');
    }

    const { child } = spawnCli(this.command, ['acp'], {
      cwd: this.cwd,
      env: this.env,
    });
    if (!child.stdin || !child.stdout) {
      await terminateChildProcess(child);
      throw new Error('agy acp 未提供标准输入输出流。');
    }
    this.child = child;
    child.stdin.on('error', () => {});
    child.stderr?.on('data', (chunk) => this.stderrTail.pushChunk(chunk));

    const recordExit = (err: Error) => {
      if (this.exitError) {
        return;
      }
      this.exitError = err;
      this.broker.cancelSession(this.dshSessionId);
      for (const waiter of [...this.exitWaiters]) {
        waiter(err);
      }
      this.exitWaiters.clear();
    };

    child.once('error', (err) => {
      if (!this.closing) {
        recordExit(err);
      }
    });
    child.once('exit', (code, sig) => {
      if (!this.closing) {
        const tail = this.stderrTail.summary();
        const detail = tail ? `\n${tail}` : '';
        recordExit(new Error(`agy acp 进程意外退出 (code=${code ?? 'null'}, signal=${sig ?? 'null'})${detail}`));
      }
    });

    this.exitPromise = new Promise<never>((_resolve, reject) => {
      if (this.exitError) {
        reject(this.exitError);
        return;
      }
      this.exitWaiters.add(reject);
    });
    this.exitPromise.catch(() => {});

    this.rpc = new LineRpcChannel(
      child.stdout,
      child.stdin,
      (msg) => this.handleIncomingMessage(msg),
      (err) => {
        this.log.warn(`[dsh-nexus][agy] invalid JSON-RPC line: ${err.message}`);
      },
    );

    try {
      const initRes = await this.raceStartup(
        this.rpc.request(
          'initialize',
          {
            protocolVersion: 1,
            clientCapabilities: {},
            clientInfo: { name: 'dsh-nexus', title: 'DSH Nexus', version: '0.1.1' },
          },
          HANDSHAKE_TIMEOUT_MS,
        ),
        signal,
      );
      this._supportsImageInput = asRecord(asRecord(asRecord(initRes).agentCapabilities).promptCapabilities).image === true;

      const sessionRes = await this.raceStartup(
        this.rpc.request(
          'session/new',
          {
            cwd: this.cwd,
            mcpServers: [],
          },
          HANDSHAKE_TIMEOUT_MS,
        ),
        signal,
      );
      const acpId = pickStr(sessionRes.sessionId);
      if (!acpId) {
        throw new Error('agy acp 未返回 sessionId。');
      }
      this.remoteSessionId = acpId;
      this.sessionRes = sessionRes;

      const applied = await applyAgyModelAndEffort(
        this.rpc,
        acpId,
        this.sessionRes,
        initialModel,
        initialEffort,
        this.exitPromise,
      );
      this.sessionRes = applied.sessionRes;
      this.appliedModel = applied.model ?? initialModel;
      this.appliedEffort = applied.effort ?? initialEffort;
      this.lastUsedAt = Date.now();
    } catch (err) {
      await this.dispose();
      throw err;
    }
  }

  async runPrompt(input: AgyPromptRunInput): Promise<AgyPromptRunResult> {
    if (!this.isAlive || !this.rpc || !this.remoteSessionId) {
      throw this.exitError ?? new Error('Antigravity ACP 会话未启动或已退出。');
    }
    if (input.signal.aborted) {
      throw createAbortError('Antigravity turn aborted before prompt');
    }

    const desiredModel = input.model?.trim() || undefined;
    const desiredEffort = input.reasoningEffort?.trim() || undefined;
    const needModelSwitch = desiredModel !== undefined && desiredModel !== this.appliedModel;
    const needEffortSwitch = desiredEffort !== undefined && desiredEffort !== this.appliedEffort;
    if (needModelSwitch || needEffortSwitch) {
      const applied = await applyAgyModelAndEffort(
        this.rpc,
        this.remoteSessionId,
        this.sessionRes,
        desiredModel,
        desiredEffort,
        this.exitPromise,
      );
      this.sessionRes = applied.sessionRes;
      this.appliedModel = applied.model ?? desiredModel ?? this.appliedModel;
      this.appliedEffort = applied.effort ?? desiredEffort ?? this.appliedEffort;
    }

    this.lastUsedAt = Date.now();
    const acpSessionId = this.remoteSessionId;
    const rpc = this.rpc;
    const active: ActiveTurnState = { mapper: input.mapper, signal: input.signal };
    this.activeTurn = active;

    let cancelRequested = false;
    let cancelTimer: NodeJS.Timeout | undefined;
    const onAbort = () => {
      if (cancelRequested) {
        return;
      }
      cancelRequested = true;
      rpc.notify('session/cancel', { sessionId: acpSessionId });
      this.broker.cancelSession(this.dshSessionId);
      cancelTimer = setTimeout(() => {
        void this.dispose();
      }, CANCEL_SETTLE_TIMEOUT_MS);
      cancelTimer.unref?.();
    };

    input.signal.addEventListener('abort', onAbort, { once: true });

    try {
      const promptPromise = rpc.request(
        'session/prompt',
        {
          sessionId: acpSessionId,
          prompt: input.prompt,
        },
        MAX_PROMPT_TIMEOUT_MS,
      );
      promptPromise.catch(() => {});

      const exitWait = this.exitPromise ?? new Promise<never>(() => {});
      const promptRes = await Promise.race([promptPromise, exitWait]);
      const resObj = asRecord(promptRes);
      const stopReason = pickStr(resObj.stopReason) ?? 'end_turn';
      const usage = readAcpUsage(resObj);
      this.lastUsedAt = Date.now();

      if (input.signal.aborted || stopReason === 'cancelled') {
        throw createAbortError('Antigravity turn cancelled');
      }

      return {
        stopReason,
        ...(usage ? { usage } : {}),
      };
    } catch (err) {
      if (input.signal.aborted) {
        throw createAbortError('Antigravity turn cancelled');
      }
      throw err;
    } finally {
      if (cancelTimer) {
        clearTimeout(cancelTimer);
      }
      input.signal.removeEventListener('abort', onAbort);
      if (this.activeTurn === active) {
        this.activeTurn = undefined;
      }
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.closing = true;
    this.broker.cancelSession(this.dshSessionId);
    const err = new Error('Antigravity ACP session disposed');
    for (const waiter of [...this.exitWaiters]) {
      waiter(err);
    }
    this.exitWaiters.clear();
    this.rpc?.close(err);
    this.rpc = undefined;
    const child = this.child;
    this.child = undefined;
    if (child) {
      await terminateChildProcess(child);
    }
  }

  private raceStartup<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    const racers: Promise<T>[] = [promise];
    if (this.exitPromise) {
      racers.push(this.exitPromise);
    }
    let onAbort: (() => void) | undefined;
    if (signal) {
      racers.push(
        new Promise<never>((_resolve, reject) => {
          if (signal.aborted) {
            reject(createAbortError('Antigravity ACP startup aborted'));
            return;
          }
          onAbort = () => reject(createAbortError('Antigravity ACP startup aborted'));
          signal.addEventListener('abort', onAbort, { once: true });
        }),
      );
    }
    return Promise.race(racers).finally(() => {
      if (onAbort && signal) {
        signal.removeEventListener('abort', onAbort);
      }
    });
  }

  private handleIncomingMessage(msg: JsonRpcMessage): void {
    if (!msg.method) {
      return;
    }
    const params = asRecord(msg.params);

    if (msg.id !== undefined) {
      const requestId = msg.id;
      if (msg.method === 'session/request_permission') {
        this.handlePermissionRequest(requestId, params);
        return;
      }
      this.rpc?.replyError(requestId, -32601, `Unsupported ACP server request: ${msg.method}`);
      return;
    }

    if (msg.method !== 'session/update') {
      return;
    }
    const update = asRecord(params.update);
    const kind = pickStr(update.sessionUpdate);
    if (!kind) {
      return;
    }

    if (kind === 'config_option_update' && Array.isArray(update.configOptions)) {
      this.sessionRes = { ...this.sessionRes, configOptions: update.configOptions };
      return;
    }

    const active = this.activeTurn;
    if (!active) {
      return;
    }
    const mapper = active.mapper;

    switch (kind) {
      case 'agent_thought_chunk': {
        const text = asRecord(update.content).text;
        if (typeof text === 'string' && text.length > 0) {
          mapper.onThoughtDelta(text);
        }
        break;
      }
      case 'agent_message_chunk': {
        const text = asRecord(update.content).text;
        if (typeof text === 'string' && text.length > 0) {
          mapper.onTextDelta(text);
        }
        break;
      }
      case 'tool_call': {
        mapper.onToolCall(update);
        break;
      }
      case 'tool_call_update': {
        mapper.onToolCallUpdate(update);
        break;
      }
      case 'plan': {
        mapper.onPlan(update);
        break;
      }
      case 'usage_update': {
        if (this.remoteSessionId) {
          const sample = readOccupancy(params, this.remoteSessionId);
          if (sample) {
            mapper.onUsageUpdate(sample);
          }
        }
        break;
      }
      default:
        break;
    }
  }

  private handlePermissionRequest(id: string | number, params: Record<string, unknown>): void {
    const active = this.activeTurn;
    if (!active || active.signal.aborted || !this.remoteSessionId || !this.rpc) {
      this.rpc?.replyResult(id, { outcome: { outcome: 'cancelled' } });
      return;
    }
    active.mapper.flushBeforePermission();
    const acpSessionId = this.remoteSessionId;
    const rpc = this.rpc;
    void this.broker
      .requestPermission({
        sessionId: this.dshSessionId,
        acpSessionId,
        params,
        signal: active.signal,
      })
      .then(
        (resolution) => {
          if (this.disposed || this.closing || !this.rpc) {
            return;
          }
          if (resolution.outcome === 'selected') {
            rpc.replyResult(id, {
              outcome: { outcome: 'selected', optionId: resolution.optionId },
            });
            return;
          }
          rpc.replyResult(id, { outcome: { outcome: 'cancelled' } });
        },
        () => {
          if (!this.disposed && !this.closing && this.rpc) {
            rpc.replyResult(id, { outcome: { outcome: 'cancelled' } });
          }
        },
      );
  }
}

export interface AgyAcpRuntimeOptions {
  readonly ctx: AgyHostContextLike;
  readonly registry: CliProviderRegistry;
  readonly broker: AgyPermissionBroker;
  readonly log: AgentLogger;
  readonly idleTtlMs?: number;
  readonly waveFlushMs?: number;
}

interface SessionSlot {
  session?: AgyAcpSession;
  signature?: string;
  cwd?: string;
  busy: boolean;
}

export class AgyAcpRuntime {
  private readonly ctx: AgyHostContextLike;
  private readonly registry: CliProviderRegistry;
  private readonly broker: AgyPermissionBroker;
  private readonly log: AgentLogger;
  private readonly idleTtlMs: number;
  private readonly waveFlushMs: number | undefined;
  private readonly agentDisposers = new Map<string, () => void>();
  private readonly slots = new Map<string, SessionSlot>();
  private readonly pendingWake = new Set<string>();
  private readonly rootDisposers: Array<() => void> = [];
  private sweepTimer: NodeJS.Timeout | undefined;
  private installed = false;
  private disposed = false;

  constructor(options: AgyAcpRuntimeOptions) {
    this.ctx = options.ctx;
    this.registry = options.registry;
    this.broker = options.broker;
    this.log = options.log;
    this.idleTtlMs = options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
    this.waveFlushMs = options.waveFlushMs;
  }

  install(): void {
    if (this.installed || this.disposed) {
      return;
    }
    this.installed = true;

    if (typeof this.ctx.on === 'function') {
      this.rootDisposers.push(
        this.ctx.on('agent/created', (payload: { agent?: AgentHandleLike }) => {
          if (payload?.agent) {
            this.attachAgent(payload.agent);
          }
        }),
      );
      this.rootDisposers.push(
        this.ctx.on('agent/disposed', (payload: { agent?: AgentHandleLike }) => {
          if (payload?.agent) {
            this.detachAgent(payload.agent.id);
          }
        }),
      );
    }

    const liveAgents = this.ctx.get?.<AgentsRegistryLike>('agents')?.list?.() ?? [];
    for (const agent of liveAgents) {
      this.attachAgent(agent);
    }

    if (this.idleTtlMs > 0) {
      const intervalMs = Math.min(Math.max(this.idleTtlMs / 4, 30_000), 5 * 60_000);
      this.sweepTimer = setInterval(() => {
        this.sweepIdleSessions();
      }, intervalMs);
      this.sweepTimer.unref?.();
    }
  }

  invalidateConfig(): void {
    for (const [sessionId, slot] of this.slots.entries()) {
      slot.signature = undefined;
      if (!slot.busy && slot.session) {
        const victim = slot.session;
        slot.session = undefined;
        void victim.dispose();
      }
      if (!slot.busy && !slot.session) {
        this.slots.delete(sessionId);
      }
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
    for (const dispose of this.rootDisposers.splice(0)) {
      dispose();
    }
    for (const dispose of this.agentDisposers.values()) {
      dispose();
    }
    this.agentDisposers.clear();
    this.pendingWake.clear();
    const sessions: AgyAcpSession[] = [];
    for (const slot of this.slots.values()) {
      if (slot.session) {
        sessions.push(slot.session);
        slot.session = undefined;
      }
    }
    this.slots.clear();
    await Promise.all(sessions.map((session) => session.dispose()));
  }

  private attachAgent(agent: AgentHandleLike): void {
    if (this.disposed || this.agentDisposers.has(agent.id)) {
      return;
    }
    const runtime = this;
    const preStepListener = async function (
      this: unknown,
      payload: AgentPreStepPayloadLike,
      next: () => Promise<AgentPreStepDecisionLike>,
    ): Promise<AgentPreStepDecisionLike> {
      return runtime.handlePreStep(agent, this, payload, next);
    };

    const offPreStep = agent.ctx.on('agent/pre-step', preStepListener);
    const offStatus = agent.ctx.on('agent/status', (statusPayload: { status?: string }) => {
      if (statusPayload?.status === 'idle' && this.pendingWake.delete(agent.id)) {
        queueMicrotask(() => {
          if (!this.disposed && agent.inbox?.hasPending && typeof agent.wake === 'function') {
            agent.wake();
          }
        });
      }
    });

    const cleanup = () => {
      offPreStep();
      offStatus();
    };
    this.agentDisposers.set(agent.id, cleanup);
  }

  private detachAgent(agentId: string): void {
    const cleanup = this.agentDisposers.get(agentId);
    if (cleanup) {
      this.agentDisposers.delete(agentId);
      cleanup();
    }
    this.pendingWake.delete(agentId);
    this.broker.cancelSession(agentId);
    const slot = this.slots.get(agentId);
    this.slots.delete(agentId);
    if (slot?.session) {
      void slot.session.dispose();
    }
  }

  private async handlePreStep(
    agent: AgentHandleLike,
    carrier: unknown,
    payload: AgentPreStepPayloadLike,
    next: () => Promise<AgentPreStepDecisionLike>,
  ): Promise<AgentPreStepDecisionLike> {
    if (payload.modelSelection.provider !== 'agy-cli') {
      return next();
    }

    const decision = await next();
    if (decision.kind !== 'enter') {
      return decision;
    }

    const admittedMessages = decision.messages.filter((msg) => msg.source?.kind !== 'runtime-context');
    if (admittedMessages.length === 0) {
      return { kind: 'enter', messages: [] };
    }

    const agyCfg = this.registry.getConfigSnapshot().providers.agy;
    if (!agyCfg.enabled) {
      throw new Error('Antigravity CLI 已在设置中禁用。');
    }
    const envCheck = parseEnvJsonOverride(agyCfg.envJson);
    if (!envCheck.ok) {
      throw new Error(envCheck.error);
    }

    const cwd = await this.resolveWorkingDirectory(agent, payload.signal);
    const command = resolveAgyCommand(agyCfg.binPath || undefined);
    const env: NodeJS.ProcessEnv = { ...process.env, ...envCheck.env };
    const signature = JSON.stringify([command, agyCfg.envJson.trim(), cwd]);

    const priorMessages = agent.session.deriveMessages?.() ?? [];
    const attachments = this.ctx.get?.<AttachmentStoreLike>('attachments');

    const slot = this.getOrCreateSlot(agent.id);
    let session = slot.session;
    const isColdStart = !session || !session.isAlive || slot.signature !== signature;
    if (isColdStart && session) {
      slot.session = undefined;
      await session.dispose();
      session = undefined;
    }

    const emitStream = (frame: AgyAssistantStreamFrame) => {
      try {
        if (typeof this.ctx.emit === 'function') {
          if (carrier !== undefined) {
            this.ctx.emit(carrier, 'agent/assistant-stream', { agent, frame });
          } else {
            this.ctx.emit('agent/assistant-stream', { agent, frame });
          }
        }
      } catch (err) {
        this.log.warn(`[dsh-nexus][agy] failed to emit agent/assistant-stream: ${String(err)}`);
      }
    };

    const agyModel = this.registry
      .getStatus()
      .providers.find((p) => p.kind === 'agy')
      ?.models.find((m) => m.id === payload.modelSelection.model);
    const initialContextWindow = agyModel?.contextWindow ?? DEFAULT_AGY_CONTEXT_WINDOW;

    const mapper = new AgyAcpTurnMapper({
      sessionId: agent.id,
      turn: payload.turn,
      model: payload.modelSelection.model,
      reasoningEffort: payload.modelSelection.reasoningEffort,
      baselineHeader: agent.session.requestHeader?.(),
      baselineContext: agent.session.requestContext?.(),
      initialContextWindow,
      ...(this.waveFlushMs !== undefined ? { waveFlushMs: this.waveFlushMs } : {}),
      appendSession: (type, data, options) => {
        if (options) {
          return agent.session.append(type, data, options);
        }
        return agent.session.append(type, data);
      },
      emitAssistantStream: emitStream,
      onToolUpdate: (snapshot) => this.broker.updateLiveTool(snapshot),
      onToolClear: (sessionId, callId) => this.broker.clearLiveTool(sessionId, callId),
    });

    slot.busy = true;
    mapper.beginTurn(admittedMessages);

    try {
      if (!session) {
        session = new AgyAcpSession({
          dshSessionId: agent.id,
          cwd,
          command,
          env,
          broker: this.broker,
          log: this.log,
        });
        await session.start(
          payload.modelSelection.model,
          payload.modelSelection.reasoningEffort,
          payload.signal,
        );
        slot.session = session;
        slot.signature = signature;
        slot.cwd = cwd;
      }

      const prompt = await buildAgyTurnPromptBlocks({
        messages: admittedMessages,
        priorMessages: isColdStart ? priorMessages : [],
        supportsImageInput: session.supportsImageInput,
        attachments,
        signal: payload.signal,
      });

      const result = await session.runPrompt({
        prompt,
        model: payload.modelSelection.model,
        reasoningEffort: payload.modelSelection.reasoningEffort,
        mapper,
        signal: payload.signal,
      });

      mapper.finishSuccess(result.stopReason, result.usage);
      this.pendingWake.add(agent.id);
      return { kind: 'enter', messages: [] };
    } catch (err) {
      if (payload.signal.aborted || isAbortError(err)) {
        mapper.finishAborted();
        if (session && !session.isAlive) {
          slot.session = undefined;
          slot.signature = undefined;
        }
        throw payload.signal.reason ?? err;
      }
      const message = err instanceof Error ? err.message : String(err);
      mapper.finishError(message);
      if (session && !session.isAlive) {
        slot.session = undefined;
        slot.signature = undefined;
      }
      throw err;
    } finally {
      slot.busy = false;
      if (!this.agentDisposers.has(agent.id) && slot.session) {
        const victim = slot.session;
        slot.session = undefined;
        this.slots.delete(agent.id);
        void victim.dispose();
      }
    }
  }

  private getOrCreateSlot(agentId: string): SessionSlot {
    let slot = this.slots.get(agentId);
    if (!slot) {
      slot = { busy: false };
      this.slots.set(agentId, slot);
    }
    return slot;
  }

  private async resolveWorkingDirectory(agent: AgentHandleLike, signal: AbortSignal): Promise<string> {
    const workingDirService = this.ctx.get?.<WorkingDirectoryProviderLike>('workingDirectory');
    if (workingDirService && typeof workingDirService.ensure === 'function') {
      try {
        const resolved = await workingDirService.ensure(agent, signal);
        if (resolved && resolved.trim().length > 0) {
          return resolved;
        }
      } catch (err) {
        if (signal.aborted) {
          throw err;
        }
      }
    }
    const headerCwd = agent.session.header?.cwd;
    if (headerCwd && headerCwd.trim().length > 0) {
      return headerCwd;
    }
    return process.cwd();
  }

  private sweepIdleSessions(): void {
    const cutoff = Date.now() - this.idleTtlMs;
    for (const [agentId, slot] of this.slots.entries()) {
      if (slot.busy || !slot.session) {
        continue;
      }
      if (!slot.session.isAlive || slot.session.lastUsedAt <= cutoff) {
        const victim = slot.session;
        slot.session = undefined;
        slot.signature = undefined;
        this.slots.delete(agentId);
        void victim.dispose();
      }
    }
  }
}

async function buildAgyTurnPromptBlocks(input: {
  readonly messages: readonly AgentMessageLike[];
  readonly priorMessages: readonly AgentMessageLike[];
  readonly supportsImageInput: boolean;
  readonly attachments: AttachmentStoreLike | undefined;
  readonly signal: AbortSignal;
}): Promise<AgyAcpPromptBlock[]> {
  const blocks: AgyAcpPromptBlock[] = [];

  if (input.priorMessages.length > 0) {
    const summary = formatPriorConversation(input.priorMessages);
    if (summary) {
      blocks.push({ type: 'text', text: summary });
    }
  }

  for (const message of input.messages) {
    if (typeof message.content === 'string') {
      if (message.content.length > 0) {
        blocks.push({ type: 'text', text: message.content });
      }
      continue;
    }
    if (!Array.isArray(message.content)) {
      continue;
    }
    for (const rawBlock of message.content) {
      if (!rawBlock || typeof rawBlock !== 'object') {
        continue;
      }
      const block = rawBlock as Record<string, unknown>;
      if (block.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
        blocks.push({ type: 'text', text: block.text });
      } else if (block.type === 'image') {
        const imageBlock = block as unknown as ImageBlock;
        if (input.supportsImageInput && !imageBlock.offloaded) {
          const loaded = await loadImageBlock(imageBlock, {
            attachments: input.attachments,
            signal: input.signal,
          });
          if (loaded) {
            blocks.push({
              type: 'image',
              data: loaded.base64,
              mimeType: loaded.mediaType,
            });
            continue;
          }
        }
        blocks.push({ type: 'text', text: formatImagePlaceholder(imageBlock) });
      } else if (block.type === 'file') {
        const fileBlock = block as unknown as FileBlock;
        blocks.push({ type: 'text', text: formatFilePlaceholder(fileBlock) });
      }
    }
  }

  if (blocks.length === 0) {
    blocks.push({ type: 'text', text: '' });
  }
  return blocks;
}

function formatPriorConversation(messages: readonly AgentMessageLike[]): string {
  const lines: string[] = [];
  for (const message of messages) {
    if (message.role !== 'user' && message.role !== 'assistant') {
      continue;
    }
    const text = extractPlainText(message.content).trim();
    if (!text) {
      continue;
    }
    const speaker = message.role === 'user' ? 'User' : 'Assistant';
    lines.push(`${speaker}: ${text}`);
  }
  if (lines.length === 0) {
    return '';
  }
  let joined = lines.join('\n\n');
  if (joined.length > MAX_PRIOR_CONVERSATION_CHARS) {
    joined = `...[earlier conversation omitted]\n\n${joined.slice(-MAX_PRIOR_CONVERSATION_CHARS)}`;
  }
  return `<prior_conversation>\n${joined}\n</prior_conversation>`;
}

function extractPlainText(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return '';
  }
  const parts: string[] = [];
  for (const rawBlock of content) {
    if (!rawBlock || typeof rawBlock !== 'object') {
      continue;
    }
    const block = rawBlock as Record<string, unknown>;
    if (block.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
      parts.push(block.text);
    }
  }
  return parts.join('\n');
}

function formatFilePlaceholder(block: FileBlock): string {
  const att = block.attachment ?? {};
  const label = pickStr(att.name, att.filename, att.path, att.filePath) ?? 'file';
  const pathHint = pickStr(att.path, att.filePath);
  const sizeHint = typeof att.bytes === 'number'
    ? `${att.bytes} bytes`
    : typeof att.size === 'number'
      ? `${att.size} bytes`
      : undefined;
  const details = [pathHint ? `path=${pathHint}` : '', sizeHint ? `size=${sizeHint}` : ''].filter(Boolean).join(', ');
  return details ? `[Attached file: ${label} (${details})]` : `[Attached file: ${label}]`;
}

function createAbortError(message: string): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}
