import assert from 'node:assert/strict';
import test from 'node:test';
import type { StreamChunk } from '../src/providers/dsh-llm-types.js';
import { StreamChunkChannel } from '../src/providers/stream-emitter.js';

async function collectChunks(channel: StreamChunkChannel): Promise<StreamChunk[]> {
  const out: StreamChunk[] = [];
  for await (const chunk of channel) {
    out.push(chunk);
  }
  return out;
}

test('StreamChunkChannel emits ordered block-start/delta/block-end, usage, and finish', async () => {
  const channel = new StreamChunkChannel();
  channel.pushReasoningDelta('step 1 ');
  channel.pushReasoningDelta('step 2');
  channel.pushTextDelta('final ');
  channel.pushTextDelta('answer');
  channel.setUsage({ inputTokens: 12, outputTokens: 8, reasoningTokens: 4 });
  channel.finishStop();

  const chunks = await collectChunks(channel);
  assert.deepEqual(chunks, [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 0, text: 'step 1 ' },
    { type: 'reasoning-delta', index: 0, text: 'step 2' },
    { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'step 1 step 2' } },
    { type: 'block-start', index: 1, blockType: 'text' },
    { type: 'text-delta', index: 1, text: 'final ' },
    { type: 'text-delta', index: 1, text: 'answer' },
    { type: 'block-end', index: 1, block: { type: 'text', text: 'final answer' } },
    { type: 'usage', usage: { inputTokens: 12, outputTokens: 8, reasoningTokens: 4 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]);
});

test('StreamChunkChannel converts empty stop into EMPTY_RESPONSE error', async () => {
  const channel = new StreamChunkChannel();
  channel.finishStop();

  const chunks = await collectChunks(channel);
  assert.equal(chunks.length, 1);
  assert.deepEqual(chunks[0], {
    type: 'finish',
    reason: {
      kind: 'error',
      failure: {
        code: 'EMPTY_RESPONSE',
        message: 'CLI model completed with no output content',
      },
    },
  });
});

test('StreamChunkChannel emits tool-call blocks cleanly and makes terminal finish idempotent', async () => {
  const channel = new StreamChunkChannel();
  channel.pushReasoningDelta('checking files');
  channel.emitToolCalls([
    { id: 'c1', name: 'read_file', arguments: '{"path":"README.md"}' },
    { id: 'c2', name: 'run_code', arguments: '{"code":"1+1"}' },
  ]);
  channel.finishToolCalls();
  channel.finishError('TRANSPORT', 'ignored second terminal');

  const chunks = await collectChunks(channel);
  const finishes = chunks.filter((c) => c.type === 'finish');
  assert.equal(finishes.length, 1);
  assert.deepEqual(finishes[0], { type: 'finish', reason: { kind: 'tool-calls' } });
  const toolEnds = chunks.filter((c) => c.type === 'block-end' && c.block.type === 'tool-call');
  assert.equal(toolEnds.length, 2);
});
