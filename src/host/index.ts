import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { HostAPI } from '@dsh-plugin/dsh-loader';
import { defineConfig } from '@dsh-plugin/dsh-loader/config';
import {
  AtomicJsonStore,
  DeadlockDetector,
  FileLeaseManager,
  NexusCoordinator,
  PeerMessageBus,
  ProcessLedger,
} from '../core/index.js';
import {
  AgyAcpAdapter,
  ClaudeCodeAdapter,
  CodexAdapter,
  DshNativeAdapter,
} from '../harness/index.js';
import { buildNexusToolCatalog, LoopbackMcpServer, toLosslessJsonRecord } from '../mcp/index.js';
import {
  PACKAGE_NAME,
  type HarnessAdapter,
  type HarnessId,
  type HarnessModelCatalog,
  type HarnessModelInfo,
  type PluginRuntimeConfig,
  type ReasoningEffortOption,
} from '../protocol/types.js';
import { installCompositeAgentFactory } from './composite-factory.js';
import type {
  DshSystemPromptServiceLike,
  DshToolsRegistryLike,
  HostCordisContext,
} from './dsh-types.js';
import { registerNexusHttp } from './http.js';
import { registerNexusPresets } from './presets.js';
import { registerNexusProjection } from './projection.js';

const WRITE_TOOL_NAMES = new Set([
  'write',
  'edit',
  'write_file',
  'edit_file',
  'str_replace_editor',
  'apply_patch',
  'create_file',
]);

const DSH_NATIVE_BLOCKED_SUBAGENT_TOOLS = new Set([
  'subagent',
  'spawn_agent',
  'send_message',
  'wait_agent',
  'list_agents',
  'interrupt_agent',
  'list_subagent_models',
  'team_task_create',
  'team_task_list',
  'team_task_get',
  'team_task_update',
]);

function isBlockedDshNativeSubagentTool(toolName: string): boolean {
  if (toolName.startsWith('nexus_')) return false;
  return (
    DSH_NATIVE_BLOCKED_SUBAGENT_TOOLS.has(toolName)
    || /^(subagent|team_task_|spawn_agent|workflow_|ralph_)/i.test(toolName)
  );
}

const DSH_ANNOTATION_KEYS = ['description', 'title', 'default', 'examples'] as const;
const SCALAR_SCHEMA_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'null']);

function convertSchemaNode(
  node: Record<string, unknown>,
  allowRequired: boolean,
  isRequiredProperty = false,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of DSH_ANNOTATION_KEYS) {
    if (Object.hasOwn(node, key) && node[key] !== undefined) {
      out[key] = node[key];
    }
  }
  if (allowRequired && isRequiredProperty) {
    out.required = true;
  }

  if (Array.isArray(node.oneOf) && node.oneOf.length >= 2) {
    out.oneOf = node.oneOf.map((branch) =>
      branch && typeof branch === 'object' && !Array.isArray(branch)
        ? convertSchemaNode(branch as Record<string, unknown>, false, false)
        : { type: 'json' },
    );
    return out;
  }

  const nodeType = typeof node.type === 'string' ? node.type : undefined;
  if (nodeType === 'array') {
    out.type = 'array';
    if (node.items && typeof node.items === 'object' && !Array.isArray(node.items)) {
      out.items = convertSchemaNode(node.items as Record<string, unknown>, false, false);
    }
    return out;
  }

  if (nodeType === 'object') {
    out.type = 'object';
    out.additionalProperties = typeof node.additionalProperties === 'boolean' ? node.additionalProperties : false;
    if (node.properties && typeof node.properties === 'object' && !Array.isArray(node.properties)) {
      const reqSet = new Set(
        Array.isArray(node.required) ? node.required.filter((x): x is string => typeof x === 'string') : [],
      );
      const propsOut: Record<string, Record<string, unknown>> = {};
      for (const [propKey, propVal] of Object.entries(node.properties as Record<string, unknown>)) {
        if (propVal && typeof propVal === 'object' && !Array.isArray(propVal)) {
          propsOut[propKey] = convertSchemaNode(propVal as Record<string, unknown>, true, reqSet.has(propKey));
        }
      }
      out.properties = propsOut;
    }
    return out;
  }

  if (nodeType && SCALAR_SCHEMA_TYPES.has(nodeType)) {
    out.type = nodeType;
    if (Array.isArray(node.enum) && node.enum.length > 0) {
      out.enum = [...node.enum];
    }
    if (Object.hasOwn(node, 'const') && node.const !== undefined) {
      out.const = node.const;
    }
    return out;
  }

  out.type = 'json';
  return out;
}

