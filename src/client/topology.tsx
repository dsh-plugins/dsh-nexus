import * as React from 'react';
import type { TopologySnapshot } from '../protocol/types.js';
import {
  computeEdgeSegment,
  formatHarnessShortName,
  formatPeerStatusLabel,
} from './client-helpers.js';

const NODE_RADIUS = 26;

/**
 * SVG 平级协作拓扑图：
 * - 对称确定性布局，边缘自适应圆周外沿收束，避免连线穿透节点文字；
 * - 双向近期消息自动曲线分离，橙色点线标注阻塞等待，紫虚线标注分叉血缘；
 * - 点击节点可直接切换到该 Peer 的原生会话。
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
    return (
      <div className="dshn-empty" style={{ padding: '24px 12px' }}>
        <p>当前协作网暂无活跃节点。</p>
      </div>
    );
  }

  const width = 420;
  const height = 300;
  const cx = width / 2;
  const cy = height / 2;
  const ringRadius = peers.length === 1 ? 0 : peers.length <= 4 ? 92 : 104;

  const positions = new Map<string, { x: number; y: number }>();
  peers.forEach((peer, index) => {
    const angle = (index / peers.length) * Math.PI * 2 - Math.PI / 2;
    positions.set(peer.peerId, {
      x: cx + Math.cos(angle) * ringRadius,
      y: cy + Math.sin(angle) * ringRadius,
    });
  });

  const now = Date.now();
  const recentMessages = snapshot.edges
    .filter((e) => e.kind === 'message')
    .slice(-12);

  return (
    <div className="dshn-topology-wrap">
      <div className="dshn-topology-stage">
        <svg viewBox={`0 0 ${width} ${height}`} width="100%" style={{ display: 'block', maxHeight: 300 }}>
          <defs>
            <pattern id="dshn-dot-grid" width="18" height="18" patternUnits="userSpaceOnUse">
              <circle cx="9" cy="9" r="0.9" fill="currentColor" opacity="0.08" />
            </pattern>
            <marker id="dshn-arrow" viewBox="0 0 10 10" refX="7" refY="5" markerWidth="6" markerHeight="6" orient="auto">
              <path d="M 0 1 L 10 5 L 0 9 z" fill="#3b82f6" />
            </marker>
            <marker id="dshn-wait-arrow" viewBox="0 0 10 10" refX="7" refY="5" markerWidth="6" markerHeight="6" orient="auto">
              <path d="M 0 1 L 10 5 L 0 9 z" fill="#f59e0b" />
            </marker>
          </defs>

          <rect x="0" y="0" width={width} height={height} fill="url(#dshn-dot-grid)" />

          {/* Fork 血缘虚线 */}
          {peers.map((peer) => {
            if (!peer.forkedFromPeerId) return null;
            const from = positions.get(peer.forkedFromPeerId);
            const to = positions.get(peer.peerId);
            if (!from || !to) return null;
            const seg = computeEdgeSegment(from, to, NODE_RADIUS, 0);
            if (!seg) return null;
            return (
              <path
                key={`fork-${peer.peerId}`}
                d={seg.d}
                fill="none"
                stroke="#8b5cf6"
                strokeWidth={1.6}
                strokeDasharray="4 3"
                opacity={0.78}
              />
            );
          })}

          {/* 近期消息协作连线（双向自动弧线分离） */}
          {recentMessages.map((edge) => {
            const from = positions.get(edge.fromPeerId);
            const to = positions.get(edge.toPeerId);
            if (!from || !to) return null;
            const hasReverse = recentMessages.some(
              (m) => m.fromPeerId === edge.toPeerId && m.toPeerId === edge.fromPeerId,
            );
            const seg = computeEdgeSegment(from, to, NODE_RADIUS, hasReverse ? 18 : 0);
            if (!seg) return null;
            const fresh = now - edge.timestamp < 8000;
            return (
              <path
                key={edge.id}
                d={seg.d}
                fill="none"
                stroke="#3b82f6"
                strokeWidth={fresh ? 2.2 : 1.4}
                opacity={fresh ? 0.95 : 0.48}
                markerEnd="url(#dshn-arrow)"
              />
            );
          })}

          {/* 活跃 Wait-For 阻塞等待线 */}
          {snapshot.waitEdges.map((w) => {
            const from = positions.get(w.waiterPeerId);
            const to = positions.get(w.targetPeerId);
            if (!from || !to) return null;
            const seg = computeEdgeSegment(from, to, NODE_RADIUS, -14);
            if (!seg) return null;
            return (
              <path
                key={`wait-${w.waiterPeerId}-${w.targetPeerId}`}
                d={seg.d}
                fill="none"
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
            const stroke = statusColor(peer.status);
            const showHalo = peer.status === 'running' || peer.status === 'waiting_approval';
            const label = peer.alias.length > 8 ? `${peer.alias.slice(0, 7)}…` : peer.alias;
            const tooltip = `${peer.alias} (${formatHarnessShortName(peer.harness)}) · ${formatPeerStatusLabel(peer.status)}${peer.model ? ` · ${peer.model}` : ''}`;

            return (
              <g
                key={peer.peerId}
                transform={`translate(${pos.x}, ${pos.y})`}
                style={{ cursor: 'pointer' }}
                onClick={() => onSelectPeer(peer.peerId)}
              >
                <title>{tooltip}</title>
                {showHalo && (
                  <circle
                    r={NODE_RADIUS + 5}
                    fill="none"
                    stroke={stroke}
                    strokeWidth={1.5}
                    opacity={0.35}
                  />
                )}
                <circle
                  r={NODE_RADIUS}
                  fill={stroke}
                  fillOpacity={0.14}
                  stroke={stroke}
                  strokeWidth={2}
                />
                <text
                  y={4}
                  textAnchor="middle"
                  fontSize={12}
                  fontWeight={600}
                  fill="currentColor"
                >
                  {label}
                </text>
                <text
                  y={NODE_RADIUS + 16}
                  textAnchor="middle"
                  fontSize={12}
                  fill="currentColor"
                  opacity={0.72}
                >
                  {formatHarnessShortName(peer.harness)}
                </text>
              </g>
            );
          })}
        </svg>
      </div>

      <div className="dshn-topology-legend">
        <span className="dshn-legend-item">
          <svg width="20" height="8" aria-hidden>
            <line x1="0" y1="4" x2="20" y2="4" stroke="#3b82f6" strokeWidth="2" />
          </svg>
          <span>消息通信</span>
        </span>
        <span className="dshn-legend-item">
          <svg width="20" height="8" aria-hidden>
            <line x1="0" y1="4" x2="20" y2="4" stroke="#8b5cf6" strokeWidth="1.6" strokeDasharray="4 3" />
          </svg>
          <span>分叉血缘</span>
        </span>
        <span className="dshn-legend-item">
          <svg width="20" height="8" aria-hidden>
            <line x1="0" y1="4" x2="20" y2="4" stroke="#f59e0b" strokeWidth="1.8" strokeDasharray="2 3" />
          </svg>
          <span>等待依赖</span>
        </span>
        <span style={{ marginLeft: 'auto' }}>点击节点切换对话</span>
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
