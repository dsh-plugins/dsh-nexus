import * as React from 'react';
import { DshProvider, StateDot, Tag, injectStyle } from '@dsh-plugin/dsh-ui-components';
import type { AgyToolContentItem, AgyToolLocation, AgyToolMeta, AgyToolStatus } from '../shared/types.js';
import type { AgyLiveToolStore } from './agy-events.js';

const TOOL_VIEW_CSS = `
.dsh-nexus-acp-tool {
  display: flex;
  flex-direction: column;
  border-radius: 10px;
  border: 0.5px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.22));
  background: var(--dsw-alias-bg-layer-1);
  overflow: hidden;
  font-size: 13px;
  line-height: 20px;
}

.dsh-nexus-acp-tool__header {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  box-sizing: border-box;
  padding: 6px 10px;
  border: none;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  text-align: left;
  cursor: pointer;
}

.dsh-nexus-acp-tool__header:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.08));
}

.dsh-nexus-acp-tool__title {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 500;
}

.dsh-nexus-acp-tool__loc-link {
  flex: 0 1 auto;
  max-width: 45%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  border: none;
  background: transparent;
  padding: 0;
  color: var(--dsw-alias-label-tertiary);
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  font-size: 12px;
  cursor: pointer;
}

.dsh-nexus-acp-tool__loc-link:hover {
  color: var(--dsw-alias-label-primary);
  text-decoration: underline;
}

.dsh-nexus-acp-tool__body {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 8px 10px 10px;
  border-top: 0.5px solid var(--dsw-alias-border-l1, var(--dsw-alias-border-l2));
}

.dsh-nexus-acp-tool__section-label {
  font-size: 11px;
  line-height: 16px;
  font-weight: 500;
  color: var(--dsw-alias-label-tertiary);
}

.dsh-nexus-acp-tool__pre {
  margin: 0;
  padding: 6px 8px;
  border-radius: 6px;
  background: var(--dsw-alias-bg-layer-2, rgba(0, 0, 0, 0.08));
  color: var(--dsw-alias-label-primary);
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  font-size: 12px;
  line-height: 17px;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 280px;
  overflow: auto;
}

.dsh-nexus-acp-tool__locs {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.dsh-nexus-acp-tool__diff {
  border-radius: 6px;
  border: 0.5px solid var(--dsw-alias-border-l1, var(--dsw-alias-border-l2));
  overflow: hidden;
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  font-size: 12px;
  line-height: 17px;
}

.dsh-nexus-acp-tool__diff-header {
  padding: 3px 8px;
  color: var(--dsw-alias-label-secondary);
  background: var(--dsw-alias-bg-layer-2, rgba(0, 0, 0, 0.08));
}

.dsh-nexus-acp-tool__diff-del {
  margin: 0;
  padding: 2px 8px;
  background: rgba(217, 45, 32, 0.12);
  white-space: pre-wrap;
  word-break: break-word;
}

.dsh-nexus-acp-tool__diff-add {
  margin: 0;
  padding: 2px 8px;
  background: rgba(18, 183, 106, 0.12);
  white-space: pre-wrap;
  word-break: break-word;
}

.dsh-nexus-acp-tool__error {
  font-size: 12px;
  color: rgb(var(--danger-6, 217, 45, 32));
  white-space: pre-wrap;
  word-break: break-word;
}
`;

export interface AcpToolViewProps {
  readonly phase: 'preparing' | 'start' | 'result';
  readonly callId: string;
  readonly toolName: string;
  readonly sessionId?: string;
  readonly block: {
    readonly args?: unknown;
    readonly argsRaw?: string;
    readonly meta?: unknown;
    readonly content?: unknown;
    readonly isError?: boolean;
    readonly error?: { readonly reason?: string; readonly code?: string };
  };
  readonly openFile?: (path: string, options?: { readonly line?: number }) => void;
  readonly useDisclosure: () => { readonly expanded: boolean; readonly toggle: () => void };
}

function isAgyToolMeta(value: unknown): value is AgyToolMeta {
  return Boolean(value && typeof value === 'object' && (value as { acp?: unknown }).acp === true);
}

