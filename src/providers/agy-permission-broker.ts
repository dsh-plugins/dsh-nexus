import { randomUUID } from 'node:crypto';
import type {
  AgyLiveToolSnapshot,
  AgyPendingPermissionRequest,
  AgyPermissionOption,
  AgyPermissionResolution,
  AgySseEvent,
  AgySseSnapshotPayload,
} from '../shared/agy-acp-types.js';
import { asRecord, pickStr } from './driver-types.js';

export interface ParsedAgyPermissionRequest {
  readonly toolCall: Record<string, unknown>;
  readonly options: readonly AgyPermissionOption[];
  readonly rawParams: Record<string, unknown>;
}

export interface RequestPermissionInput {
  readonly sessionId: string;
  readonly acpSessionId: string;
  readonly params: Record<string, unknown>;
  readonly signal?: AbortSignal;
}

export type PermissionRespondResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly status: 400 | 404; readonly error: string };

interface PendingPermissionEntry {
  readonly request: AgyPendingPermissionRequest;
  readonly validOptionIds: ReadonlySet<string>;
  readonly resolve: (resolution: AgyPermissionResolution) => void;
  readonly cleanupAbort: () => void;
}

function toJsonSafe(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (typeof value !== 'object') {
    return undefined;
  }
  if (seen.has(value)) {
    return '[Circular]';
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => {
        const sanitized = toJsonSafe(item, seen);
        return sanitized === undefined ? null : sanitized;
      });
    }
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      const sanitized = toJsonSafe(entry, seen);
      if (sanitized !== undefined) {
        out[key] = sanitized;
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function toJsonSafeRecord(value: unknown): Record<string, unknown> {
  const sanitized = toJsonSafe(asRecord(value));
  return asRecord(sanitized);
}

export function parseAgyPermissionRequest(params: Record<string, unknown>): ParsedAgyPermissionRequest {
  const rawParams = toJsonSafeRecord(params);
  const toolCall = toJsonSafeRecord(rawParams.toolCall);
  const rawOptions = Array.isArray(rawParams.options) ? rawParams.options : [];
  const options: AgyPermissionOption[] = [];

  for (const item of rawOptions) {
    const rec = asRecord(item);
    const optionId = pickStr(rec.optionId, rec.id);
    if (!optionId) {
      continue;
    }
    const name = pickStr(rec.name, rec.label) ?? optionId;
    const kind = pickStr(rec.kind);
    options.push({
      optionId,
      name,
      ...(kind ? { kind } : {}),
      raw: toJsonSafeRecord(rec),
    });
  }

  return { toolCall, options, rawParams };
}

export class AgyPermissionBroker {
  private readonly pending = new Map<string, PendingPermissionEntry>();
  private readonly activeTools = new Map<string, AgyLiveToolSnapshot>();
  private readonly listeners = new Set<(event: AgySseEvent) => void>();

  requestPermission(input: RequestPermissionInput): Promise<AgyPermissionResolution> {
    if (input.signal?.aborted) {
      return Promise.resolve({ outcome: 'cancelled' });
    }

    const parsed = parseAgyPermissionRequest(input.params);
    const requestId = randomUUID();
    const request: AgyPendingPermissionRequest = {
      requestId,
      sessionId: input.sessionId,
      acpSessionId: input.acpSessionId,
      createdAt: Date.now(),
      toolCall: parsed.toolCall,
      options: parsed.options,
      rawParams: parsed.rawParams,
    };
    const validOptionIds = new Set(parsed.options.map((opt) => opt.optionId));

    return new Promise<AgyPermissionResolution>((resolve) => {
      let settled = false;
      const settle = (resolution: AgyPermissionResolution) => {
        if (settled) {
          return;
        }
        settled = true;
        const entry = this.pending.get(requestId);
        if (entry) {
          this.pending.delete(requestId);
          entry.cleanupAbort();
        }
        this.broadcast({
          type: 'permission_resolved',
          data: { requestId, sessionId: input.sessionId },
        });
        resolve(resolution);
      };

      const onAbort = () => {
        settle({ outcome: 'cancelled' });
      };

      const cleanupAbort = () => {
        input.signal?.removeEventListener('abort', onAbort);
      };

      input.signal?.addEventListener('abort', onAbort, { once: true });

      this.pending.set(requestId, {
        request,
        validOptionIds,
        resolve: settle,
        cleanupAbort,
      });

      this.broadcast({
        type: 'permission_requested',
        data: request,
      });
    });
  }

  respond(requestId: string, resolution: AgyPermissionResolution): PermissionRespondResult {
    const entry = this.pending.get(requestId);
    if (!entry) {
      return {
        ok: false,
        status: 404,
        error: 'Permission request not found or already resolved',
      };
    }
    if (resolution.outcome === 'selected' && !entry.validOptionIds.has(resolution.optionId)) {
      return {
        ok: false,
        status: 400,
        error: 'Invalid optionId for permission request',
      };
    }
    entry.resolve(resolution);
    return { ok: true };
  }

  updateLiveTool(snapshot: AgyLiveToolSnapshot): void {
    const key = makeToolKey(snapshot.sessionId, snapshot.callId);
    this.activeTools.set(key, snapshot);
    this.broadcast({
      type: 'tool_updated',
      data: snapshot,
    });
  }

  clearLiveTool(sessionId: string, callId: string): void {
    const key = makeToolKey(sessionId, callId);
    if (!this.activeTools.delete(key)) {
      return;
    }
    this.broadcast({
      type: 'tool_cleared',
      data: { sessionId, callId },
    });
  }

  cancelSession(sessionId: string): void {
    const pendingEntries = [...this.pending.values()].filter((entry) => entry.request.sessionId === sessionId);
    for (const entry of pendingEntries) {
      entry.resolve({ outcome: 'cancelled' });
    }
    const toolKeysToClear: Array<{ key: string; callId: string }> = [];
    for (const [key, snapshot] of this.activeTools.entries()) {
      if (snapshot.sessionId === sessionId) {
        toolKeysToClear.push({ key, callId: snapshot.callId });
      }
    }
    for (const item of toolKeysToClear) {
      this.activeTools.delete(item.key);
      this.broadcast({
        type: 'tool_cleared',
        data: { sessionId, callId: item.callId },
      });
    }
  }

  getSnapshot(sessionId?: string): AgySseSnapshotPayload {
    const permissions = [...this.pending.values()]
      .map((entry) => entry.request)
      .filter((req) => (sessionId ? req.sessionId === sessionId : true))
      .sort((a, b) => a.createdAt - b.createdAt);
    const activeTools = [...this.activeTools.values()].filter((tool) => (sessionId ? tool.sessionId === sessionId : true));
    return { permissions, activeTools };
  }

  subscribe(listener: (event: AgySseEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  dispose(): void {
    const pendingEntries = [...this.pending.values()];
    for (const entry of pendingEntries) {
      entry.resolve({ outcome: 'cancelled' });
    }
    this.activeTools.clear();
    this.listeners.clear();
  }

  private broadcast(event: AgySseEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // isolate subscriber errors
      }
    }
  }
}

function makeToolKey(sessionId: string, callId: string): string {
  return `${sessionId}\0${callId}`;
}
