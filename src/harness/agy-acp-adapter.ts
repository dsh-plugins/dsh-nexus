import type { ChildProcess } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ProcessLedger } from '../core/process-ledger.js';
import type {
  HarnessAdapter,
  HarnessAvailability,
  HarnessCapabilities,
  HarnessLaunchSpec,
  HarnessModelCatalog,
  HarnessModelInfo,
  HarnessSession,
  NormalizedEventSink,
  NormalizedPrompt,
  ReasoningEffortOption,
} from '../protocol/types.js';
import { execCliFile, spawnCli } from './cli-spawn.js';
import { LineRpcChannel, TailRingBuffer, type JsonRpcMessage } from './line-rpc.js';

export const AGY_BLOCKED_SUBAGENT_REGEX =
  /^(invoke_subagent|define_subagent|manage_subagents|swarm|run_workflow)$/;

const AGY_WRITE_TOOLS_HINT_REGEX = /\b(write_file|edit_file|replace_file_content|multi_replace_file_content)\b/i;

const NEXUS_MCP_TOOL_NAME_REGEX =
  /\bnexus_(?:list_peers|spawn_peer|fork_peer|send|wait|read_peer|board|control_peer)\b/;

const AGY_MODEL_CATALOG_TTL_MS = 60_000;

const FALLBACK_AGY_MODELS: readonly HarnessModelInfo[] = [
  {
    id: 'gemini-3-pro',
    name: 'Gemini 3 Pro',
    reasoningEfforts: ['low', 'high'],
    reasoningEffortOptions: [{ id: 'low' }, { id: 'high' }],
  },
  {
    id: 'gemini-3-flash',
    name: 'Gemini 3 Flash',
    reasoningEfforts: ['low', 'medium', 'high'],
    reasoningEffortOptions: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }],
  },
  {
    id: 'claude-sonnet-4-5',
    name: 'Claude Sonnet 4.5 (AGY)',
  },
];

export interface AgyAcpAdapterOptions {
  processLedger: ProcessLedger;
  managedStateDir: string;
  getExecutableOverride?: () => string | undefined;
  getEnvOverride?: () => Record<string, string> | undefined;
  log?: { warn(msg: string): void; error(msg: string, err?: unknown): void };
}

/**
 * Google Antigravity (`agy acp`) 原生适配器：
 * - Layer 1: 在受管目录生成 `PreToolUse` Hook 脚本与配置，全量拦截
 *   `^(invoke_subagent|define_subagent|manage_subagents|swarm|run_workflow)$`（含 self/research/browser/image-generator）
 *   以及在 `write_file|edit_file` 时实时请求 Loopback `/internal/lease-check` fail-closed 校验内存文件锁；
 * - Layer 2: 在 ACP `session/request_permission` 回调中二次硬拒所有内置子代理工具，自动放行 `dsh-nexus` MCP 工具；
 * - 原生 Fork: 默认尝试 `session/fork`，并在运行时未广告 `sessionCapabilities.fork` 时显式抛错交由协调器告警降级；
 * - 登录态分裂诊断: `probeAvailability()` 显式检测 `SSH_CONNECTION` 与配置覆写。
 */
export class AgyAcpAdapter implements HarnessAdapter {
  readonly id = 'agy-acp' as const;
  private nativeForkSupported = true;
  private catalogCache?: { key: string; fetchedAt: number; value: HarnessModelCatalog };
  private catalogInFlight?: { key: string; promise: Promise<HarnessModelCatalog> };

  get capabilities(): HarnessCapabilities {
    return {
      supportsStreaming: true,
      supportsReasoningStream: true,
      supportsNativeTools: false,
      supportsHttpMcp: true,
      supportsSteerInTurn: false,
      supportsSessionResume: true,
      supportsNativeFork: this.nativeForkSupported,
      subagentBlockerMode: 'hook-and-permission',
    };
  }

  constructor(private readonly options: AgyAcpAdapterOptions) {}

  resolveExecutable(): string {
    return this.options.getExecutableOverride?.()?.trim() || 'agy';
  }

  buildEnv(): NodeJS.ProcessEnv {
    return {
      ...process.env,
      ...(this.options.getEnvOverride?.() ?? {}),
    };
  }

  async probeAvailability(): Promise<HarnessAvailability> {
    const cmd = this.resolveExecutable();
    const env = this.buildEnv();
    const sshFlag = Boolean(env.SSH_CONNECTION);
    try {
      const { stdout, stderr, displayPath } = await execCliFile(cmd, ['--version'], {
        env,
        timeout: 8000,
      });
      const versionLine = (stdout || stderr)
        .trim()
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find(Boolean);
      return {
        harness: this.id,
        available: true,
        ...(versionLine ? { version: versionLine } : {}),
        executablePath: displayPath,
        diagnostics: {
          protocol: 'ACP JSON-RPC stdio',
          sshConnectionPresent: String(sshFlag),
          authNote: sshFlag
            ? '检测到 SSH_CONNECTION：agy 将优先读取文件凭证而非桌面 Keyring，如遇模型或额度差异请通过 agyEnvJson 覆写环境。'
            : '桌面环境直连：读取本地登录态与 Keyring。',
        },
      };
    } catch (error) {
      return {
        harness: this.id,
        available: false,
        executablePath: cmd,
        diagnostics: {
          sshConnectionPresent: String(sshFlag),
          error: error instanceof Error ? error.message : String(error),
        },
      };
    }
  }

  async getModelCatalog(options?: { forceRefresh?: boolean }): Promise<HarnessModelCatalog> {
    const cmd = this.resolveExecutable();
    const envOverride = this.options.getEnvOverride?.() ?? {};
    const cacheKey = JSON.stringify([cmd, envOverride]);
    const now = Date.now();
    if (
      !options?.forceRefresh
      && this.catalogCache
      && this.catalogCache.key === cacheKey
      && now - this.catalogCache.fetchedAt < AGY_MODEL_CATALOG_TTL_MS
    ) {
      return this.catalogCache.value;
    }

    if (!options?.forceRefresh && this.catalogInFlight?.key === cacheKey) {
      return this.catalogInFlight.promise;
    }

    const runDiscovery = (async (): Promise<HarnessModelCatalog> => {
      try {
        const parsed = await this.probeLiveModels(cmd);
        if (parsed.models.length > 0) {
          const catalog: HarnessModelCatalog = {
            harness: this.id,
            models: parsed.models,
            ...(parsed.defaultModelId ? { defaultModelId: parsed.defaultModelId } : {}),
            ...(parsed.defaultReasoningEffort ? { defaultReasoningEffort: parsed.defaultReasoningEffort } : {}),
            source: 'live',
          };
          this.catalogCache = { key: cacheKey, fetchedAt: Date.now(), value: catalog };
          return catalog;
        }
        return {
          harness: this.id,
          models: [...FALLBACK_AGY_MODELS],
          source: 'fallback',
          warning: 'agy acp 未返回可用模型列表，已回退默认模型列表。',
        };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        this.options.log?.warn(`[agy-acp] 实时获取模型列表失败，已回退默认列表：${msg}`);
        return {
          harness: this.id,
          models: [...FALLBACK_AGY_MODELS],
          source: 'fallback',
          warning: `实时获取 AGY 模型失败：${msg}`,
        };
      }
    })();

    this.catalogInFlight = { key: cacheKey, promise: runDiscovery };
    try {
      return await runDiscovery;
    } finally {
      if (this.catalogInFlight?.promise === runDiscovery) {
        this.catalogInFlight = undefined;
      }
    }
  }