/**
 * 将标准 JSON Schema 对象转为 DSH `defineTool` 要求的 ParameterSchemaSpec 属性映射表：
 * 顶层 `{ [paramName]: ValueSchema }`，`required` 下沉至各属性节点，剥离 `minimum`/`maximum`/`minItems` 等非白名单关键字。
 */
export function jsonSchemaToDshParameterSpec(
  inputSchema: Record<string, unknown>,
): Record<string, Record<string, unknown>> {
  const properties =
    inputSchema.properties && typeof inputSchema.properties === 'object' && !Array.isArray(inputSchema.properties)
      ? (inputSchema.properties as Record<string, unknown>)
      : {};
  const requiredSet = new Set(
    Array.isArray(inputSchema.required)
      ? inputSchema.required.filter((item): item is string => typeof item === 'string')
      : [],
  );

  const result: Record<string, Record<string, unknown>> = {};
  for (const [propName, propSchema] of Object.entries(properties)) {
    if (propSchema && typeof propSchema === 'object' && !Array.isArray(propSchema)) {
      result[propName] = convertSchemaNode(propSchema as Record<string, unknown>, true, requiredSet.has(propName));
    }
  }
  return result;
}

/**
 * 从 DSH 各类写文件/补丁工具入参中提取全部目标文件路径（覆盖 `file_path` 与 `apply_patch`）。
 */
export function extractWritePathsFromToolArgs(toolName: string, args: Record<string, unknown>): string[] {
  const paths: string[] = [];
  for (const key of ['file_path', 'path', 'filePath', 'TargetFile', 'Path', 'AbsolutePath']) {
    const val = args[key];
    if (typeof val === 'string' && val.trim()) {
      paths.push(val.trim());
    }
  }
  if (toolName === 'apply_patch') {
    const patchText =
      typeof args.input === 'string' ? args.input : typeof args.patch === 'string' ? args.patch : undefined;
    if (patchText) {
      for (const line of patchText.split(/\r?\n/)) {
        const match = line.match(/^\*\*\* (?:Add File|Update File|Delete File|Move to):\s*(.+)$/);
        if (match?.[1]?.trim()) {
          paths.push(match[1].trim());
        }
      }
    }
  }
  return [...new Set(paths)];
}

function resolveDshHome(): string {
  const envHome = process.env.DSH_HOME;
  if (!envHome) return join(homedir(), '.dsh');
  return resolve(envHome.replace(/^~(?=[\\/]|$)/, homedir()));
}

interface DshLlmProviderLike {
  id: string;
  name?: string;
}

interface DshLlmModelLike {
  id: string;
  name?: string;
  description?: string;
}

interface DshLlmResolvedInfoLike {
  reasoning?: {
    efforts?: Array<{ id: string; name?: string; description?: string }>;
    defaultEffort?: string;
  };
}

interface DshLlmServiceLike {
  listProviders?(): DshLlmProviderLike[] | Promise<DshLlmProviderLike[]>;
  listModels?(providerId?: string): DshLlmModelLike[] | Promise<DshLlmModelLike[]>;
  resolveModelInfo?(providerId: string, modelId: string): DshLlmResolvedInfoLike | Promise<DshLlmResolvedInfoLike>;
}

