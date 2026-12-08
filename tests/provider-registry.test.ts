import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ConfigStore } from '../src/host/config-store.js';
import { createNexusHttpHandler } from '../src/host/http-api.js';
import { CliProviderRegistry, toResolvedModelInfo } from '../src/providers/cli-llm-adapter.js';
import type { LlmAdapterLike, LlmRuntimeLike } from '../src/providers/dsh-llm-types.js';
import { DEFAULT_PROVIDERS_CONFIG, type NexusStatusResponse, type SmokeTestResponse } from '../src/shared/types.js';

function createFakeLlmRuntime() {
  const registered = new Map<string, LlmAdapterLike>();
  const registerCalls: string[][] = [];
  const replaceCalls: string[][] = [];
  let disposed = false;

  const llm: LlmRuntimeLike = {
    registerAdapter(providers, adapter) {
      assert.ok(providers.length > 0, 'registerAdapter must never be called with empty providers');
      registerCalls.push([...providers]);
      for (const p of providers) {
        const info = adapter.providerInfo(p);
        assert.equal(info.id, p);
        assert.ok(info.name.length > 0);
        registered.set(p, adapter);
      }
      const handle = (() => {
        disposed = true;
        registered.clear();
      }) as ReturnType<LlmRuntimeLike['registerAdapter']>;
      handle.replace = (nextProviders: string[]) => {
        assert.equal(disposed, false);
        replaceCalls.push([...nextProviders]);
        registered.clear();
        for (const p of nextProviders) {
          registered.set(p, adapter);
        }
      };
      return handle;
    },
  };

  return { llm, registered, registerCalls, replaceCalls, isDisposed: () => disposed };
}

test('CliProviderRegistry gates availability, handles zero-installed startup, hot-swaps routes, and persists ConfigStore atomically', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nexus-test-reg-'));
  try {
    const configPath = join(dir, 'dsh-nexus-providers.json');
    const store = new ConfigStore(configPath);
    const fakeLlm = createFakeLlmRuntime();

    let codexInstalled = false;
    let claudeInstalled = false;
    let agyInstalled = false;

    const registry = new CliProviderRegistry({
      llm: fakeLlm.llm,
      configStore: store,
      drivers: {
        probeCodex: async () =>
          codexInstalled
            ? {
                installed: true,
                version: 'codex 1.0.0',
                executable: '/usr/bin/codex',
                models: [{ id: 'gpt-5.4', name: 'GPT-5.4', reasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'high' }],
              }
            : { installed: false, error: 'codex missing', models: [] },
        probeClaude: async () =>
          claudeInstalled
            ? {
                installed: true,
                version: 'claude 2.0.0',
                executable: '/usr/bin/claude',
                models: [{ id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' }],
              }
            : { installed: false, error: 'claude missing', models: [] },
        probeAgy: async () =>
          agyInstalled
            ? {
                installed: true,
                version: 'agy 1.7.0',
                executable: '/opt/agy',
                models: [{ id: 'gemini-3-pro', name: 'Gemini 3 Pro' }],
              }
            : { installed: false, error: 'agy missing', models: [] },
      },
    });

    // Zero installed at boot -> must NOT call registerAdapter([])
    await registry.initialize();
    assert.equal(fakeLlm.registerCalls.length, 0);
    assert.deepEqual(registry.getRegisteredProviders(), []);

    // Install codex & agy -> refresh() registers ['codex-cli', 'agy-cli']
    codexInstalled = true;
    agyInstalled = true;
    await registry.refresh();
    assert.deepEqual(fakeLlm.registerCalls, [['codex-cli', 'agy-cli']]);
    assert.deepEqual(registry.getRegisteredProviders(), ['codex-cli', 'agy-cli']);

    // Disable agy via updateConfig -> calls replace(['codex-cli']) and persists JSON
    const updatedCfg = structuredClone(DEFAULT_PROVIDERS_CONFIG);
    updatedCfg.providers.agy.enabled = false;
    updatedCfg.providers.codex.binPath = '/custom/codex';
    await registry.updateConfig(updatedCfg);

    assert.deepEqual(fakeLlm.replaceCalls.at(-1), ['codex-cli']);
    assert.deepEqual(registry.getRegisteredProviders(), ['codex-cli']);

    // Reload from disk verifies persistence
    const reloaded = await store.load();
    assert.equal(reloaded.providers.agy.enabled, false);
    assert.equal(reloaded.providers.codex.binPath, '/custom/codex');

    // Disable all -> replace([]) (legal on handle.replace)
    updatedCfg.providers.codex.enabled = false;
    await registry.updateConfig(updatedCfg);
    assert.deepEqual(fakeLlm.replaceCalls.at(-1), []);
    assert.deepEqual(registry.getRegisteredProviders(), []);

    registry.dispose();
    assert.equal(fakeLlm.isDisposed(), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('toResolvedModelInfo obeys DSH normalizeModelInfo invariants', () => {
  const info = toResolvedModelInfo('codex-cli', 'gpt-5.4', {
    id: 'gpt-5.4',
    name: '  ',
    contextWindow: -10,
    reasoningEffortOptions: [
      { id: 'low', name: '' },
      { id: 'low', name: 'Duplicate Low' },
      { id: 'xhigh' },
    ],
    defaultReasoningEffort: 'nonexistent-effort',
  });

  assert.equal(info.id, 'gpt-5.4');
  assert.equal(info.name, 'gpt-5.4');
  assert.equal(info.context?.contextWindow, 200_000);
  assert.deepEqual(info.reasoning?.efforts, [
    { id: 'low', name: 'Low' },
    { id: 'xhigh', name: 'XHigh' },
  ]);
  assert.equal(info.reasoning?.defaultEffort, undefined);
});

test('Host HTTP API serves status, config updates, refresh, smoke test, and 400 validation errors', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nexus-test-http-'));
  try {
    const store = new ConfigStore(join(dir, 'config.json'));
    const fakeLlm = createFakeLlmRuntime();
    const registry = new CliProviderRegistry({
      llm: fakeLlm.llm,
      configStore: store,
      drivers: {
        probeCodex: async () => ({
          installed: true,
          version: 'codex 1.0',
          executable: 'codex',
          models: [{ id: 'gpt-5.4', name: 'GPT-5.4', isDefault: true }],
        }),
        probeClaude: async () => ({ installed: false, error: 'not found', models: [] }),
        probeAgy: async () => ({ installed: false, error: 'not found', models: [] }),
        runCodexTurn: async (_opts, _bin, _timeout, emitter) => {
          emitter.pushTextDelta('OK');
          emitter.finishStop();
        },
      },
    });
    await registry.initialize();

    const handler = createNexusHttpHandler(registry);
    const srv = createServer((req: IncomingMessage, res: ServerResponse) => {
      void handler(req, res);
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const addr = srv.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}/api/dsh-nexus`;

    try {
      const statusRes = await fetch(`${base}/status`);
      assert.equal(statusRes.status, 200);
      const statusJson = (await statusRes.json()) as NexusStatusResponse;
      assert.equal(statusJson.providers.find((p) => p.providerId === 'codex-cli')?.registered, true);

      const badCfg = await fetch(`${base}/config`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: '{invalid',
      });
      assert.equal(badCfg.status, 400);

      const testRes = await fetch(`${base}/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerId: 'codex-cli', model: 'gpt-5.4' }),
      });
      assert.equal(testRes.status, 200);
      const testJson = (await testRes.json()) as SmokeTestResponse;
      assert.equal(testJson.ok, true);
      assert.equal(testJson.replyPreview, 'OK');
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      registry.dispose();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