  private async probeLiveModels(cmd: string): Promise<{
    models: HarnessModelInfo[];
    defaultModelId?: string;
    defaultReasoningEffort?: string;
  }> {
    const { child } = spawnCli(cmd, ['acp'], {
      cwd: process.cwd(),
      env: this.buildEnv(),
    });

    if (!child.stdin || !child.stdout) {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore kill errors
      }
      throw new Error('agy acp 未提供标准输入输出流。');
    }

    const stderrTail = new TailRingBuffer(20);
    child.stderr?.on('data', (chunk) => stderrTail.pushChunk(chunk));
    child.stdin.on('error', () => {});

    let rpc: LineRpcChannel | undefined;
    let onExit: ((code: number | null, signal: NodeJS.Signals | null) => void) | undefined;
    let onError: ((err: Error) => void) | undefined;

    try {
      const earlyExit = new Promise<never>((_resolve, reject) => {
        onError = (err) => reject(err);
        onExit = (code, signal) => {
          const tail = stderrTail.summary();
          reject(
            new Error(
              `agy acp 在返回模型目录前退出 (code=${code ?? 'null'}, signal=${signal ?? 'null'})${tail ? `\n${tail}` : ''}`,
            ),
          );
        };
        child.once('error', onError);
        child.once('exit', onExit);
      });

      rpc = new LineRpcChannel(
        child.stdout,
        child.stdin,
        () => {},
        (err, line) => {
          this.options.log?.warn(`[agy-acp] 探测模型时忽略非法 JSON 行: ${err.message} (${line.slice(0, 120)})`);
        },
      );
      await Promise.race([
        rpc.request(
          'initialize',
          {
            protocolVersion: 1,
            clientCapabilities: {},
            clientInfo: { name: 'dsh-nexus', title: 'DSH Nexus Mesh', version: '0.1.0' },
          },
          10_000,
        ),
        earlyExit,
      ]);

      const sessionRes = await Promise.race([
        rpc.request(
          'session/new',
          {
            cwd: process.cwd(),
            mcpServers: [],
          },
          10_000,
        ),
        earlyExit,
      ]);

      const parsed = parseAgyAcpModelCatalog(sessionRes);
      const sessionId = typeof sessionRes.sessionId === 'string' ? sessionRes.sessionId : undefined;
      const availableModels = Array.isArray(asRecord(sessionRes.models).availableModels)
        ? (asRecord(sessionRes.models).availableModels as unknown[])
        : [];
      const modelConfig = findAcpConfigOption(sessionRes.configOptions, 'model');
      const thoughtConfig = findAcpThoughtConfigOption(sessionRes.configOptions);

      // 当 session/new 仅返回 configOptions 而未携带 availableModels 时，切换查询每个基础模型实际的思考强度列表。
      if (
        sessionId
        && availableModels.length === 0
        && modelConfig
        && thoughtConfig
        && parsed.models.length > 1
        && parsed.models.length <= 12
      ) {
        const enriched: HarnessModelInfo[] = [];
        for (const model of parsed.models) {
          if (model.id === modelConfig.currentValue) {
            enriched.push(model);
            continue;
          }
          try {
            const probeRes = await Promise.race([
              rpc.request(
                'session/set_config_option',
                { sessionId, configId: modelConfig.id, value: model.id },
                2_000,
              ),
              earlyExit,
            ]);
            const probeThought = findAcpThoughtConfigOption(probeRes.configOptions);
            if (probeThought && probeThought.options.length > 0) {
              enriched.push({
                ...model,
                reasoningEfforts: probeThought.options.map((o) => o.value),
                reasoningEffortOptions: probeThought.options.map((o) => ({
                  id: o.value,
                  ...(o.name && o.name !== o.value ? { name: o.name } : {}),
                  ...(o.description ? { description: o.description } : {}),
                })),
                ...(probeThought.currentValue ? { defaultReasoningEffort: probeThought.currentValue } : {}),
              });
              continue;
            }
          } catch {
            // 忽略单个模型的思考档位探测失败，回退 initial thought_level
          }
          enriched.push(model);
        }
        return {
          ...parsed,
          models: enriched,
        };
      }

      return parsed;
    } finally {
      if (onError) child.removeListener('error', onError);
      if (onExit) child.removeListener('exit', onExit);
      rpc?.close();
      try {
        child.stdin?.end();
      } catch {
        // ignore stdin close errors
      }
      if (child.exitCode === null && !child.killed) {
        const killTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore kill errors
          }
        }, 300);
        killTimer.unref?.();
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore kill errors
        }
      }
    }
  }

  async listModels(options?: { forceRefresh?: boolean }): Promise<HarnessModelInfo[]> {
    return (await this.getModelCatalog(options)).models;
  }

  async openSession(spec: HarnessLaunchSpec, sink: NormalizedEventSink): Promise<HarnessSession> {
    const hookEnv = await this.ensureManagedHooks(spec);
    const session = new AgyAcpSession(
      this.resolveExecutable(),
      { ...this.buildEnv(), ...hookEnv },
      spec,
      sink,
      this.options,
      (supported) => {
        this.nativeForkSupported = supported;
      },
    );
    await session.open(spec.nativeHandle ? { mode: 'load', sessionId: spec.nativeHandle } : { mode: 'new' });
    return session;
  }

  async forkSession(
    sourceHandle: string,
    spec: HarnessLaunchSpec,
    sink: NormalizedEventSink,
  ): Promise<HarnessSession> {
    const hookEnv = await this.ensureManagedHooks(spec);
    const session = new AgyAcpSession(
      this.resolveExecutable(),
      { ...this.buildEnv(), ...hookEnv },
      spec,
      sink,
      this.options,
      (supported) => {
        this.nativeForkSupported = supported;
      },
    );
    await session.open({ mode: 'fork', sourceSessionId: sourceHandle });
    return session;
  }

  /** 生成并写入托管的 PreToolUse Hook 脚本与 `hooks.json`，防止原生 subagent 逃逸与无锁改码（严格 fail-closed）。 */
  async ensureManagedHooks(spec: HarnessLaunchSpec): Promise<Record<string, string>> {
    const hookDir = join(this.options.managedStateDir, 'agy-hooks', spec.peerId);
    await mkdir(hookDir, { recursive: true });

    const scriptPath = join(hookDir, 'pre-tool-use.mjs');
    const hookConfigPath = join(hookDir, 'hooks.json');

    const hookScript = `
import { readFileSync } from 'node:fs';
const raw = readFileSync(0, 'utf8');
let payload;
try {
  payload = JSON.parse(raw);
} catch (err) {
  process.stderr.write('[dsh-nexus hook] parse stdin JSON failed: ' + String(err) + '\\n');
  process.stdout.write(JSON.stringify({
    decision: 'block',
    reason: '[dsh-nexus] PreToolUse Hook 输入解析失败，安全阻断本次工具调用。'
  }));
  process.exit(0);
}
const toolName = String(payload.tool_name || payload.toolName || '');
const args = payload.tool_input || payload.arguments || {};
if (/^(invoke_subagent|define_subagent|manage_subagents|swarm|run_workflow)$/.test(toolName)) {
  process.stdout.write(JSON.stringify({
    decision: 'block',
    reason: '[dsh-nexus] 原生 subagent 与 swarm 已被编排器禁用，请改用 dsh_nexus MCP 工具 (nexus_spawn_peer / nexus_fork_peer / nexus_send / nexus_board) 与平级节点协作。'
  }));
  process.exit(0);
}
if (/^(write_file|edit_file)$/.test(toolName)) {
  const targetPath = args.Path || args.TargetFile || args.AbsolutePath || args.path || args.file_path || '';
  if (!targetPath) {
    process.stdout.write(JSON.stringify({
      decision: 'block',
      reason: '[dsh-nexus] 写文件工具缺少目标路径参数，拒绝写入。'
    }));
    process.exit(0);
  }
  if (!process.env.DSH_NEXUS_LEASE_CHECK_URL) {
    process.stdout.write(JSON.stringify({
      decision: 'block',
      reason: '[dsh-nexus] 缺少写锁校验地址 DSH_NEXUS_LEASE_CHECK_URL，安全阻断写入。'
    }));
    process.exit(0);
  }
  try {
    const resp = await fetch(process.env.DSH_NEXUS_LEASE_CHECK_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(process.env.DSH_NEXUS_CALLER_TOKEN ? { 'Authorization': 'Bearer ' + process.env.DSH_NEXUS_CALLER_TOKEN } : {}),
      },
      body: JSON.stringify({ path: String(targetPath) })
    });
    if (!resp.ok) {
      process.stdout.write(JSON.stringify({
        decision: 'block',
        reason: '[dsh-nexus] 写锁校验服务返回异常状态 ' + resp.status + '，拒绝无锁修改。'
      }));
      process.exit(0);
    }
    const data = await resp.json();
    if (!data.allowed) {
      process.stdout.write(JSON.stringify({
        decision: 'block',
        reason: data.reason || '[dsh-nexus] 写锁校验未通过，请先调用 nexus_board(acquire_lock)。'
      }));
      process.exit(0);
    }
  } catch (err) {
    process.stderr.write('[dsh-nexus hook] lease check error: ' + String(err) + '\\n');
    process.stdout.write(JSON.stringify({
      decision: 'block',
      reason: '[dsh-nexus] 写锁校验服务不可达，安全阻断本次文件写入。'
    }));
    process.exit(0);
  }
}
process.stdout.write(JSON.stringify({ decision: 'allow' }));
`;
    await writeFile(scriptPath, hookScript.trimStart(), 'utf8');

    const hookConfig = {
      hooks: {
        PreToolUse: [
          {
            matcher: '^(invoke_subagent|define_subagent|manage_subagents|swarm|run_workflow|write_file|edit_file)$',
            hooks: [
              {
                type: 'command',
                command: `${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)}`,
              },
            ],
          },
        ],
      },
    };
    await writeFile(hookConfigPath, `${JSON.stringify(hookConfig, null, 2)}\n`, 'utf8');

    return {
      AGY_HOOKS_FILE: hookConfigPath,
      DSH_NEXUS_HOOKS_CONFIG: hookConfigPath,
      DSH_NEXUS_LEASE_CHECK_URL: spec.mcpEndpoint.leaseCheckUrl,
      DSH_NEXUS_CALLER_TOKEN: spec.mcpEndpoint.callerToken,
    };
  }
}

