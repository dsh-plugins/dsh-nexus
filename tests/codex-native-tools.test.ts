import assert from 'node:assert/strict';
import { chmodSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runCodexStreamTurn } from '../src/providers/codex-driver.js';
import type { StreamChunk, ToolCallBlock } from '../src/providers/dsh-llm-types.js';
import { CliSessionManager } from '../src/providers/session-manager.js';
import { StreamChunkChannel } from '../src/providers/stream-emitter.js';

interface RecordedNativeEvent {
  readonly pid: number;
  readonly event: string;
  readonly threadId?: string;
  readonly turnId?: string;
  readonly text?: string;
  readonly rpcId?: string | number;
  readonly callId?: string;
  readonly tool?: string;
  readonly result?: unknown;
  readonly hasBridge?: boolean;
  readonly dynamicTools?: readonly { type: string; name: string; description: string; inputSchema: unknown }[];
  readonly developerInstructions?: string;
}

async function drainChannel(channel: StreamChunkChannel): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = [];
  for await (const chunk of channel) {
    chunks.push(chunk);
  }
  return chunks;
}

function collectText(chunks: readonly StreamChunk[]): string {
  return chunks
    .filter((c): c is Extract<StreamChunk, { type: 'text-delta' }> => c.type === 'text-delta')
    .map((c) => c.text)
    .join('');
}

function collectToolCalls(chunks: readonly StreamChunk[]): ToolCallBlock[] {
  return chunks
    .filter((c): c is Extract<StreamChunk, { type: 'block-end' }> => c.type === 'block-end' && c.block.type === 'tool-call')
    .map((c) => c.block as ToolCallBlock);
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForProcessExit(pid: number, timeoutMs = 3_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return !isProcessAlive(pid);
}

async function readEventLog(logFile: string): Promise<RecordedNativeEvent[]> {
  const raw = await readFile(logFile, 'utf8');
  return raw
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as RecordedNativeEvent);
}

