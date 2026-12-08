import type {
  HarnessAvailability,
  HarnessId,
  HarnessModelCatalog,
  HarnessModelInfo,
  ReasoningEffortOption,
} from '../protocol/types.js';

export const NEXUS_RESOURCE_PREFIX = 'dsh-resource://dsh-nexus/';
export const NEXUS_MAIN_PANEL_ID = 'dsh-nexus';
export const HARNESS_ORDER: readonly HarnessId[] = ['dsh-native', 'codex', 'agy-acp', 'claude-code'];
export const CUSTOM_MODEL_OPTION = '__custom__';

const REASONING_EFFORT_LABELS: Record<string, string> = {
  none: '关闭 (none)',
  minimal: '极低 (minimal)',
  low: '低 (low)',
  medium: '中 (medium)',
  high: '高 (high)',
  xhigh: '极高 (xhigh)',
  max: '极限 (max)',
  ultra: '极致 (ultra)',
};

const REASONING_EFFORT_SHORT_LABELS: Record<string, string> = {
  none: '关闭',
  minimal: '极低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '极限',
  ultra: '极致',
};

const TOOL_DISPLAY_TITLES: Record<string, string> = {
  nexus_list_peers: '查看协作节点',
  nexus_spawn_peer: '添加平级节点',
  nexus_fork_peer: '分叉节点上下文',
  nexus_send: '发送协作消息',
  nexus_wait: '等待节点完成',
  nexus_read_peer: '读取节点记录',
  nexus_board: '操作共享黑板',
  nexus_control_peer: '控制节点状态',
};

export function formatHarnessShortName(id: HarnessId): string {
  switch (id) {
    case 'dsh-native':
      return 'DeepSeek';
    case 'codex':
      return 'Codex';
    case 'agy-acp':
      return 'Antigravity';
    case 'claude-code':
      return 'Claude';
    default:
      return id;
  }
}

export function formatPeerStatusLabel(status: string): string {
  switch (status) {
    case 'running':
      return '运行中';
    case 'idle':
      return '空闲';
    case 'waiting_approval':
      return '待审批';
    case 'error':
      return '异常';
    case 'initializing':
      return '启动中';
    case 'closed':
      return '已归档';
    default:
      return status;
  }
}

export function formatReasoningEffortShortLabel(effort: string | ReasoningEffortOption): string {
  const id = typeof effort === 'string' ? effort : effort.id;
  const customName = typeof effort === 'string' ? undefined : effort.name?.trim();
  if (customName && customName.toLowerCase() !== id.toLowerCase()) {
    return customName;
  }
  return REASONING_EFFORT_SHORT_LABELS[id.toLowerCase()] ?? id;
}

export function formatTaskStatusLabel(status: string): string {
  switch (status) {
    case 'open':
      return '待处理';
    case 'in_progress':
      return '进行中';
    case 'done':
      return '已完成';
    case 'blocked':
      return '已阻塞';
    default:
      return status;
  }
}

export function formatToolDisplayTitle(toolName: string): string {
  return TOOL_DISPLAY_TITLES[toolName] ?? toolName;
}

export function computeEdgeSegment(
  from: { x: number; y: number },
  to: { x: number; y: number },
  nodeRadius: number,
  curveOffset = 0,
): { d: string; x1: number; y1: number; x2: number; y2: number } | null {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dist = Math.hypot(dx, dy);
  if (dist <= nodeRadius * 2 + 4) {
    return null;
  }
  const ux = dx / dist;
  const uy = dy / dist;
  const nx = -uy;
  const ny = ux;
  const pad = nodeRadius + 5;
  const x1 = Number((from.x + ux * pad).toFixed(1));
  const y1 = Number((from.y + uy * pad).toFixed(1));
  const x2 = Number((to.x - ux * pad).toFixed(1));
  const y2 = Number((to.y - uy * pad).toFixed(1));
  if (curveOffset !== 0) {
    const cx = Number(((x1 + x2) / 2 + nx * curveOffset).toFixed(1));
    const cy = Number(((y1 + y2) / 2 + ny * curveOffset).toFixed(1));
    return {
      d: `M ${x1} ${y1} Q ${cx} ${cy} ${x2} ${y2}`,
      x1,
      y1,
      x2,
      y2,
    };
  }
  return {
    d: `M ${x1} ${y1} L ${x2} ${y2}`,
    x1,
    y1,
    x2,
    y2,
  };
}

export function formatReasoningEffortLabel(effort: string | ReasoningEffortOption): string {
  const id = typeof effort === 'string' ? effort : effort.id;
  const customName = typeof effort === 'string' ? undefined : effort.name?.trim();
  if (customName && customName.toLowerCase() !== id.toLowerCase()) {
    return `${customName} (${id})`;
  }
  return REASONING_EFFORT_LABELS[id.toLowerCase()] ?? id;
}

