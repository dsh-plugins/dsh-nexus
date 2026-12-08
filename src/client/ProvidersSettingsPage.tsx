import * as React from 'react';
import {
  Alert,
  Button,
  DshProvider,
  Icon,
  Input,
  Select,
  SettingsCard,
  SettingsRow,
  StateDot,
  Switch,
  Tag,
} from '@dsh-plugin/dsh-ui-components';
import {
  CLI_PROVIDER_CATALOG,
  DEFAULT_PROVIDERS_CONFIG,
  parseEnvJsonOverride,
  type CliKind,
  type CliProviderId,
  type CliProviderStatus,
  type DiscoveredCliModel,
  type NexusProvidersConfig,
  type NexusStatusResponse,
  type SmokeTestResponse,
} from '../shared/types.js';
import {
  fetchNexusStatus,
  refreshNexusProviders,
  runSmokeTest,
  saveNexusConfig,
} from './api.js';
import { injectStyle } from './ui-bridge-shim.js';

const PAGE_CSS = `
.dsh-nexus-page {
  display: flex;
  flex-direction: column;
  gap: 16px;
  padding-bottom: 24px;
}

.dsh-nexus-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
}

.dsh-nexus-header__title-row {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.dsh-nexus-header__title {
  margin: 0;
  font-size: 18px;
  line-height: 26px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}

.dsh-nexus-header__subtitle {
  margin: 4px 0 0;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-tertiary);
}

.dsh-nexus-header__actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.dsh-nexus-card-title {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.dsh-nexus-card-title__left {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.dsh-nexus-card-title__tags {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.dsh-nexus-models {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: 12px;
  background-color: var(--dsw-alias-bg-layer-1);
  border: 0.5px solid var(--dsw-alias-border-l2);
}

.dsh-nexus-models__label {
  font-size: 12px;
  line-height: 18px;
  font-weight: 500;
  color: var(--dsw-alias-label-secondary);
}

.dsh-nexus-models__list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.dsh-nexus-model-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding-bottom: 6px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l1, var(--dsw-alias-border-l2));
}

.dsh-nexus-model-row:last-child {
  padding-bottom: 0;
  border-bottom: none;
}

.dsh-nexus-model-row__meta {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
}

.dsh-nexus-model-row__name {
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}

.dsh-nexus-model-row__id {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12px;
  color: var(--dsw-alias-label-tertiary);
}

.dsh-nexus-model-row__efforts {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
}

.dsh-nexus-test-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding-top: 4px;
}

.dsh-nexus-path-hint {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12px;
  color: var(--dsw-alias-label-tertiary);
  word-break: break-all;
}

.dsh-nexus-error-text {
  font-size: 12px;
  line-height: 18px;
  color: rgb(var(--danger-6, 217, 45, 32));
  word-break: break-word;
}
`;

interface FeedbackState {
  type: 'success' | 'error' | 'info' | 'warning';
  message: string;
}

interface ProviderTestState {
  modelId: string;
  effort: string;
  running: boolean;
  result?: SmokeTestResponse;
}

const DEFAULT_EFFORT_SENTINEL = '__provider_default__';

export interface ProvidersSettingsPageProps {
  close?: () => void;
}

function getDefaultTestSelection(models: readonly DiscoveredCliModel[]): { modelId: string; effort: string } {
  const preferred = models.find((m) => m.isDefault) ?? models[0];
  if (!preferred) return { modelId: '', effort: DEFAULT_EFFORT_SENTINEL };
  const effort = preferred.defaultReasoningEffort ?? DEFAULT_EFFORT_SENTINEL;
  return { modelId: preferred.id, effort };
}

