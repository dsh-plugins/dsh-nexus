import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execCliFile, spawnCli } from '../cli/cli-spawn.js';
import { LineRpcChannel, TailRingBuffer, type JsonRpcMessage } from '../cli/line-rpc.js';
import {
  parseEnvJsonOverride,
  type DiscoveredCliModel,
  type DiscoveredReasoningEffort,
} from '../shared/types.js';
import {
  classifyCliFailureCode,
  isLlmFailureError,
  type GenerateOptions,
  type TokenUsage,
} from './dsh-llm-types.js';
import {
  asRecord,
  extractFirstLine,
  pickStr,
  terminateChildProcess,
  type CliProbeResult,
  type DriverTurnContext,
} from './driver-types.js';
import {
  buildMultimodalTurnInput,
  type BuiltMultimodalTurnInput,
  type MultimodalPart,
} from './image-loader.js';
import { createStopSequenceFilter, extractSystemAndMessages } from './prompt-serializer.js';
import type { StreamChunkChannel } from './stream-emitter.js';

export const DEFAULT_AGY_CONTEXT_WINDOW = 1_048_576;

export type AgyAcpPromptBlock =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly data: string; readonly mimeType: string };

export interface AgyUsageUpdateSnapshot {
  readonly used: number;
  readonly size?: number;
}

export interface ParsedAcpConfigOptionValue {
  readonly value: string;
  readonly name?: string;
  readonly description?: string;
}

export interface ParsedAcpConfigOption {
  readonly id: string;
  readonly category?: string;
  readonly currentValue?: string;
  readonly options: readonly ParsedAcpConfigOptionValue[];
}

export interface AppliedAgyConfigResult {
  readonly sessionRes: Record<string, unknown>;
  readonly model?: string;
  readonly effort?: string;
}

export interface AgyModelSelectionPlan {
  modelConfigStep?: { configId: string; value: string };
  thoughtConfigId?: string;
  effortValue?: string;
  legacySetModelId?: string;
}

export type ResolvedAgyTargetSelection =
  | {
      readonly mode: 'config';
      readonly modelConfig: ParsedAcpConfigOption;
      readonly thoughtConfig: ParsedAcpConfigOption | undefined;
      readonly resolvedBaseModel: string | undefined;
      readonly effectiveEffort: string | undefined;
    }
  | {
      readonly mode: 'legacy';
      readonly targetModel: string | undefined;
      readonly currentModelId: string | undefined;
      readonly thoughtConfig: ParsedAcpConfigOption | undefined;
      readonly effectiveEffort: string | undefined;
    };

export const FALLBACK_AGY_MODELS: readonly DiscoveredCliModel[] = [
  {
    id: 'gemini-3-pro',
    name: 'Gemini 3 Pro',
    reasoningEfforts: ['low', 'high'],
    reasoningEffortOptions: [
      { id: 'low', name: 'Low' },
      { id: 'high', name: 'High' },
    ],
    defaultReasoningEffort: 'high',
  },
  {
    id: 'gemini-3-flash',
    name: 'Gemini 3 Flash',
    reasoningEfforts: ['low', 'medium', 'high'],
    reasoningEffortOptions: [
      { id: 'low', name: 'Low' },
      { id: 'medium', name: 'Medium' },
      { id: 'high', name: 'High' },
    ],
    defaultReasoningEffort: 'medium',
  },
  {
    id: 'claude-sonnet-4-5',
    name: 'Claude Sonnet 4.5 (AGY)',
  },
];

export function resolveAgyCommand(binPath?: string): string {
  const clean = binPath?.trim();
  return clean || 'agy';
}

