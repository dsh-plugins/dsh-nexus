import { randomUUID } from 'node:crypto';
import {
  acpToolNameForKind,
  type AcpToolWireName,
  type AgyLiveToolSnapshot,
  type AgyToolContentItem,
  type AgyToolLocation,
  type AgyToolMeta,
  type AgyToolStatus,
} from '../shared/agy-acp-types.js';
import type { ReasoningBlock, StreamChunk, TextBlock, TokenUsage, ToolCallBlock } from './dsh-llm-types.js';
import { asRecord, pickStr } from './driver-types.js';
import type { AgyUsageUpdateSnapshot } from './agy-driver.js';

const MAX_META_TEXT_LENGTH = 65_536;
const DEFAULT_WAVE_FLUSH_MS = 15;

export type AgyAssistantStreamFrame =
  | {
      readonly type: 'start';
      readonly attemptId: string;
      readonly revision: number;
      readonly turn: number;
      readonly step: number;
    }
  | {
      readonly type: 'chunk';
      readonly attemptId: string;
      readonly revision: number;
      readonly index: number;
      readonly time: number;
      readonly chunk: StreamChunk;
    }
  | {
      readonly type: 'end';
      readonly attemptId: string;
      readonly revision: number;
      readonly index: number;
      readonly outcome:
        | { readonly kind: 'committed'; readonly eventType: 'assistant/message'; readonly seq: number }
        | { readonly kind: 'abandoned' };
    };

export interface TimedStreamRecord {
  readonly time: number;
  readonly chunk: StreamChunk;
}

export interface SessionAppendResult {
  readonly seq: number;
}

export interface AgyTurnMapperOptions {
  readonly sessionId: string;
  readonly turn: number;
  readonly model: string;
  readonly reasoningEffort?: string;
  readonly baselineHeader?: {
    readonly config?: {
      readonly provider?: string;
      readonly model?: string;
      readonly reasoningEffort?: string;
    };
  };
  readonly baselineContext?: {
    readonly provider?: string;
    readonly model?: string;
    readonly contextWindow?: number;
  };
  readonly initialContextWindow?: number;
  readonly waveFlushMs?: number;
  readonly appendSession: (
    type: string,
    data: Record<string, unknown>,
    options?: { readonly surfaceOp?: 'append' },
  ) => SessionAppendResult | undefined;
  readonly emitAssistantStream: (frame: AgyAssistantStreamFrame) => void;
  readonly onToolUpdate?: (snapshot: AgyLiveToolSnapshot) => void;
  readonly onToolClear?: (sessionId: string, callId: string) => void;
  readonly now?: () => number;
  readonly createId?: () => string;
}

interface AcpToolCallState {
  readonly callId: string;
  readonly toolName: AcpToolWireName;
  title: string;
  kind?: string;
  status: AgyToolStatus;
  locations?: readonly AgyToolLocation[];
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: readonly AgyToolContentItem[];
}

interface AttemptState {
  readonly attemptId: string;
  readonly turn: number;
  readonly step: number;
  revision: number;
  chunkIndex: number;
  nextBlockIndex: number;
  activeBlock: { index: number; type: 'text' | 'reasoning'; text: string } | undefined;
  blocks: Array<TextBlock | ReasoningBlock | ToolCallBlock>;
  stream: TimedStreamRecord[];
  hasVisibleContent: boolean;
  occupancySent: AgyUsageUpdateSnapshot | undefined;
}

type DeferredChunk =
  | { readonly kind: 'thought'; readonly text: string }
  | { readonly kind: 'text'; readonly text: string };

function truncateText(text: string): string {
  if (text.length <= MAX_META_TEXT_LENGTH) {
    return text;
  }
  const omitted = text.length - MAX_META_TEXT_LENGTH;
  return `${text.slice(0, MAX_META_TEXT_LENGTH)}\n...[truncated ${omitted} chars]`;
}

