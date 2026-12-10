import { tmpdir } from 'node:os';
import { BridgeToolServer } from '../bridge/mcp-tool-bridge.js';
import { execCliFile, spawnCli } from '../cli/cli-spawn.js';
import { LineRpcChannel, TailRingBuffer, type JsonRpcMessage } from '../cli/line-rpc.js';
import type { DiscoveredCliModel, DiscoveredReasoningEffort } from '../shared/types.js';
import { classifyCliFailureCode, type GenerateOptions } from './dsh-llm-types.js';
import { asRecord, extractFirstLine, pickPositiveInt, pickStr, terminateChildProcess, type CliProbeResult, type DriverTurnContext } from './driver-types.js';
import { createStopSequenceFilter, serializeGenerateOptions } from './prompt-serializer.js';
import type { StreamChunkChannel } from './stream-emitter.js';

export const FALLBACK_CODEX_MODELS: readonly DiscoveredCliModel[] = [
  {
    id: 'gpt-5.4',
    name: 'GPT-5.4',
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
    reasoningEffortOptions: [
      { id: 'low', name: 'Low' },
      { id: 'medium', name: 'Medium' },
      { id: 'high', name: 'High' },
      { id: 'xhigh', name: 'XHigh' },
    ],
    defaultReasoningEffort: 'medium',
  },
  {
    id: 'gpt-5.3-codex',
    name: 'GPT-5.3 Codex',
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
    reasoningEffortOptions: [
      { id: 'low', name: 'Low' },
      { id: 'medium', name: 'Medium' },
      { id: 'high', name: 'High' },
      { id: 'xhigh', name: 'XHigh' },
    ],
    defaultReasoningEffort: 'medium',
  },
  {
    id: 'gpt-5-codex',
    name: 'GPT-5 Codex',
    reasoningEfforts: ['low', 'medium', 'high'],
    reasoningEffortOptions: [
      { id: 'low', name: 'Low' },
      { id: 'medium', name: 'Medium' },
      { id: 'high', name: 'High' },
    ],
    defaultReasoningEffort: 'medium',
  },
];

export function resolveCodexCommand(binPath?: string): string {
  const clean = binPath?.trim();
  return clean || 'codex';
}

export async function probeCodexCli(binPath?: string): Promise<CliProbeResult> {
  const command = resolveCodexCommand(binPath);
  let version: string | undefined;
  let executable = command;
  try {
    const res = await execCliFile(command, ['--version'], { env: process.env, timeout: 8_000 });
    version = extractFirstLine(res.stdout, res.stderr);
    executable = res.displayPath;
  } catch (err) {
    return {
      installed: false,
      executable,
      error: err instanceof Error ? err.message : String(err),
      models: [],
    };
  }

  try {
    const items = await probeLiveCodexModels(command);
    const models = parseCodexModelList(items);
    if (models.length > 0) {
      return {
        installed: true,
        ...(version ? { version } : {}),
        executable,
        models,
      };
    }
    return {
      installed: true,
      ...(version ? { version } : {}),
      executable,
      error: 'codex app-server model/list 未返回模型，已使用默认列表。',
      models: [...FALLBACK_CODEX_MODELS],
    };
  } catch (err) {
    return {
      installed: true,
      ...(version ? { version } : {}),
      executable,
      error: `实时探测 Codex 模型列表失败，已回退默认列表：${err instanceof Error ? err.message : String(err)}`,
      models: [...FALLBACK_CODEX_MODELS],
    };
  }
}

