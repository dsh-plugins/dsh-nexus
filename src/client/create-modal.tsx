import * as React from 'react';
import {
  DshMenu,
  Icon,
  Scrollbar,
  type MenuEntry,
} from '@dsh-plugin/dsh-loader/client';
import type {
  HarnessAvailability,
  HarnessId,
  HarnessModelCatalog,
  PeerLifecycle,
  PeerRecord,
} from '../protocol/types.js';
import {
  apiRequest,
  createNexusApi,
  fetchHarnessModelsApi,
  forkPeerApi,
  spawnPeerApi,
} from './api.js';
import {
  CUSTOM_MODEL_OPTION,
  HARNESS_ORDER,
  formatHarnessShortName,
  formatModelOptionLabel,
  formatReasoningEffortLabel,
  formatReasoningEffortShortLabel,
  groupModelsByProvider,
  isHarnessSelectable,
  resolveDefaultSelectableHarness,
  resolveModelEffortState,
} from './client-helpers.js';

export type ModalMode =
  | { kind: 'new-nexus' }
  | { kind: 'add-peer'; nexusId: string }
  | { kind: 'fork-peer'; nexusId: string; peers: PeerRecord[]; defaultFromPeerId?: string };

const DEFAULT_MENU_ID = '__default__';
const REFRESH_MENU_ID = '__refresh__';