function sanitizeJsonValue(value: unknown, seen = new WeakSet<object>(), depth = 0): unknown {
  if (depth > 8) {
    return '[MaxDepth]';
  }
  if (value === null || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'string') {
    return truncateText(value);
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
      return value.slice(0, 200).map((item) => {
        const sanitized = sanitizeJsonValue(item, seen, depth + 1);
        return sanitized === undefined ? null : sanitized;
      });
    }
    const out: Record<string, unknown> = {};
    let count = 0;
    for (const [key, entry] of Object.entries(value)) {
      if (count >= 100) {
        break;
      }
      const sanitized = sanitizeJsonValue(entry, seen, depth + 1);
      if (sanitized !== undefined) {
        out[key] = sanitized;
        count += 1;
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function normalizeStatus(raw: unknown): AgyToolStatus | undefined {
  if (raw === 'pending' || raw === 'in_progress' || raw === 'completed' || raw === 'failed') {
    return raw;
  }
  return undefined;
}

function parseLocations(raw: unknown): AgyToolLocation[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const locations: AgyToolLocation[] = [];
  for (const item of raw) {
    const rec = asRecord(item);
    const path = pickStr(rec.path);
    if (!path) {
      continue;
    }
    const line = typeof rec.line === 'number' && Number.isSafeInteger(rec.line) && rec.line > 0 ? rec.line : undefined;
    locations.push({
      path,
      ...(line !== undefined ? { line } : {}),
    });
  }
  return locations;
}

function parseToolContentItems(raw: unknown): AgyToolContentItem[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const items: AgyToolContentItem[] = [];
  for (const entry of raw) {
    const rec = asRecord(entry);
    const type = pickStr(rec.type);
    if (type === 'diff') {
      const path = pickStr(rec.path);
      const newText = typeof rec.newText === 'string' ? truncateText(rec.newText) : undefined;
      if (path && newText !== undefined) {
        const oldText = rec.oldText === null
          ? null
          : typeof rec.oldText === 'string'
            ? truncateText(rec.oldText)
            : undefined;
        items.push({
          type: 'diff',
          path,
          ...(oldText !== undefined ? { oldText } : {}),
          newText,
        });
      }
      continue;
    }
    if (type === 'terminal') {
      const terminalId = pickStr(rec.terminalId);
      if (terminalId) {
        items.push({ type: 'terminal', terminalId });
      }
      continue;
    }
    if (type === 'content') {
      const inner = asRecord(rec.content);
      const innerType = pickStr(inner.type);
      if (innerType === 'text' && typeof inner.text === 'string') {
        items.push({ type: 'text', text: truncateText(inner.text) });
      } else if (innerType === 'resource' || innerType === 'resource_link') {
        const resource = asRecord(inner.resource);
        const uri = pickStr(inner.uri, resource.uri);
        const text = typeof resource.text === 'string' ? truncateText(resource.text) : undefined;
        items.push({
          type: 'resource',
          ...(uri ? { uri } : {}),
          ...(text !== undefined ? { text } : {}),
        });
      }
      continue;
    }
    if (type === 'text' && typeof rec.text === 'string') {
      items.push({ type: 'text', text: truncateText(rec.text) });
    }
  }
  return items;
}

function buildToolCallArgs(state: AcpToolCallState): Record<string, unknown> {
  return {
    title: state.title,
    ...(state.kind ? { kind: state.kind } : {}),
    ...(state.locations && state.locations.length > 0 ? { locations: state.locations } : {}),
    ...(state.rawInput !== undefined ? { rawInput: state.rawInput } : {}),
  };
}

function buildToolMeta(state: AcpToolCallState): AgyToolMeta {
  return {
    acp: true,
    callId: state.callId,
    title: state.title,
    ...(state.kind ? { kind: state.kind } : {}),
    status: state.status,
    ...(state.locations && state.locations.length > 0 ? { locations: state.locations } : {}),
    ...(state.rawInput !== undefined ? { rawInput: sanitizeJsonValue(state.rawInput) } : {}),
    ...(state.rawOutput !== undefined ? { rawOutput: sanitizeJsonValue(state.rawOutput) } : {}),
    ...(state.content && state.content.length > 0 ? { content: state.content } : {}),
  };
}

function flattenToolResultText(state: AcpToolCallState): string {
  const parts: string[] = [];
  for (const item of state.content ?? []) {
    if (item.type === 'text' && item.text.trim()) {
      parts.push(item.text);
    } else if (item.type === 'diff') {
      parts.push(`[diff] ${item.path}`);
    } else if (item.type === 'terminal') {
      parts.push(`[terminal] ${item.terminalId}`);
    } else if (item.type === 'resource') {
      parts.push(item.text ?? item.uri ?? '[resource]');
    }
  }
  if (parts.length === 0 && state.rawOutput !== undefined) {
    if (typeof state.rawOutput === 'string') {
      parts.push(truncateText(state.rawOutput));
    } else {
      try {
        parts.push(truncateText(JSON.stringify(state.rawOutput, null, 2)));
      } catch {
        parts.push(String(state.rawOutput));
      }
    }
  }
  if (parts.length === 0) {
    return state.status === 'failed' ? `${state.title} failed` : `${state.title} completed`;
  }
  return parts.join('\n');
}

function normalizeUsageForDsh(usage: TokenUsage | undefined): TokenUsage | undefined {
  if (!usage) {
    return undefined;
  }
  const safeCount = (value: number | undefined): number | undefined => {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
      return undefined;
    }
    return value;
  };
  const inputTokens = safeCount(usage.inputTokens);
  const outputTokens = safeCount(usage.outputTokens);
  if (inputTokens === undefined || outputTokens === undefined) {
    return undefined;
  }
  const cacheReadTokens = safeCount(usage.cacheReadTokens);
  const cacheWriteTokens = safeCount(usage.cacheWriteTokens);
  const rawReasoning = safeCount(usage.reasoningTokens);
  const reasoningTokens = rawReasoning !== undefined && rawReasoning <= outputTokens ? rawReasoning : undefined;
  const knownPrompt = inputTokens + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0);
  const minTotal = knownPrompt + outputTokens;
  const rawTotal = safeCount(usage.totalTokens);
  let totalTokens = minTotal;
  if (rawTotal !== undefined && rawTotal >= minTotal) {
    const exactPrompt = rawTotal - outputTokens;
    const cacheMismatch = cacheReadTokens !== undefined && cacheWriteTokens !== undefined && exactPrompt !== knownPrompt;
    totalTokens = cacheMismatch ? minTotal : rawTotal;
  }
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
  };
}