async function createMockNativeCodexScript(dir: string, logFile: string): Promise<string> {
  const fullPath = join(dir, 'mock-codex-native.mjs');
  const script = `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const logFile = ${JSON.stringify(logFile)};
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

let threadSeq = 0;
let turnSeq = 0;
let serverReqId = 0;
let activeThreadId = '';
let dynamicToolNames = [];
let activeScenario = null;
let lastLookupSummary = '';

function logEvent(entry) {
  appendFileSync(logFile, JSON.stringify({ pid: process.pid, ...entry }) + '\\n', 'utf8');
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

function sendToolCall(threadId, turnId, callId, tool, args) {
  const rpcId = serverReqId++;
  logEvent({ event: 'item/tool/call', threadId, turnId, rpcId, callId, tool });
  send({
    jsonrpc: '2.0',
    id: rpcId,
    method: 'item/tool/call',
    params: {
      threadId,
      turnId,
      callId,
      namespace: null,
      tool,
      arguments: args,
    },
  });
  return rpcId;
}

function finishTurn(threadId, turnId, text) {
  if (text) {
    send({
      jsonrpc: '2.0',
      method: 'item/agentMessage/delta',
      params: { threadId, turnId, itemId: 'item_final_' + turnSeq, delta: text },
    });
  }
  send({
    jsonrpc: '2.0',
    method: 'thread/tokenUsage/updated',
    params: {
      threadId,
      tokenUsage: {
        last: {
          inputTokens: 120,
          cachedInputTokens: 40,
          outputTokens: 18,
          reasoningOutputTokens: 3,
        },
      },
    },
  });
  send({
    jsonrpc: '2.0',
    method: 'turn/completed',
    params: { threadId, turn: { id: turnId, status: 'completed' } },
  });
}

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);

  // Response from driver to our ServerRequest (item/tool/call)
  if (msg.id !== undefined && msg.method === undefined) {
    logEvent({
      event: 'tool/reply',
      threadId: activeThreadId,
      turnId: activeScenario?.turnId,
      rpcId: msg.id,
      result: msg.result,
    });

    if (!activeScenario) return;
    if (msg.id === activeScenario.unknownRpcId) {
      activeScenario.unknownReplied = true;
      return;
    }

    const entry = activeScenario.pendingByRpcId.get(msg.id);
    if (!entry) return;
    activeScenario.pendingByRpcId.delete(msg.id);
    activeScenario.replies.set(entry.callId, msg.result);

    if (activeScenario.pendingByRpcId.size > 0) {
      return;
    }

    const sc = activeScenario;

    if (sc.kind === 'parallel') {
      const r1 = sc.replies.get('call_badge_1');
      const r2 = sc.replies.get('call_dept_2');
      const t1 = r1?.contentItems?.find((i) => i.type === 'inputText')?.text || '';
      const t2 = r2?.contentItems?.find((i) => i.type === 'inputText')?.text || '';
      lastLookupSummary = 'Alice:' + t1 + ':' + t2;
      activeScenario = null;
      finishTurn(
        sc.threadId,
        sc.turnId,
        'parallel-done:' + t1 + '|' + t2 + '|unknownOk=' + String(sc.unknownReplied) + '|turn=' + sc.turnId,
      );
      return;
    }

    if (sc.kind === 'multistep' && sc.step === 1) {
      const r1 = sc.replies.get('call_step_1');
      const t1 = r1?.contentItems?.find((i) => i.type === 'inputText')?.text || '';
      sc.step = 2;
      sc.step1Text = t1;
      const rpcId2 = sendToolCall(sc.threadId, sc.turnId, 'call_step_2', 'fetch_badge_card', { token: t1 });
      sc.pendingByRpcId.set(rpcId2, { callId: 'call_step_2' });
      return;
    }

    if (sc.kind === 'multistep' && sc.step === 2) {
      const r2 = sc.replies.get('call_step_2');
      const t2 = r2?.contentItems?.find((i) => i.type === 'inputText')?.text || '';
      const img2 = r2?.contentItems?.find((i) => i.type === 'inputImage')?.imageUrl || '';
      lastLookupSummary = sc.step1Text + '->' + t2;
      activeScenario = null;
      finishTurn(
        sc.threadId,
        sc.turnId,
        'chain-done:' + sc.step1Text + '->' + t2 + '|hasImg=' + String(img2.startsWith('data:image/png;base64,')),
      );
      return;
    }

    if (sc.kind === 'tool_error') {
      const r = sc.replies.get('call_err_1');
      const txt = r?.contentItems?.find((i) => i.type === 'inputText')?.text || '';
      activeScenario = null;
      finishTurn(sc.threadId, sc.turnId, 'error-seen:success=' + String(r?.success) + ';msg=' + txt);
      return;
    }

    if (sc.kind === 'delayed_resume') {
      const r = sc.replies.get('call_wait_1');
      const txt = r?.contentItems?.find((i) => i.type === 'inputText')?.text || '';
      activeScenario = null;
      finishTurn(sc.threadId, sc.turnId, 'approved:' + txt + '|turn=' + sc.turnId);
      return;
    }

    if (sc.kind === 'abort_on_resume') {
      send({
        jsonrpc: '2.0',
        method: 'item/agentMessage/delta',
        params: { threadId: sc.threadId, turnId: sc.turnId, itemId: 'item_resume_abort', delta: 'resuming-' },
      });
      // Stay open until turn/interrupt arrives
      return;
    }
    return;
  }

  if (msg.method === 'initialize') {
    logEvent({ event: 'initialize' });
    send({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'codex-native-mock' } } });
    return;
  }

  if (msg.method === 'initialized') {
    return;
  }

  if (msg.method === 'thread/start') {
    threadSeq += 1;
    activeThreadId = 'thr_nat_' + process.pid + '_' + threadSeq;
    const dynTools = Array.isArray(msg.params?.dynamicTools) ? msg.params.dynamicTools : [];
    dynamicToolNames = dynTools.map((t) => t.name);
    logEvent({
      event: 'thread/start',
      threadId: activeThreadId,
      hasBridge: Boolean(msg.params?.config?.mcp_servers?.dsh_bridge),
      dynamicTools: dynTools,
      developerInstructions: msg.params?.developerInstructions,
    });
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { thread: { id: activeThreadId }, model: msg.params?.model },
    });
    return;
  }

  if (msg.method === 'turn/start') {
    turnSeq += 1;
    const turnId = 'turn_nat_' + process.pid + '_' + turnSeq;
    const threadId = msg.params?.threadId || activeThreadId;
    const text = msg.params?.input?.[0]?.text || '';
    logEvent({ event: 'turn/start', threadId, turnId, text });

    send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: turnId } } });
    send({ jsonrpc: '2.0', method: 'turn/started', params: { threadId, turn: { id: turnId } } });

    if (text.includes('[PARALLEL_TOOLS]')) {
      const badgeToolName = dynamicToolNames.find((n) => n.includes('lookup_badge')) || 'lookup_badge';
      const deptToolName = dynamicToolNames.find((n) => n.includes('lookup_dept')) || 'lookup_dept';
      activeScenario = {
        kind: 'parallel',
        threadId,
        turnId,
        pendingByRpcId: new Map(),
        replies: new Map(),
        unknownRpcId: -1,
        unknownReplied: false,
      };
      // First send an unknown tool call to verify driver replies success:false without suspending
      activeScenario.unknownRpcId = sendToolCall(threadId, turnId, 'call_unknown_0', 'non_existent_tool', {});
      // Then emit commentary + 2 parallel valid calls 5ms apart
      send({
        jsonrpc: '2.0',
        method: 'item/agentMessage/delta',
        params: { threadId, turnId, itemId: 'item_pre_1', delta: 'Looking up badge and dept.' },
      });
      const rpcId1 = sendToolCall(threadId, turnId, 'call_badge_1', badgeToolName, { employee: 'Alice' });
      activeScenario.pendingByRpcId.set(rpcId1, { callId: 'call_badge_1' });
      setTimeout(() => {
        const rpcId2 = sendToolCall(threadId, turnId, 'call_dept_2', deptToolName, { employee: 'Alice' });
        activeScenario.pendingByRpcId.set(rpcId2, { callId: 'call_dept_2' });
      }, 5);
      return;
    }

    if (text.includes('[MULTISTEP_CHAIN]')) {
      activeScenario = {
        kind: 'multistep',
        step: 1,
        step1Text: '',
        threadId,
        turnId,
        pendingByRpcId: new Map(),
        replies: new Map(),
      };
      const rpcId1 = sendToolCall(threadId, turnId, 'call_step_1', 'lookup_token', { user: 'Bob' });
      activeScenario.pendingByRpcId.set(rpcId1, { callId: 'call_step_1' });
      return;
    }

    if (text.includes('[TOOL_ERROR_FLOW]')) {
      activeScenario = {
        kind: 'tool_error',
        threadId,
        turnId,
        pendingByRpcId: new Map(),
        replies: new Map(),
      };
      const rpcId1 = sendToolCall(threadId, turnId, 'call_err_1', 'run_check', { target: 'db' });
      activeScenario.pendingByRpcId.set(rpcId1, { callId: 'call_err_1' });
      return;
    }

    if (text.includes('[DELAYED_RESUME]')) {
      activeScenario = {
        kind: 'delayed_resume',
        threadId,
        turnId,
        pendingByRpcId: new Map(),
        replies: new Map(),
      };
      const rpcId1 = sendToolCall(threadId, turnId, 'call_wait_1', 'approve_action', { action: 'deploy' });
      activeScenario.pendingByRpcId.set(rpcId1, { callId: 'call_wait_1' });
      return;
    }

    if (text.includes('[EXIT_WHILE_SUSPENDED]')) {
      activeScenario = {
        kind: 'exit_gap',
        threadId,
        turnId,
        pendingByRpcId: new Map(),
        replies: new Map(),
      };
      const rpcId1 = sendToolCall(threadId, turnId, 'call_crash_1', 'side_effect_op', { amount: 100 });
      activeScenario.pendingByRpcId.set(rpcId1, { callId: 'call_crash_1' });
      // Crash after Turn 1A finishes and enters gap
      setTimeout(() => process.exit(42), 120);
      return;
    }

    if (text.includes('[PREMATURE_COMPLETE_WHILE_SUSPENDED]')) {
      activeScenario = {
        kind: 'premature_complete_gap',
        threadId,
        turnId,
        pendingByRpcId: new Map(),
        replies: new Map(),
      };
      const rpcId1 = sendToolCall(threadId, turnId, 'call_premature_1', 'side_effect_op', { amount: 200 });
      activeScenario.pendingByRpcId.set(rpcId1, { callId: 'call_premature_1' });
      // Send premature turn/completed while suspended in gap
      setTimeout(() => {
        activeScenario = null;
        send({
          jsonrpc: '2.0',
          method: 'turn/completed',
          params: { threadId, turn: { id: turnId, status: 'failed', error: { message: 'upstream dropped' } } },
        });
      }, 120);
      return;
    }

    if (text.includes('[ABORT_ON_RESUME]')) {
      activeScenario = {
        kind: 'abort_on_resume',
        threadId,
        turnId,
        pendingByRpcId: new Map(),
        replies: new Map(),
      };
      const rpcId1 = sendToolCall(threadId, turnId, 'call_abort_1', 'slow_tool', { id: 1 });
      activeScenario.pendingByRpcId.set(rpcId1, { callId: 'call_abort_1' });
      return;
    }

    if (text.includes('[ASK_SUMMARY]')) {
      finishTurn(threadId, turnId, 'summary=' + lastLookupSummary);
      return;
    }

    finishTurn(threadId, turnId, 'echo:' + text);
    return;
  }

  if (msg.method === 'turn/interrupt') {
    logEvent({ event: 'turn/interrupt', threadId: msg.params?.threadId, turnId: msg.params?.turnId });
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    if (activeScenario && activeScenario.turnId === msg.params?.turnId) {
      const sc = activeScenario;
      activeScenario = null;
      send({
        jsonrpc: '2.0',
        method: 'turn/completed',
        params: { threadId: sc.threadId, turn: { id: sc.turnId, status: 'interrupted' } },
      });
    }
  }
});
`;
  await writeFile(fullPath, script, 'utf8');
  chmodSync(fullPath, 0o755);
  return fullPath;
}

