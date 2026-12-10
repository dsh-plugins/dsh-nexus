import assert from 'node:assert/strict';
import { chmodSync, existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runAgyStreamTurn } from '../src/providers/agy-driver.js';
import type { RequestMessage, StreamChunk, ToolCallBlock, ToolSchema } from '../src/providers/dsh-llm-types.js';
import { CliSessionManager } from '../src/providers/session-manager.js';
import { StreamChunkChannel } from '../src/providers/stream-emitter.js';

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
    .filter(
      (c): c is Extract<StreamChunk, { type: 'block-end' }> & { block: ToolCallBlock } =>
        c.type === 'block-end' && c.block.type === 'tool-call',
    )
    .map((c) => c.block);
}

async function createMockScript(dir: string, filename: string, body: string): Promise<string> {
  const fullPath = join(dir, filename);
  await writeFile(fullPath, `#!/usr/bin/env node\n${body.trimStart()}`, 'utf8');
  chmodSync(fullPath, 0o755);
  return fullPath;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForProcessExit(pid: number, timeoutMs = 2_500): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 30));
  }
  return !isPidAlive(pid);
}

interface MockEventLog {
  pid: number;
  sessionId?: string;
  event: string;
  cwd?: string;
  prompt?: string;
  toolName?: string;
  mcpResult?: {
    content?: Array<{ type: string; text?: string }>;
    isError?: boolean;
  };
}

async function readEventLogs(logFile: string): Promise<MockEventLog[]> {
  if (!existsSync(logFile)) return [];
  const raw = await readFile(logFile, 'utf8');
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as MockEventLog);
}

