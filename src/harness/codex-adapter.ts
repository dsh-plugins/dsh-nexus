import type { ChildProcess } from 'node:child_process';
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

const CODEX_MODEL_CATALOG_TTL_MS = 60_000;

const FALLBACK_CODEX_MODELS: readonly HarnessModelInfo[] = [
  {
    id: 'gpt-5.4',
    name: 'GPT-5.4',
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
    reasoningEffortOptions: [
      { id: 'low' },
      { id: 'medium' },
      { id: 'high' },
      { id: 'xhigh' },
    ],
  },
  {
    id: 'gpt-5.3-codex',
    name: 'GPT-5.3 Codex',
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
    reasoningEffortOptions: [
      { id: 'low' },
      { id: 'medium' },
      { id: 'high' },
      { id: 'xhigh' },
    ],
  },
  {
    id: 'gpt-5-codex',
    name: 'GPT-5 Codex',
    reasoningEfforts: ['low', 'medium', 'high'],
    reasoningEffortOptions: [
      { id: 'low' },
      { id: 'medium' },
      { id: 'high' },
    ],
  },
];

export interface CodexAdapterOptions {
  processLedger: ProcessLedger;
  getExecutableOverride?: () => string | undefined;
  log?: { warn(msg: string): void; error(msg: string, err?: unknown): void };
}

/**
 * OpenAI Codex 原生适配器（驱动用户本机已安装的 `codex app-server --stdio`）：
 * - 不内置或自动下载 Codex CLI，优先使用 `codexBin` 覆写或从 `PATH` 解析 `codex`；
 * - Layer 1: 注入 `-c features.multi_agent=false -c features.multi_agent_v2=false` 物理关闭内置子代理；
 * - Layer 2: 监听 `item/completed` 中的意外 `subAgentActivity` / `collab` 条目并记录违规告警；
 * - 原生 Fork: 调用 `thread/fork` RPC（携带 approvalPolicy/sandbox/mcpServers）；
 * - 鉴权安全: 通过 stdin JSON-RPC `mcpServers` 传入 `callerToken`，不在 OS 进程命令行参数明文暴露 Token；
 * - 监听 `item/completed(fileChange)` 触发共享目录文件锁事后越界审计。
 */
export class CodexAdapter implements HarnessAdapter {
  readonly id = 'codex' as const;
  readonly capabilities: HarnessCapabilities = {
    supportsStreaming: true,
    supportsReasoningStream: true,
    supportsNativeTools: false,
    supportsHttpMcp: true,
    supportsSteerInTurn: true,
    supportsSessionResume: true,
    supportsNativeFork: true,
    subagentBlockerMode: 'cli-flag',
  };

  private catalogCache?: { key: string; fetchedAt: number; value: HarnessModelCatalog };
  private catalogInFlight?: { key: string; promise: Promise<HarnessModelCatalog> };

  constructor(private readonly options: CodexAdapterOptions) {}

  resolveExecutable(): { command: string; prefixArgs: string[]; isOverride: boolean } {
    const override = this.options.getExecutableOverride?.()?.trim();
    if (override) {
      return { command: override, prefixArgs: [], isOverride: true };
    }
    return { command: 'codex', prefixArgs: [], isOverride: false };
  }

  async probeAvailability(): Promise<HarnessAvailability> {
    const execInfo = this.resolveExecutable();
    try {
      const { stdout, stderr, displayPath } = await execCliFile(
        execInfo.command,
        [...execInfo.prefixArgs, '--version'],
        {
          env: process.env,
          timeout: 8000,
        },
      );
      const versionLine = (stdout || stderr)
        .trim()
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find(Boolean);
      return {
        harness: this.id,
        available: true,
        ...(versionLine ? { version: versionLine } : {}),
        executablePath: execInfo.prefixArgs[0] ?? displayPath,
        diagnostics: { protocol: 'app-server --stdio (JSON-RPC v2)' },
      };
    } catch (error) {
      return {
        harness: this.id,
        available: false,
        executablePath: execInfo.prefixArgs[0] ?? execInfo.command,
        diagnostics: { error: error instanceof Error ? error.message : String(error) },
      };
    }
  }