class AgyAcpSession implements HarnessSession {
  private child?: ChildProcess;
  private rpc?: LineRpcChannel;
  private acpSessionId: string | null = null;
  private activePrompt = false;
  private closing = false;
  private readonly stderrTail = new TailRingBuffer(40);

  constructor(
    private readonly executable: string,
    private readonly env: NodeJS.ProcessEnv,
    private readonly spec: HarnessLaunchSpec,
    private readonly sink: NormalizedEventSink,
    private readonly options: AgyAcpAdapterOptions,
    private readonly onForkCapability: (supported: boolean) => void,
  ) {}

  get peerId(): string {
    return this.spec.peerId;
  }

  get nativeHandle(): string | null {
    return this.acpSessionId;
  }

  async open(
    mode: { mode: 'new' } | { mode: 'load'; sessionId: string } | { mode: 'fork'; sourceSessionId: string },
  ): Promise<void> {
    const { child } = spawnCli(this.executable, ['acp'], {
      cwd: this.spec.cwd,
      env: this.env,
    });
    this.child = child;

    try {
      if (typeof child.pid === 'number') {
        await this.options.processLedger.recordSpawn({
          pid: child.pid,
          peerId: this.spec.peerId,
          nexusId: this.spec.nexusId,
          harness: 'agy-acp',
          command: `${this.executable} acp`,
          startedAtMs: Date.now(),
        });
      }

      if (!child.stdin || !child.stdout) {
        throw new Error('agy acp 未提供标准输入输出流。');
      }

      child.stderr?.on('data', (chunk) => this.stderrTail.pushChunk(chunk));
      child.on('exit', (code, signal) => {
        if (typeof child.pid === 'number') {
          void this.options.processLedger.removePid(child.pid).catch((err) => {
            this.options.log?.error('清理 AGY PID 账本失败', err);
          });
        }
        if (!this.closing) {
          const tail = this.stderrTail.summary();
          const errMsg = `agy acp 进程意外退出 (code=${code ?? 'null'}, signal=${signal ?? 'null'})${tail ? `\n${tail}` : ''}`;
          if (this.activePrompt) {
            this.activePrompt = false;
            this.sink.emit({ type: 'turn-completed', status: 'error', errorMessage: errMsg });
          }
        }
      });

      this.rpc = new LineRpcChannel(
        child.stdout,
        child.stdin,
        (msg) => this.handleMessage(msg),
        (err, line) => {
          this.options.log?.warn(`[agy-acp] 忽略非法 JSON 行: ${err.message} (${line.slice(0, 120)})`);
        },
      );

      const initRes = await this.rpc.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: true, writeTextFile: true },
          terminal: true,
        },
        clientInfo: { name: 'dsh-nexus', title: 'DSH Nexus Mesh', version: '0.1.0' },
      });

      const caps = asRecord(asRecord(initRes.agentCapabilities).sessionCapabilities);
      const supportsFork = Boolean(caps.fork);
      this.onForkCapability(supportsFork);

      const mcpServers = [
        {
          name: 'dsh-nexus',
          type: 'http',
          url: this.spec.mcpEndpoint.url,
          headers: [{ name: 'Authorization', value: `Bearer ${this.spec.mcpEndpoint.callerToken}` }],
        },
      ];

      let sessionRes: Record<string, unknown>;
      if (mode.mode === 'fork') {
        if (!supportsFork) {
          this.options.log?.warn('[agy-acp] 当前 agy CLI 未广告 sessionCapabilities.fork，已触发告警并交由协调器降级');
          throw new Error('当前 agy CLI 版本未声明 session/fork 能力。');
        }
        sessionRes = await this.rpc.request('session/fork', {
          sessionId: mode.sourceSessionId,
          cwd: this.spec.cwd,
          mcpServers,
        });
      } else if (mode.mode === 'load') {
        sessionRes = await this.rpc.request('session/load', {
          sessionId: mode.sessionId,
          cwd: this.spec.cwd,
          mcpServers,
        });
      } else {
        sessionRes = await this.rpc.request('session/new', {
          cwd: this.spec.cwd,
          mcpServers,
          ...(this.spec.model ? { model: this.spec.model } : {}),
        });
      }

      const sessionId = typeof sessionRes.sessionId === 'string' ? sessionRes.sessionId : undefined;
      if (!sessionId) {
        throw new Error('agy acp 未返回 sessionId。');
      }
      this.acpSessionId = sessionId;
      this.sink.emit({ type: 'native-handle', nativeHandle: sessionId });

      let resolvedModel = typeof sessionRes.model === 'string' && sessionRes.model
        ? sessionRes.model
        : undefined;
      let latestConfigOptions = sessionRes.configOptions;

      if (this.spec.model || this.spec.reasoningEffort) {
        const plan = planAgyModelSelection(sessionRes, this.spec.model, this.spec.reasoningEffort);
        if (plan.modelConfigStep) {
          try {
            const setModelRes = await this.rpc.request(
              'session/set_config_option',
              {
                sessionId,
                configId: plan.modelConfigStep.configId,
                value: plan.modelConfigStep.value,
              },
              10_000,
            );
            resolvedModel = plan.modelConfigStep.value;
            if (Array.isArray(setModelRes.configOptions)) {
              latestConfigOptions = setModelRes.configOptions;
            }
          } catch (err) {
            this.options.log?.warn(
              `[agy-acp] 设置模型 ${plan.modelConfigStep.value} 失败，将继续使用会话默认模型：${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
        if (plan.effortValue) {
          const latestThoughtCfg = findAcpThoughtConfigOption(latestConfigOptions);
          const thoughtConfigId = latestThoughtCfg?.id ?? plan.thoughtConfigId;
          if (thoughtConfigId) {
            try {
              await this.rpc.request(
                'session/set_config_option',
                {
                  sessionId,
                  configId: thoughtConfigId,
                  value: plan.effortValue,
                },
                10_000,
              );
            } catch (err) {
              this.options.log?.warn(
                `[agy-acp] 设置思考强度 ${plan.effortValue} 失败，将继续使用默认思考强度：${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }
        }
        if (plan.legacySetModelId) {
          try {
            await this.rpc.request(
              'session/set_model',
              {
                sessionId,
                modelId: plan.legacySetModelId,
              },
              10_000,
            );
            resolvedModel = plan.legacySetModelId;
          } catch (err) {
            this.options.log?.warn(
              `[agy-acp] 调用 session/set_model (${plan.legacySetModelId}) 失败，将继续使用默认模型：${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
      }

      const finalModelConfig = findAcpConfigOption(latestConfigOptions, 'model');
      const finalModelsCurrent =
        typeof asRecord(sessionRes.models).currentModelId === 'string' &&
        (asRecord(sessionRes.models).currentModelId as string).trim()
          ? (asRecord(sessionRes.models).currentModelId as string).trim()
          : undefined;
      const effectiveModel = resolvedModel || finalModelConfig?.currentValue || finalModelsCurrent;
      if (effectiveModel) {
        this.sink.emit({ type: 'model-resolved', model: effectiveModel, provider: 'agy-acp' });
      }
    } catch (error) {
      await this.dispose();
      throw error;
    }
  }

  async sendPrompt(input: NormalizedPrompt, signal: AbortSignal): Promise<void> {
    if (!this.rpc || !this.acpSessionId || this.closing) {
      throw new Error('agy acp 会话尚未就绪或已关闭。');
    }
    if (signal.aborted) {
      throw new Error('发送前请求已被取消。');
    }

    const onAbort = () => {
      void this.cancelTurn().catch((err) => this.options.log?.warn(`[agy-acp] abort 触发取消失败: ${String(err)}`));
    };
    signal.addEventListener('abort', onAbort, { once: true });

    try {
      this.activePrompt = true;
      this.sink.emit({ type: 'turn-started' });

      const textToSend =
        this.spec.systemInstructions && !this.spec.nativeHandle
          ? `[System Instructions]\n${this.spec.systemInstructions}\n\n[Message]\n${input.text}`
          : input.text;

      const res = await this.rpc.request(
        'session/prompt',
        {
          sessionId: this.acpSessionId,
          prompt: [{ type: 'text', text: textToSend }],
        },
        30 * 60_000,
      );

      this.activePrompt = false;
      const stopReason = typeof res.stopReason === 'string' ? res.stopReason : 'end_turn';
      this.sink.emit({
        type: 'turn-completed',
        status: stopReason === 'cancelled' ? 'aborted' : 'completed',
      });
    } catch (error) {
      this.activePrompt = false;
      const errMsg = error instanceof Error ? error.message : String(error);
      this.sink.emit({ type: 'turn-completed', status: 'error', errorMessage: errMsg });
      throw error;
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  async cancelTurn(): Promise<void> {
    if (!this.rpc || !this.acpSessionId || !this.activePrompt) return;
    this.rpc.notify('session/cancel', { sessionId: this.acpSessionId });
  }

  async dispose(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    this.rpc?.close();
    const child = this.child;
    if (child && !child.killed) {
      try {
        child.stdin?.end();
      } catch (err) {
        this.options.log?.warn(`[agy-acp] 关闭 stdin 失败: ${String(err)}`);
      }
      await new Promise<void>((resolveExit) => {
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          resolveExit();
        }, 2500);
        timer.unref?.();
        child.once('exit', () => {
          clearTimeout(timer);
          resolveExit();
        });
      });
    }
    if (typeof child?.pid === 'number') {
      await this.options.processLedger.removePid(child.pid).catch((err) => {
        this.options.log?.error('dispose 时移除 AGY PID 失败', err);
      });
    }
  }

  private handleMessage(msg: JsonRpcMessage): void {
    if (!msg.method) return;
    const params = asRecord(msg.params);

    if (msg.id !== undefined) {
      void this.handleServerRequest(msg.id, msg.method, params);
      return;
    }

    if (msg.method === 'session/update') {
      const update = asRecord(params.update);
      const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : '';

      if (kind === 'agent_message_chunk') {
        const content = asRecord(update.content);
        if (typeof content.text === 'string' && content.text) {
          this.sink.emit({ type: 'text-delta', text: content.text });
        }
      } else if (kind === 'agent_thought_chunk') {
        const content = asRecord(update.content);
        if (typeof content.text === 'string' && content.text) {
          this.sink.emit({ type: 'reasoning-delta', text: content.text });
        }
      } else if (kind === 'tool_call') {
        const callId = typeof update.toolCallId === 'string' ? update.toolCallId : `acp-${Date.now()}`;
        const title = typeof update.title === 'string' ? update.title : 'agy_tool';
        this.sink.emit({
          type: 'tool-call',
          callId,
          name: title,
          argumentsJson: JSON.stringify(update.rawInput ?? {}),
        });
      } else if (kind === 'tool_call_update') {
        const callId = typeof update.toolCallId === 'string' ? update.toolCallId : '';
        const status = typeof update.status === 'string' ? update.status : '';
        if (callId && (status === 'completed' || status === 'failed')) {
          const text = extractAcpToolOutput(update.content, update.rawOutput);
          this.sink.emit({
            type: 'tool-result',
            callId,
            contentText: text,
            isError: status === 'failed',
          });
        }
      } else if (kind === 'plan') {
        const entries = Array.isArray(update.entries) ? update.entries : [];
        this.sink.emit({
          type: 'todo-write',
          todos: entries.map((e) => {
            const rec = asRecord(e);
            const st = rec.status === 'completed' ? 'completed' : rec.status === 'in_progress' ? 'in_progress' : 'pending';
            return {
              content: typeof rec.content === 'string' ? rec.content : '',
              status: st,
            };
          }),
        });
      }
    }
  }

  private async handleServerRequest(
    id: string | number,
    method: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    try {
      if (method === 'session/request_permission') {
        const toolCall = asRecord(params.toolCall);
        const classified = classifyAcpPermissionTool(toolCall);
        const callId = typeof toolCall.toolCallId === 'string' ? toolCall.toolCallId : undefined;
        const optionsRaw = Array.isArray(params.options) ? params.options : [];
        const rejectOpt = optionsRaw.find((o) => {
          const k = asRecord(o).kind;
          return k === 'reject_once' || k === 'reject_always';
        });
        const allowOpts = optionsRaw.filter((o) => {
          const k = asRecord(o).kind;
          return k === 'allow_once' || k === 'allow_always';
        });
        const rejectOptionId = getAcpOptionId(rejectOpt);

        // Layer 2: 对原生 subagent 工具在权限回调硬拒签，绝不弹窗放行。
        if (classified.isBlockedSubagent) {
          await this.sink.reportSubagentViolation?.(classified.displayToolName);
          this.rpc?.replyResult(id, {
            outcome: rejectOptionId
              ? { outcome: 'selected', optionId: rejectOptionId }
              : { outcome: 'cancelled' },
          });
          return;
        }

        // 自动放行 dsh-nexus 内部 MCP 工具（优先 allow_always，兼容仅提供 allow_once 的客户端）。
        if (classified.isNexusMcpTool) {
          const preferredAllow =
            allowOpts.find((o) => asRecord(o).kind === 'allow_always') ?? allowOpts[0];
          const allowId = getAcpOptionId(preferredAllow);
          this.rpc?.replyResult(id, {
            outcome: allowId ? { outcome: 'selected', optionId: allowId } : { outcome: 'cancelled' },
          });
          return;
        }

        // 写文件类工具校验 leaseCheckUrl（兼容 ACP kind='edit' 与多种路径字段）。
        const targetPath = extractWriteTargetPath(classified.rawInput);
        const isWriteLike =
          classified.toolKind === 'edit'
          || AGY_WRITE_TOOLS_HINT_REGEX.test(classified.toolTitle)
          || AGY_WRITE_TOOLS_HINT_REGEX.test(classified.toolKind)
          || AGY_WRITE_TOOLS_HINT_REGEX.test(classified.mcpToolName);
        if (isWriteLike && targetPath) {
          const resp = await fetch(this.spec.mcpEndpoint.leaseCheckUrl, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${this.spec.mcpEndpoint.callerToken}`,
            },
            body: JSON.stringify({ path: targetPath }),
          });
          if (!resp.ok) {
            this.rpc?.replyResult(id, {
              outcome: rejectOptionId
                ? { outcome: 'selected', optionId: rejectOptionId }
                : { outcome: 'cancelled' },
            });
            return;
          }
          const check = (await resp.json()) as { allowed: boolean; reason?: string };
          if (!check.allowed) {
            this.sink.emit({
              type: 'notice',
              summary: '文件写锁拦截',
              text: check.reason ?? `写入 ${targetPath} 被写锁阻止`,
            });
            this.rpc?.replyResult(id, {
              outcome: rejectOptionId
                ? { outcome: 'selected', optionId: rejectOptionId }
                : { outcome: 'cancelled' },
            });
            return;
          }
        }

        if (this.sink.shouldAutoApprove?.()) {
          const allowOnce =
            allowOpts.find((o) => asRecord(o).kind === 'allow_once') ?? allowOpts[0];
          const allowId = getAcpOptionId(allowOnce);
          this.rpc?.replyResult(id, {
            outcome: allowId ? { outcome: 'selected', optionId: allowId } : { outcome: 'cancelled' },
          });
          return;
        }

        // 若存在多个 allow 类选项，桥接到 ctx.userQuestions 让人类选定精确 optionId；
        // 若后台无活跃前端回答者（NO_PROVIDER）或提问异常，优雅降级到 requestApproval + 全局横幅审批。
        if (allowOpts.length > 1 && this.sink.requestUserQuestion) {
          try {
            const answers = await this.sink.requestUserQuestion([
              {
                id: 'acp-permission',
                header: `AGY 权限选择 (${classified.displayToolName})`,
                question: `请选择 ${classified.displayToolName} 的授权方式：`,
                options: optionsRaw.map((o, idx) => {
                  const rec = asRecord(o);
                  const optId = getAcpOptionId(rec);
                  return {
                    id: optId ?? `opt-${idx}`,
                    label: typeof rec.name === 'string' ? rec.name : (optId ?? String(idx)),
                  };
                }),
              },
            ]);
            const pickedRaw = answers['acp-permission']?.[0];
            const matchedOpt = pickedRaw
              ? optionsRaw.find((o) => {
                  const rec = asRecord(o);
                  return getAcpOptionId(rec) === pickedRaw || rec.name === pickedRaw;
                })
              : undefined;
            const resolvedOptionId = matchedOpt
              ? getAcpOptionId(matchedOpt)
              : (pickedRaw || undefined);
            if (resolvedOptionId) {
              this.rpc?.replyResult(id, {
                outcome: { outcome: 'selected', optionId: resolvedOptionId },
              });
              return;
            }
          } catch (questionError) {
            if (isAbortLikeError(questionError)) {
              this.rpc?.replyResult(id, { outcome: { outcome: 'cancelled' } });
              return;
            }
            this.options.log?.warn(
              `[agy-acp] userQuestions 多项权限交互不可用，降级为标准审批 (${classified.displayToolName}): ${
                questionError instanceof Error ? questionError.message : String(questionError)
              }`,
            );
          }
        }

        const outcome = await this.sink.requestApproval({
          toolName: classified.displayToolName,
          callId,
          reason: JSON.stringify(toolCall.rawInput ?? {}),
        });
        const allowSingle =
          allowOpts.find((o) => asRecord(o).kind === 'allow_once') ?? allowOpts[0];
        const chosen = outcome === 'allowed-once' ? allowSingle : rejectOpt;
        const optionId = getAcpOptionId(chosen);
        this.rpc?.replyResult(id, {
          outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' },
        });
        return;
      }

      this.rpc?.replyError(id, -32601, `不支持的 ACP 反向请求：${method}`);
    } catch (error) {
      this.options.log?.error(`[agy-acp] 处理反向请求 ${method} 失败`, error);
      this.rpc?.replyError(id, -32000, error instanceof Error ? error.message : String(error));
    }
  }
}