function buildMockAgyNativeToolsScript(logFile: string): string {
  return `
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const logFile = ${JSON.stringify(logFile)};
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

let sessionCounter = 0;
let currentSessionId = '';
let promptCount = 0;
let bridgeUrl = '';
let bridgeToken = '';
let activePromptId = null;
let lastSummary = '';

function logEvent(entry) {
  appendFileSync(logFile, JSON.stringify({ pid: process.pid, ...entry }) + '\\n', 'utf8');
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

async function callMcpTool(rpcId, name, args, abortSignal) {
  const res = await fetch(bridgeUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + bridgeToken,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: rpcId,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
    signal: abortSignal,
  });
  const body = await res.json();
  logEvent({
    event: 'mcp_tool_response',
    sessionId: currentSessionId,
    toolName: name,
    mcpResult: body.result,
  });
  return body.result;
}

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);

  if (msg.method === 'initialize') {
    logEvent({ event: 'initialize', cwd: process.cwd() });
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { promptCapabilities: { image: true }, sessionCapabilities: {} },
      },
    });
    return;
  }

  if (msg.method === 'session/new') {
    sessionCounter += 1;
    currentSessionId = 'acp_p2_' + process.pid + '_' + sessionCounter;
    const srv = (msg.params?.mcpServers || [])[0];
    if (srv) {
      bridgeUrl = srv.url;
      bridgeToken = (srv.headers?.[0]?.value || '').replace(/^Bearer\\s+/i, '');
    }
    logEvent({ event: 'session/new', sessionId: currentSessionId, cwd: msg.params?.cwd || process.cwd() });
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: currentSessionId,
        configOptions: [
          {
            id: 'model',
            category: 'model',
            currentValue: 'gemini-3-flash',
            options: [{ value: 'gemini-3-flash', name: 'Gemini 3 Flash' }],
          },
        ],
      },
    });
    return;
  }

  if (msg.method === 'session/cancel') {
    logEvent({ event: 'session/cancel', sessionId: msg.params?.sessionId });
    if (activePromptId !== null) {
      const idToFinish = activePromptId;
      activePromptId = null;
      send({ jsonrpc: '2.0', id: idToFinish, result: { stopReason: 'cancelled' } });
    }
    return;
  }

  if (msg.method === 'session/prompt') {
    promptCount += 1;
    activePromptId = msg.id;
    const text = msg.params?.prompt?.[0]?.text || '';
    logEvent({ event: 'session/prompt', sessionId: msg.params?.sessionId, prompt: text });

    void (async () => {
      try {
        if (text.includes('[PARALLEL_TWO]')) {
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { update: { sessionUpdate: 'agent_message_chunk', content: { text: 'Calling both tools.' } } },
          });
          const [resA, resB] = await Promise.all([
            callMcpTool(101, 'fetch_alpha', { key: 'a' }),
            callMcpTool(102, 'fetch_beta', { key: 'b' }),
          ]);
          const valA = resA?.content?.[0]?.text || '';
          const valB = resB?.content?.[0]?.text || '';
          lastSummary = 'alpha=' + valA + ';beta=' + valB;
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { update: { sessionUpdate: 'agent_message_chunk', content: { text: 'FINAL:' + lastSummary } } },
          });
          if (activePromptId === msg.id) {
            activePromptId = null;
            send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                stopReason: 'end_turn',
                usage: {
                  inputTokens: 120,
                  outputTokens: 45,
                  cachedReadTokens: 60,
                  thoughtTokens: 10,
                  totalTokens: 235,
                },
              },
            });
          }
          return;
        }

        if (text.includes('[MULTI_STEP_CHAIN]')) {
          const r1 = await callMcpTool(201, 'step_one', { seed: 'S1' });
          const t1 = r1?.content?.[0]?.text || '';
          const r2 = await callMcpTool(202, 'step_two', { fromStepOne: t1 });
          const t2 = r2?.content?.[0]?.text || '';
          lastSummary = 'chain:' + t1 + '->' + t2;
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { update: { sessionUpdate: 'agent_message_chunk', content: { text: lastSummary } } },
          });
          if (activePromptId === msg.id) {
            activePromptId = null;
            send({
              jsonrpc: '2.0',
              id: msg.id,
              result: { stopReason: 'end_turn', usage: { inputTokens: 90, outputTokens: 20, totalTokens: 110 } },
            });
          }
          return;
        }

        if (text.includes('[TOOL_ERROR_FLOW]')) {
          const rErr = await callMcpTool(301, 'risky_tool', { path: '/etc/shadow' });
          const errText = rErr?.content?.[0]?.text || '';
          const isErr = Boolean(rErr?.isError);
          const reply = 'handled_error=' + String(isErr) + ';detail=' + errText;
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { update: { sessionUpdate: 'agent_message_chunk', content: { text: reply } } },
          });
          if (activePromptId === msg.id) {
            activePromptId = null;
            send({
              jsonrpc: '2.0',
              id: msg.id,
              result: { stopReason: 'end_turn', usage: { inputTokens: 50, outputTokens: 15, totalTokens: 65 } },
            });
          }
          return;
        }

        if (text.includes('[DISCONNECT_DURING_SUSPEND]')) {
          const ac = new AbortController();
          setTimeout(() => {
            logEvent({ event: 'mock_abort_mcp_fetch', sessionId: currentSessionId });
            ac.abort();
          }, 160);
          try {
            await callMcpTool(401, 'fetch_alpha', { key: 'disconnect' }, ac.signal);
          } catch {
            // Expected abort from mock client disconnecting
          }
          return;
        }

        if (text.includes('[SUSPEND_AND_HOLD]')) {
          await callMcpTool(501, 'fetch_alpha', { key: 'hold' });
          // After tool resume, hold without finishing so caller can trigger abort
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { update: { sessionUpdate: 'agent_message_chunk', content: { text: 'resumed-waiting...' } } },
          });
          return;
        }

        // Normal follow-up turn
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { text: 'FOLLOWUP:pid=' + process.pid + ';sid=' + currentSessionId + ';promptCount=' + promptCount + ';mem=' + lastSummary },
            },
          },
        });
        if (activePromptId === msg.id) {
          activePromptId = null;
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: { stopReason: 'end_turn', usage: { inputTokens: 30, outputTokens: 12, totalTokens: 42 } },
          });
        }
      } catch (err) {
        logEvent({ event: 'mock_error', sessionId: currentSessionId, prompt: String(err) });
      }
    })();
  }
});
`;
}

