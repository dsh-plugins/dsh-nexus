import assert from 'node:assert/strict';
import test from 'node:test';
import { BridgeToolServer } from '../src/bridge/mcp-tool-bridge.js';

test('BridgeToolServer enforces bearer auth, serves Streamable HTTP MCP, and coalesces parallel tool calls', async () => {
  const bridge = new BridgeToolServer(
    [
      {
        name: 'read_file',
        description: 'Read a file',
        parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      },
      {
        name: 'run_code',
        description: 'Run code in PTC sandbox',
        parameters: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] },
      },
    ],
    { coalesceMs: 50, maxCoalesceMs: 120 },
  );

  await bridge.start();
  try {
    const unauth = await fetch(bridge.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
    });
    assert.equal(unauth.status, 401);

    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${bridge.token}`,
    };

    const initResp = await fetch(bridge.url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    assert.equal(initResp.status, 200);
    const initJson = (await initResp.json()) as { result: { serverInfo: { name: string } } };
    assert.equal(initJson.result.serverInfo.name, 'dsh_bridge');

    const listResp = await fetch(bridge.url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    });
    const listJson = (await listResp.json()) as { result: { tools: Array<{ name: string }> } };
    assert.deepEqual(
      listJson.result.tools.map((t) => t.name),
      ['read_file', 'run_code'],
    );

    // Strip standard MCP prefixes back to original DSH tool name
    assert.equal(bridge.resolveOriginalToolName('mcp__dsh_bridge__run_code'), 'run_code');

    const waitPromise = bridge.waitForCapturedCalls();
    const call1 = fetch(bridge.url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'mcp__dsh_bridge__read_file', arguments: { path: 'a.txt' } },
      }),
    });
    const call2 = fetch(bridge.url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'run_code', arguments: { code: 'console.log(1)' } },
      }),
    });

    const captured = await waitPromise;
    assert.equal(captured.length, 2);
    assert.equal(captured[0].name, 'read_file');
    assert.equal(captured[0].arguments, '{"path":"a.txt"}');
    assert.equal(captured[1].name, 'run_code');
    assert.equal(captured[1].arguments, '{"code":"console.log(1)"}');

    const [r1, r2] = await Promise.all([call1, call2]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    const r1Json = (await r1.json()) as { result: { isError: boolean; content: Array<{ text: string }> } };
    assert.equal(r1Json.result.isError, true);
    assert.match(r1Json.result.content[0].text, /DSH_TOOL_HANDOFF/);
  } finally {
    await bridge.stop();
  }
});

test('BridgeToolServer maps non-safe DSH tool names deterministically back to original name', async () => {
  const bridge = new BridgeToolServer([
    {
      name: 'workspace.read/v2',
      description: 'Dotted/slashed tool name',
      parameters: { type: 'object', properties: {} },
    },
  ]);
  await bridge.start();
  try {
    const resp = await fetch(bridge.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${bridge.token}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    const json = (await resp.json()) as { result: { tools: Array<{ name: string }> } };
    const bridgedName = json.result.tools[0].name;
    assert.match(bridgedName, /^[a-zA-Z0-9_-]{1,64}$/);
    assert.equal(bridge.resolveOriginalToolName(bridgedName), 'workspace.read/v2');

    const captured = bridge.recordExternalCapture([
      { id: 'ext-1', name: `mcp__dsh_bridge__${bridgedName}`, arguments: { ok: true } },
    ]);
    assert.equal(captured.length, 1);
    assert.equal(captured[0].name, 'workspace.read/v2');
    assert.equal(captured[0].arguments, '{"ok":true}');
  } finally {
    await bridge.stop();
  }
});