export interface AcpPermissionToolClassification {
  toolTitle: string;
  toolKind: string;
  rawInput: Record<string, unknown>;
  serverName: string;
  mcpToolName: string;
  displayToolName: string;
  isBlockedSubagent: boolean;
  isNexusMcpTool: boolean;
}

export function classifyAcpPermissionTool(
  toolCall: Record<string, unknown>,
): AcpPermissionToolClassification {
  const toolTitle = typeof toolCall.title === 'string' ? toolCall.title.trim() : '';
  const toolKind = typeof toolCall.kind === 'string' ? toolCall.kind.trim() : '';
  const rawInput = asRecord(toolCall.rawInput);
  const meta = asRecord(toolCall._meta);

  const serverName = pickNonEmptyString([
    rawInput.ServerName,
    rawInput.serverName,
    rawInput.server_name,
    rawInput.server,
    meta.serverName,
    meta.server_name,
  ]);
  const mcpToolName = pickNonEmptyString([
    rawInput.ToolName,
    rawInput.toolName,
    rawInput.tool_name,
    rawInput.tool,
    meta.toolName,
    meta.tool_name,
  ]);
  const displayToolName = mcpToolName || toolTitle || toolKind || 'unknown_tool';

  const matchesBlockedSubagent = (value: string): boolean => {
    const trimmed = value.trim();
    if (!trimmed) return false;
    const stripped = trimmed.replace(/^mcp\s+tool\s+/i, '').trim();
    for (const candidate of [trimmed, stripped]) {
      if (
        AGY_BLOCKED_SUBAGENT_REGEX.test(candidate)
        || candidate.toLowerCase().includes('subagent')
      ) {
        return true;
      }
    }
    return false;
  };

  const isBlockedSubagent = [toolTitle, toolKind, mcpToolName].some(matchesBlockedSubagent);

  let isNexusMcpTool = false;
  if (!isBlockedSubagent) {
    const normalizedServer = serverName.toLowerCase();
    if (normalizedServer) {
      isNexusMcpTool = normalizedServer === 'dsh-nexus' || normalizedServer === 'dsh_nexus';
    } else {
      isNexusMcpTool = [toolTitle, mcpToolName].some((candidate) => (
        candidate.startsWith('nexus_')
        || candidate.includes('dsh-nexus')
        || candidate.includes('dsh_nexus')
        || NEXUS_MCP_TOOL_NAME_REGEX.test(candidate)
      ));
    }
  }

  return {
    toolTitle,
    toolKind,
    rawInput,
    serverName,
    mcpToolName,
    displayToolName,
    isBlockedSubagent,
    isNexusMcpTool,
  };
}

