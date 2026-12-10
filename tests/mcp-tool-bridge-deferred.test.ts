import assert from 'node:assert/strict';
import test from 'node:test';
import { BridgeToolServer } from '../src/bridge/mcp-tool-bridge.js';
import {
  buildCodexDynamicToolSpecs,
  parseToolResultMessage,
  toCodexDynamicToolResponse,
  toMcpToolResultPayload,
} from '../src/providers/tool-result-format.js';

test('BridgeToolServer deferred mode supports multi-batch suspended calls, native toolUseId, out-of-order resolution, and image results', async () => {
  const disconnectedIds: string[] = [];
  const bridge = new BridgeToolServer(
    [
      { name: 'read_file', description: 'Read file', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
      { name: 'take_screenshot', description: 'Take screenshot', parameters: { type: 'object', properties: {} } },
    ],
    {
      mode: 'deferred',
      coalesceMs: 30,
      maxCoalesceMs: 100,
      onClientDisconnect: (id) => disconnectedIds.push(id),
    },
  );
  await bridge.start();
  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${bridge.token}`,
  };

  try {
    // Batch 1: two parallel calls with Claude native _meta toolUseId, settled immediately via expectedCallIds
    const batch1Promise = bridge.beginBatch({ expectedCallIds: ['tu_1', 'tu_2'] });
    const req1Promise = fetch(bridge.url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'read_file',
          arguments: { path: 'a.ts' },
          _meta: { 'claudecode/toolUseId': 'tu_1' },
        },
      }),
    });
    const req2Promise = fetch(bridge.url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: {
          name: 'take_screenshot',
          arguments: {},
          _meta: { 'claudecode/toolUseId': 'tu_2' },
        },
      }),
    });

    const batch1 = await batch1Promise;
    assert.deepEqual(
      batch1.map((c) => c.id).sort(),
      ['tu_1', 'tu_2'],
    );
    assert.equal(bridge.hasPendingCalls(), true);
    assert.equal(bridge.isPendingCallAlive('tu_1'), true);
    assert.equal(bridge.isPendingCallAlive('tu_2'), true);

    // Resolve in reverse order (tu_2 first with image, then tu_1 with text)
    assert.equal(
      bridge.resolveToolCall('tu_2', {
        content: [
          { type: 'text', text: 'captured' },
          { type: 'image', data: 'AAAA', mimeType: 'image/png' },
        ],
        isError: false,
      }),
      true,
    );
    assert.equal(
      bridge.resolveToolCall('tu_1', {
        content: [{ type: 'text', text: 'const x = 1;' }],
        isError: false,
      }),
      true,
    );

    const [res1, res2] = await Promise.all([
      req1Promise.then((r) => r.json() as Promise<Record<string, unknown>>),
      req2Promise.then((r) => r.json() as Promise<Record<string, unknown>>),
    ]);
    assert.deepEqual(res1.result, {
      content: [{ type: 'text', text: 'const x = 1;' }],
      isError: false,
    });
    assert.deepEqual(res2.result, {
      content: [
        { type: 'text', text: 'captured' },
        { type: 'image', data: 'AAAA', mimeType: 'image/png' },
      ],
      isError: false,
    });
    assert.equal(bridge.hasPendingCalls(), false);

    // Batch 2 on the SAME persistent BridgeToolServer instance
    const batch2Promise = bridge.beginBatch();
    const req3Promise = fetch(bridge.url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: { name: 'read_file', arguments: { path: 'missing.ts' } },
      }),
    });
    const batch2 = await batch2Promise;
    assert.equal(batch2.length, 1);
    assert.equal(batch2[0].name, 'read_file');

    assert.equal(
      bridge.resolveToolCall(batch2[0].id, {
        content: [{ type: 'text', text: 'ENOENT' }],
        isError: true,
      }),
      true,
    );
    const res3 = (await (await req3Promise).json()) as Record<string, unknown>;
    assert.deepEqual(res3.result, {
      content: [{ type: 'text', text: 'ENOENT' }],
      isError: true,
    });

    // Client abort/disconnect triggers onClientDisconnect
    const batch3Promise = bridge.beginBatch();
    const ac = new AbortController();
    const req4Promise = fetch(bridge.url, {
      method: 'POST',
      headers,
      signal: ac.signal,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 13,
        method: 'tools/call',
        params: { name: 'read_file', arguments: { path: 'slow.ts' }, _meta: { toolUseId: 'tu_drop' } },
      }),
    }).catch(() => {});

    const batch3 = await batch3Promise;
    assert.equal(batch3[0].id, 'tu_drop');
    ac.abort();
    await req4Promise;
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(disconnectedIds, ['tu_drop']);
    assert.equal(bridge.isPendingCallAlive('tu_drop'), false);
    assert.equal(
      bridge.resolveToolCall('tu_drop', { content: [{ type: 'text', text: 'late' }], isError: false }),
      false,
    );
  } finally {
    await bridge.stop();
  }
});

test('tool-result-format maps DSH tool results to Codex dynamicTools and MCP payloads', () => {
  const { specs, dynamicToOriginal } = buildCodexDynamicToolSpecs([
    { name: 'ns:read.file', description: 'Read file', parameters: { properties: { p: { type: 'string' } } } },
    { name: 'run_code', description: 'Run code', parameters: { type: 'object', properties: {} }, deferLoading: true },
  ]);
  assert.equal(specs.length, 2);
  assert.equal(specs[0].type, 'function');
  assert.equal(specs[0].inputSchema.type, 'object');
  assert.equal(dynamicToOriginal.get(specs[0].name), 'ns:read.file');
  assert.equal(specs[1].name, 'run_code');
  assert.equal(specs[1].deferLoading, true);

  const parsed = parseToolResultMessage({
    role: 'tool',
    source: { callId: 'call_42' },
    isError: false,
    content: [
      { type: 'text', text: 'Result OK' },
      { type: 'image', attachment: { id: 'img-1', mediaType: 'image/png' } },
    ],
  });
  assert.equal(parsed.callId, 'call_42');
  assert.equal(parsed.isError, false);
  assert.equal(parsed.text, 'Result OK');
  assert.equal(parsed.images.length, 1);

  const codexResp = toCodexDynamicToolResponse(parsed, [{ base64: 'QUJD', mediaType: 'image/png' }]);
  assert.deepEqual(codexResp, {
    contentItems: [
      { type: 'inputText', text: 'Result OK' },
      { type: 'inputImage', imageUrl: 'data:image/png;base64,QUJD' },
    ],
    success: true,
  });

  const mcpResp = toMcpToolResultPayload(parsed, [{ base64: 'QUJD', mediaType: 'image/png' }]);
  assert.deepEqual(mcpResp, {
    content: [
      { type: 'text', text: 'Result OK' },
      { type: 'image', data: 'QUJD', mimeType: 'image/png' },
    ],
    isError: false,
  });
});