const DSH_NATIVE_FALLBACK_MODELS: readonly HarnessModelInfo[] = [
  { id: 'deepseek-chat', name: 'DeepSeek Chat' },
  { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' },
];

export async function discoverDshNativeModels(
  loader: HostAPI,
  log?: { warn(msg: string): void },
): Promise<HarnessModelCatalog> {
  const llm = loader.services.get('llm') as DshLlmServiceLike | undefined;
  const agentDefaultModel = loader.services.get('agentDefaultModel') as
    | { currentSelection?(): { provider?: string; model?: string; reasoningEffort?: string } }
    | undefined;
  const defaultSel = agentDefaultModel?.currentSelection?.();

  if (typeof llm?.listProviders === 'function' && typeof llm?.listModels === 'function') {
    const models: HarnessModelInfo[] = [];
    const warnings: string[] = [];
    let defaultModelId: string | undefined;
    let defaultReasoningEffort = defaultSel?.reasoningEffort;

    try {
      const providers = await Promise.resolve(llm.listProviders());
      for (const provider of providers ?? []) {
        if (!provider?.id) continue;
        try {
          const rawModels = await Promise.resolve(llm.listModels(provider.id));
          for (const rawModel of rawModels ?? []) {
            if (!rawModel?.id) continue;
            const resolved =
              typeof llm.resolveModelInfo === 'function'
                ? await Promise.resolve(llm.resolveModelInfo(provider.id, rawModel.id)).catch(() => undefined)
                : undefined;

            const effortOptions: ReasoningEffortOption[] = Array.isArray(resolved?.reasoning?.efforts)
              ? resolved!.reasoning!.efforts
                  .filter((e): e is { id: string; name?: string; description?: string } => Boolean(e?.id))
                  .map((e) => ({
                    id: e.id,
                    ...(typeof e.name === 'string' && e.name ? { name: e.name } : {}),
                    ...(typeof e.description === 'string' && e.description ? { description: e.description } : {}),
                  }))
              : [];
            const fullId = `${provider.id}/${rawModel.id}`;
            const isDefault = Boolean(defaultSel?.provider === provider.id && defaultSel?.model === rawModel.id);
            const resolvedDefaultEffort =
              typeof resolved?.reasoning?.defaultEffort === 'string' && resolved.reasoning.defaultEffort
                ? resolved.reasoning.defaultEffort
                : undefined;

            if (isDefault) {
              defaultModelId = fullId;
              defaultReasoningEffort = defaultSel?.reasoningEffort ?? resolvedDefaultEffort;
            }

            models.push({
              id: fullId,
              name: typeof rawModel.name === 'string' && rawModel.name ? rawModel.name : rawModel.id,
              provider: typeof provider.name === 'string' && provider.name ? provider.name : provider.id,
              ...(typeof rawModel.description === 'string' && rawModel.description
                ? { description: rawModel.description }
                : {}),
              ...(isDefault ? { isDefault: true } : {}),
              ...(effortOptions.length > 0
                ? {
                    reasoningEfforts: effortOptions.map((e) => e.id),
                    reasoningEffortOptions: effortOptions,
                  }
                : {}),
              ...(resolvedDefaultEffort ? { defaultReasoningEffort: resolvedDefaultEffort } : {}),
            });
          }
        } catch (err) {
          const msg = `${provider.name || provider.id}: ${err instanceof Error ? err.message : String(err)}`;
          warnings.push(msg);
          log?.warn(`读取 DSH Provider 模型列表失败 (${msg})`);
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      warnings.push(msg);
      log?.warn(`读取 DSH Providers 失败: ${msg}`);
    }

    if (models.length > 0) {
      return {
        harness: 'dsh-native',
        models,
        ...(defaultModelId ? { defaultModelId } : {}),
        ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
        source: 'live',
        ...(warnings.length > 0 ? { warning: warnings.join('; ') } : {}),
      };
    }

    return {
      harness: 'dsh-native',
      models: [...DSH_NATIVE_FALLBACK_MODELS],
      ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
      source: 'fallback',
      ...(warnings.length > 0 ? { warning: warnings.join('; ') } : {}),
    };
  }

  if (typeof llm?.listModels === 'function') {
    try {
      const rawList = await Promise.resolve(llm.listModels());
      if (Array.isArray(rawList) && rawList.length > 0) {
        const models: HarnessModelInfo[] = rawList
          .filter((m): m is DshLlmModelLike => Boolean(m?.id))
          .map((m) => ({
            id: m.id,
            name: typeof m.name === 'string' && m.name ? m.name : m.id,
            ...(typeof m.description === 'string' && m.description ? { description: m.description } : {}),
            ...(defaultSel?.model === m.id ? { isDefault: true } : {}),
          }));
        const def = models.find((m) => m.isDefault);
        return {
          harness: 'dsh-native',
          models,
          ...(def ? { defaultModelId: def.id } : {}),
          ...(defaultSel?.reasoningEffort ? { defaultReasoningEffort: defaultSel.reasoningEffort } : {}),
          source: 'live',
        };
      }
    } catch (err) {
      log?.warn(`读取遗留 DSH 模型列表失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return {
    harness: 'dsh-native',
    models: [...DSH_NATIVE_FALLBACK_MODELS],
    ...(defaultSel?.reasoningEffort ? { defaultReasoningEffort: defaultSel.reasoningEffort } : {}),
    source: 'fallback',
  };
}

export async function startNexusHost(ctx: HostCordisContext): Promise<void> {
  const loader = (ctx.dshLoader ?? ctx.get('dshLoader')) as HostAPI;
  if (!loader) {
    throw new Error('dsh-nexus 需要先启用 @dsh-plugin/dsh-loader。');
  }

  // 插件根 apply(ctx) 本身持有插件根级 Fiber；所有长生命周期资源和 effect 均注册在其上。
  const rootCtx = ctx;
  const log = {
    info: (msg: string) => {
      if (rootCtx.logger?.info) rootCtx.logger.info(`[dsh-nexus] ${msg}`);
      else console.info(`[dsh-nexus] ${msg}`);
    },
    warn: (msg: string) => {
      if (rootCtx.logger?.warn) rootCtx.logger.warn(`[dsh-nexus] ${msg}`);
      else console.warn(`[dsh-nexus] ${msg}`);
    },
    error: (msg: string, err?: unknown) => {
      if (rootCtx.logger?.error) rootCtx.logger.error(`[dsh-nexus] ${msg}`, err);
      else console.error(`[dsh-nexus] ${msg}`, err);
    },
  };

  const configHandle = await loader.config.register<PluginRuntimeConfig>(
    rootCtx,
    defineConfig({
      id: 'dsh-nexus',
      packageName: PACKAGE_NAME,
      title: 'Nexus 多智能体协同网',
      description: '配置平级网状协同配额、内存写锁 TTL、静默合批窗口与外部 Harness 驱动参数。',
      fields: [
        { type: 'number', key: 'maxPeers', label: '单 Nexus 最大节点数', default: 8, min: 2, max: 32 },
        { type: 'number', key: 'defaultLeaseTtlSec', label: '文件写锁默认租约（秒）', default: 600, min: 30, max: 3600 },
        { type: 'number', key: 'quietWindowMs', label: '消息合批静默窗（毫秒）', default: 2000, min: 0, max: 10000 },
        { type: 'number', key: 'maxCollectingMs', label: '合批最长等待上限（毫秒）', default: 10000, min: 500, max: 30000 },
        {
          type: 'select',
          key: 'canClosePeersPolicy',
          label: '允许关闭节点权限',
          default: 'human-only',
          options: [
            { value: 'human-only', label: '仅人类可关闭节点 (human-only)' },
            { value: 'any-peer', label: '任意平级节点可关闭 (any-peer)' },
          ],
        },
        { type: 'text', key: 'codexBin', label: 'Codex 可执行文件覆盖（留空使用 PATH 中的 codex）', default: '' },
        { type: 'text', key: 'claudeBin', label: 'Claude Code 可执行文件覆盖（留空使用 PATH 中的 claude）', default: '' },
        { type: 'text', key: 'agyBin', label: 'AGY 可执行文件覆盖（留空使用 PATH 中的 agy）', default: '' },
        {
          type: 'textarea',
          key: 'agyEnvJson',
          label: 'AGY 额外环境变量 JSON（用于消除 SSH/桌面登录态差异）',
          default: '',
        },
        {
          type: 'select',
          key: 'claudePermissionMode',
          label: 'Claude Code 权限模式',
          default: 'default',
          options: [
            { value: 'default', label: 'default（每次高危操作弹窗审批）' },
            { value: 'acceptEdits', label: 'acceptEdits（自动放行文件编辑）' },
            { value: 'dontAsk', label: 'dontAsk（严格非交互）' },
            { value: 'bypassPermissions', label: 'bypassPermissions（全放行）' },
          ],
        },
      ],
    }),
  );

  const getConfig = (): PluginRuntimeConfig => configHandle.get().value;
  const dshHome = resolveDshHome();
  const dataDir = join(dshHome, 'data', 'dsh-nexus');
  const store = new AtomicJsonStore(dataDir, (msg, err) => log.error(msg, err));
  const leaseManager = new FileLeaseManager();
  const deadlockDetector = new DeadlockDetector();
  const processLedger = new ProcessLedger(store, log);

  const adapters = new Map<HarnessId, HarnessAdapter>();
  adapters.set(
    'dsh-native',
    new DshNativeAdapter(() => discoverDshNativeModels(loader, log)),
  );
  adapters.set(
    'codex',
    new CodexAdapter({
      processLedger,
      getExecutableOverride: () => getConfig().codexBin,
      log,
    }),
  );
  adapters.set(
    'agy-acp',
    new AgyAcpAdapter({
      processLedger,
      managedStateDir: dataDir,
      getExecutableOverride: () => getConfig().agyBin,
      getEnvOverride: () => {
        const raw = getConfig().agyEnvJson?.trim();
        if (!raw) return undefined;
        try {
          return JSON.parse(raw) as Record<string, string>;
        } catch (error) {
          log.warn(`agyEnvJson 解析失败，将忽略覆写：${String(error)}`);
          return undefined;
        }
      },
      log,
    }),
  );
  adapters.set(
    'claude-code',
    new ClaudeCodeAdapter({
      processLedger,
      leaseManager,
      getExecutableOverride: () => getConfig().claudeBin,
      getPermissionMode: () => getConfig().claudePermissionMode,
      log,
    }),
  );

  let coordinator!: NexusCoordinator;
  const messageBus = new PeerMessageBus({
    quietWindowMs: getConfig().quietWindowMs,
    maxCollectingMs: getConfig().maxCollectingMs,
    onDelivered: (fromPeerId, toPeerId, msgId, preview) => {
      coordinator.onMessageDelivered(fromPeerId, toPeerId, msgId, preview);
    },
    onError: (peerId, err) => {
      log.error(`消息总线投递至节点 ${peerId} 失败`, err);
    },
  });

  // 配置变更时同步更新消息总线的合批时间窗。
  const unwatchConfig = (configHandle as unknown as {
    watch?: (listener: (snapshot: { value: PluginRuntimeConfig }) => void) => () => void;
  }).watch?.((snapshot) => {
    messageBus.updateTiming(snapshot.value.quietWindowMs, snapshot.value.maxCollectingMs);
  });

  let mcpServer!: LoopbackMcpServer;
  coordinator = new NexusCoordinator({
    store,
    leaseManager,
    deadlockDetector,
    messageBus,
    processLedger,
    adapters,
    getConfig,
    mcpEndpointBase: () => ({
      url: mcpServer.baseUrl,
      leaseCheckUrl: mcpServer.leaseCheckUrl,
    }),
    log,
  });

  const toolCatalog = buildNexusToolCatalog(coordinator);
  mcpServer = new LoopbackMcpServer(coordinator, leaseManager, toolCatalog, log);
  await mcpServer.start();

  // 初始化阶段任何后续步骤失败都必须回收已打开的端口、定时器与局部注册，防止泄漏。
  const cleanups: Array<() => void | Promise<void>> = [
    () => unwatchConfig?.(),
    () => coordinator.dispose(),
    () => mcpServer.stop(),
  ];

  try {
    await coordinator.initialize();

    // 全部宿主服务经 loader.services.get(...) 读取，避免绕过 inject 触发 Cordis 严格注入检查。
    const toolsRegistry = loader.services.get('tools') as DshToolsRegistryLike | undefined;
    if (toolsRegistry?.register && loader.dsh?.tools?.defineTool) {
      for (const tool of toolCatalog) {
        const def = loader.dsh.tools.defineTool({
          name: tool.name,
          description: tool.description,
          parameters: jsonSchemaToDshParameterSpec(tool.inputSchema),
          output: {
            schema: { type: 'json' },
            render: (_args: unknown, value: unknown) => [
              { type: 'text', text: JSON.stringify(value, null, 2) },
            ],
          },
          execute: async (
            args: Record<string, unknown>,
            exec: { agent?: { id?: string; session?: { header?: { cwd?: string } }; options?: { model?: string } } },
          ) => {
            const agentId = exec?.agent?.id;
            if (!agentId) {
              throw new Error(`工具 ${tool.name} 仅可在活动 Agent 会话内调用。`);
            }
            let caller = coordinator.resolveCallerByPeerId(agentId);
            if (!caller) {
              const bound = await coordinator.ensureSessionBoundToNexus({
                sessionId: agentId,
                alias: `dsh-${agentId.slice(-4)}`,
                harness: 'dsh-native',
                cwd: exec.agent?.session?.header?.cwd ?? process.cwd(),
                model: exec.agent?.options?.model,
              });
              caller = {
                nexusId: bound.nexus.id,
                peerId: bound.peer.peerId,
                alias: bound.peer.alias,
              };
            }
            return toLosslessJsonRecord(await tool.execute(caller, args));
          },
        });
        cleanups.push(toolsRegistry.register(def));
      }
    }

    const checkBlockedSubagentTool = (
      toolName: string,
      agentId: string | undefined,
    ): string | undefined => {
      if (!agentId || !isBlockedDshNativeSubagentTool(toolName)) {
        return undefined;
      }
      const found = coordinator.findPeerBySessionId(agentId);
      if (!found || found.peer.harness !== 'dsh-native') {
        return undefined;
      }
      return `工具 "${toolName}" 在 dsh-nexus 协同会话中已禁用。请改用 nexus_* 工具（nexus_spawn_peer / nexus_fork_peer / nexus_send / nexus_wait / nexus_board）与对等节点协作。`;
    };

    const checkWriteToolLease = (
      toolName: string,
      args: Record<string, unknown>,
      agentId: string | undefined,
    ): string | undefined => {
      if (!agentId || !WRITE_TOOL_NAMES.has(toolName)) {
        return undefined;
      }
      const found = coordinator.findPeerBySessionId(agentId);
      if (!found || found.nexus.peers.filter((p) => p.status !== 'closed').length <= 1) {
        return undefined;
      }
      const targetPaths = extractWritePathsFromToolArgs(toolName, args);
      for (const targetPath of targetPaths) {
        const check = leaseManager.checkWriteAccess(
          found.nexus.id,
          found.nexus.cwd,
          found.peer.peerId,
          targetPath,
          true,
        );
        if (!check.allowed) {
          return check.reason ?? `写入 "${targetPath}" 被 dsh-nexus 写锁拦截。`;
        }
      }
      return undefined;
    };

    if (typeof toolsRegistry?.guard === 'function') {
      const guardDisposer = toolsRegistry.guard((exec) => {
        const subagentDenial = checkBlockedSubagentTool(exec.name, exec.agent?.id);
        if (subagentDenial) {
          return { reason: subagentDenial };
        }
        const denial = checkWriteToolLease(
          exec.name,
          exec.arguments && typeof exec.arguments === 'object' ? exec.arguments : {},
          exec.agent?.id,
        );
        return denial ? { reason: denial } : undefined;
      });
      cleanups.push(guardDisposer);
    } else {
      const writeGateDisposer = loader.registry.tools.patchAll(
        (def) => {
          if (
            !def.name
            || (!WRITE_TOOL_NAMES.has(def.name) && !isBlockedDshNativeSubagentTool(def.name))
            || typeof def.execute !== 'function'
          ) {
            return;
          }
          const toolName = def.name;
          const originalExecute = def.execute;
          def.execute = async (args: Record<string, unknown>, exec: unknown) => {
            const agentId = (exec as { agent?: { id?: string } })?.agent?.id;
            const subagentDenial = checkBlockedSubagentTool(toolName, agentId);
            if (subagentDenial) {
              throw new Error(subagentDenial);
            }
            const denial = checkWriteToolLease(toolName, args, agentId);
            if (denial) {
              throw new Error(denial);
            }
            return originalExecute(args, exec);
          };
        },
        { id: `${PACKAGE_NAME}:write-lease-gate` },
      );
      cleanups.push(writeGateDisposer);
    }

    const systemPrompt = loader.services.get('systemPrompt') as DshSystemPromptServiceLike | undefined;
    if (typeof systemPrompt?.section === 'function') {
      const sectionDisposer = systemPrompt.section({
        name: 'dsh-nexus:peer-guidance',
        order: 115,
        interpolate: false,
        text: (assembleCtx) => {
          const sid = assembleCtx?.session?.id ?? assembleCtx?.agent?.id;
          if (!sid) return '';
          const found = coordinator.findPeerBySessionId(sid);
          if (!found || found.peer.harness !== 'dsh-native') return '';
          return 'You are a peer agent in a dsh-nexus mesh. Built-in subagent/team/workflow tools are disabled. Use nexus_* tools (nexus_list_peers, nexus_spawn_peer, nexus_fork_peer, nexus_send, nexus_wait, nexus_read_peer, nexus_board, nexus_control_peer) for peer collaboration and acquire a file lease via nexus_board(acquire_lock) before modifying any file.';
        },
      });
      cleanups.push(sectionDisposer);
    }

    cleanups.push(
      installCompositeAgentFactory({
        ctx: rootCtx,
        loader,
        coordinator,
        adapters,
        log,
      }),
    );
    cleanups.push(await registerNexusPresets(loader, dshHome, log, rootCtx));
    cleanups.push(await registerNexusProjection(loader));
    cleanups.push(registerNexusHttp(loader, coordinator, log));
  } catch (error) {
    for (const cleanup of [...cleanups].reverse()) {
      await Promise.resolve(cleanup()).catch((err) => log.error('初始化回滚清理失败', err));
    }
    throw error;
  }

  rootCtx.effect(() => {
    return async () => {
      for (const cleanup of [...cleanups].reverse()) {
        await Promise.resolve(cleanup()).catch((err) => log.error('卸载清理失败', err));
      }
    };
  }, 'dsh-nexus:lifecycle');
}
