import * as React from 'react';
import { Button, DshProvider, StateDot, Tag, injectStyle } from '@dsh-plugin/dsh-ui-components';
import type { AgyPermissionOption, AgyPermissionResolution } from '../shared/types.js';
import type { PendingAgyPermission } from './agy-events.js';
import { respondAgyPermission } from './api.js';

const PERMISSION_CSS = `
.dsh-nexus-perm-root {
  width: 100%;
  box-sizing: border-box;
  padding: 0 12px 12px;
}

.dsh-nexus-perm-card {
  display: flex;
  flex-direction: column;
  border-radius: 14px;
  border: 0.5px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.25));
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, #1e1e1e));
  box-shadow: var(--dsw-elevation-panel, 0 8px 24px rgba(0, 0, 0, 0.16));
  overflow: hidden;
}

.dsh-nexus-perm-strip {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 14px;
  font-size: 12px;
  line-height: 18px;
  font-weight: 500;
  color: var(--dsw-alias-label-secondary);
  border-bottom: 0.5px solid var(--dsw-alias-border-l1, var(--dsw-alias-border-l2));
}

.dsh-nexus-perm-body {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px 14px;
  max-height: min(40vh, 320px);
  overflow-y: auto;
}

.dsh-nexus-perm-title {
  font-size: 14px;
  line-height: 20px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
  word-break: break-word;
}

.dsh-nexus-perm-locations {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.dsh-nexus-perm-loc {
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  font-size: 12px;
  line-height: 18px;
  padding: 2px 6px;
  border-radius: 6px;
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-secondary);
  word-break: break-all;
}

.dsh-nexus-perm-section-label {
  font-size: 11px;
  line-height: 16px;
  font-weight: 500;
  color: var(--dsw-alias-label-tertiary);
}

.dsh-nexus-perm-pre {
  margin: 0;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-1);
  border: 0.5px solid var(--dsw-alias-border-l1, var(--dsw-alias-border-l2));
  color: var(--dsw-alias-label-primary);
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  font-size: 12px;
  line-height: 18px;
  white-space: pre-wrap;
  word-break: break-word;
  overflow-x: auto;
}

.dsh-nexus-perm-diff {
  border-radius: 8px;
  border: 0.5px solid var(--dsw-alias-border-l1, var(--dsw-alias-border-l2));
  background: var(--dsw-alias-bg-layer-1);
  overflow: hidden;
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  font-size: 12px;
  line-height: 18px;
}

.dsh-nexus-perm-diff-header {
  padding: 4px 10px;
  color: var(--dsw-alias-label-secondary);
  border-bottom: 0.5px solid var(--dsw-alias-border-l1, var(--dsw-alias-border-l2));
  font-weight: 500;
}

.dsh-nexus-perm-diff-del {
  margin: 0;
  padding: 2px 10px;
  background: rgba(217, 45, 32, 0.12);
  color: var(--dsw-alias-label-primary);
  white-space: pre-wrap;
  word-break: break-word;
}

.dsh-nexus-perm-diff-add {
  margin: 0;
  padding: 2px 10px;
  background: rgba(18, 183, 106, 0.12);
  color: var(--dsw-alias-label-primary);
  white-space: pre-wrap;
  word-break: break-word;
}

.dsh-nexus-perm-raw summary {
  cursor: pointer;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}

.dsh-nexus-perm-error {
  padding: 6px 10px;
  border-radius: 8px;
  font-size: 12px;
  line-height: 18px;
  color: rgb(var(--danger-6, 217, 45, 32));
  background: rgba(217, 45, 32, 0.1);
}

.dsh-nexus-perm-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  flex-wrap: wrap;
  padding: 10px 14px;
  border-top: 0.5px solid var(--dsw-alias-border-l1, var(--dsw-alias-border-l2));
}
`;

