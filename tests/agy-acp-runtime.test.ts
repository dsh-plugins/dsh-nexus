import assert from 'node:assert/strict';
import { chmodSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ConfigStore } from '../src/host/config-store.js';
import type { AgyAssistantStreamFrame } from '../src/providers/agy-acp-mapper.js';
import {
  AgyAcpRuntime,
  type AgentHandleLike,
  type AgentPreStepDecisionLike,
  type AgentPreStepPayloadLike,
  type AgyHostContextLike,
} from '../src/providers/agy-acp-session.js';
import { AgyPermissionBroker } from '../src/providers/agy-permission-broker.js';
import { CliProviderRegistry } from '../src/providers/cli-llm-adapter.js';

async function createMockScript(dir: string, name: string, source: string): Promise<string> {
  const path = join(dir, name);
  await writeFile(path, `#!/usr/bin/env node\n${source}`, 'utf8');
  chmodSync(path, 0o755);
  return path;
}

async function waitFor<T>(check: () => T | undefined | Promise<T | undefined>, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await check();
    if (val !== undefined) {
      return val;
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function buildMockAgyAcpScript(logFile: string): string {
  return `
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const logFile = ${JSON.stringify(logFile)};
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let activeModel = 'gemini-3-flash';
let activeEffort = 'medium';
let pendingPermPrompt = null;
const pendingPermWaiters = new Map();

function log(event) {
  appendFileSync(logFile, JSON.stringify({ pid: process.pid, cwd: process.cwd(), ...event }) + '\\n', 'utf8');
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

function buildConfigOptions(model, effort) {
  return [
    {
      id: 'model',
      category: 'model',
      currentValue: model,
      options: [
        { value: 'gemini-3-flash', name: 'Gemini 3 Flash' },
        { value: 'gemini-3-pro', name: 'Gemini 3 Pro' },
      ],
    },
    {
      id: 'thought_level',
      category: 'thought_level',
      currentValue: effort,
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
    },
  ];
}

rl.on('line', async (line) => {
  if (!line.trim()) {
    return;
  }
  const msg = JSON.parse(line);

  if (msg.id !== undefined && msg.method === undefined) {
    const waiter = pendingPermWaiters.get(msg.id);
    if (waiter) {
      pendingPermWaiters.delete(msg.id);
      log({ event: 'permission_response', id: msg.id, result: msg.result });
      waiter(msg.result);
    }
    return;
  }

  if (msg.method === 'initialize') {
    log({
      event: 'initialize',
      hasHooksEnv: Boolean(process.env.AGY_HOOKS_FILE || process.env.DSH_NEXUS_HOOKS_CONFIG),
    });
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } } },
    });
    return;
  }

  if (msg.method === 'session/new') {
    log({ event: 'session/new', params: msg.params });
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'acp_rt_' + process.pid,
        configOptions: buildConfigOptions(activeModel, activeEffort),
      },
    });
    return;
  }

  if (msg.method === 'session/set_config_option') {
    if (msg.params?.configId === 'model') {
      activeModel = msg.params.value;
    } else if (msg.params?.configId === 'thought_level') {
      activeEffort = msg.params.value;
    }
    log({ event: 'session/set_config_option', configId: msg.params?.configId, value: msg.params?.value });
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { configOptions: buildConfigOptions(activeModel, activeEffort) },
    });
    return;
  }

  if (msg.method === 'session/cancel') {
    log({ event: 'session/cancel', sessionId: msg.params?.sessionId });
    if (pendingPermPrompt !== null) {
      const promptId = pendingPermPrompt;
      pendingPermPrompt = null;
      send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'cancelled' } });
    }
    return;
  }

  if (msg.method === 'session/prompt') {
    const promptText = (msg.params?.prompt || []).map((b) => b.text || '').join(' ');
    log({ event: 'session/prompt', prompt: msg.params?.prompt, model: activeModel, effort: activeEffort });

    if (promptText.includes('[ABORT_ON_PERM]')) {
      pendingPermPrompt = msg.id;
      send({
        jsonrpc: '2.0',
        id: 'perm_abort',
        method: 'session/request_permission',
        params: {
          toolCall: { toolCallId: 'tc_abort', title: 'Dangerous command', kind: 'execute' },
          options: [
            { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
          ],
        },
      });
      await new Promise((resolve) => pendingPermWaiters.set('perm_abort', resolve));
      if (pendingPermPrompt === msg.id) {
        pendingPermPrompt = null;
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'cancelled' } });
      }
      return;
    }

    if (promptText.includes('[FULL_LOOP]')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { update: { sessionUpdate: 'agent_thought_chunk', content: { text: 'Need to run tool.' } } },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc_1',
            title: 'Run pwd',
            kind: 'execute',
            status: 'pending',
            rawInput: { command: 'pwd' },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        id: 'perm_1',
        method: 'session/request_permission',
        params: {
          toolCall: { toolCallId: 'tc_1', title: 'Run pwd', kind: 'execute', rawInput: { command: 'pwd' } },
          options: [
            { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
          ],
        },
      });
      const permResult = await new Promise((resolve) => pendingPermWaiters.set('perm_1', resolve));
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tc_1',
            status: 'completed',
            content: [{ type: 'content', content: { type: 'text', text: process.cwd() } }],
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          update: {
            sessionUpdate: 'plan',
            entries: [{ content: 'Finish task', status: 'completed' }],
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { text: 'perm=' + JSON.stringify(permResult?.outcome) + ';model=' + activeModel + ';effort=' + activeEffort },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: { stopReason: 'end_turn', usage: { inputTokens: 12, outputTokens: 8 } },
      });
      return;
    }

    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { text: 'second=' + activeModel + '/' + activeEffort + ';pid=' + process.pid },
        },
      },
    });
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 4 } },
    });
  }
});
`;
}

function createFakeHostAndAgent(workspaceCwd: string) {
  const hostListeners = new Map<string, Set<(...args: any[]) => any>>();
  const agentListeners = new Map<string, Set<(...args: any[]) => any>>();
  const sessionEvents: Array<{ seq: number; type: string; data: Record<string, unknown>; surfaceOp?: string }> = [];
  const streamFrames: AgyAssistantStreamFrame[] = [];
  let seq = 0;
  let wokeCount = 0;
  let hasPending = false;
  let requestHeader: { config: { provider: string; model: string; reasoningEffort?: string } } | undefined;

  const ctx: AgyHostContextLike = {
    get<T>(name: string): T | undefined {
      if (name === 'workingDirectory') {
        return { ensure: async () => workspaceCwd } as T;
      }
      return undefined;
    },
    on(event, listener) {
      let set = hostListeners.get(event);
      if (!set) {
        set = new Set();
        hostListeners.set(event, set);
      }
      set.add(listener);
      return () => set?.delete(listener);
    },
    emit(...args: any[]) {
      const eventName = args.length >= 3 ? args[1] : args[0];
      const payload = args.length >= 3 ? args[2] : args[1];
      if (eventName === 'agent/assistant-stream') {
        streamFrames.push(payload.frame as AgyAssistantStreamFrame);
      }
    },
    effect() {
      return () => {};
    },
  };

  const agent: AgentHandleLike = {
    id: 'dsh-agent-1',
    ctx: {
      on(event, listener) {
        let set = agentListeners.get(event);
        if (!set) {
          set = new Set();
          agentListeners.set(event, set);
        }
        set.add(listener);
        return () => set?.delete(listener);
      },
    },
    session: {
      id: 'dsh-agent-1',
      header: { cwd: workspaceCwd },
      append(type, data, options) {
        const assigned = seq++;
        sessionEvents.push({
          seq: assigned,
          type,
          data,
          ...(options?.surfaceOp ? { surfaceOp: options.surfaceOp } : {}),
        });
        if (type === 'request/header') {
          requestHeader = data.header as typeof requestHeader;
        }
        return { seq: assigned };
      },
      requestHeader() {
        return requestHeader;
      },
      deriveMessages() {
        return [];
      },
    },
    inbox: {
      get hasPending() {
        return hasPending;
      },
    },
    wake() {
      wokeCount += 1;
    },
  };

  const triggerHost = (event: string, payload: unknown) => {
    for (const listener of [...(hostListeners.get(event) ?? [])]) {
      listener(payload);
    }
  };

  const runPreStep = async (
    payload: AgentPreStepPayloadLike,
    fallback: () => Promise<AgentPreStepDecisionLike>,
  ): Promise<AgentPreStepDecisionLike> => {
    const listeners = [...(agentListeners.get('agent/pre-step') ?? [])];
    const dispatch = async (idx: number): Promise<AgentPreStepDecisionLike> => {
      if (idx >= listeners.length) {
        return fallback();
      }
      return listeners[idx]!.call({ scoped: agent.id }, payload, () => dispatch(idx + 1));
    };
    return dispatch(0);
  };

  const emitStatus = (status: string) => {
    for (const listener of [...(agentListeners.get('agent/status') ?? [])]) {
      listener({ agent, status });
    }
  };

  return {
    ctx,
    agent,
    sessionEvents,
    streamFrames,
    triggerHost,
    runPreStep,
    emitStatus,
    setHasPending: (val: boolean) => {
      hasPending = val;
    },
    getWokeCount: () => wokeCount,
  };
}

test('AgyAcpRuntime runs native ACP loop in real cwd, forwards permission verbatim, hot-switches model, cancels cleanly, and wakes pending inbox', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nexus-agy-rt-'));
  const workspaceDir = await realpath(await mkdtemp(join(tmpdir(), 'nexus-agy-ws-')));
  const logFile = join(dir, 'events.jsonl');
  const broker = new AgyPermissionBroker();
  const registry = new CliProviderRegistry({
    llm: { registerAdapter: () => () => {} },
    configStore: new ConfigStore(join(dir, 'config.json')),
    drivers: {
      probeCodex: async () => ({ installed: false, models: [] }),
      probeClaude: async () => ({ installed: false, models: [] }),
      probeAgy: async () => ({ installed: true, models: [] }),
    },
  });
  const harness = createFakeHostAndAgent(workspaceDir);
  const runtime = new AgyAcpRuntime({
    ctx: harness.ctx,
    registry,
    broker,
    waveFlushMs: 0,
    log: { warn: () => {}, error: () => {} },
  });

  try {
    const mockAgy = await createMockScript(dir, 'mock-agy-rt.mjs', buildMockAgyAcpScript(logFile));
    await registry.updateConfig({
      providers: {
        codex: { enabled: false, binPath: '' },
        claude: { enabled: false, binPath: '' },
        agy: { enabled: true, binPath: mockAgy, envJson: '' },
      },
      requestTimeoutMs: 30_000,
    });

    runtime.install();
    harness.triggerHost('agent/created', { agent: harness.agent });

    let nextCalled = false;
    const passThrough = await harness.runPreStep(
      {
        turn: 1,
        step: 1,
        messages: [{ id: 'u-0', role: 'user', content: [{ type: 'text', text: 'codex turn' }], source: { kind: 'user' } }],
        signal: new AbortController().signal,
        modelSelection: { provider: 'codex-cli', model: 'gpt-5' },
      },
      async () => {
        nextCalled = true;
        return { kind: 'enter', messages: [{ id: 'u-0', role: 'user', content: [{ type: 'text', text: 'codex turn' }] }] };
      },
    );
    assert.equal(nextCalled, true);
    assert.equal(passThrough.kind, 'enter');
    if (passThrough.kind === 'enter') {
      assert.equal(passThrough.messages.length, 1);
    }

    const turn1Promise = harness.runPreStep(
      {
        turn: 1,
        step: 1,
        messages: [
          { id: 'u-1', role: 'user', content: [{ type: 'text', text: '[FULL_LOOP]' }], source: { kind: 'user' } },
        ],
        signal: new AbortController().signal,
        modelSelection: { provider: 'agy-cli', model: 'gemini-3-pro', reasoningEffort: 'high' },
      },
      async () => ({
        kind: 'enter',
        messages: [
          { id: 'u-1', role: 'user', content: [{ type: 'text', text: '[FULL_LOOP]' }], source: { kind: 'user' } },
          { id: 'rc-1', role: 'user', content: [{ type: 'text', text: 'runtime' }], source: { kind: 'runtime-context' } },
        ],
      }),
    );

    const pendingPerm = await waitFor(() => broker.getSnapshot('dsh-agent-1').permissions[0]);
    assert.equal(pendingPerm.options[0]?.optionId, 'allow-once');
    assert.deepEqual(broker.respond(pendingPerm.requestId, { outcome: 'selected', optionId: 'allow-once' }), { ok: true });

    const turn1Decision = await turn1Promise;
    assert.deepEqual(turn1Decision, { kind: 'enter', messages: [] });

    const assistantMsgs = harness.sessionEvents.filter((e) => e.type === 'assistant/message');
    assert.equal(assistantMsgs.length, 2);
    const finalText = (assistantMsgs[1]!.data.message as { content: Array<{ text: string }> }).content[0]!.text;
    assert.match(finalText, /"outcome":"selected","optionId":"allow-once"/);
    assert.match(finalText, /model=gemini-3-pro;effort=high/);
    assert.ok(harness.sessionEvents.some((e) => e.type === 'tool/call' && e.data.name === 'acp_execute'));
    assert.ok(harness.sessionEvents.some((e) => e.type === 'tool/result'));
    assert.ok(harness.sessionEvents.some((e) => e.type === 'todo/write'));
    assert.ok(harness.streamFrames.some((f) => f.type === 'start' && f.revision === 1));
    assert.ok(harness.streamFrames.some((f) => f.type === 'end'));

    harness.setHasPending(true);
    harness.emitStatus('idle');
    await Promise.resolve();
    assert.equal(harness.getWokeCount(), 1);
    harness.setHasPending(false);

    const turn2Decision = await harness.runPreStep(
      {
        turn: 2,
        step: 1,
        messages: [{ id: 'u-2', role: 'user', content: [{ type: 'text', text: 'follow up' }], source: { kind: 'user' } }],
        signal: new AbortController().signal,
        modelSelection: { provider: 'agy-cli', model: 'gemini-3-flash', reasoningEffort: 'low' },
      },
      async () => ({
        kind: 'enter',
        messages: [{ id: 'u-2', role: 'user', content: [{ type: 'text', text: 'follow up' }], source: { kind: 'user' } }],
      }),
    );
    assert.deepEqual(turn2Decision, { kind: 'enter', messages: [] });

    const abortAc = new AbortController();
    const abortTurn = harness.runPreStep(
      {
        turn: 3,
        step: 1,
        messages: [{ id: 'u-3', role: 'user', content: [{ type: 'text', text: '[ABORT_ON_PERM]' }], source: { kind: 'user' } }],
        signal: abortAc.signal,
        modelSelection: { provider: 'agy-cli', model: 'gemini-3-flash', reasoningEffort: 'low' },
      },
      async () => ({
        kind: 'enter',
        messages: [{ id: 'u-3', role: 'user', content: [{ type: 'text', text: '[ABORT_ON_PERM]' }], source: { kind: 'user' } }],
      }),
    );
    await waitFor(() => broker.getSnapshot('dsh-agent-1').permissions[0]);
    abortAc.abort(new Error('user stopped'));
    await assert.rejects(abortTurn);
    assert.equal(broker.getSnapshot('dsh-agent-1').permissions.length, 0);

    const logs = await waitFor(async () => {
      let rawLog: string;
      try {
        rawLog = await readFile(logFile, 'utf8');
      } catch {
        return undefined;
      }
      const parsed: Array<Record<string, unknown>> = [];
      for (const line of rawLog.split(/\r?\n/)) {
        if (!line.trim()) {
          continue;
        }
        try {
          parsed.push(JSON.parse(line) as Record<string, unknown>);
        } catch {
          return undefined;
        }
      }
      const hasCancel = parsed.some((l) => l.event === 'session/cancel');
      const hasAbortPermResp = parsed.some((l) => l.event === 'permission_response' && l.id === 'perm_abort');
      return hasCancel && hasAbortPermResp ? parsed : undefined;
    });
    const initLog = logs.find((l) => l.event === 'initialize');
    assert.equal(initLog?.hasHooksEnv, false);
    const newLogs = logs.filter((l) => l.event === 'session/new');
    assert.equal(newLogs.length, 1);
    assert.equal(newLogs[0]?.cwd, workspaceDir);
    assert.deepEqual((newLogs[0]?.params as { mcpServers: unknown[] }).mcpServers, []);
    assert.ok(logs.some((l) => l.event === 'session/cancel'));
    const abortPermResp = logs.find((l) => l.event === 'permission_response' && l.id === 'perm_abort');
    assert.ok(abortPermResp);
    assert.deepEqual((abortPermResp.result as { outcome: unknown }).outcome, { outcome: 'cancelled' });
  } finally {
    await runtime.dispose();
    broker.dispose();
    registry.dispose();
    await rm(dir, { recursive: true, force: true });
    await rm(workspaceDir, { recursive: true, force: true });
  }
});