function parseArgsObject(args: unknown, argsRaw?: string): Record<string, unknown> {
  if (args && typeof args === 'object' && !Array.isArray(args)) {
    return args as Record<string, unknown>;
  }
  if (typeof argsRaw === 'string' && argsRaw.trim()) {
    try {
      const parsed: unknown = JSON.parse(argsRaw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
  }
  return {};
}

function extractResultText(content: unknown): string | undefined {
  if (!Array.isArray(content)) {
    return undefined;
  }
  const texts: string[] = [];
  for (const item of content) {
    if (item && typeof item === 'object' && (item as { type?: unknown }).type === 'text') {
      const text = (item as { text?: unknown }).text;
      if (typeof text === 'string' && text.length > 0) {
        texts.push(text);
      }
    }
  }
  return texts.length > 0 ? texts.join('\n') : undefined;
}

function formatJson(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function kindLabel(kind: string | undefined, zh: boolean): string {
  switch (kind) {
    case 'execute':
      return zh ? '执行命令' : 'Execute';
    case 'read':
      return zh ? '读取' : 'Read';
    case 'edit':
      return zh ? '编辑' : 'Edit';
    case 'delete':
      return zh ? '删除' : 'Delete';
    case 'move':
      return zh ? '移动' : 'Move';
    case 'search':
      return zh ? '搜索' : 'Search';
    case 'fetch':
      return zh ? '网络' : 'Fetch';
    case 'think':
      return zh ? '思考' : 'Think';
    default:
      return zh ? '工具' : 'Tool';
  }
}

function statusDotState(status: AgyToolStatus): 'ongoing' | 'done' | 'error' | 'idle' {
  switch (status) {
    case 'in_progress':
    case 'pending':
      return 'ongoing';
    case 'completed':
      return 'done';
    case 'failed':
      return 'error';
    default:
      return 'idle';
  }
}

function prefixDiffLines(text: string, prefix: '-' | '+'): string {
  return text
    .split('\n')
    .map((line) => `${prefix} ${line}`)
    .join('\n');
}

function renderContentItems(items: readonly AgyToolContentItem[]): React.ReactNode {
  return items.map((item, idx) => {
    if (item.type === 'diff') {
      return (
        <div key={`diff-${idx}`} className="dsh-nexus-acp-tool__diff">
          <div className="dsh-nexus-acp-tool__diff-header">{item.path}</div>
          {typeof item.oldText === 'string' && item.oldText.length > 0 ? (
            <pre className="dsh-nexus-acp-tool__diff-del">{prefixDiffLines(item.oldText, '-')}</pre>
          ) : null}
          {item.newText.length > 0 ? (
            <pre className="dsh-nexus-acp-tool__diff-add">{prefixDiffLines(item.newText, '+')}</pre>
          ) : null}
        </div>
      );
    }
    if (item.type === 'terminal') {
      return (
        <pre key={`term-${idx}`} className="dsh-nexus-acp-tool__pre">
          {`terminal: ${item.terminalId}`}
        </pre>
      );
    }
    if (item.type === 'resource') {
      return (
        <pre key={`res-${idx}`} className="dsh-nexus-acp-tool__pre">
          {item.text ?? item.uri ?? '[resource]'}
        </pre>
      );
    }
    return (
      <pre key={`txt-${idx}`} className="dsh-nexus-acp-tool__pre">
        {item.text}
      </pre>
    );
  });
}

function defaultIsZh(): boolean {
  if (typeof document !== 'undefined' && document.documentElement.lang) {
    return document.documentElement.lang.toLowerCase().startsWith('zh');
  }
  if (typeof navigator !== 'undefined' && navigator.language) {
    return navigator.language.toLowerCase().startsWith('zh');
  }
  return true;
}

export function createAcpToolView(
  liveToolStore: AgyLiveToolStore,
  isZh?: () => boolean,
): React.ComponentType<AcpToolViewProps> {
  return function AcpToolView(props: AcpToolViewProps): React.ReactElement {
    const zh = (isZh ?? defaultIsZh)();
    const { expanded, toggle } = props.useDisclosure();
    const live = React.useSyncExternalStore(
      liveToolStore.subscribe,
      () => (props.phase === 'start' ? liveToolStore.get(props.sessionId, props.callId) : undefined),
      () => undefined,
    );

    React.useEffect(() => {
      injectStyle('@dsh-plugin/dsh-nexus', 'ui/acp-tool-view.css', TOOL_VIEW_CSS);
    }, []);

    const argsObj = parseArgsObject(props.block.args, props.block.argsRaw);
    const meta = props.phase === 'result' && isAgyToolMeta(props.block.meta)
      ? props.block.meta
      : live?.meta;

    const title =
      meta?.title
      ?? (typeof argsObj.title === 'string' && argsObj.title.trim() ? argsObj.title.trim() : undefined)
      ?? props.toolName;
    const kind =
      meta?.kind
      ?? (typeof argsObj.kind === 'string' && argsObj.kind.trim() ? argsObj.kind.trim() : undefined);
    const status: AgyToolStatus =
      meta?.status
      ?? (props.phase === 'result' ? (props.block.isError ? 'failed' : 'completed') : 'in_progress');
    const locations: readonly AgyToolLocation[] =
      meta?.locations
      ?? (Array.isArray(argsObj.locations)
        ? (argsObj.locations as AgyToolLocation[]).filter((loc) => Boolean(loc && typeof loc.path === 'string'))
        : []);
    const rawInput = meta?.rawInput !== undefined ? meta.rawInput : argsObj.rawInput;
    const contentItems = meta?.content ?? [];
    const fallbackOutput = props.phase === 'result' && contentItems.length === 0
      ? extractResultText(props.block.content)
      : undefined;
    const rawOutput = meta?.rawOutput;
    const firstLocation = locations[0];

    const handleOpenLocation = (event: React.MouseEvent<HTMLButtonElement>, loc: AgyToolLocation) => {
      event.stopPropagation();
      props.openFile?.(loc.path, loc.line ? { line: loc.line } : undefined);
    };

    return (
      <DshProvider>
        <div className="dsh-nexus-acp-tool" data-acp-call-id={props.callId} data-acp-status={status}>
          <div
            role="button"
            tabIndex={0}
            className="dsh-nexus-acp-tool__header"
            aria-expanded={expanded}
            onClick={toggle}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                toggle();
              }
            }}
          >
            <StateDot state={statusDotState(status)} />
            <Tag tone={status === 'failed' ? 'danger' : 'neutral'} size="sm">
              {kindLabel(kind, zh)}
            </Tag>
            <span className="dsh-nexus-acp-tool__title">{title}</span>
            {firstLocation && props.openFile ? (
              <button
                type="button"
                className="dsh-nexus-acp-tool__loc-link"
                onClick={(e) => handleOpenLocation(e, firstLocation)}
              >
                {firstLocation.line ? `${firstLocation.path}:${firstLocation.line}` : firstLocation.path}
              </button>
            ) : null}
          </div>
          {expanded ? (
            <div className="dsh-nexus-acp-tool__body">
              {locations.length > 0 ? (
                <div className="dsh-nexus-acp-tool__locs">
                  {locations.map((loc, idx) => (
                    <button
                      key={`${loc.path}-${idx}`}
                      type="button"
                      className="dsh-nexus-acp-tool__loc-link"
                      onClick={(e) => handleOpenLocation(e, loc)}
                    >
                      {loc.line ? `${loc.path}:${loc.line}` : loc.path}
                    </button>
                  ))}
                </div>
              ) : null}
              {rawInput !== undefined ? (
                <div>
                  <div className="dsh-nexus-acp-tool__section-label">{zh ? '输入参数' : 'Input'}</div>
                  <pre className="dsh-nexus-acp-tool__pre">{formatJson(rawInput)}</pre>
                </div>
              ) : null}
              {contentItems.length > 0 ? renderContentItems(contentItems) : null}
              {rawOutput !== undefined && contentItems.length === 0 ? (
                <div>
                  <div className="dsh-nexus-acp-tool__section-label">{zh ? '输出' : 'Output'}</div>
                  <pre className="dsh-nexus-acp-tool__pre">{formatJson(rawOutput)}</pre>
                </div>
              ) : null}
              {fallbackOutput ? (
                <div>
                  <div className="dsh-nexus-acp-tool__section-label">{zh ? '输出' : 'Output'}</div>
                  <pre className="dsh-nexus-acp-tool__pre">{fallbackOutput}</pre>
                </div>
              ) : null}
              {props.phase === 'result' && props.block.isError && props.block.error?.reason ? (
                <div className="dsh-nexus-acp-tool__error">{props.block.error.reason}</div>
              ) : null}
            </div>
          ) : null}
        </div>
      </DshProvider>
    );
  };
}
