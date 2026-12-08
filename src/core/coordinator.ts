import { randomBytes, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import {
  NEXUS_PRESET_IDS,
  type ApprovalDecisionRequest,
  type BoardNote,
  type BoardTask,
  type CallerIdentity,
  type DeliveryMode,
  type DeliveryReceipt,
  type FileLease,
  type ForkMode,
  type HarnessAdapter,
  type HarnessAvailability,
  type HarnessId,
  type HarnessLaunchSpec,
  type HarnessModelCatalog,
  type HarnessSession,
  type NexusConfig,
  type NexusPeerProjection,
  type NexusRecord,
  type NormalizedEvent,
  type NormalizedEventSink,
  type NormalizedPrompt,
  type PeerLifecycle,
  type PeerRecord,
  type PeerStatus,
  type PendingApprovalSummary,
  type PluginRuntimeConfig,
  type TaskStatus,
  type TopologyEdge,
  type TopologySnapshot,
} from '../protocol/types.js';
import { buildCrossHarnessSeedPrompt, completedTurnPrefix, type SessionEventLike } from '../protocol/messages.js';
import type { AtomicJsonStore } from './atomic-json-store.js';
import { DeadlockDetector, DeadlockError } from './deadlock-detector.js';
import { FileLeaseManager, normalizeWorkspacePath } from './file-lease-manager.js';
import { PeerMessageBus, type PeerDeliveryTarget } from './message-bus.js';
import type { ProcessLedger } from './process-ledger.js';

/**
 * 工作区策略抽象（默认挂载共享目录 + 纯内存路径前缀写租约锁）。
 * 未来扩展 Git Worktree 策略时无需改动协调器与消息总线协议。
 */
export interface WorkspaceStrategy {
  readonly kind: 'shared-cwd-lease' | 'git-worktree';
  preparePeerWorkspace(nexus: NexusRecord, peer: PeerRecord): Promise<string>;
  cleanupPeerWorkspace(nexus: NexusRecord, peer: PeerRecord): Promise<void>;
}

export class SharedCwdLockStrategy implements WorkspaceStrategy {
  readonly kind = 'shared-cwd-lease' as const;

  constructor(private readonly leases: FileLeaseManager) {}

  async preparePeerWorkspace(nexus: NexusRecord): Promise<string> {
    return nexus.cwd;
  }

  async cleanupPeerWorkspace(nexus: NexusRecord, peer: PeerRecord): Promise<void> {
    this.leases.releaseAllForPeer(nexus.id, peer.peerId);
  }
}

export interface PeerRuntimeHost {
  readonly peerId: string;
  sendPrompt(input: NormalizedPrompt): Promise<void>;
  steerTurn?(input: NormalizedPrompt): Promise<'accepted' | 'unavailable'>;
  cancelTurn(): Promise<void>;
  prepareNativeFork?(): Promise<void>;
  readEvents(): readonly SessionEventLike[];
  readTranscriptSummary(cursor?: number, detail?: 'summary' | 'full'): {
    cursor: number;
    summaryText: string;
    modifiedFiles: string[];
    events?: readonly SessionEventLike[];
  };
  dispose(): Promise<void>;
}

export interface HostBridgePort {
  /** 为新建或分叉节点分配并发布 DSH 原生 Session（对于 dsh-native 直接拉起 ReactLoopAgent）。 */
  createPeerSession(params: {
    nexus: NexusRecord;
    peer: PeerRecord;
    seedEvents?: readonly SessionEventLike[];
    parentSessionId?: string;
    seedLength?: number;
  }): Promise<PeerRuntimeHost>;
  /** 仅获取或按需冷恢复节点对应的宿主代理；若只是读取历史，不强制拉起外部子进程。 */
  ensureLivePeerHost(nexus: NexusRecord, peer: PeerRecord): Promise<PeerRuntimeHost>;
  /** 从持久化存储或内存读取会话事件（冷读不拉子进程）。 */
  readSessionEvents(sessionId: string): Promise<readonly SessionEventLike[]>;
  /** 打开 DSH 前端或后台提问服务，默认从各适配器 sink 传入，亦可供汇总审批操作使用。 */
  resolvePendingApproval?(approvalId: string, outcome: 'allowed-once' | 'rejected'): Promise<boolean>;
  /** 推送给客户端订阅者的轻量事件。 */
  notifyStateChanged?(nexusId: string, reason: string): void;
}

export interface CoordinatorDeps {
  store: AtomicJsonStore;
  leaseManager: FileLeaseManager;
  deadlockDetector: DeadlockDetector;
  messageBus: PeerMessageBus;
  processLedger: ProcessLedger;
  adapters: ReadonlyMap<HarnessId, HarnessAdapter>;
  getConfig: () => PluginRuntimeConfig;
  mcpEndpointBase: () => { url: string; leaseCheckUrl: string };
  log: {
    info(msg: string): void;
    warn(msg: string): void;
    error(msg: string, err?: unknown): void;
  };
}

interface WaiterSubscription {
  targets: Set<string>;
  condition: 'idle' | 'reply' | 'any_change';
  resolve: (result: WaitOutcome) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  repliedBy: Set<string>;
}

export interface WaitOutcome {
  satisfied: boolean;
  timedOut: boolean;
  peers: Array<{ peerId: string; alias: string; status: PeerStatus; lastError?: string }>;
}

interface ActivePendingApproval extends PendingApprovalSummary {
  resolver: (outcome: 'allowed-once' | 'rejected') => void;
}

const MAX_TOPOLOGY_EDGES = 80;

/**
 * 平级网状多 Agent 编排核心（NexusCoordinator）。
 */
export class NexusCoordinator {
  private readonly nexuses = new Map<string, NexusRecord>();
  private readonly tokensByValue = new Map<string, CallerIdentity>();
  private readonly tokenByPeerId = new Map<string, string>();
  private readonly peerToNexus = new Map<string, string>();
  private readonly liveHosts = new Map<string, PeerRuntimeHost>();
  private readonly peerWaiters = new Map<string, WaiterSubscription>();
  private readonly pendingApprovals = new Map<string, ActivePendingApproval>();
  private readonly edges: TopologyEdge[] = [];
  private readonly subscribers = new Set<(nexusId: string, reason: string) => void>();
  private readonly workspaceStrategy: WorkspaceStrategy;
  private hostBridge?: HostBridgePort;
  private leaseRenewTimer?: NodeJS.Timeout;

  constructor(private readonly deps: CoordinatorDeps) {
    this.workspaceStrategy = new SharedCwdLockStrategy(deps.leaseManager);
  }

  attachHostBridge(bridge: HostBridgePort): void {
    this.hostBridge = bridge;
  }

  async initialize(): Promise<void> {
    await this.deps.processLedger.reconcile();
    const loaded = await this.deps.store.loadAllNexuses();
    for (const record of loaded) {
      let dirty = false;
      for (const peer of record.peers) {
        this.peerToNexus.set(peer.peerId, record.id);
        // DSH 进程重启后，上次处于 running/initializing/waiting_approval 的节点恢复为可冷唤醒的 idle。
        if (
          peer.status === 'running'
          || peer.status === 'initializing'
          || peer.status === 'waiting_approval'
        ) {
          peer.status = 'idle';
          peer.updatedAt = Date.now();
          dirty = true;
        }
      }
      this.nexuses.set(record.id, record);
      if (dirty) {
        await this.deps.store.saveNexus(record);
      }
    }

    this.leaseRenewTimer = setInterval(() => {
      for (const nexus of this.nexuses.values()) {
        if (nexus.status !== 'active') continue;
        for (const peer of nexus.peers) {
          if (peer.status === 'running' || peer.status === 'waiting_approval') {
            this.deps.leaseManager.renewAllForPeer(
              nexus.id,
              peer.peerId,
              nexus.config.defaultLeaseTtlSec,
            );
          }
        }
      }
    }, 60_000);
    this.leaseRenewTimer.unref?.();
  }

  subscribe(listener: (nexusId: string, reason: string) => void): () => void {
    this.subscribers.add(listener);
    return () => {
      this.subscribers.delete(listener);
    };
  }

  listNexuses(): NexusRecord[] {
    return [...this.nexuses.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  getNexus(nexusId: string): NexusRecord | undefined {
    return this.nexuses.get(nexusId);
  }

  findPeerBySessionId(sessionId: string): { nexus: NexusRecord; peer: PeerRecord } | undefined {
    const nexusId = this.peerToNexus.get(sessionId);
    if (!nexusId) return undefined;
    const nexus = this.nexuses.get(nexusId);
    if (!nexus) return undefined;
    const peer = nexus.peers.find((p) => p.peerId === sessionId);
    return peer ? { nexus, peer } : undefined;
  }

  resolveCallerByToken(token: string): CallerIdentity | undefined {
    return this.tokensByValue.get(token);
  }

  resolveCallerByPeerId(peerId: string): CallerIdentity | undefined {
    const found = this.findPeerBySessionId(peerId);
    if (!found) return undefined;
    return {
      nexusId: found.nexus.id,
      peerId: found.peer.peerId,
      alias: found.peer.alias,
    };
  }

  mintCallerToken(identity: CallerIdentity): string {
    const existing = this.tokenByPeerId.get(identity.peerId);
    if (existing) {
      this.tokensByValue.delete(existing);
    }
    const token = randomBytes(32).toString('hex');
    this.tokensByValue.set(token, identity);
    this.tokenByPeerId.set(identity.peerId, token);
    return token;
  }

  revokeCallerToken(peerId: string): void {
    const token = this.tokenByPeerId.get(peerId);
    if (!token) return;
    this.tokenByPeerId.delete(peerId);
    this.tokensByValue.delete(token);
  }

  buildLaunchSpec(nexus: NexusRecord, peer: PeerRecord, extraInstructions = ''): HarnessLaunchSpec {
    const token = this.mintCallerToken({
      nexusId: nexus.id,
      peerId: peer.peerId,
      alias: peer.alias,
    });
    const mcpBase = this.deps.mcpEndpointBase();
    const systemInstructions = peer.lifecycle === 'one-shot' && peer.forkMode === 'native'
      ? ''
      : [
          `You are peer "${peer.alias}" (peerId=${peer.peerId}, role=${peer.role}) in dsh-nexus "${nexus.name}".`,
          `Shared workspace cwd: ${nexus.cwd}`,
          'CRITICAL RULES:',
          '1. All built-in subagent / fork / swarm / team / workflow tools are disabled. Always collaborate via dsh-nexus tools (nexus_list_peers, nexus_spawn_peer, nexus_fork_peer, nexus_send, nexus_wait, nexus_read_peer, nexus_board, nexus_control_peer).',
          '2. Before modifying or creating any file in the shared workspace, you MUST acquire a write lease via nexus_board(action="acquire_lock", path="...") and release it when finished.',
          extraInstructions,
        ]
          .filter(Boolean)
          .join('\n');

    return {
      nexusId: nexus.id,
      peerId: peer.peerId,
      alias: peer.alias,
      cwd: nexus.cwd,
      model: peer.model,
      reasoningEffort: peer.reasoningEffort,
      systemInstructions,
      mcpEndpoint: {
        url: mcpBase.url,
        leaseCheckUrl: mcpBase.leaseCheckUrl,
        callerToken: token,
      },
      nativeHandle: peer.nativeHandle,
      isOneShotFork: peer.lifecycle === 'one-shot',
    };
  }

  private async requireAvailableAdapter(harness: HarnessId): Promise<HarnessAdapter> {
    const adapter = this.deps.adapters.get(harness);
    if (!adapter) {
      throw new Error(`未找到 Harness 适配器：${harness}`);
    }
    const availability = await adapter.probeAvailability();
    if (!availability.available) {
      const target = availability.executablePath ? ` (${availability.executablePath})` : '';
      const detail = availability.diagnostics?.error ? `：${availability.diagnostics.error}` : '';
      throw new Error(
        `Harness "${harness}" 不可用：未检测到已安装的本地 CLI${target}${detail}。请先安装对应 CLI 或在插件设置中配置可执行文件路径。`,
      );
    }
    return adapter;
  }

  async createNexus(params: {
    name: string;
    cwd: string;
    initialPeer?: {
      alias: string;
      harness: HarnessId;
      role: string;
      model?: string;
      reasoningEffort?: string;
      prompt?: string;
    };
  }): Promise<{ nexus: NexusRecord; initialPeer?: PeerRecord }> {
    if (params.initialPeer) {
      await this.requireAvailableAdapter(params.initialPeer.harness);
    }
    const runtimeCfg = this.deps.getConfig();
    const now = Date.now();
    const record: NexusRecord = {
      version: 1,
      id: `nexus-${randomUUID().slice(0, 8)}`,
      name: params.name.trim() || 'Nexus Workspace',
      cwd: resolve(params.cwd),
      status: 'active',
      config: {
        maxPeers: runtimeCfg.maxPeers,
        defaultLeaseTtlSec: runtimeCfg.defaultLeaseTtlSec,
        quietWindowMs: runtimeCfg.quietWindowMs,
        maxCollectingMs: runtimeCfg.maxCollectingMs,
        canClosePeersPolicy: runtimeCfg.canClosePeersPolicy,
      },
      peers: [],
      board: {
        tasks: [],
        notes: [],
      },
      createdAt: now,
      updatedAt: now,
    };

    this.nexuses.set(record.id, record);
    await this.deps.store.saveNexus(record);
    this.emitChange(record.id, 'nexus-created');

    if (params.initialPeer) {
      const peer = await this.spawnPeerInternal(record.id, {
        alias: params.initialPeer.alias,
        harness: params.initialPeer.harness,
        role: params.initialPeer.role,
        model: params.initialPeer.model,
        reasoningEffort: params.initialPeer.reasoningEffort,
        prompt: params.initialPeer.prompt,
      });
      return { nexus: record, initialPeer: peer };
    }
    return { nexus: record };
  }

  /** 将一个已存在的孤立会话登记为 Nexus 首节点（或把指定会话作为新 Nexus 注册）。 */
  async ensureSessionBoundToNexus(params: {
    sessionId: string;
    alias: string;
    harness: HarnessId;
    cwd: string;
    role?: string;
    model?: string;
  }): Promise<{ nexus: NexusRecord; peer: PeerRecord }> {
    const existing = this.findPeerBySessionId(params.sessionId);
    if (existing) return existing;

    const runtimeCfg = this.deps.getConfig();
    const now = Date.now();
    const record: NexusRecord = {
      version: 1,
      id: `nexus-${randomUUID().slice(0, 8)}`,
      name: `Nexus · ${params.alias}`,
      cwd: resolve(params.cwd),
      status: 'active',
      config: {
        maxPeers: runtimeCfg.maxPeers,
        defaultLeaseTtlSec: runtimeCfg.defaultLeaseTtlSec,
        quietWindowMs: runtimeCfg.quietWindowMs,
        maxCollectingMs: runtimeCfg.maxCollectingMs,
        canClosePeersPolicy: runtimeCfg.canClosePeersPolicy,
      },
      peers: [],
      board: { tasks: [], notes: [] },
      createdAt: now,
      updatedAt: now,
    };

    const peer: PeerRecord = {
      peerId: params.sessionId,
      alias: params.alias,
      harness: params.harness,
      model: params.model,
      role: params.role ?? 'coordinator-peer',
      lifecycle: 'peer',
      status: 'idle',
      createdAt: now,
      updatedAt: now,
    };
    record.peers.push(peer);
    this.nexuses.set(record.id, record);
    this.peerToNexus.set(peer.peerId, record.id);
    await this.deps.store.saveNexus(record);
    this.emitChange(record.id, 'session-bound');
    return { nexus: record, peer };
  }

  async spawnPeer(
    caller: CallerIdentity | undefined,
    nexusId: string,
    input: {
      alias: string;
      harness: HarnessId;
      role: string;
      model?: string;
      reasoningEffort?: string;
      prompt?: string;
    },
  ): Promise<PeerRecord> {
    const targetNexusId = caller?.nexusId ?? nexusId;
    return this.spawnPeerInternal(targetNexusId, input, caller);
  }

  private async spawnPeerInternal(
    nexusId: string,
    input: {
      alias: string;
      harness: HarnessId;
      role: string;
      model?: string;
      reasoningEffort?: string;
      prompt?: string;
    },
    caller?: CallerIdentity,
  ): Promise<PeerRecord> {
    const nexus = this.requireNexus(nexusId);
    const activeCount = nexus.peers.filter((p) => p.status !== 'closed').length;
    if (activeCount >= nexus.config.maxPeers) {
      throw new Error(`Nexus "${nexus.name}" 活跃节点数已达上限 (${nexus.config.maxPeers})，拒绝继续派生。`);
    }

    const alias = normalizeAlias(input.alias);
    if (nexus.peers.some((p) => p.alias === alias && p.status !== 'closed')) {
      throw new Error(`节点别名 "${alias}" 在当前 Nexus 中已存在。`);
    }

    await this.requireAvailableAdapter(input.harness);

    const now = Date.now();
    const peerId = `peer-${randomUUID().slice(0, 12)}`;
    const peer: PeerRecord = {
      peerId,
      alias,
      harness: input.harness,
      model: input.model,
      reasoningEffort: input.reasoningEffort,
      role: input.role.trim() || 'general-peer',
      lifecycle: 'peer',
      status: 'initializing',
      createdAt: now,
      updatedAt: now,
    };

    nexus.peers.push(peer);
    nexus.updatedAt = now;
    this.peerToNexus.set(peer.peerId, nexus.id);
    await this.deps.store.saveNexus(nexus);

    try {
      await this.workspaceStrategy.preparePeerWorkspace(nexus, peer);
      const bridge = this.requireBridge();
      const host = await bridge.createPeerSession({ nexus, peer });
      this.registerLiveHost(nexus, peer, host);
      peer.status = 'idle';
      peer.updatedAt = Date.now();
      await this.deps.store.saveNexus(nexus);
      this.emitChange(nexus.id, 'peer-spawned');

      if (input.prompt && input.prompt.trim().length > 0) {
        if (caller) {
          this.pushEdge({
            id: `edge-${randomUUID().slice(0, 8)}`,
            kind: 'message',
            fromPeerId: caller.peerId,
            toPeerId: peer.peerId,
            label: 'initial prompt',
            timestamp: Date.now(),
          });
        }
        await host.sendPrompt({
          text: input.prompt,
          sourceKind: caller ? 'relay' : 'user-rpc',
          fromPeerId: caller?.peerId,
          fromAlias: caller?.alias,
        });
      }
      return peer;
    } catch (error) {
      peer.status = 'error';
      peer.lastError = error instanceof Error ? error.message : String(error);
      peer.updatedAt = Date.now();
      await this.deps.store.saveNexus(nexus);
      this.emitChange(nexus.id, 'peer-spawn-failed');
      throw error;
    }
  }

  /**
   * 统一分叉调度（替代各家原生 `subagent_fork`）：
   * - 强制以源会话最后一个已闭合 `turn/end` 为边界（绝不带入当前悬空 tool/call）；
   * - 同 Harness 且支持原生分叉协议时，调用原生 Fork 命中前缀缓存；
   * - 跨 Harness 或不支持原生 Fork 时，自动执行 Snapshot Seed（标注 `cross-harness-seed`）；
   * - 支持 `one-shot`（首轮完结自动回传汇报并归档）与 `peer`（长期平级驻留）双形态。
   */
  async forkPeer(
    caller: CallerIdentity | undefined,
    nexusId: string,
    input: {
      fromPeer?: string;
      alias: string;
      harness?: HarnessId;
      model?: string;
      reasoningEffort?: string;
      role?: string;
      prompt: string;
      lifecycle?: PeerLifecycle;
    },
  ): Promise<{ peer: PeerRecord; forkMode: ForkMode; diagnostic?: string }> {
    const targetNexusId = caller?.nexusId ?? nexusId;
    const nexus = this.requireNexus(targetNexusId);
    const activeCount = nexus.peers.filter((p) => p.status !== 'closed').length;
    if (activeCount >= nexus.config.maxPeers) {
      throw new Error(`Nexus "${nexus.name}" 活跃节点数已达上限 (${nexus.config.maxPeers})，无法继续分叉。`);
    }

    const sourcePeer = input.fromPeer
      ? this.resolvePeerSelector(nexus, input.fromPeer)
      : caller
        ? nexus.peers.find((p) => p.peerId === caller.peerId)
        : undefined;
    if (!sourcePeer) {
      throw new Error(`找不到分叉来源节点：${input.fromPeer ?? caller?.alias ?? 'unknown'}`);
    }

    const alias = normalizeAlias(input.alias);
    if (nexus.peers.some((p) => p.alias === alias && p.status !== 'closed')) {
      throw new Error(`分叉目标别名 "${alias}" 已存在。`);
    }

    const targetHarness = input.harness ?? sourcePeer.harness;
    const targetAdapter = await this.requireAvailableAdapter(targetHarness);

    const lifecycle: PeerLifecycle = input.lifecycle ?? 'peer';
    const bridge = this.requireBridge();
    const liveSourceHost = this.liveHosts.get(sourcePeer.peerId);
    const sourceEvents = liveSourceHost
      ? liveSourceHost.readEvents()
      : await bridge.readSessionEvents(sourcePeer.peerId);
    const closedPrefix = completedTurnPrefix(sourceEvents);

    let forkMode: ForkMode = 'cross-harness-seed';
    let diagnostic: string | undefined;

    const canNativeFork =
      targetHarness === sourcePeer.harness
      && targetAdapter.capabilities.supportsNativeFork
      && (targetHarness === 'dsh-native' || Boolean(sourcePeer.nativeHandle));

    if (canNativeFork) {
      forkMode = 'native';
    } else if (targetHarness !== sourcePeer.harness) {
      diagnostic = `跨 Harness 分叉 (${sourcePeer.harness} -> ${targetHarness})，已降级为 cross-harness-seed 快照播种。`;
    } else if (!targetAdapter.capabilities.supportsNativeFork) {
      diagnostic = `适配器 ${targetHarness} 未支持原生分叉，已降级为 cross-harness-seed 快照播种。`;
    } else {
      diagnostic = `源节点 ${sourcePeer.alias} 尚无原生句柄，已使用 cross-harness-seed 快照播种。`;
    }

    const sameHarness = targetHarness === sourcePeer.harness;
    const now = Date.now();
    const peerId = `peer-${randomUUID().slice(0, 12)}`;
    const peer: PeerRecord = {
      peerId,
      alias,
      harness: targetHarness,
      model: input.model ?? (sameHarness ? sourcePeer.model : undefined),
      reasoningEffort: input.reasoningEffort ?? (sameHarness ? sourcePeer.reasoningEffort : undefined),
      role: input.role?.trim() || (lifecycle === 'one-shot' ? `one-shot fork of ${sourcePeer.alias}` : sourcePeer.role),
      lifecycle,
      status: 'initializing',
      forkedFromPeerId: sourcePeer.peerId,
      forkMode,
      createdAt: now,
      updatedAt: now,
    };

    nexus.peers.push(peer);
    nexus.updatedAt = now;
    this.peerToNexus.set(peer.peerId, nexus.id);
    await this.deps.store.saveNexus(nexus);

    try {
      await this.workspaceStrategy.preparePeerWorkspace(nexus, peer);

      // 若采用同 Harness 原生分叉，先尝试原生协议；若外部 CLI 运行时不支持分叉（如旧版 agy 未广告 fork），显式告警并降级为 cross-harness-seed。
      let host: PeerRuntimeHost;
      try {
        host = await bridge.createPeerSession({
          nexus,
          peer,
          seedEvents: forkMode === 'native' ? closedPrefix : undefined,
          parentSessionId: sourcePeer.peerId,
          seedLength: forkMode === 'native' ? closedPrefix.length : undefined,
        });
        if (forkMode === 'native' && host.prepareNativeFork) {
          try {
            await host.prepareNativeFork();
          } catch (nativeForkErr) {
            await host.dispose().catch(() => {});
            throw nativeForkErr;
          }
        }
      } catch (forkErr) {
        if (forkMode !== 'native') {
          throw forkErr;
        }
        const reason = forkErr instanceof Error ? forkErr.message : String(forkErr);
        this.deps.log.warn(`原生分叉失败 (${peer.alias})，已显式降级为 cross-harness-seed：${reason}`);
        forkMode = 'cross-harness-seed';
        peer.forkMode = 'cross-harness-seed';
        diagnostic = `原生分叉不可用 (${reason})，已降级为 cross-harness-seed 快照播种。`;
        host = await bridge.createPeerSession({
          nexus,
          peer,
          parentSessionId: sourcePeer.peerId,
        });
      }

      this.registerLiveHost(nexus, peer, host);
      this.pushEdge({
        id: `edge-${randomUUID().slice(0, 8)}`,
        kind: 'fork',
        fromPeerId: sourcePeer.peerId,
        toPeerId: peer.peerId,
        label: `${lifecycle} (${forkMode})`,
        timestamp: Date.now(),
      });

      peer.status = 'idle';
      peer.updatedAt = Date.now();
      await this.deps.store.saveNexus(nexus);
      this.emitChange(nexus.id, 'peer-forked');

      const promptText =
        forkMode === 'cross-harness-seed'
          ? `${buildCrossHarnessSeedPrompt(sourceEvents, sourcePeer.alias, peer.role)}\n\n---\n### 分叉任务指令\n${input.prompt}`
          : input.prompt;

      await host.sendPrompt({
        text: promptText,
        sourceKind: caller ? 'relay' : 'user-rpc',
        fromPeerId: caller?.peerId ?? sourcePeer.peerId,
        fromAlias: caller?.alias ?? sourcePeer.alias,
      });

      return { peer, forkMode, ...(diagnostic ? { diagnostic } : {}) };
    } catch (error) {
      peer.status = 'error';
      peer.lastError = error instanceof Error ? error.message : String(error);
      peer.updatedAt = Date.now();
      await this.deps.store.saveNexus(nexus);
      this.emitChange(nexus.id, 'peer-fork-failed');
      throw error;
    }
  }

  async sendMessage(
    caller: CallerIdentity,
    input: {
      to: string | string[];
      message: string;
      mode?: DeliveryMode;
      idempotencyKey?: string;
    },
  ): Promise<DeliveryReceipt> {
    const nexus = this.requireNexus(caller.nexusId);
    const selectors = Array.isArray(input.to) ? input.to : [input.to];
    const resolvedPeers = new Map<string, PeerRecord>();

    for (const sel of selectors) {
      if (sel === '@all') {
        for (const p of nexus.peers) {
          if (p.peerId !== caller.peerId && p.status !== 'closed') {
            resolvedPeers.set(p.peerId, p);
          }
        }
        continue;
      }
      const target = this.resolvePeerSelector(nexus, sel);
      if (target.peerId === caller.peerId) {
        throw new Error('不能向自己发送协作消息。');
      }
      if (target.status === 'closed') {
        throw new Error(`目标节点 "${target.alias}" 已关闭，无法接收消息。`);
      }
      resolvedPeers.set(target.peerId, target);
    }

    if (resolvedPeers.size === 0) {
      throw new Error('没有可接收消息的目标节点。');
    }

    const targets: PeerDeliveryTarget[] = [];
    for (const peer of resolvedPeers.values()) {
      targets.push(await this.buildDeliveryTarget(nexus, peer));
    }

    return this.deps.messageBus.send({
      fromPeerId: caller.peerId,
      fromAlias: caller.alias,
      targets,
      message: input.message,
      mode: input.mode,
      idempotencyKey: input.idempotencyKey,
    });
  }

  /**
   * 挂起等待指定目标节点满足条件；前置执行 Wait-For Graph 判环防死锁。
   */
  async waitForPeers(
    caller: CallerIdentity,
    input: {
      peers: string[];
      condition?: 'idle' | 'reply' | 'any_change';
      timeoutSec?: number;
    },
  ): Promise<WaitOutcome> {
    const nexus = this.requireNexus(caller.nexusId);
    const targetRecords = input.peers.map((sel) => this.resolvePeerSelector(nexus, sel));
    const targetIds = targetRecords.map((p) => p.peerId);
    const condition = input.condition ?? 'idle';
    const timeoutMs = Math.max(1, Math.min(300, input.timeoutSec ?? 300)) * 1000;

    if (targetIds.length === 0) {
      return { satisfied: true, timedOut: false, peers: [] };
    }

    // 已经处于满足状态时直接返回（必须同时确认目标没有滞留在 2s 静默合批窗中的待投递消息）。
    if (
      condition === 'idle'
      && targetRecords.every(
        (p) =>
          (p.status === 'idle' || p.status === 'closed' || p.status === 'error')
          && !this.deps.messageBus.hasPendingForPeer(p.peerId),
      )
    ) {
      return {
        satisfied: true,
        timedOut: false,
        peers: targetRecords.map((p) => ({ peerId: p.peerId, alias: p.alias, status: p.status, lastError: p.lastError })),
      };
    }

    // 判环防死锁：成环直接抛出 DeadlockError。
    this.deps.deadlockDetector.enterWait(caller.peerId, targetIds);
    this.emitChange(nexus.id, 'wait-entered');

    return new Promise<WaitOutcome>((resolveWait, rejectWait) => {
      const timer = setTimeout(() => {
        this.deps.deadlockDetector.leaveWait(caller.peerId);
        this.peerWaiters.delete(caller.peerId);
        this.emitChange(nexus.id, 'wait-timeout');
        resolveWait({
          satisfied: false,
          timedOut: true,
          peers: targetRecords.map((p) => ({
            peerId: p.peerId,
            alias: p.alias,
            status: p.status,
            lastError: p.lastError,
          })),
        });
      }, timeoutMs);
      timer.unref?.();

      this.peerWaiters.set(caller.peerId, {
        targets: new Set(targetIds),
        condition,
        resolve: resolveWait,
        reject: rejectWait,
        timer,
        repliedBy: new Set(),
      });
    });
  }

  async readPeer(
    caller: CallerIdentity | undefined,
    nexusId: string,
    input: {
      peerId: string;
      cursor?: number;
      detail?: 'summary' | 'full';
      maxTokens?: number;
    },
  ): Promise<{
    peerId: string;
    alias: string;
    harness: HarnessId;
    status: PeerStatus;
    cursor: number;
    summaryText: string;
    modifiedFiles: string[];
    events?: readonly SessionEventLike[];
  }> {
    const nexus = this.requireNexus(caller?.nexusId ?? nexusId);
    const peer = this.resolvePeerSelector(nexus, input.peerId);
    const host = this.liveHosts.get(peer.peerId);
    if (host) {
      const data = host.readTranscriptSummary(input.cursor, input.detail ?? 'summary');
      return {
        peerId: peer.peerId,
        alias: peer.alias,
        harness: peer.harness,
        status: peer.status,
        cursor: data.cursor,
        summaryText: clipByTokens(data.summaryText, input.maxTokens ?? 2500),
        modifiedFiles: data.modifiedFiles,
        ...(input.detail === 'full' ? { events: data.events } : {}),
      };
    }

    const events = await this.requireBridge().readSessionEvents(peer.peerId);
    const slice = typeof input.cursor === 'number' ? events.filter((e) => e.seq >= input.cursor!) : events;
    const summaryText = summarizeEventsForPeer(slice);
    return {
      peerId: peer.peerId,
      alias: peer.alias,
      harness: peer.harness,
      status: peer.status,
      cursor: events.length,
      summaryText: clipByTokens(summaryText, input.maxTokens ?? 2500),
      modifiedFiles: extractModifiedFiles(slice),
      ...(input.detail === 'full' ? { events: slice } : {}),
    };
  }

  async boardAction(
    caller: CallerIdentity,
    input: {
      action:
        | 'list'
        | 'create_task'
        | 'claim_task'
        | 'update_task'
        | 'post_note'
        | 'acquire_lock'
        | 'release_lock'
        | 'renew_lock';
      title?: string;
      description?: string;
      taskId?: string;
      status?: TaskStatus;
      topic?: string;
      content?: string;
      path?: string;
      ttlSec?: number;
      reason?: string;
    },
  ): Promise<Record<string, unknown>> {
    const nexus = this.requireNexus(caller.nexusId);
    const now = Date.now();

    switch (input.action) {
      case 'list':
        return {
          tasks: nexus.board.tasks,
          notes: nexus.board.notes,
          leases: this.deps.leaseManager.listLeases(nexus.id),
        };

      case 'create_task': {
        if (!input.title?.trim()) throw new Error('create_task 需要提供 title。');
        const task: BoardTask = {
          id: `task-${randomUUID().slice(0, 8)}`,
          title: input.title.trim(),
          description: input.description?.trim() ?? '',
          status: 'open',
          createdByPeerId: caller.peerId,
          createdAt: now,
          updatedAt: now,
        };
        nexus.board.tasks.push(task);
        nexus.updatedAt = now;
        await this.deps.store.saveNexus(nexus);
        this.emitChange(nexus.id, 'board-task-created');
        return { task };
      }

      case 'claim_task': {
        if (!input.taskId) throw new Error('claim_task 需要提供 taskId。');
        const task = nexus.board.tasks.find((t) => t.id === input.taskId);
        if (!task) throw new Error(`任务不存在：${input.taskId}`);
        if (task.assigneePeerId && task.assigneePeerId !== caller.peerId && task.status === 'claimed') {
          throw new Error(`任务已被 ${task.assigneePeerId} 认领。`);
        }
        task.assigneePeerId = caller.peerId;
        task.status = 'claimed';
        task.updatedAt = now;
        nexus.updatedAt = now;
        await this.deps.store.saveNexus(nexus);
        this.emitChange(nexus.id, 'board-task-claimed');
        return { task };
      }

      case 'update_task': {
        if (!input.taskId || !input.status) throw new Error('update_task 需要提供 taskId 与 status。');
        const task = nexus.board.tasks.find((t) => t.id === input.taskId);
        if (!task) throw new Error(`任务不存在：${input.taskId}`);
        task.status = input.status;
        if (input.description !== undefined) task.description = input.description;
        task.updatedAt = now;
        nexus.updatedAt = now;
        await this.deps.store.saveNexus(nexus);
        this.emitChange(nexus.id, 'board-task-updated');
        return { task };
      }

      case 'post_note': {
        if (!input.topic?.trim() || !input.content?.trim()) {
          throw new Error('post_note 需要提供 topic 与 content。');
        }
        const note: BoardNote = {
          id: `note-${randomUUID().slice(0, 8)}`,
          authorPeerId: caller.peerId,
          topic: input.topic.trim(),
          content: input.content.trim(),
          createdAt: now,
        };
        nexus.board.notes.push(note);
        nexus.updatedAt = now;
        await this.deps.store.saveNexus(nexus);
        this.emitChange(nexus.id, 'board-note-posted');
        return { note };
      }

      case 'acquire_lock': {
        if (!input.path?.trim()) throw new Error('acquire_lock 需要提供 path。');
        const lease = this.deps.leaseManager.acquire({
          nexusId: nexus.id,
          cwd: nexus.cwd,
          peerId: caller.peerId,
          alias: caller.alias,
          path: input.path,
          ttlSec: input.ttlSec ?? nexus.config.defaultLeaseTtlSec,
          reason: input.reason,
        });
        this.emitChange(nexus.id, 'lease-acquired');
        return { lease };
      }

      case 'renew_lock': {
        if (!input.path?.trim()) throw new Error('renew_lock 需要提供 path。');
        const lease = this.deps.leaseManager.renew(
          nexus.id,
          nexus.cwd,
          caller.peerId,
          input.path,
          input.ttlSec ?? nexus.config.defaultLeaseTtlSec,
        );
        this.emitChange(nexus.id, 'lease-renewed');
        return { lease };
      }

      case 'release_lock': {
        if (!input.path?.trim()) throw new Error('release_lock 需要提供 path。');
        const released = this.deps.leaseManager.release(nexus.id, nexus.cwd, caller.peerId, input.path);
        this.emitChange(nexus.id, 'lease-released');
        return { released };
      }
    }
  }

  async controlPeer(
    caller: CallerIdentity | undefined,
    nexusId: string,
    input: {
      peerId: string;
      action: 'cancel' | 'close';
      reason?: string;
    },
  ): Promise<{ peerId: string; status: PeerStatus }> {
    const nexus = this.requireNexus(caller?.nexusId ?? nexusId);
    const peer = this.resolvePeerSelector(nexus, input.peerId);

    if (input.action === 'close' && caller && nexus.config.canClosePeersPolicy === 'human-only') {
      throw new Error('当前 Nexus 策略为 human-only，普通 Peer 无权关闭平级节点，仅人类可操作。');
    }

    const host = this.liveHosts.get(peer.peerId);
    if (input.action === 'cancel') {
      if (host) {
        await host.cancelTurn();
      }
      peer.status = 'idle';
      peer.updatedAt = Date.now();
      await this.deps.store.saveNexus(nexus);
      this.notifyWaiters(nexus, peer.peerId, 'idle');
      this.emitChange(nexus.id, 'peer-cancelled');
      return { peerId: peer.peerId, status: peer.status };
    }

    if (host) {
      await host.cancelTurn().catch((err) => this.deps.log.warn(`关闭前中止节点 ${peer.alias} 失败：${String(err)}`));
      await host.dispose();
      this.liveHosts.delete(peer.peerId);
    }
    await this.workspaceStrategy.cleanupPeerWorkspace(nexus, peer);
    this.deps.deadlockDetector.removePeer(peer.peerId);
    this.revokeCallerToken(peer.peerId);
    peer.status = 'closed';
    peer.updatedAt = Date.now();
    await this.deps.store.saveNexus(nexus);
    this.notifyWaiters(nexus, peer.peerId, 'idle');
    this.emitChange(nexus.id, 'peer-closed');
    return { peerId: peer.peerId, status: peer.status };
  }

  forceReleaseLease(nexusId: string, leaseId: string): boolean {
    const released = this.deps.leaseManager.forceRelease(nexusId, leaseId);
    if (released) {
      this.emitChange(nexusId, 'lease-force-released');
    }
    return released;
  }

  listPendingApprovals(nexusId?: string): PendingApprovalSummary[] {
    const result: PendingApprovalSummary[] = [];
    for (const item of this.pendingApprovals.values()) {
      if (!nexusId || item.nexusId === nexusId) {
        const { resolver: _resolver, ...summary } = item;
        result.push(summary);
      }
    }
    return result.sort((a, b) => a.createdAt - b.createdAt);
  }

  async resolvePendingApproval(
    approvalId: string,
    outcome: 'allowed-once' | 'rejected',
  ): Promise<boolean> {
    const pending = this.pendingApprovals.get(approvalId);
    if (pending) {
      this.pendingApprovals.delete(approvalId);
      pending.resolver(outcome);
      this.emitChange(pending.nexusId, 'approval-resolved');
      return true;
    }
    if (this.hostBridge?.resolvePendingApproval) {
      return this.hostBridge.resolvePendingApproval(approvalId, outcome);
    }
    return false;
  }

  getTopologySnapshot(nexusId: string): TopologySnapshot {
    const nexus = this.requireNexus(nexusId);
    const peerIds = new Set(nexus.peers.map((p) => p.peerId));
    return {
      nexus,
      leases: this.deps.leaseManager.listLeases(nexus.id),
      edges: this.edges.filter((e) => peerIds.has(e.fromPeerId) && peerIds.has(e.toPeerId)),
      waitEdges: this.deps.deadlockDetector
        .snapshotEdges()
        .filter((e) => peerIds.has(e.waiterPeerId) && peerIds.has(e.targetPeerId)),
      pendingApprovals: this.listPendingApprovals(nexus.id),
    };
  }

  getProjectionForSession(sessionId: string): NexusPeerProjection | undefined {
    const found = this.findPeerBySessionId(sessionId);
    if (!found) return undefined;
    const { nexus, peer } = found;
    let pendingApprovalCount = 0;
    for (const item of this.pendingApprovals.values()) {
      if (item.peerId === peer.peerId) pendingApprovalCount += 1;
    }
    return {
      nexusId: nexus.id,
      nexusName: nexus.name,
      alias: peer.alias,
      harness: peer.harness,
      role: peer.role,
      lifecycle: peer.lifecycle,
      ...(peer.forkedFromPeerId ? { forkedFromPeerId: peer.forkedFromPeerId } : {}),
      pendingApprovalCount,
    };
  }

  async probeAllHarnesses(): Promise<HarnessAvailability[]> {
    const results: HarnessAvailability[] = [];
    for (const adapter of this.deps.adapters.values()) {
      results.push(await adapter.probeAvailability());
    }
    return results;
  }

  async listHarnessModels(
    harness: HarnessId,
    options?: { forceRefresh?: boolean },
  ): Promise<HarnessModelCatalog> {
    const adapter = this.deps.adapters.get(harness);
    if (!adapter) {
      throw new Error(`未注册 Harness 适配器：${harness}`);
    }
    if (adapter.getModelCatalog) {
      return adapter.getModelCatalog(options);
    }
    const models = await adapter.listModels(options);
    const defaultModel = models.find((m) => m.isDefault);
    return {
      harness,
      models,
      ...(defaultModel ? { defaultModelId: defaultModel.id } : {}),
      ...(defaultModel?.defaultReasoningEffort
        ? { defaultReasoningEffort: defaultModel.defaultReasoningEffort }
        : {}),
      source: 'live',
    };
  }

  /** 为某节点创建统一事件与策略接收器（接入写锁越界审计、审批追踪、one-shot 自动回传）。 */
  createPeerSink(
    nexus: NexusRecord,
    peer: PeerRecord,
    forwardEvent: (event: NormalizedEvent) => void,
    requestHostApproval: (
      req: ApprovalDecisionRequest,
    ) => Promise<'allowed-once' | 'rejected' | 'unavailable'>,
    requestHostQuestion?: NormalizedEventSink['requestUserQuestion'],
    getAbortSignal?: () => AbortSignal | undefined,
    shouldAutoApprove?: () => boolean,
  ): NormalizedEventSink {
    let lastTurnAnswer = '';
    return {
      emit: (event) => {
        if (event.type === 'native-handle') {
          peer.nativeHandle = event.nativeHandle;
          peer.updatedAt = Date.now();
          void this.deps.store.saveNexus(nexus).catch((err) => {
            this.deps.log.error(`保存节点 ${peer.alias} nativeHandle 失败`, err);
          });
        } else if (event.type === 'model-resolved') {
          peer.model = event.model;
        } else if (event.type === 'turn-started') {
          lastTurnAnswer = '';
          this.updatePeerStatus(nexus, peer, 'running');
        } else if (event.type === 'text-delta') {
          lastTurnAnswer += event.text;
        } else if (event.type === 'file-changed') {
          void this.auditPostFileChanges(nexus, peer, event.paths);
        } else if (event.type === 'turn-completed') {
          const finalText = event.answerText ?? lastTurnAnswer;
          if (event.status === 'error') {
            peer.lastError = event.errorMessage ?? '本轮执行失败';
          } else {
            peer.lastError = undefined;
          }

          if (peer.lifecycle === 'one-shot' && event.status !== 'aborted') {
            void this.finalizeOneShotPeer(nexus, peer, finalText, event.status);
          } else {
            this.updatePeerStatus(nexus, peer, event.status === 'error' ? 'error' : 'idle');
          }
        }
        forwardEvent(event);
      },

      ...(shouldAutoApprove ? { shouldAutoApprove } : {}),

      requestApproval: async (req) => {
        const signal = req.signal ?? getAbortSignal?.();
        if (signal?.aborted) {
          return 'rejected';
        }
        if (shouldAutoApprove?.()) {
          return 'allowed-once';
        }

        const approvalId = `appr-${randomUUID().slice(0, 10)}`;
        this.updatePeerStatus(nexus, peer, 'waiting_approval');
        let resolved = false;
        let finishWait!: (outcome: 'allowed-once' | 'rejected') => void;
        const externalResolve = new Promise<'allowed-once' | 'rejected'>((resolvePromise) => {
          finishWait = resolvePromise;
        });
        const resolveExternal = (outcome: 'allowed-once' | 'rejected'): void => {
          if (resolved) return;
          resolved = true;
          finishWait(outcome);
        };
        const onAbort = () => resolveExternal('rejected');
        signal?.addEventListener('abort', onAbort, { once: true });

        this.pendingApprovals.set(approvalId, {
          id: approvalId,
          nexusId: nexus.id,
          peerId: peer.peerId,
          alias: peer.alias,
          harness: peer.harness,
          toolName: req.toolName,
          callId: req.callId,
          reason: req.reason,
          createdAt: Date.now(),
          resolver: resolveExternal,
        });
        this.emitChange(nexus.id, 'approval-requested');

        try {
          const hostDecision = Promise.resolve()
            .then(() => requestHostApproval(req))
            .then((outcome) => (outcome === 'unavailable' ? externalResolve : outcome))
            .catch((err) => {
              this.deps.log.warn(
                `[dsh-nexus] 宿主审批回调异常，fail-closed 拒绝工具 ${req.toolName}: ${String(err)}`,
              );
              return 'rejected' as const;
            });
          const outcome = await Promise.race([
            hostDecision,
            externalResolve,
          ]);
          return outcome;
        } finally {
          resolved = true;
          signal?.removeEventListener('abort', onAbort);
          this.pendingApprovals.delete(approvalId);
          if (peer.status === 'waiting_approval') {
            this.updatePeerStatus(nexus, peer, 'running');
          }
          this.emitChange(nexus.id, 'approval-settled');
        }
      },

      requestUserQuestion: requestHostQuestion,

      reportSubagentViolation: async (toolName) => {
        peer.violationCount = (peer.violationCount ?? 0) + 1;
        this.deps.log.warn(
          `[dsh-nexus] 节点 ${peer.alias} (${peer.harness}) 尝试调用被禁用的原生工具 "${toolName}" (第 ${peer.violationCount} 次)`,
        );
        if (peer.violationCount >= 3) {
          nexus.board.notes.push({
            id: `note-${randomUUID().slice(0, 8)}`,
            authorPeerId: peer.peerId,
            topic: 'subagent-violation-warning',
            content: `节点 ${peer.alias} 本轮已连续 ${peer.violationCount} 次尝试调用原生子代理工具 (${toolName})，已被系统强硬拦截，请引导其改用 nexus_spawn_peer / nexus_fork_peer。`,
            createdAt: Date.now(),
          });
          await this.deps.store.saveNexus(nexus).catch((err) => {
            this.deps.log.error('写入违规告警笔记失败', err);
          });
          this.emitChange(nexus.id, 'subagent-violation-alert');
        }
      },
    };
  }

  /** Codex / Shell 变更文件后的实时事后审计：若写入他人写锁路径则双端告警并记黑板。 */
  private async auditPostFileChanges(nexus: NexusRecord, peer: PeerRecord, paths: readonly string[]): Promise<void> {
    const conflicts: string[] = [];
    for (const rawPath of paths) {
      const check = this.deps.leaseManager.checkWriteAccess(nexus.id, nexus.cwd, peer.peerId, rawPath, false);
      if (!check.allowed && check.conflict) {
        conflicts.push(`${rawPath} (当前持锁节点: ${check.conflict.ownerAlias})`);
        const holderHost = this.liveHosts.get(check.conflict.ownerPeerId);
        if (holderHost) {
          void holderHost.sendPrompt({
            text: `[dsh-nexus 文件锁冲突告警] 节点 "${peer.alias}" 修改了你当前锁定的路径 "${rawPath}"，请及时核对冲突。`,
            sourceKind: 'system',
          }).catch((err) => this.deps.log.warn(`推送文件锁冲突告警给持锁方失败: ${String(err)}`));
        }
      }
    }

    if (conflicts.length > 0) {
      nexus.board.notes.push({
        id: `note-${randomUUID().slice(0, 8)}`,
        authorPeerId: peer.peerId,
        topic: 'file-lease-conflict',
        content: `节点 ${peer.alias} 越界修改以下已加锁路径：\n- ${conflicts.join('\n- ')}`,
        createdAt: Date.now(),
      });
      await this.deps.store.saveNexus(nexus).catch((err) => {
        this.deps.log.error('保存文件锁冲突审计备注失败', err);
      });
      this.emitChange(nexus.id, 'lease-conflict-detected');
    }
  }

  private async finalizeOneShotPeer(
    nexus: NexusRecord,
    peer: PeerRecord,
    answerText: string,
    status: 'completed' | 'error',
  ): Promise<void> {
    try {
      if (peer.forkedFromPeerId) {
        const sourcePeer = nexus.peers.find((p) => p.peerId === peer.forkedFromPeerId);
        if (sourcePeer && sourcePeer.status !== 'closed') {
          const target = await this.buildDeliveryTarget(nexus, sourcePeer);
          const summary = answerText.trim() || `(one-shot 分叉结束，状态=${status})`;
          await this.deps.messageBus.send({
            fromPeerId: peer.peerId,
            fromAlias: peer.alias,
            targets: [target],
            message: `[one-shot 分叉汇报]\n${summary}`,
            mode: 'queue',
          });
        }
      }
    } catch (error) {
      this.deps.log.error(`one-shot 分叉 ${peer.alias} 自动汇报失败`, error);
    } finally {
      await this.workspaceStrategy.cleanupPeerWorkspace(nexus, peer);
      this.deps.deadlockDetector.removePeer(peer.peerId);
      this.revokeCallerToken(peer.peerId);
      const host = this.liveHosts.get(peer.peerId);
      if (host) {
        await host.dispose().catch((err) => this.deps.log.warn(`释放 one-shot host 失败：${String(err)}`));
        this.liveHosts.delete(peer.peerId);
      }
      this.updatePeerStatus(nexus, peer, 'closed');
    }
  }

  private async buildDeliveryTarget(nexus: NexusRecord, peer: PeerRecord): Promise<PeerDeliveryTarget> {
    const host = await this.requireBridge().ensureLivePeerHost(nexus, peer);
    this.registerLiveHost(nexus, peer, host);
    const adapter = this.deps.adapters.get(peer.harness);
    return {
      peerId: peer.peerId,
      alias: peer.alias,
      status: peer.status,
      supportsSteerInTurn: Boolean(adapter?.capabilities.supportsSteerInTurn && host.steerTurn),
      deliver: async (prompt, mode) => {
        if (mode === 'interrupt') {
          await host.cancelTurn();
          await host.sendPrompt(prompt);
          return 'queued';
        }
        if (mode === 'steer' && host.steerTurn) {
          const res = await host.steerTurn(prompt);
          if (res === 'accepted') return 'steered';
        }
        await host.sendPrompt(prompt);
        return 'queued';
      },
    };
  }

  unregisterLiveHost(peerId: string): void {
    this.liveHosts.delete(peerId);
  }

  registerLiveHost(nexus: NexusRecord, peer: PeerRecord, host: PeerRuntimeHost): void {
    this.liveHosts.set(peer.peerId, host);
    this.deps.messageBus.registerTarget(peer.peerId, () => {
      const current = this.findPeerBySessionId(peer.peerId);
      if (!current || current.peer.status === 'closed') return undefined;
      const adapter = this.deps.adapters.get(current.peer.harness);
      return {
        peerId: current.peer.peerId,
        alias: current.peer.alias,
        status: current.peer.status,
        supportsSteerInTurn: Boolean(adapter?.capabilities.supportsSteerInTurn && host.steerTurn),
        deliver: async (prompt, mode) => {
          if (mode === 'interrupt') {
            await host.cancelTurn();
            await host.sendPrompt(prompt);
            return 'queued';
          }
          if (mode === 'steer' && host.steerTurn) {
            const res = await host.steerTurn(prompt);
            if (res === 'accepted') return 'steered';
          }
          await host.sendPrompt(prompt);
          return 'queued';
        },
      };
    });
    void nexus;
  }

  onMessageDelivered(fromPeerId: string, toPeerId: string, _msgId: string, preview: string): void {
    const found = this.findPeerBySessionId(toPeerId);
    if (!found) return;
    this.pushEdge({
      id: `edge-${randomUUID().slice(0, 8)}`,
      kind: 'message',
      fromPeerId,
      toPeerId,
      label: preview,
      timestamp: Date.now(),
    });
    this.notifyWaiters(found.nexus, fromPeerId, 'reply', toPeerId);
    this.emitChange(found.nexus.id, 'message-delivered');
  }

  /**
   * 接收宿主原生 `dsh-native` Agent 的状态变更事件（`agent/status`），
   * 同步更新协调器中的 `PeerRecord.status`、唤醒 `nexus_wait(idle)` 并在 `one-shot` 首轮结束时自动回传与关闭。
   */
  reportNativePeerStatus(peerId: string, status: 'idle' | 'running'): void {
    const found = this.findPeerBySessionId(peerId);
    if (!found) return;
    const { nexus, peer } = found;
    if (peer.harness !== 'dsh-native' || peer.status === 'closed') {
      return;
    }
    const prevStatus = peer.status;
    if (prevStatus === 'running' && status === 'idle' && peer.lifecycle === 'one-shot') {
      const summary = this.liveHosts.get(peerId)?.readTranscriptSummary(0, 'summary').summaryText ?? '';
      const answerText = summary === '（暂无助手输出）' ? '' : summary;
      void this.finalizeOneShotPeer(nexus, peer, answerText, 'completed');
      return;
    }
    this.updatePeerStatus(nexus, peer, status);
  }

  private updatePeerStatus(nexus: NexusRecord, peer: PeerRecord, nextStatus: PeerStatus): void {
    if (peer.status === nextStatus) return;
    peer.status = nextStatus;
    peer.updatedAt = Date.now();
    if (nextStatus === 'closed' || nextStatus === 'error') {
      this.deps.leaseManager.releaseAllForPeer(nexus.id, peer.peerId);
    }
    void this.deps.store.saveNexus(nexus).catch((err) => {
      this.deps.log.error(`更新节点 ${peer.alias} 状态失败`, err);
    });
    this.notifyWaiters(nexus, peer.peerId, nextStatus === 'idle' ? 'idle' : 'any_change');
    this.emitChange(nexus.id, 'peer-status-changed');
  }

  private notifyWaiters(
    nexus: NexusRecord,
    changedPeerId: string,
    kind: 'idle' | 'reply' | 'any_change',
    replyRecipientPeerId?: string,
  ): void {
    for (const [waiterId, sub] of this.peerWaiters) {
      if (!sub.targets.has(changedPeerId)) continue;
      if (sub.condition === 'reply' && kind === 'reply' && replyRecipientPeerId === waiterId) {
        sub.repliedBy.add(changedPeerId);
      }
      const targetPeers = [...sub.targets]
        .map((id) => nexus.peers.find((p) => p.peerId === id))
        .filter((p): p is PeerRecord => Boolean(p));

      const satisfied =
        sub.condition === 'any_change'
        || (sub.condition === 'reply' && [...sub.targets].every((id) => sub.repliedBy.has(id)))
        || (sub.condition === 'idle'
          && targetPeers.every((p) => p.status === 'idle' || p.status === 'closed' || p.status === 'error'));

      if (satisfied) {
        clearTimeout(sub.timer);
        this.peerWaiters.delete(waiterId);
        this.deps.deadlockDetector.leaveWait(waiterId);
        sub.resolve({
          satisfied: true,
          timedOut: false,
          peers: targetPeers.map((p) => ({
            peerId: p.peerId,
            alias: p.alias,
            status: p.status,
            lastError: p.lastError,
          })),
        });
      }
    }
  }

  private resolvePeerSelector(nexus: NexusRecord, selector: string): PeerRecord {
    const byId = nexus.peers.find((p) => p.peerId === selector);
    if (byId) return byId;
    const byAlias = nexus.peers.find((p) => p.alias === selector && p.status !== 'closed')
      ?? nexus.peers.find((p) => p.alias === selector);
    if (byAlias) return byAlias;
    throw new Error(`Nexus "${nexus.name}" 中不存在节点：${selector}`);
  }

  private requireNexus(nexusId: string): NexusRecord {
    const record = this.nexuses.get(nexusId);
    if (!record) {
      throw new Error(`Nexus 不存在：${nexusId}`);
    }
    return record;
  }

  private requireBridge(): HostBridgePort {
    if (!this.hostBridge) {
      throw new Error('NexusCoordinator 尚未挂载 HostBridgePort。');
    }
    return this.hostBridge;
  }

  private pushEdge(edge: TopologyEdge): void {
    this.edges.push(edge);
    if (this.edges.length > MAX_TOPOLOGY_EDGES) {
      this.edges.splice(0, this.edges.length - MAX_TOPOLOGY_EDGES);
    }
  }

  private emitChange(nexusId: string, reason: string): void {
    for (const listener of this.subscribers) {
      try {
        listener(nexusId, reason);
      } catch (error) {
        this.deps.log.error(`通知 Nexus 订阅者失败 (${reason})`, error);
      }
    }
    this.hostBridge?.notifyStateChanged?.(nexusId, reason);
  }

  async dispose(): Promise<void> {
    if (this.leaseRenewTimer) {
      clearInterval(this.leaseRenewTimer);
      this.leaseRenewTimer = undefined;
    }
    for (const [waiterId, sub] of this.peerWaiters) {
      clearTimeout(sub.timer);
      this.deps.deadlockDetector.leaveWait(waiterId);
      sub.reject(new Error('dsh-nexus 正在卸载，等待已中止。'));
    }
    this.peerWaiters.clear();
    for (const approval of this.pendingApprovals.values()) {
      approval.resolver('rejected');
    }
    this.pendingApprovals.clear();
    this.deps.messageBus.dispose();
    await Promise.allSettled([...this.liveHosts.values()].map((h) => h.dispose()));
    this.liveHosts.clear();
    await this.deps.processLedger.terminateAll();
  }
}

function normalizeAlias(raw: string): string {
  const cleaned = raw.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!cleaned) {
    throw new Error(`节点别名不合法：${raw}`);
  }
  return cleaned.slice(0, 32);
}

function summarizeEventsForPeer(events: readonly SessionEventLike[]): string {
  const assistantOutputs: string[] = [];
  const errors: string[] = [];
  for (const event of events) {
    if (event.type === 'assistant/message' && event.data) {
      const msg = (event.data.message as Record<string, unknown> | undefined) ?? event.data;
      if (Array.isArray(msg.content)) {
        const text = msg.content
          .filter((b): b is { type: string; text: string } => Boolean(b && typeof b === 'object' && (b as Record<string, unknown>).type === 'text'))
          .map((b) => b.text)
          .join('\n')
          .trim();
        if (text) assistantOutputs.push(text);
      }
    } else if (event.type === 'turn/end' && event.data) {
      const reason = event.data.reason as Record<string, unknown> | undefined;
      if (reason?.kind === 'error' && reason.error && typeof reason.error === 'object') {
        const msg = (reason.error as Record<string, unknown>).message;
        if (typeof msg === 'string') errors.push(msg);
      }
    }
  }
  const latest = assistantOutputs.slice(-3).join('\n\n---\n\n');
  if (errors.length > 0) {
    return `${latest}\n\n[最近错误]\n${errors.slice(-2).join('\n')}`.trim();
  }
  return latest || '（暂无助手输出）';
}

function extractModifiedFiles(events: readonly SessionEventLike[]): string[] {
  const files = new Set<string>();
  for (const event of events) {
    if (event.type === 'tool/call' && event.data && typeof event.data.arguments === 'string') {
      try {
        const parsed = JSON.parse(event.data.arguments) as Record<string, unknown>;
        for (const key of ['path', 'filePath', 'file_path', 'TargetFile', 'AbsolutePath']) {
          if (typeof parsed[key] === 'string') {
            files.add(parsed[key]);
          }
        }
      } catch (err) {
        console.warn('[dsh-nexus] extractModifiedFiles 解析 tool/call arguments 失败:', err);
      }
    }
  }
  return [...files];
}

function clipByTokens(text: string, maxTokens: number): string {
  const maxChars = Math.max(200, maxTokens * 3);
  if (text.length <= maxChars) return text;
  return `...(前置内容已摘要截断)\n${text.slice(text.length - maxChars)}`;
}

export { DeadlockError, normalizeWorkspacePath };