function mapPlanStatus(raw: unknown): 'pending' | 'in_progress' | 'completed' {
  if (raw === 'completed' || raw === 'in_progress') {
    return raw;
  }
  return 'pending';
}

export class AgyAcpTurnMapper {
  private readonly now: () => number;
  private readonly createId: () => string;
  private readonly waveFlushMs: number;
  private step = 0;
  private stepOpen = false;
  private stepAssistantCommitted = false;
  private attemptCounter = 0;
  private attempt: AttemptState | undefined;
  private waveBuffer: AcpToolCallState[] = [];
  private waveTimer: NodeJS.Timeout | undefined;
  private readonly openToolCalls = new Map<string, AcpToolCallState>();
  private readonly knownToolCalls = new Map<string, AcpToolCallState>();
  private readonly settledCallIds = new Set<string>();
  private deferredChunks: DeferredChunk[] = [];
  private pendingOccupancy: AgyUsageUpdateSnapshot | undefined;
  private lastContextWindow: number | undefined;
  private turnFinished = false;

  constructor(private readonly options: AgyTurnMapperOptions) {
    this.now = options.now ?? Date.now;
    this.createId = options.createId ?? randomUUID;
    this.waveFlushMs = options.waveFlushMs ?? DEFAULT_WAVE_FLUSH_MS;
    this.lastContextWindow = options.initialContextWindow;
  }

  get currentStep(): number {
    return this.step;
  }

  beginTurn(userMessages: readonly Record<string, unknown>[]): void {
    if (this.stepOpen || this.turnFinished) {
      return;
    }
    this.openNextStep();
    for (const message of userMessages) {
      this.options.appendSession('user/message', message, { surfaceOp: 'append' });
    }
    this.maybeAppendRequestHeaderAndContext();
  }