export async function probeAgyCli(binPath?: string, envJson = ''): Promise<CliProbeResult> {
  const envCheck = parseEnvJsonOverride(envJson);
  if (!envCheck.ok) {
    return {
      installed: false,
      executable: resolveAgyCommand(binPath),
      error: envCheck.error,
      models: [],
    };
  }

  const command = resolveAgyCommand(binPath);
  const env: NodeJS.ProcessEnv = { ...process.env, ...envCheck.env };

  let version: string | undefined;
  let executable = command;
  try {
    const res = await execCliFile(command, ['--version'], { env, timeout: 8_000 });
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
    const parsed = await probeLiveAgyModels(command, env);
    const defaultContextWindow = parsed.observedContextWindow ?? DEFAULT_AGY_CONTEXT_WINDOW;
    if (parsed.models.length > 0) {
      return {
        installed: true,
        ...(version ? { version } : {}),
        executable,
        supportsImageInput: parsed.supportsImageInput,
        defaultContextWindow,
        models: parsed.models,
      };
    }
    return {
      installed: true,
      ...(version ? { version } : {}),
      executable,
      supportsImageInput: parsed.supportsImageInput,
      defaultContextWindow,
      error: 'agy acp 未返回可用模型，已使用默认列表。',
      models: [...FALLBACK_AGY_MODELS],
    };
  } catch (err) {
    return {
      installed: true,
      ...(version ? { version } : {}),
      executable,
      defaultContextWindow: DEFAULT_AGY_CONTEXT_WINDOW,
      error: `实时探测 AGY 模型列表失败，已回退默认列表：${err instanceof Error ? err.message : String(err)}`,
      models: [...FALLBACK_AGY_MODELS],
    };
  }
}

async function probeLiveAgyModels(
  command: string,
  env: NodeJS.ProcessEnv,
): Promise<{
  models: DiscoveredCliModel[];
  defaultModelId?: string;
  defaultReasoningEffort?: string;
  supportsImageInput: boolean;
  observedContextWindow?: number;
}> {
  const { child } = spawnCli(command, ['acp'], { cwd: tmpdir(), env });

  if (!child.stdin || !child.stdout) {
    await terminateChildProcess(child);
    throw new Error('agy acp 未提供标准输入输出流。');
  }

  const stderrTail = new TailRingBuffer(20);
  child.stderr?.on('data', (chunk) => stderrTail.pushChunk(chunk));
  child.stdin.on('error', () => {});

  let rpc: LineRpcChannel | undefined;
  let onError: ((err: Error) => void) | undefined;
  let onExit: ((code: number | null, signal: NodeJS.Signals | null) => void) | undefined;
  let observedContextWindow: number | undefined;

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
      (msg) => {
        if (msg.method === 'session/update') {
          const update = asRecord(asRecord(msg.params).update);
          if (
            update.sessionUpdate === 'usage_update'
            && typeof update.size === 'number'
            && Number.isFinite(update.size)
            && update.size > 0
          ) {
            observedContextWindow = Math.trunc(update.size);
          }
        }
      },
      () => {},
    );
    const initRes = await Promise.race([
      rpc.request(
        'initialize',
        {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: 'dsh-nexus', title: 'DSH Nexus Providers', version: '0.1.1' },
        },
        10_000,
      ),
      earlyExit,
    ]);
    const supportsImageInput =
      asRecord(asRecord(asRecord(initRes).agentCapabilities).promptCapabilities).image === true;

    const sessionRes = await Promise.race([
      rpc.request('session/new', { cwd: tmpdir(), mcpServers: [] }, 10_000),
      earlyExit,
    ]);

    const parsed = parseAgyAcpModelCatalog(sessionRes);
    const sessionId = typeof sessionRes.sessionId === 'string' ? sessionRes.sessionId : undefined;
    const availableModels = Array.isArray(asRecord(sessionRes.models).availableModels)
      ? (asRecord(sessionRes.models).availableModels as unknown[])
      : [];
    const modelConfig = findAcpConfigOption(sessionRes.configOptions, 'model');
    const thoughtConfig = findAcpThoughtConfigOption(sessionRes.configOptions);

    if (
      sessionId
      && availableModels.length === 0
      && modelConfig
      && thoughtConfig
      && parsed.models.length > 1
      && parsed.models.length <= 12
    ) {
      const enriched: DiscoveredCliModel[] = [];
      for (const model of parsed.models) {
        if (model.id === modelConfig.currentValue) {
          enriched.push(model);
          continue;
        }
        try {
          const probeRes = await Promise.race([
            rpc.request('session/set_config_option', { sessionId, configId: modelConfig.id, value: model.id }, 2_000),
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
          // ignore per-model probe failure
        }
        enriched.push(model);
      }
      return {
        ...parsed,
        models: enriched,
        supportsImageInput,
        ...(observedContextWindow !== undefined ? { observedContextWindow } : {}),
      };
    }

    return {
      ...parsed,
      supportsImageInput,
      ...(observedContextWindow !== undefined ? { observedContextWindow } : {}),
    };
  } finally {
    if (onError) {
      child.removeListener('error', onError);
    }
    if (onExit) {
      child.removeListener('exit', onExit);
    }
    rpc?.close();
    await terminateChildProcess(child);
  }
}