async function probeLiveCodexModels(command: string): Promise<unknown[]> {
  const args = [
    'app-server',
    '--stdio',
    '-c',
    'features.multi_agent=false',
    '-c',
    'features.multi_agent_v2=false',
  ];
  const { child } = spawnCli(command, args, {
    cwd: tmpdir(),
    env: process.env,
  });

  if (!child.stdin || !child.stdout) {
    await terminateChildProcess(child);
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

    rpc = new LineRpcChannel(child.stdout, child.stdin, () => {}, () => {});

    await Promise.race([
      rpc.request(
        'initialize',
        {
          clientInfo: { name: 'dsh-nexus', title: 'DSH Nexus Providers', version: '0.1.1' },
          capabilities: { experimentalApi: true },
        },
        8_000,
      ),
      earlyExit,
    ]);
    rpc.notify('initialized', {});

    const allItems: unknown[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 5; page += 1) {
      const res = await Promise.race([
        rpc.request('model/list', { limit: 100, ...(cursor ? { cursor } : {}) }, 8_000),
        earlyExit,
      ]);
      const rec = asRecord(res);
      const batch = Array.isArray(rec.data)
        ? rec.data
        : Array.isArray(rec.models)
          ? rec.models
          : [];
      allItems.push(...batch);
      const next = typeof rec.nextCursor === 'string' && rec.nextCursor.trim() ? rec.nextCursor.trim() : undefined;
      if (!next || batch.length === 0) break;
      cursor = next;
    }

    return allItems;
  } finally {
    if (onError) child.removeListener('error', onError);
    if (onExit) child.removeListener('exit', onExit);
    rpc?.close();
    await terminateChildProcess(child);
  }
}

