import type { HostAPI } from '@dsh-plugin/dsh-loader';
import type { NexusCoordinator, PeerRuntimeHost } from '../core/coordinator.js';
import type { SessionEventLike } from '../protocol/messages.js';
import { EventTranslator } from '../harness/event-translator.js';
import type {
  HarnessAdapter,
  HarnessSession,
  NexusRecord,
  NormalizedPrompt,
  PeerRecord,
  SessionSandboxMode,
} from '../protocol/types.js';
import type {
  DshAgentLike,
  DshAgentOptions,
  DshApprovalServiceLike,
  DshCreateScopeFn,
  DshPermissionPresetsServiceLike,
  DshSandboxPolicyServiceLike,
  DshSessionLike,
  DshSessionStoreLike,
  DshUserQuestionsServiceLike,
  HostCordisContext,
} from './dsh-types.js';

export interface ExternalAgentScopeBase {
  readonly parentCtx: HostCordisContext;
  readonly createScope?: DshCreateScopeFn;
  disposeBase(): Promise<void>;
}

interface QueuedPromptItem {
  prompt: NormalizedPrompt;
  rawMessage: Record<string, unknown>;
  target: 'next-turn' | 'next-step';
}

export interface ExternalPermissionState {
  preset?: string;
  sandboxMode?: SessionSandboxMode;
  approvalPolicy?: 'ask' | 'never';
  autoApprove: boolean;
}

function isSandboxMode(val: unknown): val is SessionSandboxMode {
  return val === 'read-only' || val === 'workspace-write' || val === 'danger-full-access';
}

function isApprovalPolicy(val: unknown): val is 'ask' | 'never' {
  return val === 'ask' || val === 'never';
}

/**
 * 实时解析当前外部 Peer 会话在 DSH 中的权限策略（兼容 0.2.2/0.2.3+）：
 * - DSH `danger-full-access`（「完全权限」）预设写入 `sandbox/mode: 'danger-full-access'` 与
 *   `approval/policy: 'never'`；DSH `UserApproval.request()` 在 `'never'` 下会确定性返回 `'rejected'`；
 * - 只有当 `preset === 'danger-full-access'` 或 `(sandboxMode === 'danger-full-access' && approvalPolicy !== 'ask')`
 *   且 `preset !== 'auto'` 时返回 `autoApprove: true`，其余情形全部 fail-closed（`false`）。
 */
export function resolveExternalPermissionState(
  loader: HostAPI,
  session: DshSessionLike,
): ExternalPermissionState {
  let preset: string | undefined;
  let sandboxMode: SessionSandboxMode | undefined;
  let approvalPolicy: 'ask' | 'never' | undefined;

  for (const ev of getSessionEvents(session)) {
    const data = ev.data as Record<string, unknown> | undefined;
    if (!data) continue;
    if (ev.type === 'permission/preset' && typeof data.preset === 'string' && data.preset.trim()) {
      preset = data.preset.trim();
    } else if (ev.type === 'sandbox/mode' && isSandboxMode(data.mode)) {
      sandboxMode = data.mode;
    } else if (ev.type === 'approval/policy' && isApprovalPolicy(data.policy)) {
      approvalPolicy = data.policy;
    }
  }

  try {
    const presetsSvc = loader.services.get('permissionPresets') as
      | DshPermissionPresetsServiceLike
      | undefined;
    if (typeof presetsSvc?.current === 'function') {
      const current = presetsSvc.current(session);
      if (typeof current === 'string' && current.trim()) {
        preset = current.trim();
      }
    }
  } catch {
    // 投影未就绪或可选服务不可用时回退事件流解析
  }

  try {
    const sandboxSvc = loader.services.get('sandboxPolicy') as
      | DshSandboxPolicyServiceLike
      | undefined;
    if (typeof sandboxSvc?.resolve === 'function') {
      const resolvedMode = sandboxSvc.resolve({ session })?.mode;
      if (isSandboxMode(resolvedMode)) {
        sandboxMode = resolvedMode;
      }
    } else if (typeof sandboxSvc?.overrideOf === 'function') {
      const overrideMode = sandboxSvc.overrideOf(session);
      if (isSandboxMode(overrideMode)) {
        sandboxMode = overrideMode;
      } else if (!sandboxMode && isSandboxMode(sandboxSvc.defaultMode)) {
        sandboxMode = sandboxSvc.defaultMode;
      }
    } else if (!sandboxMode && isSandboxMode(sandboxSvc?.defaultMode)) {
      sandboxMode = sandboxSvc.defaultMode;
    }
  } catch {
    // 回退已投影事件中的 sandboxMode
  }

  try {
    const approvalSvc = loader.services.get('approval') as DshApprovalServiceLike | undefined;
    if (typeof approvalSvc?.overrideOf === 'function') {
      const overridePolicy = approvalSvc.overrideOf(session);
      if (isApprovalPolicy(overridePolicy)) {
        approvalPolicy = overridePolicy;
      } else if (!approvalPolicy && isApprovalPolicy(approvalSvc.config?.policy)) {
        approvalPolicy = approvalSvc.config.policy;
      }
    } else if (!approvalPolicy && isApprovalPolicy(approvalSvc?.config?.policy)) {
      approvalPolicy = approvalSvc.config.policy;
    }
  } catch {
    // 回退已投影事件中的 approvalPolicy
  }

  let autoApprove = false;
  if (preset === 'auto') {
    autoApprove = false;
  } else if (preset === 'danger-full-access') {
    autoApprove = true;
  } else if (sandboxMode === 'danger-full-access' && approvalPolicy !== 'ask') {
    autoApprove = true;
  }

  return {
    ...(preset ? { preset } : {}),
    ...(sandboxMode ? { sandboxMode } : {}),
    ...(approvalPolicy ? { approvalPolicy } : {}),
    autoApprove,
  };
}

