import * as React from 'react';
import {
  DshIconProvider,
  DshMenu,
  Icon,
  Scrollbar,
  injectStyle,
  type DshLoaderUi,
  type MenuEntry,
} from '@dsh-plugin/dsh-loader/client';
import { PACKAGE_NAME, type PeerRecord } from '../protocol/types.js';
import { controlPeerApi, useNexusList, useNexusSnapshot } from './api.js';
import { GlobalApprovalBanner } from './approval-banner.js';
import { BlackboardView, FileLeasesView } from './blackboard.js';
import {
  HARNESS_ORDER,
  NEXUS_MAIN_PANEL_ID,
  NEXUS_RESOURCE_PREFIX,
  formatHarnessShortName,
  formatPeerStatusLabel,
  formatReasoningEffortShortLabel,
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

const NEW_NEXUS_MENU_ID = '__new_nexus__';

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
 *   页脚快捷入口、会话头触发器、底部全局审批横幅及 8 个工具 Presenter。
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
    return (
      <DshIconProvider>
        <NexusWorkspacePanel onOpenSession={openSession} />
      </DshIconProvider>
    );
  }

  function SidebarTab({
    useTabInfo,
  }: {
    useTabInfo(): { tab: { contentId: string } };
  }): React.ReactElement {
    const { tab } = useTabInfo();
    const initialId = parseNexusContentId(tab?.contentId);
    return (
      <DshIconProvider>
        <NexusWorkspacePanel
          initialNexusId={initialId}
          onOpenSession={openSession}
        />
      </DshIconProvider>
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
        className="dshn-header-trigger"
        onClick={() => openNexusPanel(owner?.id ?? 'overview')}
        title="打开 Nexus 网状协作面板"
      >
        {peer ? <span className={`dshn-dot ${peer.status}`} /> : <Icon name="Apps" size={14} />}
        <span>{peer ? `Nexus · ${peer.alias}` : 'Nexus 协同'}</span>
        {otherApprovals > 0 && (
          <span className="dshn-inline-accent dshn-num">{otherApprovals} 待批</span>
        )}
      </button>
    );
  }

  function FooterAction({ wide }: { wide: boolean }): React.ReactElement {
    return (
      <button
        type="button"
        className="dshn-footer-btn"
        style={{ width: wide ? '100%' : undefined, justifyContent: wide ? 'flex-start' : 'center' }}
        onClick={() => openNexusPanel('overview')}
        title="打开 Nexus 网状协同面板"
      >
        <Icon name="Apps" size={15} />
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
  const [switcherOpen, setSwitcherOpen] = React.useState(false);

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

  const activePeers = snapshot
    ? snapshot.nexus.peers.filter((p) => p.status !== 'closed')
    : [];

  const switcherItems = React.useMemo<MenuEntry[]>(
    () =>
      nexuses.map((n) => ({
        id: n.id,
        label: `${n.name} (${n.peers.filter((p) => p.status !== 'closed').length})`,
      })),
    [nexuses],
  );

  const switcherFooter = React.useMemo<MenuEntry[]>(
    () => [
      {
        id: NEW_NEXUS_MENU_ID,
        label: '新建协作网',
        icon: <Icon name="Add" size={13} />,
      },
    ],
    [],
  );

  const currentNexusEntry = nexuses.find((n) => n.id === selectedId) ?? snapshot?.nexus;

  return (
    <section className="dshn-panel" aria-label="Nexus 多智能体协同网">
      <div className="dshn-toolbar">
        <div className="dshn-title-group">
          {nexuses.length > 0 ? (
            <>
              <DshMenu
                open={switcherOpen}
                portal
                dense
                maxRows={8}
                selectedId={selectedId}
                items={switcherItems}
                footer={switcherFooter}
                onSelect={(id) => {
                  setSwitcherOpen(false);
                  if (id === NEW_NEXUS_MENU_ID) {
                    setModal({ kind: 'new-nexus' });
                    return;
                  }
                  setSelectedId(id);
                }}
                onClose={() => setSwitcherOpen(false)}
                anchor={
                  <button
                    type="button"
                    className="dshn-switcher-trigger"
                    aria-label="选择 Nexus"
                    aria-haspopup="menu"
                    aria-expanded={switcherOpen}
                    onClick={() => setSwitcherOpen((v) => !v)}
                  >
                    <Icon name="Apps" size={15} />
                    <span className="dshn-switcher-name">
                      {currentNexusEntry?.name ?? '选择协作网'}
                    </span>
                    <span className="dshn-switcher-count">
                      {currentNexusEntry
                        ? currentNexusEntry.peers.filter((p) => p.status !== 'closed').length
                        : 0}
                    </span>
                    <span className="dshn-switcher-caret" aria-hidden>
                      <Icon name="ChevronDown" size={13} />
                    </span>
                  </button>
                }
              />
              <button
                type="button"
                className="dshn-icon-btn"
                onClick={() => setModal({ kind: 'new-nexus' })}
                title="新建协作网"
                aria-label="新建协作网"
              >
                <Icon name="Add" size={14} />
              </button>
            </>
          ) : (
            <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
              <Icon name="Apps" size={15} />
              <span className="dshn-masthead-title">Nexus 协同网</span>
            </div>
          )}
        </div>

        <div className="dshn-actions">
          {snapshot && (
            <>
              {activePeers.length > 0 && (
                <button
                  type="button"
                  className="dshn-btn ghost"
                  onClick={() =>
                    setModal({
                      kind: 'fork-peer',
                      nexusId: snapshot.nexus.id,
                      peers: activePeers,
                    })
                  }
                  title="分叉上下文"
                >
                  <Icon name="GitBranch" size={13} />
                  <span className="dshn-btn-label-optional">分叉</span>
                </button>
              )}
              <button
                type="button"
                className="dshn-btn primary"
                onClick={() => setModal({ kind: 'add-peer', nexusId: snapshot.nexus.id })}
                title="添加平级 Peer 节点"
              >
                <Icon name="Add" size={13} /> 添加节点
              </button>
            </>
          )}
          <button
            type="button"
            className="dshn-icon-btn"
            onClick={reloadAll}
            aria-label="刷新"
            title="刷新"
          >
            <Icon name="Refresh" size={14} />
          </button>
        </div>
      </div>

      <div className="dshn-tabs">
        <button
          type="button"
          className={`dshn-tab ${tab === 'peers' ? 'active' : ''}`}
          onClick={() => setTab('peers')}
        >
          <span>节点</span>
          <span className="dshn-tab-count">{snapshot?.nexus.peers.length ?? 0}</span>
        </button>
        <button
          type="button"
          className={`dshn-tab ${tab === 'topology' ? 'active' : ''}`}
          onClick={() => setTab('topology')}
        >
          <span>拓扑</span>
        </button>
        <button
          type="button"
          className={`dshn-tab ${tab === 'board' ? 'active' : ''}`}
          onClick={() => setTab('board')}
        >
          <span>黑板</span>
          <span className="dshn-tab-count">{snapshot?.nexus.board.tasks.length ?? 0}</span>
        </button>
        <button
          type="button"
          className={`dshn-tab ${tab === 'locks' ? 'active' : ''}`}
          onClick={() => setTab('locks')}
        >
          <span>文件锁</span>
          <span className="dshn-tab-count">{snapshot?.leases.length ?? 0}</span>
        </button>
      </div>

      {(listError || snapError) && (
        <div style={{ padding: '8px 14px 0' }}>
          <div className="dshn-error">{listError || snapError}</div>
        </div>
      )}

      <Scrollbar className="dshn-scroll">
        {!snapshot ? (
          <div className="dshn-empty">
            <h3>多引擎平级协作网</h3>
            <p>
              在同一工作区协同调度 DeepSeek、Codex、Antigravity 与 Claude 节点，共享黑板任务与文件写锁。
            </p>
            <div className="dshn-readiness-strip">
              {HARNESS_ORDER.map((id) => {
                const probe = harnesses.find((h) => h.harness === id);
                const ready = probe ? Boolean(probe.available) : id === 'dsh-native';
                const stateLabel = probe
                  ? (probe.available ? '就绪' : '未安装')
                  : (id === 'dsh-native' ? '就绪' : '检测中');
                return (
                  <span
                    key={id}
                    className={`dshn-readiness-item ${ready ? '' : 'unavailable'}`}
                    title={probe?.diagnostics?.error || probe?.version || undefined}
                  >
                    <span className={`dshn-dot ${ready ? 'idle' : 'closed'}`} />
                    <span>{formatHarnessShortName(id)}</span>
                    <span>{stateLabel}</span>
                  </span>
                );
              })}
            </div>
            <button
              type="button"
              className="dshn-btn primary"
              onClick={() => setModal({ kind: 'new-nexus' })}
            >
              <Icon name="Add" size={13} /> 新建协作网
            </button>
          </div>
        ) : tab === 'peers' ? (
          <PeerListView
            snapshot={snapshot}
            onOpenSession={onOpenSession}
            onForkPeer={(peerId) =>
              setModal({
                kind: 'fork-peer',
                nexusId: snapshot.nexus.id,
                peers: activePeers,
                defaultFromPeerId: peerId,
              })
            }
            onChanged={reloadAll}
          />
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
  onForkPeer,
  onChanged,
}: {
  snapshot: NonNullable<ReturnType<typeof useNexusSnapshot>['snapshot']>;
  onOpenSession(sessionId: string): void;
  onForkPeer(peerId: string): void;
  onChanged(): void;
}): React.ReactElement {
  const [actionError, setActionError] = React.useState('');
  const [copied, setCopied] = React.useState(false);
  const copyTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);

  React.useEffect(() => {
    return () => {
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const handleCopyCwd = () => {
    void navigator.clipboard?.writeText(snapshot.nexus.cwd).then(
      () => {
        setCopied(true);
        if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
        copyTimerRef.current = setTimeout(() => setCopied(false), 1500);
      },
      () => {},
    );
  };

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
    const showStatusInline =
      peer.status === 'waiting_approval' || peer.status === 'error' || peer.status === 'closed';

    return (
      <div
        key={peer.peerId}
        className={`dshn-peer-row ${nested ? 'nested' : ''}`}
        onClick={() => onOpenSession(peer.peerId)}
      >
        <div className="dshn-peer-leading">
          <span className={`dshn-dot ${peer.status}`} />
        </div>
        <div className="dshn-peer-meta">
          <div className="dshn-peer-line1">
            <span className="dshn-peer-alias">{peer.alias}</span>
            <span className="dshn-meta-sep">·</span>
            <span className="dshn-peer-harness">{formatHarnessShortName(peer.harness)}</span>
            {peer.lifecycle === 'one-shot' && (
              <>
                <span className="dshn-meta-sep">·</span>
                <span className="dshn-inline-accent">单轮分叉</span>
              </>
            )}
            {heldCount > 0 && (
              <>
                <span className="dshn-meta-sep">·</span>
                <span className="dshn-inline-lock" title={`持有 ${heldCount} 个文件写锁`}>
                  <Icon name="Lock" size={12} /> {heldCount}
                </span>
              </>
            )}
            {showStatusInline && (
              <>
                <span className="dshn-meta-sep">·</span>
                <span className={`dshn-inline-status ${peer.status}`}>
                  {formatPeerStatusLabel(peer.status)}
                </span>
              </>
            )}
          </div>
          <div className="dshn-sub">
            {peer.role}
            {peer.model ? ` · ${peer.model}` : ''}
            {peer.reasoningEffort ? ` · ${formatReasoningEffortShortLabel(peer.reasoningEffort)}` : ''}
          </div>
          {peer.lastError && (
            <div className="dshn-sub-error" title={peer.lastError}>
              {peer.lastError}
            </div>
          )}
        </div>
        <div className="dshn-row-actions" onClick={(e) => e.stopPropagation()}>
          {peer.status !== 'closed' && (
            <button
              type="button"
              className="dshn-icon-btn"
              title="分叉此节点"
              aria-label="分叉此节点"
              onClick={() => onForkPeer(peer.peerId)}
            >
              <Icon name="GitBranch" size={13} />
            </button>
          )}
          {peer.status === 'running' && (
            <button
              type="button"
              className="dshn-icon-btn"
              title="中止当前轮次"
              aria-label="中止当前轮次"
              onClick={() => {
                setActionError('');
                void controlPeerApi(snapshot.nexus.id, peer.peerId, 'cancel')
                  .then(onChanged)
                  .catch((err) => setActionError(err instanceof Error ? err.message : String(err)));
              }}
            >
              <Icon name="Stop" size={13} />
            </button>
          )}
          {peer.status !== 'closed' && (
            <button
              type="button"
              className="dshn-icon-btn danger"
              title="关闭归档节点"
              aria-label="关闭归档节点"
              onClick={() => {
                setActionError('');
                void controlPeerApi(snapshot.nexus.id, peer.peerId, 'close')
                  .then(onChanged)
                  .catch((err) => setActionError(err instanceof Error ? err.message : String(err)));
              }}
            >
              <Icon name="Close" size={13} />
            </button>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="dshn-body">
      {actionError && <div className="dshn-error">{actionError}</div>}
      <div className="dshn-cwd-bar">
        <div className="dshn-cwd-main">
          <Icon name="Folder" size={13} />
          <span className="dshn-cwd-path" title={snapshot.nexus.cwd}>
            {snapshot.nexus.cwd}
          </span>
        </div>
        <button
          type="button"
          className="dshn-icon-btn"
          onClick={handleCopyCwd}
          title={copied ? '已复制工作区路径' : '复制工作区路径'}
          aria-label="复制工作区路径"
        >
          <Icon name={copied ? 'Check' : 'Copy'} size={13} />
        </button>
      </div>
      <div className="dshn-list">
        {topPeers.map((peer) => (
          <React.Fragment key={peer.peerId}>
            {renderRow(peer, false)}
            {(oneShotsByParent.get(peer.peerId) ?? []).map((child) => renderRow(child, true))}
          </React.Fragment>
        ))}
      </div>
    </div>
  );
}
