import type { NormalizedTokenUsage, TokenUsageInput } from './types.js';

/**
 * 规整各 Harness 上报的 Token 用量，严格对齐 DSH 的净输入口径：
 * `inputTokens` 仅表示未命中缓存的净输入，`cacheReadTokens` 单独列出。
 */
export function normalizeTokenUsage(raw: TokenUsageInput | undefined): NormalizedTokenUsage | undefined {
  if (!raw) return undefined;
  const cacheRead = nonNegInt(raw.cacheReadTokens);
  const rawInput = nonNegInt(raw.inputTokens) ?? 0;
  const inputTokens =
    raw.inputIncludesCacheRead && cacheRead !== undefined
      ? Math.max(0, rawInput - cacheRead)
      : rawInput;
  const outputTokens = nonNegInt(raw.outputTokens) ?? 0;
  const cacheWrite = nonNegInt(raw.cacheWriteTokens);
  const reasoning = nonNegInt(raw.reasoningTokens);

  return {
    inputTokens,
    outputTokens,
    ...(cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWriteTokens: cacheWrite } : {}),
    ...(reasoning !== undefined ? { reasoningTokens: reasoning } : {}),
  };
}

function nonNegInt(value: number | undefined): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return Math.trunc(value);
}

export interface SessionEventLike {
  readonly type: string;
  readonly seq: number;
  readonly time?: number;
  readonly data?: Record<string, unknown>;
  readonly surfaceOp?: unknown;
}

/**
 * 强制前缀边界截断：仅取源会话最后一个已闭合 `turn/end`（含）之前的全部事件。
 * 正在调用 `nexus_fork_peer` 的当前回合存在悬空 `tool/call`，绝不能包含在子会话种子中。
 */
export function completedTurnPrefix<T extends SessionEventLike>(events: readonly T[]): T[] {
  const lastEndIndex = findLastIndex(events, (event) => event.type === 'turn/end');
  if (lastEndIndex < 0) return [];
  return events.slice(0, lastEndIndex + 1);
}

function findLastIndex<T>(items: readonly T[], predicate: (item: T) => boolean): number {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    if (predicate(items[i])) return i;
  }
  return -1;
}

/**
 * 跨 Harness 分叉时的快照播种生成器（`cross-harness-seed`）：
 * 从源会话的已闭合前缀中提取用户诉求、助手关键结论以及工具轨迹摘要，供目标 Harness 冷启动继承上下文。
 */
export function buildCrossHarnessSeedPrompt(
  events: readonly SessionEventLike[],
  sourceAlias: string,
  targetRole: string,
  maxChars = 12_000,
): string {
  const prefix = completedTurnPrefix(events);
  if (prefix.length === 0) {
    return `[dsh-nexus cross-harness-seed] 分叉来源节点：${sourceAlias}（尚无已闭合的历史回合）。你的角色：${targetRole}。`;
  }

  const lines: string[] = [
    `[dsh-nexus cross-harness-seed] 你是从节点 "${sourceAlias}" 分叉派生的新平级节点，职责：${targetRole}。`,
    '以下是来源节点截至最近一次完整回合结束的上下文摘要：',
    '',
  ];

  const touchedFiles = new Set<string>();
  const turns: string[] = [];

  for (const event of prefix) {
    if (event.type === 'user/message' && event.data) {
      const text = extractContentText(event.data.content);
      if (text) {
        turns.push(`User: ${truncate(text, 800)}`);
      }
    } else if (event.type === 'assistant/message' && event.data) {
      const msg = (event.data.message as Record<string, unknown> | undefined) ?? event.data;
      const text = extractContentText(msg.content);
      if (text) {
        turns.push(`Assistant(${sourceAlias}): ${truncate(text, 1200)}`);
      }
    } else if (event.type === 'tool/call' && event.data) {
      const name = typeof event.data.name === 'string' ? event.data.name : '';
      const rawArgs = typeof event.data.arguments === 'string' ? event.data.arguments : '';
      const fileHint = extractPathFromArgs(rawArgs);
      if (fileHint) touchedFiles.add(`${name}: ${fileHint}`);
    }
  }

  if (touchedFiles.size > 0) {
    lines.push('### 近期工具涉及的文件/路径');
    for (const entry of Array.from(touchedFiles).slice(-20)) {
      lines.push(`- ${entry}`);
    }
    lines.push('');
  }

  lines.push('### 历史对话摘录');
  const recentTurns = turns.slice(-16);
  for (const turn of recentTurns) {
    lines.push(turn);
  }

  const combined = lines.join('\n');
  return combined.length > maxChars
    ? `${combined.slice(0, maxChars)}\n\n...(历史摘要已按上限截断，可通过 nexus_read_peer 拉取完整记录)`
    : combined;
}

function extractContentText(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const record = block as Record<string, unknown>;
    if (record.type === 'text' && typeof record.text === 'string' && record.text.trim()) {
      parts.push(record.text.trim());
    }
  }
  return parts.join('\n');
}

function extractPathFromArgs(rawArgs: string): string | undefined {
  try {
    const parsed = JSON.parse(rawArgs) as Record<string, unknown>;
    for (const key of ['path', 'filePath', 'file_path', 'TargetFile', 'AbsolutePath']) {
      if (typeof parsed[key] === 'string' && parsed[key].trim()) {
        return parsed[key].trim();
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function truncate(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}…`;
}
