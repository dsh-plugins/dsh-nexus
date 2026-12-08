import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyStopSequences,
  createStopSequenceFilter,
  serializeGenerateOptions,
} from '../src/providers/prompt-serializer.js';

test('serializeGenerateOptions handles single user prompt without XML wrappers', () => {
  const res = serializeGenerateOptions({
    provider: 'codex-cli',
    model: 'gpt-5.4',
    system: 'Be concise.',
    messages: [{ role: 'user', content: 'Hello world' }],
  });

  assert.equal(res.hasTools, false);
  assert.equal(res.systemPrompt, 'Be concise.');
  assert.equal(res.userPrompt, 'Hello world');
});

test('serializeGenerateOptions appends tool bridge directive iff tools are supplied', () => {
  const res = serializeGenerateOptions({
    provider: 'claude-cli',
    model: 'claude-sonnet-4-6',
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'System rule A' }] },
      { role: 'user', content: [{ type: 'text', text: 'Inspect package.json' }] },
    ],
    tools: [
      {
        name: 'read_file',
        description: 'Read a workspace file',
        parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      },
    ],
  });

  assert.equal(res.hasTools, true);
  assert.match(res.systemPrompt, /System rule A/);
  assert.match(res.systemPrompt, /dsh_bridge/);
  assert.equal(res.userPrompt, 'Inspect package.json');
});

test('serializeGenerateOptions renders multi-turn developer, assistant tool-calls, tool results, images, and files while skipping old reasoning', () => {
  const res = serializeGenerateOptions({
    provider: 'agy-cli',
    model: 'gemini-3-pro',
    messages: [
      { role: 'system', content: 'Root instructions' },
      {
        role: 'developer',
        content: [
          { type: 'tool-addition', toolName: 'run_code' },
          { type: 'tool-removal', toolName: 'legacy_exec' },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Please analyze these attachments.' },
          { type: 'image', attachment: { filename: 'shot.png', mediaType: 'image/png', path: '/tmp/shot.png' } },
          { type: 'file', attachment: { filename: 'data.csv', bytes: 42, path: '/tmp/data.csv' } },
        ],
      },
      {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'INTERNAL_THOUGHT_SHOULD_BE_OMITTED' },
          { type: 'text', text: 'Let me inspect package.json first.' },
          { type: 'tool-call', id: 'call_1', name: 'read_file', arguments: '{"path":"package.json"}' },
        ],
      },
      {
        role: 'tool',
        source: { kind: 'tool', callId: 'call_1' },
        content: [{ type: 'text', text: '{"name":"demo"}' }],
      },
    ],
  });

  assert.equal(res.systemPrompt, 'Root instructions');
  assert.doesNotMatch(res.userPrompt, /INTERNAL_THOUGHT_SHOULD_BE_OMITTED/);
  assert.match(res.userPrompt, /<developer>\n\[Tool enabled: run_code\]\n\[Tool disabled: legacy_exec\]\n<\/developer>/);
  assert.match(res.userPrompt, /\[Image attachment: shot\.png \(image\/png, path=\/tmp\/shot\.png\)\]/);
  assert.match(res.userPrompt, /\[File attachment: data\.csv \(42 bytes, path=\/tmp\/data\.csv\)\]/);
  assert.match(res.userPrompt, /<tool_call id="call_1" name="read_file">\{"path":"package\.json"\}<\/tool_call>/);
  assert.match(res.userPrompt, /<tool_result call_id="call_1" is_error="false">\n\{"name":"demo"\}\n<\/tool_result>/);
  assert.match(res.userPrompt, /Continue as the assistant responding/);
});

test('applyStopSequences and createStopSequenceFilter cleanly truncate across chunk boundaries', () => {
  const staticCheck = applyStopSequences('abc STOP def', ['XYZ', 'STOP']);
  assert.deepEqual(staticCheck, { truncated: true, text: 'abc ', matchedStop: 'STOP' });

  const filter = createStopSequenceFilter(['STOP', 'END']);
  const out: string[] = [];
  let hit = false;
  for (const part of ['Hel', 'lo S', 'TO', 'P world']) {
    const r = filter.push(part);
    if (r.emit) out.push(r.emit);
    if (r.hitStop) {
      hit = true;
      break;
    }
  }
  assert.equal(hit, true);
  assert.equal(out.join(''), 'Hello ');
});
