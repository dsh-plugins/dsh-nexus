import * as React from 'react';
import { Icon } from '@dsh-plugin/dsh-loader/client';
import { extractToolArgsRaw, extractToolResultText } from './client-helpers.js';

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
 * 其中 `nexus_spawn_peer` 与 `nexus_fork_peer` 自动提取返回中的 `peerId` 渲染「打开该节点对话」快捷按钮。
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

  return (
    <div className="dshn-tool-card">
      <div className="dshn-tool-head">
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <Icon name={toolName === 'nexus_fork_peer' ? 'GitBranch' : 'Apps'} size={14} />
          <span>{toolName}</span>
          {targetAlias && <span className="dshn-badge accent">{targetAlias}</span>}
          {parsedResult?.forkMode ? (
            <span className="dshn-badge">{String(parsedResult.forkMode)}</span>
          ) : null}
          {!isResult && <span className="dshn-badge">执行中…</span>}
          {isError && <span className="dshn-badge" style={{ color: '#ef4444' }}>失败</span>}
        </div>
        <div className="dshn-actions">
          {targetPeerId && (
            <button
              type="button"
              className="dshn-btn primary"
              onClick={() => onOpenSession(targetPeerId)}
            >
              打开对话 <Icon name="ChevronRight" size={12} />
            </button>
          )}
          <button
            type="button"
            className="dshn-btn"
            onClick={() => setExpanded((v) => !v)}
          >
            <Icon name={expanded ? 'ChevronUp' : 'ChevronDown'} size={12} />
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