  async getModelCatalog(options?: { forceRefresh?: boolean }): Promise<HarnessModelCatalog> {
    const execInfo = this.resolveExecutable();
    const cacheKey = JSON.stringify([execInfo.command, execInfo.prefixArgs]);
    const now = Date.now();
    if (
      !options?.forceRefresh
      && this.catalogCache
      && this.catalogCache.key === cacheKey
      && now - this.catalogCache.fetchedAt < CODEX_MODEL_CATALOG_TTL_MS
    ) {
      return this.catalogCache.value;
    }

    if (!options?.forceRefresh && this.catalogInFlight?.key === cacheKey) {
      return this.catalogInFlight.promise;
    }

    const runDiscovery = (async (): Promise<HarnessModelCatalog> => {
      try {
        const items = await this.probeLiveModels(execInfo);
        const models = parseCodexModelList(items);
        if (models.length > 0) {
          const def = models.find((m) => m.isDefault);
          const catalog: HarnessModelCatalog = {
            harness: this.id,
            models,
            ...(def ? { defaultModelId: def.id } : {}),
            ...(def?.defaultReasoningEffort ? { defaultReasoningEffort: def.defaultReasoningEffort } : {}),
            source: 'live',
          };
          this.catalogCache = { key: cacheKey, fetchedAt: Date.now(), value: catalog };
          return catalog;
        }
        return {
          harness: this.id,
          models: [...FALLBACK_CODEX_MODELS],
          source: 'fallback',
          warning: 'codex app-server model/list 未返回可用模型，已回退内置模型列表。',
        };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        this.options.log?.warn(`[codex] 实时读取模型列表失败，已回退默认列表：${msg}`);
        return {
          harness: this.id,
          models: [...FALLBACK_CODEX_MODELS],
          source: 'fallback',
          warning: `实时获取 Codex 模型失败：${msg}`,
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

  private async probeLiveModels(execInfo: {
    command: string;
    prefixArgs: string[];
  }): Promise<unknown[]> {
    const args = [
      ...execInfo.prefixArgs,
      'app-server',
      '--stdio',
      '-c',
      'features.multi_agent=false',
      '-c',
      'features.multi_agent_v2=false',
    ];
    const { child } = spawnCli(execInfo.command, args, {
      cwd: process.cwd(),
      env: process.env,
    });

    if (!child.stdin || !child.stdout) {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore kill errors
      }
      throw new Error('codex app-server 未提供标准输入输出流。');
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
              `codex app-server 在返回 model/list 前退出 (code=${code ?? 'null'}, signal=${signal ?? 'null'})${tail ? `\n${tail}` : ''}`,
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
          this.options.log?.warn(`[codex] 探测模型时忽略非法 JSON 行: ${err.message} (${line.slice(0, 120)})`);
        },
      );
      await Promise.race([
        rpc.request(
          'initialize',
          {
            clientInfo: { name: 'dsh-nexus', title: 'DSH Nexus Mesh', version: '0.1.0' },
            capabilities: { experimentalApi: true },
          },
          8000,
        ),
        earlyExit,
      ]);
      rpc.notify('initialized', {});

      const allItems: unknown[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 5; page += 1) {
        const res = await Promise.race([
          rpc.request(
            'model/list',
            { limit: 100, ...(cursor ? { cursor } : {}) },
            8000,
          ),
          earlyExit,
        ]);
        const batch = Array.isArray(res.data)
          ? res.data
          : Array.isArray(res.models)
            ? res.models
            : [];
        allItems.push(...batch);
        const next = typeof res.nextCursor === 'string' && res.nextCursor.trim()
          ? res.nextCursor.trim()
          : undefined;
        if (!next || batch.length === 0) break;
        cursor = next;
      }

      return allItems;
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
    const session = new CodexHarnessSession(this.resolveExecutable(), spec, sink, this.options);
    await session.open(spec.nativeHandle ? { mode: 'resume', threadId: spec.nativeHandle } : { mode: 'start' });
    return session;
  }

  async forkSession(
    sourceHandle: string,
    spec: HarnessLaunchSpec,
    sink: NormalizedEventSink,
  ): Promise<HarnessSession> {
    const session = new CodexHarnessSession(this.resolveExecutable(), spec, sink, this.options);
    await session.open({ mode: 'fork', sourceThreadId: sourceHandle });
    return session;
  }
}

class CodexHarnessSession implements HarnessSession {
  private child?: ChildProcess;
  private rpc?: LineRpcChannel;
  private threadId: string | null = null;
  private activeTurnId: string | null = null;
  private turnSettledForCurrentPrompt = false;
  private closing = false;
  private readonly stderrTail = new TailRingBuffer(40);
  private turnWaiter?: { resolve: () => void; reject: (err: Error) => void };

  constructor(
    private readonly execInfo: { command: string; prefixArgs: string[]; isOverride?: boolean },
    private readonly spec: HarnessLaunchSpec,
    private readonly sink: NormalizedEventSink,
    private readonly options: CodexAdapterOptions,
  ) {}

  get peerId(): string {
    return this.spec.peerId;
  }

  get nativeHandle(): string | null {
    return this.threadId;
  }

  async open(
    mode: { mode: 'start' } | { mode: 'resume'; threadId: string } | { mode: 'fork'; sourceThreadId: string },
  ): Promise<void> {
    // 不在命令行参数明文携带 bearer token，全部通过 stdin JSON-RPC mcpServers 注入。
    const args = [
      ...this.execInfo.prefixArgs,
      'app-server',
      '--stdio',
      '-c',
      'features.multi_agent=false',
      '-c',
      'features.multi_agent_v2=false',
    ];

    const { child } = spawnCli(this.execInfo.command, args, {
      cwd: this.spec.cwd,
      env: process.env,
    });
    this.child = child;

    try {
      if (typeof child.pid === 'number') {
        await this.options.processLedger.recordSpawn({
          pid: child.pid,
          peerId: this.spec.peerId,
          nexusId: this.spec.nexusId,
          harness: 'codex',
          command: `${this.execInfo.command} ${args.slice(0, 3).join(' ')}`,
          startedAtMs: Date.now(),
        });
      }

      if (!child.stdin || !child.stdout) {
        throw new Error('codex app-server 未提供标准输入输出流。');
      }

      child.stderr?.on('data', (chunk) => this.stderrTail.pushChunk(chunk));
      child.on('exit', (code, signal) => {
        if (typeof child.pid === 'number') {
          void this.options.processLedger.removePid(child.pid).catch((err) => {
            this.options.log?.error('清理 Codex PID 账本失败', err);
          });
        }
        if (!this.closing) {
          const tail = this.stderrTail.summary();
          const errMsg = `Codex 进程意外退出 (code=${code ?? 'null'}, signal=${signal ?? 'null'})${tail ? `\n${tail}` : ''}`;
          if (this.activeTurnId || this.turnWaiter) {
            this.activeTurnId = null;
            this.turnSettledForCurrentPrompt = true;
            this.sink.emit({ type: 'turn-completed', status: 'error', errorMessage: errMsg });
          }
          const waiter = this.turnWaiter;
          this.turnWaiter = undefined;
          waiter?.reject(new Error(errMsg));
        }
      });

      this.rpc = new LineRpcChannel(
        child.stdout,
        child.stdin,
        (msg) => this.handleMessage(msg),
        (err, line) => {
          this.options.log?.warn(`[codex] 忽略非法 JSON 行: ${err.message} (${line.slice(0, 120)})`);
        },
      );

      await this.rpc.request('initialize', {
        clientInfo: { name: 'dsh-nexus', title: 'DSH Nexus Mesh', version: '0.1.0' },
        capabilities: { experimentalApi: true },
      });
      this.rpc.notify('initialized', {});

      const codexConfigOverrides: Record<string, unknown> = {
        mcp_servers: {
          dsh_nexus: {
            url: this.spec.mcpEndpoint.url,
            http_headers: {
              Authorization: `Bearer ${this.spec.mcpEndpoint.callerToken}`,
            },
            enabled: true,
          },
        },
        ...(this.spec.reasoningEffort ? { model_reasoning_effort: this.spec.reasoningEffort } : {}),
      };

      let response: Record<string, unknown>;
      if (mode.mode === 'fork') {
        response = await this.rpc.request('thread/fork', {
          threadId: mode.sourceThreadId,
          cwd: this.spec.cwd,
          approvalPolicy: 'on-request',
          sandbox: this.spec.sandboxMode ?? 'workspace-write',
          ...(this.spec.model ? { model: this.spec.model } : {}),
          config: codexConfigOverrides,
        });
      } else if (mode.mode === 'resume') {
        response = await this.rpc.request('thread/resume', {
          threadId: mode.threadId,
          cwd: this.spec.cwd,
          approvalPolicy: 'on-request',
          sandbox: this.spec.sandboxMode ?? 'workspace-write',
          ...(this.spec.model ? { model: this.spec.model } : {}),
          config: codexConfigOverrides,
        });
      } else {
        response = await this.rpc.request('thread/start', {
          ephemeral: false,
          threadSource: 'user',
          cwd: this.spec.cwd,
          approvalPolicy: 'on-request',
          sandbox: this.spec.sandboxMode ?? 'workspace-write',
          ...(this.spec.model ? { model: this.spec.model } : {}),
          ...(this.spec.systemInstructions ? { developerInstructions: this.spec.systemInstructions } : {}),
          config: codexConfigOverrides,
        });
      }

      const thread = asRecord(response.thread);
      const id = typeof thread.id === 'string' ? thread.id : undefined;
      if (!id) {
        throw new Error('codex app-server 未返回 thread.id。');
      }
      this.threadId = id;
      this.sink.emit({ type: 'native-handle', nativeHandle: id });
      if (typeof response.model === 'string') {
        this.sink.emit({ type: 'model-resolved', model: response.model, provider: 'codex' });
      }

      await this.rpc
        .request('thread/name/set', { threadId: id, name: `[Nexus] ${this.spec.alias}` })
        .catch((err) => {
          this.options.log?.warn(`[codex] 设置 thread 名称失败：${String(err)}`);
        });
    } catch (error) {
      await this.dispose();
      throw error;
    }
  }

  async sendPrompt(input: NormalizedPrompt, signal: AbortSignal): Promise<void> {
    if (!this.rpc || !this.threadId || this.closing) {
      throw new Error('Codex 会话尚未就绪或已关闭。');
    }
    if (signal.aborted) {
      throw new Error('发送前请求已被取消。');
    }

    const onAbort = () => {
      void this.cancelTurn().catch((err) => this.options.log?.warn(`[codex] abort 触发取消失败: ${String(err)}`));
    };
    signal.addEventListener('abort', onAbort, { once: true });

    try {
      this.turnSettledForCurrentPrompt = false;
      const turnDone = new Promise<void>((resolveWait, rejectWait) => {
        this.turnWaiter = { resolve: resolveWait, reject: rejectWait };
      });
      const res = await this.rpc.request('turn/start', {
        threadId: this.threadId,
        input: [{ type: 'text', text: input.text }],
        ...(this.spec.reasoningEffort ? { effort: this.spec.reasoningEffort } : {}),
      });
      const turn = asRecord(res.turn);
      // 通知可能早于 RPC 响应到达；若本轮已结束，禁止重新将 activeTurnId 标为运行中。
      if (!this.turnSettledForCurrentPrompt && typeof turn.id === 'string' && !this.activeTurnId) {
        this.activeTurnId = turn.id;
      }
      await turnDone;
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  async steerTurn(input: NormalizedPrompt): Promise<'accepted' | 'unavailable'> {
    if (!this.rpc || !this.threadId || !this.activeTurnId || this.closing) {
      return 'unavailable';
    }
    try {
      await this.rpc.request('turn/steer', {
        threadId: this.threadId,
        expectedTurnId: this.activeTurnId,
        input: [{ type: 'text', text: input.text }],
      });
      return 'accepted';
    } catch (error) {
      this.options.log?.warn(`[codex] turn/steer 失败，回退排队：${String(error)}`);
      return 'unavailable';
    }
  }

  async cancelTurn(): Promise<void> {
    if (!this.rpc || !this.threadId || !this.activeTurnId) return;
    await this.rpc
      .request('turn/interrupt', { threadId: this.threadId, turnId: this.activeTurnId })
      .catch((err) => {
        this.options.log?.warn(`[codex] turn/interrupt 失败：${String(err)}`);
      });
  }

  async dispose(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    const waiter = this.turnWaiter;
    this.turnWaiter = undefined;
    waiter?.reject(new Error('Codex 会话已关闭。'));
    this.rpc?.close();
    const child = this.child;
    if (child && !child.killed) {
      try {
        child.stdin?.end();
      } catch (err) {
        this.options.log?.warn(`[codex] 关闭 stdin 失败: ${String(err)}`);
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
        this.options.log?.error('dispose 时移除 Codex PID 失败', err);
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

    if (typeof params.threadId === 'string' && this.threadId && params.threadId !== this.threadId) {
      return;
    }

    switch (msg.method) {
      case 'turn/started': {
        const turn = asRecord(params.turn);
        this.activeTurnId = typeof turn.id === 'string' ? turn.id : this.activeTurnId;
        this.sink.emit({ type: 'turn-started', turnId: this.activeTurnId ?? undefined });
        return;
      }

      case 'item/agentMessage/delta': {
        const delta = typeof params.delta === 'string' ? params.delta : '';
        if (delta) this.sink.emit({ type: 'text-delta', text: delta });
        return;
      }

      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta': {
        const delta = typeof params.delta === 'string' ? params.delta : '';
        if (delta) this.sink.emit({ type: 'reasoning-delta', text: delta });
        return;
      }

      case 'item/started': {
        const item = asRecord(params.item);
        const itemId = typeof item.id === 'string' ? item.id : undefined;
        const itemType = typeof item.type === 'string' ? item.type : '';
        if (!itemId) return;

        if (itemType === 'commandExecution') {
          const cmd = typeof item.command === 'string' ? item.command : '';
          this.sink.emit({
            type: 'tool-call',
            callId: itemId,
            name: 'codex_shell',
            argumentsJson: JSON.stringify({ command: cmd }),
          });
        } else if (itemType === 'mcpToolCall') {
          const toolName = typeof item.tool === 'string' ? item.tool : 'mcp_tool';
          this.sink.emit({
            type: 'tool-call',
            callId: itemId,
            name: toolName,
            argumentsJson: JSON.stringify(item.arguments ?? {}),
          });
        } else if (itemType === 'fileChange') {
          this.sink.emit({
            type: 'tool-call',
            callId: itemId,
            name: 'codex_file_change',
            argumentsJson: JSON.stringify({ changes: item.changes ?? [] }),
          });
        }
        return;
      }

      case 'item/completed': {
        const item = asRecord(params.item);
        const itemId = typeof item.id === 'string' ? item.id : '';
        const itemType = typeof item.type === 'string' ? item.type : '';

        if (itemType === 'subAgentActivity' || itemType === 'collabToolCall' || itemType === 'collab') {
          void this.sink.reportSubagentViolation?.(itemType);
          return;
        }

        if (itemType === 'commandExecution') {
          const output = typeof item.aggregatedOutput === 'string' ? item.aggregatedOutput : '';
          const exitCode = typeof item.exitCode === 'number' ? item.exitCode : 0;
          this.sink.emit({
            type: 'tool-result',
            callId: itemId,
            contentText: output || `exitCode=${exitCode}`,
            isError: exitCode !== 0 || item.status === 'failed',
            meta: { exitCode },
          });
        } else if (itemType === 'mcpToolCall') {
          const resultObj = asRecord(item.result);
          const contentArr = Array.isArray(resultObj.content) ? resultObj.content : [];
          const text = contentArr
            .map((c) => (c && typeof c === 'object' && typeof (c as Record<string, unknown>).text === 'string'
              ? (c as Record<string, unknown>).text
              : ''))
            .filter(Boolean)
            .join('\n');
          this.sink.emit({
            type: 'tool-result',
            callId: itemId,
            contentText: text || JSON.stringify(item.result ?? item.error ?? {}),
            isError: Boolean(item.error) || item.status === 'failed',
          });
        } else if (itemType === 'fileChange') {
          const changes = Array.isArray(item.changes) ? item.changes : [];
          const paths = changes
            .map((c) => (c && typeof c === 'object' ? (c as Record<string, unknown>).path : undefined))
            .filter((p): p is string => typeof p === 'string');
          if (paths.length > 0) {
            this.sink.emit({ type: 'file-changed', paths });
          }
          this.sink.emit({
            type: 'tool-result',
            callId: itemId,
            contentText: paths.length > 0 ? `已更新文件：\n${paths.join('\n')}` : '文件变更完成',
            isError: item.status === 'failed',
            meta: { paths },
          });
        }
        return;
      }

      case 'thread/tokenUsage/updated': {
        const last = asRecord(asRecord(params.tokenUsage).last);
        const input = typeof last.inputTokens === 'number' ? last.inputTokens : undefined;
        const cached = typeof last.cachedInputTokens === 'number' ? last.cachedInputTokens : undefined;
        const output = typeof last.outputTokens === 'number' ? last.outputTokens : undefined;
        const reasoning = typeof last.reasoningOutputTokens === 'number' ? last.reasoningOutputTokens : undefined;
        this.sink.emit({
          type: 'usage',
          usage: {
            inputTokens: input,
            outputTokens: output,
            cacheReadTokens: cached,
            reasoningTokens: reasoning,
            inputIncludesCacheRead: true,
          },
        });
        return;
      }

      case 'turn/completed': {
        const turn = asRecord(params.turn);
        const statusRaw = typeof turn.status === 'string' ? turn.status : 'completed';
        const status = statusRaw === 'completed' ? 'completed' : statusRaw === 'interrupted' ? 'aborted' : 'error';
        this.activeTurnId = null;
        this.turnSettledForCurrentPrompt = true;
        const errMsg = typeof asRecord(turn.error).message === 'string' ? (asRecord(turn.error).message as string) : undefined;
        this.sink.emit({
          type: 'turn-completed',
          status,
          errorMessage: errMsg,
        });
        const waiter = this.turnWaiter;
        this.turnWaiter = undefined;
        waiter?.resolve();
        return;
      }

      case 'error': {
        const errMsg = typeof asRecord(params.error).message === 'string'
          ? (asRecord(params.error).message as string)
          : 'Codex 报告未知错误';
        this.sink.emit({ type: 'notice', summary: 'Codex 错误通知', text: errMsg });
        return;
      }
    }
  }

  private async handleServerRequest(
    id: string | number,
    method: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    try {
      if (method === 'item/commandExecution/requestApproval') {
        if (this.sink.shouldAutoApprove?.()) {
          this.rpc?.replyResult(id, { decision: 'accept' });
          return;
        }
        const cmd = typeof params.command === 'string' ? params.command : '执行终端命令';
        const itemId = typeof params.itemId === 'string' ? params.itemId : undefined;
        const outcome = await this.sink.requestApproval({
          toolName: 'codex_shell',
          callId: itemId,
          reason: cmd,
        });
        this.rpc?.replyResult(id, { decision: outcome === 'allowed-once' ? 'accept' : 'decline' });
        return;
      }

      if (method === 'item/fileChange/requestApproval') {
        if (this.sink.shouldAutoApprove?.()) {
          this.rpc?.replyResult(id, { decision: 'accept' });
          return;
        }
        const itemId = typeof params.itemId === 'string' ? params.itemId : undefined;
        const reason = typeof params.reason === 'string' ? params.reason : '修改工作区文件';
        const outcome = await this.sink.requestApproval({
          toolName: 'codex_file_change',
          callId: itemId,
          reason,
        });
        this.rpc?.replyResult(id, { decision: outcome === 'allowed-once' ? 'accept' : 'decline' });
        return;
      }

      if (method === 'item/permissions/requestApproval') {
        if (this.sink.shouldAutoApprove?.()) {
          this.rpc?.replyResult(id, {
            permissions: params.permissions ?? {},
            scope: 'turn',
          });
          return;
        }
        const outcome = await this.sink.requestApproval({
          toolName: 'codex_permissions',
          reason: typeof params.reason === 'string' ? params.reason : '申请扩展权限',
        });
        this.rpc?.replyResult(id, {
          permissions: outcome === 'allowed-once' ? (params.permissions ?? {}) : {},
          scope: 'turn',
        });
        return;
      }

      if (method === 'mcpServer/elicitation/request') {
        const serverName = typeof params.serverName === 'string' ? params.serverName : '';
        if (serverName === 'dsh_nexus' || serverName === 'dsh-nexus') {
          this.rpc?.replyResult(id, { action: 'accept' });
          return;
        }
        if (this.sink.shouldAutoApprove?.()) {
          this.rpc?.replyResult(id, { action: 'accept' });
          return;
        }
        const outcome = await this.sink.requestApproval({
          toolName: `mcp:${serverName || 'external'}`,
          reason: typeof params.message === 'string' ? params.message : 'MCP 工具调用授权',
        });
        this.rpc?.replyResult(id, { action: outcome === 'allowed-once' ? 'accept' : 'decline' });
        return;
      }

      if (method === 'item/tool/requestUserInput' && this.sink.requestUserQuestion) {
        const questionsRaw = Array.isArray(params.questions) ? params.questions : [];
        const mapped = questionsRaw.map((q, idx) => {
          const rec = asRecord(q);
          const opts = Array.isArray(rec.options) ? rec.options : [];
          return {
            id: typeof rec.id === 'string' ? rec.id : `q-${idx}`,
            header: typeof rec.header === 'string' ? rec.header : undefined,
            question: typeof rec.question === 'string' ? rec.question : '请回答',
            options: opts.map((o, oIdx) => {
              const oRec = asRecord(o);
              return {
                id: typeof oRec.label === 'string' ? oRec.label : `opt-${oIdx}`,
                label: typeof oRec.label === 'string' ? oRec.label : String(o),
                description: typeof oRec.description === 'string' ? oRec.description : undefined,
              };
            }),
          };
        });
        const answers = await this.sink.requestUserQuestion(mapped);
        this.rpc?.replyResult(id, { answers });
        return;
      }

      this.rpc?.replyError(id, -32601, `不支持的反向请求：${method}`);
    } catch (error) {
      this.options.log?.error(`[codex] 处理反向请求 ${method} 失败`, error);
      this.rpc?.replyError(id, -32000, error instanceof Error ? error.message : String(error));
    }
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function pickStr(...values: unknown[]): string | undefined {
  for (const val of values) {
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
  }
  return undefined;
}

export function parseCodexModelList(items: readonly unknown[]): HarnessModelInfo[] {
  const seen = new Set<string>();
  const models: HarnessModelInfo[] = [];

  for (const raw of items) {
    const rec = asRecord(raw);
    if (rec.hidden === true) continue;
    const id = pickStr(rec.id, rec.model);
    if (!id || seen.has(id)) continue;
    seen.add(id);

    const name = pickStr(rec.displayName, rec.name, id) ?? id;
    const description = pickStr(rec.description);
    const isDefault = Boolean(rec.isDefault);
    const defaultReasoningEffort = pickStr(rec.defaultReasoningEffort);

    const effortsRaw = Array.isArray(rec.supportedReasoningEfforts)
      ? rec.supportedReasoningEfforts
      : Array.isArray(rec.reasoningEfforts)
        ? rec.reasoningEfforts
        : [];
    const seenEfforts = new Set<string>();
    const reasoningEffortOptions: ReasoningEffortOption[] = [];
    for (const effortEntry of effortsRaw) {
      if (typeof effortEntry === 'string' && effortEntry.trim()) {
        const eid = effortEntry.trim();
        if (!seenEfforts.has(eid)) {
          seenEfforts.add(eid);
          reasoningEffortOptions.push({ id: eid });
        }
        continue;
      }
      const eRec = asRecord(effortEntry);
      const eid = pickStr(eRec.reasoningEffort, eRec.effort, eRec.id);
      if (!eid || seenEfforts.has(eid)) continue;
      seenEfforts.add(eid);
      const ename = pickStr(eRec.displayName, eRec.name);
      const edesc = pickStr(eRec.description);
      reasoningEffortOptions.push({
        id: eid,
        ...(ename ? { name: ename } : {}),
        ...(edesc ? { description: edesc } : {}),
      });
    }

    models.push({
      id,
      name,
      ...(description ? { description } : {}),
      ...(isDefault ? { isDefault: true } : {}),
      ...(reasoningEffortOptions.length > 0
        ? {
            reasoningEfforts: reasoningEffortOptions.map((o) => o.id),
            reasoningEffortOptions,
          }
        : {}),
      ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
    });
  }

  return models;
}
