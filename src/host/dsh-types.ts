import type { CordisContext } from '@dsh-plugin/dsh-loader';
import type { SessionEventLike } from '../protocol/messages.js';
import type { SessionSandboxMode } from '../protocol/types.js';

export interface DshSessionLike {
  readonly id: string;
  readonly seq: number;
  readonly events?: readonly SessionEventLike[];
  snapshotEvents?(fromSeq?: number, toSeqExclusive?: number): readonly SessionEventLike[];
  readonly inheritedEventCount?: number;
  readonly header: {
    readonly id: string;
    readonly cwd?: string;
    readonly parentSession?: string;
    readonly seedLength?: number;
    readonly agentPreset?: string;
    readonly [key: string]: unknown;
  };
  append(
    type: string,
    data: Record<string, unknown>,
    opts?: { surfaceOp?: 'append'; sourceEventSeqs?: number[] },
  ): { seq: number };
}

export interface DshSessionDataLike {
  readonly header: DshSessionLike['header'];
  readonly inheritedEventCount?: number;
  snapshotEvents?(fromSeq?: number, toSeqExclusive?: number): readonly SessionEventLike[];
  flush(): Promise<void>;
  close(): Promise<void>;
}

export interface DshSessionDataServiceLike {
  create(
    headerOrId: string | Record<string, unknown>,
    metaOrOptions?: Record<string, unknown>,
    options?: Record<string, unknown>,
  ): Promise<DshSessionDataLike>;
  open(
    id: string,
    options: { mode: 'read' | 'write'; signal?: AbortSignal },
  ): Promise<DshSessionDataLike>;
}

export interface DshSessionStoreLike {
  prepare(id?: string, options?: Record<string, unknown>): DshSessionLike;
  prepare(data: DshSessionDataLike, options: { mode: 'create' | 'restore' }): DshSessionLike;
  enter(session: DshSessionLike): () => void;
  announce(session: DshSessionLike): void;
  flush(session: DshSessionLike): Promise<boolean>;
  get(id: string): DshSessionLike | undefined;
  list(): DshSessionLike[];
  fork(source: string | DshSessionLike, boundary?: number, childId?: string): DshSessionLike;
}

export interface DshAgentOptions {
  provider?: string;
  model?: string;
  maxTokens?: number;
}

export interface DshAgentLike {
  readonly id: string;
  readonly options: DshAgentOptions;
  readonly session: DshSessionLike;
  readonly inbox: unknown;
  readonly status: 'idle' | 'running';
  readonly ctx: HostCordisContext;
  cancel(cause: Record<string, unknown>, options?: { keepInbox?: boolean }): void;
  whenIdle(): Promise<void>;
  runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T>;
  send(message: Record<string, unknown>, target: 'next-turn' | 'next-step', wakeup: boolean): void;
  followup(message: Record<string, unknown>): void;
  steer(message: Record<string, unknown>): void;
  inject(message: Record<string, unknown>): void;
}

export interface DshAgentHandle {
  agent: DshAgentLike;
  dispose(): Promise<void>;
}

export interface DshAgentFactoryLike {
  createAgent(ownerCtx: HostCordisContext, options: Record<string, unknown>): Promise<DshAgentHandle>;
  resume(ownerCtx: HostCordisContext, options: Record<string, unknown>): Promise<DshAgentHandle>;
  createFromData?(
    ownerCtx: HostCordisContext,
    data: DshSessionDataLike,
    options: Record<string, unknown>,
  ): Promise<DshAgentHandle>;
}

export interface DshAgentRegistryLike {
  setFactory(factory: DshAgentFactoryLike): () => void;
  create(options: Record<string, unknown>): Promise<DshAgentHandle>;
  resume(options: Record<string, unknown>): Promise<DshAgentHandle>;
  createFromData?(
    ownerCtx: HostCordisContext,
    data: DshSessionDataLike,
    options: Record<string, unknown>,
  ): Promise<DshAgentHandle>;
  enter(agent: DshAgentLike): () => void;
  announce(agent: DshAgentLike, source?: string, signal?: AbortSignal): void | Promise<void>;
  get(id: string): DshAgentLike | undefined;
  list(): DshAgentLike[];
  withInitiator<T>(agent: DshAgentLike, op: () => T): T;
}

export interface DshApprovalServiceLike {
  readonly config?: {
    readonly policy?: 'ask' | 'never';
  };
  overrideOf?(session: DshSessionLike): 'ask' | 'never' | undefined;
  request(req: {
    agent: DshAgentLike;
    toolName: string;
    callId?: string;
    reason?: string;
    signal?: AbortSignal;
  }): Promise<'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'>;
}

export interface DshPermissionPresetsServiceLike {
  current?(session: DshSessionLike): string;
}

export interface DshSandboxPolicyServiceLike {
  readonly defaultMode?: SessionSandboxMode;
  resolve?(request?: { session?: DshSessionLike }): { mode?: SessionSandboxMode };
  overrideOf?(session: DshSessionLike): SessionSandboxMode | undefined;
}

export interface DshUserQuestionAnswerItem {
  id: string;
  selected: string[];
  custom?: string;
}

