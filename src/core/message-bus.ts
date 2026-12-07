import { randomUUID } from 'node:crypto';
import { encodeNexusBatch, type NexusEnvelopeInput } from '../protocol/envelope.js';
import type { DeliveryMode, DeliveryReceipt, NormalizedPrompt, PeerStatus } from '../protocol/types.js';

export interface PeerDeliveryTarget {
  peerId: string;
  alias: string;
  status: PeerStatus;
  supportsSteerInTurn: boolean;
  deliver(prompt: NormalizedPrompt, mode: DeliveryMode): Promise<'queued' | 'steered'>;
}

interface PendingBucketItem extends NexusEnvelopeInput {
  mode: DeliveryMode;
  enqueuedAt: number;
}

interface CoalesceBucket {
  items: PendingBucketItem[];
  firstEnqueuedAt: number;
  quietTimer?: NodeJS.Timeout;
  maxTimer?: NodeJS.Timeout;
  flushing: boolean;
}

export interface MessageBusOptions {
  quietWindowMs: number;
  maxCollectingMs: number;
  onDelivered?: (fromPeerId: string, toPeerId: string, msgId: string, preview: string) => void;
  onError?: (peerId: string, error: unknown) => void;
}

const IDEMPOTENCY_TTL_MS = 10 * 60_000;
const IDEMPOTENCY_MAX_ENTRIES = 2000;

/**
 * 纯内存 Peer 消息总线：
 * - 支持 `QUIET_MS`（默认 2s）静默窗合批，以及 `MAX_COLLECTING_MS`（默认 10s）硬上限；
 * - 支持内存 `idempotencyKey` 去重；
 * - 支持 `queue` / `steer` / `interrupt` 三种投递语义；
 * - 所有合批消息使用 `<nexus-message ... length="N"/>` 长度定界防注入信封封装。
 */
export class PeerMessageBus {
  private readonly buckets = new Map<string, CoalesceBucket>();
  private readonly idempotencyCache = new Map<string, { messageId: string; timestamp: number }>();
  private readonly targetResolvers = new Map<string, () => PeerDeliveryTarget | undefined>();
  private disposed = false;

  constructor(private readonly options: MessageBusOptions) {}

  updateTiming(quietWindowMs: number, maxCollectingMs: number): void {
    this.options.quietWindowMs = quietWindowMs;
    this.options.maxCollectingMs = maxCollectingMs;
  }

  registerTarget(peerId: string, resolver: () => PeerDeliveryTarget | undefined): () => void {
    this.targetResolvers.set(peerId, resolver);
    return () => {
      if (this.targetResolvers.get(peerId) === resolver) {
        this.targetResolvers.delete(peerId);
      }
      this.clearBucket(peerId);
    };
  }

  async send(params: {
    fromPeerId: string;
    fromAlias: string;
    targets: PeerDeliveryTarget[];
    message: string;
    mode?: DeliveryMode;
    idempotencyKey?: string;
  }): Promise<DeliveryReceipt> {
    if (this.disposed) {
      throw new Error('PeerMessageBus 已关闭，无法投递消息。');
    }
    const mode: DeliveryMode = params.mode ?? 'queue';
    if (params.idempotencyKey) {
      this.pruneIdempotency();
      const hit = this.idempotencyCache.get(`${params.fromPeerId}:${params.idempotencyKey}`);
      if (hit) {
        return {
          messageId: hit.messageId,
          targets: params.targets.map((t) => ({
            peerId: t.peerId,
            alias: t.alias,
            disposition: 'deduplicated',
          })),
          guidance: '检测到重复 idempotencyKey，已幂等去重返回原消息回执。',
        };
      }
    }

    const messageId = `msg-${randomUUID().slice(0, 12)}`;
    if (params.idempotencyKey) {
      this.idempotencyCache.set(`${params.fromPeerId}:${params.idempotencyKey}`, {
        messageId,
        timestamp: Date.now(),
      });
    }

    const dispositions: DeliveryReceipt['targets'] = [];

    for (const target of params.targets) {
      const envelopeInput: NexusEnvelopeInput = {
        fromAlias: params.fromAlias,
        fromPeerId: params.fromPeerId,
        msgId: messageId,
        body: params.message,
      };

      // 紧急打断或目标空闲且选 steer 时绕过静默窗，立即投递。
      if (mode === 'interrupt') {
        await this.flushTargetNow(target, [
          { ...envelopeInput, mode, enqueuedAt: Date.now() },
        ]);
        dispositions.push({ peerId: target.peerId, alias: target.alias, disposition: 'queued' });
        continue;
      }

      if (mode === 'steer' && target.status === 'running' && target.supportsSteerInTurn) {
        const prompt: NormalizedPrompt = {
          text: encodeNexusBatch([envelopeInput]),
          sourceKind: 'relay',
          fromPeerId: params.fromPeerId,
          fromAlias: params.fromAlias,
          messageId,
        };
        const result = await target.deliver(prompt, 'steer');
        this.options.onDelivered?.(
          params.fromPeerId,
          target.peerId,
          messageId,
          params.message.slice(0, 120),
        );
        dispositions.push({ peerId: target.peerId, alias: target.alias, disposition: result });
        continue;
      }

      // 空闲且目前无合批积压，且未强制静默缓冲时：仍走 2s 静默窗（若短时连发多条则合批），
      // 若配置 quietWindowMs <= 0 则立即投递。
      if (this.options.quietWindowMs <= 0) {
        await this.flushTargetNow(target, [
          { ...envelopeInput, mode, enqueuedAt: Date.now() },
        ]);
        dispositions.push({ peerId: target.peerId, alias: target.alias, disposition: 'queued' });
        continue;
      }

      this.enqueueCoalesced(target.peerId, {
        ...envelopeInput,
        mode,
        enqueuedAt: Date.now(),
      });
      dispositions.push({
        peerId: target.peerId,
        alias: target.alias,
        disposition: 'coalescing',
      });
    }

    const hasCoalescing = dispositions.some((d) => d.disposition === 'coalescing');
    return {
      messageId,
      targets: dispositions,
      guidance: hasCoalescing
        ? `消息已进入 ${this.options.quietWindowMs}ms 静默合批窗口（上限 ${this.options.maxCollectingMs}ms），发送后如需等待对方响应可调用 nexus_wait。`
        : '消息已直接投递至目标节点。',
    };
  }

