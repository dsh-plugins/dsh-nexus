import type { HarnessAvailability, HarnessId } from '../protocol/types.js';

export const NEXUS_RESOURCE_PREFIX = 'dsh-resource://dsh-nexus/';
export const NEXUS_MAIN_PANEL_ID = 'dsh-nexus';
export const HARNESS_ORDER: readonly HarnessId[] = ['dsh-native', 'codex', 'agy-acp', 'claude-code'];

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
