import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  CUSTOM_MODEL_OPTION,
  HARNESS_ORDER,
  NEXUS_MAIN_PANEL_ID,
  NEXUS_RESOURCE_PREFIX,
  computeEdgeSegment,
  extractToolArgsRaw,
  extractToolResultText,
  formatHarnessOptionLabel,
  formatHarnessShortName,
  formatModelOptionLabel,
  formatPeerStatusLabel,
  formatReasoningEffortLabel,
  formatReasoningEffortShortLabel,
  formatTaskStatusLabel,
  formatToolDisplayTitle,
  groupModelsByProvider,
  isHarnessSelectable,
  openNexusSurface,
  parseNexusContentId,
  resolveDefaultSelectableHarness,
  resolveModelEffortState,
} from '../src/client/client-helpers.js';
import type { HarnessAvailability, HarnessModelCatalog } from '../src/protocol/types.js';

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

  it('harness availability helpers disable missing CLIs and resolve an available fallback', () => {
    assert.deepEqual(HARNESS_ORDER, ['dsh-native', 'codex', 'agy-acp', 'claude-code']);

    // 未完成探测前：仅 dsh-native 默认可选，外部 CLI 不可选或未就绪时不选作默认
    assert.equal(isHarnessSelectable('dsh-native', []), true);
    assert.equal(isHarnessSelectable('codex', []), false);
    assert.equal(resolveDefaultSelectableHarness('codex', []), 'dsh-native');

    const probed: HarnessAvailability[] = [
      { harness: 'dsh-native', available: true },
      { harness: 'codex', available: false, diagnostics: { error: 'codex CLI not found' } },
      { harness: 'agy-acp', available: true, version: '1.2.3' },
      { harness: 'claude-code', available: false, diagnostics: { error: 'claude CLI not found' } },
    ];

    assert.equal(isHarnessSelectable('dsh-native', probed), true);
    assert.equal(isHarnessSelectable('codex', probed), false);
    assert.equal(isHarnessSelectable('agy-acp', probed), true);
    assert.equal(isHarnessSelectable('claude-code', probed), false);

    assert.equal(resolveDefaultSelectableHarness('codex', probed), 'dsh-native');
    assert.equal(resolveDefaultSelectableHarness('agy-acp', probed), 'agy-acp');
    assert.equal(
      resolveDefaultSelectableHarness('dsh-native', [
        { harness: 'dsh-native', available: false },
        { harness: 'agy-acp', available: true },
      ]),
      'agy-acp',
    );

    assert.match(formatHarnessOptionLabel('dsh-native', probed), /DeepSeek/);
    assert.match(formatHarnessOptionLabel('codex', probed), /未安装 CLI（不可选）/);
    assert.match(formatHarnessOptionLabel('claude-code', probed), /未安装 CLI（不可选）/);
    assert.match(formatHarnessOptionLabel('agy-acp', probed), /1\.2\.3/);
  });

  it('model formatting, provider grouping, and reasoning effort state helpers work cleanly', () => {
    assert.equal(formatReasoningEffortLabel('high'), '高 (high)');
    assert.equal(formatReasoningEffortLabel('xhigh'), '极高 (xhigh)');
    assert.equal(
      formatReasoningEffortLabel({ id: 'xhigh', name: 'Extra' }),
      'Extra (xhigh)',
    );
    assert.equal(formatReasoningEffortLabel('custom-tier'), 'custom-tier');

    const catalog: HarnessModelCatalog = {
      harness: 'dsh-native',
      defaultModelId: 'prov-a/reasoner',
      defaultReasoningEffort: 'medium',
      source: 'live',
      models: [
        {
          id: 'prov-a/reasoner',
          name: 'Reasoner',
          provider: 'Provider A',
          isDefault: true,
          reasoningEfforts: ['low', 'medium', 'high'],
          reasoningEffortOptions: [
            { id: 'low', name: 'Low' },
            { id: 'medium', name: 'Medium' },
            { id: 'high', name: 'High' },
          ],
          defaultReasoningEffort: 'medium',
        },
        {
          id: 'prov-b/fast',
          name: 'Fast',
          provider: 'Provider B',
        },
      ],
    };

    assert.equal(formatModelOptionLabel(catalog.models[0]!), 'Reasoner · prov-a/reasoner（默认）');
    assert.equal(
      formatModelOptionLabel({ id: 'gpt-5.4', name: 'gpt-5.4' }),
      'gpt-5.4',
    );

    const grouped = groupModelsByProvider(catalog.models);
    assert.equal(grouped.grouped, true);
    assert.deepEqual(
      grouped.groups.map((g) => [g.provider, g.models.map((m) => m.id)]),
      [
        ['Provider A', ['prov-a/reasoner']],
        ['Provider B', ['prov-b/fast']],
      ],
    );

    const flat = groupModelsByProvider([{ id: 'gpt-5.4', name: 'GPT-5.4' }]);
    assert.equal(flat.grouped, false);
    assert.equal(flat.groups[0]?.models.length, 1);

    // Default model selection resolves default model's reasoning efforts & default effort
    const defaultState = resolveModelEffortState(catalog, '');
    assert.equal(defaultState.activeModel?.id, 'prov-a/reasoner');
    assert.deepEqual(defaultState.options.map((o) => o.id), ['low', 'medium', 'high']);
    assert.equal(defaultState.defaultEffort, 'medium');

    // Selecting a model without reasoning efforts disables effort dropdown
    const noEffortState = resolveModelEffortState(catalog, 'prov-b/fast');
    assert.equal(noEffortState.activeModel?.id, 'prov-b/fast');
    assert.deepEqual(noEffortState.options, []);

    // Custom model merges unique effort options across catalog models
    const customState = resolveModelEffortState(catalog, CUSTOM_MODEL_OPTION);
    assert.equal(customState.activeModel, undefined);
    assert.deepEqual(customState.options.map((o) => o.id), ['low', 'medium', 'high']);
    assert.equal(customState.defaultEffort, 'medium');
  });

  it('display formatters and topology edge geometry helpers produce expected values', () => {
    assert.equal(formatHarnessShortName('dsh-native'), 'DeepSeek');
    assert.equal(formatHarnessShortName('codex'), 'Codex');
    assert.equal(formatHarnessShortName('agy-acp'), 'Antigravity');
    assert.equal(formatHarnessShortName('claude-code'), 'Claude');

    assert.equal(formatPeerStatusLabel('running'), '运行中');
    assert.equal(formatPeerStatusLabel('idle'), '空闲');
    assert.equal(formatPeerStatusLabel('waiting_approval'), '待审批');
    assert.equal(formatPeerStatusLabel('error'), '异常');
    assert.equal(formatPeerStatusLabel('initializing'), '启动中');
    assert.equal(formatPeerStatusLabel('closed'), '已归档');
    assert.equal(formatPeerStatusLabel('custom-state'), 'custom-state');

    assert.equal(formatReasoningEffortShortLabel('xhigh'), '极高');
    assert.equal(formatReasoningEffortShortLabel({ id: 'xhigh', name: 'Ultra High' }), 'Ultra High');
    assert.equal(formatReasoningEffortShortLabel('custom-effort'), 'custom-effort');

    assert.equal(formatTaskStatusLabel('open'), '待处理');
    assert.equal(formatTaskStatusLabel('in_progress'), '进行中');
    assert.equal(formatTaskStatusLabel('done'), '已完成');
    assert.equal(formatTaskStatusLabel('blocked'), '已阻塞');
    assert.equal(formatTaskStatusLabel('other'), 'other');

    assert.equal(formatToolDisplayTitle('nexus_spawn_peer'), '添加平级节点');
    assert.equal(formatToolDisplayTitle('nexus_fork_peer'), '分叉节点上下文');
    assert.equal(formatToolDisplayTitle('unknown_tool'), 'unknown_tool');

    // Overlapping or nearly touching nodes yield null
    assert.equal(computeEdgeSegment({ x: 100, y: 100 }, { x: 100, y: 100 }, 26), null);
    assert.equal(computeEdgeSegment({ x: 100, y: 100 }, { x: 140, y: 100 }, 26), null);

    // Straight segment shortens both endpoints outside nodeRadius + 5
    const straight = computeEdgeSegment({ x: 0, y: 0 }, { x: 100, y: 0 }, 26);
    assert.ok(straight);
    assert.equal(straight.x1, 31);
    assert.equal(straight.y1, 0);
    assert.equal(straight.x2, 69);
    assert.equal(straight.y2, 0);
    assert.equal(straight.d, 'M 31 0 L 69 0');

    // Curved bidirectional segment offsets perpendicular normal
    const curved = computeEdgeSegment({ x: 0, y: 0 }, { x: 100, y: 0 }, 26, 18);
    assert.ok(curved);
    assert.equal(curved.d, 'M 31 0 Q 50 18 69 0');
  });
});
