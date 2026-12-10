import type { CliKind } from '../shared/types.js';
import type { GenerateOptions, RequestMessage } from './dsh-llm-types.js';
import {
  computeMessageFingerprints,
  extractAssistantSummaryFromMessage,
  extractSystemAndMessages,
  getToolMessageCallId,
  type AssistantMessageSummary,
} from './prompt-serializer.js';

export const DEFAULT_MAX_HOT_SESSIONS = 6;
export const DEFAULT_SESSION_IDLE_TTL_MS = 10 * 60_000;
const DEFAULT_SWEEP_INTERVAL_MS = 60_000;

export interface ManagedCliSession {
  readonly kind: CliKind;
  readonly providerId: string;
  readonly sessionId: string;
  readonly remoteSessionId?: string;
  readonly pid?: number;
  readonly sessionSignature: string;
  isAlive(): boolean;
  dispose(): Promise<void>;
}

export interface SessionCommitState {
  readonly sessionSignature: string;
  readonly committedInputFingerprints: readonly string[];
  readonly lastAssistantOutput?: AssistantMessageSummary;
  readonly awaitingToolCallIds: readonly string[];
}

export type SessionRebuildReason =
  | 'dead'
  | 'signature_changed'
  | 'history_rewritten'
  | 'assistant_edited'
  | 'tool_mismatch'
  | 'no_delta';

export type ContinuationPlan =
  | {
      readonly kind: 'cold';
      readonly deltaMessages: readonly RequestMessage[];
      readonly nextCommittedPrefix: readonly string[];
    }
  | {
      readonly kind: 'rebuild';
      readonly reason: SessionRebuildReason;
      readonly deltaMessages: readonly RequestMessage[];
      readonly nextCommittedPrefix: readonly string[];
    }
  | {
      readonly kind: 'continue';
      readonly deltaMessages: readonly RequestMessage[];
      readonly nextCommittedPrefix: readonly string[];
    }
  | {
      readonly kind: 'tool-resume';
      readonly toolMessages: readonly RequestMessage[];
      readonly deltaMessages: readonly RequestMessage[];
      readonly nextCommittedPrefix: readonly string[];
    };

export function planSessionContinuation(params: {
  readonly existing?: SessionCommitState & { readonly alive: boolean };
  readonly nextSignature: string;
  readonly nonSystemMessages: readonly RequestMessage[];
  readonly fingerprints?: readonly string[];
}): ContinuationPlan {
  const fingerprints = params.fingerprints ?? computeMessageFingerprints(params.nonSystemMessages);
  const existing = params.existing;

  if (!existing) {
    return {
      kind: 'cold',
      deltaMessages: params.nonSystemMessages,
      nextCommittedPrefix: fingerprints,
    };
  }

  if (!existing.alive) {
    return {
      kind: 'rebuild',
      reason: 'dead',
      deltaMessages: params.nonSystemMessages,
      nextCommittedPrefix: fingerprints,
    };
  }

  if (existing.sessionSignature !== params.nextSignature) {
    return {
      kind: 'rebuild',
      reason: 'signature_changed',
      deltaMessages: params.nonSystemMessages,
      nextCommittedPrefix: fingerprints,
    };
  }

  const prevLen = existing.committedInputFingerprints.length;
  if (fingerprints.length <= prevLen) {
    return {
      kind: 'rebuild',
      reason: 'history_rewritten',
      deltaMessages: params.nonSystemMessages,
      nextCommittedPrefix: fingerprints,
    };
  }

  for (let i = 0; i < prevLen; i += 1) {
    if (fingerprints[i] !== existing.committedInputFingerprints[i]) {
      return {
        kind: 'rebuild',
        reason: 'history_rewritten',
        deltaMessages: params.nonSystemMessages,
        nextCommittedPrefix: fingerprints,
      };
    }
  }

  let cursor = prevLen;
  const nextMsg = params.nonSystemMessages[cursor];

  if (nextMsg?.role === 'assistant') {
    if (!existing.lastAssistantOutput) {
      return {
        kind: 'rebuild',
        reason: 'assistant_edited',
        deltaMessages: params.nonSystemMessages,
        nextCommittedPrefix: fingerprints,
      };
    }
    const observed = extractAssistantSummaryFromMessage(nextMsg);
    if (!assistantSummaryMatches(existing.lastAssistantOutput, observed)) {
      return {
        kind: 'rebuild',
        reason: 'assistant_edited',
        deltaMessages: params.nonSystemMessages,
        nextCommittedPrefix: fingerprints,
      };
    }
    cursor += 1;
  } else if (existing.awaitingToolCallIds.length > 0) {
    // Expected the assistant message holding the pending tool calls before tool results
    return {
      kind: 'rebuild',
      reason: 'tool_mismatch',
      deltaMessages: params.nonSystemMessages,
      nextCommittedPrefix: fingerprints,
    };
  }

  const remaining = params.nonSystemMessages.slice(cursor);
  if (remaining.length === 0) {
    return {
      kind: 'rebuild',
      reason: 'no_delta',
      deltaMessages: params.nonSystemMessages,
      nextCommittedPrefix: fingerprints,
    };
  }

  if (existing.awaitingToolCallIds.length > 0) {
    const toolMessages: RequestMessage[] = [];
    const seenToolIds = new Set<string>();
    let idx = 0;
    while (idx < remaining.length && remaining[idx].role === 'tool') {
      const msg = remaining[idx];
      toolMessages.push(msg);
      const callId = getToolMessageCallId(msg);
      if (callId) seenToolIds.add(callId);
      idx += 1;
    }

    const expectedSet = new Set(existing.awaitingToolCallIds);
    const allExpectedPresent =
      toolMessages.length > 0
      && expectedSet.size === seenToolIds.size
      && [...expectedSet].every((id) => seenToolIds.has(id));

    if (!allExpectedPresent) {
      return {
        kind: 'rebuild',
        reason: 'tool_mismatch',
        deltaMessages: params.nonSystemMessages,
        nextCommittedPrefix: fingerprints,
      };
    }

    return {
      kind: 'tool-resume',
      toolMessages,
      deltaMessages: remaining,
      nextCommittedPrefix: fingerprints,
    };
  }

  return {
    kind: 'continue',
    deltaMessages: remaining,
    nextCommittedPrefix: fingerprints,
  };
}