/**
 * 新建 Nexus / 加入 Peer / 分叉 Peer 弹窗：
 * - 严格遵循 AGENTS.md 弹出层规范（上下 120px margin + calc(100dvh - 240px) 最大高度 + Scrollbar 内部滚动）；
 * - 采用 DshMenu 原生浮层、4 引擎分段格栅及推理强度分段条替代浏览器原生 select。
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
  const defaultForkPeer =
    mode.kind === 'fork-peer'
      ? (mode.peers.find((p) => p.peerId === (mode.defaultFromPeerId ?? mode.peers[0]?.peerId)) ??
        mode.peers[0])
      : undefined;

  const [name, setName] = React.useState('Nexus 协作组');
  const [cwd, setCwd] = React.useState('');
  const [alias, setAlias] = React.useState(mode.kind === 'fork-peer' ? 'fork-branch' : 'arch');
  const [liveHarnesses, setLiveHarnesses] = React.useState<HarnessAvailability[]>(harnesses);
  const [harness, setHarness] = React.useState<HarnessId>(() =>
    resolveDefaultSelectableHarness(defaultForkPeer?.harness ?? 'dsh-native', harnesses),
  );

  React.useEffect(() => {
    if (harnesses.length > 0) {
      setLiveHarnesses(harnesses);
    }
  }, [harnesses]);

  React.useEffect(() => {
    let cancelled = false;
    apiRequest<{ harnesses: HarnessAvailability[] }>('/harnesses')
      .then((res) => {
        if (!cancelled && Array.isArray(res?.harnesses)) {
          setLiveHarnesses(res.harnesses);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  React.useEffect(() => {
    setHarness((prev) =>
      isHarnessSelectable(prev, liveHarnesses)
        ? prev
        : resolveDefaultSelectableHarness(prev, liveHarnesses),
    );
  }, [liveHarnesses]);

  const [role, setRole] = React.useState('architecture & coding');
  const [selectedModel, setSelectedModel] = React.useState('');
  const [customModel, setCustomModel] = React.useState('');
  const [reasoningEffort, setReasoningEffort] = React.useState('');
  const [modelCatalogs, setModelCatalogs] = React.useState<
    Partial<Record<HarnessId, HarnessModelCatalog>>
  >({});
  const [modelsLoading, setModelsLoading] = React.useState(false);
  const [modelsError, setModelsError] = React.useState('');
  const [openMenu, setOpenMenu] = React.useState<'fromPeer' | 'model' | 'effort' | null>(null);
  const requestSeqRef = React.useRef(0);

  const [prompt, setPrompt] = React.useState('');
  const [fromPeer, setFromPeer] = React.useState(
    mode.kind === 'fork-peer' ? (mode.defaultFromPeerId ?? mode.peers[0]?.peerId ?? '') : '',
  );
  const [lifecycle, setLifecycle] = React.useState<PeerLifecycle>('peer');
  const [submitting, setSubmitting] = React.useState(false);
  const [error, setError] = React.useState('');

  React.useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape' && !ev.defaultPrevented && openMenu === null) {
        ev.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, openMenu]);

  const loadCatalog = React.useCallback((targetHarness: HarnessId, forceRefresh = false) => {
    const reqId = ++requestSeqRef.current;
    setModelsLoading(true);
    setModelsError('');
    void fetchHarnessModelsApi(targetHarness, forceRefresh)
      .then((catalog) => {
        if (requestSeqRef.current !== reqId) return;
        setModelCatalogs((prev) => ({ ...prev, [targetHarness]: catalog }));
      })
      .catch((err) => {
        if (requestSeqRef.current !== reqId) return;
        setModelsError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (requestSeqRef.current === reqId) {
          setModelsLoading(false);
        }
      });
  }, []);

  React.useEffect(() => {
    setSelectedModel('');
    setCustomModel('');
    setReasoningEffort('');
    setModelsError('');
    setOpenMenu(null);
  }, [harness]);

  React.useEffect(() => {
    if (!isHarnessSelectable(harness, liveHarnesses)) {
      setModelsLoading(false);
      return;
    }
    if (modelCatalogs[harness]) {
      setModelsLoading(false);
      return;
    }
    loadCatalog(harness, false);
  }, [harness, liveHarnesses, modelCatalogs, loadCatalog]);

  const currentCatalog = modelCatalogs[harness];
  const groupedModels = React.useMemo(
    () => groupModelsByProvider(currentCatalog?.models ?? []),
    [currentCatalog],
  );
  const effortState = React.useMemo(
    () => resolveModelEffortState(currentCatalog, selectedModel),
    [currentCatalog, selectedModel],
  );

  React.useEffect(() => {
    if (reasoningEffort && !effortState.options.some((o) => o.id === reasoningEffort)) {
      setReasoningEffort('');
    }
  }, [effortState, reasoningEffort]);

  const defaultModelMeta =
    (currentCatalog?.defaultModelId
      ? currentCatalog.models.find((m) => m.id === currentCatalog.defaultModelId)
      : undefined)
    ?? currentCatalog?.models.find((m) => m.isDefault);
  const defaultModelLabel = defaultModelMeta
    ? `默认 (${defaultModelMeta.name})`
    : `默认 (${formatHarnessShortName(harness)})`;

  const selectedModelMeta =
    selectedModel && selectedModel !== CUSTOM_MODEL_OPTION
      ? currentCatalog?.models.find((m) => m.id === selectedModel)
      : undefined;

  const modelMenuItems = React.useMemo<MenuEntry[]>(() => {
    const entries: MenuEntry[] = [{ id: DEFAULT_MENU_ID, label: defaultModelLabel }];
    if (groupedModels.grouped) {
      for (const group of groupedModels.groups) {
        entries.push({ type: 'label', id: `grp:${group.provider}`, text: group.provider });
        for (const item of group.models) {
          entries.push({ id: item.id, label: formatModelOptionLabel(item) });
        }
      }
    } else {
      for (const item of groupedModels.groups[0]?.models ?? []) {
        entries.push({ id: item.id, label: formatModelOptionLabel(item) });
      }
    }
    return entries;
  }, [defaultModelLabel, groupedModels]);

  const modelMenuFooter = React.useMemo<MenuEntry[]>(
    () => [
      { id: CUSTOM_MODEL_OPTION, label: '自定义模型 ID…', icon: <Icon name="Edit" size={13} /> },
      {
        id: REFRESH_MENU_ID,
        label: '刷新模型列表',
        icon: <Icon name="Refresh" size={13} />,
        disabled: modelsLoading,
      },
    ],
    [modelsLoading],
  );

  const effortMenuItems = React.useMemo<MenuEntry[]>(() => {
    const defaultLabel = effortState.defaultEffort
      ? `默认 (${formatReasoningEffortLabel(effortState.defaultEffort)})`
      : '默认强度';
    return [
      { id: DEFAULT_MENU_ID, label: defaultLabel },
      ...effortState.options.map((opt) => ({
        id: opt.id,
        label: formatReasoningEffortLabel(opt),
      })),
    ];
  }, [effortState]);

  const selectedFromPeerObj =
    mode.kind === 'fork-peer'
      ? (mode.peers.find((p) => p.peerId === fromPeer) ?? mode.peers[0])
      : undefined;

  const fromPeerMenuItems = React.useMemo<MenuEntry[]>(() => {
    if (mode.kind !== 'fork-peer') return [];
    return mode.peers.map((p) => ({
      id: p.peerId,
      label: `${p.alias} · ${formatHarnessShortName(p.harness)}`,
    }));
  }, [mode]);

  const title =
    mode.kind === 'new-nexus'
      ? '新建平级协作网'
      : mode.kind === 'add-peer'
        ? '拉入平级 Peer 节点'
        : '分叉上下文节点';

  const submitLabel =
    mode.kind === 'new-nexus'
      ? '创建协作网'
      : mode.kind === 'add-peer'
        ? '添加节点'
        : '创建分叉';

  const handleSubmit = async (ev: React.FormEvent) => {
    ev.preventDefault();
    if (!isHarnessSelectable(harness, liveHarnesses)) {
      setError('所选原生 CLI 未在本机安装或不可用，请改选可用的引擎。');
      return;
    }
    const resolvedModel =
      selectedModel === CUSTOM_MODEL_OPTION
        ? customModel.trim() || undefined
        : selectedModel.trim() || undefined;
    const resolvedEffort = reasoningEffort.trim() || undefined;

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
            model: resolvedModel,
            reasoningEffort: resolvedEffort,
            prompt: prompt.trim() || undefined,
          },
        });
        onSuccess(res.nexus.peers[0]?.peerId);
      } else if (mode.kind === 'add-peer') {
        const res = (await spawnPeerApi(mode.nexusId, {
          alias,
          harness,
          role,
          model: resolvedModel,
          reasoningEffort: resolvedEffort,
          prompt: prompt.trim() || undefined,
        })) as { peer: PeerRecord };
        onSuccess(res.peer.peerId);
      } else {
        const res = (await forkPeerApi(mode.nexusId, {
          fromPeer: fromPeer || undefined,
          alias,
          harness,
          role,
          model: resolvedModel,
          reasoningEffort: resolvedEffort,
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
    <div
      className="dshn-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={(ev) => {
        if (ev.target === ev.currentTarget && openMenu === null) {
          onClose();
        }
      }}
    >
      <form className="dshn-modal-dialog" onSubmit={(e) => void handleSubmit(e)}>
        <div className="dshn-modal-header">
          <span>{title}</span>
          <button type="button" className="dshn-icon-btn" onClick={onClose} aria-label="关闭弹窗">
            <Icon name="Close" size={15} />
          </button>
        </div>

        <Scrollbar className="dshn-modal-scroll">
          <div className="dshn-modal-body">
            {error && <div className="dshn-error">{error}</div>}

            {mode.kind === 'new-nexus' && (
              <>
                <div className="dshn-field-pair">
                  <div className="dshn-field">
                    <label>协作网名称</label>
                    <input
                      className="dshn-input"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      required
                    />
                  </div>
                  <div className="dshn-field">
                    <label>共享工作区目录</label>
                    <input
                      className="dshn-input"
                      placeholder="留空使用当前工作目录"
                      value={cwd}
                      onChange={(e) => setCwd(e.target.value)}
                    />
                  </div>
                </div>
                <div className="dshn-divider" />
              </>
            )}

            {mode.kind === 'fork-peer' && (
              <>
                <div className="dshn-field">
                  <label>来源节点</label>
                  <DshMenu
                    open={openMenu === 'fromPeer'}
                    portal
                    dense
                    maxRows={8}
                    className="dshn-menu-full"
                    selectedId={fromPeer}
                    items={fromPeerMenuItems}
                    onSelect={(id) => {
                      setFromPeer(id);
                      setOpenMenu(null);
                    }}
                    onClose={() => setOpenMenu(null)}
                    anchor={
                      <button
                        type="button"
                        className="dshn-picker-trigger"
                        aria-haspopup="menu"
                        aria-expanded={openMenu === 'fromPeer'}
                        onClick={() => setOpenMenu((v) => (v === 'fromPeer' ? null : 'fromPeer'))}
                      >
                        <span className="dshn-picker-text">
                          <span className="dshn-picker-primary">
                            {selectedFromPeerObj?.alias ?? '选择来源节点'}
                          </span>
                          {selectedFromPeerObj && (
                            <span className="dshn-picker-secondary">
                              {formatHarnessShortName(selectedFromPeerObj.harness)}
                            </span>
                          )}
                        </span>
                        <span className="dshn-picker-right">
                          <span className="dshn-picker-caret" aria-hidden>
                            <Icon name="ChevronDown" size={13} />
                          </span>
                        </span>
                      </button>
                    }
                  />
                </div>

                <div className="dshn-field">
                  <label>分叉形态</label>
                  <div className="dshn-segmented" role="radiogroup" aria-label="分叉形态">
                    <button
                      type="button"
                      role="radio"
                      aria-checked={lifecycle === 'peer'}
                      className={`dshn-seg-btn ${lifecycle === 'peer' ? 'active' : ''}`}
                      onClick={() => setLifecycle('peer')}
                    >
                      长期平级节点
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={lifecycle === 'one-shot'}
                      className={`dshn-seg-btn ${lifecycle === 'one-shot' ? 'active' : ''}`}
                      onClick={() => setLifecycle('one-shot')}
                    >
                      单轮分叉任务
                    </button>
                  </div>
                  <div className="dshn-sub-wrap">
                    {lifecycle === 'peer'
                      ? '创建后持续驻留协作网，可自由接收后续消息与认领任务。'
                      : '围绕单条分支指令执行一次调研或核验后自动汇报并归档。'}
                  </div>
                </div>
                <div className="dshn-divider" />
              </>
            )}

            <div className="dshn-field-pair">
              <div className="dshn-field">
                <label>节点别名</label>
                <input
                  className="dshn-input"
                  value={alias}
                  onChange={(e) => setAlias(e.target.value)}
                  required
                />
              </div>
              <div className="dshn-field">
                <label>节点角色</label>
                <input
                  className="dshn-input"
                  value={role}
                  onChange={(e) => setRole(e.target.value)}
                />
              </div>
            </div>

            <div className="dshn-field">
              <label>运行引擎</label>
              <div className="dshn-harness-grid" role="radiogroup" aria-label="运行引擎">
                {HARNESS_ORDER.map((id) => {
                  const probe = liveHarnesses.find((h) => h.harness === id);
                  const selectable = isHarnessSelectable(id, liveHarnesses);
                  const metaText =
                    id === 'dsh-native'
                      ? '内置'
                      : !probe
                        ? '检测中…'
                        : !probe.available
                          ? '未安装'
                          : probe.version || '已就绪';
                  return (
                    <button
                      key={id}
                      type="button"
                      role="radio"
                      aria-checked={harness === id}
                      aria-disabled={!selectable}
                      disabled={!selectable}
                      className={`dshn-harness-opt ${harness === id ? 'active' : ''}`}
                      title={probe?.diagnostics?.error || probe?.version || undefined}
                      onClick={() => setHarness(id)}
                    >
                      <span className="dshn-harness-name">{formatHarnessShortName(id)}</span>
                      <span className="dshn-harness-meta">{metaText}</span>
                    </button>
                  );
                })}
              </div>
              {liveHarnesses.some((h) => h.harness !== 'dsh-native' && !h.available) ? (
                <div className="dshn-sub-wrap">
                  仅复用本机已安装的外部 CLI（codex / claude / agy），未检测到时对应引擎不可选。
                </div>
              ) : null}
            </div>

            <div className="dshn-field">
              <div className="dshn-field-head">
                <label>模型</label>
                <button
                  type="button"
                  className="dshn-link-btn"
                  onClick={() => loadCatalog(harness, true)}
                  disabled={modelsLoading || !isHarnessSelectable(harness, liveHarnesses)}
                  title="强制从所选引擎刷新模型列表"
                >
                  <Icon name="Refresh" size={12} /> 刷新
                </button>
              </div>

              <DshMenu
                open={openMenu === 'model'}
                portal
                dense
                maxRows={10}
                className="dshn-menu-full"
                selectedId={selectedModel || DEFAULT_MENU_ID}
                items={modelMenuItems}
                footer={modelMenuFooter}
                onSelect={(id) => {
                  if (id === REFRESH_MENU_ID) {
                    setOpenMenu(null);
                    loadCatalog(harness, true);
                    return;
                  }
                  setSelectedModel(id === DEFAULT_MENU_ID ? '' : id);
                  setOpenMenu(null);
                }}
                onClose={() => setOpenMenu(null)}
                anchor={
                  <button
                    type="button"
                    className="dshn-picker-trigger"
                    aria-label="模型"
                    aria-haspopup="menu"
                    aria-expanded={openMenu === 'model'}
                    disabled={modelsLoading && !currentCatalog}
                    onClick={() => setOpenMenu((v) => (v === 'model' ? null : 'model'))}
                  >
                    <span className="dshn-picker-text">
                      <span className="dshn-picker-primary">
                        {selectedModel === CUSTOM_MODEL_OPTION
                          ? '自定义模型 ID'
                          : selectedModel === ''
                            ? (defaultModelMeta
                                ? `默认 · ${defaultModelMeta.name}`
                                : `默认 · ${formatHarnessShortName(harness)}`)
                            : (selectedModelMeta?.name ?? selectedModel)}
                      </span>
                      {selectedModelMeta?.provider && (
                        <span className="dshn-picker-secondary">
                          {selectedModelMeta.provider}
                        </span>
                      )}
                    </span>
                    <span className="dshn-picker-right">
                      {modelsLoading && <span>加载中…</span>}
                      <span className="dshn-picker-caret" aria-hidden>
                        <Icon name="ChevronDown" size={13} />
                      </span>
                    </span>
                  </button>
                }
              />
            </div>

            {selectedModel === CUSTOM_MODEL_OPTION && (
              <div className="dshn-field">
                <label>自定义模型 ID</label>
                <input
                  className="dshn-input"
                  placeholder="输入目标模型 ID（如 provider/model 或 CLI model id）"
                  value={customModel}
                  onChange={(e) => setCustomModel(e.target.value)}
                />
              </div>
            )}

            <div className="dshn-field">
              <label>推理强度</label>
              {effortState.options.length === 0 ? (
                <div className="dshn-readonly-box">当前模型不支持调节推理强度</div>
              ) : effortState.options.length <= 5 ? (
                <div className="dshn-segmented" role="radiogroup" aria-label="推理强度">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={reasoningEffort === ''}
                    className={`dshn-seg-btn ${reasoningEffort === '' ? 'active' : ''}`}
                    title={
                      effortState.defaultEffort
                        ? `默认 (${formatReasoningEffortLabel(effortState.defaultEffort)})`
                        : '使用默认推理强度'
                    }
                    onClick={() => setReasoningEffort('')}
                  >
                    默认
                  </button>
                  {effortState.options.map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      role="radio"
                      aria-checked={reasoningEffort === opt.id}
                      className={`dshn-seg-btn ${reasoningEffort === opt.id ? 'active' : ''}`}
                      title={opt.description || formatReasoningEffortLabel(opt)}
                      onClick={() => setReasoningEffort(opt.id)}
                    >
                      {formatReasoningEffortShortLabel(opt)}
                    </button>
                  ))}
                </div>
              ) : (
                <DshMenu
                  open={openMenu === 'effort'}
                  portal
                  dense
                  maxRows={8}
                  className="dshn-menu-full"
                  selectedId={reasoningEffort || DEFAULT_MENU_ID}
                  items={effortMenuItems}
                  onSelect={(id) => {
                    setReasoningEffort(id === DEFAULT_MENU_ID ? '' : id);
                    setOpenMenu(null);
                  }}
                  onClose={() => setOpenMenu(null)}
                  anchor={
                    <button
                      type="button"
                      className="dshn-picker-trigger"
                      aria-label="推理强度"
                      aria-haspopup="menu"
                      aria-expanded={openMenu === 'effort'}
                      onClick={() => setOpenMenu((v) => (v === 'effort' ? null : 'effort'))}
                    >
                      <span className="dshn-picker-text">
                        <span className="dshn-picker-primary">
                          {reasoningEffort
                            ? formatReasoningEffortLabel(
                                effortState.options.find((o) => o.id === reasoningEffort) ??
                                  reasoningEffort,
                              )
                            : effortState.defaultEffort
                              ? `默认 (${formatReasoningEffortLabel(effortState.defaultEffort)})`
                              : '默认强度'}
                        </span>
                      </span>
                      <span className="dshn-picker-right">
                        <span className="dshn-picker-caret" aria-hidden>
                          <Icon name="ChevronDown" size={13} />
                        </span>
                      </span>
                    </button>
                  }
                />
              )}
            </div>

            {modelsLoading ? (
              <div className="dshn-sub-wrap">
                正在从 {formatHarnessShortName(harness)} 获取可用模型与推理强度…
              </div>
            ) : modelsError ? (
              <div className="dshn-sub-wrap">
                读取 {formatHarnessShortName(harness)} 模型列表失败（{modelsError}），可刷新或选“自定义模型 ID…”。
              </div>
            ) : currentCatalog?.warning ? (
              <div className="dshn-sub-wrap">{currentCatalog.warning}</div>
            ) : null}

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
          <button type="button" className="dshn-btn ghost" onClick={onClose}>
            取消
          </button>
          <button
            type="submit"
            className="dshn-btn primary"
            disabled={submitting || !isHarnessSelectable(harness, liveHarnesses)}
          >
            {submitting ? '正在提交…' : submitLabel}
          </button>
        </div>
      </form>
    </div>
  );
}