test('Codex native dynamicTools handles parallel item/tool/call, reverse-order tool-resume on same PID/thread/turn, and Turn 2 continue', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nexus-codex-native-par-'));
  const logFile = join(dir, 'events.jsonl');
  const sessionManager = new CliSessionManager({ maxSessions: 4, idleTtlMs: 60_000 });

  const tools = [
    {
      name: 'corp.lookup_badge',
      description: 'Look up employee badge code',
      parameters: { type: 'object', properties: { employee: { type: 'string' } }, required: ['employee'] },
    },
    {
      name: 'lookup_dept',
      description: 'Look up employee department',
      parameters: { type: 'object', properties: { employee: { type: 'string' } }, required: ['employee'] },
    },
  ];

  try {
    const codexScript = await createMockNativeCodexScript(dir, logFile);

    // Turn 1A: triggers unknown tool (auto-rejected) + 2 parallel valid tools
    const ch1a = new StreamChunkChannel();
    await runCodexStreamTurn(
      {
        provider: 'codex-cli',
        model: 'gpt-5.4',
        sessionId: 'sess-par',
        system: 'You are a helpful assistant.',
        messages: [{ role: 'user', content: '[PARALLEL_TOOLS] Look up Alice' }],
        tools,
      },
      codexScript,
      15_000,
      ch1a,
      { sessionManager },
    );
    const chunks1a = await drainChannel(ch1a);
    const text1a = collectText(chunks1a);
    const calls1a = collectToolCalls(chunks1a);

    assert.equal(text1a, 'Looking up badge and dept.');
    assert.deepEqual(chunks1a.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } });
    assert.equal(calls1a.length, 2, 'must coalesce both parallel tool calls into one batch');
    assert.deepEqual(
      calls1a.map((c) => ({ id: c.id, name: c.name, args: JSON.parse(c.arguments) })),
      [
        { id: 'call_badge_1', name: 'corp.lookup_badge', args: { employee: 'Alice' } },
        { id: 'call_dept_2', name: 'lookup_dept', args: { employee: 'Alice' } },
      ],
    );

    const eventsAfter1a = await readEventLog(logFile);
    const threadStart = eventsAfter1a.find((e) => e.event === 'thread/start')!;
    assert.equal(threadStart.hasBridge, false, 'native dynamicTools must NOT start BridgeToolServer');
    assert.equal(threadStart.dynamicTools?.length, 2);
    assert.equal(threadStart.dynamicTools?.[0].type, 'function');
    assert.ok(
      threadStart.developerInstructions?.includes('[DSH Runtime Tools]'),
      'should use native tool directive',
    );
    assert.ok(
      !threadStart.developerInstructions?.includes('[DSH Runtime Tool Bridge]'),
      'must not include legacy handoff bridge directive',
    );
    assert.equal(
      eventsAfter1a.filter((e) => e.event === 'turn/interrupt').length,
      0,
      'Turn 1A must NOT send turn/interrupt',
    );
    const unknownReply = eventsAfter1a.find((e) => e.event === 'tool/reply' && e.rpcId === 0);
    assert.deepEqual(unknownReply?.result, {
      contentItems: [{ type: 'inputText', text: 'Unknown tool' }],
      success: false,
    });

    const firstTurn = eventsAfter1a.find((e) => e.event === 'turn/start')!;
    assert.equal(isProcessAlive(firstTurn.pid), true);

    // Turn 1B: supply tool results in REVERSE order (call_dept_2 first, then call_badge_1)
    const assistantMsg1a = {
      role: 'assistant' as const,
      content: [
        { type: 'text' as const, text: text1a },
        ...calls1a,
      ],
    };
    const toolMsg2 = {
      role: 'tool' as const,
      toolCallId: 'call_dept_2',
      content: '{"dept":"Robotics"}',
    };
    const toolMsg1 = {
      role: 'tool' as const,
      source: { kind: 'tool-result', callId: 'call_badge_1' },
      content: [{ type: 'text' as const, text: '{"badge":"BADGE-9942"}' }],
    };

    const ch1b = new StreamChunkChannel();
    await runCodexStreamTurn(
      {
        provider: 'codex-cli',
        model: 'gpt-5.4',
        sessionId: 'sess-par',
        system: 'You are a helpful assistant.',
        messages: [
          { role: 'user', content: '[PARALLEL_TOOLS] Look up Alice' },
          assistantMsg1a,
          toolMsg2,
          toolMsg1,
        ],
        tools,
      },
      codexScript,
      15_000,
      ch1b,
      { sessionManager },
    );
    const chunks1b = await drainChannel(ch1b);
    const text1b = collectText(chunks1b);
    assert.deepEqual(chunks1b.at(-1), { type: 'finish', reason: { kind: 'stop' } });
    assert.equal(
      text1b,
      `parallel-done:{"badge":"BADGE-9942"}|{"dept":"Robotics"}|unknownOk=true|turn=${firstTurn.turnId}`,
    );

    const eventsAfter1b = await readEventLog(logFile);
    assert.equal(
      eventsAfter1b.filter((e) => e.event === 'turn/start').length,
      1,
      'tool-resume must stay inside the SAME Codex turn without calling turn/start again',
    );
    assert.equal(sessionManager.getStats().toolResumes, 1);

    // Turn 2: normal incremental continuation on the SAME PID & threadId
    const ch2 = new StreamChunkChannel();
    await runCodexStreamTurn(
      {
        provider: 'codex-cli',
        model: 'gpt-5.4',
        sessionId: 'sess-par',
        system: 'You are a helpful assistant.',
        messages: [
          { role: 'user', content: '[PARALLEL_TOOLS] Look up Alice' },
          assistantMsg1a,
          toolMsg2,
          toolMsg1,
          { role: 'assistant', content: text1b },
          { role: 'user', content: '[ASK_SUMMARY] What did we look up?' },
        ],
        tools,
      },
      codexScript,
      15_000,
      ch2,
      { sessionManager },
    );
    const chunks2 = await drainChannel(ch2);
    assert.deepEqual(chunks2.at(-1), { type: 'finish', reason: { kind: 'stop' } });
    assert.equal(collectText(chunks2), 'summary=Alice:{"badge":"BADGE-9942"}:{"dept":"Robotics"}');

    const eventsAfter2 = await readEventLog(logFile);
    const turnStarts = eventsAfter2.filter((e) => e.event === 'turn/start');
    assert.equal(turnStarts.length, 2);
    assert.equal(turnStarts[1].pid, firstTurn.pid);
    assert.equal(turnStarts[1].threadId, firstTurn.threadId);
    assert.equal(turnStarts[1].text, '[ASK_SUMMARY] What did we look up?');

    const stats = sessionManager.getStats();
    assert.equal(stats.coldStarts, 1);
    assert.equal(stats.toolResumes, 1);
    assert.equal(stats.hits, 1);
    assert.equal(stats.rebuilds, 0);

    await sessionManager.disposeAll();
    assert.equal(await waitForProcessExit(firstTurn.pid), true);
  } finally {
    await sessionManager.disposeAll();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Codex native dynamicTools supports multi-step chained tool calls and inputImage attachments in one turn', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nexus-codex-native-chain-'));
  const logFile = join(dir, 'events.jsonl');
  const imgFile = join(dir, 'badge.png');
  await writeFile(imgFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

  const sessionManager = new CliSessionManager({ maxSessions: 4, idleTtlMs: 60_000 });
  const tools = [
    { name: 'lookup_token', description: 'Lookup token', parameters: { type: 'object', properties: {} } },
    { name: 'fetch_badge_card', description: 'Fetch badge card', parameters: { type: 'object', properties: {} } },
  ];

  try {
    const codexScript = await createMockNativeCodexScript(dir, logFile);

    // Step 1A -> call_step_1
    const ch1a = new StreamChunkChannel();
    await runCodexStreamTurn(
      {
        provider: 'codex-cli',
        model: 'gpt-5.4',
        sessionId: 'sess-chain',
        messages: [{ role: 'user', content: '[MULTISTEP_CHAIN] Fetch Bob card' }],
        tools,
      },
      codexScript,
      15_000,
      ch1a,
      { sessionManager },
    );
    const chunks1a = await drainChannel(ch1a);
    const calls1a = collectToolCalls(chunks1a);
    assert.deepEqual(chunks1a.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } });
    assert.deepEqual(calls1a.map((c) => c.id), ['call_step_1']);

    // Step 1B -> return token -> model triggers call_step_2
    const msgA1 = { role: 'assistant' as const, content: [...calls1a] };
    const msgT1 = { role: 'tool' as const, toolCallId: 'call_step_1', content: 'TOK-77' };
    const ch1b = new StreamChunkChannel();
    await runCodexStreamTurn(
      {
        provider: 'codex-cli',
        model: 'gpt-5.4',
        sessionId: 'sess-chain',
        messages: [{ role: 'user', content: '[MULTISTEP_CHAIN] Fetch Bob card' }, msgA1, msgT1],
        tools,
      },
      codexScript,
      15_000,
      ch1b,
      { sessionManager },
    );
    const chunks1b = await drainChannel(ch1b);
    const calls1b = collectToolCalls(chunks1b);
    assert.deepEqual(chunks1b.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } });
    assert.deepEqual(calls1b.map((c) => c.id), ['call_step_2']);

    // Step 1C -> return text + local image attachment -> final answer
    const msgA2 = { role: 'assistant' as const, content: [...calls1b] };
    const msgT2 = {
      role: 'tool' as const,
      toolCallId: 'call_step_2',
      content: [
        { type: 'text' as const, text: 'CARD-OK' },
        { type: 'image' as const, attachment: { path: imgFile, mediaType: 'image/png' } },
      ],
    };
    const ch1c = new StreamChunkChannel();
    await runCodexStreamTurn(
      {
        provider: 'codex-cli',
        model: 'gpt-5.4',
        sessionId: 'sess-chain',
        messages: [
          { role: 'user', content: '[MULTISTEP_CHAIN] Fetch Bob card' },
          msgA1,
          msgT1,
          msgA2,
          msgT2,
        ],
        tools,
      },
      codexScript,
      15_000,
      ch1c,
      { sessionManager },
    );
    const chunks1c = await drainChannel(ch1c);
    assert.deepEqual(chunks1c.at(-1), { type: 'finish', reason: { kind: 'stop' } });
    assert.equal(collectText(chunks1c), 'chain-done:TOK-77->CARD-OK|hasImg=true');

    const events = await readEventLog(logFile);
    assert.equal(events.filter((e) => e.event === 'turn/start').length, 1);
    assert.equal(events.filter((e) => e.event === 'thread/start').length, 1);
    assert.equal(sessionManager.getStats().toolResumes, 2);

    const pid = events.find((e) => e.event === 'turn/start')!.pid;
    await sessionManager.disposeAll();
    assert.equal(await waitForProcessExit(pid), true);
  } finally {
    await sessionManager.disposeAll();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Codex native dynamicTools maps tool isError=true to success=false and completes cleanly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nexus-codex-native-err-'));
  const logFile = join(dir, 'events.jsonl');
  const sessionManager = new CliSessionManager({ maxSessions: 4, idleTtlMs: 60_000 });
  const tools = [{ name: 'run_check', description: 'Check', parameters: { type: 'object', properties: {} } }];

  try {
    const codexScript = await createMockNativeCodexScript(dir, logFile);

    const ch1 = new StreamChunkChannel();
    await runCodexStreamTurn(
      {
        provider: 'codex-cli',
        model: 'gpt-5.4',
        sessionId: 'sess-err',
        messages: [{ role: 'user', content: '[TOOL_ERROR_FLOW]' }],
        tools,
      },
      codexScript,
      15_000,
      ch1,
      { sessionManager },
    );
    const calls = collectToolCalls(await drainChannel(ch1));
    assert.equal(calls.length, 1);

    const ch2 = new StreamChunkChannel();
    await runCodexStreamTurn(
      {
        provider: 'codex-cli',
        model: 'gpt-5.4',
        sessionId: 'sess-err',
        messages: [
          { role: 'user', content: '[TOOL_ERROR_FLOW]' },
          { role: 'assistant', content: [...calls] },
          { role: 'tool', toolCallId: calls[0].id, isError: true, content: 'permission denied' },
        ],
        tools,
      },
      codexScript,
      15_000,
      ch2,
      { sessionManager },
    );
    const chunks2 = await drainChannel(ch2);
    assert.deepEqual(chunks2.at(-1), { type: 'finish', reason: { kind: 'stop' } });
    assert.equal(collectText(chunks2), 'error-seen:success=false;msg=permission denied');
    assert.equal(sessionManager.getStats().activeSessions, 1);

    const pid = (await readEventLog(logFile)).find((e) => e.event === 'turn/start')!.pid;
    await sessionManager.disposeAll();
    assert.equal(await waitForProcessExit(pid), true);
  } finally {
    await sessionManager.disposeAll();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Codex native dynamicTools supports delayed human-approval resume and fails explicitly without rerunning on gap exit, premature completion, abort, or dispose', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nexus-codex-native-edge-'));
  const logFile = join(dir, 'events.jsonl');
  const sessionManager = new CliSessionManager({ maxSessions: 4, idleTtlMs: 60_000 });
  const tools = [
    { name: 'approve_action', description: 'Approve', parameters: { type: 'object', properties: {} } },
    { name: 'side_effect_op', description: 'Side effect', parameters: { type: 'object', properties: {} } },
    { name: 'slow_tool', description: 'Slow', parameters: { type: 'object', properties: {} } },
  ];

  try {
    const codexScript = await createMockNativeCodexScript(dir, logFile);

    // 1) Delayed resume (simulating human approval wait)
    const chWait1 = new StreamChunkChannel();
    await runCodexStreamTurn(
      {
        provider: 'codex-cli',
        model: 'gpt-5.4',
        sessionId: 'sess-delay',
        messages: [{ role: 'user', content: '[DELAYED_RESUME]' }],
        tools,
      },
      codexScript,
      15_000,
      chWait1,
      { sessionManager },
    );
    const waitCalls = collectToolCalls(await drainChannel(chWait1));
    assert.equal(waitCalls.length, 1);

    // Simulate user taking 250ms to approve
    await new Promise((r) => setTimeout(r, 250));

    const chWait2 = new StreamChunkChannel();
    await runCodexStreamTurn(
      {
        provider: 'codex-cli',
        model: 'gpt-5.4',
        sessionId: 'sess-delay',
        messages: [
          { role: 'user', content: '[DELAYED_RESUME]' },
          { role: 'assistant', content: [...waitCalls] },
          { role: 'tool', toolCallId: waitCalls[0].id, content: 'human-ok' },
        ],
        tools,
      },
      codexScript,
      15_000,
      chWait2,
      { sessionManager },
    );
    const chunksWait2 = await drainChannel(chWait2);
    assert.deepEqual(chunksWait2.at(-1), { type: 'finish', reason: { kind: 'stop' } });
    assert.match(collectText(chunksWait2), /^approved:human-ok\|turn=/);
    await sessionManager.invalidateSession('codex-cli', 'sess-delay');

    // 2) CLI exits during suspended gap -> must return TRANSPORT error and NEVER rerun side_effect_op
    const chExit1 = new StreamChunkChannel();
    await runCodexStreamTurn(
      {
        provider: 'codex-cli',
        model: 'gpt-5.4',
        sessionId: 'sess-exit-gap',
        messages: [{ role: 'user', content: '[EXIT_WHILE_SUSPENDED]' }],
        tools,
      },
      codexScript,
      15_000,
      chExit1,
      { sessionManager },
    );
    const exitCalls = collectToolCalls(await drainChannel(chExit1));
    assert.equal(exitCalls.length, 1);
    const exitTurnBefore = (await readEventLog(logFile)).filter(
      (e) => e.event === 'turn/start' && e.text?.includes('[EXIT_WHILE_SUSPENDED]'),
    );
    assert.equal(exitTurnBefore.length, 1);
    assert.equal(await waitForProcessExit(exitTurnBefore[0].pid), true, 'mock CLI should exit during gap');

    const chExit2 = new StreamChunkChannel();
    await runCodexStreamTurn(
      {
        provider: 'codex-cli',
        model: 'gpt-5.4',
        sessionId: 'sess-exit-gap',
        messages: [
          { role: 'user', content: '[EXIT_WHILE_SUSPENDED]' },
          { role: 'assistant', content: [...exitCalls] },
          { role: 'tool', toolCallId: exitCalls[0].id, content: 'charged-100' },
        ],
        tools,
      },
      codexScript,
      15_000,
      chExit2,
      { sessionManager },
    );
    const chunksExit2 = await drainChannel(chExit2);
    const finishExit2 = chunksExit2.at(-1) as Extract<StreamChunk, { type: 'finish' }>;
    assert.equal(finishExit2.reason.kind, 'error');
    if (finishExit2.reason.kind === 'error') {
      assert.equal(finishExit2.reason.failure.code, 'TRANSPORT');
    }
    const exitTurnsAfter = (await readEventLog(logFile)).filter(
      (e) => e.event === 'turn/start' && e.text?.includes('[EXIT_WHILE_SUSPENDED]'),
    );
    assert.equal(exitTurnsAfter.length, 1, 'must NOT spawn a new process or rerun side-effecting turn');
    assert.equal(sessionManager.getStats().activeSessions, 0);

    // 3) Premature turn/completed during suspended gap -> must return TRANSPORT error and NOT rerun
    const chPrem1 = new StreamChunkChannel();
    await runCodexStreamTurn(
      {
        provider: 'codex-cli',
        model: 'gpt-5.4',
        sessionId: 'sess-premature',
        messages: [{ role: 'user', content: '[PREMATURE_COMPLETE_WHILE_SUSPENDED]' }],
        tools,
      },
      codexScript,
      15_000,
      chPrem1,
      { sessionManager },
    );
    const premCalls = collectToolCalls(await drainChannel(chPrem1));
    assert.equal(premCalls.length, 1);
    const premTurn = (await readEventLog(logFile)).filter(
      (e) => e.event === 'turn/start' && e.text?.includes('[PREMATURE_COMPLETE_WHILE_SUSPENDED]'),
    )[0]!;

    // Wait for premature turn/completed to arrive during the gap
    await new Promise((r) => setTimeout(r, 200));

    const chPrem2 = new StreamChunkChannel();
    await runCodexStreamTurn(
      {
        provider: 'codex-cli',
        model: 'gpt-5.4',
        sessionId: 'sess-premature',
        messages: [
          { role: 'user', content: '[PREMATURE_COMPLETE_WHILE_SUSPENDED]' },
          { role: 'assistant', content: [...premCalls] },
          { role: 'tool', toolCallId: premCalls[0].id, content: 'charged-200' },
        ],
        tools,
      },
      codexScript,
      15_000,
      chPrem2,
      { sessionManager },
    );
    const chunksPrem2 = await drainChannel(chPrem2);
    const finishPrem2 = chunksPrem2.at(-1) as Extract<StreamChunk, { type: 'finish' }>;
    assert.equal(finishPrem2.reason.kind, 'error');
    if (finishPrem2.reason.kind === 'error') {
      assert.equal(finishPrem2.reason.failure.code, 'TRANSPORT');
    }
    assert.equal(await waitForProcessExit(premTurn.pid), true, 'dirty session process must be disposed');
    assert.equal(sessionManager.getStats().activeSessions, 0);

    // 4) Abort mid tool-resume -> sends turn/interrupt and kills worker
    const chAbort1 = new StreamChunkChannel();
    await runCodexStreamTurn(
      {
        provider: 'codex-cli',
        model: 'gpt-5.4',
        sessionId: 'sess-abort-resume',
        messages: [{ role: 'user', content: '[ABORT_ON_RESUME]' }],
        tools,
      },
      codexScript,
      15_000,
      chAbort1,
      { sessionManager },
    );
    const abortCalls = collectToolCalls(await drainChannel(chAbort1));
    const abortTurn = (await readEventLog(logFile)).filter(
      (e) => e.event === 'turn/start' && e.text?.includes('[ABORT_ON_RESUME]'),
    )[0]!;

    const ac = new AbortController();
    const chAbort2 = new StreamChunkChannel();
    const abortPromise = runCodexStreamTurn(
      {
        provider: 'codex-cli',
        model: 'gpt-5.4',
        sessionId: 'sess-abort-resume',
        signal: ac.signal,
        messages: [
          { role: 'user', content: '[ABORT_ON_RESUME]' },
          { role: 'assistant', content: [...abortCalls] },
          { role: 'tool', toolCallId: abortCalls[0].id, content: 'ok' },
        ],
        tools,
      },
      codexScript,
      15_000,
      chAbort2,
      { sessionManager },
    );
    setTimeout(() => ac.abort(), 80);
    await abortPromise;
    const chunksAbort2 = await drainChannel(chAbort2);
    assert.equal((chunksAbort2.at(-1) as { reason: { kind: string } }).reason.kind, 'aborted');
    assert.equal(await waitForProcessExit(abortTurn.pid), true);
    assert.equal(sessionManager.getStats().activeSessions, 0);

    const interruptEvents = (await readEventLog(logFile)).filter(
      (e) => e.event === 'turn/interrupt' && e.turnId === abortTurn.turnId,
    );
    assert.equal(interruptEvents.length, 1, 'abort during tool-resume must send turn/interrupt');

    // 5) disposeAll() while suspended with pendingDynamicCalls -> sends turn/interrupt and kills worker
    const chDisp = new StreamChunkChannel();
    await runCodexStreamTurn(
      {
        provider: 'codex-cli',
        model: 'gpt-5.4',
        sessionId: 'sess-dispose-suspended',
        messages: [{ role: 'user', content: '[DELAYED_RESUME]' }],
        tools,
      },
      codexScript,
      15_000,
      chDisp,
      { sessionManager },
    );
    await drainChannel(chDisp);
    const dispTurn = (await readEventLog(logFile))
      .filter((e) => e.event === 'turn/start' && e.text?.includes('[DELAYED_RESUME]'))
      .at(-1)!;
    assert.equal(isProcessAlive(dispTurn.pid), true);

    await sessionManager.disposeAll();
    assert.equal(await waitForProcessExit(dispTurn.pid), true, 'disposeAll must kill suspended worker');
    const dispInterrupts = (await readEventLog(logFile)).filter(
      (e) => e.event === 'turn/interrupt' && e.turnId === dispTurn.turnId,
    );
    assert.equal(dispInterrupts.length, 1, 'dispose while suspended must send turn/interrupt');
  } finally {
    await sessionManager.disposeAll();
    await rm(dir, { recursive: true, force: true });
  }
});