  onThoughtDelta(text: string): void {
    if (!text || this.turnFinished) {
      return;
    }
    this.handleStreamDelta({ kind: 'thought', text });
  }

  onTextDelta(text: string): void {
    if (!text || this.turnFinished) {
      return;
    }
    this.handleStreamDelta({ kind: 'text', text });
  }

  onToolCall(rawToolCall: Record<string, unknown>): void {
    if (this.turnFinished) {
      return;
    }
    const callId = pickStr(rawToolCall.toolCallId, rawToolCall.id) ?? this.createId();
    if (this.settledCallIds.has(callId)) {
      return;
    }
    if (this.knownToolCalls.has(callId)) {
      this.onToolCallUpdate({ ...rawToolCall, toolCallId: callId });
      return;
    }

    const kind = pickStr(rawToolCall.kind);
    const state: AcpToolCallState = {
      callId,
      toolName: acpToolNameForKind(kind),
      title: pickStr(rawToolCall.title) ?? kind ?? 'tool',
      ...(kind ? { kind } : {}),
      status: normalizeStatus(rawToolCall.status) ?? 'pending',
    };
    const locations = parseLocations(rawToolCall.locations);
    if (locations) {
      state.locations = locations;
    }
    if (rawToolCall.rawInput !== undefined) {
      state.rawInput = sanitizeJsonValue(rawToolCall.rawInput);
    }
    if (rawToolCall.rawOutput !== undefined) {
      state.rawOutput = sanitizeJsonValue(rawToolCall.rawOutput);
    }
    const content = parseToolContentItems(rawToolCall.content);
    if (content && content.length > 0) {
      state.content = content;
    }

    this.knownToolCalls.set(callId, state);

    if (this.stepAssistantCommitted) {
      if (this.openToolCalls.size === 0) {
        this.closeCurrentStep();
        this.openNextStep();
        this.enqueueWaveCall(state);
        return;
      }
      this.recordToolCallEvent(state);
      return;
    }

    this.enqueueWaveCall(state);
  }

  onToolCallUpdate(rawUpdate: Record<string, unknown>): void {
    if (this.turnFinished) {
      return;
    }
    this.flushWave();

    const callId = pickStr(rawUpdate.toolCallId, rawUpdate.id);
    if (!callId || this.settledCallIds.has(callId)) {
      return;
    }

    let state = this.knownToolCalls.get(callId);
    if (!state) {
      this.onToolCall({ ...rawUpdate, toolCallId: callId });
      this.flushWave();
      state = this.knownToolCalls.get(callId);
      if (!state || this.settledCallIds.has(callId)) {
        return;
      }
    } else {
      const nextTitle = pickStr(rawUpdate.title);
      if (nextTitle) {
        state.title = nextTitle;
      }
      const nextKind = pickStr(rawUpdate.kind);
      if (nextKind) {
        state.kind = nextKind;
      }
      const nextStatus = normalizeStatus(rawUpdate.status);
      if (nextStatus) {
        state.status = nextStatus;
      }
      const nextLocations = parseLocations(rawUpdate.locations);
      if (nextLocations) {
        state.locations = nextLocations;
      }
      if (rawUpdate.rawInput !== undefined) {
        state.rawInput = sanitizeJsonValue(rawUpdate.rawInput);
      }
      if (rawUpdate.rawOutput !== undefined) {
        state.rawOutput = sanitizeJsonValue(rawUpdate.rawOutput);
      }
      const nextContent = parseToolContentItems(rawUpdate.content);
      if (nextContent && (nextContent.length > 0 || state.content === undefined)) {
        state.content = nextContent;
      }
    }

    if (state.status === 'completed' || state.status === 'failed') {
      this.settleToolCall(state);
      if (this.openToolCalls.size === 0 && this.deferredChunks.length > 0) {
        this.replayDeferredChunksInNextStep();
      }
      return;
    }

    this.emitLiveToolUpdate(state);
  }