const TEST_TOOLS: ToolSchema[] = [
  { name: 'fetch_alpha', description: 'Fetch alpha', parameters: { type: 'object', properties: { key: { type: 'string' } } } },
  { name: 'fetch_beta', description: 'Fetch beta', parameters: { type: 'object', properties: { key: { type: 'string' } } } },
  { name: 'step_one', description: 'Step one', parameters: { type: 'object', properties: { seed: { type: 'string' } } } },
  { name: 'step_two', description: 'Step two', parameters: { type: 'object', properties: { fromStepOne: { type: 'string' } } } },
  { name: 'risky_tool', description: 'Risky tool', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
];

test('Agy P2 deferred MCP resolves 2 parallel tools out-of-order in same session/prompt, then continues conversation on same PID & acpSessionId', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nexus-test-agy-p2-parallel-'));
  const logFile = join(dir, 'events.jsonl');
  const sessionManager = new CliSessionManager();

  try {
    const agyScript = await createMockScript(dir, 'mock-agy-p2.mjs', buildMockAgyNativeToolsScript(logFile));

    // Turn 1A: triggers 2 parallel MCP tools/call and suspends without session/cancel
    const ch1a = new StreamChunkChannel();
    const userMsg1: RequestMessage = { role: 'user', content: '[PARALLEL_TWO] Fetch alpha and beta' };
    await runAgyStreamTurn(
      {
        provider: 'agy-cli',
        model: 'gemini-3-flash',
        sessionId: 'p2-sess-parallel',
        system: 'Use only DSH tools.',
        messages: [userMsg1],
        tools: TEST_TOOLS,
      },
      agyScript,
      '',
      15_000,
      ch1a,
      { sessionManager },
    );

    const chunks1a = await drainChannel(ch1a);
    const text1a = collectText(chunks1a);
    const calls1a = collectToolCalls(chunks1a);
    assert.equal(text1a, 'Calling both tools.');
    assert.equal(calls1a.length, 2, 'should capture both parallel tool calls in one batch');
    assert.deepEqual(
      calls1a.map((c) => c.name).sort(),
      ['fetch_alpha', 'fetch_beta'],
    );
    assert.deepEqual(chunks1a.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } });
    assert.equal(sessionManager.getStats().activeSessions, 1, 'session must stay hot while suspended');

    const callAlpha = calls1a.find((c) => c.name === 'fetch_alpha')!;
    const callBeta = calls1a.find((c) => c.name === 'fetch_beta')!;

    // Simulate DSH executing tools asynchronously before resuming
    await new Promise((r) => setTimeout(r, 120));

    // Turn 1B: supply tool results in REVERSE order (beta before alpha)
    const assistantMsg1a: RequestMessage = {
      role: 'assistant',
      content: [
        { type: 'text', text: text1a },
        ...calls1a,
      ],
    };
    const toolBetaMsg: RequestMessage = {
      role: 'tool',
      toolCallId: callBeta.id,
      content: 'BETA-900',
    };
    const toolAlphaMsg: RequestMessage = {
      role: 'tool',
      toolCallId: callAlpha.id,
      content: 'ALPHA-100',
    };

    const ch1b = new StreamChunkChannel();
    await runAgyStreamTurn(
      {
        provider: 'agy-cli',
        model: 'gemini-3-flash',
        sessionId: 'p2-sess-parallel',
        system: 'Use only DSH tools.',
        messages: [userMsg1, assistantMsg1a, toolBetaMsg, toolAlphaMsg],
        tools: TEST_TOOLS,
      },
      agyScript,
      '',
      15_000,
      ch1b,
      { sessionManager },
    );

    const chunks1b = await drainChannel(ch1b);
    const text1b = collectText(chunks1b);
    assert.equal(text1b, 'FINAL:alpha=ALPHA-100;beta=BETA-900');
    assert.deepEqual(chunks1b.find((c) => c.type === 'usage'), {
      type: 'usage',
      usage: {
        inputTokens: 120,
        outputTokens: 45,
        totalTokens: 235,
        cacheReadTokens: 60,
        reasoningTokens: 10,
      },
    });
    assert.deepEqual(chunks1b.at(-1), { type: 'finish', reason: { kind: 'stop' } });

    const statsAfter1b = sessionManager.getStats();
    assert.equal(statsAfter1b.coldStarts, 1);
    assert.equal(statsAfter1b.toolResumes, 1);
    assert.equal(statsAfter1b.rebuilds, 0);
    assert.equal(statsAfter1b.activeSessions, 1);

    // Turn 2: normal incremental follow-up reuses the exact same PID & acpSessionId
    const ch2 = new StreamChunkChannel();
    await runAgyStreamTurn(
      {
        provider: 'agy-cli',
        model: 'gemini-3-flash',
        sessionId: 'p2-sess-parallel',
        system: 'Use only DSH tools.',
        messages: [
          userMsg1,
          assistantMsg1a,
          toolBetaMsg,
          toolAlphaMsg,
          { role: 'assistant', content: text1b },
          { role: 'user', content: 'Repeat what you got.' },
        ],
        tools: TEST_TOOLS,
      },
      agyScript,
      '',
      15_000,
      ch2,
      { sessionManager },
    );

    const chunks2 = await drainChannel(ch2);
    const text2 = collectText(chunks2);
    assert.match(text2, /FOLLOWUP:.*promptCount=2;mem=alpha=ALPHA-100;beta=BETA-900/);
    assert.deepEqual(chunks2.at(-1), { type: 'finish', reason: { kind: 'stop' } });

    const statsAfter2 = sessionManager.getStats();
    assert.equal(statsAfter2.coldStarts, 1);
    assert.equal(statsAfter2.toolResumes, 1);
    assert.equal(statsAfter2.hits, 1);
    assert.equal(statsAfter2.rebuilds, 0);

    // Verify protocol logs: zero session/cancel, zero placeholder errors, single session/new, 2 total session/prompt
    const logs = await readEventLogs(logFile);
    const newLogs = logs.filter((e) => e.event === 'session/new');
    const promptLogs = logs.filter((e) => e.event === 'session/prompt');
    const cancelLogs = logs.filter((e) => e.event === 'session/cancel');
    const mcpResLogs = logs.filter((e) => e.event === 'mcp_tool_response');

    assert.equal(newLogs.length, 1);
    assert.equal(promptLogs.length, 2, 'Turn 1A+1B share 1 session/prompt, Turn 2 is the 2nd');
    assert.equal(promptLogs[0].pid, promptLogs[1].pid);
    assert.equal(promptLogs[0].sessionId, promptLogs[1].sessionId);
    assert.equal(promptLogs[1].prompt, 'Repeat what you got.');
    assert.ok(!(promptLogs[1].prompt ?? '').includes('[System Instructions]'));
    assert.equal(cancelLogs.length, 0, 'must never emit session/cancel during native tool handoff');
    assert.equal(mcpResLogs.length, 2);
    assert.ok(mcpResLogs.every((e) => e.mcpResult?.isError === false));

    const sessionTempDir = newLogs[0].cwd!;
    const pid = newLogs[0].pid;
    await sessionManager.disposeAll();
    assert.equal(await waitForProcessExit(pid), true);
    assert.equal(existsSync(sessionTempDir), false);
  } finally {
    await sessionManager.disposeAll();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Agy P2 supports multi-step chained tool calls inside a single session/prompt', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nexus-test-agy-p2-chain-'));
  const logFile = join(dir, 'events.jsonl');
  const sessionManager = new CliSessionManager();

  try {
    const agyScript = await createMockScript(dir, 'mock-agy-chain.mjs', buildMockAgyNativeToolsScript(logFile));
    const userMsg: RequestMessage = { role: 'user', content: '[MULTI_STEP_CHAIN] Run step 1 then step 2' };

    // Step 1A: model invokes step_one
    const ch1a = new StreamChunkChannel();
    await runAgyStreamTurn(
      {
        provider: 'agy-cli',
        model: 'gemini-3-flash',
        sessionId: 'p2-sess-chain',
        messages: [userMsg],
        tools: TEST_TOOLS,
      },
      agyScript,
      '',
      15_000,
      ch1a,
      { sessionManager },
    );
    const chunks1a = await drainChannel(ch1a);
    const calls1a = collectToolCalls(chunks1a);
    assert.equal(calls1a.length, 1);
    assert.equal(calls1a[0].name, 'step_one');
    assert.deepEqual(chunks1a.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } });

    const assistant1a: RequestMessage = { role: 'assistant', content: calls1a };
    const tool1Res: RequestMessage = { role: 'tool', toolCallId: calls1a[0].id, content: 'OUT_ONE' };

    // Step 1B: resolve step_one -> model invokes step_two in same session/prompt
    const ch1b = new StreamChunkChannel();
    await runAgyStreamTurn(
      {
        provider: 'agy-cli',
        model: 'gemini-3-flash',
        sessionId: 'p2-sess-chain',
        messages: [userMsg, assistant1a, tool1Res],
        tools: TEST_TOOLS,
      },
      agyScript,
      '',
      15_000,
      ch1b,
      { sessionManager },
    );
    const chunks1b = await drainChannel(ch1b);
    const calls1b = collectToolCalls(chunks1b);
    assert.equal(calls1b.length, 1);
    assert.equal(calls1b[0].name, 'step_two');
    assert.deepEqual(JSON.parse(calls1b[0].arguments), { fromStepOne: 'OUT_ONE' });
    assert.deepEqual(chunks1b.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } });

    const assistant1b: RequestMessage = { role: 'assistant', content: calls1b };
    const tool2Res: RequestMessage = { role: 'tool', toolCallId: calls1b[0].id, content: 'OUT_TWO' };

    // Step 1C: resolve step_two -> final text response
    const ch1c = new StreamChunkChannel();
    await runAgyStreamTurn(
      {
        provider: 'agy-cli',
        model: 'gemini-3-flash',
        sessionId: 'p2-sess-chain',
        messages: [userMsg, assistant1a, tool1Res, assistant1b, tool2Res],
        tools: TEST_TOOLS,
      },
      agyScript,
      '',
      15_000,
      ch1c,
      { sessionManager },
    );
    const chunks1c = await drainChannel(ch1c);
    assert.equal(collectText(chunks1c), 'chain:OUT_ONE->OUT_TWO');
    assert.deepEqual(chunks1c.at(-1), { type: 'finish', reason: { kind: 'stop' } });

    const stats = sessionManager.getStats();
    assert.equal(stats.coldStarts, 1);
    assert.equal(stats.toolResumes, 2);
    assert.equal(stats.rebuilds, 0);

    const logs = await readEventLogs(logFile);
    assert.equal(logs.filter((e) => e.event === 'session/prompt').length, 1, 'entire 2-step chain ran in 1 session/prompt');
    assert.equal(logs.filter((e) => e.event === 'session/cancel').length, 0);

    const pid = logs.find((e) => e.event === 'session/new')!.pid;
    const sessionTempDir = logs.find((e) => e.event === 'session/new')!.cwd!;
    await sessionManager.disposeAll();
    assert.equal(await waitForProcessExit(pid), true);
    assert.equal(existsSync(sessionTempDir), false);
  } finally {
    await sessionManager.disposeAll();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Agy P2 propagates tool isError=true faithfully into MCP tools/call result', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nexus-test-agy-p2-err-'));
  const logFile = join(dir, 'events.jsonl');
  const sessionManager = new CliSessionManager();

  try {
    const agyScript = await createMockScript(dir, 'mock-agy-err.mjs', buildMockAgyNativeToolsScript(logFile));
    const userMsg: RequestMessage = { role: 'user', content: '[TOOL_ERROR_FLOW] Read restricted file' };

    const ch1a = new StreamChunkChannel();
    await runAgyStreamTurn(
      {
        provider: 'agy-cli',
        model: 'gemini-3-flash',
        sessionId: 'p2-sess-err',
        messages: [userMsg],
        tools: TEST_TOOLS,
      },
      agyScript,
      '',
      15_000,
      ch1a,
      { sessionManager },
    );
    const calls1a = collectToolCalls(await drainChannel(ch1a));
    assert.equal(calls1a.length, 1);
    assert.equal(calls1a[0].name, 'risky_tool');

    const ch1b = new StreamChunkChannel();
    await runAgyStreamTurn(
      {
        provider: 'agy-cli',
        model: 'gemini-3-flash',
        sessionId: 'p2-sess-err',
        messages: [
          userMsg,
          { role: 'assistant', content: calls1a },
          {
            role: 'tool',
            toolCallId: calls1a[0].id,
            isError: true,
            content: 'Permission denied: restricted path',
          },
        ],
        tools: TEST_TOOLS,
      },
      agyScript,
      '',
      15_000,
      ch1b,
      { sessionManager },
    );
    const chunks1b = await drainChannel(ch1b);
    assert.equal(collectText(chunks1b), 'handled_error=true;detail=Permission denied: restricted path');
    assert.deepEqual(chunks1b.at(-1), { type: 'finish', reason: { kind: 'stop' } });

    const logs = await readEventLogs(logFile);
    const mcpRes = logs.find((e) => e.event === 'mcp_tool_response' && e.toolName === 'risky_tool');
    assert.equal(mcpRes?.mcpResult?.isError, true);
    assert.equal(mcpRes?.mcpResult?.content?.[0]?.text, 'Permission denied: restricted path');
    assert.equal(logs.filter((e) => e.event === 'session/cancel').length, 0);
  } finally {
    await sessionManager.disposeAll();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Agy P2 fails fast without re-running tools when MCP disconnects, child exits, or caller cancels while suspended', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nexus-test-agy-p2-failures-'));
  const logFile = join(dir, 'events.jsonl');
  const sessionManager = new CliSessionManager();

  try {
    const agyScript = await createMockScript(dir, 'mock-agy-fail.mjs', buildMockAgyNativeToolsScript(logFile));

    // 4a. MCP client disconnects during suspension gap -> explicit TRANSPORT error, no rerun, full cleanup
    {
      const userMsg: RequestMessage = { role: 'user', content: '[DISCONNECT_DURING_SUSPEND]' };
      const ch1a = new StreamChunkChannel();
      await runAgyStreamTurn(
        {
          provider: 'agy-cli',
          model: 'gemini-3-flash',
          sessionId: 'p2-sess-disconnect',
          messages: [userMsg],
          tools: TEST_TOOLS,
        },
        agyScript,
        '',
        15_000,
        ch1a,
        { sessionManager },
      );
      const calls1a = collectToolCalls(await drainChannel(ch1a));
      assert.equal(calls1a.length, 1);

      const logsAfter1a = await readEventLogs(logFile);
      const newLog = logsAfter1a.find((e) => e.event === 'session/new')!;
      const pid = newLog.pid;
      const tempDir = newLog.cwd!;

      // Wait for mock to abort its pending MCP fetch
      await new Promise((r) => setTimeout(r, 300));

      const ch1b = new StreamChunkChannel();
      await runAgyStreamTurn(
        {
          provider: 'agy-cli',
          model: 'gemini-3-flash',
          sessionId: 'p2-sess-disconnect',
          messages: [
            userMsg,
            { role: 'assistant', content: calls1a },
            { role: 'tool', toolCallId: calls1a[0].id, content: 'LATE_RESULT' },
          ],
          tools: TEST_TOOLS,
        },
        agyScript,
        '',
        15_000,
        ch1b,
        { sessionManager },
      );
      const chunks1b = await drainChannel(ch1b);
      const finish = chunks1b.at(-1) as Extract<StreamChunk, { type: 'finish' }>;
      assert.equal(finish.reason.kind, 'error');
      assert.equal((finish.reason as { failure: { code: string } }).failure.code, 'TRANSPORT');
      assert.equal(sessionManager.getStats().activeSessions, 0);
      assert.equal(sessionManager.getStats().rebuilds, 0, 'must NOT silently rebuild and rerun tool');
      assert.equal(await waitForProcessExit(pid), true);
      assert.equal(existsSync(tempDir), false);

      const logsAfter1b = await readEventLogs(logFile);
      assert.equal(
        logsAfter1b.filter((e) => e.event === 'session/prompt' && (e.prompt ?? '').includes('[DISCONNECT_DURING_SUSPEND]')).length,
        1,
        'prompt must not be re-sent after MCP disconnect',
      );
    }

    // 4b. Child process dies during suspension gap -> explicit TRANSPORT error, no silent rebuild/rerun
    {
      const userMsg: RequestMessage = { role: 'user', content: '[SUSPEND_AND_HOLD] kill-me' };
      const ch1a = new StreamChunkChannel();
      await runAgyStreamTurn(
        {
          provider: 'agy-cli',
          model: 'gemini-3-flash',
          sessionId: 'p2-sess-crash',
          messages: [userMsg],
          tools: TEST_TOOLS,
        },
        agyScript,
        '',
        15_000,
        ch1a,
        { sessionManager },
      );
      const calls1a = collectToolCalls(await drainChannel(ch1a));
      assert.equal(calls1a.length, 1);

      const logsBeforeKill = await readEventLogs(logFile);
      const crashNewLog = logsBeforeKill.filter((e) => e.event === 'session/new').at(-1)!;
      const crashPid = crashNewLog.pid;
      const crashTempDir = crashNewLog.cwd!;

      process.kill(crashPid, 'SIGKILL');
      assert.equal(await waitForProcessExit(crashPid), true);

      const ch1b = new StreamChunkChannel();
      await runAgyStreamTurn(
        {
          provider: 'agy-cli',
          model: 'gemini-3-flash',
          sessionId: 'p2-sess-crash',
          messages: [
            userMsg,
            { role: 'assistant', content: calls1a },
            { role: 'tool', toolCallId: calls1a[0].id, content: 'RESULT_AFTER_CRASH' },
          ],
          tools: TEST_TOOLS,
        },
        agyScript,
        '',
        15_000,
        ch1b,
        { sessionManager },
      );
      const chunks1b = await drainChannel(ch1b);
      const finish = chunks1b.at(-1) as Extract<StreamChunk, { type: 'finish' }>;
      assert.equal(finish.reason.kind, 'error');
      assert.equal((finish.reason as { failure: { code: string } }).failure.code, 'TRANSPORT');
      assert.equal(sessionManager.getStats().activeSessions, 0);
      assert.equal(sessionManager.getStats().rebuilds, 0, 'must NOT silently rebuild after mid-suspend crash');
      assert.equal(existsSync(crashTempDir), false);

      const logsAfterCrash = await readEventLogs(logFile);
      assert.equal(
        logsAfterCrash.filter((e) => e.event === 'session/prompt' && (e.prompt ?? '').includes('kill-me')).length,
        1,
        'must NOT replay prompt after crash during tool suspension',
      );
    }

    // 4c. Cancellation during tool-resume (AbortController) cleans up pending calls, process, and tempDir
    {
      const userMsg: RequestMessage = { role: 'user', content: '[SUSPEND_AND_HOLD] cancel-me' };
      const ch1a = new StreamChunkChannel();
      await runAgyStreamTurn(
        {
          provider: 'agy-cli',
          model: 'gemini-3-flash',
          sessionId: 'p2-sess-cancel',
          messages: [userMsg],
          tools: TEST_TOOLS,
        },
        agyScript,
        '',
        15_000,
        ch1a,
        { sessionManager },
      );
      const calls1a = collectToolCalls(await drainChannel(ch1a));
      assert.equal(calls1a.length, 1);

      const logsBeforeCancel = await readEventLogs(logFile);
      const cancelNewLog = logsBeforeCancel.filter((e) => e.event === 'session/new').at(-1)!;
      const cancelPid = cancelNewLog.pid;
      const cancelTempDir = cancelNewLog.cwd!;

      const ac = new AbortController();
      const ch1b = new StreamChunkChannel();
      const turn1b = runAgyStreamTurn(
        {
          provider: 'agy-cli',
          model: 'gemini-3-flash',
          sessionId: 'p2-sess-cancel',
          messages: [
            userMsg,
            { role: 'assistant', content: calls1a },
            { role: 'tool', toolCallId: calls1a[0].id, content: 'OK' },
          ],
          tools: TEST_TOOLS,
          signal: ac.signal,
        },
        agyScript,
        '',
        15_000,
        ch1b,
        { sessionManager },
      );
      setTimeout(() => ac.abort(), 100);
      await turn1b;

      const chunks1b = await drainChannel(ch1b);
      assert.equal((chunks1b.at(-1) as { reason: { kind: string } }).reason.kind, 'aborted');
      assert.equal(sessionManager.getStats().activeSessions, 0);
      assert.equal(await waitForProcessExit(cancelPid), true);
      assert.equal(existsSync(cancelTempDir), false);
    }
  } finally {
    await sessionManager.disposeAll();
    await rm(dir, { recursive: true, force: true });
  }
});
