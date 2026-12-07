import * as React from 'react';
import { Icon, Scrollbar, injectStyle, type DshLoaderUi } from '@dsh-plugin/dsh-loader/client';
import { PACKAGE_NAME, type PeerRecord } from '../protocol/types.js';
import { controlPeerApi, useNexusList, useNexusSnapshot } from './api.js';
import { GlobalApprovalBanner } from './approval-banner.js';
import { BlackboardView, FileLeasesView } from './blackboard.js';
import {
  NEXUS_MAIN_PANEL_ID,
  NEXUS_RESOURCE_PREFIX,
  openNexusSurface,
  parseNexusContentId,
  type LayoutLike,
  type SidebarRightLike,
} from './client-helpers.js';
import { NexusActionModal, type ModalMode } from './create-modal.js';
import { NEXUS_CSS } from './style.js';
import { NexusToolCard, type ToolViewOwnerProps } from './tool-presenters.js';
import { TopologyGraph } from './topology.js';

export const name = PACKAGE_NAME;
export const inject = ['dshLoaderUi', 'slots'];

const NEXUS_TOOL_NAMES = [
  'nexus_list_peers',
  'nexus_spawn_peer',
  'nexus_fork_peer',
  'nexus_send',
  'nexus_wait',
  'nexus_read_peer',
  'nexus_board',
  'nexus_control_peer',
];

interface ClientContext {
  dshLoaderUi: DshLoaderUi;
  get?(key: string): unknown;
  inject?(deps: readonly string[], callback: (scope: ClientContext) => void): unknown;
  effect(effect: () => () => void, label?: string): unknown;
}

interface SlotsService {
  inject(name: string, callback: () => () => void): () => void;
  register(
    options: { name: string; id?: string; key?: string; order?: number; label?: string | (() => string) },
    component: React.ComponentType<any>,
  ): () => void;
}

interface SidebarRightTabsService {
  register(options: {
    id: string;
    kind: string;
    keepMounted: boolean;
    patterns: string[];
    title(address: string): string;
    canOpen(address: string): boolean;
  }): () => void;
}

interface ClientSessionsService {
  open?(sessionId: string): void;
}

interface ClientUiWorkspaceService {
  openSession?(target: string): void;
}

/**
 * DSH Web UI 客户端扩展入口：
 * - 100% 复用 DSH 原生对话区；
 * - 注册左侧全局 Nexus 面板（sidebar.panellist + main）以及响应式右侧栏面板（sidebarRight / sidebarRightTabs）、
 *   页脚快捷入口、会话头徽标、底部全局审批横幅及 8 个工具 Presenter。
 */