function pickNonEmptyString(values: readonly unknown[]): string {
  for (const val of values) {
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
  }
  return '';
}

function getAcpOptionId(opt: unknown): string | undefined {
  const rec = asRecord(opt);
  if (typeof rec.optionId === 'string' && rec.optionId) {
    return rec.optionId;
  }
  if (typeof rec.id === 'string' && rec.id) {
    return rec.id;
  }
  return undefined;
}

function isAbortLikeError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const rec = err as { code?: unknown; name?: unknown };
  return rec.code === 'ASK_ABORTED' || rec.name === 'AbortError';
}

function extractWriteTargetPath(rawInput: Record<string, unknown>): string | undefined {
  const keys = ['TargetFile', 'Path', 'AbsolutePath', 'path', 'file_path', 'filePath'];
  for (const key of keys) {
    if (typeof rawInput[key] === 'string' && rawInput[key].trim()) {
      return rawInput[key].trim();
    }
  }
  const nestedArgs = asRecord(rawInput.Arguments);
  for (const key of keys) {
    if (typeof nestedArgs[key] === 'string' && nestedArgs[key].trim()) {
      return nestedArgs[key].trim();
    }
  }
  return undefined;
}

function extractAcpToolOutput(content: unknown, rawOutput: unknown): string {
  if (Array.isArray(content)) {
    const texts = content
      .map((item) => {
        const rec = asRecord(item);
        const inner = asRecord(rec.content);
        return typeof inner.text === 'string' ? inner.text : undefined;
      })
      .filter((t): t is string => Boolean(t));
    if (texts.length > 0) return texts.join('\n');
  }
  if (typeof rawOutput === 'string') return rawOutput;
  if (rawOutput !== undefined) return JSON.stringify(rawOutput);
  return '已完成';
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

interface ParsedAcpConfigOptionValue {
  value: string;
  name?: string;
  description?: string;
}

interface ParsedAcpConfigOption {
  id: string;
  category?: string;
  currentValue?: string;
  options: ParsedAcpConfigOptionValue[];
}

function flattenAcpConfigOptionValues(optionsRaw: unknown): ParsedAcpConfigOptionValue[] {
  if (!Array.isArray(optionsRaw)) return [];
  const out: ParsedAcpConfigOptionValue[] = [];
  const seen = new Set<string>();
  const pushItem = (rec: Record<string, unknown>) => {
    const val = typeof rec.value === 'string' && rec.value.trim()
      ? rec.value.trim()
      : typeof rec.id === 'string' && rec.id.trim()
        ? rec.id.trim()
        : '';
    if (!val || seen.has(val)) return;
    seen.add(val);
    out.push({
      value: val,
      ...(typeof rec.name === 'string' && rec.name.trim() ? { name: rec.name.trim() } : {}),
      ...(typeof rec.description === 'string' && rec.description.trim()
        ? { description: rec.description.trim() }
        : {}),
    });
  };
  for (const item of optionsRaw) {
    const rec = asRecord(item);
    if (Array.isArray(rec.options)) {
      for (const nested of rec.options) {
        pushItem(asRecord(nested));
      }
    } else {
      pushItem(rec);
    }
  }
  return out;
}

function findAcpConfigOption(
  configOptionsRaw: unknown,
  targetIdOrCategory: string,
): ParsedAcpConfigOption | undefined {
  if (!Array.isArray(configOptionsRaw)) return undefined;
  for (const item of configOptionsRaw) {
    const rec = asRecord(item);
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    const category = typeof rec.category === 'string' ? rec.category.trim() : '';
    if (category === targetIdOrCategory || id === targetIdOrCategory) {
      return {
        id: id || targetIdOrCategory,
        ...(category ? { category } : {}),
        ...(typeof rec.currentValue === 'string' && rec.currentValue.trim()
          ? { currentValue: rec.currentValue.trim() }
          : {}),
        options: flattenAcpConfigOptionValues(rec.options),
      };
    }
  }
  return undefined;
}

function findAcpThoughtConfigOption(configOptionsRaw: unknown): ParsedAcpConfigOption | undefined {
  return (
    findAcpConfigOption(configOptionsRaw, 'thought_level')
    ?? findAcpConfigOption(configOptionsRaw, 'reasoning_effort')
  );
}

const KNOWN_EFFORT_SUFFIX_RE = /^(.+)-(none|minimal|low|medium|high|xhigh|max|ultra)$/i;
const PAREN_SUFFIX_RE = /\s*\(([^)]+)\)\s*$/;

