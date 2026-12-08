import * as React from 'react';
import { Icon } from '@dsh-plugin/dsh-loader/client';
import {
  extractToolArgsRaw,
  extractToolResultText,
  formatToolDisplayTitle,
} from './client-helpers.js';

/** DSH `dsh-client-ui-tool` 实际传入的准备中/运行中调用或已结算结果节点。 */
export interface DshPreparingToolCall {
  callId: string;
  name: string;
  phase: 'preparing';
}

export interface DshRunningToolCall {
  callId: string;
  name: string;
  argsRaw: string;
  turn: number;
  step: number;
}

export interface DshToolResultNode {
  kind: 'tool-result';
  callId: string;
  call: { name: string; argsRaw: string } | null;
  content: ReadonlyArray<{ type: string; text?: string }>;
  isError: boolean;
}

export interface ToolViewOwnerProps {
  callId: string;
  toolName: string;
  phase?: 'preparing' | 'start' | 'result';
  block: DshPreparingToolCall | DshRunningToolCall | DshToolResultNode;
  onOpenSession(sessionId: string): void;
}

/**
 * 为 8 个 `nexus_*` 工具提供原生结构化折叠卡片，
 * 其中 `nexus_spawn_peer` 与 `nexus_fork_peer` 自动提取返回中的 `peerId` 渲染「打开对话」快捷动作。
 */
export function NexusToolCard({
  toolName,
  block,
  onOpenSession,
}: ToolViewOwnerProps): React.ReactElement {
  const [expanded, setExpanded] = React.useState(false);
  const argsRaw = extractToolArgsRaw(block);
  const resultText = extractToolResultText(block);
  const isResult = Boolean(block && 'kind' in block && block.kind === 'tool-result');
  const isError = isResult ? (block as DshToolResultNode).isError : false;

  const parsedResult = React.useMemo(() => {
    if (!resultText) return null;
    try {
      return JSON.parse(resultText) as Record<string, unknown>;
    } catch {
      return null;
    }
  }, [resultText]);

  const targetPeerId =
    parsedResult && typeof parsedResult.peerId === 'string' ? parsedResult.peerId : undefined;
  const targetAlias =
    parsedResult && typeof parsedResult.alias === 'string' ? parsedResult.alias : undefined;
  const displayTitle = formatToolDisplayTitle(toolName);

  return (
    <div className="dshn-tool-card">
      <div className="dshn-tool-head">
        <div className="dshn-tool-title-row">
          <Icon name={toolName === 'nexus_fork_peer' ? 'GitBranch' : 'Apps'} size={14} />
          <span className="dshn-tool-title">{displayTitle}</span>
          {displayTitle !== toolName && (
            <span className="dshn-sub">{toolName}</span>
          )}
          {targetAlias && (
            <>
              <span className="dshn-meta-sep">·</span>
              <span className="dshn-inline-accent">{targetAlias}</span>
            </>
          )}
          {parsedResult?.forkMode ? (
            <>
              <span className="dshn-meta-sep">·</span>
              <span className="dshn-sub">{String(parsedResult.forkMode)}</span>
            </>
          ) : null}
          {!isResult && (
            <>
              <span className="dshn-meta-sep">·</span>
              <span className="dshn-inline-status in_progress">执行中…</span>
            </>
          )}
          {isError && (
            <>
              <span className="dshn-meta-sep">·</span>
              <span className="dshn-inline-status error">执行失败</span>
            </>
          )}
        </div>
        <div className="dshn-actions">
          {targetPeerId && (
            <button
              type="button"
              className="dshn-tool-action-link"
              onClick={() => onOpenSession(targetPeerId)}
            >
              打开对话 <Icon name="ChevronRight" size={12} />
            </button>
          )}
          <button
            type="button"
            className="dshn-icon-btn"
            onClick={() => setExpanded((v) => !v)}
            aria-label={expanded ? '收起详情' : '展开详情'}
            title={expanded ? '收起详情' : '展开详情'}
          >
            <Icon name={expanded ? 'ChevronUp' : 'ChevronDown'} size={13} />
          </button>
        </div>
      </div>

      {expanded && (
        <>
          {argsRaw && <pre className="dshn-code">{argsRaw}</pre>}
          {resultText && <pre className="dshn-code">{resultText}</pre>}
        </>
      )}
    </div>
  );
}
