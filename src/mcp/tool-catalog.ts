import { z } from 'zod';
import { DeadlockError, LeaseConflictError, type NexusCoordinator } from '../core/index.js';
import type { CallerIdentity, DeliveryMode, HarnessId, PeerLifecycle, TaskStatus } from '../protocol/types.js';

export interface NexusToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  execute(caller: CallerIdentity, rawArgs: Record<string, unknown>): Promise<Record<string, unknown>>;
}

export function toLosslessJsonRecord(value: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
}

const HARNESS_SCHEMA = z.enum(['dsh-native', 'codex', 'agy-acp', 'claude-code']);
const LIFECYCLE_SCHEMA = z.enum(['peer', 'one-shot']);
const DELIVERY_MODE_SCHEMA = z.enum(['queue', 'steer', 'interrupt']);
const TASK_STATUS_SCHEMA = z.enum(['open', 'claimed', 'in_review', 'done', 'blocked']);

/**
 * 构建传输无关的 8 个 `nexus_*` 统一调度工具目录：
 * - `dsh-native` 通过进程内 `ctx.tools` 直注，直接绑定调用 Agent 的 `CallerIdentity`；
 * - 外部 Harness 通过 Caller-Scoped Loopback MCP 网关鉴权后调用同一套实现。
 */
