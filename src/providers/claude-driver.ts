import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { createInterface, type Interface } from 'node:readline';
import { BridgeToolServer } from '../bridge/mcp-tool-bridge.js';
import { execCliFile, spawnCli } from '../cli/cli-spawn.js';
import { TailRingBuffer } from '../cli/line-rpc.js';
import type { DiscoveredCliModel } from '../shared/types.js';
import { classifyCliFailureCode, type GenerateOptions } from './dsh-llm-types.js';
import { asRecord, extractFirstLine, pickPositiveInt, pickStr, terminateChildProcess, type CliProbeResult, type DriverTurnContext } from './driver-types.js';
import { createStopSequenceFilter, serializeGenerateOptions } from './prompt-serializer.js';
import type { StreamChunkChannel } from './stream-emitter.js';

export const CLAUDE_BUILTIN_TOOLS_BLOCKLIST = [
  'Agent',
  'Task',
  'TeamCreate',
  'SendMessage',
  'Subagent',
  'TaskOutput',
  'TaskStop',
  'Workflow',
  'ListAgents',
  'SubagentHandback',
  'TaskCreate',
  'TaskGet',
  'TaskList',
  'TaskUpdate',
  'EnterWorktree',
  'ExitWorktree',
  'Bash',
  'Read',
  'Edit',
  'Write',
  'MultiEdit',
  'NotebookEdit',
  'Glob',
  'Grep',
  'WebFetch',
  'WebSearch',
  'TodoWrite',
  'AskUserQuestion',
] as const;

export const FALLBACK_CLAUDE_MODELS: readonly DiscoveredCliModel[] = [
  { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
  {
    id: 'claude-opus-4-6',
    name: 'Claude Opus 4.6',
    reasoningEfforts: ['low', 'medium', 'high', 'max'],
    reasoningEffortOptions: [
      { id: 'low', name: 'Low' },
      { id: 'medium', name: 'Medium' },
      { id: 'high', name: 'High' },
      { id: 'max', name: 'Max' },
    ],
  },
  { id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5' },
];

export function resolveClaudeCommand(binPath?: string): string {
  const clean = binPath?.trim();
  return clean || 'claude';
}

function buildClaudeEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (!env.CLAUDE_CODE_ENTRYPOINT) {
    env.CLAUDE_CODE_ENTRYPOINT = 'sdk-ts';
  }
  delete env.NODE_OPTIONS;
  return env;
}

export async function probeClaudeCli(binPath?: string): Promise<CliProbeResult> {
  const command = resolveClaudeCommand(binPath);
  let version: string | undefined;
  let executable = command;
  try {
    const res = await execCliFile(command, ['--version'], { env: buildClaudeEnv(), timeout: 8_000 });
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
    const payload = await probeLiveClaudeInitialize(command);
    const parsed = parseClaudeInitializeModels(payload);
    if (parsed.models.length > 0) {
      return {
        installed: true,
        ...(version ? { version } : {}),
        executable,
        models: parsed.models,
      };
    }
    return {
      installed: true,
      ...(version ? { version } : {}),
      executable,
      error: 'Claude Code CLI initialize 未返回可用模型，已使用默认列表。',
      models: [...FALLBACK_CLAUDE_MODELS],
    };
  } catch (err) {
    return {
      installed: true,
      ...(version ? { version } : {}),
      executable,
      error: `实时探测 Claude 模型列表失败，已回退默认列表：${err instanceof Error ? err.message : String(err)}`,
      models: [...FALLBACK_CLAUDE_MODELS],
    };
  }
}

async function probeLiveClaudeInitialize(command: string): Promise<Record<string, unknown>> {
  const { child } = spawnCli(
    command,
    ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'],
    { cwd: tmpdir(), env: buildClaudeEnv() },
  );

  if (!child.stdin || !child.stdout) {
    await terminateChildProcess(child);
    throw new Error('Claude Code CLI 未提供 stdio 管道。');
  }

  const stderrTail = new TailRingBuffer(20);
  child.stderr?.on('data', (chunk) => stderrTail.pushChunk(chunk));
  child.stdin.on('error', () => {});

  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  try {
    const requestId = `probe-init-${randomUUID().slice(0, 8)}`;
    const responsePromise = new Promise<Record<string, unknown>>((resolvePromise, rejectPromise) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        rl.removeListener('line', onLine);
        child.removeListener('error', onError);
        child.removeListener('exit', onExit);
      };
      const finishResolve = (val: Record<string, unknown>) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolvePromise(val);
      };
      const finishReject = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectPromise(err);
      };
      const timer = setTimeout(() => {
        finishReject(new Error('Claude Code CLI initialize 模型查询超时 (10s)。'));
      }, 10_000);
      timer.unref?.();

      const onError = (err: Error) => finishReject(err);
      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        const tail = stderrTail.summary();
        finishReject(
          new Error(
            `Claude Code CLI 在返回 initialize 前退出 (code=${code ?? 'null'}, signal=${signal ?? 'null'})${tail ? `\n${tail}` : ''}`,
          ),
        );
      };
      const onLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          return;
        }
        if (msg.type === 'control_response') {
          const resp = asRecord(msg.response);
          if (resp.request_id !== requestId) return;
          if (resp.subtype === 'error') {
            finishReject(new Error(typeof resp.error === 'string' ? resp.error : 'Claude initialize 失败'));
            return;
          }
          finishResolve(asRecord(resp.response));
        }
      };

      rl.on('line', onLine);
      child.once('error', onError);
      child.once('exit', onExit);
    });

    child.stdin.write(
      `${JSON.stringify({
        type: 'control_request',
        request_id: requestId,
        request: { subtype: 'initialize' },
      })}\n`,
      'utf8',
    );
    return await responsePromise;
  } finally {
    rl.close();
    await terminateChildProcess(child);
  }
}