export function formatModelOptionLabel(model: HarnessModelInfo): string {
  return `${model.name}${model.name !== model.id ? ` · ${model.id}` : ''}${model.isDefault ? '（默认）' : ''}`;
}

export function groupModelsByProvider(models: readonly HarnessModelInfo[]): {
  grouped: boolean;
  groups: Array<{ provider: string; models: HarnessModelInfo[] }>;
} {
  const hasProviders = models.some((m) => Boolean(m.provider && m.provider.trim()));
  if (!hasProviders) {
    return {
      grouped: false,
      groups: [{ provider: '', models: [...models] }],
    };
  }
  const byProvider = new Map<string, HarnessModelInfo[]>();
  for (const model of models) {
    const key = model.provider?.trim() || '其他';
    const list = byProvider.get(key) ?? [];
    list.push(model);
    byProvider.set(key, list);
  }
  return {
    grouped: true,
    groups: [...byProvider.entries()].map(([provider, items]) => ({
      provider,
      models: items,
    })),
  };
}

function extractModelEffortOptions(model: HarnessModelInfo): ReasoningEffortOption[] {
  if (model.reasoningEffortOptions && model.reasoningEffortOptions.length > 0) {
    return [...model.reasoningEffortOptions];
  }
  if (model.reasoningEfforts && model.reasoningEfforts.length > 0) {
    return model.reasoningEfforts.map((id) => ({ id }));
  }
  return [];
}

function mergeUniqueEffortOptions(models: readonly HarnessModelInfo[]): ReasoningEffortOption[] {
  const seen = new Set<string>();
  const out: ReasoningEffortOption[] = [];
  for (const model of models) {
    for (const opt of extractModelEffortOptions(model)) {
      if (seen.has(opt.id)) continue;
      seen.add(opt.id);
      out.push(opt);
    }
  }
  return out;
}

export function resolveModelEffortState(
  catalog: HarnessModelCatalog | undefined,
  selectedModelValue: string,
): {
  activeModel?: HarnessModelInfo;
  options: ReasoningEffortOption[];
  defaultEffort?: string;
} {
  if (!catalog) {
    return { activeModel: undefined, options: [], defaultEffort: undefined };
  }

  if (selectedModelValue === CUSTOM_MODEL_OPTION) {
    return {
      activeModel: undefined,
      options: mergeUniqueEffortOptions(catalog.models),
      defaultEffort: catalog.defaultReasoningEffort,
    };
  }

  if (selectedModelValue === '') {
    const defaultModel =
      (catalog.defaultModelId ? catalog.models.find((m) => m.id === catalog.defaultModelId) : undefined)
      ?? catalog.models.find((m) => m.isDefault);
    if (defaultModel) {
      return {
        activeModel: defaultModel,
        options: extractModelEffortOptions(defaultModel),
        defaultEffort: defaultModel.defaultReasoningEffort ?? catalog.defaultReasoningEffort,
      };
    }
    return {
      activeModel: undefined,
      options: mergeUniqueEffortOptions(catalog.models),
      defaultEffort: catalog.defaultReasoningEffort,
    };
  }

  const found = catalog.models.find((m) => m.id === selectedModelValue);
  if (!found) {
    return { activeModel: undefined, options: [], defaultEffort: undefined };
  }
  return {
    activeModel: found,
    options: extractModelEffortOptions(found),
    defaultEffort: found.defaultReasoningEffort ?? catalog.defaultReasoningEffort,
  };
}

export function isHarnessSelectable(id: HarnessId, harnesses: readonly HarnessAvailability[]): boolean {
  const probe = harnesses.find((h) => h.harness === id);
  return probe ? Boolean(probe.available) : id === 'dsh-native';
}

export function formatHarnessOptionLabel(id: HarnessId, harnesses: readonly HarnessAvailability[]): string {
  const probe = harnesses.find((h) => h.harness === id);
  const base =
    id === 'dsh-native'
      ? 'DeepSeek 原生 (dsh-native)'
      : id === 'codex'
        ? 'OpenAI Codex CLI (codex)'
        : id === 'agy-acp'
          ? 'Google Antigravity CLI (agy)'
          : 'Anthropic Claude Code CLI (claude)';
  if (!probe) {
    return id === 'dsh-native' ? base : `${base} · 检测 CLI 中…`;
  }
  if (!probe.available) {
    return `${base} · 未安装 CLI（不可选）`;
  }
  if (id !== 'dsh-native' && probe.version) {
    return `${base} (${probe.version})`;
  }
  return base;
}

