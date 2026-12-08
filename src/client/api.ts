import * as React from 'react';
import {
  NEXUS_API_PREFIX,
  type HarnessAvailability,
  type HarnessId,
  type HarnessModelCatalog,
  type NexusRecord,
  type PeerLifecycle,
  type PendingApprovalSummary,
  type TopologySnapshot,
} from '../protocol/types.js';

type UpdateListener = (nexusId?: string) => void;

/** 模块内单例 SSE 订阅管理器，避免多组件挂载占用浏览器单域长连接上限。 */
let sharedEventSource: EventSource | null = null;
const eventListeners = new Set<UpdateListener>();

function subscribeNexusUpdates(listener: UpdateListener): () => void {
  eventListeners.add(listener);
  if (!sharedEventSource) {
    const es = new EventSource(`${NEXUS_API_PREFIX}/events`);
    es.addEventListener('update', (ev) => {
      let targetId: string | undefined;
      try {
        const parsed = JSON.parse((ev as MessageEvent).data) as { nexusId?: string };
        targetId = parsed.nexusId;
      } catch {
        targetId = undefined;
      }
      for (const cb of eventListeners) {
        cb(targetId);
      }
    });
    es.addEventListener('error', (err) => {
      console.warn('[dsh-nexus] SSE 连接中断，浏览器将自动尝试重连', err);
    });
    sharedEventSource = es;
  }

  return () => {
    eventListeners.delete(listener);
    if (eventListeners.size === 0 && sharedEventSource) {
      sharedEventSource.close();
      sharedEventSource = null;
    }
  };
}

export async function apiRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const resp = await fetch(`${NEXUS_API_PREFIX}${path}`, {
    credentials: 'same-origin',
    ...init,
    headers: {
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
  });
  const text = await resp.text();
  let data: Record<string, unknown> = {};
  if (text) {
    try {
      data = JSON.parse(text) as Record<string, unknown>;
    } catch {
      const snippet = text.replace(/\s+/g, ' ').trim().slice(0, 140);
      if (!resp.ok) {
        throw new Error(`请求失败 (${resp.status})${snippet ? `: ${snippet}` : ''}`);
      }
      throw new Error(`响应解析失败${snippet ? `: ${snippet}` : ''}`);
    }
  }
  if (!resp.ok) {
    throw new Error(typeof data.error === 'string' ? data.error : `请求失败 (${resp.status})`);
  }
  return data as T;
}

export function useNexusList(): {
  nexuses: NexusRecord[];
  approvals: PendingApprovalSummary[];
  harnesses: HarnessAvailability[];
  error: string;
  loading: boolean;
  refresh(): void;
} {
  const [nexuses, setNexuses] = React.useState<NexusRecord[]>([]);
  const [approvals, setApprovals] = React.useState<PendingApprovalSummary[]>([]);
  const [harnesses, setHarnesses] = React.useState<HarnessAvailability[]>([]);
  const [error, setError] = React.useState('');
  const [loading, setLoading] = React.useState(true);
  const [tick, setTick] = React.useState(0);

  const refresh = React.useCallback(() => setTick((t) => t + 1), []);

  React.useEffect(() => {
    let active = true;
    setLoading(true);
    Promise.all([
      apiRequest<{ nexuses: NexusRecord[]; pendingApprovals: PendingApprovalSummary[] }>('/nexuses'),
      apiRequest<{ harnesses: HarnessAvailability[] }>('/harnesses'),
    ])
      .then(([listData, harnessData]) => {
        if (!active) return;
        setNexuses(listData.nexuses);
        setApprovals(listData.pendingApprovals);
        setHarnesses(harnessData.harnesses);
        setError('');
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [tick]);

  React.useEffect(() => {
    return subscribeNexusUpdates(() => {
      setTick((t) => t + 1);
    });
  }, []);

  return { nexuses, approvals, harnesses, error, loading, refresh };
}

export function useNexusSnapshot(nexusId: string | undefined): {
  snapshot: TopologySnapshot | null;
  error: string;
  refresh(): void;
} {
  const [snapshot, setSnapshot] = React.useState<TopologySnapshot | null>(null);
  const [error, setError] = React.useState('');
  const [tick, setTick] = React.useState(0);

  const refresh = React.useCallback(() => setTick((t) => t + 1), []);

  React.useEffect(() => {
    if (!nexusId) {
      setSnapshot(null);
      return;
    }
    let active = true;
    apiRequest<TopologySnapshot>(`/nexuses/${encodeURIComponent(nexusId)}`)
      .then((data) => {
        if (!active) return;
        setSnapshot(data);
        setError('');
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      active = false;
    };
  }, [nexusId, tick]);

  React.useEffect(() => {
    if (!nexusId) return;
    return subscribeNexusUpdates((changedId) => {
      if (!changedId || changedId === nexusId) {
        setTick((t) => t + 1);
      }
    });
  }, [nexusId]);

  return { snapshot, error, refresh };
}

export async function fetchHarnessModelsApi(
  harness: HarnessId,
  forceRefresh = false,
): Promise<HarnessModelCatalog> {
  const qs = forceRefresh ? '?refresh=1' : '';
  return apiRequest<HarnessModelCatalog>(
    `/harnesses/${encodeURIComponent(harness)}/models${qs}`,
  );
}

export async function createNexusApi(payload: {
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
}): Promise<{ nexus: NexusRecord }> {
  return apiRequest('/nexuses', { method: 'POST', body: JSON.stringify(payload) });
}

export async function spawnPeerApi(
  nexusId: string,
  payload: {
    alias: string;
    harness: HarnessId;
    role: string;
    model?: string;
    reasoningEffort?: string;
    prompt?: string;
  },
) {
  return apiRequest(`/nexuses/${encodeURIComponent(nexusId)}/peers`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function forkPeerApi(
  nexusId: string,
  payload: {
    fromPeer?: string;
    alias: string;
    harness?: HarnessId;
    model?: string;
    reasoningEffort?: string;
    role?: string;
    prompt: string;
    lifecycle: PeerLifecycle;
  },
) {
  return apiRequest(`/nexuses/${encodeURIComponent(nexusId)}/fork`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function controlPeerApi(
  nexusId: string,
  peerId: string,
  action: 'cancel' | 'close',
) {
  return apiRequest(
    `/nexuses/${encodeURIComponent(nexusId)}/peers/${encodeURIComponent(peerId)}/control`,
    { method: 'POST', body: JSON.stringify({ action }) },
  );
}

export async function forceReleaseLeaseApi(nexusId: string, leaseId: string) {
  return apiRequest(
    `/nexuses/${encodeURIComponent(nexusId)}/leases/${encodeURIComponent(leaseId)}/release`,
    { method: 'POST', body: JSON.stringify({}) },
  );
}

export async function resolveApprovalApi(
  approvalId: string,
  outcome: 'allowed-once' | 'rejected',
) {
  return apiRequest(`/approvals/${encodeURIComponent(approvalId)}/resolve`, {
    method: 'POST',
    body: JSON.stringify({ outcome }),
  });
}