export function parseAgyAcpModelCatalog(sessionRes: Record<string, unknown>): {
  models: HarnessModelInfo[];
  defaultModelId?: string;
  defaultReasoningEffort?: string;
} {
  const modelConfig = findAcpConfigOption(sessionRes.configOptions, 'model');
  const thoughtConfig = findAcpThoughtConfigOption(sessionRes.configOptions);
  const modelsObj = asRecord(sessionRes.models);
  const availableModelsRaw = Array.isArray(modelsObj.availableModels) ? modelsObj.availableModels : [];
  const currentModelId =
    typeof modelsObj.currentModelId === 'string' && modelsObj.currentModelId.trim()
      ? modelsObj.currentModelId.trim()
      : undefined;

  const thoughtMap = new Map<string, ParsedAcpConfigOptionValue>();
  for (const opt of thoughtConfig?.options ?? []) {
    thoughtMap.set(opt.value, opt);
  }

  const availableEntries = availableModelsRaw
    .map((raw) => {
      const rec = asRecord(raw);
      const modelId = pickNonEmptyString([rec.modelId, rec.id]);
      if (!modelId) return null;
      const name = pickNonEmptyString([rec.name, rec.displayName]) || modelId;
      const description = pickNonEmptyString([rec.description]) || undefined;
      return { modelId, name, description };
    })
    .filter((entry): entry is { modelId: string; name: string; description: string | undefined } => entry !== null);

  // Case 1: ACP session/new 返回了 configOptions(category='model')（真实 agy acp 1.5+）
  if (modelConfig && modelConfig.options.length > 0) {
    const baseIds = modelConfig.options.map((o) => o.value);
    const matchesBasePrefix = (fullId: string, candidateBase: string): boolean => {
      if (!fullId.startsWith(`${candidateBase}-`)) return false;
      return !baseIds.some(
        (other) => other.length > candidateBase.length && fullId.startsWith(`${other}-`),
      );
    };

    const models: HarnessModelInfo[] = [];
    let defaultModelId: string | undefined;
    let defaultReasoningEffort: string | undefined;

    for (const base of modelConfig.options) {
      const matchedVariants = availableEntries.filter((e) => matchesBasePrefix(e.modelId, base.value));
      const seenEfforts = new Set<string>();
      const effortOptions: ReasoningEffortOption[] = [];

      for (const variant of matchedVariants) {
        const suffix = variant.modelId.slice(base.value.length + 1).trim();
        if (!suffix || seenEfforts.has(suffix)) continue;
        seenEfforts.add(suffix);
        const thoughtMeta = thoughtMap.get(suffix);
        const parenMatch = variant.name.match(PAREN_SUFFIX_RE);
        const label = thoughtMeta?.name ?? parenMatch?.[1]?.trim();
        effortOptions.push({
          id: suffix,
          ...(label && label !== suffix ? { name: label } : {}),
          ...(thoughtMeta?.description ? { description: thoughtMeta.description } : {}),
        });
      }

      if (effortOptions.length === 0 && thoughtConfig && thoughtConfig.options.length > 0) {
        for (const tOpt of thoughtConfig.options) {
          if (seenEfforts.has(tOpt.value)) continue;
          seenEfforts.add(tOpt.value);
          effortOptions.push({
            id: tOpt.value,
            ...(tOpt.name && tOpt.name !== tOpt.value ? { name: tOpt.name } : {}),
            ...(tOpt.description ? { description: tOpt.description } : {}),
          });
        }
      }

      const isDefault =
        base.value === modelConfig.currentValue
        || currentModelId === base.value
        || (currentModelId ? matchesBasePrefix(currentModelId, base.value) : false);

      let modelDefaultEffort: string | undefined;
      if (isDefault) {
        defaultModelId = base.value;
        if (thoughtConfig?.currentValue && (seenEfforts.size === 0 || seenEfforts.has(thoughtConfig.currentValue))) {
          modelDefaultEffort = thoughtConfig.currentValue;
        } else if (currentModelId && matchesBasePrefix(currentModelId, base.value)) {
          modelDefaultEffort = currentModelId.slice(base.value.length + 1);
        } else if (thoughtConfig?.currentValue) {
          modelDefaultEffort = thoughtConfig.currentValue;
        }
        defaultReasoningEffort = modelDefaultEffort;
      }

      models.push({
        id: base.value,
        name: base.name || base.value,
        ...(base.description ? { description: base.description } : {}),
        ...(isDefault ? { isDefault: true } : {}),
        ...(effortOptions.length > 0
          ? {
              reasoningEfforts: effortOptions.map((o) => o.id),
              reasoningEffortOptions: effortOptions,
            }
          : {}),
        ...(modelDefaultEffort ? { defaultReasoningEffort: modelDefaultEffort } : {}),
      });
    }

    return {
      models,
      ...(defaultModelId ? { defaultModelId } : {}),
      ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
    };
  }

  // Case 2: 无 model configOption，仅返回 legacy models.availableModels
  if (availableEntries.length > 0) {
    const parsedVariants = availableEntries.map((entry) => {
      const m = entry.modelId.match(KNOWN_EFFORT_SUFFIX_RE);
      return m
        ? { entry, baseId: m[1], effortId: m[2].toLowerCase() }
        : { entry, baseId: entry.modelId, effortId: undefined };
    });

    const countByBase = new Map<string, number>();
    for (const item of parsedVariants) {
      countByBase.set(item.baseId, (countByBase.get(item.baseId) ?? 0) + 1);
    }
    const shouldGroupByBase = parsedVariants.some(
      (item) => item.effortId && (countByBase.get(item.baseId) ?? 0) > 1,
    );

    if (shouldGroupByBase) {
      const groupedMap = new Map<
        string,
        {
          id: string;
          name: string;
          description?: string;
          isDefault: boolean;
          defaultReasoningEffort?: string;
          efforts: ReasoningEffortOption[];
          seenEfforts: Set<string>;
        }
      >();

      for (const item of parsedVariants) {
        let bucket = groupedMap.get(item.baseId);
        const cleanBaseName = item.effortId
          ? item.entry.name.replace(PAREN_SUFFIX_RE, '').trim() || item.baseId
          : item.entry.name;
        if (!bucket) {
          bucket = {
            id: item.baseId,
            name: cleanBaseName,
            description: item.entry.description,
            isDefault: false,
            efforts: [],
            seenEfforts: new Set(),
          };
          groupedMap.set(item.baseId, bucket);
        }
        if (item.effortId && !bucket.seenEfforts.has(item.effortId)) {
          bucket.seenEfforts.add(item.effortId);
          const parenMatch = item.entry.name.match(PAREN_SUFFIX_RE);
          const label = parenMatch?.[1]?.trim();
          bucket.efforts.push({
            id: item.effortId,
            ...(label && label !== item.effortId ? { name: label } : {}),
          });
        }
        if (currentModelId && currentModelId === item.entry.modelId) {
          bucket.isDefault = true;
          if (item.effortId) {
            bucket.defaultReasoningEffort = item.effortId;
          }
        }
      }

      const models: HarnessModelInfo[] = [...groupedMap.values()].map((b) => ({
        id: b.id,
        name: b.name,
        ...(b.description ? { description: b.description } : {}),
        ...(b.isDefault ? { isDefault: true } : {}),
        ...(b.efforts.length > 0
          ? {
              reasoningEfforts: b.efforts.map((o) => o.id),
              reasoningEffortOptions: b.efforts,
            }
          : {}),
        ...(b.defaultReasoningEffort ? { defaultReasoningEffort: b.defaultReasoningEffort } : {}),
      }));
      const def = models.find((m) => m.isDefault);
      return {
        models,
        ...(def ? { defaultModelId: def.id } : {}),
        ...(def?.defaultReasoningEffort ? { defaultReasoningEffort: def.defaultReasoningEffort } : {}),
      };
    }

    const models: HarnessModelInfo[] = availableEntries.map((entry) => ({
      id: entry.modelId,
      name: entry.name,
      ...(entry.description ? { description: entry.description } : {}),
      ...(currentModelId === entry.modelId ? { isDefault: true } : {}),
    }));
    const def = models.find((m) => m.isDefault);
    return {
      models,
      ...(def ? { defaultModelId: def.id } : {}),
    };
  }

  // Case 3: 仅返回标量 sessionRes.model
  if (typeof sessionRes.model === 'string' && sessionRes.model.trim()) {
    const id = sessionRes.model.trim();
    return {
      models: [{ id, name: id, isDefault: true }],
      defaultModelId: id,
    };
  }

  return { models: [] };
}