export async function runCodexStreamTurn(
  options: GenerateOptions,
  binPath: string | undefined,
  timeoutMs: number,
  emitter: StreamChunkChannel,
  _turnContext?: DriverTurnContext,
): Promise<void> {
  if (options.signal?.aborted) {
    emitter.finishAborted('Request aborted before starting Codex turn');
    return;
  }

  const serialized = serializeGenerateOptions(options);
  const bridge = serialized.hasTools ? new BridgeToolServer(options.tools!) : undefined;
  const command = resolveCodexCommand(binPath);
  const stopFilter = createStopSequenceFilter(options.stop);

  let child: ReturnType<typeof spawnCli>['child'] | undefined;
  let rpc: LineRpcChannel | undefined;
  let activeThreadId: string | undefined;
  let activeTurnId: string | undefined;
  let closing = false;
  let timedOut = false;

  const stderrTail = new TailRingBuffer(40);
  let resolveTurnDone!: () => void;
  let rejectTurnDone!: (err: Error) => void;
  const turnDone = new Promise<void>((resolve, reject) => {
    resolveTurnDone = resolve;
    rejectTurnDone = reject;
  });
  turnDone.catch(() => {});

  const sendInterrupt = () => {
    if (!rpc || !activeThreadId || !activeTurnId) return;
    void rpc
      .request('turn/interrupt', { threadId: activeThreadId, turnId: activeTurnId }, 3_000)
      .catch(() => {});
  };

  const onAbort = () => {
    sendInterrupt();
    emitter.finishAborted('Request aborted by caller');
    rejectTurnDone(new Error('ABORTED'));
  };

  const timeoutTimer = setTimeout(() => {
    timedOut = true;
    sendInterrupt();
    emitter.finishError('TIMEOUT', `Codex request timed out after ${timeoutMs}ms`);
    rejectTurnDone(new Error('TIMEOUT'));
  }, timeoutMs);
  timeoutTimer.unref?.();

  options.signal?.addEventListener('abort', onAbort, { once: true });

  try {
    if (bridge) {
      await bridge.start();
      if (options.signal?.aborted) {
        emitter.finishAborted('Request aborted before spawning Codex CLI');
        return;
      }
    }

    const args = [
      'app-server',
      '--stdio',
      '-c',
      'features.multi_agent=false',
      '-c',
      'features.multi_agent_v2=false',
    ];
    child = spawnCli(command, args, { cwd: tmpdir(), env: process.env }).child;
    if (!child.stdin || !child.stdout) {
      throw new Error('codex app-server 未提供标准输入输出流。');
    }

    child.stdin.on('error', () => {});
    child.stderr?.on('data', (chunk) => stderrTail.pushChunk(chunk));
    child.on('error', (err) => {
      if (!closing && !emitter.hasEnded) {
        const tail = stderrTail.summary();
        const detail = `Codex CLI 启动失败: ${err.message}${tail ? `\n${tail}` : ''}`;
        const classified = classifyCliFailureCode(detail);
        emitter.finishError(classified.code, classified.message);
        rejectTurnDone(err);
      }
    });
    child.on('exit', (code, signal) => {
      if (!closing && !emitter.hasEnded) {
        const tail = stderrTail.summary();
        const detail = `Codex CLI 意外退出 (code=${code ?? 'null'}, signal=${signal ?? 'null'})${tail ? `\n${tail}` : ''}`;
        const classified = classifyCliFailureCode(detail);
        emitter.finishError(classified.code, classified.message);
        rejectTurnDone(new Error(detail));
      }
    });

    const handleServerRequest = (id: string | number, method: string, params: Record<string, unknown>) => {
      if (
        method === 'item/commandExecution/requestApproval'
        || method === 'item/fileChange/requestApproval'
      ) {
        rpc?.replyResult(id, { decision: 'decline' });
        return;
      }
      if (method === 'item/permissions/requestApproval') {
        rpc?.replyResult(id, { permissions: {}, scope: 'turn' });
        return;
      }
      if (method === 'mcpServer/elicitation/request') {
        const serverName = typeof params.serverName === 'string' ? params.serverName : '';
        rpc?.replyResult(id, {
          action: serverName === 'dsh_bridge' || serverName === 'dsh-bridge' ? 'accept' : 'decline',
        });
        return;
      }
      rpc?.replyError(id, -32601, `Unsupported server request: ${method}`);
    };

    const handleNotification = (msg: JsonRpcMessage) => {
      if (!msg.method) return;
      const params = asRecord(msg.params);

      if (msg.id !== undefined) {
        handleServerRequest(msg.id, msg.method, params);
        return;
      }

      if (typeof params.threadId === 'string' && activeThreadId && params.threadId !== activeThreadId) {
        return;
      }

      switch (msg.method) {
        case 'turn/started': {
          const turn = asRecord(params.turn);
          if (typeof turn.id === 'string') {
            activeTurnId = turn.id;
          }
          return;
        }
        case 'item/reasoning/summaryTextDelta':
        case 'item/reasoning/textDelta': {
          const delta = typeof params.delta === 'string' ? params.delta : '';
          if (delta) emitter.pushReasoningDelta(delta);
          return;
        }
        case 'item/agentMessage/delta': {
          const delta = typeof params.delta === 'string' ? params.delta : '';
          if (!delta) return;
          const filtered = stopFilter.push(delta);
          if (filtered.emit) emitter.pushTextDelta(filtered.emit);
          if (filtered.hitStop && !emitter.hasEnded) {
            sendInterrupt();
            emitter.finishStop();
            resolveTurnDone();
          }
          return;
        }
        case 'thread/tokenUsage/updated': {
          const last = asRecord(asRecord(params.tokenUsage).last);
          const rawInput = typeof last.inputTokens === 'number' ? last.inputTokens : 0;
          const cached = typeof last.cachedInputTokens === 'number' ? last.cachedInputTokens : undefined;
          const output = typeof last.outputTokens === 'number' ? last.outputTokens : 0;
          const reasoning = typeof last.reasoningOutputTokens === 'number' ? last.reasoningOutputTokens : undefined;
          const uncachedInput = cached !== undefined ? Math.max(0, rawInput - cached) : rawInput;
          emitter.setUsage({
            inputTokens: uncachedInput,
            outputTokens: output,
            ...(cached !== undefined ? { cacheReadTokens: cached } : {}),
            ...(reasoning !== undefined ? { reasoningTokens: reasoning } : {}),
          });
          return;
        }
        case 'turn/completed': {
          activeTurnId = undefined;
          if (emitter.hasEnded) {
            resolveTurnDone();
            return;
          }
          if (bridge?.hasCapturedCalls()) {
            emitter.emitToolCalls(bridge.getCapturedCalls());
            emitter.finishToolCalls();
            resolveTurnDone();
            return;
          }
          const turn = asRecord(params.turn);
          const status = typeof turn.status === 'string' ? turn.status : 'completed';
          if (status === 'interrupted' || options.signal?.aborted) {
            emitter.finishAborted('Codex turn interrupted');
            resolveTurnDone();
            return;
          }
          if (status !== 'completed') {
            const errMsg = typeof asRecord(turn.error).message === 'string'
              ? (asRecord(turn.error).message as string)
              : 'Codex turn failed';
            const classified = classifyCliFailureCode(errMsg);
            emitter.finishError(classified.code, classified.message);
            resolveTurnDone();
            return;
          }
          const flushed = stopFilter.flush();
          if (flushed) emitter.pushTextDelta(flushed);
          emitter.finishStop();
          resolveTurnDone();
          return;
        }
        case 'error': {
          const errRec = asRecord(params.error);
          const errMsg = typeof errRec.message === 'string' ? errRec.message : '';
          if (errMsg && !emitter.hasEnded) {
            const classified = classifyCliFailureCode(errMsg);
            if (classified.code !== 'TRANSPORT') {
              emitter.finishError(classified.code, classified.message);
              resolveTurnDone();
            }
          }
          return;
        }
      }
    };

    rpc = new LineRpcChannel(child.stdout, child.stdin, handleNotification, () => {});

    await rpc.request(
      'initialize',
      {
        clientInfo: { name: 'dsh-nexus', title: 'DSH Nexus Providers', version: '0.1.1' },
        capabilities: { experimentalApi: true },
      },
      15_000,
    );
    rpc.notify('initialized', {});

    const threadConfig: Record<string, unknown> = {
      ...(bridge
        ? {
            mcp_servers: {
              dsh_bridge: {
                url: bridge.url,
                http_headers: { Authorization: `Bearer ${bridge.token}` },
                enabled: true,
              },
            },
          }
        : {}),
      ...(options.reasoningEffort ? { model_reasoning_effort: options.reasoningEffort } : {}),
    };

    const threadRes = await rpc.request(
      'thread/start',
      {
        ephemeral: true,
        threadSource: 'user',
        cwd: tmpdir(),
        approvalPolicy: 'on-request',
        sandbox: 'read-only',
        model: options.model,
        ...(serialized.systemPrompt ? { developerInstructions: serialized.systemPrompt } : {}),
        config: threadConfig,
      },
      15_000,
    );
    const threadObj = asRecord(asRecord(threadRes).thread);
    const threadId = typeof threadObj.id === 'string' ? threadObj.id : undefined;
    if (!threadId) {
      throw new Error('codex app-server 未返回 thread.id。');
    }
    activeThreadId = threadId;

    const bridgeRace = bridge
      ? bridge.waitForCapturedCalls().then((calls) => {
          if (!emitter.hasEnded && calls.length > 0) {
            emitter.emitToolCalls(calls);
            emitter.finishToolCalls();
            sendInterrupt();
            resolveTurnDone();
          }
        })
      : Promise.resolve();
    bridgeRace.catch(() => {});

    const turnStartRes = await rpc.request(
      'turn/start',
      {
        threadId,
        input: [{ type: 'text', text: serialized.userPrompt }],
        ...(options.reasoningEffort ? { effort: options.reasoningEffort } : {}),
      },
      15_000,
    );
    const turnObj = asRecord(asRecord(turnStartRes).turn);
    if (!activeTurnId && typeof turnObj.id === 'string') {
      activeTurnId = turnObj.id;
    }

    await turnDone;
  } catch (err) {
    if (!emitter.hasEnded && !timedOut) {
      if (options.signal?.aborted) {
        emitter.finishAborted('Codex request aborted');
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        const tail = stderrTail.summary();
        const combined = tail && !msg.includes(tail) ? `${msg}\n${tail}` : msg;
        const classified = classifyCliFailureCode(combined);
        emitter.finishError(classified.code, classified.message);
      }
    }
  } finally {
    closing = true;
    clearTimeout(timeoutTimer);
    options.signal?.removeEventListener('abort', onAbort);
    rpc?.close();
    await terminateChildProcess(child);
    await bridge?.stop();
  }
}

export function parseCodexModelList(items: readonly unknown[]): DiscoveredCliModel[] {
  const seen = new Set<string>();
  const models: DiscoveredCliModel[] = [];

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
    const contextWindow = pickPositiveInt(rec.contextWindow, rec.maxContextTokens, rec.context_window);

    const effortsRaw = Array.isArray(rec.supportedReasoningEfforts)
      ? rec.supportedReasoningEfforts
      : Array.isArray(rec.reasoningEfforts)
        ? rec.reasoningEfforts
        : [];
    const seenEfforts = new Set<string>();
    const reasoningEffortOptions: DiscoveredReasoningEffort[] = [];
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
      ...(contextWindow !== undefined ? { contextWindow } : {}),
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