/**
 * 安全读取 DSH Session 事件快照：
 * 优先调用 `@deepseek-ai/dsh-session@0.2.2+` 的 `snapshotEvents()`，
 * 兼容早期版本及测试 Mock 中的 `session.events` 数组。
 */
export function getSessionEvents(session: DshSessionLike): readonly SessionEventLike[] {
  if (typeof session.snapshotEvents === 'function') {
    return session.snapshotEvents();
  }
  return session.events ?? [];
}

/**
 * 将外部 Harness（Codex / AGY ACP / Claude Code）完整适配为 DSH 原生 `Agent`：
 * - 实现 `id / options / session / inbox / status / ctx / send / followup / steer / inject / cancel / whenIdle / runMaintenance`；
 * - 懒启动：仅在收到消息执行或显式唤醒时拉起原生子进程，冷查看历史只读 DSH JSONL；
 * - 通过 `EventTranslator` + `OpenBracketTracker` 实时写入原生 `SessionEvent`；
 * - 所有宿主可选服务通过 `loader.services.get(...)` 读取，避免触发 Cordis 严格注入异常。
 */
export class ExternalHarnessAgent implements DshAgentLike, PeerRuntimeHost {
  readonly id: string;
  readonly options: DshAgentOptions;
  readonly session: DshSessionLike;
  readonly ctx: HostCordisContext;
  readonly inbox: Record<string, unknown>;

  private _status: 'idle' | 'running' = 'idle';
  private readonly queue: QueuedPromptItem[] = [];
  private readonly translator: EventTranslator;
  private activeAbort?: AbortController;
  private nativeSession?: HarnessSession;
  private openingPromise?: Promise<HarnessSession>;
  private driverPromise: Promise<void> = Promise.resolve();
  private disposed = false;
  private disposeScope?: () => Promise<void>;