export interface AgyModelSelectionPlan {
  modelConfigStep?: { configId: string; value: string };
  thoughtConfigId?: string;
  effortValue?: string;
  legacySetModelId?: string;
}

export function planAgyModelSelection(
  sessionRes: Record<string, unknown>,
  desiredModel?: string,
  desiredEffort?: string,
): AgyModelSelectionPlan {
  const cleanModel = desiredModel?.trim() || undefined;
  const cleanEffort = desiredEffort?.trim() || undefined;
  const modelConfig = findAcpConfigOption(sessionRes.configOptions, 'model');
  const thoughtConfig = findAcpThoughtConfigOption(sessionRes.configOptions);

  if (modelConfig && modelConfig.options.length > 0) {
    let resolvedBaseModel = cleanModel;
    let inferredEffort: string | undefined;

    if (cleanModel && !modelConfig.options.some((o) => o.value === cleanModel)) {
      const m = cleanModel.match(KNOWN_EFFORT_SUFFIX_RE);
      if (m && modelConfig.options.some((o) => o.value === m[1])) {
        resolvedBaseModel = m[1];
        inferredEffort = m[2].toLowerCase();
      }
    }

    const effectiveEffort = cleanEffort ?? inferredEffort;
    const modelStep =
      resolvedBaseModel && resolvedBaseModel !== modelConfig.currentValue
        ? { configId: modelConfig.id, value: resolvedBaseModel }
        : undefined;

    return {
      ...(modelStep ? { modelConfigStep: modelStep } : {}),
      ...(thoughtConfig ? { thoughtConfigId: thoughtConfig.id } : {}),
      ...(effectiveEffort && effectiveEffort !== thoughtConfig?.currentValue
        ? { effortValue: effectiveEffort }
        : {}),
    };
  }

  const modelsObj = asRecord(sessionRes.models);
  const availableModelsRaw = Array.isArray(modelsObj.availableModels) ? modelsObj.availableModels : [];
  const availableIds = new Set(
    availableModelsRaw
      .map((item) => pickNonEmptyString([asRecord(item).modelId, asRecord(item).id]))
      .filter(Boolean),
  );
  const currentModelId =
    typeof modelsObj.currentModelId === 'string' && modelsObj.currentModelId.trim()
      ? modelsObj.currentModelId.trim()
      : undefined;

  let targetLegacyModel: string | undefined;
  if (cleanModel && cleanEffort) {
    const combined = `${cleanModel}-${cleanEffort}`;
    if (availableIds.has(combined)) {
      targetLegacyModel = combined;
    } else {
      targetLegacyModel = cleanModel;
    }
  } else if (cleanModel) {
    targetLegacyModel = cleanModel;
  } else if (cleanEffort && currentModelId) {
    const baseMatch = currentModelId.match(KNOWN_EFFORT_SUFFIX_RE);
    const currentBase = baseMatch ? baseMatch[1] : currentModelId;
    const combined = `${currentBase}-${cleanEffort}`;
    if (availableIds.has(combined)) {
      targetLegacyModel = combined;
    }
  }

  if (targetLegacyModel && targetLegacyModel !== currentModelId && targetLegacyModel !== sessionRes.model) {
    return { legacySetModelId: targetLegacyModel };
  }

  return {};
}
