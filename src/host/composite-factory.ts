import { randomUUID } from 'node:crypto';
import type { HostAPI } from '@dsh-plugin/dsh-loader';
import type { NexusCoordinator, PeerRuntimeHost } from '../core/coordinator.js';
import type { SessionEventLike } from '../protocol/messages.js';
import {
  NEXUS_PRESET_IDS,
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
  DshSessionPersistenceLike,
  DshSessionStoreLike,
  HostCordisContext,
} from './dsh-types.js';
import { ExternalHarnessAgent } from './external-agent.js';

/**
 * 装饰 `AgentRegistry` 的工厂实现（`CompositeAgentFactory`）：
 * - 全部宿主服务通过 `loader.services.get(...)` 获取，避免触犯 Cordis 严格注入检查；
 * - 若会话预设为 `nexus-codex` / `nexus-agy` / `nexus-claude` 或已注册为外部 Harness Peer，
 *   构造并发布 `ExternalHarnessAgent`（严格遵守 `prepare -> enter -> announce -> agent/session-start`）；
 * - 创建 `dsh-native` 节点时，在 `setup(agentCtx)` 内显式调用 `agentPresets.mount(agentCtx, 'nexus-dsh')`
 *   以确保禁用原生 subagent 的预设生效；
 * - 卸载插件时通过 `loader.patch.method` 自动恢复原工厂。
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

  let baseFactory: DshAgentFactoryLike | undefined;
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

  const compositeFactory: DshAgentFactoryLike = {
    createAgent: async (ownerCtx, options) => {
      const sessionId = String(options.sessionId ?? '');
      const meta = (options.meta && typeof options.meta === 'object'
        ? (options.meta as Record<string, unknown>)
        : {}) as Record<string, unknown>;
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

      const session = sessions.prepare(sessionId, {
        ...(options.seed !== undefined ? { seed: options.seed } : {}),
        meta,
      });
      const cwd = typeof meta.cwd === 'string' ? meta.cwd : process.cwd();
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

      const agent = new ExternalHarnessAgent(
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
      );

      if (typeof options.setup === 'function') {
        const commitObj = await (options.setup as (c: HostCordisContext) => Promise<{ commit?(): void } | void>)(agent.ctx);
        commitObj?.commit?.();
      }

      const detachSession = sessions.enter(session);
      const detachAgent = agents.enter(agent, ownerCtx.agent);
      sessions.announce(session);
      agents.announce(agent);
      ctx.emit?.('agent/session-start', { agent, source: 'startup' });
      coordinator.registerLiveHost(bound.nexus, bound.peer, agent);

      return {
        agent,
        dispose: async () => {
          managedHandles.delete(sessionId);
          coordinator.unregisterLiveHost(sessionId);
          await agent.dispose();
          detachAgent();
          detachSession();
        },
      };
    },

    resume: async (ownerCtx, options) => {
      const resumeSessionId = String(options.resumeSessionId ?? '');
      const persistence = loader.services.get('sessionPersistence') as DshSessionPersistenceLike | undefined;
      if (!persistence) {
        throw new Error('缺少 sessionPersistence 服务，无法冷恢复会话。');
      }

      const prep = await persistence.prepare(resumeSessionId);
      const preset = prep.session.header.agentPreset;
      const ext = resolveExternalHarness(resumeSessionId, preset);
      if (!ext) {
        prep[Symbol.dispose]();
        if (!baseFactory) throw new Error('原生 AgentFactory 尚未就绪。');
        return baseFactory.resume(ownerCtx, options);
      }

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

      const agent = new ExternalHarnessAgent(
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
      );

      try {
        if (typeof options.setup === 'function') {
          const commitObj = await (options.setup as (c: HostCordisContext) => Promise<{ commit?(): void } | void>)(agent.ctx);
          commitObj?.commit?.();
        }
        const detachSession = sessions.enter(prep.session);
        const detachAgent = agents.enter(agent, ownerCtx.agent);
        sessions.announce(prep.session);
        agents.announce(agent);
        ctx.emit?.('agent/session-start', { agent, source: 'resume' });
        coordinator.registerLiveHost(bound.nexus, bound.peer, agent);
        prep[Symbol.dispose]();

        return {
          agent,
          dispose: async () => {
            managedHandles.delete(resumeSessionId);
            coordinator.unregisterLiveHost(resumeSessionId);
            await agent.dispose();
            detachAgent();
            detachSession();
          },
        };
      } catch (error) {
        prep[Symbol.dispose]();
        throw error;
      }
    },
  };

  const patchHandle = loader.patch.method(
    agents as unknown as { setFactory(factory: DshAgentFactoryLike): () => void },
    'setFactory',
    (originalSetFactory) => {
      return (factory: DshAgentFactoryLike) => {
        if (factory === compositeFactory) {
          return originalSetFactory.call(agents, factory);
        }
        baseFactory = factory;
        return originalSetFactory.call(agents, compositeFactory);
      };
    },
    { id: '@dsh-plugin/dsh-nexus:composite-factory', owner: ctx },
  );

  const rawRegistry = agents as unknown as { factory?: DshAgentFactoryLike };
  if (rawRegistry.factory && rawRegistry.factory !== compositeFactory) {
    baseFactory = rawRegistry.factory;
    rawRegistry.factory = compositeFactory;
  }

  const mountPresetSetup = (presetId: string) => async (agentCtx: HostCordisContext) => {
    const presets = loader.services.get('agentPresets') as DshAgentPresetsServiceLike | undefined;
    if (presets?.mount) {
      await presets.mount(agentCtx, presetId);
    }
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
      const presetId = NEXUS_PRESET_IDS[peer.harness];
      const handle = await agents.create({
        sessionId: peer.peerId,
        meta: {
          cwd: nexus.cwd,
          agentPreset: presetId,
          ...(parentSessionId ? { parentSession: parentSessionId } : {}),
          ...(seedLength !== undefined ? { seedLength } : {}),
        },
        ...(seedEvents ? { seed: seedEvents } : {}),
        agentOptions: {
          ...(peer.model ? { model: peer.model } : {}),
        },
        ...(peer.harness === 'dsh-native' ? { setup: mountPresetSetup(presetId) } : {}),
      });
      return trackAndWrap(peer.peerId, handle);
    },

    ensureLivePeerHost: async (nexus, peer) => {
      const existing = agents.get(peer.peerId);
      if (existing) {
        return wrapAgentAsPeerHost(existing, managedHandles.get(peer.peerId));
      }
      const presetId = NEXUS_PRESET_IDS[peer.harness];
      try {
        const resumed = await agents.resume({
          resumeSessionId: peer.peerId,
          agentOptions: {
            ...(peer.model ? { model: peer.model } : {}),
          },
          ...(peer.harness === 'dsh-native' ? { setup: mountPresetSetup(presetId) } : {}),
        });
        return trackAndWrap(peer.peerId, resumed);
      } catch (err) {
        log.warn(`冷恢复节点 ${peer.alias} (${peer.peerId}) 失败，尝试重新创建会话: ${String(err)}`);
        const created = await agents.create({
          sessionId: peer.peerId,
          meta: { cwd: nexus.cwd, agentPreset: presetId },
          agentOptions: { ...(peer.model ? { model: peer.model } : {}) },
          ...(peer.harness === 'dsh-native' ? { setup: mountPresetSetup(presetId) } : {}),
        });
        return trackAndWrap(peer.peerId, created);
      }
    },

    readSessionEvents: async (sessionId) => {
      const live = sessions.get(sessionId);
      if (live) return live.events;
      const persistence = loader.services.get('sessionPersistence') as DshSessionPersistenceLike | undefined;
      if (persistence?.read) {
        const persisted = await persistence.read(sessionId);
        return persisted.events;
      }
      if (persistence) {
        const prep = await persistence.prepare(sessionId);
        try {
          return [...prep.session.events];
        } finally {
          prep[Symbol.dispose]();
        }
      }
      return [];
    },
  });

  return () => {
    patchHandle.dispose();
    if (rawRegistry.factory === compositeFactory && baseFactory) {
      rawRegistry.factory = baseFactory;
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
            ? { kind: 'plugin', plugin: 'dsh-nexus', form: 'relay' }
            : input.sourceKind === 'system'
              ? { kind: 'plugin', plugin: 'dsh-nexus', form: 'notice', summary: 'dsh-nexus 系统通知' }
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
            ? { kind: 'plugin', plugin: 'dsh-nexus', form: 'relay' }
            : { kind: 'user' },
      });
      return 'accepted';
    },
    cancelTurn: async () => {
      agent.cancel({ kind: 'user' });
      await agent.whenIdle();
    },
    readEvents: () => agent.session.events,
    readTranscriptSummary: (cursor = 0, detail = 'summary') => {
      const events = agent.session.events as readonly SessionEventLike[];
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