  onPlan(rawPlan: Record<string, unknown>): void {
    if (this.turnFinished) {
      return;
    }
    const rawEntries = Array.isArray(rawPlan.entries) ? rawPlan.entries : [];
    const byContent = new Map<string, 'pending' | 'in_progress' | 'completed'>();
    for (const entry of rawEntries) {
      const rec = asRecord(entry);
      const content = pickStr(rec.content)?.trim();
      if (!content) {
        continue;
      }
      byContent.set(content, mapPlanStatus(rec.status));
    }
    if (byContent.size === 0) {
      return;
    }
    const todos = [...byContent.entries()].map(([content, status]) => ({ content, status }));
    this.options.appendSession('todo/write', { todos });
  }

  onUsageUpdate(sample: AgyUsageUpdateSnapshot): void {
    if (this.turnFinished) {
      return;
    }
    this.pendingOccupancy = sample;
    if (sample.size !== undefined && sample.size > 0 && sample.size !== this.lastContextWindow) {
      this.lastContextWindow = sample.size;
      this.options.appendSession('request/context', {
        provider: 'agy-cli',
        model: this.options.model,
        contextWindow: sample.size,
      });
    }
    if (this.attempt && !this.stepAssistantCommitted) {
      this.pushOccupancyChunk(this.attempt, sample);
    }
  }

  flushBeforePermission(): void {
    this.flushWave();
  }

  flushWave(): void {
    this.clearWaveTimer();
    if (this.waveBuffer.length === 0) {
      return;
    }
    const batch = this.waveBuffer;
    this.waveBuffer = [];

    if (!this.stepOpen) {
      this.openNextStep();
    }
    const attempt = this.ensureAttempt();
    this.closeActiveBlock(attempt);

    for (const call of batch) {
      const argsJson = JSON.stringify(buildToolCallArgs(call));
      const index = attempt.nextBlockIndex++;
      const block: ToolCallBlock = {
        type: 'tool-call',
        id: call.callId,
        name: call.toolName,
        arguments: argsJson,
      };
      this.pushChunk(attempt, { type: 'block-start', index, blockType: 'tool-call' });
      this.pushChunk(attempt, {
        type: 'tool-call-delta',
        index,
        id: call.callId,
        name: call.toolName,
        argumentsDelta: argsJson,
      });
      this.pushChunk(attempt, { type: 'block-end', index, block });
      attempt.blocks.push(block);
    }

    this.flushPendingOccupancy(attempt);
    this.pushChunk(attempt, { type: 'finish', reason: { kind: 'tool-calls' } });
    this.commitAssistantMessage(attempt, { interrupted: false });

    for (const call of batch) {
      this.recordToolCallEvent(call);
    }
  }

  finishSuccess(stopReason?: string, usage?: TokenUsage): void {
    if (this.turnFinished) {
      return;
    }
    this.flushWave();

    for (const openCall of [...this.openToolCalls.values()]) {
      openCall.status = 'completed';
      this.settleToolCall(openCall);
    }

    if (this.deferredChunks.length > 0) {
      this.replayDeferredChunksInNextStep();
    }

    this.turnFinished = true;
    const normalizedUsage = normalizeUsageForDsh(usage);

    if (!this.stepAssistantCommitted) {
      if (this.attempt && (this.attempt.hasVisibleContent || normalizedUsage !== undefined)) {
        this.closeActiveBlock(this.attempt);
        this.flushPendingOccupancy(this.attempt);
        if (normalizedUsage !== undefined) {
          this.pushChunk(this.attempt, {
            type: 'usage',
            usage: normalizedUsage,
            ...(this.pendingOccupancy ? { contextOccupancy: this.pendingOccupancy } : {}),
          });
        }
        const finishKind = stopReason === 'max_tokens' ? 'max-tokens' : 'stop';
        this.pushChunk(this.attempt, { type: 'finish', reason: { kind: finishKind } });
        this.commitAssistantMessage(this.attempt, {
          interrupted: false,
          ...(normalizedUsage !== undefined ? { usage: normalizedUsage } : {}),
        });
      } else if (this.attempt) {
        this.abandonAttempt(this.attempt);
      } else if (normalizedUsage !== undefined && this.stepOpen) {
        const attempt = this.ensureAttempt();
        this.flushPendingOccupancy(attempt);
        this.pushChunk(attempt, {
          type: 'usage',
          usage: normalizedUsage,
          ...(this.pendingOccupancy ? { contextOccupancy: this.pendingOccupancy } : {}),
        });
        this.pushChunk(attempt, { type: 'finish', reason: { kind: 'stop' } });
        this.commitAssistantMessage(attempt, {
          interrupted: false,
          usage: normalizedUsage,
        });
      }
    }

    this.closeCurrentStep();
  }