export async function runClaudeStreamTurn(
  options: GenerateOptions,
  binPath: string | undefined,
  timeoutMs: number,
  emitter: StreamChunkChannel,
  _turnContext?: DriverTurnContext,
): Promise<void> {
  if (options.signal?.aborted) {
    emitter.finishAborted('Request aborted before starting Claude turn');
    return;
  }

  const serialized = serializeGenerateOptions(options);
  const bridge = serialized.hasTools ? new BridgeToolServer(options.tools!) : undefined;
  const command = resolveClaudeCommand(binPath);
  const stopFilter = createStopSequenceFilter(options.stop);

  let child: ReturnType<typeof spawnCli>['child'] | undefined;
  let rl: Interface | undefined;
  let closing = false;
  let timedOut = false;
  let streamedAnyText = false;

  const stderrTail = new TailRingBuffer(40);
  const pendingControls = new Map<
    string,
    { resolve: (val: Record<string, unknown>) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
  >();

  let resolveTurnDone!: () => void;
  let rejectTurnDone!: (err: Error) => void;
  const turnDone = new Promise<void>((resolve, reject) => {
    resolveTurnDone = resolve;
    rejectTurnDone = reject;
  });
  turnDone.catch(() => {});

  const writeJsonLine = (payload: unknown): void => {
    if (!child?.stdin || child.stdin.destroyed || child.stdin.writableEnded) return;
    child.stdin.write(`${JSON.stringify(payload)}\n`);
  };

  const sendControlRequest = (request: Record<string, unknown>, reqTimeoutMs: number): Promise<Record<string, unknown>> => {
    const requestId = randomUUID();
    return new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        pendingControls.delete(requestId);
        rejectReq(new Error(`Claude control_request (${String(request.subtype ?? 'unknown')}) timed out`));
      }, reqTimeoutMs);
      timer.unref?.();
      pendingControls.set(requestId, { resolve: resolveReq, reject: rejectReq, timer });
      writeJsonLine({
        type: 'control_request',
        request_id: requestId,
        request,
      });
    });
  };

  const sendBestEffortInterrupt = () => {
    void sendControlRequest({ subtype: 'interrupt' }, 2_000).catch(() => {});
  };

  const onAbort = () => {
    sendBestEffortInterrupt();
    emitter.finishAborted('Request aborted by caller');
    rejectTurnDone(new Error('ABORTED'));
  };

  const timeoutTimer = setTimeout(() => {
    timedOut = true;
    sendBestEffortInterrupt();
    emitter.finishError('TIMEOUT', `Claude request timed out after ${timeoutMs}ms`);
    rejectTurnDone(new Error('TIMEOUT'));
  }, timeoutMs);
  timeoutTimer.unref?.();

  options.signal?.addEventListener('abort', onAbort, { once: true });

  try {
    if (bridge) {
      await bridge.start();
      if (options.signal?.aborted) {
        emitter.finishAborted('Request aborted before spawning Claude CLI');
        return;
      }
    }

    const mcpConfig = JSON.stringify({
      mcpServers: bridge
        ? {
            dsh_bridge: {
              type: 'http',
              url: bridge.url,
              headers: { Authorization: `Bearer ${bridge.token}` },
              alwaysLoad: true,
            },
          }
        : {},
    });

    const args: string[] = [
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--input-format',
      'stream-json',
      '--include-partial-messages',
      '--permission-prompt-tool=stdio',
      '--tools',
      '',
      '--disallowedTools',
      CLAUDE_BUILTIN_TOOLS_BLOCKLIST.join(','),
      '--strict-mcp-config',
      '--mcp-config',
      mcpConfig,
      '--model',
      options.model,
    ];
    if (options.reasoningEffort) {
      args.push('--effort', options.reasoningEffort);
    }

    child = spawnCli(command, args, { cwd: tmpdir(), env: buildClaudeEnv() }).child;
    if (!child.stdin || !child.stdout) {
      throw new Error('Claude Code CLI 未提供 stdio 管道。');
    }

    child.stdin.on('error', () => {});
    child.stderr?.on('data', (chunk) => stderrTail.pushChunk(chunk));

    const failPendingControls = (err: Error) => {
      for (const [reqId, pending] of pendingControls.entries()) {
        clearTimeout(pending.timer);
        pendingControls.delete(reqId);
        pending.reject(err);
      }
    };

    child.on('error', (err) => {
      if (!closing) {
        const tail = stderrTail.summary();
        const detail = `Claude Code CLI 启动失败: ${err.message}${tail ? `\n${tail}` : ''}`;
        failPendingControls(new Error(detail));
        if (!emitter.hasEnded) {
          const classified = classifyCliFailureCode(detail);
          emitter.finishError(classified.code, classified.message);
          rejectTurnDone(err);
        }
      }
    });

    child.on('exit', (code, signal) => {
      if (!closing) {
        const tail = stderrTail.summary();
        const detail = `Claude Code CLI 意外退出 (code=${code ?? 'null'}, signal=${signal ?? 'null'})${tail ? `\n${tail}` : ''}`;
        failPendingControls(new Error(detail));
        if (!emitter.hasEnded) {
          const classified = classifyCliFailureCode(detail);
          emitter.finishError(classified.code, classified.message);
          rejectTurnDone(new Error(detail));
        }
      }
    });

    const handleIncomingControlRequest = (msg: Record<string, unknown>) => {
      const requestId = typeof msg.request_id === 'string' ? msg.request_id : '';
      const req = asRecord(msg.request);
      if (!requestId) return;

      if (req.subtype === 'can_use_tool') {
        const toolName = typeof req.tool_name === 'string' ? req.tool_name : '';
        const toolInput = asRecord(req.input);
        const toolUseId = typeof req.tool_use_id === 'string' ? req.tool_use_id : undefined;

        const isBridged = Boolean(bridge?.resolveOriginalToolName(toolName));
        const decision = isBridged
          ? { behavior: 'allow', updatedInput: toolInput, ...(toolUseId ? { toolUseID: toolUseId } : {}) }
          : {
              behavior: 'deny',
              message: 'Built-in CLI tools are disabled in DSH provider mode; use dsh_bridge tools only.',
            };
        writeJsonLine({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: requestId,
            response: decision,
          },
        });
        return;
      }

      writeJsonLine({
        type: 'control_response',
        response: {
          subtype: 'error',
          request_id: requestId,
          error: `Unsupported control_request subtype: ${String(req.subtype ?? 'unknown')}`,
        },
      });
    };

    const handleStdoutLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        return;
      }

      if (msg.type === 'control_response') {
        const resp = asRecord(msg.response);
        const reqId = typeof resp.request_id === 'string' ? resp.request_id : '';
        const pending = pendingControls.get(reqId);
        if (!pending) return;
        clearTimeout(pending.timer);
        pendingControls.delete(reqId);
        if (resp.subtype === 'success') {
          pending.resolve(asRecord(resp.response));
        } else {
          pending.reject(
            new Error(typeof resp.error === 'string' ? resp.error : 'Claude CLI control_request 返回失败。'),
          );
        }
        return;
      }

      if (msg.type === 'control_request') {
        handleIncomingControlRequest(msg);
        return;
      }

      if (emitter.hasEnded) return;

      if (msg.type === 'stream_event') {
        const ev = asRecord(msg.event);
        if (ev.type === 'content_block_delta') {
          const delta = asRecord(ev.delta);
          if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
            emitter.pushReasoningDelta(delta.thinking);
          } else if (delta.type === 'text_delta' && typeof delta.text === 'string') {
            streamedAnyText = true;
            const filtered = stopFilter.push(delta.text);
            if (filtered.emit) emitter.pushTextDelta(filtered.emit);
            if (filtered.hitStop) {
              sendBestEffortInterrupt();
              emitter.finishStop();
              resolveTurnDone();
            }
          }
        }
        return;
      }

      if (msg.type === 'assistant' && bridge) {
        const message = asRecord(msg.message);
        const content = Array.isArray(message.content) ? message.content : [];
        const rawToolUses: Array<{ id?: string; name: string; arguments: unknown }> = [];
        for (const block of content) {
          const rec = asRecord(block);
          if (rec.type === 'tool_use' && typeof rec.name === 'string') {
            rawToolUses.push({
              id: typeof rec.id === 'string' ? rec.id : undefined,
              name: rec.name,
              arguments: rec.input ?? {},
            });
          }
        }
        if (rawToolUses.length > 0 && !bridge.hasCapturedCalls()) {
          const captured = bridge.recordExternalCapture(rawToolUses);
          if (captured.length > 0) {
            emitter.emitToolCalls(captured);
            emitter.finishToolCalls();
            sendBestEffortInterrupt();
            resolveTurnDone();
            return;
          }
        }
        return;
      }

      if (msg.type === 'result') {
        const usage = asRecord(msg.usage);
        const inputTokens = typeof usage.input_tokens === 'number' ? usage.input_tokens : 0;
        const outputTokens = typeof usage.output_tokens === 'number' ? usage.output_tokens : 0;
        const cacheRead = typeof usage.cache_read_input_tokens === 'number' ? usage.cache_read_input_tokens : undefined;
        const cacheWrite =
          typeof usage.cache_creation_input_tokens === 'number' ? usage.cache_creation_input_tokens : undefined;
        if (
          typeof usage.input_tokens === 'number'
          || typeof usage.output_tokens === 'number'
        ) {
          emitter.setUsage({
            inputTokens,
            outputTokens,
            ...(cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {}),
            ...(cacheWrite !== undefined ? { cacheWriteTokens: cacheWrite } : {}),
          });
        }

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

        const terminalReason = typeof msg.terminal_reason === 'string' ? msg.terminal_reason : '';
        const isAborted =
          terminalReason === 'aborted_streaming'
          || terminalReason === 'aborted_tools'
          || Boolean(options.signal?.aborted);
        if (isAborted) {
          emitter.finishAborted('Claude turn aborted');
          resolveTurnDone();
          return;
        }

        const isError = msg.subtype !== 'success' || Boolean(msg.is_error);
        if (isError) {
          const errors = Array.isArray(msg.errors) ? msg.errors.map(String).join('\n') : '';
          const detail = errors || (typeof msg.result === 'string' ? msg.result : 'Claude 执行失败');
          const classified = classifyCliFailureCode(detail);
          emitter.finishError(classified.code, classified.message);
          resolveTurnDone();
          return;
        }

        if (!streamedAnyText && typeof msg.result === 'string' && msg.result) {
          const filtered = stopFilter.push(msg.result);
          if (filtered.emit) emitter.pushTextDelta(filtered.emit);
        }
        const flushed = stopFilter.flush();
        if (flushed) emitter.pushTextDelta(flushed);
        emitter.finishStop();
        resolveTurnDone();
      }
    };

    rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on('line', handleStdoutLine);

    await sendControlRequest(
      {
        subtype: 'initialize',
        ...(serialized.systemPrompt ? { appendSystemPrompt: serialized.systemPrompt } : {}),
      },
      15_000,
    );

    if (bridge) {
      const bridgeRace = bridge.waitForCapturedCalls().then((calls) => {
        if (!emitter.hasEnded && calls.length > 0) {
          emitter.emitToolCalls(calls);
          emitter.finishToolCalls();
          sendBestEffortInterrupt();
          resolveTurnDone();
        }
      });
      bridgeRace.catch(() => {});
    }

    writeJsonLine({
      type: 'user',
      session_id: '',
      parent_tool_use_id: null,
      uuid: randomUUID(),
      message: { role: 'user', content: serialized.userPrompt },
    });

    await turnDone;
  } catch (err) {
    if (!emitter.hasEnded && !timedOut) {
      if (options.signal?.aborted) {
        emitter.finishAborted('Claude request aborted');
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
    for (const [reqId, pending] of pendingControls.entries()) {
      clearTimeout(pending.timer);
      pendingControls.delete(reqId);
      pending.reject(new Error('Claude turn closed'));
    }
    rl?.close();
    await terminateChildProcess(child);
    await bridge?.stop();
  }
}

export function parseClaudeInitializeModels(payload: Record<string, unknown>): {
  models: DiscoveredCliModel[];
  defaultModelId?: string;
} {
  // Never inspect or expose payload.account; read only models[] metadata.
  const rawModels = Array.isArray(payload.models) ? payload.models : [];
  let defaultEntry: Record<string, unknown> | undefined;
  let defaultResolvedModel: string | undefined;

  for (const item of rawModels) {
    const rec = asRecord(item);
    if (pickStr(rec.value) === 'default') {
      defaultEntry = rec;
      defaultResolvedModel = pickStr(rec.resolvedModel);
      break;
    }
  }

  const models: DiscoveredCliModel[] = [];
  const seen = new Set<string>();
  let defaultModelId: string | undefined;

  for (const item of rawModels) {
    const rec = asRecord(item);
    const value = pickStr(rec.value, rec.id);
    if (!value || value === 'default' || seen.has(value)) continue;
    seen.add(value);

    const resolvedModel = pickStr(rec.resolvedModel);
    const displayName = pickStr(rec.displayName, rec.name);
    const name = displayName || resolvedModel || value;
    const rawDescription = pickStr(rec.description);
    const description =
      rawDescription || (resolvedModel && resolvedModel !== value ? resolvedModel : undefined);
    const contextWindow = pickPositiveInt(rec.contextWindow, rec.maxContextTokens, rec.context_window);

    const efforts = Array.isArray(rec.supportedEffortLevels)
      ? [...new Set(
          rec.supportedEffortLevels
            .filter((lvl): lvl is string => typeof lvl === 'string' && lvl.trim().length > 0)
            .map((lvl) => lvl.trim()),
        )]
      : [];

    const matchesDefault =
      !defaultModelId
      && Boolean(defaultResolvedModel)
      && (resolvedModel === defaultResolvedModel || value === defaultResolvedModel);
    if (matchesDefault) {
      defaultModelId = value;
    }

    models.push({
      id: value,
      name,
      ...(description ? { description } : {}),
      ...(matchesDefault ? { isDefault: true } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(efforts.length > 0
        ? {
            reasoningEfforts: efforts,
            reasoningEffortOptions: efforts.map((id) => ({ id })),
          }
        : {}),
    });
  }

  if (models.length === 0 && defaultEntry && defaultResolvedModel) {
    const efforts = Array.isArray(defaultEntry.supportedEffortLevels)
      ? [...new Set(
          defaultEntry.supportedEffortLevels
            .filter((lvl): lvl is string => typeof lvl === 'string' && lvl.trim().length > 0)
            .map((lvl) => lvl.trim()),
        )]
      : [];
    const name = pickStr(defaultEntry.displayName) || defaultResolvedModel;
    models.push({
      id: defaultResolvedModel,
      name,
      isDefault: true,
      ...(efforts.length > 0
        ? {
            reasoningEfforts: efforts,
            reasoningEffortOptions: efforts.map((id) => ({ id })),
          }
        : {}),
    });
    defaultModelId = defaultResolvedModel;
  }

  return {
    models,
    ...(defaultModelId ? { defaultModelId } : {}),
  };
}
