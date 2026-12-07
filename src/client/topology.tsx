import * as React from 'react';
import type { TopologySnapshot } from '../protocol/types.js';

/**
 * SVG 平级协作拓扑图：
 * - 圆形对称确定性布局，支持任意数量平级 Peer；
 * - 虚线展示 `forkedFromPeerId` 分叉血缘；
 * - 实线箭头展示近期 `nexus_send` 协作通信；
 * - 橙色虚线标注活跃 `nexus_wait` 等待依赖；
 * - 点击节点直接切换到该 Peer 的 DSH 原生会话。
 */
export function TopologyGraph({
  snapshot,
  onSelectPeer,
}: {
  snapshot: TopologySnapshot;
  onSelectPeer(peerId: string): void;
}): React.ReactElement {
  const peers = snapshot.nexus.peers.filter((p) => p.status !== 'closed');
  if (peers.length === 0) {
    return <div className="dshn-sub">当前 Nexus 暂无活跃节点。</div>;
  }

  const width = 340;
  const height = 250;
  const cx = width / 2;
  const cy = height / 2;
  const radius = peers.length === 1 ? 0 : 84;

  const positions = new Map<string, { x: number; y: number }>();
  peers.forEach((peer, index) => {
    const angle = (index / peers.length) * Math.PI * 2 - Math.PI / 2;
    positions.set(peer.peerId, {
      x: cx + Math.cos(angle) * radius,
      y: cy + Math.sin(angle) * radius,
    });
  });

  const now = Date.now();

  return (
    <div className="dshn-card">
      <svg viewBox={`0 0 ${width} ${height}`} width="100%" style={{ maxHeight: 260 }}>
        <defs>
          <marker id="dshn-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto">
            <path d="M 0 1 L 10 5 L 0 9 z" fill="#3b82f6" />
          </marker>
          <marker id="dshn-wait-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto">
            <path d="M 0 1 L 10 5 L 0 9 z" fill="#f59e0b" />
          </marker>
        </defs>

        {/* Fork 血缘虚线 */}
        {peers.map((peer) => {
          if (!peer.forkedFromPeerId) return null;
          const from = positions.get(peer.forkedFromPeerId);
          const to = positions.get(peer.peerId);
          if (!from || !to) return null;
          return (
            <line
              key={`fork-${peer.peerId}`}
              x1={from.x}
              y1={from.y}
              x2={to.x}
              y2={to.y}
              stroke="#8b5cf6"
              strokeWidth={1.6}
              strokeDasharray="4 3"
              opacity={0.75}
            />
          );
        })}

        {/* 近期消息协作连线 */}
        {snapshot.edges
          .filter((e) => e.kind === 'message')
          .slice(-12)
          .map((edge) => {
            const from = positions.get(edge.fromPeerId);
            const to = positions.get(edge.toPeerId);
            if (!from || !to) return null;
            const fresh = now - edge.timestamp < 8000;
            return (
              <line
                key={edge.id}
                x1={from.x}
                y1={from.y}
                x2={to.x}
                y2={to.y}
                stroke="#3b82f6"
                strokeWidth={fresh ? 2.4 : 1.3}
                opacity={fresh ? 0.95 : 0.45}
                markerEnd="url(#dshn-arrow)"
              />
            );
          })}

        {/* 活跃 Wait-For 阻塞等待线 */}
        {snapshot.waitEdges.map((w) => {
          const from = positions.get(w.waiterPeerId);
          const to = positions.get(w.targetPeerId);
          if (!from || !to) return null;
          return (
            <line
              key={`wait-${w.waiterPeerId}-${w.targetPeerId}`}
              x1={from.x}
              y1={from.y}
              x2={to.x}
              y2={to.y}
              stroke="#f59e0b"
              strokeWidth={1.8}
              strokeDasharray="2 3"
              markerEnd="url(#dshn-wait-arrow)"
            />
          );
        })}

        {/* Peer 节点圆环 */}
        {peers.map((peer) => {
          const pos = positions.get(peer.peerId)!;
          const fill = statusColor(peer.status);
          return (
            <g
              key={peer.peerId}
              transform={`translate(${pos.x}, ${pos.y})`}
              style={{ cursor: 'pointer' }}
              onClick={() => onSelectPeer(peer.peerId)}
            >
              <circle r={20} fill={fill} fillOpacity={0.16} stroke={fill} strokeWidth={2} />
              <text
                y={3}
                textAnchor="middle"
                fontSize={10}
                fontWeight={600}
                fill="currentColor"
              >
                {peer.alias.slice(0, 10)}
              </text>
              <text y={32} textAnchor="middle" fontSize={9} fill="currentColor" opacity={0.7}>
                {harnessShort(peer.harness)}
              </text>
            </g>
          );
        })}
      </svg>
      <div className="dshn-sub">
        蓝线: 消息通信 · 紫虚线: 分叉血缘 · 橙点线: Wait-For 等待 · 点击节点跳转对话
      </div>
    </div>
  );
}

function statusColor(status: string): string {
  switch (status) {
    case 'running':
      return '#3b82f6';
    case 'idle':
      return '#10b981';
    case 'waiting_approval':
      return '#f59e0b';
    case 'error':
      return '#ef4444';
    default:
      return '#8b5cf6';
  }
}

function harnessShort(harness: string): string {
  switch (harness) {
    case 'dsh-native':
      return 'DeepSeek';
    case 'codex':
      return 'Codex';
    case 'agy-acp':
      return 'AGY';
    case 'claude-code':
      return 'Claude';
    default:
      return harness;
  }
}