export function apply(ctx: ClientContext): void {
  const getService = <T,>(key: string): T | undefined => {
    return (ctx.dshLoaderUi.services?.get(key) ?? ctx.get?.(key)) as T | undefined;
  };

  const slots = getService<SlotsService>('slots');
  if (!slots) {
    throw new Error('dsh-nexus-client 缺少必须的客户端槽位服务 slots。');
  }

  const openSession = (sessionId: string) => {
    const uiWorkspace = getService<ClientUiWorkspaceService>('uiWorkspace');
    if (uiWorkspace?.openSession) {
      uiWorkspace.openSession(sessionId);
      return;
    }
    const sessions = getService<ClientSessionsService>('sessions');
    if (sessions?.open) {
      sessions.open(sessionId);
      return;
    }
    console.error(`[dsh-nexus] 无法跳转到会话 ${sessionId}：客户端 uiWorkspace.openSession 与 sessions.open 服务均不可用。`);
  };

  const openNexusPanel = (nexusId = 'overview', options?: { preferGlobal?: boolean }) => {
    openNexusSurface({
      nexusId,
      preferGlobal: options?.preferGlobal,
      sidebar: getService<SidebarRightLike>('sidebarRight'),
      layout: getService<LayoutLike>('layout'),
      warn: (msg) => console.warn(msg),
    });
  };

  function NexusPanelIcon({ size }: { size?: number }): React.ReactElement {
    return <Icon name="Apps" size={size ?? 16} />;
  }

  function GlobalMainPanel(): React.ReactElement {
    return <NexusWorkspacePanel onOpenSession={openSession} />;
  }

  function SidebarTab({
    useTabInfo,
  }: {
    useTabInfo(): { tab: { contentId: string } };
  }): React.ReactElement {
    const { tab } = useTabInfo();
    const initialId = parseNexusContentId(tab?.contentId);
    return (
      <NexusWorkspacePanel
        initialNexusId={initialId}
        onOpenSession={openSession}
      />
    );
  }

  function HeaderAction({ sessionId }: { sessionId: string }): React.ReactElement {
    const { nexuses, approvals } = useNexusList();
    const owner = nexuses.find((n) => n.peers.some((p) => p.peerId === sessionId));
    const peer = owner?.peers.find((p) => p.peerId === sessionId);
    const otherApprovals = owner
      ? approvals.filter((a) => a.nexusId === owner.id && a.peerId !== sessionId).length
      : 0;

    return (
      <button
        type="button"
        className="dshn-header-pill"
        onClick={() => openNexusPanel(owner?.id ?? 'overview')}
        title="打开 Nexus 网状协作面板"
      >
        <Icon name="Apps" size={13} />
        <span>{peer ? `Nexus · ${peer.alias}` : 'Nexus 协同'}</span>
        {otherApprovals > 0 && <span className="dshn-badge accent">{otherApprovals} 待批</span>}
      </button>
    );
  }

  function FooterAction({ wide }: { wide: boolean }): React.ReactElement {
    return (
      <button
        type="button"
        className="dshn-header-pill"
        style={{ width: wide ? '100%' : undefined, justifyContent: 'center' }}
        onClick={() => openNexusPanel('overview')}
        title="打开 Nexus 网状协同面板"
      >
        <Icon name="Apps" size={14} />
        {wide && <span>Nexus 网状协同</span>}
      </button>
    );
  }

  function ApprovalDock({
    sessionId,
    session,
  }: {
    sessionId?: string;
    session?: { id?: string; sessionId?: string };
  }): React.ReactElement | null {
    return (
      <GlobalApprovalBanner
        currentSessionId={sessionId ?? session?.sessionId ?? session?.id ?? ''}
        onOpenSession={openSession}
      />
    );
  }

  ctx.effect(() => injectStyle(name, 'nexus.css', NEXUS_CSS), 'dsh-nexus:styles');

  ctx.effect(
    () =>
      slots.inject('sidebar.panellist', () =>
        slots.register(
          { name: 'sidebar.panellist', id: NEXUS_MAIN_PANEL_ID, order: 30, label: () => 'Nexus 网状协同' },
          NexusPanelIcon,
        ),
      ),
    'dsh-nexus:panel-list',
  );

  ctx.effect(
    () =>
      slots.inject('main', () =>
        slots.register({ name: 'main', key: NEXUS_MAIN_PANEL_ID }, GlobalMainPanel),
      ),
    'dsh-nexus:main-panel',
  );

  ctx.effect(
    () =>
      slots.inject('conversation.session.header.actions', () =>
        slots.register({ name: 'conversation.session.header.actions', id: name, order: 12 }, HeaderAction),
      ),
    'dsh-nexus:header-action',
  );

  ctx.effect(
    () =>
      slots.inject('sidebar.footer.action', () =>
        slots.register({ name: 'sidebar.footer.action', id: name, order: 20 }, FooterAction),
      ),
    'dsh-nexus:footer-action',
  );

  ctx.effect(
    () =>
      slots.inject('conversation.input.dock', () =>
        slots.register({ name: 'conversation.input.dock', id: name, order: 5 }, ApprovalDock),
      ),
    'dsh-nexus:approval-dock',
  );

  for (const toolName of NEXUS_TOOL_NAMES) {
    ctx.effect(
      () =>
        slots.inject('tool.call.toolview', () =>
          slots.register({ name: 'tool.call.toolview', key: toolName }, (props: ToolViewOwnerProps) => (
            <NexusToolCard {...props} onOpenSession={openSession} />
          )),
        ),
      `dsh-nexus:tool:${toolName}`,
    );
  }

  const mountRightSidebar = (scopeCtx: ClientContext) => {
    const tabs = (scopeCtx.get?.('sidebarRightTabs') ?? getService<SidebarRightTabsService>('sidebarRightTabs')) as
      | SidebarRightTabsService
      | undefined;
    const sidebar = (scopeCtx.get?.('sidebarRight') ?? getService<SidebarRightLike>('sidebarRight')) as
      | SidebarRightLike
      | undefined;
    if (!tabs || !sidebar) {
      return;
    }

    const effectFn = typeof scopeCtx.effect === 'function' ? scopeCtx.effect.bind(scopeCtx) : ctx.effect.bind(ctx);
    effectFn(
      () =>
        tabs.register({
          id: name,
          kind: 'dsh-nexus',
          keepMounted: true,
          patterns: [`${NEXUS_RESOURCE_PREFIX}**`],
          title: () => 'Nexus 协同网络',
          canOpen: (addr) => addr.startsWith(NEXUS_RESOURCE_PREFIX),
        }),
      'dsh-nexus:tabs',
    );

    effectFn(
      () =>
        slots.inject('sidebar.right.pane.tab', () =>
          slots.register({ name: 'sidebar.right.pane.tab', key: name }, SidebarTab),
        ),
      'dsh-nexus:right-tab',
    );
  };

  if (typeof ctx.inject === 'function') {
    ctx.inject(['sidebarRight', 'sidebarRightTabs'], (scope) => {
      mountRightSidebar(scope);
    });
  } else {
    mountRightSidebar(ctx);
  }
}