export function buildNexusToolCatalog(coordinator: NexusCoordinator): NexusToolSpec[] {
  const specs: NexusToolSpec[] = [
    {
      name: 'nexus_list_peers',
      description: '列出当前 Nexus 协同网中的所有平级节点、运行状态、分叉血缘及持有的文件写锁。',
      inputSchema: {
        type: 'object',
        properties: {
          includeClosed: { type: 'boolean', description: '是否包含已归档关闭的节点，默认 false。' },
        },
      },
      execute: async (caller, rawArgs) => {
        const parsed = z.object({ includeClosed: z.boolean().optional() }).parse(rawArgs);
        const snapshot = coordinator.getTopologySnapshot(caller.nexusId);
        const peers = snapshot.nexus.peers
          .filter((p) => (parsed.includeClosed ? true : p.status !== 'closed'))
          .map((p) => ({
            peerId: p.peerId,
            alias: p.alias,
            harness: p.harness,
            ...(p.model !== undefined ? { model: p.model } : {}),
            role: p.role,
            lifecycle: p.lifecycle,
            ...(p.forkedFromPeerId !== undefined ? { forkedFromPeerId: p.forkedFromPeerId } : {}),
            status: p.status,
            ...(p.activeTaskSummary !== undefined ? { activeTaskSummary: p.activeTaskSummary } : {}),
            heldLocks: snapshot.leases
              .filter((l) => l.ownerPeerId === p.peerId)
              .map((l) => l.normalizedPath),
          }));
        return { nexusId: caller.nexusId, selfPeerId: caller.peerId, peers };
      },
    },

    {
      name: 'nexus_spawn_peer',
      description: '从零上下文创建一个新的平级节点（可选 dsh-native / codex / agy-acp / claude-code）并投递首条指令。',
      inputSchema: {
        type: 'object',
        required: ['alias', 'harness', 'role', 'prompt'],
        properties: {
          alias: { type: 'string', description: '节点唯一短名，例如 be-codex / fe-claude / rev-dsh。' },
          harness: { type: 'string', enum: ['dsh-native', 'codex', 'agy-acp', 'claude-code'] },
          model: { type: 'string', description: '可选模型 ID。' },
          reasoningEffort: { type: 'string', description: '可选思考强度。' },
          role: { type: 'string', description: '节点职责描述。' },
          prompt: { type: 'string', description: '首条引导任务指令。' },
        },
      },
      execute: async (caller, rawArgs) => {
        const parsed = z
          .object({
            alias: z.string().min(1),
            harness: HARNESS_SCHEMA,
            model: z.string().optional(),
            reasoningEffort: z.string().optional(),
            role: z.string().min(1),
            prompt: z.string().min(1),
          })
          .parse(rawArgs);
        const peer = await coordinator.spawnPeer(caller, caller.nexusId, {
          alias: parsed.alias,
          harness: parsed.harness as HarnessId,
          model: parsed.model,
          reasoningEffort: parsed.reasoningEffort,
          role: parsed.role,
          prompt: parsed.prompt,
        });
        return {
          peerId: peer.peerId,
          alias: peer.alias,
          harness: peer.harness,
          status: peer.status,
        };
      },
    },

    {
      name: 'nexus_fork_peer',
      description:
        '统一上下文分叉工具（替代原生 subagent_fork）。从源节点最后一个已闭合 turn/end 分叉：同 Harness 走原生分叉协议命中前缀缓存，跨 Harness 自动降级为快照播种；支持 one-shot（首轮结束自动汇报并归档）与 peer（持久平级协作）双形态。',
      inputSchema: {
        type: 'object',
        required: ['alias', 'prompt'],
        properties: {
          fromPeer: { type: 'string', description: '来源节点 alias 或 peerId；省略则默认当前调用方自身。' },
          alias: { type: 'string', description: '分叉目标节点唯一短名。' },
          harness: { type: 'string', enum: ['dsh-native', 'codex', 'agy-acp', 'claude-code'] },
          model: { type: 'string' },
          reasoningEffort: { type: 'string', description: '可选思考强度。' },
          role: { type: 'string' },
          prompt: { type: 'string', description: '分叉后执行的首轮任务指令。' },
          lifecycle: {
            type: 'string',
            enum: ['one-shot', 'peer'],
            description: 'one-shot 仅执行一轮调研/验证并自动汇报后归档；peer 长期驻留平级协作。',
          },
        },
      },
      execute: async (caller, rawArgs) => {
        const parsed = z
          .object({
            fromPeer: z.string().optional(),
            alias: z.string().min(1),
            harness: HARNESS_SCHEMA.optional(),
            model: z.string().optional(),
            reasoningEffort: z.string().optional(),
            role: z.string().optional(),
            prompt: z.string().min(1),
            lifecycle: LIFECYCLE_SCHEMA.optional(),
          })
          .parse(rawArgs);
        const res = await coordinator.forkPeer(caller, caller.nexusId, {
          fromPeer: parsed.fromPeer,
          alias: parsed.alias,
          harness: parsed.harness as HarnessId | undefined,
          model: parsed.model,
          reasoningEffort: parsed.reasoningEffort,
          role: parsed.role,
          prompt: parsed.prompt,
          lifecycle: (parsed.lifecycle ?? 'peer') as PeerLifecycle,
        });
        return {
          peerId: res.peer.peerId,
          alias: res.peer.alias,
          harness: res.peer.harness,
          lifecycle: res.peer.lifecycle,
          forkMode: res.forkMode,
          ...(res.diagnostic ? { diagnostic: res.diagnostic } : {}),
        };
      },
    },

    {
      name: 'nexus_send',
      description: '向指定平级节点（或节点数组 / "@all" 组播）发送消息，经 2s 静默窗合批或 steer 实时纠偏。',
      inputSchema: {
        type: 'object',
        required: ['to', 'message'],
        properties: {
          to: {
            oneOf: [
              { type: 'string' },
              { type: 'array', items: { type: 'string' } },
            ],
            description: '目标节点 alias、peerId、数组或 "@all"。',
          },
          message: { type: 'string', description: '发送的正文内容。' },
          mode: { type: 'string', enum: ['queue', 'steer', 'interrupt'] },
          idempotencyKey: { type: 'string', description: '可选幂等键，防止重复投递。' },
        },
      },
      execute: async (caller, rawArgs) => {
        const parsed = z
          .object({
            to: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]),
            message: z.string().min(1),
            mode: DELIVERY_MODE_SCHEMA.optional(),
            idempotencyKey: z.string().optional(),
          })
          .parse(rawArgs);
        const receipt = await coordinator.sendMessage(caller, {
          to: parsed.to,
          message: parsed.message,
          mode: parsed.mode as DeliveryMode | undefined,
          idempotencyKey: parsed.idempotencyKey,
        });
        return receipt as unknown as Record<string, unknown>;
      },
    },

    {
      name: 'nexus_wait',
      description: '挂起等待目标节点完成当前轮次或回复（上限 300s）。内置 Wait-For 死锁判环，成环立即返回 DEADLOCK_DETECTED。',
      inputSchema: {
        type: 'object',
        required: ['peers'],
        properties: {
          peers: { type: 'array', items: { type: 'string' }, minItems: 1 },
          condition: { type: 'string', enum: ['idle', 'reply', 'any_change'] },
          timeoutSec: { type: 'number', minimum: 1, maximum: 300 },
        },
      },
      execute: async (caller, rawArgs) => {
        const parsed = z
          .object({
            peers: z.array(z.string().min(1)).min(1),
            condition: z.enum(['idle', 'reply', 'any_change']).optional(),
            timeoutSec: z.number().min(1).max(300).optional(),
          })
          .parse(rawArgs);
        try {
          const outcome = await coordinator.waitForPeers(caller, parsed);
          return outcome as unknown as Record<string, unknown>;
        } catch (error) {
          if (error instanceof DeadlockError) {
            return {
              error: error.code,
              cycle: error.cycle,
              message: error.message,
            };
          }
          throw error;
        }
      },
    },

    {
      name: 'nexus_read_peer',
      description: '增量拉取目标节点的最新进展、修改文件列表或完整记录（默认 summary 模式节省上下文）。',
      inputSchema: {
        type: 'object',
        required: ['peerId'],
        properties: {
          peerId: { type: 'string', description: '目标节点 alias 或 peerId。' },
          cursor: { type: 'number', description: '上次读取返回的游标 seq。' },
          detail: { type: 'string', enum: ['summary', 'full'] },
          maxTokens: { type: 'number' },
        },
      },
      execute: async (caller, rawArgs) => {
        const parsed = z
          .object({
            peerId: z.string().min(1),
            cursor: z.number().int().min(0).optional(),
            detail: z.enum(['summary', 'full']).optional(),
            maxTokens: z.number().int().min(100).max(20000).optional(),
          })
          .parse(rawArgs);
        return (await coordinator.readPeer(caller, caller.nexusId, parsed)) as unknown as Record<string, unknown>;
      },
    },

    {
      name: 'nexus_board',
      description:
        '操作共享黑板与共享目录文件写锁：支持 list / create_task / claim_task / update_task / post_note / acquire_lock / release_lock / renew_lock。',
      inputSchema: {
        type: 'object',
        required: ['action'],
        properties: {
          action: {
            type: 'string',
            enum: [
              'list',
              'create_task',
              'claim_task',
              'update_task',
              'post_note',
              'acquire_lock',
              'release_lock',
              'renew_lock',
            ],
          },
          title: { type: 'string' },
          description: { type: 'string' },
          taskId: { type: 'string' },
          status: { type: 'string', enum: ['open', 'claimed', 'in_review', 'done', 'blocked'] },
          topic: { type: 'string' },
          content: { type: 'string' },
          path: { type: 'string', description: '相对工作区路径（目录请以 / 结尾）。' },
          ttlSec: { type: 'number' },
          reason: { type: 'string' },
        },
      },
      execute: async (caller, rawArgs) => {
        const parsed = z
          .object({
            action: z.enum([
              'list',
              'create_task',
              'claim_task',
              'update_task',
              'post_note',
              'acquire_lock',
              'release_lock',
              'renew_lock',
            ]),
            title: z.string().optional(),
            description: z.string().optional(),
            taskId: z.string().optional(),
            status: TASK_STATUS_SCHEMA.optional(),
            topic: z.string().optional(),
            content: z.string().optional(),
            path: z.string().optional(),
            ttlSec: z.number().optional(),
            reason: z.string().optional(),
          })
          .parse(rawArgs);

        try {
          return await coordinator.boardAction(caller, {
            ...parsed,
            status: parsed.status as TaskStatus | undefined,
          });
        } catch (error) {
          if (error instanceof LeaseConflictError) {
            return {
              error: error.code,
              conflict: error.conflictLease,
              message: error.message,
            };
          }
          throw error;
        }
      },
    },

    {
      name: 'nexus_control_peer',
      description: '中止某个节点当前正在执行的轮次，或在策略允许时关闭归档节点。',
      inputSchema: {
        type: 'object',
        required: ['peerId', 'action'],
        properties: {
          peerId: { type: 'string' },
          action: { type: 'string', enum: ['cancel', 'close'] },
          reason: { type: 'string' },
        },
      },
      execute: async (caller, rawArgs) => {
        const parsed = z
          .object({
            peerId: z.string().min(1),
            action: z.enum(['cancel', 'close']),
            reason: z.string().optional(),
          })
          .parse(rawArgs);
        return (await coordinator.controlPeer(caller, caller.nexusId, parsed)) as unknown as Record<string, unknown>;
      },
    },
  ];
  return specs.map((spec) => ({
    ...spec,
    execute: async (caller, rawArgs) => toLosslessJsonRecord(await spec.execute(caller, rawArgs)),
  }));
}
