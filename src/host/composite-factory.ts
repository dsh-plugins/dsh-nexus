import { randomUUID } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { HostAPI } from '@dsh-plugin/dsh-loader';
import type { NexusCoordinator, PeerRuntimeHost } from '../core/coordinator.js';
import type { SessionEventLike } from '../protocol/messages.js';
import {
  PRESET_TO_HARNESS,
  type HarnessAdapter,
  type HarnessId,
  type NexusRecord,
  type NormalizedPrompt,
  type PeerRecord,
} from '../protocol/types.js';
import type {
  DshAgentFactoryLike,
  DshAgentHandle,
  DshAgentLike,
  DshAgentPresetsServiceLike,
  DshAgentRegistryLike,
  DshCreateScopeFn,
  DshSessionDataLike,
  DshSessionDataServiceLike,
  DshSessionPersistenceLike,
  DshSessionStoreLike,
  DshStoredSessionHandle,
  HostCordisContext,
  HostCordisFiberLike,
} from './dsh-types.js';
import {
  ExternalHarnessAgent,
  type ExternalAgentScopeBase,
  getSessionEvents,
} from './external-agent.js';

interface BoxedAgentFactory {
  target: DshAgentFactoryLike;
}

const AGENT_SCOPE_SERVICES = [
  'agents',
  'sessions',
  'tools',
  'systemPrompt',
  'llm',
  'sessionProjections',
  'sessionData',
] as const;

function isBoxedAgentFactory(value: unknown): value is BoxedAgentFactory {
  return Boolean(
    value
    && typeof value === 'object'
    && 'target' in value
    && typeof (value as { target?: { createAgent?: unknown } }).target?.createAgent === 'function',
  );
}

