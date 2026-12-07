import * as React from 'react';
import { Icon } from '@dsh-plugin/dsh-loader/client';
import type { TopologySnapshot } from '../protocol/types.js';
import { forceReleaseLeaseApi } from './api.js';

export function BlackboardView({
  snapshot,
}: {
  snapshot: TopologySnapshot;
}): React.ReactElement {
  const { tasks, notes } = snapshot.nexus.board;
  const peerAliases = new Map(snapshot.nexus.peers.map((p) => [p.peerId, p.alias]));

  return (
    <div className="dshn-body">
      <div className="dshn-card">
        <div className="dshn-tool-head">
          <span>共享黑板任务 ({tasks.length})</span>
        </div>
        {tasks.length === 0 ? (
          <div className="dshn-sub">暂无任务，Peer 可通过 nexus_board(create_task) 创建并认领任务。</div>
        ) : (
          tasks.map((task) => (
            <div key={task.id} className="dshn-peer-row" style={{ cursor: 'default' }}>
              <div className="dshn-peer-meta">
                <div className="dshn-peer-name">
                  <span className="dshn-badge accent">{task.status}</span>
                  <span>{task.title}</span>
                </div>
                <div className="dshn-sub">
                  创建: {peerAliases.get(task.createdByPeerId) ?? task.createdByPeerId}
                  {task.assigneePeerId ? ` · 认领: ${peerAliases.get(task.assigneePeerId) ?? task.assigneePeerId}` : ''}
                </div>
                {task.description && <div className="dshn-sub">{task.description}</div>}
              </div>
            </div>
          ))
        )}
      </div>

      <div className="dshn-card">
        <div className="dshn-tool-head">
          <span>契约与审计笔记 ({notes.length})</span>
        </div>
        {notes.length === 0 ? (
          <div className="dshn-sub">暂无契约笔记。</div>
        ) : (
          notes
            .slice()
            .reverse()
            .map((note) => (
              <div key={note.id} className="dshn-peer-row" style={{ cursor: 'default' }}>
                <div className="dshn-peer-meta">
                  <div className="dshn-peer-name">
                    <span className="dshn-badge">{note.topic}</span>
                    <span className="dshn-sub">{peerAliases.get(note.authorPeerId) ?? note.authorPeerId}</span>
                  </div>
                  <div style={{ fontSize: 12, whiteSpace: 'pre-wrap' }}>{note.content}</div>
                </div>
              </div>
            ))
        )}
      </div>
    </div>
  );
}

export function FileLeasesView({
  snapshot,
  onChanged,
}: {
  snapshot: TopologySnapshot;
  onChanged(): void;
}): React.ReactElement {
  const [busyId, setBusyId] = React.useState('');
  const [error, setError] = React.useState('');

  const handleRelease = async (leaseId: string) => {
    setBusyId(leaseId);
    setError('');
    try {
      await forceReleaseLeaseApi(snapshot.nexus.id, leaseId);
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId('');
    }
  };

  return (
    <div className="dshn-body">
      {error && <div className="dshn-error">{error}</div>}
      <div className="dshn-card">
        <div className="dshn-tool-head">
          <span>
            <Icon name="Lock" size={14} /> 内存文件写租约锁 ({snapshot.leases.length})
          </span>
        </div>
        {snapshot.leases.length === 0 ? (
          <div className="dshn-sub">当前工作区无活跃写锁。</div>
        ) : (
          snapshot.leases.map((lease) => (
            <div key={lease.id} className="dshn-peer-row" style={{ cursor: 'default' }}>
              <div className="dshn-peer-meta">
                <div className="dshn-peer-name">
                  <code>{lease.normalizedPath}</code>
                  <span className="dshn-badge accent">{lease.ownerAlias}</span>
                </div>
                <div className="dshn-sub">
                  剩余 {Math.max(0, Math.round((lease.expiresAt - Date.now()) / 1000))} 秒
                  {lease.reason ? ` · ${lease.reason}` : ''}
                </div>
              </div>
              <button
                type="button"
                className="dshn-btn danger"
                disabled={busyId === lease.id}
                onClick={() => void handleRelease(lease.id)}
                title="强制解除该写锁"
              >
                <Icon name="Unlock" size={13} /> 强制解锁
              </button>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
