import type { CordisContext } from '@dsh-plugin/dsh-loader';
import type { SessionEventLike } from '../protocol/messages.js';

export interface DshSessionLike {
  readonly id: string;
  readonly seq: number;
  readonly events: readonly SessionEventLike[];
  readonly header: {
    readonly id: string;
    readonly cwd?: string;
    readonly parentSession?: string;
    readonly seedLength?: number;
    readonly agentPreset?: string;
  };
  append(
    type: string,
    data: Record<string, unknown>,
    opts?: { surfaceOp?: 'append'; sourceEventSeqs?: number[] },
  ): { seq: number };
}

export interface DshSessionStoreLike {
  prepare(id?: string, options?: Record<string, unknown>): DshSessionLike;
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
}

export interface DshAgentRegistryLike {
  setFactory(factory: DshAgentFactoryLike): () => void;
  create(options: Record<string, unknown>): Promise<DshAgentHandle>;
  resume(options: Record<string, unknown>): Promise<DshAgentHandle>;
  enter(agent: DshAgentLike, owner: DshAgentLike | undefined): () => void;
  announce(agent: DshAgentLike): void;
  get(id: string): DshAgentLike | undefined;
  list(): DshAgentLike[];
  withInitiator<T>(agent: DshAgentLike, op: () => T): T;
}

export interface DshApprovalServiceLike {
  request(req: {
    agent: DshAgentLike;
    toolName: string;
    callId?: string;
    reason?: string;
    signal?: AbortSignal;
  }): Promise<'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'>;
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
  }): Promise<{ answers?: Record<string, string | string[]> }>;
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
  mount?(agentCtx: HostCordisContext, id?: string): Promise<unknown>;
}

export interface DshSessionPersistenceLike {
  prepare(id: string, signal?: AbortSignal): Promise<{
    session: DshSessionLike;
    [Symbol.dispose](): void;
  }>;
  read?(id: string): Promise<{ events: SessionEventLike[] }>;
}

export interface DshProjectionRegistryLike {
  register<S>(definition: {
    key: string;
    schema: unknown;
    init(): S;
    apply(state: S, event: Record<string, unknown>): S;
    view(state: S): unknown;
    stateVersion: number;
  }): () => void;
}

export interface DshToolsRegistryLike {
  register?(definition: Record<string, unknown>): () => void;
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
  readonly sessionPersistence?: DshSessionPersistenceLike;
  readonly sessionProjections?: DshProjectionRegistryLike;
  readonly tools?: DshToolsRegistryLike;
  extend?(props: Record<string, unknown>): HostCordisContext;
  emit?(event: string, ...args: unknown[]): void;
  inject?(deps: readonly string[], callback: (ctx: HostCordisContext) => void | (() => void)): () => void;
}