function NexusWorkspacePanel({
  initialNexusId,
  onOpenSession,
}: {
  initialNexusId?: string;
  onOpenSession(sessionId: string): void;
}): React.ReactElement {
  const { nexuses, harnesses, error: listError, refresh } = useNexusList();
  const [selectedId, setSelectedId] = React.useState<string | undefined>(initialNexusId);
  const [tab, setTab] = React.useState<'peers' | 'topology' | 'board' | 'locks'>('peers');
  const [modal, setModal] = React.useState<ModalMode | null>(null);

  React.useEffect(() => {
    if (initialNexusId) {
      setSelectedId(initialNexusId);
    }
  }, [initialNexusId]);

  React.useEffect(() => {
    if (!selectedId && nexuses.length > 0) {
      setSelectedId(nexuses[0].id);
    }
  }, [nexuses, selectedId]);

  const { snapshot, error: snapError, refresh: refreshSnap } = useNexusSnapshot(selectedId);

  const reloadAll = () => {
    refresh();
    refreshSnap();
  };

  return (
    <section className="dshn-panel" aria-label="Nexus 多智能体协同网">
      <div className="dshn-toolbar">
        <div className="dshn-title-group">
          <Icon name="Apps" size={16} />
          <select
            className="dshn-select"
            style={{ maxWidth: 165 }}
            value={selectedId ?? ''}
            onChange={(e) => setSelectedId(e.target.value)}
            aria-label="选择 Nexus"
          >
            {nexuses.map((n) => (
              <option key={n.id} value={n.id}>
                {n.name} ({n.peers.filter((p) => p.status !== 'closed').length})
              </option>
            ))}
          </select>
        </div>
        <div className="dshn-actions">
          {snapshot && (
            <>
              <button
                type="button"
                className="dshn-btn"
                onClick={() => setModal({ kind: 'add-peer', nexusId: snapshot.nexus.id })}
                title="加入平级节点"
              >
                <Icon name="Add" size={13} /> 节点
              </button>
              <button
                type="button"
                className="dshn-btn"
                onClick={() =>
                  setModal({
                    kind: 'fork-peer',
                    nexusId: snapshot.nexus.id,
                    peers: snapshot.nexus.peers.filter((p) => p.status !== 'closed'),
                  })
                }
                title="分叉上下文"
              >
                <Icon name="GitBranch" size={13} /> 分叉
              </button>
            </>
          )}
          <button
            type="button"
            className="dshn-btn primary"
            onClick={() => setModal({ kind: 'new-nexus' })}
          >
            新建
          </button>
          <button type="button" className="dshn-btn" onClick={reloadAll} aria-label="刷新">
            <Icon name="Refresh" size={13} />
          </button>
        </div>
      </div>

      <div className="dshn-tabs">
        <button type="button" className={`dshn-tab ${tab === 'peers' ? 'active' : ''}`} onClick={() => setTab('peers')}>
          节点 ({snapshot?.nexus.peers.length ?? 0})
        </button>
        <button type="button" className={`dshn-tab ${tab === 'topology' ? 'active' : ''}`} onClick={() => setTab('topology')}>
          拓扑
        </button>
        <button type="button" className={`dshn-tab ${tab === 'board' ? 'active' : ''}`} onClick={() => setTab('board')}>
          黑板 ({snapshot?.nexus.board.tasks.length ?? 0})
        </button>
        <button type="button" className={`dshn-tab ${tab === 'locks' ? 'active' : ''}`} onClick={() => setTab('locks')}>
          文件锁 ({snapshot?.leases.length ?? 0})
        </button>
      </div>

      {(listError || snapError) && <div className="dshn-error">{listError || snapError}</div>}

      <Scrollbar className="dshn-scroll">
        {!snapshot ? (
          <div className="dshn-body">
            <div className="dshn-card">
              <div className="dshn-sub">暂无活跃 Nexus。点击右上角「新建」创建平级多 Agent 协作空间。</div>
            </div>
          </div>
        ) : tab === 'peers' ? (
          <PeerListView snapshot={snapshot} onOpenSession={onOpenSession} onChanged={reloadAll} />
        ) : tab === 'topology' ? (
          <div className="dshn-body">
            <TopologyGraph snapshot={snapshot} onSelectPeer={onOpenSession} />
          </div>
        ) : tab === 'board' ? (
          <BlackboardView snapshot={snapshot} />
        ) : (
          <FileLeasesView snapshot={snapshot} onChanged={reloadAll} />
        )}
      </Scrollbar>

      {modal && (
        <NexusActionModal
          mode={modal}
          harnesses={harnesses}
          onClose={() => setModal(null)}
          onSuccess={(peerId) => {
            setModal(null);
            reloadAll();
            if (peerId) onOpenSession(peerId);
          }}
        />
      )}
    </section>
  );
}

