import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HostAPI } from '@dsh-plugin/dsh-loader';
import {
  AtomicJsonStore,
  DeadlockDetector,
  FileLeaseManager,
  NexusCoordinator,
  PeerMessageBus,
  ProcessLedger,
} from '../src/core/index.js';
import { buildNexusToolCatalog } from '../src/mcp/tool-catalog.js';
import { extractWritePathsFromToolArgs, jsonSchemaToDshParameterSpec } from '../src/host/index.js';
import { registerNexusProjection } from '../src/host/projection.js';

describe('DSH 0.2.2 宿主工具 Schema、写锁路径与投影契约', () => {
  it('jsonSchemaToDshParameterSpec 转换全部 8 个 nexus_* 工具为合法参数映射表', () => {
    const store = new AtomicJsonStore(join(tmpdir(), `dshn-schema-${Date.now()}`));
    const coordinator = new NexusCoordinator({
      store,
      leaseManager: new FileLeaseManager(),
      deadlockDetector: new DeadlockDetector(),
      messageBus: new PeerMessageBus({ quietWindowMs: 50, maxCollectingMs: 200 }),
      processLedger: new ProcessLedger(store),
      adapters: new Map(),
      getConfig: () => ({
        maxPeers: 8,
        defaultLeaseTtlSec: 600,
        quietWindowMs: 2000,
        maxCollectingMs: 10000,
        canClosePeersPolicy: 'human-only',
        claudePermissionMode: 'default',
      }),
      mcpEndpointBase: () => ({ url: 'http://127.0.0.1:0/mcp/nexus', leaseCheckUrl: 'http://127.0.0.1:0/internal/lease-check' }),
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });

    const catalog = buildNexusToolCatalog(coordinator);
    assert.equal(catalog.length, 8);

    const forbiddenKeywords = new Set(['minimum', 'maximum', 'minItems', 'maxItems', 'minLength', 'maxLength']);
    const checkNoForbidden = (node: unknown, path: string): void => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        node.forEach((entry, idx) => checkNoForbidden(entry, `${path}[${idx}]`));
        return;
      }
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        assert.ok(!forbiddenKeywords.has(k), `不应包含 DSH 不支持的 Schema 关键字 ${path}.${k}`);
        checkNoForbidden(v, `${path}.${k}`);
      }
    };

    for (const tool of catalog) {
      const paramSpec = jsonSchemaToDshParameterSpec(tool.inputSchema);
      assert.equal(typeof paramSpec, 'object');
      assert.ok(!('type' in paramSpec), `${tool.name} 顶层不应保留 type: 'object'`);
      assert.ok(!('properties' in paramSpec), `${tool.name} 顶层不应保留 properties 包裹`);
      checkNoForbidden(paramSpec, tool.name);

      if (tool.name === 'nexus_send') {
        assert.equal(paramSpec.to?.required, true);
        assert.ok(Array.isArray(paramSpec.to?.oneOf));
        assert.equal(paramSpec.message?.required, true);
      }
    }
  });

  it('extractWritePathsFromToolArgs 提取 write/edit file_path 与 apply_patch 补丁路径', () => {
    assert.deepEqual(extractWritePathsFromToolArgs('write', { file_path: 'src/a.ts', content: 'x' }), ['src/a.ts']);
    assert.deepEqual(extractWritePathsFromToolArgs('edit', { file_path: 'src/b.ts' }), ['src/b.ts']);
    assert.deepEqual(extractWritePathsFromToolArgs('write_file', { TargetFile: 'src/c.ts', path: 'src/c.ts' }), [
      'src/c.ts',
    ]);
    assert.deepEqual(
      extractWritePathsFromToolArgs('apply_patch', {
        input: [
          '*** Begin Patch',
          '*** Update File: src/mod/foo.ts',
          '*** Add File: src/mod/bar.ts',
          '*** Move to: src/mod/baz.ts',
          '*** End Patch',
        ].join('\n'),
      }),
      ['src/mod/foo.ts', 'src/mod/bar.ts', 'src/mod/baz.ts'],
    );
  });

  it('registerNexusProjection 使用 stateSchema + wire.viewSchema/view 并支持异步 handle 释放', async () => {
    let capturedDef: Record<string, unknown> | undefined;
    let disposed = false;

    const fakeLoader = {
      services: {
        get(key: string) {
          if (key !== 'sessionProjections') return undefined;
          return {
            register(def: Record<string, unknown>) {
              capturedDef = def;
              const promise = Promise.resolve({
                dispose: async () => {
                  disposed = true;
                },
              });
              return Object.assign(() => {
                disposed = true;
              }, {
                then: promise.then.bind(promise),
              });
            },
          };
        },
      },
    } as unknown as HostAPI;

    const cleanup = await registerNexusProjection(fakeLoader);
    assert.ok(capturedDef);
    assert.equal(capturedDef.key, 'nexusPeer');
    assert.ok('stateSchema' in capturedDef);
    assert.ok(!('schema' in capturedDef));
    const wire = capturedDef.wire as { viewSchema?: unknown; view?: (s: unknown) => unknown } | undefined;
    assert.ok(wire && 'viewSchema' in wire && typeof wire.view === 'function');

    const init = capturedDef.init as () => unknown;
    const apply = capturedDef.apply as (s: unknown, ev: Record<string, unknown>) => unknown;
    let state = init();
    state = apply(state, { type: 'request/context', data: { provider: 'codex', model: 'gpt-5.4' } });
    state = apply(state, { type: 'approval/asked', data: { id: 'appr-1' } });
    assert.deepEqual(wire.view!(state), {
      harness: 'codex',
      model: 'gpt-5.4',
      pendingApprovalCount: 1,
    });

    await cleanup();
    assert.equal(disposed, true);
  });
});
