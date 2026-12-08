import * as React from 'react';
import { Icon } from '@dsh-plugin/dsh-loader/client';
import type { TopologySnapshot } from '../protocol/types.js';
import { forceReleaseLeaseApi } from './api.js';
import { formatTaskStatusLabel } from './client-helpers.js';

export function BlackboardView({
  snapshot,
}: {
  snapshot: TopologySnapshot;
}): React.ReactElement {
  const { tasks, notes } = snapshot.nexus.board;
  const peerAliases = new Map(snapshot.nexus.peers.map((p) => [p.peerId, p.alias]));

  return (
    <div className="dshn-body">
      <section className="dshn-section">
        <h3 className="dshn-section-title">
          <span>共享任务</span>
          <span className="dshn-section-count">{tasks.length}</span>
        </h3>
        {tasks.length === 0 ? (
          <div className="dshn-sub-wrap" style={{ paddingTop: 4 }}>
            暂无任务，节点可通过 nexus_board 创建并认领协作任务。
          </div>
        ) : (
          <div className="dshn-list">
            {tasks.map((task) => (
              <div key={task.id} className="dshn-list-row">
                <div className="dshn-peer-leading">
                  <span className={`dshn-dot ${task.status}`} />
                </div>
                <div className="dshn-peer-meta">
                  <div className="dshn-peer-line1">
                    <span className={`dshn-inline-status ${task.status}`}>
                      {formatTaskStatusLabel(task.status)}
                    </span>
                    <span className="dshn-meta-sep">·</span>
                    <span className="dshn-peer-alias">{task.title}</span>
                  </div>
                  <div className="dshn-sub-wrap">
                    创建者 {peerAliases.get(task.createdByPeerId) ?? task.createdByPeerId}
                    {task.assigneePeerId
                      ? ` · 认领者 ${peerAliases.get(task.assigneePeerId) ?? task.assigneePeerId}`
                      : ''}
                  </div>
                  {task.description && <div className="dshn-prose">{task.description}</div>}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      <div className="dshn-divider" />

      <section className="dshn-section">
        <h3 className="dshn-section-title">
          <span>契约与笔记</span>
          <span className="dshn-section-count">{notes.length}</span>
        </h3>
        {notes.length === 0 ? (
          <div className="dshn-sub-wrap" style={{ paddingTop: 4 }}>
            暂无契约与审计笔记。
          </div>
        ) : (
          <div className="dshn-list">
            {notes
              .slice()
              .reverse()
              .map((note) => (
                <div key={note.id} className="dshn-list-row">
                  <div className="dshn-peer-meta">
                    <div className="dshn-peer-line1">
                      <span className="dshn-peer-alias">{note.topic}</span>
                      <span className="dshn-meta-sep">·</span>
                      <span className="dshn-sub">
                        {peerAliases.get(note.authorPeerId) ?? note.authorPeerId}
                      </span>
                    </div>
                    <div className="dshn-prose">{note.content}</div>
                  </div>
                </div>
              ))}
          </div>
        )}
      </section>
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
      <section className="dshn-section">
        <h3 className="dshn-section-title">
          <Icon name="Lock" size={14} />
          <span>活跃文件写锁</span>
          <span className="dshn-section-count">{snapshot.leases.length}</span>
        </h3>
        {snapshot.leases.length === 0 ? (
          <div className="dshn-sub-wrap" style={{ paddingTop: 4 }}>
            当前工作区无活跃写锁。
          </div>
        ) : (
          <div className="dshn-list">
            {snapshot.leases.map((lease) => (
              <div key={lease.id} className="dshn-list-row">
                <div className="dshn-peer-meta">
                  <div className="dshn-peer-line1">
                    <code className="dshn-cwd-path" style={{ color: 'inherit', fontWeight: 600 }}>
                      {lease.normalizedPath}
                    </code>
                    <span className="dshn-meta-sep">·</span>
                    <span className="dshn-inline-accent">{lease.ownerAlias}</span>
                  </div>
                  <div className="dshn-sub dshn-num">
                    剩余 {Math.max(0, Math.round((lease.expiresAt - Date.now()) / 1000))} 秒
                    {lease.reason ? ` · ${lease.reason}` : ''}
                  </div>
                </div>
                <button
                  type="button"
                  className="dshn-btn danger-ghost"
                  disabled={busyId === lease.id}
                  onClick={() => void handleRelease(lease.id)}
                  title="强制解除该写锁"
                >
                  <Icon name="Unlock" size={13} /> 解锁
                </button>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