export function resolveDefaultSelectableHarness(
  preferred: HarnessId | undefined,
  harnesses: readonly HarnessAvailability[],
): HarnessId {
  if (preferred && isHarnessSelectable(preferred, harnesses)) {
    return preferred;
  }
  const firstAvailable = HARNESS_ORDER.find((id) => isHarnessSelectable(id, harnesses));
  return firstAvailable ?? 'dsh-native';
}

export interface SidebarRightLike {
  mounted?: { getSnapshot(): unknown };
  openResource(address: string, options?: { kind?: string; preferNewPane?: boolean }): void;
}

export interface LayoutLike {
  selectPanel?(panelId: string | null): void;
}

export interface ToolBlockPreparingLike {
  callId: string;
  name: string;
  phase: 'preparing';
}

export interface ToolBlockStartedLike {
  callId: string;
  name: string;
  argsRaw: string;
}

export interface ToolBlockResultLike {
  kind: 'tool-result';
  callId: string;
  call: { name: string; argsRaw: string } | null;
  content?: ReadonlyArray<{ type: string; text?: string }>;
  isError: boolean;
}

export type ToolBlockLike = ToolBlockPreparingLike | ToolBlockStartedLike | ToolBlockResultLike;

/**
 * 解析右侧栏 tab 的 `contentId`（`dsh-resource://dsh-nexus/<nexusId>`），
 * 返回解码后的 `nexusId`；若为 `'overview'`、空串、前缀不匹配或 URI 非法则返回 `undefined`。
 */
export function parseNexusContentId(contentId: string | undefined): string | undefined {
  if (!contentId || !contentId.startsWith(NEXUS_RESOURCE_PREFIX)) {
    return undefined;
  }
  const raw = contentId.slice(NEXUS_RESOURCE_PREFIX.length);
  if (!raw) {
    return undefined;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return undefined;
  }
  if (!decoded || decoded === 'overview') {
    return undefined;
  }
  return decoded;
}

/**
 * 打开 Nexus 协同面板：
 * - 当未强制要求全局面板且存在已挂载会话时，优先通过 `sidebarRight.openResource` 在当前会话右侧栏打开；
 * - 若当前无挂载会话或 `openResource` 抛出异常，则回退到 `layout.selectPanel('dsh-nexus')` 打开左侧全局面板；
 * - 两者均不可用时调用 `warn` 并返回 `'none'`。
 */
export function openNexusSurface(params: {
  nexusId?: string;
  preferGlobal?: boolean;
  sidebar?: SidebarRightLike;
  layout?: LayoutLike;
  warn?(msg: string): void;
}): 'right-sidebar' | 'main-panel' | 'none' {
  const target = params.nexusId || 'overview';
  const hasMountedSession = params.sidebar
    ? (params.sidebar.mounted ? Boolean(params.sidebar.mounted.getSnapshot()) : true)
    : false;

  if (!params.preferGlobal && params.sidebar && hasMountedSession) {
    try {
      params.sidebar.openResource(`${NEXUS_RESOURCE_PREFIX}${encodeURIComponent(target)}`, {
        kind: 'dsh-nexus',
        preferNewPane: false,
      });
      return 'right-sidebar';
    } catch {
      // 无活动会话或右侧栏尚未就绪时降级到全局主面板
    }
  }

  if (params.layout?.selectPanel) {
    params.layout.selectPanel(NEXUS_MAIN_PANEL_ID);
    return 'main-panel';
  }

  params.warn?.('[dsh-nexus] 当前布局未提供可用的 sidebarRight 或 layout.selectPanel 服务，无法打开 Nexus 面板。');
  return 'none';
}

/** 从工具调用或工具结果块中安全提取原始 JSON 参数文本。 */
export function extractToolArgsRaw(block: ToolBlockLike | undefined): string | undefined {
  if (!block) return undefined;
  if ('argsRaw' in block && typeof block.argsRaw === 'string') {
    return block.argsRaw;
  }
  if ('call' in block && block.call && typeof block.call.argsRaw === 'string') {
    return block.call.argsRaw;
  }
  return undefined;
}

/** 从已结算的工具结果块中安全提取纯文本响应。 */
export function extractToolResultText(block: ToolBlockLike | undefined): string | undefined {
  if (!block || !('kind' in block) || block.kind !== 'tool-result' || !Array.isArray(block.content)) {
    return undefined;
  }
  const texts = block.content
    .filter((c) => c.type === 'text' && typeof c.text === 'string' && c.text.trim())
    .map((c) => c.text!.trim());
  return texts.length > 0 ? texts.join('\n') : undefined;
}