function deriveTestStates(
  providers: readonly CliProviderStatus[],
  prev: Partial<Record<CliProviderId, ProviderTestState>>,
): Record<CliProviderId, ProviderTestState> {
  const next = {} as Record<CliProviderId, ProviderTestState>;
  for (const status of providers) {
    const existing = prev[status.providerId];
    const stillValidModel = existing?.modelId && status.models.some((m) => m.id === existing.modelId);
    if (existing && stillValidModel) {
      next[status.providerId] = existing;
    } else {
      const def = getDefaultTestSelection(status.models);
      next[status.providerId] = {
        modelId: def.modelId,
        effort: def.effort,
        running: false,
      };
    }
  }
  return next;
}

export function ProvidersSettingsPage(_props: ProvidersSettingsPageProps): React.ReactElement {
  injectStyle('@dsh-plugin/dsh-nexus', 'ui/settings-page.css', PAGE_CSS);

  const [status, setStatus] = React.useState<NexusStatusResponse | null>(null);
  const [draft, setDraft] = React.useState<NexusProvidersConfig>(DEFAULT_PROVIDERS_CONFIG);
  const [timeoutSecondsInput, setTimeoutSecondsInput] = React.useState('300');
  const [dirty, setDirty] = React.useState(false);
  const [loading, setLoading] = React.useState(true);
  const [saving, setSaving] = React.useState(false);
  const [refreshing, setRefreshing] = React.useState(false);
  const [feedback, setFeedback] = React.useState<FeedbackState | null>(null);
  const [testStates, setTestStates] = React.useState<Partial<Record<CliProviderId, ProviderTestState>>>({});

  const applyServerStatus = React.useCallback((nextStatus: NexusStatusResponse, resetDraft: boolean) => {
    setStatus(nextStatus);
    setTestStates((prev) => deriveTestStates(nextStatus.providers, prev));
    if (resetDraft) {
      setDraft(nextStatus.config);
      setTimeoutSecondsInput(String(Math.round(nextStatus.config.requestTimeoutMs / 1000)));
      setDirty(false);
    }
  }, []);

  const loadInitial = React.useCallback(async () => {
    setLoading(true);
    try {
      const data = await fetchNexusStatus();
      applyServerStatus(data, true);
      setFeedback(null);
    } catch (err) {
      setFeedback({
        type: 'error',
        message: `读取 CLI 提供方状态失败：${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setLoading(false);
    }
  }, [applyServerStatus]);

  React.useEffect(() => {
    void loadInitial();
  }, [loadInitial]);

  const parsedEnvCheck = React.useMemo(
    () => parseEnvJsonOverride(draft.providers.agy.envJson),
    [draft.providers.agy.envJson],
  );

  const parsedTimeoutSeconds = Number(timeoutSecondsInput.trim());
  const timeoutValid =
    Number.isFinite(parsedTimeoutSeconds) && parsedTimeoutSeconds >= 10 && parsedTimeoutSeconds <= 1800;

  const updateProviderField = <K extends CliKind>(
    kind: K,
    patch: Partial<NexusProvidersConfig['providers'][K]>,
  ) => {
    setDraft((prev) => ({
      ...prev,
      providers: {
        ...prev.providers,
        [kind]: {
          ...prev.providers[kind],
          ...patch,
        },
      },
    }));
    setDirty(true);
  };

  const handleRefreshAll = async () => {
    setRefreshing(true);
    setFeedback(null);
    try {
      const next = await refreshNexusProviders();
      applyServerStatus(next, !dirty);
      const activeCount = next.providers.filter((p) => p.registered).length;
      setFeedback({
        type: 'info',
        message: `已完成 CLI 检测与模型同步，当前已接入 ${activeCount} / ${next.providers.length} 个本地 CLI 提供方。`,
      });
    } catch (err) {
      setFeedback({
        type: 'error',
        message: `刷新 CLI 检测失败：${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setRefreshing(false);
    }
  };

  const handleSave = async () => {
    if (!parsedEnvCheck.ok) {
      setFeedback({ type: 'error', message: parsedEnvCheck.error });
      return;
    }
    if (!timeoutValid) {
      setFeedback({ type: 'error', message: '单次请求超时需在 10 到 1800 秒之间。' });
      return;
    }

    setSaving(true);
    setFeedback(null);
    try {
      const payload: NexusProvidersConfig = {
        ...draft,
        requestTimeoutMs: Math.round(parsedTimeoutSeconds) * 1000,
      };
      const next = await saveNexusConfig(payload);
      applyServerStatus(next, true);
      const activeCount = next.providers.filter((p) => p.registered).length;
      setFeedback({
        type: 'success',
        message: `配置已保存并同步到 DSH 模型目录（当前已接入 ${activeCount} 个提供方）。`,
      });
    } catch (err) {
      setFeedback({
        type: 'error',
        message: `保存配置失败：${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setSaving(false);
    }
  };

  const handleReset = async () => {
    setSaving(true);
    setFeedback(null);
    try {
      const next = await saveNexusConfig(DEFAULT_PROVIDERS_CONFIG);
      applyServerStatus(next, true);
      setFeedback({ type: 'success', message: '已恢复默认配置并重新检测本地 CLI。' });
    } catch (err) {
      setFeedback({
        type: 'error',
        message: `恢复默认配置失败：${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setSaving(false);
    }
  };

  const handleSmokeTest = async (providerId: CliProviderId) => {
    const tState = testStates[providerId];
    if (!tState?.modelId) return;
    setTestStates((prev) => ({
      ...prev,
      [providerId]: { ...tState, running: true, result: undefined },
    }));
    try {
      const result = await runSmokeTest({
        providerId,
        model: tState.modelId,
        ...(tState.effort && tState.effort !== DEFAULT_EFFORT_SENTINEL ? { reasoningEffort: tState.effort } : {}),
      });
      setTestStates((prev) => ({
        ...prev,
        [providerId]: { ...tState, running: false, result },
      }));
    } catch (err) {
      setTestStates((prev) => ({
        ...prev,
        [providerId]: {
          ...tState,
          running: false,
          result: {
            ok: false,
            latencyMs: 0,
            error: err instanceof Error ? err.message : String(err),
          },
        },
      }));
    }
  };

  const providers = status?.providers ?? [];
  const registeredCount = providers.filter((p) => p.registered).length;

  return (
    <DshProvider theme="host" radius="md">
      <div className="dsh-nexus-page" data-testid="dsh-nexus-settings-page">
        <div className="dsh-nexus-header">
          <div>
            <div className="dsh-nexus-header__title-row">
              <h2 className="dsh-nexus-header__title">CLI 模型源</h2>
              <Tag tone={registeredCount > 0 ? 'success' : 'neutral'} size="sm">
                已接入 {registeredCount} / {CLI_PROVIDER_CATALOG.length}
              </Tag>
            </div>
            <p className="dsh-nexus-header__subtitle">
              直接将本地安装的 Codex、Claude Code 与 Antigravity CLI 注册为 DSH 原生模型提供方，可在对话框右下角「模型选择」中切换并兼容标准模式与 PTC 模式。
            </p>
          </div>
          <div className="dsh-nexus-header__actions">
            <Button
              variant="secondary"
              size="sm"
              loading={refreshing}
              disabled={loading || saving}
              icon={<Icon name="Refresh" size={14} />}
              onClick={() => void handleRefreshAll()}
            >
              重新检测并刷新
            </Button>
          </div>
        </div>

        <Alert
          type="info"
          content="不会内置或自动下载 CLI：未检测到可用可执行文件或已关闭的提供方，不会出现在 DSH 的「模型选择」列表中。"
        />

        {feedback ? (
          <Alert
            type={feedback.type}
            content={feedback.message}
            closable
            onClose={() => setFeedback(null)}
          />
        ) : null}

        {loading && !status ? (
          <SettingsCard title="正在检测本地 CLI..." description="正在检查 Codex、Claude Code 与 Antigravity 可用状态及模型列表。" />
        ) : (
          <>
            {providers.map((provider) => {
              const kind = provider.kind;
              const cfg = draft.providers[kind];
              const testState = testStates[provider.providerId];
              const selectedModel = provider.models.find((m) => m.id === testState?.modelId);
              const availableEfforts =
                selectedModel?.reasoningEffortOptions
                ?? (selectedModel?.reasoningEfforts ?? []).map((id) => ({ id, name: id }));

              const stateDot = provider.registered ? 'done' : provider.installed ? 'warning' : 'idle';
              const statusLabel = provider.registered ? '已接入' : provider.installed ? '已安装未启用' : '未检测到';
              const statusTone = provider.registered ? 'success' : provider.installed ? 'warning' : 'neutral';

              return (
                <SettingsCard
                  key={provider.providerId}
                  title={
                    <div className="dsh-nexus-card-title">
                      <div className="dsh-nexus-card-title__left">
                        <StateDot state={stateDot} />
                        <span>{provider.displayName}</span>
                      </div>
                      <div className="dsh-nexus-card-title__tags">
                        <Tag tone={statusTone} size="sm">{statusLabel}</Tag>
                        {provider.version ? <Tag tone="outline" size="sm">{provider.version}</Tag> : null}
                        <Tag tone="neutral" size="sm">{provider.models.length} 个模型</Tag>
                      </div>
                    </div>
                  }
                  description={
                    provider.executable ? (
                      <span className="dsh-nexus-path-hint">
                        可执行文件：{provider.executable}
                      </span>
                    ) : undefined
                  }
                >
                  <SettingsRow
                    label="启用该提供方"
                    description="关闭后将从 DSH 模型选择器中移除，不影响本地 CLI 安装。"
                    layout="inline"
                  >
                    <Switch
                      checked={cfg.enabled}
                      onChange={(checked) => updateProviderField(kind, { enabled: Boolean(checked) })}
                    />
                  </SettingsRow>

                  <SettingsRow
                    label="可执行文件路径（可选）"
                    description={`留空时自动从 PATH 检测 \`${kind === 'codex' ? 'codex' : kind === 'claude' ? 'claude' : 'agy'}\`。`}
                    layout="stack"
                  >
                    <Input
                      mono
                      value={cfg.binPath}
                      placeholder={`例如 /usr/local/bin/${kind === 'codex' ? 'codex' : kind === 'claude' ? 'claude' : 'agy'}`}
                      onChange={(value) => updateProviderField(kind, { binPath: value })}
                    />
                  </SettingsRow>

                  {kind === 'agy' ? (
                    <SettingsRow
                      label="额外环境变量 JSON（可选）"
                      description="仅用于覆盖 agy 启动环境（必须是合法 JSON 字符串键值对对象）。"
                      layout="stack"
                    >
                      <Input
                        mono
                        invalid={!parsedEnvCheck.ok}
                        value={draft.providers.agy.envJson}
                        placeholder='例如 {"HTTP_PROXY":"http://127.0.0.1:7890"}'
                        onChange={(value) => updateProviderField('agy', { envJson: value })}
                      />
                    </SettingsRow>
                  ) : null}

                  {provider.error ? (
                    <div className="dsh-nexus-error-text">{provider.error}</div>
                  ) : null}

                  {provider.installed && provider.models.length > 0 ? (
                    <div className="dsh-nexus-models">
                      <div className="dsh-nexus-models__label">已发现的模型与推理强度</div>
                      <div className="dsh-nexus-models__list">
                        {provider.models.map((model) => {
                          const efforts: ReadonlyArray<{ readonly id: string; readonly name?: string }> =
                            model.reasoningEffortOptions ?? (model.reasoningEfforts ?? []).map((id) => ({ id }));
                          return (
                            <div key={model.id} className="dsh-nexus-model-row">
                              <div className="dsh-nexus-model-row__meta">
                                <span className="dsh-nexus-model-row__name">{model.name}</span>
                                <span className="dsh-nexus-model-row__id">{model.id}</span>
                                {model.isDefault ? <Tag tone="info" size="sm">默认</Tag> : null}
                              </div>
                              <div className="dsh-nexus-model-row__efforts">
                                {efforts.length > 0 ? (
                                  efforts.map((eff) => (
                                    <Tag
                                      key={eff.id}
                                      tone={eff.id === model.defaultReasoningEffort ? 'solid' : 'outline'}
                                      size="sm"
                                    >
                                      {eff.name || eff.id}
                                    </Tag>
                                  ))
                                ) : (
                                  <Tag tone="quiet" size="sm">标准</Tag>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>

                      {provider.registered && testState ? (
                        <div className="dsh-nexus-test-bar">
                          <Select
                            size="sm"
                            style={{ width: 220 }}
                            value={testState.modelId}
                            options={provider.models.map((m) => ({
                              value: m.id,
                              label: `${m.name} (${m.id})`,
                            }))}
                            onChange={(val) => {
                              const nextModelId = String(val);
                              const nextModel = provider.models.find((m) => m.id === nextModelId);
                              setTestStates((prev) => ({
                                ...prev,
                                [provider.providerId]: {
                                  modelId: nextModelId,
                                  effort: nextModel?.defaultReasoningEffort ?? DEFAULT_EFFORT_SENTINEL,
                                  running: false,
                                },
                              }));
                            }}
                          />
                          {availableEfforts.length > 0 ? (
                            <Select
                              size="sm"
                              style={{ width: 150 }}
                              value={testState.effort}
                              options={[
                                { value: DEFAULT_EFFORT_SENTINEL, label: '默认推理强度' },
                                ...availableEfforts.map((eff) => ({
                                  value: eff.id,
                                  label: eff.name || eff.id,
                                })),
                              ]}
                              onChange={(val) => {
                                setTestStates((prev) => ({
                                  ...prev,
                                  [provider.providerId]: {
                                    ...testState,
                                    effort: String(val),
                                  },
                                }));
                              }}
                            />
                          ) : null}
                          <Button
                            variant="outline"
                            size="sm"
                            loading={testState.running}
                            disabled={dirty || !testState.modelId}
                            icon={<Icon name="Play" size={13} />}
                            onClick={() => void handleSmokeTest(provider.providerId)}
                          >
                            测试连通性
                          </Button>
                          {testState.result ? (
                            testState.result.ok ? (
                              <Tag tone="success" size="sm">
                                通过 · {testState.result.latencyMs}ms · {testState.result.replyPreview}
                              </Tag>
                            ) : (
                              <Tag tone="danger" size="sm">
                                失败：{testState.result.error}
                              </Tag>
                            )
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </SettingsCard>
              );
            })}

            <SettingsCard
              title="通用请求设置"
              description="修改路径、开关或环境变量后，点击保存即可立即刷新 DSH 模型目录。"
              footer={
                <>
                  <Button
                    variant="primary"
                    loading={saving}
                    disabled={refreshing || !parsedEnvCheck.ok || !timeoutValid}
                    icon={<Icon name="Save" size={14} />}
                    onClick={() => void handleSave()}
                  >
                    保存并同步模型
                  </Button>
                  <Button
                    variant="outline"
                    disabled={saving || refreshing}
                    onClick={() => void handleReset()}
                  >
                    恢复默认
                  </Button>
                </>
              }
            >
              <SettingsRow
                label="单次请求超时（秒）"
                description="适用于单步模型生成超时上限（10–1800 秒，默认 300）。"
                layout="inline"
              >
                <Input
                  mono
                  style={{ width: 120 }}
                  invalid={!timeoutValid}
                  value={timeoutSecondsInput}
                  onChange={(value) => {
                    setTimeoutSecondsInput(value);
                    setDirty(true);
                  }}
                />
              </SettingsRow>
            </SettingsCard>
          </>
        )}
      </div>
    </DshProvider>
  );
}