function pickNonNegativeInt(...values: unknown[]): number | undefined {
  for (const val of values) {
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
      return Math.trunc(val);
    }
  }
  return undefined;
}

export function normalizeAcpUsage(raw: unknown): TokenUsage | undefined {
  const usageObj = asRecord(raw);
  const inputTokens = pickNonNegativeInt(usageObj.inputTokens);
  const outputTokens = pickNonNegativeInt(usageObj.outputTokens);
  const totalTokens = pickNonNegativeInt(usageObj.totalTokens);
  const cacheReadTokens = pickNonNegativeInt(usageObj.cachedReadTokens, usageObj.cacheReadTokens);
  const cacheWriteTokens = pickNonNegativeInt(usageObj.cachedWriteTokens, usageObj.cacheWriteTokens);
  const reasoningTokens = pickNonNegativeInt(usageObj.thoughtTokens, usageObj.reasoningTokens);

  if (inputTokens === undefined && outputTokens === undefined && totalTokens === undefined) {
    return undefined;
  }

  const safeInput = inputTokens ?? 0;
  const safeOutput = outputTokens ?? 0;
  const safeReasoning = reasoningTokens !== undefined && reasoningTokens <= safeOutput ? reasoningTokens : undefined;

  return {
    inputTokens: safeInput,
    outputTokens: safeOutput,
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(safeReasoning !== undefined ? { reasoningTokens: safeReasoning } : {}),
  };
}

export function readAcpUsage(result: Record<string, unknown>): TokenUsage | undefined {
  return normalizeAcpUsage(result.usage);
}

export function extractAgyUsage(promptRes: Record<string, unknown>): TokenUsage | undefined {
  return readAcpUsage(promptRes);
}

export function readOccupancy(params: Record<string, unknown>, sessionId: string): AgyUsageUpdateSnapshot | undefined {
  if (params.sessionId !== undefined && params.sessionId !== sessionId) {
    return undefined;
  }
  const { used, size } = asRecord(params.update);
  if (typeof used !== 'number' || !Number.isSafeInteger(used) || used < 0) {
    return undefined;
  }
  if (size === undefined) {
    return { used };
  }
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0) {
    return undefined;
  }
  return { used, size };
}

export function buildAgyContentBlocks(parts: readonly MultimodalPart[]): AgyAcpPromptBlock[] {
  const blocks: AgyAcpPromptBlock[] = [];
  for (const part of parts) {
    if (part.type === 'text') {
      if (part.text.length > 0) {
        blocks.push({ type: 'text', text: part.text });
      }
    } else {
      blocks.push({
        type: 'image',
        data: part.image.base64,
        mimeType: part.image.mediaType,
      });
    }
  }
  return blocks;
}

function buildAgyPromptBlocks(
  built: BuiltMultimodalTurnInput,
  systemPrompt?: string,
): AgyAcpPromptBlock[] {
  if (!built.hasImages) {
    const text = systemPrompt
      ? `[System Instructions]\n${systemPrompt}\n\n[Conversation]\n${built.fallbackText}`
      : built.fallbackText;
    return [{ type: 'text', text }];
  }

  const blocks: AgyAcpPromptBlock[] = [];
  if (systemPrompt) {
    blocks.push({
      type: 'text',
      text: `[System Instructions]\n${systemPrompt}\n\n[Conversation]`,
    });
  }
  blocks.push(...buildAgyContentBlocks(built.parts));
  return blocks;
}