  /** 判断目标节点是否尚有处于静默窗合批缓冲中的待投递消息。 */
  hasPendingForPeer(peerId: string): boolean {
    const bucket = this.buckets.get(peerId);
    return Boolean(bucket && bucket.items.length > 0);
  }

  /** 立即冲刷某目标节点的合批队列（测试或显式关闭前可用）。 */
  async flushPeer(peerId: string): Promise<void> {
    const bucket = this.buckets.get(peerId);
    if (!bucket || bucket.items.length === 0) return;
    await this.flushBucket(peerId);
  }

  dispose(): void {
    this.disposed = true;
    for (const peerId of [...this.buckets.keys()]) {
      this.clearBucket(peerId);
    }
    this.targetResolvers.clear();
    this.idempotencyCache.clear();
  }

  private enqueueCoalesced(peerId: string, item: PendingBucketItem): void {
    let bucket = this.buckets.get(peerId);
    const now = Date.now();
    if (!bucket) {
      bucket = {
        items: [],
        firstEnqueuedAt: now,
        flushing: false,
      };
      this.buckets.set(peerId, bucket);
    }
    bucket.items.push(item);

    if (bucket.quietTimer) {
      clearTimeout(bucket.quietTimer);
    }
    bucket.quietTimer = setTimeout(() => {
      void this.flushBucket(peerId);
    }, this.options.quietWindowMs);
    bucket.quietTimer.unref?.();

    if (!bucket.maxTimer) {
      const elapsed = now - bucket.firstEnqueuedAt;
      const remainingMax = Math.max(0, this.options.maxCollectingMs - elapsed);
      bucket.maxTimer = setTimeout(() => {
        void this.flushBucket(peerId);
      }, remainingMax);
      bucket.maxTimer.unref?.();
    }
  }

  private async flushBucket(peerId: string): Promise<void> {
    const bucket = this.buckets.get(peerId);
    if (!bucket || bucket.flushing || bucket.items.length === 0) return;
    bucket.flushing = true;
    if (bucket.quietTimer) {
      clearTimeout(bucket.quietTimer);
      bucket.quietTimer = undefined;
    }
    if (bucket.maxTimer) {
      clearTimeout(bucket.maxTimer);
      bucket.maxTimer = undefined;
    }

    const items = bucket.items.splice(0, bucket.items.length);
    this.buckets.delete(peerId);

    const resolver = this.targetResolvers.get(peerId);
    const target = resolver?.();
    if (!target) {
      this.options.onError?.(peerId, new Error(`合批冲刷时找不到目标节点 ${peerId}`));
      return;
    }

    try {
      await this.flushTargetNow(target, items);
    } catch (error) {
      this.options.onError?.(peerId, error);
    }
  }

  private async flushTargetNow(target: PeerDeliveryTarget, items: PendingBucketItem[]): Promise<void> {
    if (items.length === 0) return;
    const last = items[items.length - 1];
    const mode: DeliveryMode = items.some((i) => i.mode === 'interrupt')
      ? 'interrupt'
      : items.some((i) => i.mode === 'steer')
        ? 'steer'
        : 'queue';

    const prompt: NormalizedPrompt = {
      text: encodeNexusBatch(items),
      sourceKind: 'relay',
      fromPeerId: last.fromPeerId,
      fromAlias: items.length === 1 ? last.fromAlias : `${items.length} 个协作节点`,
      messageId: last.msgId,
    };
    await target.deliver(prompt, mode);
    for (const item of items) {
      this.options.onDelivered?.(item.fromPeerId, target.peerId, item.msgId, item.body.slice(0, 120));
    }
  }

  private clearBucket(peerId: string): void {
    const bucket = this.buckets.get(peerId);
    if (!bucket) return;
    if (bucket.quietTimer) clearTimeout(bucket.quietTimer);
    if (bucket.maxTimer) clearTimeout(bucket.maxTimer);
    this.buckets.delete(peerId);
  }

  private pruneIdempotency(): void {
    const cutoff = Date.now() - IDEMPOTENCY_TTL_MS;
    for (const [key, entry] of this.idempotencyCache) {
      if (entry.timestamp < cutoff) {
        this.idempotencyCache.delete(key);
      }
    }
    while (this.idempotencyCache.size > IDEMPOTENCY_MAX_ENTRIES) {
      const oldestKey = this.idempotencyCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.idempotencyCache.delete(oldestKey);
    }
  }
}
