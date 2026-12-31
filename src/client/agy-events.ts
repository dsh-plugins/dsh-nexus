import type {
  AgyLiveToolSnapshot,
  AgyPendingPermissionRequest,
  AgySseEvent,
  AgySseSnapshotPayload,
} from '../shared/types.js';

export const AGY_PERMISSION_KIND = 'dsh-nexus:agy-permission' as const;

export class PendingAgyPermission {
  readonly kind = AGY_PERMISSION_KIND;
  readonly key: string;
  readonly sessionId: string;
  readonly request: AgyPendingPermissionRequest;

  constructor(request: AgyPendingPermissionRequest) {
    this.key = `dsh-nexus:agy-perm:${request.requestId}`;
    this.sessionId = request.sessionId;
    this.request = request;
  }
}

export type PendingInteractionPublisherLike<T> = (
  interaction: T,
  delegate: () => Promise<void>,
) => () => void;

export class AgyLiveToolStore {
  private readonly items = new Map<string, AgyLiveToolSnapshot>();
  private readonly listeners = new Set<() => void>();

  private makeKey(sessionId: string, callId: string): string {
    return `${sessionId}\0${callId}`;
  }

  get = (sessionId: string | undefined, callId: string): AgyLiveToolSnapshot | undefined => {
    if (!sessionId) {
      return undefined;
    }
    return this.items.get(this.makeKey(sessionId, callId));
  };

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  replaceAll(snapshots: readonly AgyLiveToolSnapshot[]): void {
    this.items.clear();
    for (const snapshot of snapshots) {
      this.items.set(this.makeKey(snapshot.sessionId, snapshot.callId), snapshot);
    }
    this.notify();
  }

  upsert(snapshot: AgyLiveToolSnapshot): void {
    this.items.set(this.makeKey(snapshot.sessionId, snapshot.callId), snapshot);
    this.notify();
  }

  remove(sessionId: string, callId: string): void {
    if (!this.items.delete(this.makeKey(sessionId, callId))) {
      return;
    }
    this.notify();
  }

  clear(): void {
    if (this.items.size === 0) {
      return;
    }
    this.items.clear();
    this.notify();
  }

  private notify(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        // isolate subscriber errors
      }
    }
  }
}

const RECONNECT_DELAYS_MS = [1_000, 2_000, 5_000] as const;

export interface AgyEventsClientOptions {
  readonly publishPermission: PendingInteractionPublisherLike<PendingAgyPermission>;
  readonly liveToolStore: AgyLiveToolStore;
  readonly eventsUrl?: string;
}

export class AgyEventsClient {
  private readonly publishPermission: PendingInteractionPublisherLike<PendingAgyPermission>;
  private readonly liveToolStore: AgyLiveToolStore;
  private readonly eventsUrl: string;
  private readonly published = new Map<string, () => void>();
  private source: EventSource | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private reconnectAttempt = 0;
  private disposed = false;

  constructor(options: AgyEventsClientOptions) {
    this.publishPermission = options.publishPermission;
    this.liveToolStore = options.liveToolStore;
    this.eventsUrl = options.eventsUrl ?? '/api/dsh-nexus/agy/events';
  }

  start(): void {
    if (this.disposed || typeof EventSource === 'undefined') {
      return;
    }
    this.connect();
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.onVisibilityChange);
    }
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.onVisibilityChange);
    }
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    if (this.source) {
      this.source.close();
      this.source = undefined;
    }
    for (const remove of this.published.values()) {
      remove();
    }
    this.published.clear();
    this.liveToolStore.clear();
  }

  private readonly onVisibilityChange = () => {
    if (this.disposed || typeof document === 'undefined' || document.visibilityState !== 'visible') {
      return;
    }
    if (!this.source || this.source.readyState === EventSource.CLOSED) {
      if (this.reconnectTimer !== undefined) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = undefined;
      }
      this.reconnectAttempt = 0;
      this.connect();
    }
  };

  private connect(): void {
    if (this.disposed) {
      return;
    }
    if (this.source) {
      this.source.close();
      this.source = undefined;
    }

    const source = new EventSource(this.eventsUrl, { withCredentials: true });
    this.source = source;

    const bind = (type: AgySseEvent['type']) => {
      source.addEventListener(type, (event) => {
        if (this.disposed || this.source !== source) {
          return;
        }
        this.reconnectAttempt = 0;
        const messageEvent = event as MessageEvent<string>;
        let parsed: unknown;
        try {
          parsed = JSON.parse(messageEvent.data);
        } catch {
          return;
        }
        this.handleEvent({ type, data: parsed } as AgySseEvent);
      });
    };

    bind('snapshot');
    bind('permission_requested');
    bind('permission_resolved');
    bind('tool_updated');
    bind('tool_cleared');

    source.onerror = () => {
      if (this.disposed || this.source !== source) {
        return;
      }
      if (source.readyState === EventSource.CLOSED) {
        source.close();
        this.source = undefined;
        this.scheduleReconnect();
      }
    };
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.reconnectTimer !== undefined) {
      return;
    }
    const idx = Math.min(this.reconnectAttempt, RECONNECT_DELAYS_MS.length - 1);
    const delay = RECONNECT_DELAYS_MS[idx]!;
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.connect();
    }, delay);
  }

  private handleEvent(event: AgySseEvent): void {
    switch (event.type) {
      case 'snapshot':
        this.applySnapshot(event.data);
        break;
      case 'permission_requested':
        this.addPermission(event.data);
        break;
      case 'permission_resolved':
        this.removePermission(event.data.requestId);
        break;
      case 'tool_updated':
        this.liveToolStore.upsert(event.data);
        break;
      case 'tool_cleared':
        this.liveToolStore.remove(event.data.sessionId, event.data.callId);
        break;
      default:
        break;
    }
  }

  private applySnapshot(snapshot: AgySseSnapshotPayload): void {
    const permissions = Array.isArray(snapshot?.permissions) ? snapshot.permissions : [];
    const activeIds = new Set(permissions.map((req) => req.requestId));

    for (const [requestId, remove] of this.published.entries()) {
      if (!activeIds.has(requestId)) {
        this.published.delete(requestId);
        remove();
      }
    }
    for (const req of permissions) {
      this.addPermission(req);
    }

    const activeTools = Array.isArray(snapshot?.activeTools) ? snapshot.activeTools : [];
    this.liveToolStore.replaceAll(activeTools);
  }

  private addPermission(request: AgyPendingPermissionRequest): void {
    if (!request?.requestId || this.published.has(request.requestId)) {
      return;
    }
    const pending = new PendingAgyPermission(request);
    const remove = this.publishPermission(pending, async () => {});
    this.published.set(request.requestId, remove);
  }

  private removePermission(requestId: string): void {
    const remove = this.published.get(requestId);
    if (!remove) {
      return;
    }
    this.published.delete(requestId);
    remove();
  }
}
