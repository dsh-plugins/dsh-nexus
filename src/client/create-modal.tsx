import * as React from 'react';
import { Icon, Scrollbar } from '@dsh-plugin/dsh-loader/client';
import type { HarnessAvailability, HarnessId, PeerLifecycle, PeerRecord } from '../protocol/types.js';
import { createNexusApi, forkPeerApi, spawnPeerApi } from './api.js';

export type ModalMode =
  | { kind: 'new-nexus' }
  | { kind: 'add-peer'; nexusId: string }
  | { kind: 'fork-peer'; nexusId: string; peers: PeerRecord[]; defaultFromPeerId?: string };

/**
 * 新建 Nexus / 加入 Peer / 分叉 Peer 弹窗：
 * 严格遵循 AGENTS.md 弹出层规范（上下 120px margin + calc(100dvh - 240px) 最大高度 + Scrollbar 内部滚动）。
 */
export function NexusActionModal({
  mode,
  harnesses,
  onClose,
  onSuccess,
}: {
  mode: ModalMode;
  harnesses: HarnessAvailability[];
  onClose(): void;
  onSuccess(createdPeerId?: string): void;
}): React.ReactElement {
  const [name, setName] = React.useState('Nexus 协作组');
  const [cwd, setCwd] = React.useState('');
  const [alias, setAlias] = React.useState(mode.kind === 'fork-peer' ? 'fork-branch' : 'arch');
  const [harness, setHarness] = React.useState<HarnessId>('dsh-native');
  const [role, setRole] = React.useState('architecture & coding');
  const [model, setModel] = React.useState('');
  const [prompt, setPrompt] = React.useState('');
  const [fromPeer, setFromPeer] = React.useState(
    mode.kind === 'fork-peer' ? (mode.defaultFromPeerId ?? mode.peers[0]?.peerId ?? '') : '',
  );
  const [lifecycle, setLifecycle] = React.useState<PeerLifecycle>('peer');
  const [submitting, setSubmitting] = React.useState(false);
  const [error, setError] = React.useState('');

  const title =
    mode.kind === 'new-nexus'
      ? '新建平级协作 Nexus'
      : mode.kind === 'add-peer'
        ? '拉入平级 Peer 节点'
        : '上下文分叉 (nexus_fork_peer)';

  const handleSubmit = async (ev: React.FormEvent) => {
    ev.preventDefault();
    setSubmitting(true);
    setError('');
    try {
      if (mode.kind === 'new-nexus') {
        const res = await createNexusApi({
          name,
          cwd: cwd.trim() || '.',
          initialPeer: {
            alias,
            harness,
            role,
            model: model.trim() || undefined,
            prompt: prompt.trim() || undefined,
          },
        });
        onSuccess(res.nexus.peers[0]?.peerId);
      } else if (mode.kind === 'add-peer') {
        const res = (await spawnPeerApi(mode.nexusId, {
          alias,
          harness,
          role,
          model: model.trim() || undefined,
          prompt: prompt.trim() || undefined,
        })) as { peer: PeerRecord };
        onSuccess(res.peer.peerId);
      } else {
        const res = (await forkPeerApi(mode.nexusId, {
          fromPeer: fromPeer || undefined,
          alias,
          harness,
          role,
          model: model.trim() || undefined,
          prompt: prompt.trim() || '继续完成当前上下文分支任务。',
          lifecycle,
        })) as { peer: PeerRecord };
        onSuccess(res.peer.peerId);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="dshn-modal-backdrop" role="dialog" aria-modal="true" aria-label={title}>
      <form className="dshn-modal-dialog" onSubmit={(e) => void handleSubmit(e)}>
        <div className="dshn-modal-header">
          <span>{title}</span>
          <button type="button" className="dshn-btn" onClick={onClose} aria-label="关闭弹窗">
            <Icon name="Close" size={14} />
          </button>
        </div>

        <Scrollbar className="dshn-modal-scroll">
          <div className="dshn-modal-body">
            {error && <div className="dshn-error">{error}</div>}

            {mode.kind === 'new-nexus' && (
              <>
                <div className="dshn-field">
                  <label>Nexus 名称</label>
                  <input
                    className="dshn-input"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    required
                  />
                </div>
                <div className="dshn-field">
                  <label>共享工作区根目录 (cwd)</label>
                  <input
                    className="dshn-input"
                    placeholder="绝对路径，留空使用当前进程工作目录"
                    value={cwd}
                    onChange={(e) => setCwd(e.target.value)}
                  />
                </div>
              </>
            )}

            {mode.kind === 'fork-peer' && (
              <>
                <div className="dshn-field">
                  <label>分叉来源节点</label>
                  <select
                    className="dshn-select"
                    value={fromPeer}
                    onChange={(e) => setFromPeer(e.target.value)}
                  >
                    {mode.peers.map((p) => (
                      <option key={p.peerId} value={p.peerId}>
                        {p.alias} ({p.harness})
                      </option>
                    ))}
                  </select>
                </div>
                <div className="dshn-field">
                  <label>分叉生命周期形态</label>
                  <select
                    className="dshn-select"
                    value={lifecycle}
                    onChange={(e) => setLifecycle(e.target.value as PeerLifecycle)}
                  >
                    <option value="peer">peer（长期驻留平级协作）</option>
                    <option value="one-shot">one-shot（单轮调研/核验后自动汇报并归档）</option>
                  </select>
                </div>
              </>
            )}

            <div className="dshn-field">
              <label>节点别名 (alias)</label>
              <input
                className="dshn-input"
                value={alias}
                onChange={(e) => setAlias(e.target.value)}
                required
              />
            </div>

            <div className="dshn-field">
              <label>原生 Harness 引擎</label>
              <select
                className="dshn-select"
                value={harness}
                onChange={(e) => setHarness(e.target.value as HarnessId)}
              >
                {(['dsh-native', 'codex', 'agy-acp', 'claude-code'] as HarnessId[]).map((id) => {
                  const probe = harnesses.find((h) => h.harness === id);
                  const label =
                    id === 'dsh-native'
                      ? 'DeepSeek 原生 (dsh-native)'
                      : id === 'codex'
                        ? 'OpenAI Codex (app-server)'
                        : id === 'agy-acp'
                          ? 'Google Antigravity (agy acp)'
                          : 'Anthropic Claude Code (SDK)';
                  return (
                    <option key={id} value={id}>
                      {label} {probe && !probe.available ? '· 未检测到 CLI' : ''}
                    </option>
                  );
                })}
              </select>
            </div>

            <div className="dshn-field">
              <label>节点角色说明 (role)</label>
              <input
                className="dshn-input"
                value={role}
                onChange={(e) => setRole(e.target.value)}
              />
            </div>

            <div className="dshn-field">
              <label>指定模型 ID（可选）</label>
              <input
                className="dshn-input"
                placeholder="留空则采用各 Harness 默认模型"
                value={model}
                onChange={(e) => setModel(e.target.value)}
              />
            </div>

            <div className="dshn-field">
              <label>初始任务指令（可选）</label>
              <textarea
                className="dshn-textarea"
                placeholder="输入首条协作指令..."
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
              />
            </div>
          </div>
        </Scrollbar>

        <div className="dshn-modal-footer">
          <button type="button" className="dshn-btn" onClick={onClose}>
            取消
          </button>
          <button type="submit" className="dshn-btn primary" disabled={submitting}>
            {submitting ? '正在创建…' : '确认创建'}
          </button>
        </div>
      </form>
    </div>
  );
}
