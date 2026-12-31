import assert from 'node:assert/strict';
import test from 'node:test';
import { AgyAcpTurnMapper, type AgyAssistantStreamFrame } from '../src/providers/agy-acp-mapper.js';
import type { AgyLiveToolSnapshot } from '../src/shared/agy-acp-types.js';

interface RecordedEvent {
  readonly seq: number;
  readonly type: string;
  readonly data: Record<string, unknown>;
  readonly surfaceOp?: 'append';
}

function createHarness(opts?: {
  baselineHeader?: { config: { provider: string; model: string; reasoningEffort?: string } };
  waveFlushMs?: number;
}) {
  const events: RecordedEvent[] = [];
  const frames: AgyAssistantStreamFrame[] = [];
  const toolUpdates: AgyLiveToolSnapshot[] = [];
  const toolClears: Array<{ sessionId: string; callId: string }> = [];
  let seq = 0;
  let clock = 1_000;
  let idSeq = 0;

  const mapper = new AgyAcpTurnMapper({
    sessionId: 'sess-1',
    turn: 1,
    model: 'gemini-3-pro',
    reasoningEffort: 'high',
    baselineHeader: opts?.baselineHeader,
    waveFlushMs: opts?.waveFlushMs ?? 50,
    now: () => ++clock,
    createId: () => `id-${++idSeq}`,
    appendSession: (type, data, options) => {
      const assigned = seq++;
      events.push({
        seq: assigned,
        type,
        data,
        ...(options?.surfaceOp ? { surfaceOp: options.surfaceOp } : {}),
      });
      return { seq: assigned };
    },
    emitAssistantStream: (frame) => {
      frames.push(frame);
    },
    onToolUpdate: (snapshot) => {
      toolUpdates.push(snapshot);
    },
    onToolClear: (sessionId, callId) => {
      toolClears.push({ sessionId, callId });
    },
  });

  return { mapper, events, frames, toolUpdates, toolClears };
}

test('AgyAcpTurnMapper emits balanced thought+text stream frames and commits before end frame', () => {
  const { mapper, events, frames } = createHarness();
  mapper.beginTurn([{ id: 'u-1', role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }]);
  mapper.onUsageUpdate({ used: 120, size: 100_000 });
  mapper.onThoughtDelta('thinking ');
  mapper.onThoughtDelta('step');
  mapper.onTextDelta('hello ');
  mapper.onTextDelta('world');
  mapper.finishSuccess('end_turn', { inputTokens: 100, outputTokens: 25, cacheReadTokens: 20, cacheWriteTokens: 10 });

  assert.equal(events[0]?.type, 'step/start');
  assert.equal(events[1]?.type, 'user/message');
  assert.equal(events[1]?.surfaceOp, 'append');
  assert.equal(events[2]?.type, 'request/header');
  assert.equal(events[3]?.type, 'request/context');
  assert.deepEqual(events[3]?.data, { provider: 'agy-cli', model: 'gemini-3-pro', contextWindow: 100_000 });

  const assistantEvent = events.find((e) => e.type === 'assistant/message');
  assert.ok(assistantEvent);
  assert.equal(assistantEvent.surfaceOp, 'append');
  assert.deepEqual(assistantEvent.data.usage, {
    inputTokens: 100,
    outputTokens: 25,
    cacheReadTokens: 20,
    cacheWriteTokens: 10,
    totalTokens: 155,
  });
  const content = assistantEvent.data.message as { content: Array<{ type: string; text: string }> };
  assert.deepEqual(content.content, [
    { type: 'reasoning', text: 'thinking step' },
    { type: 'text', text: 'hello world' },
  ]);

  assert.equal(frames[0]?.type, 'start');
  assert.equal(frames[0]?.revision, 1);
  for (let i = 1; i < frames.length; i += 1) {
    assert.equal(frames[i]!.revision, frames[i - 1]!.revision + 1);
  }
  const endFrame = frames.at(-1);
  assert.equal(endFrame?.type, 'end');
  if (endFrame?.type === 'end') {
    assert.deepEqual(endFrame.outcome, {
      kind: 'committed',
      eventType: 'assistant/message',
      seq: assistantEvent.seq,
    });
  }
  assert.equal(events.at(-1)?.type, 'step/end');
});