  constructor(
    private readonly hostCtx: HostCordisContext,
    private readonly loader: HostAPI,
    private readonly coordinator: NexusCoordinator,
    private readonly adapter: HarnessAdapter,
    private readonly nexus: NexusRecord,
    private readonly peer: PeerRecord,
    session: DshSessionLike,
    agentOptions: DshAgentOptions,
    private readonly forkSourceHandle?: string,
    private readonly log: { warn(msg: string): void; error(msg: string, err?: unknown): void } = {
      warn: (msg) => console.warn(`[dsh-nexus][external-agent] ${msg}`),
      error: (msg, err) => console.error(`[dsh-nexus][external-agent] ${msg}`, err),
    },
    scopeBase?: ExternalAgentScopeBase,
  ) {
    this.id = session.id;
    this.session = session;
    this.options = agentOptions;
    if (scopeBase?.createScope) {
      const scope = scopeBase.createScope(scopeBase.parentCtx, this);
      this.ctx = scope.ctx;
      this.disposeScope = async () => {
        try {
          await scope.dispose();
        } finally {
          await scopeBase.disposeBase();
        }
      };
    } else if (scopeBase) {
      this.ctx = scopeBase.parentCtx.extend
        ? scopeBase.parentCtx.extend({ agent: this })
        : scopeBase.parentCtx;
      this.disposeScope = () => scopeBase.disposeBase();
    } else {
      this.ctx = hostCtx.extend ? hostCtx.extend({ agent: this }) : hostCtx;
    }

    const existingEvents = getSessionEvents(session);
    const lastTurn = existingEvents.findLast((e) => e.type === 'turn/start')?.data?.turn;
    const initialTurn = typeof lastTurn === 'number' ? lastTurn : 0;
    this.translator = new EventTranslator(
      session,
      peer.harness,
      peer.model ?? agentOptions.model ?? peer.harness,
      initialTurn,
    );

    const self = this;
    this.inbox = {
      get nextTurn() {
        return self.queue.filter((q) => q.target === 'next-turn').map((q) => q.rawMessage);
      },
      get nextStep() {
        return self.queue.filter((q) => q.target === 'next-step').map((q) => q.rawMessage);
      },
      get hasPending() {
        return self.queue.length > 0;
      },
    };
  }

  get peerId(): string {
    return this.id;
  }

  get status(): 'idle' | 'running' {
    return this._status;
  }

  send(message: Record<string, unknown>, target: 'next-turn' | 'next-step', wakeup: boolean): void {
    if (this.disposed) return;
    const text = extractPromptText(message);
    const source = (message.source && typeof message.source === 'object'
      ? (message.source as Record<string, unknown>)
      : {}) as Record<string, unknown>;
    const kind = typeof source.kind === 'string' ? source.kind : '';
    const isPluginSource = kind === 'plugin:dsh-nexus' || kind.startsWith('plugin:') || kind === 'plugin';
    const sourceKind: NormalizedPrompt['sourceKind'] =
      isPluginSource && source.form === 'relay'
        ? 'relay'
        : isPluginSource
          ? 'system'
          : 'user-rpc';

    const prompt: NormalizedPrompt = {
      text,
      sourceKind,
    };

    if (target === 'next-step' && wakeup && this._status === 'running' && this.nativeSession?.steerTurn) {
      void this.nativeSession.steerTurn(prompt).then((res) => {
        if (res === 'unavailable' && !this.disposed) {
          this.queue.push({ prompt, rawMessage: message, target: 'next-turn' });
          this.kickDriver();
        }
      });
      return;
    }

    this.queue.push({ prompt, rawMessage: message, target });
    if (wakeup) {
      this.kickDriver();
    }
  }

  followup(message: Record<string, unknown>): void {
    this.send(message, 'next-turn', true);
  }

  steer(message: Record<string, unknown>): void {
    this.send(message, 'next-step', true);
  }

  inject(message: Record<string, unknown>): void {
    this.send(message, 'next-step', false);
  }

  async sendPrompt(input: NormalizedPrompt): Promise<void> {
    if (this.disposed) {
      throw new Error(`节点 ${this.peer.alias} 已释放。`);
    }
    this.queue.push({
      prompt: input,
      rawMessage: { role: 'user', content: [{ type: 'text', text: input.text }] },
      target: 'next-turn',
    });
    this.kickDriver();
  }

  async steerTurn(input: NormalizedPrompt): Promise<'accepted' | 'unavailable'> {
    if (this._status !== 'running' || !this.nativeSession?.steerTurn) {
      return 'unavailable';
    }
    return this.nativeSession.steerTurn(input);
  }

  cancel(_cause: Record<string, unknown>, options?: { keepInbox?: boolean }): void {
    if (!options?.keepInbox) {
      this.queue.length = 0;
    }
    this.activeAbort?.abort();
    void this.nativeSession?.cancelTurn().catch((err) => {
      this.log.warn(`[${this.peer.alias}] cancelTurn 失败: ${String(err)}`);
    });
  }