function normalizeComparableText(text: string): string {
  return text.replace(/\r\n/g, '\n').trim();
}

function assistantSummaryMatches(
  expected: AssistantMessageSummary,
  observed: AssistantMessageSummary,
): boolean {
  if (expected.toolCallIds.length !== observed.toolCallIds.length) {
    return false;
  }
  for (let i = 0; i < expected.toolCallIds.length; i += 1) {
    if (expected.toolCallIds[i] !== observed.toolCallIds[i]) {
      return false;
    }
  }
  return normalizeComparableText(expected.text) === normalizeComparableText(observed.text);
}

export interface SessionTurnOutcome {
  readonly keepSession: boolean;
  readonly assistantOutput?: AssistantMessageSummary;
  readonly awaitingToolCallIds?: readonly string[];
}

export interface RunWithSessionParams<TSession extends ManagedCliSession> {
  readonly kind: CliKind;
  readonly options: GenerateOptions;
  readonly sessionSignature: string;
  readonly toolDirectiveMode?: 'handoff' | 'native' | 'none';
  readonly createSession: () => Promise<TSession>;
  readonly runTurn: (ctx: {
    readonly session: TSession;
    readonly mode: 'cold' | 'continue' | 'tool-resume';
    readonly rebuildReason?: SessionRebuildReason;
    readonly deltaMessages: readonly RequestMessage[];
    readonly toolMessages: readonly RequestMessage[];
    readonly nonSystemMessages: readonly RequestMessage[];
    readonly systemPrompt: string;
    readonly hasTools: boolean;
  }) => Promise<SessionTurnOutcome>;
  readonly runEphemeral: () => Promise<void>;
}

export interface CliSessionManagerOptions {
  readonly maxSessions?: number;
  readonly idleTtlMs?: number;
  readonly sweepIntervalMs?: number;
  readonly now?: () => number;
}

export interface CliSessionManagerStats {
  readonly activeSessions: number;
  readonly inFlightSessions: number;
  readonly byKind: Record<CliKind, number>;
  readonly hits: number;
  readonly toolResumes: number;
  readonly coldStarts: number;
  readonly rebuilds: number;
  readonly isolatedRuns: number;
  readonly evictions: number;
}

interface SessionPoolEntry {
  session: ManagedCliSession;
  commitState: SessionCommitState;
  lastUsedAt: number;
  inFlight: boolean;
}

export class CliSessionManager {
  private readonly maxSessions: number;
  private readonly idleTtlMs: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, SessionPoolEntry>();
  private readonly locks = new Map<string, Promise<void>>();
  private sweepTimer: NodeJS.Timeout | undefined;
  private disposed = false;

  private hits = 0;
  private toolResumes = 0;
  private coldStarts = 0;
  private rebuilds = 0;
  private isolatedRuns = 0;
  private evictions = 0;

