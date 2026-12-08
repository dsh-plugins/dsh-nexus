import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import type { HostAPI } from '@dsh-plugin/dsh-loader';
import {
  AtomicJsonStore,
  DeadlockDetector,
  FileLeaseManager,
  NexusCoordinator,
  PeerMessageBus,
  ProcessLedger,
} from '../src/core/index.js';
import { buildNexusToolCatalog, toLosslessJsonRecord } from '../src/mcp/tool-catalog.js';
import {
  discoverDshNativeModels,
  extractWritePathsFromToolArgs,
  jsonSchemaToDshParameterSpec,
} from '../src/host/index.js';
import { installCompositeAgentFactory } from '../src/host/composite-factory.js';
import {
  ExternalHarnessAgent,
  getSessionEvents,
  resolveExternalPermissionState,
} from '../src/host/external-agent.js';
import { registerNexusHttp } from '../src/host/http.js';
import { registerNexusPresets } from '../src/host/presets.js';
import { registerNexusProjection } from '../src/host/projection.js';
import type {
  DshAgentFactoryLike,
  DshSessionDataLike,
  DshSessionLike,
  HostCordisContext,
} from '../src/host/dsh-types.js';
import { DshNativeAdapter } from '../src/harness/dsh-native-adapter.js';
import type { HarnessAdapter, HarnessSession } from '../src/protocol/types.js';

function createTestCoordinator(dirName: string, adapters = new Map<any, HarnessAdapter>()) {
  const store = new AtomicJsonStore(join(tmpdir(), `${dirName}-${Date.now()}-${Math.random().toString(16).slice(2)}`));
  const leaseManager = new FileLeaseManager();
  const deadlockDetector = new DeadlockDetector();
  const messageBus = new PeerMessageBus({ quietWindowMs: 50, maxCollectingMs: 200 });
  const processLedger = new ProcessLedger(store);
  const coordinator = new NexusCoordinator({
    store,
    leaseManager,
    deadlockDetector,
    messageBus,
    processLedger,
    adapters,
    getConfig: () => ({
      maxPeers: 8,
      defaultLeaseTtlSec: 600,
      quietWindowMs: 2000,
      maxCollectingMs: 10000,
      canClosePeersPolicy: 'human-only',
      claudePermissionMode: 'default',
    }),
    mcpEndpointBase: () => ({
      url: 'http://127.0.0.1:0/mcp/nexus',
      leaseCheckUrl: 'http://127.0.0.1:0/internal/lease-check',
    }),
    log: { info: () => {}, warn: () => {}, error: () => {} },
  });
  return { store, coordinator, messageBus };
}

describe('DSH 0.2.2 宿主工具 Schema、写锁路径与投影契约', () => {
  it('jsonSchemaToDshParameterSpec 转换全部 8 个 nexus_* 工具为合法参数映射表', () => {
    const { coordinator, messageBus } = createTestCoordinator('dshn-schema');
    try {
      const catalog = buildNexusToolCatalog(coordinator);
      assert.equal(catalog.length, 8);

      const forbiddenKeywords = new Set(['minimum', 'maximum', 'minItems', 'maxItems', 'minLength', 'maxLength']);
      const checkNoForbidden = (node: unknown, path: string): void => {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node)) {
          node.forEach((entry, idx) => checkNoForbidden(entry, `${path}[${idx}]`));
          return;
        }
        for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
          assert.ok(!forbiddenKeywords.has(k), `不应包含 DSH 不支持的 Schema 关键字 ${path}.${k}`);
          checkNoForbidden(v, `${path}.${k}`);
        }
      };

      for (const tool of catalog) {
        const paramSpec = jsonSchemaToDshParameterSpec(tool.inputSchema);
        assert.equal(typeof paramSpec, 'object');
        assert.ok(!('type' in paramSpec), `${tool.name} 顶层不应保留 type: 'object'`);
        assert.ok(!('properties' in paramSpec), `${tool.name} 顶层不应保留 properties 包裹`);
        checkNoForbidden(paramSpec, tool.name);

        if (tool.name === 'nexus_send') {
          assert.equal(paramSpec.to?.required, true);
          assert.ok(Array.isArray(paramSpec.to?.oneOf));
          assert.equal(paramSpec.message?.required, true);
        }
      }
    } finally {
      messageBus.dispose();
    }
  });

  it('extractWritePathsFromToolArgs 提取 write/edit file_path 与 apply_patch 补丁路径', () => {
    assert.deepEqual(extractWritePathsFromToolArgs('write', { file_path: 'src/a.ts', content: 'x' }), ['src/a.ts']);
    assert.deepEqual(extractWritePathsFromToolArgs('edit', { file_path: 'src/b.ts' }), ['src/b.ts']);
    assert.deepEqual(extractWritePathsFromToolArgs('write_file', { TargetFile: 'src/c.ts', path: 'src/c.ts' }), [
      'src/c.ts',
    ]);
    assert.deepEqual(
      extractWritePathsFromToolArgs('apply_patch', {
        input: [
          '*** Begin Patch',
          '*** Update File: src/mod/foo.ts',
          '*** Add File: src/mod/bar.ts',
          '*** Move to: src/mod/baz.ts',
          '*** End Patch',
        ].join('\n'),
      }),
      ['src/mod/foo.ts', 'src/mod/bar.ts', 'src/mod/baz.ts'],
    );
  });

  it('registerNexusProjection 使用 stateSchema + wire.viewSchema/view 并支持异步 handle 释放', async () => {
    let capturedDef: Record<string, unknown> | undefined;
    let disposed = false;

    const fakeLoader = {
      services: {
        get(key: string) {
          if (key !== 'sessionProjections') return undefined;
          return {
            register(def: Record<string, unknown>) {
              capturedDef = def;
              const promise = Promise.resolve({
                dispose: async () => {
                  disposed = true;
                },
              });
              return Object.assign(() => {
                disposed = true;
              }, {
                then: promise.then.bind(promise),
              });
            },
          };
        },
      },
    } as unknown as HostAPI;

    const cleanup = await registerNexusProjection(fakeLoader);
    assert.ok(capturedDef);
    assert.equal(capturedDef.key, 'nexusPeer');
    assert.ok('stateSchema' in capturedDef);
    assert.ok(!('schema' in capturedDef));
    const wire = capturedDef.wire as { viewSchema?: unknown; view?: (s: unknown) => unknown } | undefined;
    assert.ok(wire && 'viewSchema' in wire && typeof wire.view === 'function');

    const init = capturedDef.init as () => unknown;
    const apply = capturedDef.apply as (s: unknown, ev: Record<string, unknown>) => unknown;
    let state = init();
    state = apply(state, { type: 'request/context', data: { provider: 'codex', model: 'gpt-5.4' } });
    state = apply(state, { type: 'approval/asked', data: { id: 'appr-1' } });
    assert.deepEqual(wire.view!(state), {
      harness: 'codex',
      model: 'gpt-5.4',
      pendingApprovalCount: 1,
    });

    await cleanup();
    assert.equal(disposed, true);
  });
});

