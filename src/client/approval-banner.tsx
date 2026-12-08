import * as React from 'react';
import { Icon } from '@dsh-plugin/dsh-loader/client';
import { resolveApprovalApi, useNexusList } from './api.js';

/**
 * 挂载在 `conversation.input.dock` 的全局待审批浮动横幅：
 * 当用户在焦点对话查看某节点时，若同一 Nexus 内的其它节点触发了命令/文件审批，
 * 立即在底部输入栏上方提示并支持一键「允许一次」「拒绝」或「查看对话」。
 */
export function GlobalApprovalBanner({
  currentSessionId,
  onOpenSession,
}: {
  currentSessionId: string;
  onOpenSession(sessionId: string): void;
}): React.ReactElement | null {
  const { approvals, refresh } = useNexusList();
  const [busyId, setBusyId] = React.useState('');

  const otherApprovals = approvals.filter((item) => item.peerId !== currentSessionId);
  if (otherApprovals.length === 0) return null;

  const decide = async (approvalId: string, outcome: 'allowed-once' | 'rejected') => {
    setBusyId(approvalId);
    try {
      await resolveApprovalApi(approvalId, outcome);
      refresh();
    } finally {
      setBusyId('');
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      {otherApprovals.slice(0, 3).map((item) => (
        <div key={item.id} className="dshn-banner" role="alert">
          <div className="dshn-banner-info">
            <Icon name="Warning" size={14} />
            <span className="dshn-peer-alias">{item.alias}</span>
            <span className="dshn-meta-sep">·</span>
            <span className="dshn-peer-harness">{item.toolName}</span>
            {item.reason && (
              <>
                <span className="dshn-meta-sep">·</span>
                <span className="dshn-sub">{item.reason}</span>
              </>
            )}
          </div>
          <div className="dshn-actions">
            <button
              type="button"
              className="dshn-btn primary"
              disabled={busyId === item.id}
              onClick={() => void decide(item.id, 'allowed-once')}
            >
              允许一次
            </button>
            <button
              type="button"
              className="dshn-btn danger-ghost"
              disabled={busyId === item.id}
              onClick={() => void decide(item.id, 'rejected')}
            >
              拒绝
            </button>
            <button
              type="button"
              className="dshn-btn ghost"
              onClick={() => onOpenSession(item.peerId)}
            >
              查看对话
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}