  constructor(options: CliSessionManagerOptions = {}) {
    this.maxSessions = Math.max(1, options.maxSessions ?? DEFAULT_MAX_HOT_SESSIONS);
    this.idleTtlMs = Math.max(1_000, options.idleTtlMs ?? DEFAULT_SESSION_IDLE_TTL_MS);
    this.now = options.now ?? (() => Date.now());

    const interval = Math.max(
      1_000,
      options.sweepIntervalMs ?? Math.min(DEFAULT_SWEEP_INTERVAL_MS, Math.max(1_000, Math.floor(this.idleTtlMs / 2))),
    );
    this.sweepTimer = setInterval(() => {
      void this.sweepIdleSessions();
    }, interval);
    this.sweepTimer.unref?.();
  }

  static makeSessionKey(providerId: string, sessionId: string): string {
    return `${providerId}::${sessionId.trim()}`;
  }

  static shouldIsolate(options: GenerateOptions): boolean {
    if (!options.sessionId || !options.sessionId.trim()) {
      return true;
    }
    if (options.purpose !== undefined) {
      return true;
    }
    return false;
  }

  async runWithSession<TSession extends ManagedCliSession>(
    params: RunWithSessionParams<TSession>,
  ): Promise<void> {
    if (this.disposed || CliSessionManager.shouldIsolate(params.options)) {
      this.isolatedRuns += 1;
      await params.runEphemeral();
      return;
    }

    const sessionId = params.options.sessionId!.trim();
    const key = CliSessionManager.makeSessionKey(params.options.provider, sessionId);

    await this.withKeyLock(key, params.options.signal, async () => {
      if (this.disposed) {
        this.isolatedRuns += 1;
        await params.runEphemeral();
        return;
      }

      const { systemPrompt, nonSystemMessages, hasTools } = extractSystemAndMessages(params.options, {
        toolDirectiveMode: params.toolDirectiveMode ?? 'handoff',
      });
      const fingerprints = computeMessageFingerprints(nonSystemMessages);

      const existingEntry = this.entries.get(key);
      const plan = planSessionContinuation({
        existing: existingEntry
          ? {
              ...existingEntry.commitState,
              alive: existingEntry.session.isAlive(),
            }
          : undefined,
        nextSignature: params.sessionSignature,
        nonSystemMessages,
        fingerprints,
      });

      let session: TSession;
      let mode: 'cold' | 'continue' | 'tool-resume';
      let rebuildReason: SessionRebuildReason | undefined;

      if (plan.kind === 'continue' || plan.kind === 'tool-resume') {
        if (!existingEntry) {
          throw new Error('Unexpected missing session entry for continuation');
        }
        session = existingEntry.session as TSession;
        existingEntry.inFlight = true;
        existingEntry.lastUsedAt = this.now();
        mode = plan.kind;
        if (plan.kind === 'continue') {
          this.hits += 1;
        } else {
          this.toolResumes += 1;
        }
      } else {
        if (existingEntry) {
          this.entries.delete(key);
          await safeDispose(existingEntry.session);
        }
        if (plan.kind === 'rebuild') {
          this.rebuilds += 1;
          rebuildReason = plan.reason;
        } else {
          this.coldStarts += 1;
        }
        await this.evictIfNeeded(key);
        session = await params.createSession();
        mode = 'cold';
        this.entries.set(key, {
          session,
          commitState: {
            sessionSignature: params.sessionSignature,
            committedInputFingerprints: [],
            awaitingToolCallIds: [],
          },
          lastUsedAt: this.now(),
          inFlight: true,
        });
      }

      const activeEntry = this.entries.get(key);
      let outcome: SessionTurnOutcome | undefined;
      let turnErr: unknown;
      try {
        outcome = await params.runTurn({
          session,
          mode,
          ...(rebuildReason ? { rebuildReason } : {}),
          deltaMessages: plan.deltaMessages,
          toolMessages: plan.kind === 'tool-resume' ? plan.toolMessages : [],
          nonSystemMessages,
          systemPrompt,
          hasTools,
        });
      } catch (err) {
        turnErr = err;
      } finally {
        if (activeEntry && activeEntry.session === session) {
          activeEntry.inFlight = false;
          activeEntry.lastUsedAt = this.now();
        }
      }

      const canKeep =
        turnErr === undefined
        && !this.disposed
        && Boolean(outcome?.keepSession)
        && session.isAlive()
        && this.entries.get(key)?.session === session;

      if (canKeep && activeEntry) {
        activeEntry.commitState = {
          sessionSignature: session.sessionSignature,
          committedInputFingerprints: plan.nextCommittedPrefix,
          ...(outcome?.assistantOutput ? { lastAssistantOutput: outcome.assistantOutput } : {}),
          awaitingToolCallIds: outcome?.awaitingToolCallIds ? [...outcome.awaitingToolCallIds] : [],
        };
        activeEntry.lastUsedAt = this.now();
        await this.evictIfNeeded(key);
      } else {
        if (this.entries.get(key)?.session === session) {
          this.entries.delete(key);
        }
        await safeDispose(session);
      }

      if (turnErr !== undefined) {
        throw turnErr;
      }
    });
  }