describe('DSH 0.2.2 AgentFactory 代理、snapshotEvents、persistence.open 与状态同步', () => {
  it('getSessionEvents 在缺少 .events 时回退至 snapshotEvents()', () => {
    const snapSession: DshSessionLike = {
      id: 's1',
      seq: 1,
      snapshotEvents: () => [{ type: 'turn/start', seq: 0, data: { turn: 3 } }],
      header: { id: 's1', cwd: '/tmp' },
      append: () => ({ seq: 1 }),
    };
    assert.equal(getSessionEvents(snapSession).length, 1);
    assert.equal(getSessionEvents(snapSession)[0].data?.turn, 3);
  });

  it('installCompositeAgentFactory 保持盒装 { target }、调用 persistence.open/create 并同步 agent/status', async () => {
    const mockAdapter: HarnessAdapter = {
      id: 'codex',
      capabilities: {
        supportsStreaming: true,
        supportsReasoningStream: true,
        supportsNativeTools: false,
        supportsHttpMcp: true,
        supportsSteerInTurn: true,
        supportsSessionResume: true,
        supportsNativeFork: true,
        subagentBlockerMode: 'cli-flag',
      },
      probeAvailability: async () => ({ harness: 'codex', available: true, diagnostics: {} }),
      listModels: async () => [],
      openSession: async (spec): Promise<HarnessSession> => ({
        peerId: spec.peerId,
        nativeHandle: 'h1',
        sendPrompt: async () => {},
        cancelTurn: async () => {},
        dispose: async () => {},
      }),
    };

    const { coordinator } = createTestCoordinator(
      'dshn-cf',
      new Map<any, HarnessAdapter>([
        ['codex', mockAdapter],
        ['dsh-native', new DshNativeAdapter()],
      ]),
    );
    await coordinator.initialize();

    let delegatedBaseCreate = 0;
    let persistedCreateCalls = 0;
    let persistedReadOpened = 0;
    let persistedWriteOpened = 0;
    let announcedSource: string | undefined;
    const statusListeners: Array<(payload: unknown) => void> = [];

    const baseFactory: DshAgentFactoryLike = {
      createAgent: async (_ownerCtx, opts) => {
        delegatedBaseCreate += 1;
        return {
          agent: {
            id: String(opts.sessionId),
            options: {},
            session: {
              id: String(opts.sessionId),
              seq: 0,
              snapshotEvents: () => [],
              header: { id: String(opts.sessionId), cwd: '/tmp' },
              append: () => ({ seq: 0 }),
            },
            inbox: {},
            status: 'idle',
            ctx: {} as HostCordisContext,
            cancel: () => {},
            whenIdle: async () => {},
            runMaintenance: async (t) => t(new AbortController().signal),
            send: () => {},
            followup: () => {},
            steer: () => {},
            inject: () => {},
          },
          dispose: async () => {},
        };
      },
      resume: async () => {
        throw new Error('unused');
      },
    };

    const liveSessions = new Map<string, DshSessionLike>();
    const liveAgents = new Map<string, unknown>();
    const agentRegistry = {
      factory: { target: baseFactory },
      setFactory(f: DshAgentFactoryLike) {
        this.factory = { target: f };
        return () => {};
      },
      create: async (opts: Record<string, unknown>) => agentRegistry.factory.target.createAgent(mockCtx, opts),
      resume: async (opts: Record<string, unknown>) => agentRegistry.factory.target.resume(mockCtx, opts),
      enter(agent: { id: string }) {
        liveAgents.set(agent.id, agent);
        return () => {
          liveAgents.delete(agent.id);
        };
      },
      async announce(_agent: unknown, source?: string) {
        announcedSource = source;
      },
      get: (id: string) => liveAgents.get(id),
      list: () => [...liveAgents.values()],
      withInitiator: <T>(_a: unknown, op: () => T) => op(),
    };

    const storedLogs = new Map<string, Array<{ type: string; seq: number; data: Record<string, unknown> }>>([
      ['cold-peer', [{ type: 'turn/start', seq: 0, data: { turn: 2 } }]],
    ]);

    const cordisProxiedAgents = new Proxy(agentRegistry, {
      get(target, prop, receiver) {
        if (prop === Symbol.for('cordis.original')) return target;
        const val = Reflect.get(target, prop, receiver);
        if (typeof val === 'function') {
          return (...args: unknown[]) => val.apply(target, args);
        }
        return val;
      },
    });

    const services: Record<string, unknown> = {
      agents: cordisProxiedAgents,
      sessions: {
        prepare(id = 's-auto', opts: Record<string, unknown> = {}): DshSessionLike {
          const buf = Array.isArray(opts.seed) ? [...(opts.seed as any[])] : [];
          return {
            id,
            get seq() {
              return buf.length;
            },
            snapshotEvents: () => buf,
            inheritedEventCount: 0,
            header: {
              id,
              cwd: '/tmp',
              ...((opts.meta as Record<string, unknown>) ?? {}),
            },
            append(type, data) {
              const seq = buf.length;
              buf.push({ type, seq, data });
              return { seq };
            },
          };
        },
        enter(s: DshSessionLike) {
          liveSessions.set(s.id, s);
          return () => liveSessions.delete(s.id);
        },
        announce() {},
        flush: async () => true,
        get: (id: string) => liveSessions.get(id),
        list: () => [...liveSessions.values()],
      },
      sessionPersistence: {
        async create() {
          persistedCreateCalls += 1;
          return {
            read: async () => ({ events: [] }),
            append: async () => {},
            close: async () => {},
          };
        },
        async open(id: string, access: 'read' | 'write') {
          if (access === 'read') persistedReadOpened += 1;
          else persistedWriteOpened += 1;
          return {
            header: { id, cwd: '/tmp', agentPreset: 'nexus-codex' },
            inheritedEventCount: 0,
            read: async () => ({ events: storedLogs.get(id) ?? [] }),
            append: async () => {},
            close: async () => {},
          };
        },
      },
    };

    const mockCtx: HostCordisContext = {
      get agent(): never {
        throw new Error('cannot get property "agent" without inject');
      },
      on(event, listener) {
        if (event === 'agent/status') {
          statusListeners.push(listener);
        }
        return () => {};
      },
    } as HostCordisContext;

    const fakeLoader = {
      services: { get: (k: string) => services[k] },
      patch: {
        method(target: Record<string, unknown>, key: string, wrapper: (orig: any) => any) {
          const orig = target[key];
          const wrapped = wrapper(orig);
          target[key] = wrapped;
          if (target[key] !== wrapped) {
            throw new Error('dshloader.patch: slot is not writable');
          }
          return {
            dispose() {
              target[key] = orig;
            },
          };
        },
      },
    } as unknown as HostAPI;

    const uninstall = installCompositeAgentFactory({
      ctx: mockCtx,
      loader: fakeLoader,
      coordinator,
      adapters: new Map([['codex', mockAdapter]]),
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });

    // 验证盒装结构保持 { target }，且通过代理调用 setFactory 能保持动态 this 与复合包装
    assert.ok('target' in agentRegistry.factory);
    assert.notEqual(agentRegistry.factory.target, baseFactory);
    cordisProxiedAgents.setFactory(baseFactory);
    assert.notEqual(agentRegistry.factory.target, baseFactory);

    // 1. 普通会话透传给 baseFactory
    const nativeHandle = await agentRegistry.create({ sessionId: 'normal-1', meta: { cwd: '/tmp' } });
    assert.equal(delegatedBaseCreate, 1);

    // 2. 外部 Harness 会话触发 persistence.create + announce('startup')
    const extHandle = await agentRegistry.create({
      sessionId: 'ext-1',
      meta: { cwd: '/tmp', agentPreset: 'nexus-codex' },
    });
    assert.equal(persistedCreateCalls, 1);
    assert.equal(announcedSource, 'startup');

    // 3. persistence.open('write') 冷恢复外部会话，且 persistence.open('read') 冷读历史
    const resumed = await agentRegistry.resume({ resumeSessionId: 'cold-peer' });
    assert.equal(persistedWriteOpened, 1);
    assert.equal(announcedSource, 'resume');
    await resumed.dispose();

    const { nexus, initialPeer } = await coordinator.createNexus({
      name: 'NativeStatusMesh',
      cwd: '/tmp',
    });
    const dshPeer = await coordinator.spawnPeer(undefined, nexus.id, {
      alias: 'native-dev',
      harness: 'dsh-native',
      role: 'dev',
      prompt: 'hi',
    });
    assert.equal(dshPeer.status, 'idle');
    statusListeners.forEach((fn) => fn({ agent: { id: dshPeer.peerId }, status: 'running' }));
    assert.equal(
      coordinator.getNexus(nexus.id)!.peers.find((p) => p.peerId === dshPeer.peerId)?.status,
      'running',
    );
    statusListeners.forEach((fn) => fn({ agent: { id: dshPeer.peerId }, status: 'idle' }));
    assert.equal(
      coordinator.getNexus(nexus.id)!.peers.find((p) => p.peerId === dshPeer.peerId)?.status,
      'idle',
    );
    void initialPeer;

    // 4. 测试 ExternalHarnessAgent 使用 DSH 数组形式 userQuestions 答案 + snapshotEvents
    let resolvedQuestionAnswers: Record<string, string[]> | undefined;
    const qAdapter: HarnessAdapter = {
      ...mockAdapter,
      openSession: async (spec, sink) => {
        resolvedQuestionAnswers = await sink.requestUserQuestion?.([
          { id: 'q1', question: 'choose', options: [{ id: 'a', label: 'OptA' }] },
        ]);
        return {
          peerId: spec.peerId,
          nativeHandle: 'q-h1',
          sendPrompt: async () => sink.emit({ type: 'turn-completed', status: 'completed', answerText: 'ok' }),
          cancelTurn: async () => {},
          dispose: async () => {},
        };
      },
    };
    const qLoader = {
      services: {
        get(k: string) {
          if (k === 'userQuestions') {
            return { ask: async () => ({ answers: [{ id: 'q1', selected: ['OptA'], custom: 'note' }] }) };
          }
          return services[k];
        },
      },
    } as unknown as HostAPI;
    const qSession = (services.sessions as any).prepare('q-peer', { meta: { cwd: '/tmp' } });
    const qAgent = new ExternalHarnessAgent(
      mockCtx,
      qLoader,
      coordinator,
      qAdapter,
      nexus,
      {
        peerId: 'q-peer',
        alias: 'q1',
        harness: 'codex',
        role: 'dev',
        lifecycle: 'peer',
        status: 'idle',
        createdAt: 1,
        updatedAt: 1,
      },
      qSession,
      {},
    );
    await qAgent.sendPrompt({ text: 'ask me', sourceKind: 'user-rpc' });
    await qAgent.whenIdle();
    assert.deepEqual(resolvedQuestionAnswers, { q1: ['OptA', 'note'] });
    await qAgent.dispose();

    await extHandle.dispose();
    await nativeHandle.dispose();

    // 5. 测试通过 persistence.open('read') 冷读未挂载节点的事件历史
    nexus.peers.push({
      peerId: 'cold-peer',
      alias: 'cold-reader',
      harness: 'codex',
      role: 'dev',
      lifecycle: 'peer',
      status: 'idle',
      createdAt: 1,
      updatedAt: 1,
    });
    const coldSummary = await coordinator.readPeer(undefined, nexus.id, { peerId: 'cold-peer', detail: 'full' });
    assert.equal(coldSummary.events?.length, 1);
    assert.ok(persistedReadOpened >= 1);

    uninstall();
    assert.equal(agentRegistry.factory.target, baseFactory);
    await coordinator.dispose();
  });

  it('coordinator.forkPeer 在 prepareNativeFork 失败时销毁失败宿主并降级为 cross-harness-seed', async () => {
    const forkAdapter: HarnessAdapter = {
      id: 'agy',
      displayName: 'AGY',
      capabilities: {
        supportsNativeFork: true,
        supportsSteerInTurn: false,
        supportsStreamingChunks: true,
        supportsNativeApprovals: true,
        supportsUserQuestions: true,
      },
      probeAvailability: async () => ({ available: true }),
      openSession: async () => {
        throw new Error('not used in mocked bridge test');
      },
    };
    const { coordinator, messageBus } = createTestCoordinator(
      'dshn-fork-fallback',
      new Map([['agy', forkAdapter]]),
    );

    let failedHostDisposed = false;
    let createCalls = 0;
    const sentPrompts: string[] = [];

    coordinator.attachHostBridge({
      async createPeerSession({ peer, seedEvents }) {
        createCalls += 1;
        if (seedEvents !== undefined) {
          return {
            peerId: peer.peerId,
            sendPrompt: async () => {},
            cancelTurn: async () => {},
            prepareNativeFork: async () => {
              throw new Error('runtime does not advertise session/fork');
            },
            readEvents: () => [],
            readTranscriptSummary: () => ({ cursor: 0, summaryText: '', modifiedFiles: [] }),
            dispose: async () => {
              failedHostDisposed = true;
            },
          };
        }
        return {
          peerId: peer.peerId,
          sendPrompt: async (input) => {
            sentPrompts.push(input.text);
          },
          cancelTurn: async () => {},
          readEvents: () => [],
          readTranscriptSummary: () => ({ cursor: 0, summaryText: '', modifiedFiles: [] }),
          dispose: async () => {},
        };
      },
      async ensureLivePeerHost() {
        throw new Error('not expected');
      },
      async readSessionEvents() {
        return [
          { type: 'user/message', seq: 0, data: { content: 'hi' } },
          { type: 'assistant/message', seq: 1, data: { content: 'hello' } },
        ];
      },
    });

    const { nexus, initialPeer } = await coordinator.createNexus({
      name: 'ForkFallbackMesh',
      cwd: '/tmp',
      initialPeer: { alias: 'src', harness: 'agy', role: 'architect' },
    });
    initialPeer.nativeHandle = 'native-session-src';
    initialPeer.status = 'idle';
    createCalls = 0;

    const result = await coordinator.forkPeer(undefined, nexus.id, {
      fromPeer: initialPeer.peerId,
      alias: 'forked-agy',
      prompt: 'continue analysis',
    });

    assert.equal(failedHostDisposed, true);
    assert.equal(createCalls, 2);
    assert.equal(result.forkMode, 'cross-harness-seed');
    assert.equal(result.peer.forkMode, 'cross-harness-seed');
    assert.ok(result.diagnostic?.includes('cross-harness-seed'));
    assert.equal(sentPrompts.length, 1);
    assert.ok(sentPrompts[0].includes('continue analysis'));

    await coordinator.dispose();
    messageBus.dispose();
  });

  it('registerNexusHttp 按请求延迟解析晚注册的 connection 鉴权服务', async () => {
    const { coordinator, messageBus } = createTestCoordinator('dshn-http-lazy-conn');
    let connectionService: { authorizeIndex?: () => boolean } | undefined;
    let routeHandler: ((req: any, res: any) => void) | undefined;

    const fakeLoader = {
      services: {
        get: (key: string) => (key === 'connection' ? connectionService : undefined),
      },
      web: {
        register(_prefix: string, handler: (req: any, res: any) => void) {
          routeHandler = handler;
          return () => {};
        },
      },
    } as unknown as HostAPI;

    const disposeHttp = registerNexusHttp(fakeLoader, coordinator, { error: () => {} });
    assert.ok(routeHandler);

    const invokeGet = async (urlPath: string) => {
      const req = Object.assign(new EventEmitter(), {
        method: 'GET',
        url: urlPath,
        headers: { host: '127.0.0.1:3080' },
        [Symbol.asyncIterator]: async function* () {},
      });
      return new Promise<{ status: number; body: any }>((resolve) => {
        let status = 200;
        const res = {
          destroyed: false,
          writableEnded: false,
          writeHead(code: number) {
            status = code;
          },
          end(chunk?: string) {
            this.writableEnded = true;
            resolve({ status, body: chunk ? JSON.parse(chunk) : null });
          },
        };
        routeHandler!(req, res);
      });
    };

    // 1. 注册时 connection 尚未就绪 -> 返回 503
    const beforeMount = await invokeGet('/_dsh/dsh-nexus/nexuses');
    assert.equal(beforeMount.status, 503);

    // 2. connection 服务晚于 dsh-nexus 就绪 -> 后续请求立即放行返回 200
    connectionService = { authorizeIndex: () => true };
    const afterMount = await invokeGet('/_dsh/dsh-nexus/nexuses');
    assert.equal(afterMount.status, 200);
    assert.deepEqual(afterMount.body.nexuses, []);

    disposeHttp();
    await coordinator.dispose();
    messageBus.dispose();
  });

  it('registerNexusPresets 不污染宿主模式下拉框，清理旧受管目录并为历史 nexus-* 预设提供兼容回退', async () => {
    const dshHomeDir = join(tmpdir(), `dshn-presets-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    const managedDir = join(dshHomeDir, '.agent-presets', 'nexus-codex');
    const userDir = join(dshHomeDir, '.agent-presets', 'nexus-dsh');
    mkdirSync(managedDir, { recursive: true });
    mkdirSync(userDir, { recursive: true });
    writeFileSync(join(managedDir, '.dsh-nexus-managed'), 'managed\n');
    writeFileSync(join(userDir, 'preset.yml'), 'name: user custom\n');

    let registerCalls = 0;
    const rawPresets = {
      list: async () => [{ id: 'standard' }, { id: 'ptc' }],
      resolve: async (id?: string) => {
        if (!id || id === 'ptc' || id === 'standard') return { id: id ?? 'ptc', name: id ?? 'PTC 模式' };
        const err = new Error(`Unknown agent preset: ${id}`) as Error & { code?: string };
        err.code = 'agent-preset/not-found';
        throw err;
      },
      mount: async (_agentCtx: unknown, id?: string) => {
        if (!id || id === 'ptc' || id === 'standard') return { id: id ?? 'ptc' };
        const err = new Error(`Unknown agent preset: ${id}`) as Error & { code?: string };
        err.code = 'agent-preset/not-found';
        throw err;
      },
      register: async () => {
        registerCalls += 1;
        return async () => {};
      },
    };
    const origResolve = rawPresets.resolve;
    const origMount = rawPresets.mount;

    const fakeLoader = {
      services: {
        get: (key: string) => (key === 'agentPresets' ? rawPresets : undefined),
      },
      patch: {
        method(target: Record<string, any>, key: string, wrap: (orig: any) => any) {
          const orig = target[key];
          const wrapped = wrap(orig);
          target[key] = wrapped;
          return {
            dispose() {
              if (target[key] === wrapped) target[key] = orig;
            },
          };
        },
      },
    } as unknown as HostAPI;

    try {
      const cleanup = await registerNexusPresets(fakeLoader, dshHomeDir, { warn: () => {}, error: () => {} });
      assert.equal(registerCalls, 0);
      assert.equal(existsSync(managedDir), false);
      assert.equal(existsSync(join(userDir, 'preset.yml')), true);

      assert.deepEqual(await rawPresets.resolve('nexus-codex'), { id: 'ptc', name: 'PTC 模式' });
      assert.deepEqual(await rawPresets.mount({}, 'nexus-dsh'), { id: 'ptc' });
      await assert.rejects(() => rawPresets.resolve('unknown-other-preset'), /agent-preset\/not-found|Unknown agent preset/);

      await cleanup();
      assert.equal(rawPresets.resolve, origResolve);
      assert.equal(rawPresets.mount, origMount);
    } finally {
      rmSync(dshHomeDir, { recursive: true, force: true });
    }
  });

  it('composite-factory 为 dsh-native 继承宿主激活默认 preset、注入 agentDefaultModel 且外部节点不传 agentPreset', async () => {
    const extStubAdapter: HarnessAdapter = {
      id: 'codex',
      capabilities: {
        supportsStreaming: true,
        supportsReasoningStream: false,
        supportsNativeTools: false,
        supportsHttpMcp: true,
        supportsSteerInTurn: true,
        supportsSessionResume: true,
        supportsNativeFork: false,
        subagentBlockerMode: 'config-override',
      },
      probeAvailability: async () => ({ harness: 'codex', available: true }),
      openSession: async () => ({
        sessionHandle: 'ext-stub',
        sendTurn: async () => {},
        cancelTurn: async () => {},
        dispose: async () => {},
      }),
    };

    const { coordinator, messageBus } = createTestCoordinator(
      'dshn-default-model',
      new Map<any, HarnessAdapter>([
        ['dsh-native', new DshNativeAdapter()],
        ['codex', extStubAdapter],
      ]),
    );

    const capturedCreates: Array<Record<string, unknown>> = [];
    const mountedPresets: string[] = [];
    const sessionEvents = new Map<string, Array<{ type: string; seq: number; data: Record<string, unknown> }>>();

    const makeMockAgent = (id: string) => ({
      id,
      options: {},
      session: {
        id,
        seq: sessionEvents.get(id)?.length ?? 0,
        snapshotEvents: () => sessionEvents.get(id) ?? [],
        header: { id, cwd: '/tmp' },
        append: () => ({ seq: 0 }),
      },
      inbox: {},
      status: 'idle' as const,
      ctx: {} as HostCordisContext,
      cancel: () => {},
      whenIdle: async () => {},
      runMaintenance: async <T>(t: (s: AbortSignal) => Promise<T>) => t(new AbortController().signal),
      send: () => {},
      followup: () => {},
      steer: () => {},
      inject: () => {},
    });

    const mockRegistry = {
      setFactory: () => () => {},
      async create(opts: Record<string, unknown>) {
        capturedCreates.push(opts);
        const sid = String(opts.sessionId);
        if (Array.isArray(opts.seed)) {
          sessionEvents.set(sid, [...(opts.seed as any[])]);
        } else if (!sessionEvents.has(sid)) {
          sessionEvents.set(sid, []);
        }
        if (typeof opts.setup === 'function') {
          await opts.setup({} as HostCordisContext);
        }
        return { agent: makeMockAgent(sid), dispose: async () => {} };
      },
      async resume() {
        throw new Error('unused');
      },
      get: (id: string) => (sessionEvents.has(id) ? makeMockAgent(id) : undefined),
    };

    const services: Record<string, unknown> = {
      agents: mockRegistry,
      sessions: {
        prepare: () => ({ id: 'unused', seq: 0, append: () => ({ seq: 0 }) }),
        enter: () => () => {},
        announce: () => {},
        get: () => undefined,
        list: () => [],
      },
      agentPresets: {
        list: async () => [{ id: 'standard' }, { id: 'ptc' }],
        resolve: async (id?: string) => ({ id: id ?? 'ptc', name: 'PTC 模式' }),
        mount: async (_ctx: HostCordisContext, id?: string) => {
          if (id) mountedPresets.push(id);
          return { id: id ?? 'ptc' };
        },
      },
      agentDefaultModel: {
        currentSelection: () => ({
          provider: 'test-prov',
          model: 'test-model',
          reasoningEffort: 'high',
        }),
      },
    };

    const fakeLoader = {
      services: { get: (k: string) => services[k] },
      patch: { method: () => ({ dispose() {} }) },
    } as unknown as HostAPI;

    const uninstall = installCompositeAgentFactory({
      ctx: { on: () => () => {} } as HostCordisContext,
      loader: fakeLoader,
      coordinator,
      adapters: new Map<any, HarnessAdapter>([
        ['dsh-native', new DshNativeAdapter()],
        ['codex', extStubAdapter],
      ]),
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });

    const { nexus, initialPeer } = await coordinator.createNexus({
      name: 'DefaultModelMesh',
      cwd: '/tmp',
      initialPeer: { alias: 'lead', harness: 'dsh-native', role: 'lead' },
    });
    assert.deepEqual(capturedCreates[0].agentOptions, {
      provider: 'test-prov',
      model: 'test-model',
      reasoningEffort: 'high',
    });
    assert.equal((capturedCreates[0].meta as Record<string, unknown>).agentPreset, 'ptc');
    assert.deepEqual(mountedPresets, ['ptc']);

    // 显式指定 "provider/model" 覆盖默认值
    await coordinator.spawnPeer(undefined, nexus.id, {
      alias: 'custom',
      harness: 'dsh-native',
      role: 'dev',
      model: 'custom-prov/custom-model',
    });
    assert.deepEqual(capturedCreates[1].agentOptions, {
      provider: 'custom-prov',
      model: 'custom-model',
      reasoningEffort: 'high',
    });
    assert.equal((capturedCreates[1].meta as Record<string, unknown>).agentPreset, 'ptc');

    // 分叉传入 seed + inheritedEventCount + meta.isSeeded，且不含非法 meta.seedLength
    sessionEvents.set(initialPeer.peerId, [
      { type: 'turn/start', seq: 0, data: { turn: 1 } },
      { type: 'user/message', seq: 1, data: { id: 'u1', role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } } },
      { type: 'turn/end', seq: 2, data: { turn: 1, reason: { kind: 'completed' } } },
    ]);
    await coordinator.forkPeer(undefined, nexus.id, {
      fromPeer: initialPeer.peerId,
      alias: 'forked',
      prompt: 'follow up',
    });
    const forkCreate = capturedCreates[2];
    const forkMeta = forkCreate.meta as Record<string, unknown>;
    assert.equal(forkMeta.isSeeded, true);
    assert.equal(forkMeta.agentPreset, 'ptc');
    assert.equal('seedLength' in forkMeta, false);
    assert.equal(forkCreate.inheritedEventCount, 3);
    assert.equal((forkCreate.seed as unknown[]).length, 3);

    // 外部 Harness Peer 不挂载 DSH agentPreset（避免污染/冲突 DSH 模式）
    await coordinator.spawnPeer(initialPeer.peerId, nexus.id, {
      alias: 'ext-codex',
      harness: 'codex',
      role: 'reviewer',
    });
    const extMeta = capturedCreates[3].meta as Record<string, unknown>;
    assert.equal('agentPreset' in extMeta, false);
    assert.equal(capturedCreates[3].setup, undefined);

    uninstall();
    await coordinator.dispose();
    messageBus.dispose();
  });

  it('toLosslessJsonRecord 与 nexus_* 工具返回严格无损 JSON（不含 undefined 属性或 -0）', async () => {
    const assertStrictLosslessJson = (node: unknown, path = 'root'): void => {
      if (node === null) return;
      if (typeof node === 'number') {
        assert.ok(Number.isFinite(node), `${path} 必须为有限数字`);
        assert.ok(!Object.is(node, -0), `${path} 不应为 -0`);
        return;
      }
      if (typeof node === 'string' || typeof node === 'boolean') return;
      if (Array.isArray(node)) {
        node.forEach((item, idx) => assertStrictLosslessJson(item, `${path}[${idx}]`));
        return;
      }
      assert.equal(typeof node, 'object', `${path} 不应出现 ${typeof node}`);
      const proto = Object.getPrototypeOf(node);
      assert.ok(proto === Object.prototype || proto === null, `${path} 必须为 plain object`);
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        assert.notEqual(v, undefined, `${path}.${k} 不应为 undefined`);
        assertStrictLosslessJson(v, `${path}.${k}`);
      }
    };

    const normalized = toLosslessJsonRecord({
      ok: true,
      negZero: -0,
      omitTop: undefined,
      nested: { keep: 'yes', drop: undefined },
      list: [1, undefined, -0],
    });
    assertStrictLosslessJson(normalized);
    assert.deepEqual(normalized, {
      ok: true,
      negZero: 0,
      nested: { keep: 'yes' },
      list: [1, null, 0],
    });
    assert.equal('omitTop' in normalized, false);

    const { coordinator, messageBus } = createTestCoordinator(
      'lossless-mcp',
      new Map([['dsh-native', new DshNativeAdapter()]]),
    );

    const makeMockAgent = (id: string) => ({
      id,
      options: {},
      session: {
        id,
        seq: 0,
        snapshotEvents: () => [],
        header: { id, cwd: '/tmp' },
        append: () => ({ seq: 0 }),
      },
      inbox: {},
      status: 'idle' as const,
      ctx: {} as HostCordisContext,
      cancel: () => {},
      whenIdle: async () => {},
      runMaintenance: async <T>(t: (s: AbortSignal) => Promise<T>) => t(new AbortController().signal),
      send: () => {},
      followup: () => {},
      steer: () => {},
      inject: () => {},
    });

    const services: Record<string, unknown> = {
      agents: {
        setFactory: () => () => {},
        async create(opts: Record<string, unknown>) {
          return { agent: makeMockAgent(String(opts.sessionId)), dispose: async () => {} };
        },
        async resume() {
          throw new Error('unused');
        },
        get: () => undefined,
      },
      sessions: {
        prepare: () => ({ id: 'unused', seq: 0, append: () => ({ seq: 0 }) }),
        enter: () => () => {},
        announce: () => {},
        get: () => undefined,
        list: () => [],
      },
    };
    const fakeLoader = {
      services: { get: (k: string) => services[k] },
      patch: { method: () => ({ dispose() {} }) },
    } as unknown as HostAPI;
    const uninstall = installCompositeAgentFactory({
      ctx: { on: () => () => {} } as HostCordisContext,
      loader: fakeLoader,
      coordinator,
      adapters: new Map([['dsh-native', new DshNativeAdapter()]]),
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });

    try {
      const { nexus, initialPeer } = await coordinator.createNexus({
        name: 'LosslessMesh',
        cwd: '/tmp',
        initialPeer: { alias: 'lead', harness: 'dsh-native', role: 'lead' },
      });
      const caller = { nexusId: nexus.id, peerId: initialPeer.peerId, alias: initialPeer.alias };
      const catalog = new Map(buildNexusToolCatalog(coordinator).map((t) => [t.name, t]));

      const peersOut = await catalog.get('nexus_list_peers')!.execute(caller, {});
      assertStrictLosslessJson(peersOut, 'nexus_list_peers');
      const peerRow = (peersOut.peers as Array<Record<string, unknown>>)[0];
      assert.equal('model' in peerRow, false);
      assert.equal('forkedFromPeerId' in peerRow, false);
      assert.equal('activeTaskSummary' in peerRow, false);

      const boardTaskOut = await catalog.get('nexus_board')!.execute(caller, {
        action: 'create_task',
        title: '验证任务',
      });
      assertStrictLosslessJson(boardTaskOut, 'nexus_board.create_task');

      const lockOut = await catalog.get('nexus_board')!.execute(caller, {
        action: 'acquire_lock',
        path: 'locked.txt',
      });
      assertStrictLosslessJson(lockOut, 'nexus_board.acquire_lock');
    } finally {
      uninstall();
      await coordinator.dispose();
      messageBus.dispose();
    }
  });

  it('wrapAgentAsPeerHost 与 ExternalHarnessAgent 统一收发 DSH v4 plugin:dsh-nexus 消息来源', async () => {
    const capturedPrompts: Array<{ text: string; sourceKind: string }> = [];
    const mockExtAdapter: HarnessAdapter = {
      id: 'codex',
      capabilities: {
        supportsStreaming: false,
        supportsReasoningStream: false,
        supportsNativeTools: false,
        supportsHttpMcp: true,
        supportsSteerInTurn: false,
        supportsSessionResume: false,
        supportsNativeFork: false,
        subagentBlockerMode: 'cli-flag',
      },
      probeAvailability: async () => ({ harness: 'codex', available: true, diagnostics: {} }),
      listModels: async () => [],
      openSession: async (spec): Promise<HarnessSession> => ({
        peerId: spec.peerId,
        nativeHandle: 'ext-h1',
        sendPrompt: async (input) => {
          capturedPrompts.push({ text: input.text, sourceKind: input.sourceKind });
        },
        cancelTurn: async () => {},
        dispose: async () => {},
      }),
    };

    const { coordinator, messageBus } = createTestCoordinator(
      'v4-source-relay',
      new Map<any, HarnessAdapter>([
        ['dsh-native', new DshNativeAdapter()],
        ['codex', mockExtAdapter],
      ]),
    );

    const followups: Array<Record<string, unknown>> = [];
    const steers: Array<Record<string, unknown>> = [];
    const mockAgents = new Map<string, { status: 'idle' | 'running' }>();

    const makeAgent = (id: string) => {
      const state = { status: 'idle' as 'idle' | 'running' };
      const agent = {
        id,
        options: {},
        session: {
          id,
          seq: 0,
          snapshotEvents: () => [],
          header: { id, cwd: '/tmp' },
          append: () => ({ seq: 0 }),
        },
        inbox: {},
        get status() {
          return state.status;
        },
        set status(v: 'idle' | 'running') {
          state.status = v;
        },
        ctx: {} as HostCordisContext,
        cancel: () => {},
        whenIdle: async () => {},
        runMaintenance: async <T>(t: (s: AbortSignal) => Promise<T>) => t(new AbortController().signal),
        send: () => {},
        followup: (msg: Record<string, unknown>) => {
          followups.push(msg);
        },
        steer: (msg: Record<string, unknown>) => {
          steers.push(msg);
        },
        inject: () => {},
      };
      mockAgents.set(id, agent);
      return agent;
    };

    const services: Record<string, unknown> = {
      agents: {
        setFactory: () => () => {},
        async create(opts: Record<string, unknown>) {
          return { agent: makeAgent(String(opts.sessionId)), dispose: async () => {} };
        },
        async resume() {
          throw new Error('unused');
        },
        get: (id: string) => mockAgents.get(id),
      },
      sessions: {
        prepare: (id = 's') => ({
          id,
          seq: 0,
          snapshotEvents: () => [],
          header: { id, cwd: '/tmp' },
          append: () => ({ seq: 0 }),
        }),
        enter: () => () => {},
        announce: () => {},
        get: () => undefined,
        list: () => [],
      },
    };
    const fakeLoader = {
      services: { get: (k: string) => services[k] },
      patch: { method: () => ({ dispose() {} }) },
    } as unknown as HostAPI;
    const uninstall = installCompositeAgentFactory({
      ctx: { on: () => () => {} } as HostCordisContext,
      loader: fakeLoader,
      coordinator,
      adapters: new Map<any, HarnessAdapter>([
        ['dsh-native', new DshNativeAdapter()],
        ['codex', mockExtAdapter],
      ]),
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });

    let extAgent: ExternalHarnessAgent | undefined;
    try {
      const { nexus, initialPeer: lead } = await coordinator.createNexus({
        name: 'V4SourceMesh',
        cwd: '/tmp',
        initialPeer: { alias: 'lead', harness: 'dsh-native', role: 'lead' },
      });
      const worker = await coordinator.spawnPeer(undefined, nexus.id, {
        alias: 'worker',
        harness: 'dsh-native',
        role: 'worker',
      });

      const workerCaller = { nexusId: nexus.id, peerId: worker.peerId, alias: worker.alias };
      await coordinator.sendMessage(workerCaller, {
        to: lead.peerId,
        message: '队列中继消息',
        mode: 'queue',
      });
      const qDeadline = Date.now() + 1000;
      while (followups.length === 0 && Date.now() < qDeadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(followups.length, 1);
      const qSrc = followups[0].source as Record<string, unknown>;
      assert.deepEqual(qSrc, { kind: 'plugin:dsh-nexus', form: 'relay' });
      assert.equal('plugin' in qSrc, false);

      mockAgents.get(lead.peerId)!.status = 'running';
      coordinator.reportNativePeerStatus(lead.peerId, 'running');
      await coordinator.sendMessage(workerCaller, {
        to: lead.peerId,
        message: '转向中继消息',
        mode: 'steer',
      });
      assert.equal(steers.length, 1);
      const sSrc = steers[0].source as Record<string, unknown>;
      assert.deepEqual(sSrc, { kind: 'plugin:dsh-nexus', form: 'relay' });
      assert.equal('plugin' in sSrc, false);

      const extBuf: Array<{ type: string; seq: number; data: Record<string, unknown> }> = [];
      extAgent = new ExternalHarnessAgent(
        {} as HostCordisContext,
        fakeLoader,
        coordinator,
        mockExtAdapter,
        nexus,
        worker,
        {
          id: 'ext-v4-peer',
          get seq() {
            return extBuf.length;
          },
          snapshotEvents: () => extBuf,
          header: { id: 'ext-v4-peer', cwd: '/tmp' },
          append(type, data) {
            const seq = extBuf.length;
            extBuf.push({ type, seq, data });
            return { seq };
          },
        },
        {},
      );

      extAgent.send(
        {
          content: [{ type: 'text', text: 'relay-text' }],
          source: { kind: 'plugin:dsh-nexus', form: 'relay' },
        },
        'next-turn',
        true,
      );
      extAgent.send(
        {
          content: [{ type: 'text', text: 'notice-text' }],
          source: { kind: 'plugin:dsh-nexus', form: 'notice', summary: '系统提示' },
        },
        'next-turn',
        true,
      );

      const extDeadline = Date.now() + 2000;
      while (capturedPrompts.length < 2 && Date.now() < extDeadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      await extAgent.whenIdle();
      assert.equal(capturedPrompts.length, 2);
      assert.equal(capturedPrompts[0].sourceKind, 'relay');
      assert.equal(capturedPrompts[1].sourceKind, 'system');
    } finally {
      await extAgent?.dispose().catch(() => {});
      uninstall();
      await coordinator.dispose();
      messageBus.dispose();
    }
  });

  it('registerNexusHttp 在 DSH 0.2.3+ 优先信任第 3 参数 PeerScope 并绕过 connection.admit 严格注入检查', async () => {
    const { coordinator, messageBus } = createTestCoordinator('dshn-http-023-peer');
    let admitCalls = 0;
    let routeHandler: ((req: any, res: any, peer?: any) => void) | undefined;

    const fakeLoader = {
      services: {
        get: (key: string) =>
          key === 'connection'
            ? {
                admit() {
                  admitCalls += 1;
                  throw new Error('cannot get property "connection.authentication" without inject');
                },
              }
            : undefined,
      },
      web: {
        register(_prefix: string, handler: (req: any, res: any, peer?: any) => void) {
          routeHandler = handler;
          return () => {};
        },
      },
    } as unknown as HostAPI;

    const disposeHttp = registerNexusHttp(fakeLoader, coordinator, { error: () => {} });
    assert.ok(routeHandler);

    const invokeGet = async (
      urlPath: string,
      peer?: { principal?: { kind?: string }; signal?: AbortSignal },
      extraHeaders: Record<string, string> = {},
    ) => {
      const req = Object.assign(new EventEmitter(), {
        method: 'GET',
        url: urlPath,
        headers: { host: '127.0.0.1:3080', ...extraHeaders },
        [Symbol.asyncIterator]: async function* () {},
      });
      return new Promise<{ status: number; body: any }>((resolve) => {
        let status = 200;
        const res = {
          destroyed: false,
          writableEnded: false,
          writeHead(code: number) {
            status = code;
          },
          end(chunk?: string) {
            this.writableEnded = true;
            resolve({ status, body: chunk ? JSON.parse(chunk) : null });
          },
        };
        routeHandler!(req, res, peer);
      });
    };

    try {
      const validAc = new AbortController();
      const ok = await invokeGet('/_dsh/dsh-nexus/nexuses', {
        principal: { kind: 'owner' },
        signal: validAc.signal,
      });
      assert.equal(ok.status, 200);
      assert.deepEqual(ok.body.nexuses, []);
      assert.equal(admitCalls, 0);

      const abortedAc = new AbortController();
      abortedAc.abort();
      const aborted = await invokeGet('/_dsh/dsh-nexus/nexuses', {
        principal: { kind: 'owner' },
        signal: abortedAc.signal,
      });
      assert.equal(aborted.status, 401);

      const guest = await invokeGet('/_dsh/dsh-nexus/nexuses', {
        principal: { kind: 'guest' },
        signal: validAc.signal,
      });
      assert.equal(guest.status, 403);

      const missingCtx = await invokeGet('/_dsh/dsh-nexus/nexuses', {});
      assert.equal(missingCtx.status, 503);

      const badOrigin = await invokeGet(
        '/_dsh/dsh-nexus/nexuses',
        { principal: { kind: 'owner' }, signal: validAc.signal },
        { origin: 'not a valid origin url' },
      );
      assert.equal(badOrigin.status, 403);
      assert.equal(admitCalls, 0);
    } finally {
      disposeHttp();
      await coordinator.dispose();
      messageBus.dispose();
    }
  });

  it('installCompositeAgentFactory 兼容 DSH 0.2.3+ sessionData + prepare(data, { mode }) + createFromData', async () => {
    const callOrder: string[] = [];
    const baseCalls: string[] = [];
    const liveSessions = new Map<string, DshSessionLike>();
    const liveAgents = new Map<string, any>();

    const mockAdapter: HarnessAdapter = {
      id: 'codex',
      displayName: 'Mock Codex',
      capabilities: {
        supportsNativeFork: false,
        supportsSteer: true,
        supportsAttach: true,
        supportsTranscriptSummary: true,
      },
      async probeAvailability() {
        return { harness: 'codex', available: true };
      },
      async openSession(): Promise<HarnessSession> {
        return {
          harness: 'codex',
          async sendPrompt() {},
          async cancelTurn() {},
          async dispose() {},
        };
      },
    };

    const { coordinator, messageBus } = createTestCoordinator(
      'dshn-factory-023',
      new Map<any, HarnessAdapter>([['codex', mockAdapter]]),
    );

    const makeMockData = (
      id: string,
      agentPreset: string,
      initialEvents: Array<{ type: string; seq: number; data: Record<string, unknown> }> = [],
    ): DshSessionDataLike => ({
      header: { id, cwd: '/tmp', agentPreset },
      inheritedEventCount: 0,
      snapshotEvents: () => [...initialEvents],
      async flush() {
        callOrder.push(`data.flush:${id}`);
      },
      async close() {
        callOrder.push(`data.close:${id}`);
      },
    });

    const storedData = new Map<string, { header: { id: string; cwd?: string; agentPreset?: string }; events: any[] }>([
      ['native-023-1', { header: { id: 'native-023-1', cwd: '/tmp', agentPreset: 'nexus-dsh' }, events: [] }],
      [
        'peer-023-ext1',
        {
          header: { id: 'peer-023-ext1', cwd: '/tmp', agentPreset: 'nexus-codex' },
          events: [{ type: 'turn/end', seq: 0, data: { turn: 1 } }],
        },
      ],
    ]);

    const baseFactory: DshAgentFactoryLike = {
      async createAgent(_ownerCtx, opts) {
        baseCalls.push(`base.createAgent:${String(opts.sessionId)}`);
        return { agent: { id: String(opts.sessionId) } as any, dispose: async () => {} };
      },
      async resume(_ownerCtx, opts) {
        baseCalls.push(`base.resume:${String(opts.resumeSessionId)}`);
        return { agent: { id: String(opts.resumeSessionId) } as any, dispose: async () => {} };
      },
      async createFromData(_ownerCtx, data, opts) {
        baseCalls.push(`base.createFromData:${data.header.id}:${String(opts.mode)}`);
        return { agent: { id: data.header.id } as any, dispose: async () => {} };
      },
    };

    const rawAgentsRegistry = {
      factory: { target: baseFactory } as { target: DshAgentFactoryLike },
      setFactory(f: DshAgentFactoryLike) {
        this.factory = { target: f };
        return () => {};
      },
      async create() {
        throw new Error('not needed');
      },
      async resume() {
        throw new Error('not needed');
      },
      enter(a: any) {
        callOrder.push(`agents.enter:${a.id}`);
        liveAgents.set(a.id, a);
        return () => liveAgents.delete(a.id);
      },
      async announce(a: any, source?: string) {
        callOrder.push(`agents.announce:${a.id}:${source ?? 'none'}`);
      },
      get: (id: string) => liveAgents.get(id),
      list: () => [...liveAgents.values()],
      withInitiator: (_a: any, op: () => any) => op(),
    };

    const services: Record<string, unknown> = {
      agents: rawAgentsRegistry,
      sessions: {
        prepare(dataOrId: DshSessionDataLike | string, opts: { mode?: 'create' | 'restore' } = {}): DshSessionLike {
          assert.equal(typeof dataOrId, 'object', '0.2.3 sessions.prepare 必须收到 SessionData 对象而非字符串 id');
          const data = dataOrId as DshSessionDataLike;
          callOrder.push(`sessions.prepare:${opts.mode}:${data.header.id}`);
          const buf = [...(data.snapshotEvents?.() ?? [])];
          return {
            id: data.header.id,
            get seq() {
              return buf.length;
            },
            snapshotEvents: () => buf,
            inheritedEventCount: data.inheritedEventCount ?? 0,
            header: data.header,
            append(type, payload) {
              const seq = buf.length;
              buf.push({ type, seq, data: payload });
              return { seq };
            },
          };
        },
        enter(s: DshSessionLike) {
          callOrder.push(`sessions.enter:${s.id}`);
          liveSessions.set(s.id, s);
          return () => liveSessions.delete(s.id);
        },
        announce(s: DshSessionLike) {
          callOrder.push(`sessions.announce:${s.id}`);
        },
        flush: async () => true,
        get: (id: string) => liveSessions.get(id),
        list: () => [...liveSessions.values()],
      },
      sessionData: {
        async create(headerOrId: string | Record<string, unknown>, metaOrOpts?: Record<string, unknown>) {
          const id = typeof headerOrId === 'string' ? headerOrId : String(headerOrId.id);
          const meta = typeof headerOrId === 'string' ? (metaOrOpts ?? {}) : headerOrId;
          const preset = String(meta.agentPreset ?? 'nexus-codex');
          callOrder.push(`sessionData.create:${id}`);
          storedData.set(id, { header: { id, cwd: '/tmp', agentPreset: preset }, events: [] });
          return makeMockData(id, preset);
        },
        async open(id: string, opts: { mode: 'read' | 'write' }) {
          callOrder.push(`sessionData.open:${opts.mode}:${id}`);
          const entry = storedData.get(id) ?? {
            header: { id, cwd: '/tmp', agentPreset: 'nexus-codex' },
            events: [],
          };
          return makeMockData(id, entry.header.agentPreset ?? 'nexus-codex', entry.events);
        },
      },
    };

    const fakeLoader = {
      services: { get: (k: string) => services[k] },
      patch: {
        method() {
          return { dispose() {} };
        },
      },
    } as unknown as HostAPI;

    const mockCtx = {
      on() {
        return () => {};
      },
    } as unknown as HostCordisContext;

    const uninstall = installCompositeAgentFactory({
      ctx: mockCtx,
      loader: fakeLoader,
      coordinator,
      adapters: new Map<any, HarnessAdapter>([['codex', mockAdapter]]),
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });

    try {
      const activeFactory = rawAgentsRegistry.factory.target;

      // 1. 外部 Harness createAgent：验证 sessionData.create -> prepare(data, create) -> flush -> enter
      const createdHandle = await activeFactory.createAgent(mockCtx, {
        sessionId: 'peer-023-ext1',
        meta: { cwd: '/tmp', agentPreset: 'nexus-codex' },
        agentOptions: { model: 'gpt-5.4' },
      });
      assert.deepEqual(callOrder, [
        'sessionData.create:peer-023-ext1',
        'sessions.prepare:create:peer-023-ext1',
        'data.flush:peer-023-ext1',
        'sessions.enter:peer-023-ext1',
        'sessions.announce:peer-023-ext1',
        'agents.enter:peer-023-ext1',
        'agents.announce:peer-023-ext1:startup',
      ]);
      await createdHandle.dispose();
      assert.ok(callOrder.includes('data.close:peer-023-ext1'));

      // 2. 外部 Harness resume：验证 sessionData.open(write) -> prepare(data, restore) -> flush -> enter
      callOrder.length = 0;
      const resumedExt = await activeFactory.resume(mockCtx, {
        resumeSessionId: 'peer-023-ext1',
        agentOptions: { model: 'gpt-5.4' },
      });
      assert.deepEqual(callOrder, [
        'sessionData.open:write:peer-023-ext1',
        'sessions.prepare:restore:peer-023-ext1',
        'data.flush:peer-023-ext1',
        'sessions.enter:peer-023-ext1',
        'sessions.announce:peer-023-ext1',
        'agents.enter:peer-023-ext1',
        'agents.announce:peer-023-ext1:resume',
      ]);
      await resumedExt.dispose();

      // 3. 原生会话 resume：验证打开识别 header 后先 close data 再委托给 baseFactory.resume
      callOrder.length = 0;
      await activeFactory.resume(mockCtx, { resumeSessionId: 'native-023-1' });
      assert.deepEqual(callOrder, [
        'sessionData.open:write:native-023-1',
        'data.close:native-023-1',
      ]);
      assert.ok(baseCalls.includes('base.resume:native-023-1'));

      // 4. createFromData：原生委派给 baseFactory.createFromData，外部由 initializeExternalFromData 接管
      assert.ok(activeFactory.createFromData);
      await activeFactory.createFromData(mockCtx, makeMockData('native-fork-023', 'nexus-dsh'), { mode: 'create' });
      assert.ok(baseCalls.includes('base.createFromData:native-fork-023:create'));

      callOrder.length = 0;
      const extFromData = await activeFactory.createFromData(
        mockCtx,
        makeMockData('ext-fork-023', 'nexus-codex'),
        { mode: 'create' },
      );
      assert.deepEqual(callOrder, [
        'sessions.prepare:create:ext-fork-023',
        'data.flush:ext-fork-023',
        'sessions.enter:ext-fork-023',
        'sessions.announce:ext-fork-023',
        'agents.enter:ext-fork-023',
        'agents.announce:ext-fork-023:startup',
      ]);
      await extFromData.dispose();

      // 5. readSessionEvents 通过 sessionData.open(id, { mode: 'read' }) 读取并释放句柄
      callOrder.length = 0;
      const found = coordinator.findPeerBySessionId('peer-023-ext1');
      assert.ok(found);
      await coordinator.forkPeer(undefined, found.nexus.id, {
        fromPeer: 'peer-023-ext1',
        alias: 'ext-child',
        prompt: 'check readSessionEvents',
      }).catch(() => {
        // createPeerSession 在测试里未连接 baseFactory.createAgent 的真实 Host 环境时可能被上面 mock 拦截或成功，此处只需验证 readSessionEvents 调用了 sessionData.open:read
      });
      assert.ok(callOrder.includes('sessionData.open:read:peer-023-ext1'));
      assert.ok(callOrder.includes('data.close:peer-023-ext1'));
    } finally {
      uninstall();
      await coordinator.dispose();
      messageBus.dispose();
    }
  });

  it('NexusCoordinator.createNexus / spawnPeer / forkPeer 在外部 CLI 不可用时前置拒绝且不产生残留节点', async () => {
    const blockedCodex: HarnessAdapter = {
      id: 'codex',
      capabilities: {
        supportsStreaming: true,
        supportsReasoningStream: true,
        supportsNativeTools: true,
        supportsHttpMcp: true,
        supportsSteerInTurn: true,
        supportsSessionResume: true,
        supportsNativeFork: true,
        subagentBlockerMode: 'mcp-omit+prompt',
      },
      probeAvailability: async () => ({
        harness: 'codex',
        available: false,
        diagnostics: { error: 'codex CLI not found in PATH' },
      }),
      listModels: async () => [],
      openSession: async () => {
        throw new Error('should not spawn unavailable codex session');
      },
    };

    const blockedClaude: HarnessAdapter = {
      id: 'claude-code',
      capabilities: {
        supportsStreaming: true,
        supportsReasoningStream: true,
        supportsNativeTools: true,
        supportsHttpMcp: true,
        supportsSteerInTurn: true,
        supportsSessionResume: true,
        supportsNativeFork: true,
        subagentBlockerMode: 'disallowedTools+canUseTool',
      },
      probeAvailability: async () => ({
        harness: 'claude-code',
        available: false,
        diagnostics: { error: 'claude CLI not found in PATH' },
      }),
      listModels: async () => [],
      openSession: async () => {
        throw new Error('should not spawn unavailable claude session');
      },
    };

    const { coordinator, messageBus } = createTestCoordinator(
      'dshn-guard-cli',
      new Map<any, HarnessAdapter>([
        ['dsh-native', new DshNativeAdapter()],
        ['codex', blockedCodex],
        ['claude-code', blockedClaude],
      ]),
    );

    let hostCreateCalls = 0;
    coordinator.attachHostBridge({
      async createPeerSession({ peer }) {
        hostCreateCalls += 1;
        return {
          peerId: peer.peerId,
          sendPrompt: async () => {},
          cancelTurn: async () => {},
          readEvents: () => [],
          readTranscriptSummary: () => ({ cursor: 0, summaryText: '', modifiedFiles: [] }),
          dispose: async () => {},
        };
      },
      async ensureLivePeerHost() {
        throw new Error('not expected');
      },
      async readSessionEvents() {
        return [
          { type: 'user/message', seq: 0, data: { content: 'hi' } },
          { type: 'assistant/message', seq: 1, data: { content: 'ok' } },
          { type: 'turn/end', seq: 2, data: {} },
        ];
      },
    });

    try {
      await assert.rejects(
        () =>
          coordinator.createNexus({
            name: 'BlockedMesh',
            cwd: '/tmp',
            initialPeer: {
              alias: 'lead',
              harness: 'codex',
              role: 'architect',
              prompt: 'hi',
            },
          }),
        /codex.*不可用/,
      );
      assert.equal(coordinator.listNexuses().length, 0);
      assert.equal(hostCreateCalls, 0);

      const { nexus, initialPeer } = await coordinator.createNexus({
        name: 'SafeMesh',
        cwd: '/tmp',
        initialPeer: {
          alias: 'lead',
          harness: 'dsh-native',
          role: 'architect',
        },
      });
      initialPeer.status = 'idle';
      assert.equal(coordinator.listNexuses().length, 1);
      assert.equal(coordinator.getNexus(nexus.id)?.peers.length, 1);

      await assert.rejects(
        () =>
          coordinator.spawnPeer(initialPeer.peerId, nexus.id, {
            alias: 'claude-worker',
            harness: 'claude-code',
            role: 'worker',
            prompt: 'do work',
          }),
        /claude-code.*不可用/,
      );
      assert.equal(coordinator.getNexus(nexus.id)?.peers.length, 1);

      await assert.rejects(
        () =>
          coordinator.forkPeer(initialPeer.peerId, nexus.id, {
            fromPeer: initialPeer.peerId,
            alias: 'codex-fork',
            harness: 'codex',
            prompt: 'fork work',
          }),
        /codex.*不可用/,
      );
      assert.equal(coordinator.getNexus(nexus.id)?.peers.length, 1);
    } finally {
      await coordinator.dispose();
      messageBus.dispose();
    }
  });

  it('coordinator.createPeerSink keeps background-peer approvals pending on unavailable until resolved via global banner or aborted', async () => {
    const { coordinator, messageBus } = createTestCoordinator('dshn-bg-approval', new Map([['dsh-native', new DshNativeAdapter()]]));
    coordinator.attachHostBridge({
      async createPeerSession({ peer }) {
        return {
          peerId: peer.peerId,
          sendPrompt: async () => {},
          cancelTurn: async () => {},
          readEvents: () => [],
          readTranscriptSummary: () => ({ cursor: 0, summaryText: '', modifiedFiles: [] }),
          dispose: async () => {},
        };
      },
      async ensureLivePeerHost() {
        throw new Error('not expected');
      },
      async readSessionEvents() {
        return [];
      },
    });
    try {
      const { nexus, initialPeer } = await coordinator.createNexus({
        name: 'BgApprovalMesh',
        cwd: '/tmp',
        initialPeer: {
          alias: 'lead',
          harness: 'dsh-native',
          role: 'architect',
        },
      });

      const activeAbort = new AbortController();
      const sink = coordinator.createPeerSink(
        nexus,
        initialPeer,
        () => {},
        async () => 'unavailable',
        undefined,
        () => activeAbort.signal,
      );

      // Case 1: 宿主返回 'unavailable' 时，挂起等待全局横幅审批而非立即 reject。
      const pendingPromise = sink.requestApproval({
        toolName: 'run_command',
        callId: 'bg-call-1',
        reason: '{"CommandLine":"echo ok"}',
      });

      await new Promise((r) => setTimeout(r, 20));
      const pendingList = coordinator.listPendingApprovals(nexus.id);
      assert.equal(pendingList.length, 1);
      assert.equal(pendingList[0]?.toolName, 'run_command');
      assert.equal(
        coordinator.getNexus(nexus.id)?.peers.find((p) => p.peerId === initialPeer.peerId)?.status,
        'waiting_approval',
      );

      assert.equal(await coordinator.resolvePendingApproval(pendingList[0]!.id, 'allowed-once'), true);
      const outcome1 = await pendingPromise;
      assert.equal(outcome1, 'allowed-once');
      assert.equal(coordinator.listPendingApprovals(nexus.id).length, 0);

      // Case 2: 若轮次被 abort，处于 'unavailable' 等待中的审批立即 settle 为 'rejected' 且清理挂起列表。
      const abortPromise = sink.requestApproval({
        toolName: 'run_command',
        callId: 'bg-call-2',
        reason: '{"CommandLine":"echo cancelled"}',
      });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(coordinator.listPendingApprovals(nexus.id).length, 1);
      activeAbort.abort();
      const outcome2 = await abortPromise;
      assert.equal(outcome2, 'rejected');
      assert.equal(coordinator.listPendingApprovals(nexus.id).length, 0);
    } finally {
      await coordinator.dispose();
      messageBus.dispose();
    }
  });

  it('discoverDshNativeModels reads DSH 0.2.3+ providers/models/reasoning efforts with isolated provider failures', async () => {
    const warnings: string[] = [];
    const services: Record<string, unknown> = {
      llm: {
        listProviders: async () => [
          { id: 'prov-ok', name: 'Provider OK' },
          { id: 'prov-broken', name: 'Broken Provider' },
          { id: 'prov-fast', name: 'Fast Provider' },
        ],
        listModels: async (providerId?: string) => {
          if (providerId === 'prov-broken') {
            throw new Error('upstream timeout');
          }
          if (providerId === 'prov-ok') {
            return [{ id: 'reasoner', name: 'Deep Reasoner', description: 'Reasoning model' }];
          }
          if (providerId === 'prov-fast') {
            return [{ id: 'chat', name: 'Quick Chat' }];
          }
          return [];
        },
        resolveModelInfo: async (providerId: string, modelId: string) => {
          if (providerId === 'prov-ok' && modelId === 'reasoner') {
            return {
              reasoning: {
                efforts: [
                  { id: 'low', name: 'Low' },
                  { id: 'high', name: 'High' },
                ],
                defaultEffort: 'high',
              },
            };
          }
          return {};
        },
      },
      agentDefaultModel: {
        currentSelection: () => ({
          provider: 'prov-ok',
          model: 'reasoner',
          reasoningEffort: 'high',
        }),
      },
    };

    const fakeLoader = {
      services: { get: (k: string) => services[k] },
    } as unknown as HostAPI;

    const catalog = await discoverDshNativeModels(fakeLoader, {
      warn: (msg) => warnings.push(msg),
    });

    assert.equal(catalog.harness, 'dsh-native');
    assert.equal(catalog.source, 'live');
    assert.equal(catalog.defaultModelId, 'prov-ok/reasoner');
    assert.equal(catalog.defaultReasoningEffort, 'high');
    assert.equal(catalog.models.length, 2);
    assert.deepEqual(catalog.models[0], {
      id: 'prov-ok/reasoner',
      name: 'Deep Reasoner',
      provider: 'Provider OK',
      description: 'Reasoning model',
      isDefault: true,
      reasoningEfforts: ['low', 'high'],
      reasoningEffortOptions: [
        { id: 'low', name: 'Low' },
        { id: 'high', name: 'High' },
      ],
      defaultReasoningEffort: 'high',
    });
    assert.deepEqual(catalog.models[1], {
      id: 'prov-fast/chat',
      name: 'Quick Chat',
      provider: 'Fast Provider',
    });
    assert.ok(catalog.warning?.includes('Broken Provider'));
    assert.equal(warnings.length, 1);
  });

  it('registerNexusHttp serves GET /harnesses/:harness/models, forwards reasoningEffort on POST routes, and cross-harness forkPeer does not inherit incompatible model/effort', async () => {
    const refreshCalls: boolean[] = [];
    const mockCodexAdapter: HarnessAdapter = {
      id: 'codex',
      capabilities: {
        supportsStreaming: true,
        supportsReasoningStream: true,
        supportsNativeTools: false,
        supportsHttpMcp: true,
        supportsSteerInTurn: true,
        supportsSessionResume: true,
        supportsNativeFork: true,
        subagentBlockerMode: 'cli-flag',
      },
      probeAvailability: async () => ({
        harness: 'codex',
        available: true,
        version: '0.169.0',
        diagnostics: {},
      }),
      listModels: async (opts) => (await mockCodexAdapter.getModelCatalog!(opts)).models,
      getModelCatalog: async (opts) => {
        refreshCalls.push(Boolean(opts?.forceRefresh));
        return {
          harness: 'codex',
          defaultModelId: 'gpt-5.4',
          defaultReasoningEffort: 'medium',
          source: 'live',
          models: [
            {
              id: 'gpt-5.4',
              name: 'GPT-5.4',
              isDefault: true,
              reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
              defaultReasoningEffort: 'medium',
            },
          ],
        };
      },
      openSession: async (spec, sink) => ({
        peerId: spec.peerId,
        nativeHandle: `th-${spec.peerId}`,
        sendPrompt: async () => sink.emit({ type: 'turn-completed', status: 'completed', answerText: 'ok' }),
        cancelTurn: async () => {},
        dispose: async () => {},
      }),
    };

    const { coordinator, messageBus } = createTestCoordinator(
      'dshn-http-models',
      new Map<any, HarnessAdapter>([
        ['dsh-native', new DshNativeAdapter()],
        ['codex', mockCodexAdapter],
      ]),
    );

    coordinator.attachHostBridge({
      async createPeerSession({ peer }) {
        return {
          peerId: peer.peerId,
          sendPrompt: async () => {},
          cancelTurn: async () => {},
          readEvents: () => [],
          readTranscriptSummary: () => ({ cursor: 0, summaryText: '', modifiedFiles: [] }),
          dispose: async () => {},
        };
      },
      async ensureLivePeerHost() {
        throw new Error('not expected');
      },
      async readSessionEvents() {
        return [
          { type: 'turn/start', seq: 0, data: { turn: 1 } },
          { type: 'user/message', seq: 1, data: { content: 'hi' } },
          { type: 'turn/end', seq: 2, data: { turn: 1, reason: { kind: 'completed' } } },
        ];
      },
    });

    let routeHandler: ((req: any, res: any, peer?: any) => void) | undefined;
    const fakeLoader = {
      services: { get: () => undefined },
      web: {
        register(_prefix: string, handler: (req: any, res: any, peer?: any) => void) {
          routeHandler = handler;
          return () => {};
        },
      },
    } as unknown as HostAPI;

    const disposeHttp = registerNexusHttp(fakeLoader, coordinator, { error: () => {} });
    assert.ok(routeHandler);

    const validAc = new AbortController();
    const invokeReq = async (method: 'GET' | 'POST', urlPath: string, body?: unknown) => {
      const req = Object.assign(new EventEmitter(), {
        method,
        url: urlPath,
        headers: { host: '127.0.0.1:3080' },
        [Symbol.asyncIterator]: async function* () {
          if (body !== undefined) {
            yield Buffer.from(JSON.stringify(body), 'utf8');
          }
        },
      });
      return new Promise<{ status: number; body: any }>((resolvePromise) => {
        let status = 200;
        const res = {
          destroyed: false,
          writableEnded: false,
          writeHead(code: number) {
            status = code;
          },
          end(chunk?: string) {
            this.writableEnded = true;
            resolvePromise({ status, body: chunk ? JSON.parse(chunk) : null });
          },
        };
        routeHandler!(req, res, { principal: { kind: 'owner' }, signal: validAc.signal });
      });
    };

    try {
      const normalModels = await invokeReq('GET', '/_dsh/dsh-nexus/harnesses/codex/models');
      assert.equal(normalModels.status, 200);
      assert.equal(normalModels.body.harness, 'codex');
      assert.equal(normalModels.body.defaultModelId, 'gpt-5.4');

      const refreshedModels = await invokeReq('GET', '/_dsh/dsh-nexus/harnesses/codex/models?refresh=1');
      assert.equal(refreshedModels.status, 200);
      assert.deepEqual(refreshCalls, [false, true]);

      const invalidHarness = await invokeReq('GET', '/_dsh/dsh-nexus/harnesses/unknown/models');
      assert.equal(invalidHarness.status, 400);

      const createdRes = await invokeReq('POST', '/_dsh/dsh-nexus/nexuses', {
        name: 'EffortMesh',
        cwd: '/tmp',
        initialPeer: {
          alias: 'lead',
          harness: 'dsh-native',
          role: 'architect',
          model: 'deepseek-reasoner',
          reasoningEffort: 'high',
        },
      });
      assert.equal(createdRes.status, 201);
      const nexusId = createdRes.body.nexus.id as string;
      const leadPeer = createdRes.body.nexus.peers[0];
      assert.equal(leadPeer.model, 'deepseek-reasoner');
      assert.equal(leadPeer.reasoningEffort, 'high');

      const spawnedRes = await invokeReq('POST', `/_dsh/dsh-nexus/nexuses/${nexusId}/peers`, {
        alias: 'codex-worker',
        harness: 'codex',
        role: 'worker',
        model: 'gpt-5.4',
        reasoningEffort: 'medium',
      });
      assert.equal(spawnedRes.status, 201);
      assert.equal(spawnedRes.body.peer.model, 'gpt-5.4');
      assert.equal(spawnedRes.body.peer.reasoningEffort, 'medium');

      // Cross-harness fork without explicit model/reasoningEffort must NOT inherit sourcePeer's dsh-native model/effort
      const crossForkRes = await invokeReq('POST', `/_dsh/dsh-nexus/nexuses/${nexusId}/fork`, {
        fromPeer: leadPeer.peerId,
        alias: 'codex-cross',
        harness: 'codex',
        prompt: 'help analyze',
        lifecycle: 'peer',
      });
      assert.equal(crossForkRes.status, 201);
      assert.equal(crossForkRes.body.peer.harness, 'codex');
      assert.equal(crossForkRes.body.peer.model, undefined);
      assert.equal(crossForkRes.body.peer.reasoningEffort, undefined);

      // Cross-harness fork with explicit model & reasoningEffort preserves both
      const explicitForkRes = await invokeReq('POST', `/_dsh/dsh-nexus/nexuses/${nexusId}/fork`, {
        fromPeer: leadPeer.peerId,
        alias: 'codex-explicit',
        harness: 'codex',
        model: 'gpt-5.4',
        reasoningEffort: 'xhigh',
        prompt: 'deep analyze',
        lifecycle: 'peer',
      });
      assert.equal(explicitForkRes.status, 201);
      assert.equal(explicitForkRes.body.peer.model, 'gpt-5.4');
      assert.equal(explicitForkRes.body.peer.reasoningEffort, 'xhigh');
    } finally {
      disposeHttp();
      await coordinator.dispose();
      messageBus.dispose();
    }
  });

  it('resolveExternalPermissionState & ExternalHarnessAgent auto-approve under danger-full-access without hitting approval never rejection and respect mid-session downgrades', async () => {
    const makeSession = (events: Array<{ type: string; seq: number; data?: Record<string, unknown> }>): DshSessionLike => ({
      id: 'perm-sess',
      seq: events.length,
      snapshotEvents: () => events,
      header: { id: 'perm-sess', cwd: '/tmp' },
      append: (type, data) => {
        events.push({ type, seq: events.length, data });
        return { seq: events.length };
      },
    });
    const loaderWith = (services: Record<string, unknown>): HostAPI =>
      ({
        services: { get: (k: string) => services[k] },
        patch: { method: () => ({ dispose() {} }) },
      }) as unknown as HostAPI;

    // 1. Live service truth table
    assert.deepEqual(
      resolveExternalPermissionState(
        loaderWith({
          permissionPresets: { current: () => 'danger-full-access' },
          sandboxPolicy: { resolve: () => ({ mode: 'danger-full-access' }) },
          approval: { overrideOf: () => 'never', config: { policy: 'ask' } },
        }),
        makeSession([]),
      ),
      {
        preset: 'danger-full-access',
        sandboxMode: 'danger-full-access',
        approvalPolicy: 'never',
        autoApprove: true,
      },
    );

    assert.equal(
      resolveExternalPermissionState(
        loaderWith({
          permissionPresets: { current: () => 'workspace-write' },
          sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }) },
          approval: { overrideOf: () => 'ask' },
        }),
        makeSession([]),
      ).autoApprove,
      false,
    );

    assert.equal(
      resolveExternalPermissionState(
        loaderWith({
          permissionPresets: { current: () => 'auto' },
          sandboxPolicy: { resolve: () => ({ mode: 'danger-full-access' }) },
          approval: { overrideOf: () => 'ask' },
        }),
        makeSession([]),
      ).autoApprove,
      false,
    );

    assert.equal(
      resolveExternalPermissionState(
        loaderWith({
          sandboxPolicy: { resolve: () => ({ mode: 'read-only' }) },
          approval: { overrideOf: () => 'never' },
        }),
        makeSession([]),
      ).autoApprove,
      false,
    );

    assert.equal(
      resolveExternalPermissionState(
        loaderWith({
          permissionPresets: { current: () => 'custom' },
          sandboxPolicy: { resolve: () => ({ mode: 'danger-full-access' }) },
          approval: { overrideOf: () => 'ask' },
        }),
        makeSession([]),
      ).autoApprove,
      false,
    );

    assert.equal(
      resolveExternalPermissionState(loaderWith({}), makeSession([])).autoApprove,
      false,
    );

    // 2. Event-log fallback when projection services throw or are absent
    const fallbackEvents = [
      { type: 'permission/preset', seq: 0, data: { preset: 'danger-full-access' } },
      { type: 'sandbox/mode', seq: 1, data: { mode: 'danger-full-access' } },
      { type: 'approval/policy', seq: 2, data: { policy: 'never' } },
    ];
    assert.deepEqual(
      resolveExternalPermissionState(
        loaderWith({
          permissionPresets: {
            current: () => {
              throw new Error('projection not ready');
            },
          },
        }),
        makeSession(fallbackEvents),
      ),
      {
        preset: 'danger-full-access',
        sandboxMode: 'danger-full-access',
        approvalPolicy: 'never',
        autoApprove: true,
      },
    );

    // 3. Full ExternalHarnessAgent flow: danger-full-access -> auto-allow even if approval.request returns 'rejected';
    //    then mid-session switch to workspace-write + ask -> calls approval.request normally
    let capturedSpec: any;
    let capturedSink: any;
    const extAdapter: HarnessAdapter = {
      id: 'agy-acp',
      capabilities: {
        supportsStreaming: true,
        supportsReasoningStream: false,
        supportsNativeTools: true,
        supportsHttpMcp: true,
        supportsSteerInTurn: false,
        supportsSessionResume: false,
        supportsNativeFork: false,
        subagentBlockerMode: 'hook-and-permission',
      },
      probeAvailability: async () => ({ harness: 'agy-acp', available: true, diagnostics: {} }),
      listModels: async () => [],
      openSession: async (spec, sink): Promise<HarnessSession> => {
        capturedSpec = spec;
        capturedSink = sink;
        return {
          peerId: spec.peerId,
          nativeHandle: 'agy-h1',
          sendPrompt: async () => {},
          cancelTurn: async () => {},
          dispose: async () => {},
        };
      },
    };

    const { coordinator, messageBus } = createTestCoordinator(
      'ext-perm-agent',
      new Map<any, HarnessAdapter>([
        ['dsh-native', new DshNativeAdapter()],
        ['agy-acp', extAdapter],
      ]),
    );

    const sessionEvents: Array<{ type: string; seq: number; data?: Record<string, unknown> }> = [
      { type: 'permission/preset', seq: 0, data: { preset: 'danger-full-access' } },
      { type: 'sandbox/mode', seq: 1, data: { mode: 'danger-full-access' } },
      { type: 'approval/policy', seq: 2, data: { policy: 'never' } },
    ];
    let liveSession: DshSessionLike | undefined;
    let hostApprovalCalls = 0;

    const makeNativeAgent = (id: string) => ({
      id,
      options: {},
      session: {
        id,
        seq: 0,
        snapshotEvents: () => [],
        header: { id, cwd: '/tmp' },
        append: () => ({ seq: 0 }),
      },
      inbox: {},
      status: 'idle' as const,
      ctx: {} as HostCordisContext,
      cancel: () => {},
      whenIdle: async () => {},
      runMaintenance: async <T>(t: (s: AbortSignal) => Promise<T>) => t(new AbortController().signal),
      send: () => {},
      followup: () => {},
      steer: () => {},
      inject: () => {},
    });

    const baseFactory: DshAgentFactoryLike = {
      async createAgent(_ownerCtx, opts) {
        return { agent: makeNativeAgent(String(opts.sessionId)), dispose: async () => {} };
      },
      async resume() {
        throw new Error('unused');
      },
    };

    const agentsSvc: Record<string, unknown> = {
      factory: { target: baseFactory },
      setFactory: (f: DshAgentFactoryLike) => {
        agentsSvc.factory = { target: f };
        return () => {};
      },
      enter: () => () => {},
      announce: async () => {},
      create: async (opts: Record<string, unknown>) => {
        const raw = agentsSvc.factory as { target?: DshAgentFactoryLike } | DshAgentFactoryLike;
        const target = raw && 'target' in raw && raw.target ? raw.target : (raw as DshAgentFactoryLike);
        return target.createAgent({} as HostCordisContext, opts);
      },
      resume: async () => {
        throw new Error('not needed');
      },
      get: () => undefined,
      list: () => [],
    };

    const services: Record<string, unknown> = {
      agents: agentsSvc,
      sessions: {
        prepare: (id?: string) => {
          const sess: DshSessionLike = {
            id: id ?? 'peer-ext',
            seq: sessionEvents.length,
            snapshotEvents: () => sessionEvents,
            header: { id: id ?? 'peer-ext', cwd: '/tmp', agentPreset: 'nexus-agy' },
            append: (type, data) => {
              sessionEvents.push({ type, seq: sessionEvents.length, data });
              return { seq: sessionEvents.length };
            },
          };
          liveSession = sess;
          return sess;
        },
        enter: () => () => {},
        announce: () => {},
        flush: async () => true,
        get: () => liveSession,
        list: () => (liveSession ? [liveSession] : []),
      },
      approval: {
        overrideOf: (sess: DshSessionLike) => {
          const latest = [...(sess.snapshotEvents?.() ?? [])]
            .reverse()
            .find((e) => e.type === 'approval/policy');
          return latest?.data?.policy as 'ask' | 'never' | undefined;
        },
        request: async () => {
          hostApprovalCalls += 1;
          return hostApprovalCalls === 1 ? 'allowed-once' : 'rejected';
        },
      },
    };
    const fakeLoader = loaderWith(services);

    const uninstall = installCompositeAgentFactory({
      ctx: { on: () => () => {}, emit: () => {} } as HostCordisContext,
      loader: fakeLoader,
      coordinator,
      adapters: new Map<any, HarnessAdapter>([
        ['dsh-native', new DshNativeAdapter()],
        ['agy-acp', extAdapter],
      ]),
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });

    try {
      const { nexus, initialPeer } = await coordinator.createNexus({
        name: 'ExtPermMesh',
        cwd: '/tmp',
        initialPeer: { alias: 'lead', harness: 'dsh-native', role: 'lead' },
      });
      const extPeer = await coordinator.spawnPeer(initialPeer.peerId, nexus.id, {
        alias: 'arch',
        harness: 'agy-acp',
        role: 'arch',
      });
      assert.ok(extPeer.peerId);
      const created = await (services.agents as any).create({
        sessionId: extPeer.peerId,
        meta: { cwd: '/tmp', agentPreset: 'nexus-agy' },
      });
      await created.agent.sendPrompt({ text: 'probe', sourceKind: 'user-rpc' });
      await created.agent.whenIdle();

      assert.equal(capturedSpec?.sandboxMode, 'danger-full-access');
      assert.equal(capturedSink?.shouldAutoApprove?.(), true);

      const firstDecision = await capturedSink.requestApproval({ toolName: 'run_command' });
      assert.equal(firstDecision, 'allowed-once');
      assert.equal(hostApprovalCalls, 0);
      assert.equal(coordinator.listPendingApprovals(nexus.id).length, 0);
      assert.notEqual(
        coordinator.getNexus(nexus.id)?.peers.find((p) => p.peerId === extPeer.peerId)?.status,
        'waiting_approval',
      );

      // Downgrade permission mid-session to standard workspace-write + ask
      liveSession!.append('permission/preset', { preset: 'workspace-write' });
      liveSession!.append('sandbox/mode', { mode: 'workspace-write' });
      liveSession!.append('approval/policy', { policy: 'ask' });

      assert.equal(capturedSink?.shouldAutoApprove?.(), false);
      const secondDecision = await capturedSink.requestApproval({ toolName: 'run_command' });
      assert.equal(secondDecision, 'allowed-once');
      assert.equal(hostApprovalCalls, 1);

      await created.dispose();
    } finally {
      uninstall();
      await coordinator.dispose();
      messageBus.dispose();
    }
  });

  it('ExternalHarnessAgent 在严格 Cordis inject + dsh-scope 下支持 tools.restrict / setup 且销毁和异常回滚无纤维泄漏', async () => {
    const extAdapter: HarnessAdapter = {
      id: 'codex',
      capabilities: {
        supportsStreaming: true,
        supportsReasoningStream: false,
        supportsNativeTools: false,
        supportsHttpMcp: true,
        supportsSteerInTurn: true,
        supportsSessionResume: true,
        supportsNativeFork: false,
        subagentBlockerMode: 'config-override',
      },
      probeAvailability: async () => ({ harness: 'codex', available: true }),
      openSession: async () => ({
        sessionHandle: 'ext-strict-scope',
        sendTurn: async () => {},
        cancelTurn: async () => {},
        dispose: async () => {},
      }),
    };

    const { coordinator, messageBus } = createTestCoordinator(
      'dshn-strict-scope',
      new Map<any, HarnessAdapter>([['codex', extAdapter]]),
    );

    const kScope = Symbol('dsh.scope');
    const liveFibers = new Set<{ name: string; disposed: boolean }>();
    const restrictCalls: Array<{ agentId: string; deny?: string[]; callerScope: unknown }> = [];
    const setupCalls: Array<{ agentId: string; hasScope: boolean; hasSessions: boolean }> = [];
    const agentEffectDisposals: string[] = [];
    let throwOnAnnounce = false;

    const serviceStore: Record<string, unknown> = {};

    interface StrictFiber {
      name: string;
      inject: Set<string>;
      parent?: StrictFiber;
      cleanups: Array<() => void | Promise<void>>;
      disposed: boolean;
      ctx: any;
      await: () => Promise<any>;
      dispose: () => Promise<void>;
    }

    const canAccessService = (fiber: StrictFiber, prop: string): boolean => {
      let cur: StrictFiber | undefined = fiber;
      while (cur) {
        if (cur.inject.has(prop)) return true;
        cur = cur.parent;
      }
      return false;
    };

    const makeCtx = (fiber: StrictFiber, extra: Record<string | symbol, unknown> = {}): any => {
      const target: Record<string | symbol, unknown> = {
        ...extra,
        fiber: {
          assertActive() {
            if (fiber.disposed) throw new Error('INACTIVE_EFFECT');
          },
        },
        get: (name: string) => serviceStore[name],
        effect: (fn: () => void | (() => void | Promise<void>)) => {
          const cleanup = fn();
          if (typeof cleanup === 'function') fiber.cleanups.push(cleanup);
          return async () => {
            if (typeof cleanup === 'function') await cleanup();
          };
        },
        extend: (props: Record<string | symbol, unknown>) => makeCtx(fiber, { ...extra, ...props }),
        emit: () => {},
        on: () => () => {},
        plugin: (pluginDef: any) => {
          const name = typeof pluginDef === 'object' ? pluginDef.name ?? 'anon' : 'fn';
          const injectArr = Array.isArray(pluginDef?.inject) ? (pluginDef.inject as string[]) : [];
          const childFiber: StrictFiber = {
            name,
            inject: new Set(injectArr),
            parent: fiber,
            cleanups: [],
            disposed: false,
            ctx: undefined,
            await: async () => childFiber,
            dispose: async () => {
              if (childFiber.disposed) return;
              childFiber.disposed = true;
              liveFibers.delete(childFiber);
              for (const fn of [...childFiber.cleanups].reverse()) {
                await Promise.resolve(fn());
              }
            },
          };
          liveFibers.add(childFiber);
          childFiber.ctx = makeCtx(childFiber, extra);
          if (typeof pluginDef === 'function') {
            pluginDef(childFiber.ctx);
          } else if (typeof pluginDef?.apply === 'function') {
            pluginDef.apply(childFiber.ctx);
          }
          return childFiber;
        },
      };

      const proxy: any = new Proxy(target, {
        get(t, prop, receiver) {
          if (typeof prop === 'symbol') return Reflect.get(t, prop, receiver);
          if (Object.hasOwn(t, prop)) return Reflect.get(t, prop, receiver);
          if (prop in serviceStore) {
            if (!canAccessService(fiber, prop)) {
              throw new Error(`cannot get property "${prop}" without inject`);
            }
            const val = serviceStore[prop];
            if (prop === 'tools' && val && typeof val === 'object') {
              return {
                ...(val as Record<string, unknown>),
                restrict: (filter: { deny?: string[] }) => {
                  const scopeKey = (proxy as Record<symbol, unknown>)[kScope];
                  if (!scopeKey) {
                    throw new Error('tools.restrict() requires a scoped context (agent.ctx)');
                  }
                  restrictCalls.push({
                    agentId: String((scopeKey as { id?: string }).id ?? ''),
                    deny: filter.deny,
                    callerScope: scopeKey,
                  });
                  return () => {};
                },
              };
            }
            return val;
          }
          return undefined;
        },
      });
      return proxy;
    };

    const sessionsMap = new Map<string, DshSessionLike>();
    const makeSessionObj = (id: string, preset?: string): DshSessionLike => ({
      id,
      seq: 0,
      header: { id, cwd: '/tmp', ...(preset ? { agentPreset: preset } : {}) },
      snapshotEvents: () => [],
      append: () => ({ seq: 0 }),
    });

    const agentsMap = new Map<string, any>();
    const rawFactory: DshAgentFactoryLike = {
      setFactory: () => () => {},
      createAgent: async () => {
        throw new Error('native unused');
      },
      resume: async () => {
        throw new Error('native unused');
      },
      createFromData: async () => {
        throw new Error('native unused');
      },
    } as unknown as DshAgentFactoryLike;

    const registryTarget: Record<string, any> = {
      factory: rawFactory,
      setFactory(f: any) {
        registryTarget.factory = f;
        return () => {};
      },
      create: async (opts: any) => registryTarget.factory.createAgent(pluginFiber.ctx, opts),
      resume: async (opts: any) => registryTarget.factory.resume(pluginFiber.ctx, opts),
      createFromData: async (data: any, opts: any) => registryTarget.factory.createFromData(pluginFiber.ctx, data, opts),
      enter: (agent: any) => {
        agentsMap.set(agent.id, agent);
        return () => {
          agentsMap.delete(agent.id);
        };
      },
      announce: async (agent: any) => {
        if (throwOnAnnounce) {
          throw new Error('boom during agent/created');
        }
        // 模拟 @deepseek-ai/dsh-timeline 在 agent/created 中调用 agent.ctx.tools.restrict
        agent.ctx.tools.restrict({ deny: ['todo_write'] });
      },
      get: (id: string) => agentsMap.get(id),
      list: () => [...agentsMap.values()],
    };

    const storedMetaById = new Map<string, Record<string, unknown>>();
    const makeMockData = (id: string, meta?: Record<string, unknown>): DshSessionDataLike => ({
      header: { id, cwd: '/tmp', ...(meta ?? storedMetaById.get(id) ?? {}) },
      snapshotEvents: () => [],
      flush: async () => {},
      close: async () => {},
    });

    const sessionDataSvc = {
      create: async (id: string, meta?: Record<string, unknown>) => {
        if (meta) storedMetaById.set(id, meta);
        return makeMockData(id, meta);
      },
      open: async (id: string) => makeMockData(id, storedMetaById.get(id) ?? { agentPreset: 'nexus-codex' }),
    };

    Object.assign(serviceStore, {
      dshLoader: {},
      loader: {
        import: async (specifier: string) => {
          if (specifier !== '@deepseek-ai/dsh-scope') {
            throw new Error(`unexpected import ${specifier}`);
          }
          return {
            createScope: (parentCtx: any, key: object) => {
              const scopeFiber = parentCtx.plugin({ name: 'dsh-scope', inject: [] });
              return {
                ctx: scopeFiber.ctx.extend({ [kScope]: key }),
                dispose: () => scopeFiber.dispose(),
              };
            },
          };
        },
      },
      agents: registryTarget,
      sessions: {
        prepare: (dataOrId: any) => {
          const id = typeof dataOrId === 'string' ? dataOrId : String(dataOrId?.header?.id ?? '');
          return makeSessionObj(id);
        },
        enter: (s: DshSessionLike) => {
          sessionsMap.set(s.id, s);
          return () => {
            sessionsMap.delete(s.id);
          };
        },
        announce: () => {},
        get: (id: string) => sessionsMap.get(id),
        list: () => [...sessionsMap.values()],
      },
      sessionPersistence: {
        create: async () => ({ header: { id: 'p', cwd: '/tmp' }, read: async () => ({ events: [] }), close: async () => {} }),
        prepare: async (id: string) => ({ session: makeSessionObj(id, 'nexus-codex'), [Symbol.dispose]() {} }),
      },
      sessionData: sessionDataSvc,
      tools: { register: () => () => {} },
      systemPrompt: { section: () => () => {} },
      llm: {},
      sessionProjections: { register: () => () => {} },
      agentPresets: {
        list: async () => [{ id: 'standard' }],
        mount: async (agentCtx: any, _id?: string) => {
          if (!agentCtx[kScope]) {
            throw new Error('Agent preset binding requires a scoped context');
          }
          return { id: 'standard' };
        },
      },
    });

    const pluginFiber: StrictFiber = {
      name: 'dsh-nexus',
      inject: new Set(['dshLoader']), // 真实插件仅声明 dshLoader
      cleanups: [],
      disposed: false,
      ctx: undefined,
      await: async () => pluginFiber,
      dispose: async () => {},
    };
    pluginFiber.ctx = makeCtx(pluginFiber);

    const fakeLoader = {
      services: { get: (k: string) => serviceStore[k] },
      patch: {
        method(target: Record<string, any>, key: string, wrap: (orig: any) => any) {
          const orig = target[key];
          const wrapped = wrap(orig);
          target[key] = wrapped;
          return {
            dispose() {
              if (target[key] === wrapped) target[key] = orig;
            },
          };
        },
      },
    } as unknown as HostAPI;

    const uninstall = installCompositeAgentFactory({
      ctx: pluginFiber.ctx as HostCordisContext,
      loader: fakeLoader,
      coordinator,
      adapters: new Map<any, HarnessAdapter>([['codex', extAdapter]]),
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });

    try {
      const setupCallback = async (agentCtx: any, agent: any) => {
        await (serviceStore.agentPresets as any).mount(agentCtx, 'standard');
        // dsh-nexus agent-scope-base 注入 sessions / tools，可直接属性访问而不抛 without inject
        const hasSessions = Boolean(agentCtx.sessions);
        assert.doesNotThrow(() => agentCtx.tools);
        agentCtx.effect(() => () => {
          agentEffectDisposals.push(agent.id);
        });
        setupCalls.push({
          agentId: agent.id,
          hasScope: agentCtx[kScope] === agent,
          hasSessions,
        });
      };

      const { nexus, initialPeer } = await coordinator.createNexus({
        name: 'StrictScopeMesh',
        cwd: '/tmp',
        initialPeer: { alias: 'arch-codex', harness: 'codex', role: 'arch' },
      });
      const extPeer2 = await coordinator.spawnPeer(initialPeer.peerId, nexus.id, {
        alias: 'ext-resume',
        harness: 'codex',
        role: 'dev',
      });
      const extPeer3 = await coordinator.spawnPeer(initialPeer.peerId, nexus.id, {
        alias: 'ext-from-data',
        harness: 'codex',
        role: 'qa',
      });

      // 先关闭 coordinator 自动创建的实时句柄，显式验证 create / resume / createFromData 三条路径
      for (const id of [initialPeer.peerId, extPeer2.peerId, extPeer3.peerId]) {
        // 确保测试 clean
        assert.equal(agentsMap.has(id), true);
      }

      // 重新用带 setup 的 factory 接口验证 createAgent (0.2.3 sessionData)、resume、createFromData
      const hResume = await registryTarget.resume({ resumeSessionId: `${extPeer2.peerId}-resume`, setup: setupCallback });
      const hFromData = await registryTarget.createFromData(
        makeMockData(`${extPeer3.peerId}-data`, { agentPreset: 'nexus-codex' }),
        {
          mode: 'create',
          setup: setupCallback,
        },
      );

      // 再临时移除 sessionData 验证 legacy create 路径
      delete serviceStore.sessionData;
      const hLegacy = await registryTarget.create({
        sessionId: `${initialPeer.peerId}-legacy`,
        meta: { cwd: '/tmp', agentPreset: 'nexus-codex' },
        setup: setupCallback,
      });
      serviceStore.sessionData = sessionDataSvc;

      // 此时应共有初始 3 个节点 + 新创建的 3 个测试节点（每个对应 1 个 injector fiber + 1 个 scope fiber）
      assert.equal(setupCalls.length, 3);
      assert.ok(setupCalls.every((c) => c.hasScope && c.hasSessions));
      assert.equal(restrictCalls.length, 6);
      assert.ok(restrictCalls.every((c) => c.deny?.includes('todo_write') && c.callerScope));

      // 验证 dispose 回收 effect 与 scope/injector fibers
      await hResume.dispose();
      await hFromData.dispose();
      await hLegacy.dispose();
      assert.deepEqual(agentEffectDisposals.sort(), [
        `${initialPeer.peerId}-legacy`,
        `${extPeer2.peerId}-resume`,
        `${extPeer3.peerId}-data`,
      ].sort());

      // 清空先前 coordinator 节点后，liveFibers 应彻底归零
      await coordinator.dispose();
      assert.equal(liveFibers.size, 0);

      // 验证 announce 异常回滚会清理新创建的 scope 与 injector fiber
      throwOnAnnounce = true;
      await assert.rejects(
        () =>
          registryTarget.create({
            sessionId: 'fail-announce-ext',
            meta: { cwd: '/tmp', agentPreset: 'nexus-codex' },
          }),
        /boom during agent\/created/,
      );
      assert.equal(liveFibers.size, 0);
    } finally {
      uninstall();
      await coordinator.dispose();
      messageBus.dispose();
    }
  });
});