async function loadDshScopeCreateFn(
  ctx: HostCordisContext,
  loader: HostAPI,
): Promise<DshCreateScopeFn | undefined> {
  const scopePkg = '@deepseek-ai/dsh-scope';
  const agentPkg = '@deepseek-ai/dsh-agent';

  const cordisLoader = (
    (typeof ctx.get === 'function' ? ctx.get('loader') : undefined)
    ?? loader.services.get('loader')
  ) as { import?(specifier: string): Promise<Record<string, unknown>> } | undefined;

  if (typeof cordisLoader?.import === 'function') {
    try {
      const mod = await cordisLoader.import(scopePkg);
      if (typeof mod?.createScope === 'function') {
        return mod.createScope as DshCreateScopeFn;
      }
    } catch {
      // 继续尝试从当前运行的 @deepseek-ai/dsh 包解析。
    }
  }

  const entryArg = process.argv[1];
  if (entryArg) {
    try {
      let dir = dirname(realpathSync(entryArg));
      for (let i = 0; i < 5; i += 1) {
        const manifestPath = join(dir, 'package.json');
        try {
          const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { name?: string };
          if (manifest.name === '@deepseek-ai/dsh') {
            const req = createRequire(manifestPath);
            let resolved: string | undefined;
            try {
              resolved = req.resolve(scopePkg);
            } catch {
              try {
                const agentEntry = req.resolve(agentPkg);
                resolved = createRequire(agentEntry).resolve(scopePkg);
              } catch {
                resolved = undefined;
              }
            }
            if (resolved) {
              const mod = (await import(pathToFileURL(resolved).href)) as { createScope?: unknown };
              if (typeof mod?.createScope === 'function') {
                return mod.createScope as DshCreateScopeFn;
              }
            }
            break;
          }
        } catch {
          // 当前目录不含 @deepseek-ai/dsh manifest，继续向上探测。
        }
        const parent = dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
    } catch {
      // 忽略 argv 路径解析异常，继续回退到默认动态导入。
    }
  }

  try {
    const mod = (await import(scopePkg)) as { createScope?: unknown };
    if (typeof mod?.createScope === 'function') {
      return mod.createScope as DshCreateScopeFn;
    }
  } catch {
    // 非 DSH 或无 dsh-scope 环境时回退为 extend 模式。
  }

  return undefined;
}

async function prepareExternalAgentScopeBase(
  ctx: HostCordisContext,
  loader: HostAPI,
  getCreateScope: () => Promise<DshCreateScopeFn | undefined>,
): Promise<ExternalAgentScopeBase> {
  const presentDeps = AGENT_SCOPE_SERVICES.filter(
    (name) => (typeof ctx.get === 'function' ? ctx.get(name) : undefined) !== undefined
      || loader.services.get(name) !== undefined,
  );

  const mountInjectorFiber = async (deps: readonly string[]): Promise<HostCordisFiberLike | undefined> => {
    if (deps.length === 0 || typeof ctx.plugin !== 'function') {
      return undefined;
    }
    let activated = false;
    try {
      const fiber = ctx.plugin({
        name: 'dsh-nexus:agent-scope-base',
        inject: [...deps],
        apply: () => {
          activated = true;
        },
      });
      const settled = typeof fiber?.await === 'function' ? await fiber.await() : await Promise.resolve(fiber);
      if (activated && settled?.ctx) {
        return settled;
      }
      await Promise.resolve(settled?.dispose?.()).catch(() => {});
    } catch {
      // 若某个服务在该 DSH 版本或当前作用域不可用，交由调用方逐项探测可用集合。
    }
    return undefined;
  };

  let injectorFiber = await mountInjectorFiber(presentDeps);
  if (!injectorFiber && presentDeps.length > 1) {
    const verifiedDeps: string[] = [];
    for (const dep of presentDeps) {
      const probe = await mountInjectorFiber([dep]);
      if (probe) {
        verifiedDeps.push(dep);
        await Promise.resolve(probe.dispose?.()).catch(() => {});
      }
    }
    if (verifiedDeps.length > 0) {
      injectorFiber = await mountInjectorFiber(verifiedDeps);
    }
  }

  const createScope = await getCreateScope();
  return {
    parentCtx: injectorFiber?.ctx ?? ctx,
    ...(createScope ? { createScope } : {}),
    disposeBase: async () => {
      await Promise.resolve(injectorFiber?.dispose?.());
    },
  };
}

/**
 * 装饰 `AgentRegistry` 的工厂实现（`CompositeAgentFactory`）：
 * - 全部宿主服务通过 `loader.services.get(...)` 获取，避免触犯 Cordis 严格注入检查；
 * - 兼容 `@deepseek-ai/dsh-agent@0.2.2+` 的 `factory = { target }` 盒装结构及裸工厂结构；
 * - 若会话预设为历史遗留 `nexus-codex` / `nexus-agy` / `nexus-claude` 或已注册为外部 Harness Peer，
 *   构造并发布带真实作用域与服务注入的 `ExternalHarnessAgent`；
 * - 订阅 `agent/status` 全局事件同步 `dsh-native` 节点状态；
 * - 卸载插件时通过 `loader.patch.method` 自动恢复原工厂与事件监听。
 */
export function installCompositeAgentFactory(params: {
  ctx: HostCordisContext;
  loader: HostAPI;
  coordinator: NexusCoordinator;
  adapters: ReadonlyMap<HarnessId, HarnessAdapter>;
  log: { info(msg: string): void; warn(msg: string): void; error(msg: string, err?: unknown): void };
}): () => void {
  const { ctx, loader, coordinator, adapters, log } = params;
  const agents = loader.services.get('agents') as DshAgentRegistryLike | undefined;
  const sessions = loader.services.get('sessions') as DshSessionStoreLike | undefined;
  if (!agents || !sessions) {
    throw new Error('dsh-nexus 需要宿主已挂载 agents 与 sessions 服务。');
  }

  let dshScopePromise: Promise<DshCreateScopeFn | undefined> | undefined;
  const getCreateScope = (): Promise<DshCreateScopeFn | undefined> =>
    (dshScopePromise ??= loadDshScopeCreateFn(ctx, loader));

  let baseFactory: DshAgentFactoryLike | undefined;
  let wasBoxedFactory = false;
  const managedHandles = new Map<string, DshAgentHandle>();

  const isExternalHarness = (harness: HarnessId | undefined): harness is Exclude<HarnessId, 'dsh-native'> =>
    harness === 'codex' || harness === 'agy-acp' || harness === 'claude-code';

  const resolveExternalHarness = (
    sessionId: string,
    agentPreset?: string,
  ): { harness: Exclude<HarnessId, 'dsh-native'>; nexus?: NexusRecord; peer?: PeerRecord } | undefined => {
    const bound = coordinator.findPeerBySessionId(sessionId);
    if (bound && isExternalHarness(bound.peer.harness)) {
      return { harness: bound.peer.harness, nexus: bound.nexus, peer: bound.peer };
    }
    if (agentPreset && PRESET_TO_HARNESS[agentPreset]) {
      const mapped = PRESET_TO_HARNESS[agentPreset];
      if (isExternalHarness(mapped)) {
        return { harness: mapped };
      }
    }
    return undefined;
  };

  const initializeExternalFromData = async (
    data: DshSessionDataLike,
    options: {
      mode: 'create' | 'restore';
      agentOptions?: unknown;
      setup?: unknown;
      signal?: AbortSignal;
    },
  ): Promise<DshAgentHandle> => {
    const sessionId = String(data.header?.id ?? '');
    const preset = typeof data.header?.agentPreset === 'string' ? data.header.agentPreset : undefined;
    const ext = resolveExternalHarness(sessionId, preset);
    const adapter = ext ? adapters.get(ext.harness) : undefined;
    if (!ext || !adapter) {
      await data.close().catch(() => {});
      throw new Error(`未注册或无法识别外部 Harness 会话：${sessionId}`);
    }

    let session: ReturnType<DshSessionStoreLike['prepare']>;
    try {
      session = sessions.prepare(data, { mode: options.mode });
    } catch (error) {
      await data.close().catch(() => {});
      throw error;
    }

    let detachSession: (() => void) | undefined;
    let detachAgent: (() => void) | undefined;
    let scopeBase: ExternalAgentScopeBase | undefined;
    let agent: ExternalHarnessAgent | undefined;
    try {
      // DSH 0.2.3+ Persistence Invariant: seed/resume markers buffered prior to entry must flush BEFORE sessions.enter();
      // once entered, live session/event listeners write to the same handle, so flushing post-entry would double-append.
      if (options.signal?.aborted !== true) {
        await data.flush();
      }

      const cwdRaw = data.header?.cwd;
      const cwd = typeof cwdRaw === 'string' && cwdRaw.trim() ? resolve(cwdRaw) : process.cwd();
      const bound =
        ext.nexus && ext.peer
          ? { nexus: ext.nexus, peer: ext.peer }
          : await coordinator.ensureSessionBoundToNexus({
              sessionId,
              alias: `${ext.harness}-${sessionId.slice(-4)}`,
              harness: ext.harness,
              cwd,
              model: (options.agentOptions as Record<string, unknown> | undefined)?.model as string | undefined,
            });

      const sourceHandle =
        options.mode === 'create' && bound.peer.forkMode === 'native' && bound.peer.forkedFromPeerId
          ? bound.nexus.peers.find((p) => p.peerId === bound.peer.forkedFromPeerId)?.nativeHandle
          : undefined;

      scopeBase = await prepareExternalAgentScopeBase(ctx, loader, getCreateScope);
      agent = new ExternalHarnessAgent(
        ctx,
        loader,
        coordinator,
        adapter,
        bound.nexus,
        bound.peer,
        session,
        (options.agentOptions as Record<string, unknown> | undefined) ?? {},
        sourceHandle,
        log,
        scopeBase,
      );

      detachSession = sessions.enter(session);
      sessions.announce(session);

      if (typeof options.setup === 'function') {
        const commitObj = await (
          options.setup as (c: HostCordisContext, a?: DshAgentLike) => Promise<{ commit?(): void } | void>
        )(agent.ctx, agent);
        commitObj?.commit?.();
      }

      detachAgent = agents.enter(agent);
      const source = options.mode === 'create' ? 'startup' : 'resume';
      await agents.announce(agent, source, options.signal);
      if (agents.announce.length <= 1) {
        ctx.emit?.('agent/session-start', { agent, source });
      }
      coordinator.registerLiveHost(bound.nexus, bound.peer, agent);

      const createdAgent = agent;
      return {
        agent: createdAgent,
        dispose: async () => {
          managedHandles.delete(sessionId);
          coordinator.unregisterLiveHost(sessionId);
          await createdAgent.dispose();
          await data.close().catch((err) => {
            log.warn(`关闭持久化数据句柄 ${sessionId} 失败: ${String(err)}`);
          });
          detachAgent?.();
          detachSession?.();
        },
      };
    } catch (error) {
      if (agent) {
        await agent.dispose().catch(() => {});
      } else if (scopeBase) {
        await scopeBase.disposeBase().catch(() => {});
      }
      detachAgent?.();
      detachSession?.();
      await data.close().catch(() => {});
      throw error;
    }
  };

  const compositeFactory: DshAgentFactoryLike = {
    createAgent: async (ownerCtx, options) => {
      const sessionId = String(options.sessionId ?? '');
      const meta = {
        ...((options.meta && typeof options.meta === 'object'
          ? (options.meta as Record<string, unknown>)
          : {}) as Record<string, unknown>),
      };
      if (typeof meta.cwd !== 'string' || !meta.cwd.trim()) {
        meta.cwd = process.cwd();
      } else {
        meta.cwd = resolve(meta.cwd);
      }
      const preset = typeof meta.agentPreset === 'string' ? meta.agentPreset : undefined;
      const ext = resolveExternalHarness(sessionId, preset);

      if (!ext) {
        if (!baseFactory) throw new Error('原生 AgentFactory 尚未就绪。');
        return baseFactory.createAgent(ownerCtx, options);
      }

      const adapter = adapters.get(ext.harness);
      if (!adapter) {
        throw new Error(`未注册适配器：${ext.harness}`);
      }

      const signal = options.signal instanceof AbortSignal ? options.signal : undefined;
      const sessionData = loader.services.get('sessionData') as DshSessionDataServiceLike | undefined;
      if (typeof sessionData?.create === 'function') {
        const data = await sessionData.create(sessionId, meta, {
          ...(options.seed !== undefined ? { seed: options.seed } : {}),
          ...(options.inheritedEventCount !== undefined ? { inheritedEventCount: options.inheritedEventCount } : {}),
          ...(options.parentSource !== undefined ? { parentSource: options.parentSource } : {}),
          ...(signal ? { signal } : {}),
        });
        return initializeExternalFromData(data, {
          mode: 'create',
          agentOptions: options.agentOptions,
          setup: options.setup,
          signal,
        });
      }

      const session = sessions.prepare(sessionId, {
        ...(options.seed !== undefined ? { seed: options.seed } : {}),
        ...(options.inheritedEventCount !== undefined ? { inheritedEventCount: options.inheritedEventCount } : {}),
        meta,
      });

      const persistence = loader.services.get('sessionPersistence') as DshSessionPersistenceLike | undefined;
      let storedHandle: DshStoredSessionHandle | undefined;
      if (persistence?.create) {
        storedHandle = await persistence.create(session.header as Record<string, unknown>, {
          inheritedEventCount: session.inheritedEventCount ?? 0,
          ...(signal ? { signal } : {}),
        });
        const initialEvents = getSessionEvents(session);
        if (initialEvents.length > 0 && storedHandle.append) {
          await storedHandle.append(initialEvents);
        }
      }

      let detachSession: (() => void) | undefined;
      let detachAgent: (() => void) | undefined;
      let scopeBase: ExternalAgentScopeBase | undefined;
      let agent: ExternalHarnessAgent | undefined;
      try {
        const cwd = meta.cwd as string;
        const bound =
          ext.nexus && ext.peer
            ? { nexus: ext.nexus, peer: ext.peer }
            : await coordinator.ensureSessionBoundToNexus({
                sessionId,
                alias: `${ext.harness}-${sessionId.slice(-4)}`,
                harness: ext.harness,
                cwd,
                model: (options.agentOptions as Record<string, unknown> | undefined)?.model as string | undefined,
              });

        const sourceHandle = bound.peer.forkedFromPeerId
          ? bound.nexus.peers.find((p) => p.peerId === bound.peer.forkedFromPeerId)?.nativeHandle
          : undefined;

        scopeBase = await prepareExternalAgentScopeBase(ctx, loader, getCreateScope);
        agent = new ExternalHarnessAgent(
          ctx,
          loader,
          coordinator,
          adapter,
          bound.nexus,
          bound.peer,
          session,
          (options.agentOptions as Record<string, unknown> | undefined) ?? {},
          bound.peer.forkMode === 'native' ? sourceHandle : undefined,
          log,
          scopeBase,
        );

        detachSession = sessions.enter(session);
        sessions.announce(session);

        if (typeof options.setup === 'function') {
          const commitObj = await (
            options.setup as (c: HostCordisContext, a?: DshAgentLike) => Promise<{ commit?(): void } | void>
          )(agent.ctx, agent);
          commitObj?.commit?.();
        }

        detachAgent = agents.enter(agent);
        await agents.announce(agent, 'startup', signal);
        if (agents.announce.length <= 1) {
          ctx.emit?.('agent/session-start', { agent, source: 'startup' });
        }
        coordinator.registerLiveHost(bound.nexus, bound.peer, agent);

        const createdAgent = agent;
        return {
          agent: createdAgent,
          dispose: async () => {
            managedHandles.delete(sessionId);
            coordinator.unregisterLiveHost(sessionId);
            await createdAgent.dispose();
            await storedHandle?.close().catch((err) => {
              log.warn(`关闭持久化句柄 ${sessionId} 失败: ${String(err)}`);
            });
            detachAgent?.();
            detachSession?.();
          },
        };
      } catch (error) {
        if (agent) {
          await agent.dispose().catch(() => {});
        } else if (scopeBase) {
          await scopeBase.disposeBase().catch(() => {});
        }
        detachAgent?.();
        detachSession?.();
        await storedHandle?.close().catch(() => {});
        throw error;
      }
    },

    resume: async (ownerCtx, options) => {
      const resumeSessionId = String(options.resumeSessionId ?? '');
      const signal = options.signal instanceof AbortSignal ? options.signal : undefined;

      const sessionData = loader.services.get('sessionData') as DshSessionDataServiceLike | undefined;
      if (typeof sessionData?.open === 'function') {
        const data = await sessionData.open(resumeSessionId, {
          mode: 'write',
          ...(signal ? { signal } : {}),
        });
        const preset = typeof data.header?.agentPreset === 'string' ? data.header.agentPreset : undefined;
        const ext = resolveExternalHarness(resumeSessionId, preset);
        if (!ext) {
          await data.close().catch(() => {});
          if (!baseFactory) throw new Error('原生 AgentFactory 尚未就绪。');
          return baseFactory.resume(ownerCtx, options);
        }
        return initializeExternalFromData(data, {
          mode: 'restore',
          agentOptions: options.agentOptions,
          setup: options.setup,
          signal,
        });
      }

      const persistence = loader.services.get('sessionPersistence') as DshSessionPersistenceLike | undefined;
      if (!persistence) {
        throw new Error('缺少 sessionPersistence 服务，无法冷恢复会话。');
      }

      if (typeof persistence.open === 'function') {
        const handle = await persistence.open(resumeSessionId, 'write', signal ? { signal } : undefined);
        let session!: ReturnType<DshSessionStoreLike['prepare']>;
        let preset: string | undefined;
        let coldEvents: SessionEventLike[] = [];
        let eventState: unknown;
        try {
          const coldRead = await handle.read(0, undefined, signal ? { signal } : undefined);
          coldEvents = coldRead.events;
          eventState = coldRead.eventState;
          preset = typeof handle.header?.agentPreset === 'string' ? handle.header.agentPreset : undefined;
        } catch (error) {
          await handle.close().catch(() => {});
          throw error;
        }

        const ext = resolveExternalHarness(resumeSessionId, preset);
        if (!ext) {
          await handle.close().catch(() => {});
          if (!baseFactory) throw new Error('原生 AgentFactory 尚未就绪。');
          return baseFactory.resume(ownerCtx, options);
        }

        let detachSession: (() => void) | undefined;
        let detachAgent: (() => void) | undefined;
        let scopeBase: ExternalAgentScopeBase | undefined;
        let agent: ExternalHarnessAgent | undefined;
        try {
          session = sessions.prepare(resumeSessionId, {
            seed: coldEvents,
            meta: handle.header ? structuredClone(handle.header) : { cwd: process.cwd() },
            ...(handle.inheritedEventCount !== undefined ? { inheritedEventCount: handle.inheritedEventCount } : {}),
            ...(eventState !== undefined ? { eventState } : {}),
          });

          const adapter = adapters.get(ext.harness)!;
          const bound =
            ext.nexus && ext.peer
              ? { nexus: ext.nexus, peer: ext.peer }
              : await coordinator.ensureSessionBoundToNexus({
                  sessionId: resumeSessionId,
                  alias: `${ext.harness}-${resumeSessionId.slice(-4)}`,
                  harness: ext.harness,
                  cwd: session.header.cwd ?? process.cwd(),
                });

          scopeBase = await prepareExternalAgentScopeBase(ctx, loader, getCreateScope);
          agent = new ExternalHarnessAgent(
            ctx,
            loader,
            coordinator,
            adapter,
            bound.nexus,
            bound.peer,
            session,
            (options.agentOptions as Record<string, unknown> | undefined) ?? {},
            undefined,
            log,
            scopeBase,
          );

          detachSession = sessions.enter(session);
          sessions.announce(session);

          if (typeof options.setup === 'function') {
            const commitObj = await (
              options.setup as (c: HostCordisContext, a?: DshAgentLike) => Promise<{ commit?(): void } | void>
            )(agent.ctx, agent);
            commitObj?.commit?.();
          }

          detachAgent = agents.enter(agent);
          await agents.announce(agent, 'resume', signal);
          if (agents.announce.length <= 1) {
            ctx.emit?.('agent/session-start', { agent, source: 'resume' });
          }
          coordinator.registerLiveHost(bound.nexus, bound.peer, agent);

          const createdAgent = agent;
          return {
            agent: createdAgent,
            dispose: async () => {
              managedHandles.delete(resumeSessionId);
              coordinator.unregisterLiveHost(resumeSessionId);
              await createdAgent.dispose();
              await handle.close().catch((err) => {
                log.warn(`关闭恢复持久化句柄 ${resumeSessionId} 失败: ${String(err)}`);
              });
              detachAgent?.();
              detachSession?.();
            },
          };
        } catch (error) {
          if (agent) {
            await agent.dispose().catch(() => {});
          } else if (scopeBase) {
            await scopeBase.disposeBase().catch(() => {});
          }
          detachAgent?.();
          detachSession?.();
          await handle.close().catch(() => {});
          throw error;
        }
      }

      if (!persistence.prepare) {
        throw new Error('当前 sessionPersistence 不支持 open() 或 prepare()，无法冷恢复会话。');
      }

      const prep = await persistence.prepare(resumeSessionId);
      const preset = prep.session.header.agentPreset;
      const ext = resolveExternalHarness(resumeSessionId, preset);
      if (!ext) {
        prep[Symbol.dispose]();
        if (!baseFactory) throw new Error('原生 AgentFactory 尚未就绪。');
        return baseFactory.resume(ownerCtx, options);
      }

      let detachSession: (() => void) | undefined;
      let detachAgent: (() => void) | undefined;
      let scopeBase: ExternalAgentScopeBase | undefined;
      let agent: ExternalHarnessAgent | undefined;
      try {
        const adapter = adapters.get(ext.harness)!;
        const bound =
          ext.nexus && ext.peer
            ? { nexus: ext.nexus, peer: ext.peer }
            : await coordinator.ensureSessionBoundToNexus({
                sessionId: resumeSessionId,
                alias: `${ext.harness}-${resumeSessionId.slice(-4)}`,
                harness: ext.harness,
                cwd: prep.session.header.cwd ?? process.cwd(),
              });

        scopeBase = await prepareExternalAgentScopeBase(ctx, loader, getCreateScope);
        agent = new ExternalHarnessAgent(
          ctx,
          loader,
          coordinator,
          adapter,
          bound.nexus,
          bound.peer,
          prep.session,
          (options.agentOptions as Record<string, unknown> | undefined) ?? {},
          undefined,
          log,
          scopeBase,
        );

        detachSession = sessions.enter(prep.session);
        sessions.announce(prep.session);
        if (typeof options.setup === 'function') {
          const commitObj = await (
            options.setup as (c: HostCordisContext, a?: DshAgentLike) => Promise<{ commit?(): void } | void>
          )(agent.ctx, agent);
          commitObj?.commit?.();
        }
        detachAgent = agents.enter(agent);
        await agents.announce(agent, 'resume', signal);
        if (agents.announce.length <= 1) {
          ctx.emit?.('agent/session-start', { agent, source: 'resume' });
        }
        coordinator.registerLiveHost(bound.nexus, bound.peer, agent);
        prep[Symbol.dispose]();

        const createdAgent = agent;
        return {
          agent: createdAgent,
          dispose: async () => {
            managedHandles.delete(resumeSessionId);
            coordinator.unregisterLiveHost(resumeSessionId);
            await createdAgent.dispose();
            detachAgent?.();
            detachSession?.();
          },
        };
      } catch (error) {
        if (agent) {
          await agent.dispose().catch(() => {});
        } else if (scopeBase) {
          await scopeBase.disposeBase().catch(() => {});
        }
        detachAgent?.();
        detachSession?.();
        prep[Symbol.dispose]();
        throw error;
      }
    },

    createFromData: async (ownerCtx, data, options) => {
      const sessionId = String(data?.header?.id ?? '');
      const preset = typeof data?.header?.agentPreset === 'string' ? data.header.agentPreset : undefined;
      const ext = resolveExternalHarness(sessionId, preset);
      if (!ext) {
        if (!baseFactory?.createFromData) {
          throw new Error('原生 AgentFactory 不支持 createFromData。');
        }
        return baseFactory.createFromData(ownerCtx, data, options);
      }
      return initializeExternalFromData(data, {
        mode: options.mode === 'restore' ? 'restore' : 'create',
        agentOptions: options.agentOptions,
        setup: options.setup,
        signal: options.signal instanceof AbortSignal ? options.signal : undefined,
      });
    },
  };

  const rawRegistry = (
    (agents as unknown as Record<symbol, unknown>)[Symbol.for('cordis.original')] ?? agents
  ) as {
    setFactory(factory: DshAgentFactoryLike): () => void;
    factory?: DshAgentFactoryLike | BoxedAgentFactory;
  };

  const patchHandle = loader.patch.method(
    rawRegistry,
    'setFactory',
    (originalSetFactory) => {
      return function (this: unknown, factory: DshAgentFactoryLike) {
        if (factory === compositeFactory) {
          return originalSetFactory.call(this, factory);
        }
        baseFactory = factory;
        return originalSetFactory.call(this, compositeFactory);
      };
    },
    { id: '@dsh-plugin/dsh-nexus:composite-factory', owner: ctx },
  );

  if (rawRegistry.factory) {
    if (isBoxedAgentFactory(rawRegistry.factory)) {
      if (rawRegistry.factory.target !== compositeFactory) {
        wasBoxedFactory = true;
        baseFactory = rawRegistry.factory.target;
        rawRegistry.factory = { target: compositeFactory };
      }
    } else if (rawRegistry.factory !== compositeFactory) {
      baseFactory = rawRegistry.factory;
      rawRegistry.factory = compositeFactory;
    }
  }

  const offAgentStatus = ctx.on?.(
    'agent/status',
    (payload: { agent?: DshAgentLike; status?: 'idle' | 'running' }) => {
      if (payload?.agent?.id && (payload.status === 'idle' || payload.status === 'running')) {
        coordinator.reportNativePeerStatus(payload.agent.id, payload.status);
      }
    },
    { global: true },
  );

  const resolveDefaultDshPresetId = async (): Promise<string | undefined> => {
    const presets = loader.services.get('agentPresets') as DshAgentPresetsServiceLike | undefined;
    if (!presets || typeof presets.resolve !== 'function') return undefined;
    try {
      const resolved = await presets.resolve(undefined);
      if (resolved && typeof resolved.id === 'string' && resolved.id.trim()) {
        return resolved.id.trim();
      }
    } catch {
      // 宿主尚未配置默认 preset 时安全回退为 undefined。
    }
    return undefined;
  };

  const mountPresetSetup = (presetId: string) => async (agentCtx: HostCordisContext) => {
    const presets = loader.services.get('agentPresets') as DshAgentPresetsServiceLike | undefined;
    if (presets?.mount) {
      await presets.mount(agentCtx, presetId);
    }
  };

  const buildAgentOptions = (peer: PeerRecord): Record<string, unknown> => {
    if (peer.harness !== 'dsh-native') {
      return {
        ...(peer.model ? { model: peer.model } : {}),
        ...(peer.reasoningEffort ? { reasoningEffort: peer.reasoningEffort } : {}),
      };
    }
    const defaults = loader.services.get('agentDefaultModel') as
      | { currentSelection?(): { provider?: string; model?: string; reasoningEffort?: string } }
      | undefined;
    const def = defaults?.currentSelection?.();
    let provider = def?.provider;
    let model = def?.model;
    if (peer.model && peer.model.trim()) {
      const trimmed = peer.model.trim();
      const slashIdx = trimmed.indexOf('/');
      if (slashIdx > 0 && slashIdx < trimmed.length - 1) {
        provider = trimmed.slice(0, slashIdx);
        model = trimmed.slice(slashIdx + 1);
      } else {
        model = trimmed;
      }
    }
    const reasoningEffort = peer.reasoningEffort ?? def?.reasoningEffort;
    return {
      ...(provider ? { provider } : {}),
      ...(model ? { model } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
    };
  };

  const trackAndWrap = (peerId: string, handle: DshAgentHandle): PeerRuntimeHost => {
    const trackedHandle: DshAgentHandle = {
      agent: handle.agent,
      dispose: async () => {
        managedHandles.delete(peerId);
        coordinator.unregisterLiveHost(peerId);
        await handle.dispose();
      },
    };
    managedHandles.set(peerId, trackedHandle);
    return wrapAgentAsPeerHost(handle.agent, trackedHandle);
  };

  coordinator.attachHostBridge({
    createPeerSession: async ({ nexus, peer, seedEvents, parentSessionId, seedLength }) => {
      const isNative = peer.harness === 'dsh-native';
      const defaultPresetId = isNative ? await resolveDefaultDshPresetId() : undefined;
      const hasSeed = Array.isArray(seedEvents) && seedEvents.length > 0;
      const inheritedCount = hasSeed ? (seedLength ?? seedEvents.length) : undefined;
      const handle = await agents.create({
        sessionId: peer.peerId,
        meta: {
          cwd: resolve(nexus.cwd),
          ...(isNative && defaultPresetId ? { agentPreset: defaultPresetId } : {}),
          ...(parentSessionId ? { parentSession: parentSessionId } : {}),
          ...(hasSeed ? { isSeeded: true } : {}),
        },
        ...(hasSeed ? { seed: seedEvents, inheritedEventCount: inheritedCount } : {}),
        agentOptions: buildAgentOptions(peer),
        ...(isNative && defaultPresetId ? { setup: mountPresetSetup(defaultPresetId) } : {}),
      });
      return trackAndWrap(peer.peerId, handle);
    },

    ensureLivePeerHost: async (nexus, peer) => {
      const existing = agents.get(peer.peerId);
      if (existing) {
        return wrapAgentAsPeerHost(existing, managedHandles.get(peer.peerId));
      }
      const isNative = peer.harness === 'dsh-native';
      const defaultPresetId = isNative ? await resolveDefaultDshPresetId() : undefined;
      try {
        const resumed = await agents.resume({
          resumeSessionId: peer.peerId,
          agentOptions: buildAgentOptions(peer),
          ...(isNative && defaultPresetId ? { setup: mountPresetSetup(defaultPresetId) } : {}),
        });
        return trackAndWrap(peer.peerId, resumed);
      } catch (err) {
        log.warn(`冷恢复节点 ${peer.alias} (${peer.peerId}) 失败，尝试重新创建会话: ${String(err)}`);
        const created = await agents.create({
          sessionId: peer.peerId,
          meta: {
            cwd: resolve(nexus.cwd),
            ...(isNative && defaultPresetId ? { agentPreset: defaultPresetId } : {}),
          },
          agentOptions: buildAgentOptions(peer),
          ...(isNative && defaultPresetId ? { setup: mountPresetSetup(defaultPresetId) } : {}),
        });
        return trackAndWrap(peer.peerId, created);
      }
    },

    readSessionEvents: async (sessionId) => {
      const live = sessions.get(sessionId);
      if (live) return getSessionEvents(live);
      const sessionData = loader.services.get('sessionData') as DshSessionDataServiceLike | undefined;
      if (typeof sessionData?.open === 'function') {
        const data = await sessionData.open(sessionId, { mode: 'read' });
        try {
          return [...(data.snapshotEvents?.() ?? [])];
        } finally {
          await data.close().catch(() => {});
        }
      }
      const persistence = loader.services.get('sessionPersistence') as DshSessionPersistenceLike | undefined;
      if (persistence?.open) {
        const handle = await persistence.open(sessionId, 'read');
        try {
          const readRes = await handle.read(0);
          return [...readRes.events];
        } finally {
          await handle.close().catch(() => {});
        }
      }
      if (persistence?.read) {
        const persisted = await persistence.read(sessionId);
        return persisted.events;
      }
      if (persistence?.prepare) {
        const prep = await persistence.prepare(sessionId);
        try {
          return [...getSessionEvents(prep.session)];
        } finally {
          prep[Symbol.dispose]();
        }
      }
      return [];
    },
  });

  return () => {
    offAgentStatus?.();
    patchHandle.dispose();
    if (baseFactory) {
      if (wasBoxedFactory && isBoxedAgentFactory(rawRegistry.factory) && rawRegistry.factory.target === compositeFactory) {
        rawRegistry.factory = { target: baseFactory };
      } else if (!wasBoxedFactory && rawRegistry.factory === compositeFactory) {
        rawRegistry.factory = baseFactory;
      }
    }
    for (const handle of managedHandles.values()) {
      void handle.dispose().catch((err) => log.warn(`卸载时释放 AgentHandle 失败: ${String(err)}`));
    }
    managedHandles.clear();
  };
}

function wrapAgentAsPeerHost(agent: DshAgentLike, handle?: DshAgentHandle): PeerRuntimeHost {
  if (agent instanceof ExternalHarnessAgent) {
    return agent;
  }

  return {
    peerId: agent.id,
    sendPrompt: async (input: NormalizedPrompt) => {
      agent.followup({
        id: `msg-${randomUUID().slice(0, 12)}`,
        role: 'user',
        content: [{ type: 'text', text: input.text }],
        source:
          input.sourceKind === 'relay'
            ? { kind: 'plugin:dsh-nexus', form: 'relay' }
            : input.sourceKind === 'system'
              ? { kind: 'plugin:dsh-nexus', form: 'notice', summary: 'dsh-nexus 系统通知' }
              : { kind: 'user' },
      });
    },
    steerTurn: async (input: NormalizedPrompt) => {
      if (agent.status !== 'running') return 'unavailable';
      agent.steer({
        id: `msg-${randomUUID().slice(0, 12)}`,
        role: 'user',
        content: [{ type: 'text', text: input.text }],
        source:
          input.sourceKind === 'relay'
            ? { kind: 'plugin:dsh-nexus', form: 'relay' }
            : input.sourceKind === 'system'
              ? { kind: 'plugin:dsh-nexus', form: 'notice', summary: 'dsh-nexus 系统通知' }
              : { kind: 'user' },
      });
      return 'accepted';
    },
    cancelTurn: async () => {
      agent.cancel({ kind: 'user' });
      await agent.whenIdle();
    },
    readEvents: () => getSessionEvents(agent.session),
    readTranscriptSummary: (cursor = 0, detail = 'summary') => {
      const events = getSessionEvents(agent.session);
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
            for (const k of ['path', 'filePath', 'file_path', 'TargetFile']) {
              if (typeof parsed[k] === 'string') files.add(parsed[k]);
            }
          } catch {
            // 忽略非 JSON 参数
          }
        }
      }
      return {
        cursor: events.length,
        summaryText: texts.slice(-3).join('\n\n') || '（暂无助手输出）',
        modifiedFiles: [...files],
        ...(detail === 'full' ? { events: slice } : {}),
      };
    },
    dispose: async () => {
      if (handle) {
        await handle.dispose();
      } else {
        agent.cancel({ kind: 'disposed' });
        await agent.whenIdle();
      }
    },
  };
}
