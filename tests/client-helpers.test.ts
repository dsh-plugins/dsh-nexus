import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  NEXUS_MAIN_PANEL_ID,
  NEXUS_RESOURCE_PREFIX,
  extractToolArgsRaw,
  extractToolResultText,
  openNexusSurface,
  parseNexusContentId,
} from '../src/client/client-helpers.js';

describe('client-helpers', () => {
  it('parseNexusContentId decodes valid nexus IDs and ignores overview/invalid inputs', () => {
    assert.equal(parseNexusContentId(undefined), undefined);
    assert.equal(parseNexusContentId('other-scheme://abc'), undefined);
    assert.equal(parseNexusContentId(`${NEXUS_RESOURCE_PREFIX}`), undefined);
    assert.equal(parseNexusContentId(`${NEXUS_RESOURCE_PREFIX}overview`), undefined);
    assert.equal(parseNexusContentId(`${NEXUS_RESOURCE_PREFIX}nx%2F1`), 'nx/1');
    assert.equal(parseNexusContentId(`${NEXUS_RESOURCE_PREFIX}%E0%A4%A`), undefined);
  });

  it('openNexusSurface routes to right-sidebar when session mounted, else falls back to main-panel', () => {
    const calls: string[] = [];
    const resMounted = openNexusSurface({
      nexusId: 'nx-1',
      sidebar: {
        mounted: { getSnapshot: () => 'sess-1' },
        openResource: (addr) => {
          calls.push(`openResource:${addr}`);
        },
      },
      layout: {
        selectPanel: (id) => {
          calls.push(`selectPanel:${id}`);
        },
      },
    });
    assert.equal(resMounted, 'right-sidebar');
    assert.deepEqual(calls, [`openResource:${NEXUS_RESOURCE_PREFIX}nx-1`]);

    calls.length = 0;
    const resUnmounted = openNexusSurface({
      nexusId: 'nx-1',
      sidebar: {
        mounted: { getSnapshot: () => undefined },
        openResource: () => {
          throw new Error('should not call openResource when unmounted');
        },
      },
      layout: {
        selectPanel: (id) => {
          calls.push(`selectPanel:${id}`);
        },
      },
    });
    assert.equal(resUnmounted, 'main-panel');
    assert.deepEqual(calls, [`selectPanel:${NEXUS_MAIN_PANEL_ID}`]);

    calls.length = 0;
    const resThrow = openNexusSurface({
      nexusId: 'nx-1',
      sidebar: {
        openResource: () => {
          throw new Error('no session mounted');
        },
      },
      layout: {
        selectPanel: (id) => {
          calls.push(`selectPanel:${id}`);
        },
      },
    });
    assert.equal(resThrow, 'main-panel');
    assert.deepEqual(calls, [`selectPanel:${NEXUS_MAIN_PANEL_ID}`]);

    calls.length = 0;
    const resPreferGlobal = openNexusSurface({
      nexusId: 'nx-1',
      preferGlobal: true,
      sidebar: {
        mounted: { getSnapshot: () => 'sess-1' },
        openResource: () => {
          calls.push('unexpected');
        },
      },
      layout: {
        selectPanel: (id) => {
          calls.push(`selectPanel:${id}`);
        },
      },
    });
    assert.equal(resPreferGlobal, 'main-panel');
    assert.deepEqual(calls, [`selectPanel:${NEXUS_MAIN_PANEL_ID}`]);

    let warned = '';
    const resNone = openNexusSurface({
      warn: (msg) => {
        warned = msg;
      },
    });
    assert.equal(resNone, 'none');
    assert.match(warned, /sidebarRight/);
  });

  it('extractToolArgsRaw and extractToolResultText tolerate preparing/started/result phases', () => {
    const preparing = { callId: 'c1', name: 'nexus_list_peers', phase: 'preparing' as const };
    assert.equal(extractToolArgsRaw(preparing), undefined);
    assert.equal(extractToolResultText(preparing), undefined);

    const started = { callId: 'c1', name: 'nexus_list_peers', argsRaw: '{"nexusId":"n1"}' };
    assert.equal(extractToolArgsRaw(started), '{"nexusId":"n1"}');
    assert.equal(extractToolResultText(started), undefined);

    const resultWithCall = {
      kind: 'tool-result' as const,
      callId: 'c1',
      call: { name: 'nexus_list_peers', argsRaw: '{}' },
      content: [
        { type: 'text', text: '  hello  ' },
        { type: 'image', text: 'ignored' },
        { type: 'text', text: 'world' },
      ],
      isError: false,
    };
    assert.equal(extractToolArgsRaw(resultWithCall), '{}');
    assert.equal(extractToolResultText(resultWithCall), 'hello\nworld');

    const resultWithoutCall = {
      kind: 'tool-result' as const,
      callId: 'c2',
      call: null,
      content: [],
      isError: true,
    };
    assert.equal(extractToolArgsRaw(resultWithoutCall), undefined);
    assert.equal(extractToolResultText(resultWithoutCall), undefined);
  });
});