  finishAborted(): void {
    if (this.turnFinished) {
      return;
    }
    this.clearWaveTimer();
    this.waveBuffer = [];
    this.deferredChunks = [];
    this.turnFinished = true;

    this.settleIncompleteAttemptAsInterrupted();

    for (const openCall of [...this.openToolCalls.values()]) {
      openCall.status = 'failed';
      this.settleToolCall(openCall, {
        isError: true,
        text: 'Interrupted',
        error: { name: 'Interrupted', code: 'interrupted' },
      });
    }

    this.closeCurrentStep();
  }

  finishError(errorMessage: string): void {
    if (this.turnFinished) {
      return;
    }
    this.clearWaveTimer();
    this.waveBuffer = [];
    this.deferredChunks = [];
    this.turnFinished = true;

    this.settleIncompleteAttemptAsInterrupted();

    for (const openCall of [...this.openToolCalls.values()]) {
      openCall.status = 'failed';
      this.settleToolCall(openCall, {
        isError: true,
        text: errorMessage || 'Antigravity turn failed',
        error: { name: 'AcpToolError', code: 'acp_tool_failed', reason: errorMessage || 'Antigravity turn failed' },
      });
    }

    this.closeCurrentStep();
  }

  private handleStreamDelta(delta: DeferredChunk): void {
    if (this.waveBuffer.length > 0) {
      this.flushWave();
    }
    if (this.stepAssistantCommitted) {
      if (this.openToolCalls.size > 0) {
        this.deferredChunks.push(delta);
        return;
      }
      this.closeCurrentStep();
      this.openNextStep();
    }
    if (!this.stepOpen) {
      this.openNextStep();
    }
    this.applyDeltaToCurrentAttempt(delta);
  }

  private applyDeltaToCurrentAttempt(delta: DeferredChunk): void {
    const attempt = this.ensureAttempt();
    this.flushPendingOccupancy(attempt);
    const targetType = delta.kind === 'thought' ? 'reasoning' : 'text';
    if (attempt.activeBlock && attempt.activeBlock.type !== targetType) {
      this.closeActiveBlock(attempt);
    }
    if (!attempt.activeBlock) {
      const index = attempt.nextBlockIndex++;
      attempt.activeBlock = { index, type: targetType, text: '' };
      this.pushChunk(attempt, { type: 'block-start', index, blockType: targetType });
    }
    attempt.activeBlock.text += delta.text;
    if (targetType === 'reasoning') {
      attempt.hasVisibleContent = true;
      this.pushChunk(attempt, { type: 'reasoning-delta', index: attempt.activeBlock.index, text: delta.text });
    } else {
      if (delta.text.trim().length > 0) {
        attempt.hasVisibleContent = true;
      }
      this.pushChunk(attempt, { type: 'text-delta', index: attempt.activeBlock.index, text: delta.text });
    }
  }

  private replayDeferredChunksInNextStep(): void {
    const buffered = this.deferredChunks;
    this.deferredChunks = [];
    this.closeCurrentStep();
    this.openNextStep();
    for (const delta of buffered) {
      this.applyDeltaToCurrentAttempt(delta);
    }
  }

  private enqueueWaveCall(state: AcpToolCallState): void {
    this.waveBuffer.push(state);
    if (this.waveFlushMs <= 0) {
      this.flushWave();
      return;
    }
    if (!this.waveTimer) {
      this.waveTimer = setTimeout(() => {
        this.waveTimer = undefined;
        this.flushWave();
      }, this.waveFlushMs);
      this.waveTimer.unref?.();
    }
  }

  private clearWaveTimer(): void {
    if (this.waveTimer) {
      clearTimeout(this.waveTimer);
      this.waveTimer = undefined;
    }
  }