export interface AgyPermissionPanelProps {
  readonly matched: PendingAgyPermission;
  readonly isZh?: () => boolean;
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

function formatJsonValue(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function buttonPropsForOption(option: AgyPermissionOption): {
  variant: 'primary' | 'secondary' | 'outline';
  danger?: boolean;
} {
  if (option.kind === 'allow_once') {
    return { variant: 'primary' };
  }
  if (option.kind === 'allow_always') {
    return { variant: 'secondary' };
  }
  if (option.kind === 'reject_once' || option.kind === 'reject_always') {
    return { variant: 'outline', danger: true };
  }
  return { variant: 'outline' };
}

function prefixDiffLines(text: string, prefix: '-' | '+'): string {
  return text
    .split('\n')
    .map((line) => `${prefix} ${line}`)
    .join('\n');
}

function renderToolContent(content: unknown): React.ReactNode {
  if (!Array.isArray(content) || content.length === 0) {
    return null;
  }
  return content.map((entry, idx) => {
    if (!entry || typeof entry !== 'object') {
      return null;
    }
    const item = entry as Record<string, unknown>;
    if (item.type === 'diff' && typeof item.path === 'string' && typeof item.newText === 'string') {
      return (
        <div key={`diff-${idx}`} className="dsh-nexus-perm-diff">
          <div className="dsh-nexus-perm-diff-header">{item.path}</div>
          {typeof item.oldText === 'string' && item.oldText.length > 0 ? (
            <pre className="dsh-nexus-perm-diff-del">{prefixDiffLines(item.oldText, '-')}</pre>
          ) : null}
          {item.newText.length > 0 ? (
            <pre className="dsh-nexus-perm-diff-add">{prefixDiffLines(item.newText, '+')}</pre>
          ) : null}
        </div>
      );
    }
    if (item.type === 'content' && item.content && typeof item.content === 'object') {
      const inner = item.content as Record<string, unknown>;
      if (inner.type === 'text' && typeof inner.text === 'string') {
        return (
          <pre key={`txt-${idx}`} className="dsh-nexus-perm-pre">
            {inner.text}
          </pre>
        );
      }
    }
    if (item.type === 'text' && typeof item.text === 'string') {
      return (
        <pre key={`txt-${idx}`} className="dsh-nexus-perm-pre">
          {item.text}
        </pre>
      );
    }
    return (
      <pre key={`raw-${idx}`} className="dsh-nexus-perm-pre">
        {formatJsonValue(item)}
      </pre>
    );
  });
}

function isHttpNotFoundError(err: unknown): boolean {
  return err instanceof Error && /not found|already resolved|HTTP 404/i.test(err.message);
}

export function AgyPermissionPanel({ matched, isZh }: AgyPermissionPanelProps): React.ReactElement {
  return (
    <DshProvider>
      <AgyPermissionFlow key={matched.key} matched={matched} zh={(isZh ?? defaultIsZh)()} />
    </DshProvider>
  );
}

function AgyPermissionFlow({
  matched,
  zh,
}: {
  readonly matched: PendingAgyPermission;
  readonly zh: boolean;
}): React.ReactElement {
  const { request } = matched;
  const toolCall = request.toolCall;
  const [submitting, setSubmitting] = React.useState(false);
  const [errorText, setErrorText] = React.useState<string | null>(null);
  const inFlightRef = React.useRef(false);
  const mountedRef = React.useRef(true);
  const composingRef = React.useRef(false);

  React.useEffect(() => {
    injectStyle('@dsh-plugin/dsh-nexus', 'ui/agy-permission.css', PERMISSION_CSS);
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const submitResolution = React.useCallback(
    async (resolution: AgyPermissionResolution) => {
      if (inFlightRef.current) {
        return;
      }
      inFlightRef.current = true;
      setSubmitting(true);
      setErrorText(null);
      try {
        await respondAgyPermission(request.requestId, resolution);
      } catch (err) {
        if (!mountedRef.current || isHttpNotFoundError(err)) {
          return;
        }
        inFlightRef.current = false;
        setSubmitting(false);
        setErrorText(err instanceof Error ? err.message : String(err));
      }
    },
    [request.requestId],
  );

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Escape' || event.defaultPrevented) {
      return;
    }
    const target = event.target as HTMLElement | null;
    if (target && target.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]')) {
      return;
    }
    if (composingRef.current || event.nativeEvent.isComposing || event.keyCode === 229) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    void submitResolution({ outcome: 'cancelled' });
  };

  const title =
    (typeof toolCall.title === 'string' && toolCall.title.trim())
    || (typeof toolCall.toolCallId === 'string' && toolCall.toolCallId.trim())
    || (zh ? '未命名工具调用' : 'Unnamed tool call');
  const kindLabel = typeof toolCall.kind === 'string' && toolCall.kind.trim() ? toolCall.kind.trim() : undefined;
  const locations = Array.isArray(toolCall.locations)
    ? toolCall.locations.filter((loc): loc is { path: string; line?: number } => {
        return Boolean(loc && typeof loc === 'object' && typeof (loc as { path?: unknown }).path === 'string');
      })
    : [];
  const hasRawInput = toolCall.rawInput !== undefined;

  return (
    <div
      className="dsh-nexus-perm-root"
      data-testid="dsh-nexus-agy-permission"
      data-permission-id={request.requestId}
      aria-busy={submitting}
      onKeyDown={handleKeyDown}
      onCompositionStartCapture={() => {
        composingRef.current = true;
      }}
      onCompositionEndCapture={() => {
        composingRef.current = false;
      }}
    >
      <div className="dsh-nexus-perm-card">
        <div className="dsh-nexus-perm-strip">
          <StateDot state={submitting ? 'ongoing' : 'warning'} />
          <span>{zh ? 'Antigravity 请求权限审批' : 'Antigravity permission request'}</span>
          {kindLabel ? <Tag tone="info" size="sm">{kindLabel}</Tag> : null}
        </div>
        <div className="dsh-nexus-perm-body" tabIndex={0}>
          <div className="dsh-nexus-perm-title">{title}</div>
          {locations.length > 0 ? (
            <div className="dsh-nexus-perm-locations">
              {locations.map((loc, idx) => (
                <span key={`${loc.path}-${idx}`} className="dsh-nexus-perm-loc">
                  {loc.line ? `${loc.path}:${loc.line}` : loc.path}
                </span>
              ))}
            </div>
          ) : null}
          {hasRawInput ? (
            <div>
              <div className="dsh-nexus-perm-section-label">{zh ? '输入参数' : 'Input'}</div>
              <pre className="dsh-nexus-perm-pre">{formatJsonValue(toolCall.rawInput)}</pre>
            </div>
          ) : null}
          {renderToolContent(toolCall.content)}
          <details className="dsh-nexus-perm-raw">
            <summary>{zh ? '查看原始 ACP 请求' : 'View raw ACP request'}</summary>
            <pre className="dsh-nexus-perm-pre">{formatJsonValue(request.rawParams)}</pre>
          </details>
          {errorText ? <div className="dsh-nexus-perm-error">{errorText}</div> : null}
        </div>
        <div className="dsh-nexus-perm-actions">
          <Button
            variant="outline"
            size="sm"
            disabled={submitting}
            onClick={() => void submitResolution({ outcome: 'cancelled' })}
          >
            {zh ? '取消' : 'Cancel'}
          </Button>
          {request.options.map((option) => {
            const styleProps = buttonPropsForOption(option);
            return (
              <Button
                key={option.optionId}
                variant={styleProps.variant}
                danger={styleProps.danger}
                size="sm"
                disabled={submitting}
                onClick={() => void submitResolution({ outcome: 'selected', optionId: option.optionId })}
              >
                {option.name}
              </Button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