function PeerListView({
  snapshot,
  onOpenSession,
  onChanged,
}: {
  snapshot: NonNullable<ReturnType<typeof useNexusSnapshot>['snapshot']>;
  onOpenSession(sessionId: string): void;
  onChanged(): void;
}): React.ReactElement {
  const [actionError, setActionError] = React.useState('');
  const peers = snapshot.nexus.peers;
  const oneShotsByParent = new Map<string, PeerRecord[]>();
  const topPeers: PeerRecord[] = [];

  for (const peer of peers) {
    if (peer.lifecycle === 'one-shot' && peer.forkedFromPeerId) {
      const list = oneShotsByParent.get(peer.forkedFromPeerId) ?? [];
      list.push(peer);
      oneShotsByParent.set(peer.forkedFromPeerId, list);
    } else {
      topPeers.push(peer);
    }
  }

  const renderRow = (peer: PeerRecord, nested = false) => {
    const heldCount = snapshot.leases.filter((l) => l.ownerPeerId === peer.peerId).length;
    return (
      <div
        key={peer.peerId}
        className={`dshn-peer-row ${nested ? 'nested' : ''}`}
        onClick={() => onOpenSession(peer.peerId)}
      >
        <span className={`dshn-dot ${peer.status}`} />
        <div className="dshn-peer-meta">
          <div className="dshn-peer-name">
            <span>{peer.alias}</span>
            <span className="dshn-badge">{peer.harness}</span>
            {peer.lifecycle === 'one-shot' && <span className="dshn-badge accent">one-shot</span>}
            {heldCount > 0 && (
              <span className="dshn-badge">
                <Icon name="Lock" size={10} /> {heldCount}
              </span>
            )}
          </div>
          <div className="dshn-sub">
            {peer.role}
            {peer.model ? ` · ${peer.model}` : ''}
            {peer.lastError ? ` · 错误: ${peer.lastError}` : ''}
          </div>
        </div>
        <div className="dshn-actions" onClick={(e) => e.stopPropagation()}>
          {peer.status === 'running' && (
            <button
              type="button"
              className="dshn-btn"
              title="中止当前轮次"
              onClick={() => {
                setActionError('');
                void controlPeerApi(snapshot.nexus.id, peer.peerId, 'cancel')
                  .then(onChanged)
                  .catch((err) => setActionError(err instanceof Error ? err.message : String(err)));
              }}
            >
              <Icon name="Stop" size={12} />
            </button>
          )}
          {peer.status !== 'closed' && (
            <button
              type="button"
              className="dshn-btn danger"
              title="关闭归档节点"
              onClick={() => {
                setActionError('');
                void controlPeerApi(snapshot.nexus.id, peer.peerId, 'close')
                  .then(onChanged)
                  .catch((err) => setActionError(err instanceof Error ? err.message : String(err)));
              }}
            >
              <Icon name="Close" size={12} />
            </button>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="dshn-body">
      {actionError && <div className="dshn-error">{actionError}</div>}
      <div className="dshn-sub">共享目录: {snapshot.nexus.cwd}</div>
      {topPeers.map((peer) => (
        <React.Fragment key={peer.peerId}>
          {renderRow(peer, false)}
          {(oneShotsByParent.get(peer.peerId) ?? []).map((child) => renderRow(child, true))}
        </React.Fragment>
      ))}
    </div>
  );
}