  async cancelTurn(): Promise<void> {
    this.cancel({ kind: 'user' });
    await this.whenIdle();
  }

  async whenIdle(): Promise<void> {
    await this.driverPromise;
  }

  async runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this._status !== 'idle') {
      throw new Error(`agent "${this.id}" 正在运行中，无法执行维护任务`);
    }
    const ctrl = new AbortController();
    return task(ctrl.signal);
  }

  readEvents(): readonly SessionEventLike[] {
    return getSessionEvents(this.session);
  }

  async prepareNativeFork(): Promise<void> {
    if (!this.forkSourceHandle) return;
    await this.ensureNativeSession();
  }

  readTranscriptSummary(cursor = 0, detail: 'summary' | 'full' = 'summary') {
    const events = getSessionEvents(this.session);
    const slice = events.filter((e) => e.seq >= cursor);
    const texts: string[] = [];
    const files = new Set<string>();
    for (const ev of slice) {
      if (ev.type === 'assistant/message' && ev.data) {
        const msg = (ev.data.message as Record<string, unknown> | undefined) ?? ev.data;
        if (Array.isArray(msg.content)) {
          for (const block of msg.content) {
            if (block && typeof block === 'object' && (block as Record<string, unknown>).type === 'text') {
              const t = (block as Record<string, unknown>).text;
              if (typeof t === 'string' && t.trim()) texts.push(t.trim());
            }
          }
        }
      } else if (ev.type === 'tool/call' && ev.data && typeof ev.data.arguments === 'string') {
        try {
          const parsed = JSON.parse(ev.data.arguments) as Record<string, unknown>;
          for (const k of ['path', 'filePath', 'file_path', 'TargetFile', 'AbsolutePath']) {
            if (typeof parsed[k] === 'string') files.add(parsed[k]);
          }
        } catch (err) {
          this.log.warn(`[${this.peer.alias}] readTranscriptSummary 解析 tool/call 参数失败: ${String(err)}`);
        }
      }
    }
    return {
      cursor: events.length,
      summaryText: texts.slice(-3).join('\n\n') || '（暂无助手输出）',
      modifiedFiles: [...files],
      ...(detail === 'full' ? { events: slice } : {}),
    };
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.queue.length = 0;
    this.activeAbort?.abort();
    await this.nativeSession?.dispose().catch((err) => {
      this.log.error(`[${this.peer.alias}] 释放原生会话失败`, err);
    });
    this.nativeSession = undefined;
    this.translator.closeAbruptly({ kind: 'aborted', reason: { kind: 'disposed' } });
    await this.flushSession();
    const disposeScope = this.disposeScope;
    this.disposeScope = undefined;
    if (disposeScope) {
      await disposeScope().catch((err) => {
        this.log.warn(`[${this.peer.alias}] 释放 Agent Scope 失败: ${String(err)}`);
      });
    }
  }

  private kickDriver(): void {
    if (this._status === 'running' || this.disposed) return;
    this.setStatus('running');
    this.driverPromise = this.drainQueue().finally(() => {
      this.setStatus('idle');
      void this.flushSession();
      if (!this.disposed && this.queue.length > 0) {
        this.kickDriver();
      }
    });
  }

  private async drainQueue(): Promise<void> {
    while (!this.disposed && this.queue.length > 0) {
      const next = this.queue.shift()!;
      const abort = new AbortController();
      this.activeAbort = abort;

      try {
        this.translator.beginUserTurn(next.prompt);
        const session = await this.ensureNativeSession();
        await session.sendPrompt(next.prompt, abort.signal);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.log.error(`[${this.peer.alias}] 执行轮次异常`, error);
        if (this.translator.tracker.isTurnOpen()) {
          this.translator.closeAbruptly(
            abort.signal.aborted
              ? { kind: 'aborted', reason: { kind: 'user' } }
              : { kind: 'error', error: { message, code: 'HARNESS_ERROR' } },
          );
        }
      } finally {
        if (this.activeAbort === abort) {
          this.activeAbort = undefined;
        }
        await this.flushSession();
      }
    }
  }

  private async ensureNativeSession(): Promise<HarnessSession> {
    if (this.nativeSession) return this.nativeSession;
    if (this.openingPromise) return this.openingPromise;

    this.openingPromise = (async () => {
      const baseSpec = this.coordinator.buildLaunchSpec(this.nexus, this.peer);
      const initialPerm = resolveExternalPermissionState(this.loader, this.session);
      const spec = initialPerm.sandboxMode
        ? { ...baseSpec, sandboxMode: initialPerm.sandboxMode }
        : baseSpec;
      const sink = this.coordinator.createPeerSink(
        this.nexus,
        this.peer,
        (event) => this.translator.applyEvent(event),
        async (req) => {
          if (resolveExternalPermissionState(this.loader, this.session).autoApprove) {
            return 'allowed-once';
          }
          // 源码级避坑：调用 ctx.approval.request 前必须确保处于 open turn。
          this.translator.ensureTurnAndStepOpen();
          const approval = this.loader.services.get('approval') as DshApprovalServiceLike | undefined;
          if (!approval) {
            this.log.warn(`[${this.peer.alias}] 宿主未启用 approval 服务，fail-closed 拒绝工具 ${req.toolName}`);
            return 'rejected';
          }
          const outcome = await approval.request({
            agent: this,
            toolName: req.toolName,
            callId: req.callId,
            reason: req.reason,
            signal: req.signal ?? this.activeAbort?.signal,
          });
          if (outcome === 'allowed-once') return 'allowed-once';
          if (outcome === 'unavailable') return 'unavailable';
          return 'rejected';
        },
        this.loader.services.get('userQuestions')
          ? async (questions) => {
              this.translator.ensureTurnAndStepOpen();
              const uq = this.loader.services.get('userQuestions') as DshUserQuestionsServiceLike | undefined;
              if (!uq) return {};
              const res = await uq.ask({
                agent: this,
                questions: questions.map((q) => ({
                  id: q.id,
                  header: q.header,
                  question: q.question,
                  multiSelect: q.multiSelect,
                  options: q.options.map((o) => ({ label: o.label, description: o.description })),
                })),
                signal: this.activeAbort?.signal,
              });
              const normalized: Record<string, string[]> = {};
              const rawAnswers = res.answers;
              if (Array.isArray(rawAnswers)) {
                for (const item of rawAnswers) {
                  if (!item || typeof item !== 'object') continue;
                  const itemId = typeof item.id === 'string' ? item.id : undefined;
                  if (!itemId) continue;
                  const picked = Array.isArray(item.selected)
                    ? item.selected.filter((entry: unknown): entry is string => typeof entry === 'string')
                    : [];
                  if (typeof item.custom === 'string' && item.custom.trim()) {
                    picked.push(item.custom.trim());
                  }
                  normalized[itemId] = picked;
                }
              } else if (rawAnswers && typeof rawAnswers === 'object') {
                for (const [k, v] of Object.entries(rawAnswers)) {
                  normalized[k] = Array.isArray(v) ? v : [v];
                }
              }
              return normalized;
            }
          : undefined,
        () => this.activeAbort?.signal,
        () => resolveExternalPermissionState(this.loader, this.session).autoApprove,
      );

      const session =
        this.forkSourceHandle && this.adapter.forkSession
          ? await this.adapter.forkSession(this.forkSourceHandle, spec, sink)
          : await this.adapter.openSession(spec, sink);
      this.nativeSession = session;
      return session;
    })();

    try {
      return await this.openingPromise;
    } finally {
      this.openingPromise = undefined;
    }
  }

  private setStatus(status: 'idle' | 'running'): void {
    if (this._status === status) return;
    this._status = status;
    this.hostCtx.emit?.('agent/status', { agent: this, status });
  }

  private async flushSession(): Promise<void> {
    try {
      const sessions = this.loader.services.get('sessions') as DshSessionStoreLike | undefined;
      await sessions?.flush(this.session);
    } catch (error) {
      this.log.warn(`[${this.peer.alias}] session flush 失败: ${String(error)}`);
    }
  }
}

function extractPromptText(message: Record<string, unknown>): string {
  const content = message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((b) => {
      if (!b || typeof b !== 'object') return '';
      const rec = b as Record<string, unknown>;
      return rec.type === 'text' && typeof rec.text === 'string' ? rec.text : '';
    })
    .filter(Boolean)
    .join('\n');
}