  private recordToolCallEvent(state: AcpToolCallState): void {
    this.options.appendSession('tool/call', {
      turn: this.options.turn,
      step: this.step,
      callId: state.callId,
      name: state.toolName,
      arguments: JSON.stringify(buildToolCallArgs(state)),
    });
    this.openToolCalls.set(state.callId, state);
    if (state.status === 'completed' || state.status === 'failed') {
      this.settleToolCall(state);
      return;
    }
    this.emitLiveToolUpdate(state);
  }

  private settleToolCall(
    state: AcpToolCallState,
    override?: {
      readonly isError: boolean;
      readonly text: string;
      readonly error?: { readonly name: string; readonly code: string; readonly reason?: string };
    },
  ): void {
    if (this.settledCallIds.has(state.callId)) {
      return;
    }
    this.settledCallIds.add(state.callId);
    this.openToolCalls.delete(state.callId);

    const isError = override?.isError ?? state.status === 'failed';
    const text = override?.text ?? flattenToolResultText(state);
    const errorPayload = override?.error
      ?? (isError
        ? {
            name: 'AcpToolError',
            code: 'acp_tool_failed',
            reason: truncateText(text),
          }
        : undefined);

    this.options.appendSession(
      'tool/result',
      {
        turn: this.options.turn,
        step: this.step,
        message: {
          id: this.createId(),
          role: 'tool',
          source: { kind: 'tool', callId: state.callId },
          toolCallId: state.callId,
          content: [{ type: 'text', text }],
          isError,
        },
        ...(errorPayload ? { error: errorPayload } : {}),
        meta: buildToolMeta(state),
      },
      { surfaceOp: 'append' },
    );
    this.options.onToolClear?.(this.options.sessionId, state.callId);
  }

  private emitLiveToolUpdate(state: AcpToolCallState): void {
    this.options.onToolUpdate?.({
      sessionId: this.options.sessionId,
      callId: state.callId,
      toolName: state.toolName,
      meta: buildToolMeta(state),
    });
  }

  private settleIncompleteAttemptAsInterrupted(): void {
    if (this.stepAssistantCommitted || !this.attempt) {
      return;
    }
    this.closeActiveBlock(this.attempt);
    const visibleBlocks = this.attempt.blocks.filter((b) => b.type === 'text' || b.type === 'reasoning');
    if (visibleBlocks.length > 0 && this.attempt.hasVisibleContent) {
      this.attempt.blocks = visibleBlocks;
      this.commitAssistantMessage(this.attempt, { interrupted: true });
      return;
    }
    this.abandonAttempt(this.attempt);
  }

  private openNextStep(): void {
    this.step += 1;
    this.stepOpen = true;
    this.stepAssistantCommitted = false;
    this.attempt = undefined;
    this.options.appendSession('step/start', {
      turn: this.options.turn,
      step: this.step,
    });
  }

  private closeCurrentStep(): void {
    if (!this.stepOpen) {
      return;
    }
    this.stepOpen = false;
    this.attempt = undefined;
    this.options.appendSession('step/end', {
      turn: this.options.turn,
      step: this.step,
    });
  }

  private ensureAttempt(): AttemptState {
    if (this.attempt) {
      return this.attempt;
    }
    this.attemptCounter += 1;
    const attempt: AttemptState = {
      attemptId: `${this.options.sessionId}:agy:${this.options.turn}:${this.step}:${this.attemptCounter}`,
      turn: this.options.turn,
      step: this.step,
      revision: 1,
      chunkIndex: 0,
      nextBlockIndex: 0,
      activeBlock: undefined,
      blocks: [],
      stream: [],
      hasVisibleContent: false,
      occupancySent: undefined,
    };
    this.attempt = attempt;
    this.options.emitAssistantStream({
      type: 'start',
      attemptId: attempt.attemptId,
      revision: attempt.revision,
      turn: attempt.turn,
      step: attempt.step,
    });
    return attempt;
  }