export interface DshUserQuestionsServiceLike {
  ask(req: {
    questions: Array<{
      id?: string;
      header?: string;
      question: string;
      multiSelect?: boolean;
      options: Array<{ label: string; description?: string }>;
    }>;
    agent?: DshAgentLike;
    signal?: AbortSignal;
  }): Promise<{
    answers?: readonly DshUserQuestionAnswerItem[] | Record<string, string | string[]>;
  }>;
}

export interface DshAgentPresetsServiceLike {
  register?(definition: {
    readonly id: string;
    readonly name?: string;
    readonly description?: string;
    readonly order?: number;
    readonly plugins: ReadonlyArray<Record<string, unknown>>;
  }): Promise<() => Promise<void>>;
  list(): Promise<Array<{ id: string; name?: string }>>;
  resolve?(id?: string): Promise<{ id: string; name?: string; broken?: string }>;
  mount?(agentCtx: HostCordisContext, id?: string): Promise<unknown>;
  recompose?(agentCtx: HostCordisContext, id: string): Promise<unknown>;
}

export interface DshSystemPromptServiceLike {
  section?(definition: {
    readonly name: string;
    readonly order: number;
    readonly text: string | ((context: { session?: DshSessionLike; agent?: DshAgentLike }) => string);
    readonly interpolate?: boolean;
  }): () => void;
}

export interface DshScopeHandle {
  readonly ctx: HostCordisContext;
  readonly rawDispose?: () => void | Promise<void>;
  dispose(): Promise<void>;
}

export type DshCreateScopeFn = (ctx: HostCordisContext, key: object) => DshScopeHandle;

export interface HostCordisFiberLike {
  readonly ctx: HostCordisContext;
  readonly state?: number;
  readonly committed?: Record<string, unknown>;
  assertActive?(): void;
  await?(): Promise<HostCordisFiberLike>;
  dispose?(): void | Promise<void>;
}

export interface DshStoredSessionHandle {
  readonly header?: DshSessionLike['header'];
  readonly inheritedEventCount?: number;
  read(
    offset?: number,
    length?: number,
    options?: { signal?: AbortSignal },
  ): Promise<{ events: SessionEventLike[]; eventState?: unknown }>;
  append?(events: readonly unknown[]): Promise<void>;
  flush?(): Promise<void>;
  close(): Promise<void>;
}

export interface DshSessionPersistenceLike {
  create?(
    header: Record<string, unknown>,
    options?: { inheritedEventCount?: number; signal?: AbortSignal },
  ): Promise<DshStoredSessionHandle>;
  open?(
    id: string,
    access: 'read' | 'write',
    options?: { signal?: AbortSignal },
  ): Promise<DshStoredSessionHandle>;
  prepare?(id: string, signal?: AbortSignal): Promise<{
    session: DshSessionLike;
    [Symbol.dispose](): void;
  }>;
  read?(id: string): Promise<{ events: SessionEventLike[] }>;
}

export interface DshProjectionRegistryLike {
  register<S>(definition: {
    key: string;
    stateSchema: unknown;
    init(header?: unknown, inheritedEventCount?: number): S;
    apply(state: S, event: Record<string, unknown>): S;
    wire?: {
      viewSchema: unknown;
      view(state: S): unknown;
      summary?: boolean;
    };
    stateVersion: number;
  }):
    | (() => void | Promise<void>)
    | (PromiseLike<{ dispose(): Promise<void> | void; stateOf?(session: unknown): S }> & (() => void | Promise<void>));
}

export interface DshToolGuardExecution {
  readonly name: string;
  readonly arguments?: Record<string, unknown>;
  readonly agent?: DshAgentLike;
}

export interface DshToolsRegistryLike {
  register?(definition: Record<string, unknown>): () => void;
  guard?(
    guardFn: (exec: DshToolGuardExecution) => string | { reason: string } | undefined,
  ): () => void;
}

export interface HostCordisContext extends CordisContext {
  readonly dshLoader?: unknown;
  readonly agent?: DshAgentLike;
  readonly fiber?: { assertActive(): void };
  readonly sessions?: DshSessionStoreLike;
  readonly agents?: DshAgentRegistryLike;
  readonly approval?: DshApprovalServiceLike;
  readonly userQuestions?: DshUserQuestionsServiceLike;
  readonly agentPresets?: DshAgentPresetsServiceLike;
  readonly sessionData?: DshSessionDataServiceLike;
  readonly sessionPersistence?: DshSessionPersistenceLike;
  readonly sessionProjections?: DshProjectionRegistryLike;
  readonly tools?: DshToolsRegistryLike;
  readonly systemPrompt?: DshSystemPromptServiceLike;
  readonly llm?: unknown;
  extend?(props: Record<string, unknown>): HostCordisContext;
  emit?(event: string, ...args: unknown[]): void;
  on?(event: string, listener: (...args: any[]) => void, options?: { global?: boolean }): () => void;
  inject?(deps: readonly string[], callback: (ctx: HostCordisContext) => void | (() => void)): () => void;
  plugin?(
    plugin:
      | ((ctx: HostCordisContext, config?: unknown) => void | Promise<void>)
      | {
          name?: string;
          inject?: readonly string[] | Record<string, unknown>;
          apply: (ctx: HostCordisContext, config?: unknown) => void | Promise<void>;
        },
    config?: unknown,
  ): HostCordisFiberLike & PromiseLike<HostCordisFiberLike>;
}