  async invalidateByKind(kind: CliKind): Promise<void> {
    const victims: ManagedCliSession[] = [];
    for (const [key, entry] of this.entries.entries()) {
      if (entry.session.kind === kind) {
        this.entries.delete(key);
        victims.push(entry.session);
      }
    }
    await Promise.all(victims.map((session) => safeDispose(session)));
  }

  async invalidateSession(providerId: string, sessionId: string): Promise<void> {
    const key = CliSessionManager.makeSessionKey(providerId, sessionId);
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    await safeDispose(entry.session);
  }

  async sweepIdleSessions(): Promise<number> {
    const cutoff = this.now() - this.idleTtlMs;
    const victims: ManagedCliSession[] = [];
    for (const [key, entry] of this.entries.entries()) {
      if (entry.inFlight) continue;
      if (!entry.session.isAlive() || entry.lastUsedAt <= cutoff) {
        this.entries.delete(key);
        victims.push(entry.session);
      }
    }
    if (victims.length > 0) {
      this.evictions += victims.length;
      await Promise.all(victims.map((session) => safeDispose(session)));
    }
    return victims.length;
  }

  async disposeAll(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
    const all = [...this.entries.values()].map((entry) => entry.session);
    this.entries.clear();
    await Promise.all(all.map((session) => safeDispose(session)));
  }

  getStats(): CliSessionManagerStats {
    const byKind: Record<CliKind, number> = { codex: 0, claude: 0, agy: 0 };
    let inFlightSessions = 0;
    for (const entry of this.entries.values()) {
      byKind[entry.session.kind] += 1;
      if (entry.inFlight) inFlightSessions += 1;
    }
    return {
      activeSessions: this.entries.size,
      inFlightSessions,
      byKind,
      hits: this.hits,
      toolResumes: this.toolResumes,
      coldStarts: this.coldStarts,
      rebuilds: this.rebuilds,
      isolatedRuns: this.isolatedRuns,
      evictions: this.evictions,
    };
  }

  private async evictIfNeeded(protectedKey?: string): Promise<void> {
    if (this.entries.size < this.maxSessions && protectedKey !== undefined && !this.entries.has(protectedKey)) {
      return;
    }
    const targetLimit =
      protectedKey !== undefined && !this.entries.has(protectedKey)
        ? this.maxSessions - 1
        : this.maxSessions;

    while (this.entries.size > Math.max(0, targetLimit)) {
      let oldestKey: string | undefined;
      let oldestTime = Infinity;
      for (const [key, entry] of this.entries.entries()) {
        if (key === protectedKey || entry.inFlight) continue;
        if (entry.lastUsedAt < oldestTime) {
          oldestTime = entry.lastUsedAt;
          oldestKey = key;
        }
      }
      if (!oldestKey) {
        break;
      }
      const victim = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (victim) {
        this.evictions += 1;
        await safeDispose(victim.session);
      }
    }
  }

  private async withKeyLock(
    key: string,
    signal: AbortSignal | undefined,
    fn: () => Promise<void>,
  ): Promise<void> {
    const prev = this.locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const nextTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => nextTail);
    this.locks.set(key, chained);

    let acquired = false;
    try {
      await waitWithAbort(prev, signal);
      acquired = true;
      if (signal?.aborted) {
        throw createAbortError();
      }
      await fn();
    } finally {
      if (acquired) {
        release();
        if (this.locks.get(key) === chained) {
          this.locks.delete(key);
        }
      } else {
        // Release our slot once predecessor finishes so subsequent waiters are never deadlocked
        void prev.finally(() => {
          release();
          if (this.locks.get(key) === chained) {
            this.locks.delete(key);
          }
        });
      }
    }
  }
}

async function safeDispose(session: ManagedCliSession): Promise<void> {
  try {
    await session.dispose();
  } catch {
    // ignore disposal errors during teardown
  }
}

function createAbortError(): Error {
  const err = new Error('Request aborted while waiting for session lock');
  err.name = 'AbortError';
  return err;
}

function waitWithAbort(promise: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(createAbortError());
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      reject(createAbortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}