test('AgyAcpTurnMapper batches parallel tool calls into one assistant/message and steps cleanly', () => {
  const { mapper, events, frames, toolUpdates, toolClears } = createHarness();
  mapper.beginTurn([{ id: 'u-1', role: 'user', content: [{ type: 'text', text: 'inspect' }], source: { kind: 'user' } }]);
  mapper.onThoughtDelta('calling tools');
  mapper.onToolCall({ toolCallId: 'c1', title: 'Read a.ts', kind: 'read', status: 'pending', locations: [{ path: 'a.ts', line: 5 }] });
  mapper.onToolCall({ toolCallId: 'c2', title: 'Run tests', kind: 'execute', status: 'pending', rawInput: { cmd: 'npm test' } });
  mapper.flushWave();

  const assistantMsgs1 = events.filter((e) => e.type === 'assistant/message');
  assert.equal(assistantMsgs1.length, 1);
  const toolCalls = events.filter((e) => e.type === 'tool/call');
  assert.equal(toolCalls.length, 2);
  assert.equal(toolCalls[0]?.data.name, 'acp_read');
  assert.equal(toolCalls[1]?.data.name, 'acp_execute');
  assert.equal(toolUpdates.length, 2);

  mapper.onToolCallUpdate({ toolCallId: 'c1', status: 'in_progress', content: [{ type: 'content', content: { type: 'text', text: 'reading...' } }] });
  assert.equal(toolUpdates.length, 3);
  mapper.onToolCallUpdate({ toolCallId: 'c1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'file body' } }] });
  mapper.onToolCallUpdate({ toolCallId: 'c2', status: 'failed', rawOutput: 'boom' });

  const toolResults = events.filter((e) => e.type === 'tool/result');
  assert.equal(toolResults.length, 2);
  assert.equal(toolResults[0]?.surfaceOp, 'append');
  assert.equal((toolResults[0]?.data.message as { isError: boolean }).isError, false);
  assert.equal((toolResults[1]?.data.message as { isError: boolean }).isError, true);
  assert.ok(toolResults[1]?.data.error);
  assert.equal(toolClears.length, 2);

  mapper.onTextDelta('All done');
  mapper.finishSuccess('end_turn');

  const stepStarts = events.filter((e) => e.type === 'step/start');
  const stepEnds = events.filter((e) => e.type === 'step/end');
  assert.equal(stepStarts.length, 2);
  assert.equal(stepEnds.length, 2);
  const startFrames = frames.filter((f) => f.type === 'start');
  assert.equal(startFrames.length, 2);
  assert.equal(startFrames[0]?.revision, 1);
  assert.equal(startFrames[1]?.revision, 1);
});

test('AgyAcpTurnMapper maps plan updates to deduplicated todo/write and settles open tools on abort', () => {
  const { mapper, events, toolClears } = createHarness();
  mapper.beginTurn([{ id: 'u-1', role: 'user', content: [{ type: 'text', text: 'plan' }], source: { kind: 'user' } }]);
  mapper.onPlan({
    entries: [
      { content: 'Step A', status: 'completed' },
      { content: 'Step B', status: 'in_progress' },
      { content: 'Step A', status: 'pending' },
      { content: '   ', status: 'pending' },
    ],
  });
  const todoEv = events.find((e) => e.type === 'todo/write');
  assert.ok(todoEv);
  assert.deepEqual(todoEv.data.todos, [
    { content: 'Step A', status: 'pending' },
    { content: 'Step B', status: 'in_progress' },
  ]);

  mapper.onTextDelta('partial reply');
  mapper.onToolCall({ toolCallId: 'c-abort', title: 'Long task', kind: 'execute', status: 'in_progress' });
  mapper.flushWave();
  mapper.finishAborted();

  const result = events.find((e) => e.type === 'tool/result');
  assert.ok(result);
  assert.equal((result.data.error as { code: string }).code, 'interrupted');
  assert.equal(toolClears.length, 1);
  assert.equal(events.at(-1)?.type, 'step/end');
});

test('AgyAcpTurnMapper defers premature text until open tools settle and closes unended tools on finishSuccess', () => {
  const { mapper, events } = createHarness();
  mapper.beginTurn([{ id: 'u-1', role: 'user', content: [{ type: 'text', text: 'race' }], source: { kind: 'user' } }]);
  mapper.onToolCall({ toolCallId: 'c-open', title: 'Slow call', kind: 'execute', status: 'in_progress' });
  mapper.flushWave();
  mapper.onTextDelta('early text');
  assert.equal(events.filter((e) => e.type === 'step/start').length, 1);

  mapper.finishSuccess('end_turn');
  assert.equal(events.filter((e) => e.type === 'tool/result').length, 1);
  assert.equal(events.filter((e) => e.type === 'step/start').length, 2);
  assert.equal(events.filter((e) => e.type === 'step/end').length, 2);
  const lastAssistant = events.filter((e) => e.type === 'assistant/message').at(-1);
  assert.ok(lastAssistant);
  const msg = lastAssistant.data.message as { content: Array<{ type: string; text: string }> };
  assert.equal(msg.content[0]?.text, 'early text');
});

test('AgyAcpTurnMapper marks interrupted assistant/message when aborted mid-stream before tool wave flush', () => {
  const { mapper, events, frames } = createHarness();
  mapper.beginTurn([{ id: 'u-1', role: 'user', content: [{ type: 'text', text: 'stop' }], source: { kind: 'user' } }]);
  mapper.onThoughtDelta('partial');
  mapper.onToolCall({ toolCallId: 'c-unflushed', title: 'Wait', kind: 'read', status: 'pending' });
  mapper.finishAborted();

  const assistant = events.find((e) => e.type === 'assistant/message');
  assert.ok(assistant);
  assert.equal(assistant.data.interrupted, true);
  const blocks = (assistant.data.message as { content: Array<{ type: string }> }).content;
  assert.equal(blocks.some((b) => b.type === 'tool-call'), false);
  assert.equal(events.filter((e) => e.type === 'tool/call').length, 0);
  assert.equal(frames.at(-1)?.type, 'end');
  assert.equal(events.at(-1)?.type, 'step/end');
});