export async function runAgyStreamTurn(
  options: GenerateOptions,
  binPath: string | undefined,
  envJson: string | undefined,
  timeoutMs: number,
  emitter: StreamChunkChannel,
  turnContext?: DriverTurnContext,
): Promise<void> {
  if (options.signal?.aborted) {
    emitter.finishAborted('Request aborted before starting Antigravity turn');
    return;
  }

  const envCheck = parseEnvJsonOverride(envJson ?? '');
  if (!envCheck.ok) {
    emitter.finishError('INVALID_CONFIG', envCheck.error);
    return;
  }

  const { systemPrompt, nonSystemMessages } = extractSystemAndMessages(options, {
    includeToolBridgeDirective: false,
  });
  const command = resolveAgyCommand(binPath);
  const stopFilter = createStopSequenceFilter(options.stop);

  let tempDir: string | undefined;
  let child: ReturnType<typeof spawnCli>['child'] | undefined;
  let rpc: LineRpcChannel | undefined;
  let acpSessionId: string | undefined;
  let promptStarted = false;
  let closing = false;
  let timedOut = false;

  const stderrTail = new TailRingBuffer(40);
  const abortController = new AbortController();

  let resolveStopHit!: () => void;
  const stopHitRace = new Promise<void>((resolve) => {
    resolveStopHit = resolve;
  });

  const sendCancel = () => {
    if (rpc && acpSessionId) {
      rpc.notify('session/cancel', { sessionId: acpSessionId });
    }
  };

  const onAbort = () => {
    sendCancel();
    abortController.abort();
    emitter.finishAborted('Request aborted by caller');
  };

  const timeoutTimer = setTimeout(() => {
    timedOut = true;
    sendCancel();
    abortController.abort();
    emitter.finishError('TIMEOUT', `Antigravity request timed out after ${timeoutMs}ms`);
  }, timeoutMs);
  timeoutTimer.unref?.();

  options.signal?.addEventListener('abort', onAbort, { once: true });

  try {
    tempDir = await mkdtemp(join(tmpdir(), 'dsh-nexus-agy-'));
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...envCheck.env,
    };

    child = spawnCli(command, ['acp'], { cwd: tempDir, env }).child;
    if (!child.stdin || !child.stdout) {
      throw new Error('agy acp 未提供标准输入输出流。');
    }

    child.stdin.on('error', () => {});
    child.stderr?.on('data', (chunk) => stderrTail.pushChunk(chunk));

    const exitPromise = new Promise<never>((_resolve, reject) => {
      child!.once('error', (err) => {
        if (!closing) {
          reject(err);
        }
      });
      child!.once('exit', (code, signal) => {
        if (!closing) {
          const tail = stderrTail.summary();
          reject(
            new Error(
              `agy acp 进程意外退出 (code=${code ?? 'null'}, signal=${signal ?? 'null'})${tail ? `\n${tail}` : ''}`,
            ),
          );
        }
      });
    });
    exitPromise.catch(() => {});

    const handleMessage = (msg: JsonRpcMessage) => {
      if (!msg.method) {
        return;
      }
      const params = asRecord(msg.params);

      if (msg.id !== undefined) {
        if (msg.method === 'session/request_permission') {
          rpc?.replyResult(msg.id, { outcome: { outcome: 'cancelled' } });
          return;
        }
        rpc?.replyError(msg.id, -32601, `Unsupported ACP server request: ${msg.method}`);
        return;
      }

      if (msg.method === 'session/update' && !emitter.hasEnded) {
        const update = asRecord(params.update);
        const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : '';
        if (kind === 'usage_update' && promptStarted && acpSessionId) {
          const sample = readOccupancy(params, acpSessionId);
          if (sample) {
            emitter.pushOccupancy(sample);
          }
        } else if (kind === 'agent_thought_chunk') {
          const content = asRecord(update.content);
          if (typeof content.text === 'string' && content.text) {
            emitter.pushReasoningDelta(content.text);
          }
        } else if (kind === 'agent_message_chunk') {
          const content = asRecord(update.content);
          if (typeof content.text === 'string' && content.text) {
            const filtered = stopFilter.push(content.text);
            if (filtered.emit) {
              emitter.pushTextDelta(filtered.emit);
            }
            if (filtered.hitStop) {
              sendCancel();
              emitter.finishStop();
              resolveStopHit();
            }
          }
        }
      }
    };

    rpc = new LineRpcChannel(child.stdout, child.stdin, handleMessage, () => {});

    await Promise.race([
      rpc.request(
        'initialize',
        {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: 'dsh-nexus', title: 'DSH Nexus Providers', version: '0.1.1' },
        },
        15_000,
      ),
      exitPromise,
    ]);

    const sessionRes = await Promise.race([
      rpc.request(
        'session/new',
        {
          cwd: tempDir,
          mcpServers: [],
          ...(options.model ? { model: options.model } : {}),
        },
        15_000,
      ),
      exitPromise,
    ]);

    const sessionId = typeof sessionRes.sessionId === 'string' ? sessionRes.sessionId : undefined;
    if (!sessionId) {
      throw new Error('agy acp 未返回 sessionId。');
    }
    acpSessionId = sessionId;

    await applyAgyModelAndEffort(rpc, sessionId, sessionRes, options.model, options.reasoningEffort, exitPromise);

    const builtPrompt = await buildMultimodalTurnInput(nonSystemMessages, {
      isContinuation: false,
      attachments: turnContext?.attachments,
      signal: options.signal,
    });
    if (options.signal?.aborted || emitter.hasEnded) {
      return;
    }
    const promptBlocks = buildAgyPromptBlocks(builtPrompt, systemPrompt);

    const abortRace = new Promise<void>((resolveAbort) => {
      if (abortController.signal.aborted) {
        resolveAbort();
        return;
      }
      abortController.signal.addEventListener('abort', () => resolveAbort(), { once: true });
    });

    const timeoutDeadline = Date.now() + timeoutMs;
    promptStarted = true;
    await Promise.race([
      (async () => {
        const remainingTimeoutMs = Math.max(1_000, timeoutDeadline - Date.now());
        const promptPromise = rpc.request(
          'session/prompt',
          {
            sessionId,
            prompt: promptBlocks,
          },
          remainingTimeoutMs,
        );
        promptPromise.catch(() => {});

        const promptRes = await promptPromise;
        const resObj = asRecord(promptRes);
        const usage = readAcpUsage(resObj);
        if (usage) {
          emitter.setUsage(usage);
        }
        if (emitter.hasEnded) {
          return;
        }
        const stopReason = typeof resObj.stopReason === 'string' ? resObj.stopReason : 'end_turn';
        if (stopReason === 'cancelled' || options.signal?.aborted) {
          emitter.finishAborted('Antigravity turn cancelled');
          return;
        }
        const flushed = stopFilter.flush();
        if (flushed) {
          emitter.pushTextDelta(flushed);
        }
        emitter.finishStop();
      })(),
      stopHitRace,
      abortRace,
      exitPromise,
    ]);
  } catch (err) {
    if (!emitter.hasEnded && !timedOut) {
      if (isLlmFailureError(err)) {
        emitter.finishError(err.failure.code, err.failure.message);
      } else if (options.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
        emitter.finishAborted('Antigravity request aborted');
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
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

export async function applyAgyModelAndEffort(
  rpc: LineRpcChannel,
  sessionId: string,
  sessionRes: Record<string, unknown>,
  requestedModel?: string,
  requestedEffort?: string,
  exitPromise?: Promise<never>,
): Promise<AppliedAgyConfigResult> {
  const race = <T>(promise: Promise<T>): Promise<T> => {
    if (!exitPromise) {
      return promise;
    }
    return Promise.race([promise, exitPromise]);
  };

  const plan = planAgyModelSelection(sessionRes, requestedModel, requestedEffort);
  let latestSessionRes: Record<string, unknown> = { ...sessionRes };
  let latestConfigOptions = sessionRes.configOptions;

  const cleanModel = requestedModel?.trim() || undefined;
  const cleanEffort = requestedEffort?.trim() || undefined;
  const initialModelConfig = findAcpConfigOption(latestConfigOptions, 'model');
  let resolvedBaseModel = cleanModel;
  let inferredEffort: string | undefined;
  if (initialModelConfig && cleanModel && !initialModelConfig.options.some((o) => o.value === cleanModel)) {
    const m = cleanModel.match(KNOWN_EFFORT_SUFFIX_RE);
    if (m && initialModelConfig.options.some((o) => o.value === m[1])) {
      resolvedBaseModel = m[1];
      inferredEffort = m[2].toLowerCase();
    }
  }

  let appliedModel = initialModelConfig?.currentValue ?? pickStr(asRecord(sessionRes.models).currentModelId, sessionRes.model);
  if (plan.modelConfigStep) {
    try {
      const res = await race(
        rpc.request(
          'session/set_config_option',
          { sessionId, configId: plan.modelConfigStep.configId, value: plan.modelConfigStep.value },
          10_000,
        ),
      );
      appliedModel = plan.modelConfigStep.value;
      const selected = findAcpConfigOption(asRecord(res).configOptions, 'model')?.currentValue;
      if (selected && selected !== appliedModel) {
        throw new Error('Unexpected model');
      }
      if (Array.isArray(asRecord(res).configOptions)) {
        latestConfigOptions = asRecord(res).configOptions;
        latestSessionRes = { ...latestSessionRes, configOptions: latestConfigOptions };
      }
    } catch {
      throw new Error('Antigravity rejected the requested model');
    }
  } else if (resolvedBaseModel && resolvedBaseModel === initialModelConfig?.currentValue) {
    appliedModel = resolvedBaseModel;
  }

  const latestThought = findAcpThoughtConfigOption(latestConfigOptions);
  let appliedEffort = latestThought?.currentValue;
  const desiredEffectiveEffort = cleanEffort ?? inferredEffort;
  const shouldApplyEffort =
    plan.effortValue
    ?? (desiredEffectiveEffort && desiredEffectiveEffort !== latestThought?.currentValue ? desiredEffectiveEffort : undefined);

  if (shouldApplyEffort) {
    const thoughtConfigId = latestThought?.id ?? plan.thoughtConfigId;
    if (thoughtConfigId) {
      try {
        const res = await race(
          rpc.request(
            'session/set_config_option',
            { sessionId, configId: thoughtConfigId, value: shouldApplyEffort },
            10_000,
          ),
        );
        appliedEffort = shouldApplyEffort;
        if (Array.isArray(asRecord(res).configOptions)) {
          latestConfigOptions = asRecord(res).configOptions;
          latestSessionRes = { ...latestSessionRes, configOptions: latestConfigOptions };
        }
      } catch {
        // keep session default if set_config_option fails
      }
    }
  } else if (desiredEffectiveEffort && desiredEffectiveEffort === latestThought?.currentValue) {
    appliedEffort = desiredEffectiveEffort;
  }

  if (plan.legacySetModelId) {
    try {
      await race(rpc.request('session/set_model', { sessionId, modelId: plan.legacySetModelId }, 10_000));
      appliedModel = plan.legacySetModelId;
      const modelsObj = asRecord(latestSessionRes.models);
      if (Object.keys(modelsObj).length > 0) {
        latestSessionRes = {
          ...latestSessionRes,
          models: { ...modelsObj, currentModelId: plan.legacySetModelId },
        };
      } else {
        latestSessionRes = { ...latestSessionRes, model: plan.legacySetModelId };
      }
    } catch {
      throw new Error('Antigravity rejected the requested model');
    }
  }

  return {
    sessionRes: latestSessionRes,
    ...(appliedModel ? { model: appliedModel } : {}),
    ...(appliedEffort ? { effort: appliedEffort } : {}),
  };
}

function flattenAcpConfigOptionValues(optionsRaw: unknown): ParsedAcpConfigOptionValue[] {
  if (!Array.isArray(optionsRaw)) {
    return [];
  }
  const out: ParsedAcpConfigOptionValue[] = [];
  const seen = new Set<string>();
  const pushItem = (rec: Record<string, unknown>) => {
    const val = pickStr(rec.value, rec.id);
    if (!val || seen.has(val)) {
      return;
    }
    seen.add(val);
    const name = pickStr(rec.name);
    const description = pickStr(rec.description);
    out.push({
      value: val,
      ...(name ? { name } : {}),
      ...(description ? { description } : {}),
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

export function findAcpConfigOption(
  configOptionsRaw: unknown,
  targetIdOrCategory: string,
): ParsedAcpConfigOption | undefined {
  if (!Array.isArray(configOptionsRaw)) {
    return undefined;
  }
  for (const item of configOptionsRaw) {
    const rec = asRecord(item);
    const id = pickStr(rec.id) ?? '';
    const category = pickStr(rec.category) ?? '';
    if (category === targetIdOrCategory || id === targetIdOrCategory) {
      const currentValue = pickStr(rec.currentValue);
      return {
        id: id || targetIdOrCategory,
        ...(category ? { category } : {}),
        ...(currentValue ? { currentValue } : {}),
        options: flattenAcpConfigOptionValues(rec.options),
      };
    }
  }
  return undefined;
}

export function findAcpThoughtConfigOption(configOptionsRaw: unknown): ParsedAcpConfigOption | undefined {
  return (
    findAcpConfigOption(configOptionsRaw, 'thought_level')
    ?? findAcpConfigOption(configOptionsRaw, 'reasoning_effort')
  );
}

const KNOWN_EFFORT_SUFFIX_RE = /^(.+)-(none|minimal|low|medium|high|xhigh|max|ultra)$/i;
const PAREN_SUFFIX_RE = /\s*\(([^)]+)\)\s*$/;

export function parseAgyAcpModelCatalog(sessionRes: Record<string, unknown>): {
  models: DiscoveredCliModel[];
  defaultModelId?: string;
  defaultReasoningEffort?: string;
} {
  const modelConfig = findAcpConfigOption(sessionRes.configOptions, 'model');
  const thoughtConfig = findAcpThoughtConfigOption(sessionRes.configOptions);
  const modelsObj = asRecord(sessionRes.models);
  const availableModelsRaw = Array.isArray(modelsObj.availableModels) ? modelsObj.availableModels : [];
  const currentModelId = pickStr(modelsObj.currentModelId);

  const thoughtMap = new Map<string, ParsedAcpConfigOptionValue>();
  for (const opt of thoughtConfig?.options ?? []) {
    thoughtMap.set(opt.value, opt);
  }

  const availableEntries = availableModelsRaw
    .map((raw) => {
      const rec = asRecord(raw);
      const modelId = pickStr(rec.modelId, rec.id);
      if (!modelId) {
        return null;
      }
      const name = pickStr(rec.name, rec.displayName) || modelId;
      const description = pickStr(rec.description);
      return { modelId, name, description };
    })
    .filter((entry): entry is { modelId: string; name: string; description: string | undefined } => entry !== null);

  if (modelConfig && modelConfig.options.length > 0) {
    const baseIds = modelConfig.options.map((o) => o.value);
    const matchesBasePrefix = (fullId: string, candidateBase: string): boolean => {
      if (!fullId.startsWith(`${candidateBase}-`)) {
        return false;
      }
      return !baseIds.some((other) => other.length > candidateBase.length && fullId.startsWith(`${other}-`));
    };

    const models: DiscoveredCliModel[] = [];
    let defaultModelId: string | undefined;
    let defaultReasoningEffort: string | undefined;

    for (const base of modelConfig.options) {
      const matchedVariants = availableEntries.filter((e) => matchesBasePrefix(e.modelId, base.value));
      const seenEfforts = new Set<string>();
      const effortOptions: DiscoveredReasoningEffort[] = [];

      for (const variant of matchedVariants) {
        const suffix = variant.modelId.slice(base.value.length + 1).trim();
        if (!suffix || seenEfforts.has(suffix)) {
          continue;
        }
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
          if (seenEfforts.has(tOpt.value)) {
            continue;
          }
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

  if (availableEntries.length > 0) {
    const parsedVariants = availableEntries.map((entry) => {
      const m = entry.modelId.match(KNOWN_EFFORT_SUFFIX_RE);
      return m ? { entry, baseId: m[1], effortId: m[2].toLowerCase() } : { entry, baseId: entry.modelId, effortId: undefined };
    });

    const countByBase = new Map<string, number>();
    for (const item of parsedVariants) {
      countByBase.set(item.baseId, (countByBase.get(item.baseId) ?? 0) + 1);
    }
    const shouldGroupByBase = parsedVariants.some((item) => item.effortId && (countByBase.get(item.baseId) ?? 0) > 1);

    if (shouldGroupByBase) {
      const groupedMap = new Map<
        string,
        {
          id: string;
          name: string;
          description?: string;
          isDefault: boolean;
          defaultReasoningEffort?: string;
          efforts: DiscoveredReasoningEffort[];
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

      const models: DiscoveredCliModel[] = [...groupedMap.values()].map((b) => ({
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

    const models: DiscoveredCliModel[] = availableEntries.map((entry) => ({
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

  const scalarModel = pickStr(sessionRes.model);
  if (scalarModel) {
    return {
      models: [{ id: scalarModel, name: scalarModel, isDefault: true }],
      defaultModelId: scalarModel,
    };
  }

  return { models: [] };
}

export function resolveAgyTargetSelection(
  sessionRes: Record<string, unknown>,
  desiredModel?: string,
  desiredEffort?: string,
  currentModelFallback?: string,
): ResolvedAgyTargetSelection {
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

    return {
      mode: 'config',
      modelConfig,
      thoughtConfig,
      resolvedBaseModel,
      effectiveEffort: cleanEffort ?? inferredEffort,
    };
  }

  const modelsObj = asRecord(sessionRes.models);
  const availableModelsRaw = Array.isArray(modelsObj.availableModels) ? modelsObj.availableModels : [];
  const availableIds = new Set(
    availableModelsRaw
      .map((item) => pickStr(asRecord(item).modelId, asRecord(item).id))
      .filter((x): x is string => Boolean(x)),
  );
  const currentModelId = pickStr(modelsObj.currentModelId, sessionRes.model, currentModelFallback);

  let targetLegacyModel: string | undefined;
  if (cleanModel && cleanEffort && !thoughtConfig) {
    const combined = `${cleanModel}-${cleanEffort}`;
    targetLegacyModel = availableIds.has(combined) ? combined : cleanModel;
  } else if (cleanModel) {
    targetLegacyModel = cleanModel;
  } else if (cleanEffort && !thoughtConfig && currentModelId) {
    const baseMatch = currentModelId.match(KNOWN_EFFORT_SUFFIX_RE);
    const currentBase = baseMatch ? baseMatch[1] : currentModelId;
    const combined = `${currentBase}-${cleanEffort}`;
    if (availableIds.has(combined)) {
      targetLegacyModel = combined;
    }
  }

  return {
    mode: 'legacy',
    targetModel: targetLegacyModel,
    currentModelId,
    thoughtConfig,
    effectiveEffort: thoughtConfig ? cleanEffort : undefined,
  };
}

export function planAgyModelSelection(
  sessionRes: Record<string, unknown>,
  desiredModel?: string,
  desiredEffort?: string,
): AgyModelSelectionPlan {
  const resolved = resolveAgyTargetSelection(sessionRes, desiredModel, desiredEffort);

  if (resolved.mode === 'config') {
    const { modelConfig, thoughtConfig, resolvedBaseModel, effectiveEffort } = resolved;
    const modelStep =
      resolvedBaseModel && resolvedBaseModel !== modelConfig.currentValue
        ? { configId: modelConfig.id, value: resolvedBaseModel }
        : undefined;

    return {
      ...(modelStep ? { modelConfigStep: modelStep } : {}),
      ...(thoughtConfig ? { thoughtConfigId: thoughtConfig.id } : {}),
      ...(effectiveEffort && effectiveEffort !== thoughtConfig?.currentValue ? { effortValue: effectiveEffort } : {}),
    };
  }

  const legacySetModelId =
    resolved.targetModel
    && resolved.targetModel !== resolved.currentModelId
    && resolved.targetModel !== sessionRes.model
      ? resolved.targetModel
      : undefined;

  return {
    ...(resolved.thoughtConfig ? { thoughtConfigId: resolved.thoughtConfig.id } : {}),
    ...(resolved.effectiveEffort && resolved.effectiveEffort !== resolved.thoughtConfig?.currentValue
      ? { effortValue: resolved.effectiveEffort }
      : {}),
    ...(legacySetModelId ? { legacySetModelId } : {}),
  };
}
