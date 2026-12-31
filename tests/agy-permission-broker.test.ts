import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ConfigStore } from '../src/host/config-store.js';
import { createNexusHttpHandler } from '../src/host/http-api.js';
import { AgyPermissionBroker } from '../src/providers/agy-permission-broker.js';
import { CliProviderRegistry } from '../src/providers/cli-llm-adapter.js';
import type { LlmRuntimeLike } from '../src/providers/dsh-llm-types.js';
import type { AgySseEvent } from '../src/shared/agy-acp-types.js';

function createStubLlm(): LlmRuntimeLike {
  return {
    registerAdapter: () => () => {},
  };
}

test('AgyPermissionBroker preserves verbatim options, validates optionId, handles 404, and cancels on abort', async () => {
  const broker = new AgyPermissionBroker();
  const events: AgySseEvent[] = [];
  const off = broker.subscribe((ev) => events.push(ev));

  try {
    const rawParams = {
      sessionId: 'acp-1',
      toolCall: {
        toolCallId: 'tc-1',
        title: 'Run shell',
        kind: 'execute',
        rawInput: { command: 'rm -i foo' },
      },
      options: [
        { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'allow-always', name: 'Always allow', kind: 'allow_always', scope: 'workspace' },
        { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
        { optionId: 'custom-opt', name: 'Custom Action', kind: 'custom_kind' },
      ],
    };

    const permPromise = broker.requestPermission({
      sessionId: 'dsh-1',
      acpSessionId: 'acp-1',
      params: rawParams,
    });

    const snap = broker.getSnapshot('dsh-1');
    assert.equal(snap.permissions.length, 1);
    const req = snap.permissions[0]!;
    assert.deepEqual(
      req.options.map((o) => ({ optionId: o.optionId, name: o.name, kind: o.kind })),
      [
        { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'allow-always', name: 'Always allow', kind: 'allow_always' },
        { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
        { optionId: 'custom-opt', name: 'Custom Action', kind: 'custom_kind' },
      ],
    );
    assert.deepEqual(req.rawParams, rawParams);

    const invalid = broker.respond(req.requestId, { outcome: 'selected', optionId: 'missing' });
    assert.deepEqual(invalid, { ok: false, status: 400, error: 'Invalid optionId for permission request' });

    const ok = broker.respond(req.requestId, { outcome: 'selected', optionId: 'allow-always' });
    assert.deepEqual(ok, { ok: true });
    assert.deepEqual(await permPromise, { outcome: 'selected', optionId: 'allow-always' });

    const dup = broker.respond(req.requestId, { outcome: 'cancelled' });
    assert.equal(dup.ok, false);
    if (!dup.ok) {
      assert.equal(dup.status, 404);
    }

    const ac = new AbortController();
    const abortPromise = broker.requestPermission({
      sessionId: 'dsh-2',
      acpSessionId: 'acp-2',
      params: { toolCall: { title: 'Edit' }, options: [{ optionId: 'a', name: 'Allow', kind: 'allow_once' }] },
      signal: ac.signal,
    });
    ac.abort();
    assert.deepEqual(await abortPromise, { outcome: 'cancelled' });
    assert.equal(broker.getSnapshot('dsh-2').permissions.length, 0);
    assert.ok(events.some((e) => e.type === 'permission_requested'));
    assert.ok(events.some((e) => e.type === 'permission_resolved'));
  } finally {
    off();
    broker.dispose();
  }
});

test('HTTP API exposes AGY permission list, respond, and SSE snapshot/events', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nexus-agy-http-'));
  const broker = new AgyPermissionBroker();
  const registry = new CliProviderRegistry({
    llm: createStubLlm(),
    configStore: new ConfigStore(join(dir, 'config.json')),
    drivers: {
      probeCodex: async () => ({ installed: false, models: [] }),
      probeClaude: async () => ({ installed: false, models: [] }),
      probeAgy: async () => ({ installed: false, models: [] }),
    },
  });
  const server = createServer(createNexusHttpHandler(registry, broker));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}/api/dsh-nexus`;

  const sseAc = new AbortController();
  try {
    const permPromise = broker.requestPermission({
      sessionId: 'dsh-http',
      acpSessionId: 'acp-http',
      params: {
        toolCall: { toolCallId: 'tc-http', title: 'Write file', kind: 'edit' },
        options: [{ optionId: 'ok-once', name: 'Allow once', kind: 'allow_once' }],
      },
    });

    const listRes = await fetch(`${base}/agy/permissions?sessionId=dsh-http`);
    assert.equal(listRes.status, 200);
    const listJson = (await listRes.json()) as { permissions: Array<{ requestId: string }> };
    assert.equal(listJson.permissions.length, 1);
    const requestId = listJson.permissions[0]!.requestId;

    const sseRes = await fetch(`${base}/agy/events?sessionId=dsh-http`, { signal: sseAc.signal });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get('content-type') ?? '', /text\/event-stream/);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    const firstChunk = await reader.read();
    const snapshotText = decoder.decode(firstChunk.value);
    assert.match(snapshotText, /event: snapshot/);
    assert.match(snapshotText, new RegExp(requestId));

    const badRes = await fetch(`${base}/agy/permissions/${encodeURIComponent(requestId)}/respond`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ outcome: 'selected', optionId: 'nope' }),
    });
    assert.equal(badRes.status, 400);

    const okRes = await fetch(`${base}/agy/permissions/${encodeURIComponent(requestId)}/respond`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ outcome: 'selected', optionId: 'ok-once' }),
    });
    assert.equal(okRes.status, 200);
    assert.deepEqual(await permPromise, { outcome: 'selected', optionId: 'ok-once' });

    const secondChunk = await reader.read();
    const resolvedText = decoder.decode(secondChunk.value);
    assert.match(resolvedText, /event: permission_resolved/);
    await reader.cancel();
  } finally {
    sseAc.abort();
    broker.dispose();
    registry.dispose();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});