  private closeActiveBlock(attempt: AttemptState): void {
    if (!attempt.activeBlock) {
      return;
    }
    const { index, type, text } = attempt.activeBlock;
    attempt.activeBlock = undefined;
    const block: TextBlock | ReasoningBlock = { type, text };
    attempt.blocks.push(block);
    this.pushChunk(attempt, { type: 'block-end', index, block });
  }

  private flushPendingOccupancy(attempt: AttemptState): void {
    if (!this.pendingOccupancy) {
      return;
    }
    const prev = attempt.occupancySent;
    const next = this.pendingOccupancy;
    if (prev && prev.used === next.used && prev.size === next.size) {
      return;
    }
    this.pushOccupancyChunk(attempt, next);
  }

  private pushOccupancyChunk(attempt: AttemptState, sample: AgyUsageUpdateSnapshot): void {
    attempt.occupancySent = sample;
    this.pushChunk(attempt, {
      type: 'usage',
      contextOnly: true,
      contextOccupancy: sample,
      usage: { inputTokens: 0, outputTokens: 0 },
    });
  }

  private pushChunk(attempt: AttemptState, chunk: StreamChunk): void {
    const time = this.now();
    const index = attempt.chunkIndex++;
    attempt.revision += 1;
    attempt.stream.push({ time, chunk });
    this.options.emitAssistantStream({
      type: 'chunk',
      attemptId: attempt.attemptId,
      revision: attempt.revision,
      index,
      time,
      chunk,
    });
  }

  private commitAssistantMessage(
    attempt: AttemptState,
    meta: { readonly interrupted: boolean; readonly usage?: TokenUsage },
  ): void {
    const result = this.options.appendSession(
      'assistant/message',
      {
        turn: attempt.turn,
        step: attempt.step,
        message: {
          id: this.createId(),
          role: 'assistant',
          content: attempt.blocks,
          source: {
            kind: 'model',
            provider: 'agy-cli',
            model: this.options.model,
          },
        },
        stream: attempt.stream,
        ...(meta.usage !== undefined ? { usage: meta.usage } : {}),
        ...(meta.interrupted ? { interrupted: true } : {}),
      },
      { surfaceOp: 'append' },
    );
    const seq = result?.seq ?? 0;
    attempt.revision += 1;
    this.stepAssistantCommitted = true;
    this.attempt = undefined;
    this.options.emitAssistantStream({
      type: 'end',
      attemptId: attempt.attemptId,
      revision: attempt.revision,
      index: attempt.chunkIndex,
      outcome: {
        kind: 'committed',
        eventType: 'assistant/message',
        seq,
      },
    });
  }

  private abandonAttempt(attempt: AttemptState): void {
    attempt.revision += 1;
    this.stepAssistantCommitted = true;
    this.attempt = undefined;
    this.options.emitAssistantStream({
      type: 'end',
      attemptId: attempt.attemptId,
      revision: attempt.revision,
      index: attempt.chunkIndex,
      outcome: { kind: 'abandoned' },
    });
  }

  private maybeAppendRequestHeaderAndContext(): void {
    const baseline = this.options.baselineHeader?.config;
    const desiredEffort = this.options.reasoningEffort?.trim() || undefined;
    const headerChanged =
      !baseline
      || baseline.provider !== 'agy-cli'
      || baseline.model !== this.options.model
      || baseline.reasoningEffort !== desiredEffort;

    if (headerChanged) {
      this.options.appendSession('request/header', {
        header: {
          config: {
            provider: 'agy-cli',
            model: this.options.model,
            ...(desiredEffort ? { reasoningEffort: desiredEffort } : {}),
          },
        },
        reason: baseline ? 'change' : 'initial',
      });
    }

    if (this.lastContextWindow !== undefined && this.lastContextWindow > 0) {
      const prev = this.options.baselineContext;
      const contextChanged =
        !prev
        || prev.provider !== 'agy-cli'
        || prev.model !== this.options.model
        || prev.contextWindow !== this.lastContextWindow;
      if (contextChanged) {
        this.options.appendSession('request/context', {
          provider: 'agy-cli',
          model: this.options.model,
          contextWindow: this.lastContextWindow,
        });
      }
    }
  }
}
