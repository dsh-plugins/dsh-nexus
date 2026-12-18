import assert from 'node:assert/strict';
import { chmodSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runCodexStreamTurn } from '../src/providers/codex-driver.js';
import type { StreamChunk } from '../src/providers/dsh-llm-types.js';
import { CliSessionManager } from '../src/providers/session-manager.js';
import { StreamChunkChannel } from '../src/providers/stream-emitter.js';

interface RecordedRpcEvent {
  readonly pid: number;
  readonly method: string;
  readonly threadId?: string;
  readonly turnId?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly developerInstructions?: string;
  readonly text?: string;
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

async function readEventLog(logFile: string): Promise<RecordedRpcEvent[]> {
  const raw = await readFile(logFile, 'utf8');
  return raw
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as RecordedRpcEvent);
}

async function createMockCodexScript(dir: string, logFile: string): Promise<string> {
  const fullPath = join(dir, 'mock-codex-reuse.mjs');
  const script = `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const logFile = ${JSON.stringify(logFile)};
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

let threadSeq = 0;
let turnSeq = 0;
let activeThreadId = '';
let pendingInterruptTurnId = '';
let bridgeUrl = '';
let bridgeToken = '';
let hasDynamicTools = false;
let rememberedSecret = '';

function logEvent(entry) {
  appendFileSync(logFile, JSON.stringify({ pid: process.pid, ...entry }) + '\\n', 'utf8');
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

rl.on('line', async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && msg.method === undefined) return;

  if (msg.method === 'initialize') {
    logEvent({ method: 'initialize' });
    send({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'codex-reuse-mock' } } });
    return;
  }

  if (msg.method === 'initialized') {
    logEvent({ method: 'initialized' });
    return;
  }

  if (msg.method === 'thread/start') {
    threadSeq += 1;
    activeThreadId = 'thr_' + process.pid + '_' + threadSeq;
    const bridge = msg.params?.config?.mcp_servers?.dsh_bridge;
    if (bridge) {
      bridgeUrl = bridge.url;
      bridgeToken = (bridge.http_headers?.Authorization || '').replace(/^Bearer\\s+/i, '');
    }
    hasDynamicTools = Array.isArray(msg.params?.dynamicTools) && msg.params.dynamicTools.length > 0;
    logEvent({
      method: 'thread/start',
      threadId: activeThreadId,
      model: msg.params?.model,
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
    const turnId = 'turn_' + process.pid + '_' + turnSeq;
    const threadId = msg.params?.threadId || activeThreadId;
    const text = msg.params?.input?.[0]?.text || '';
    const effort = msg.params?.effort;

    logEvent({ method: 'turn/start', threadId, turnId, effort, text });

    send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: turnId } } });
    send({ jsonrpc: '2.0', method: 'turn/started', params: { threadId, turn: { id: turnId } } });

    const secretMatch = text.match(/CODEWORD=([A-Z0-9-]+)/);
    if (secretMatch) {
      rememberedSecret = secretMatch[1];
    }

    if (text.includes('[TRIGGER_ABORT]')) {
      pendingInterruptTurnId = turnId;
      send({
        jsonrpc: '2.0',
        method: 'item/agentMessage/delta',
        params: { threadId, turnId, itemId: 'item_abort_1', delta: 'partial-before-abort' },
      });
      return;
    }

    if (text.includes('[TRIGGER_ERROR]')) {
      send({
        jsonrpc: '2.0',
        method: 'turn/completed',
        params: {
          threadId,
          turn: { id: turnId, status: 'failed', error: { message: 'HTTP 503 upstream overloaded' } },
        },
      });
      return;
    }

    if (text.includes('[TRIGGER_STOP_SEQ]')) {
      send({
        jsonrpc: '2.0',
        method: 'item/agentMessage/delta',
        params: { threadId, turnId, itemId: 'item_stop_1', delta: 'keep-this STOP_HERE drop-this' },
      });
      await new Promise((r) => setTimeout(r, 80));
      send({
        jsonrpc: '2.0',
        method: 'turn/completed',
        params: { threadId, turn: { id: turnId, status: 'completed' } },
      });
      return;
    }

    if (text.includes('[TRIGGER_TOOL_CALL]') && hasDynamicTools) {
      send({
        jsonrpc: '2.0',
        id: 77,
        method: 'item/tool/call',
        params: {
          threadId,
          turnId,
          callId: 'call_inspect_1',
          namespace: null,
          tool: 'inspect_state',
          arguments: { key: 'alpha' },
        },
      });
      return;
    }

    if (text.includes('[TRIGGER_TOOL_CALL]') && bridgeUrl) {
      const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + bridgeToken };
      await fetch(bridgeUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'inspect_state', arguments: { key: 'alpha' } },
        }),
      });
      return;
    }

    if (text.includes('[MULTI_ITEM]')) {
      send({
        jsonrpc: '2.0',
        method: 'item/agentMessage/delta',
        params: { threadId, turnId, itemId: 'item_commentary', delta: 'Noted.' },
      });
      send({
        jsonrpc: '2.0',
        method: 'item/agentMessage/delta',
        params: { threadId, turnId, itemId: 'item_final', delta: 'Saved ' + rememberedSecret },
      });
    } else {
      const reply = text.includes('[ASK_CODEWORD]')
        ? 'codeword=' + (rememberedSecret || 'MISSING') + ';effort=' + (effort || 'none')
        : 'reply:' + text + ';pid=' + process.pid + ';turn=' + turnSeq;
      send({
        jsonrpc: '2.0',
        method: 'item/agentMessage/delta',
        params: { threadId, turnId, itemId: 'item_final_' + turnSeq, delta: reply },
      });
    }

    const cachedInputTokens = turnSeq > 1 ? 80 : 0;
    const inputTokens = turnSeq > 1 ? 100 : 90;
    send({
      jsonrpc: '2.0',
      method: 'thread/tokenUsage/updated',
      params: {
        threadId,
        tokenUsage: {
          last: {
            inputTokens,
            cachedInputTokens,
            outputTokens: 12,
            reasoningOutputTokens: 4,
          },
        },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: { threadId, turn: { id: turnId, status: 'completed' } },
    });
    return;
  }

  if (msg.method === 'turn/interrupt') {
    logEvent({ method: 'turn/interrupt', threadId: msg.params?.threadId, turnId: msg.params?.turnId });
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    if (pendingInterruptTurnId && pendingInterruptTurnId === msg.params?.turnId) {
      const tId = pendingInterruptTurnId;
      pendingInterruptTurnId = '';
      send({
        jsonrpc: '2.0',
        method: 'turn/completed',
        params: { threadId: activeThreadId, turn: { id: tId, status: 'interrupted' } },
      });
    }
  }
});
`;
  await writeFile(fullPath, script, 'utf8');
  chmodSync(fullPath, 0o755);
  return fullPath;
}

test('Codex persistent session reuses same PID & threadId across turns, sends only delta text, separates itemIds, and isolates compaction', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nexus-codex-reuse-'));
  const logFile = join(dir, 'rpc-log.jsonl');
  const sessionManager = new CliSessionManager({ maxSessions: 4, idleTtlMs: 60_000 });

  try {
    const codexScript = await createMockCodexScript(dir, logFile);

    // Turn 1 (cold start): multi-item commentary + final_answer
    const ch1 = new StreamChunkChannel();
    await runCodexStreamTurn(
      {
        provider: 'codex-cli',
        model: 'gpt-5.4',
        sessionId: 'sess-alpha',
        reasoningEffort: 'low',
        system: 'SYSTEM_SENTINEL_DO_NOT_RESEND',
        messages: [{ role: 'user', content: '[MULTI_ITEM] Remember CODEWORD=STARLIGHT-42' }],
      },
      codexScript,
      15_000,
      ch1,
      { sessionManager },
    );
    const chunks1 = await drainChannel(ch1);
    const text1 = collectText(chunks1);
    assert.equal(text1, 'Noted.\nSaved STARLIGHT-42');
    assert.deepEqual(chunks1.at(-1), { type: 'finish', reason: { kind: 'stop' } });
    assert.deepEqual(chunks1.find((c) => c.type === 'usage'), {
      type: 'usage',
      usage: { inputTokens: 90, outputTokens: 12, cacheReadTokens: 0, reasoningTokens: 4 },
    });

    // Turn 2 (continue): same sessionId, different reasoningEffort (should NOT rebuild)
    const ch2 = new StreamChunkChannel();
    await runCodexStreamTurn(
      {
        provider: 'codex-cli',
        model: 'gpt-5.4',
        sessionId: 'sess-alpha',
        reasoningEffort: 'high',
        system: 'SYSTEM_SENTINEL_DO_NOT_RESEND',
        messages: [
          { role: 'user', content: '[MULTI_ITEM] Remember CODEWORD=STARLIGHT-42' },
          { role: 'assistant', content: text1 },
          { role: 'user', content: '[ASK_CODEWORD] What was the codeword?' },
        ],
      },
      codexScript,
      15_000,
      ch2,
      { sessionManager },
    );
    const chunks2 = await drainChannel(ch2);
    const text2 = collectText(chunks2);
    assert.equal(text2, 'codeword=STARLIGHT-42;effort=high');
    assert.deepEqual(chunks2.find((c) => c.type === 'usage'), {
      type: 'usage',
      usage: { inputTokens: 20, outputTokens: 12, cacheReadTokens: 80, reasoningTokens: 4 },
    });
    assert.deepEqual(chunks2.at(-1), { type: 'finish', reason: { kind: 'stop' } });

    const eventsAfterT2 = await readEventLog(logFile);
    const threadStartsAfterT2 = eventsAfterT2.filter((e) => e.method === 'thread/start');
    const turnStartsAfterT2 = eventsAfterT2.filter((e) => e.method === 'turn/start');
    assert.equal(threadStartsAfterT2.length, 1, 'thread/start should be called exactly once');
    assert.equal(turnStartsAfterT2.length, 2, 'turn/start should be called twice');
    assert.equal(turnStartsAfterT2[0].pid, turnStartsAfterT2[1].pid, 'must reuse same process PID');
    assert.equal(turnStartsAfterT2[0].threadId, turnStartsAfterT2[1].threadId, 'must reuse same threadId');
    assert.equal(turnStartsAfterT2[1].text, '[ASK_CODEWORD] What was the codeword?');
    assert.ok(!turnStartsAfterT2[1].text?.includes('STARLIGHT-42'), 'turn 2 must not resend prior user text');
    assert.ok(!turnStartsAfterT2[1].text?.includes('SYSTEM_SENTINEL'), 'turn 2 must not resend system prompt');
    assert.equal(turnStartsAfterT2[1].effort, 'high');

    const mainPid = turnStartsAfterT2[0].pid;
    const mainThreadId = turnStartsAfterT2[0].threadId;

    // Isolated side-call with purpose='compaction' and same sessionId must NOT touch hot session
    const chCompaction = new StreamChunkChannel();
    await runCodexStreamTurn(
      {
        provider: 'codex-cli',
        model: 'gpt-5.4',
        sessionId: 'sess-alpha',
        purpose: 'compaction',
        messages: [{ role: 'user', content: 'Summarize conversation' }],
      },
      codexScript,
      15_000,
      chCompaction,
      { sessionManager },
    );
    const chunksCompaction = await drainChannel(chCompaction);
    assert.deepEqual(chunksCompaction.at(-1), { type: 'finish', reason: { kind: 'stop' } });

    const eventsAfterCompaction = await readEventLog(logFile);
    const compactionTurn = eventsAfterCompaction.filter((e) => e.method === 'turn/start').at(-1)!;
    assert.notEqual(compactionTurn.pid, mainPid, 'compaction must run in isolated process');
    assert.notEqual(compactionTurn.threadId, mainThreadId, 'compaction must use separate threadId');
    assert.equal(await waitForProcessExit(compactionTurn.pid), true, 'isolated process should exit after turn');

    // Turn 3 on main session still hits the untouched hot session
    const ch3 = new StreamChunkChannel();
    await runCodexStreamTurn(
      {
        provider: 'codex-cli',
        model: 'gpt-5.4',
        sessionId: 'sess-alpha',
        reasoningEffort: 'medium',
        system: 'SYSTEM_SENTINEL_DO_NOT_RESEND',
        messages: [
          { role: 'user', content: '[MULTI_ITEM] Remember CODEWORD=STARLIGHT-42' },
          { role: 'assistant', content: text1 },
          { role: 'user', content: '[ASK_CODEWORD] What was the codeword?' },
          { role: 'assistant', content: text2 },
          { role: 'user', content: '[ASK_CODEWORD] Confirm again' },
        ],
      },
      codexScript,
      15_000,
      ch3,
      { sessionManager },
    );
    const chunks3 = await drainChannel(ch3);
    assert.equal(collectText(chunks3), 'codeword=STARLIGHT-42;effort=medium');

    const eventsAfterT3 = await readEventLog(logFile);
    const turnStartsAfterT3 = eventsAfterT3.filter((e) => e.method === 'turn/start');
    assert.equal(turnStartsAfterT3.at(-1)!.pid, mainPid);
    assert.equal(turnStartsAfterT3.at(-1)!.threadId, mainThreadId);
    assert.equal(turnStartsAfterT3.at(-1)!.text, '[ASK_CODEWORD] Confirm again');

    const stats = sessionManager.getStats();
    assert.equal(stats.coldStarts, 1);
    assert.equal(stats.hits, 2);
    assert.equal(stats.rebuilds, 0);
    assert.equal(stats.isolatedRuns, 1);
    assert.equal(stats.activeSessions, 1);
    assert.equal(stats.byKind.codex, 1);

    await sessionManager.disposeAll();
    assert.equal(await waitForProcessExit(mainPid), true, 'main persistent process should exit on disposeAll');
  } finally {
    await sessionManager.disposeAll();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Codex persistent session rebuilds with new PID & threadId when history prefix is rewritten/compacted', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nexus-codex-rebuild-'));
  const logFile = join(dir, 'rpc-log.jsonl');
  const sessionManager = new CliSessionManager({ maxSessions: 4, idleTtlMs: 60_000 });

  try {
    const codexScript = await createMockCodexScript(dir, logFile);

    const ch1 = new StreamChunkChannel();
    await runCodexStreamTurn(
      {
        provider: 'codex-cli',
        model: 'gpt-5.4',
        sessionId: 'sess-rewrite',
        messages: [{ role: 'user', content: 'Remember CODEWORD=OLD-111' }],
      },
      codexScript,
      15_000,
      ch1,
      { sessionManager },
    );
    await drainChannel(ch1);

    const firstTurn = (await readEventLog(logFile)).filter((e) => e.method === 'turn/start')[0]!;
    assert.equal(isProcessAlive(firstTurn.pid), true);

    // Rewrite prefix (simulating history compaction/summary replacement)
    const ch2 = new StreamChunkChannel();
    await runCodexStreamTurn(
      {
        provider: 'codex-cli',
        model: 'gpt-5.4',
        sessionId: 'sess-rewrite',
        messages: [
          { role: 'user', content: '[COMPACTED_SUMMARY] Prior turn summarized.' },
          { role: 'user', content: 'Fresh question after compaction' },
        ],
      },
      codexScript,
      15_000,
      ch2,
      { sessionManager },
    );
    const chunks2 = await drainChannel(ch2);
    assert.deepEqual(chunks2.at(-1), { type: 'finish', reason: { kind: 'stop' } });

    const turnStarts = (await readEventLog(logFile)).filter((e) => e.method === 'turn/start');
    assert.equal(turnStarts.length, 2);
    const secondTurn = turnStarts[1]!;
    assert.notEqual(secondTurn.pid, firstTurn.pid, 'rewritten prefix must spawn a fresh process');
    assert.notEqual(secondTurn.threadId, firstTurn.threadId, 'rewritten prefix must start a fresh threadId');
    assert.ok(secondTurn.text?.includes('[COMPACTED_SUMMARY]'), 'rebuilt turn must receive full rewritten history');
    assert.equal(await waitForProcessExit(firstTurn.pid), true, 'old process must be terminated on rebuild');

    const stats = sessionManager.getStats();
    assert.equal(stats.coldStarts, 1);
    assert.equal(stats.rebuilds, 1);
    assert.equal(stats.activeSessions, 1);

    await sessionManager.disposeAll();
    assert.equal(await waitForProcessExit(secondTurn.pid), true);
  } finally {
    await sessionManager.disposeAll();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Codex persistent session disposes dirty sessions after abort, error, stop sequence, and tool handoff, then recovers cleanly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nexus-codex-dirty-'));
  const logFile = join(dir, 'rpc-log.jsonl');
  const sessionManager = new CliSessionManager({ maxSessions: 4, idleTtlMs: 60_000 });

  try {
    const codexScript = await createMockCodexScript(dir, logFile);

    // 1) Establish hot session
    const ch1 = new StreamChunkChannel();
    await runCodexStreamTurn(
      {
        provider: 'codex-cli',
        model: 'gpt-5.4',
        sessionId: 'sess-recover',
        messages: [{ role: 'user', content: 'Initial message' }],
      },
      codexScript,
      15_000,
      ch1,
      { sessionManager },
    );
    const text1 = collectText(await drainChannel(ch1));
    const pid1 = (await readEventLog(logFile)).filter((e) => e.method === 'turn/start').at(-1)!.pid;
    assert.equal(isProcessAlive(pid1), true);

    // 2) Abort mid-turn -> must dispose old process
    const ac = new AbortController();
    const chAbort = new StreamChunkChannel();
    const abortPromise = runCodexStreamTurn(
      {
        provider: 'codex-cli',
        model: 'gpt-5.4',
        sessionId: 'sess-recover',
        signal: ac.signal,
        messages: [
          { role: 'user', content: 'Initial message' },
          { role: 'assistant', content: text1 },
          { role: 'user', content: '[TRIGGER_ABORT]' },
        ],
      },
      codexScript,
      15_000,
      chAbort,
      { sessionManager },
    );
    setTimeout(() => ac.abort(), 80);
    await abortPromise;
    const chunksAbort = await drainChannel(chAbort);
    assert.equal((chunksAbort.at(-1) as { reason: { kind: string } }).reason.kind, 'aborted');
    assert.equal(sessionManager.getStats().activeSessions, 0, 'aborted turn must drop hot session');
    assert.equal(await waitForProcessExit(pid1), true, 'aborted session process must be killed');

    // 3) Next turn rebuilds cleanly, then fails with error -> must dispose again
    const chErr = new StreamChunkChannel();
    await runCodexStreamTurn(
      {
        provider: 'codex-cli',
        model: 'gpt-5.4',
        sessionId: 'sess-recover',
        messages: [{ role: 'user', content: '[TRIGGER_ERROR]' }],
      },
      codexScript,
      15_000,
      chErr,
      { sessionManager },
    );
    const chunksErr = await drainChannel(chErr);
    assert.equal((chunksErr.at(-1) as { reason: { kind: string } }).reason.kind, 'error');
    const pidErr = (await readEventLog(logFile)).filter((e) => e.method === 'turn/start').at(-1)!.pid;
    assert.notEqual(pidErr, pid1);
    assert.equal(sessionManager.getStats().activeSessions, 0, 'errored turn must drop hot session');
    assert.equal(await waitForProcessExit(pidErr), true, 'errored session process must be killed');

    // 4) Stop sequence truncation -> must dispose so truncated state never leaks to next turn
    const chStop = new StreamChunkChannel();
    await runCodexStreamTurn(
      {
        provider: 'codex-cli',
        model: 'gpt-5.4',
        sessionId: 'sess-recover',
        stop: ['STOP_HERE'],
        messages: [{ role: 'user', content: '[TRIGGER_STOP_SEQ]' }],
      },
      codexScript,
      15_000,
      chStop,
      { sessionManager },
    );
    const chunksStop = await drainChannel(chStop);
    assert.equal(collectText(chunksStop), 'keep-this ');
    assert.deepEqual(chunksStop.at(-1), { type: 'finish', reason: { kind: 'stop' } });
    const pidStop = (await readEventLog(logFile)).filter((e) => e.method === 'turn/start').at(-1)!.pid;
    assert.equal(sessionManager.getStats().activeSessions, 0, 'stop-sequence turn must drop hot session');
    assert.equal(await waitForProcessExit(pidStop), true, 'stop-sequence process must be killed');

    // 5) Native dynamic tool call -> emits tool-calls and keeps session suspended awaiting tool-resume in P2
    const chTool = new StreamChunkChannel();
    await runCodexStreamTurn(
      {
        provider: 'codex-cli',
        model: 'gpt-5.4',
        sessionId: 'sess-recover',
        messages: [{ role: 'user', content: '[TRIGGER_TOOL_CALL]' }],
        tools: [{ name: 'inspect_state', description: 'inspect', parameters: { type: 'object', properties: {} } }],
      },
      codexScript,
      15_000,
      chTool,
      { sessionManager },
    );
    const chunksTool = await drainChannel(chTool);
    assert.deepEqual(chunksTool.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } });
    const pidTool = (await readEventLog(logFile)).filter((e) => e.method === 'turn/start').at(-1)!.pid;
    assert.equal(sessionManager.getStats().activeSessions, 1, 'native tool call must keep session suspended in P2');
    assert.equal(isProcessAlive(pidTool), true, 'suspended tool session process must stay alive');

    // 6) Recovery turn with rewritten history/signature disposes suspended session and works cleanly on a fresh process
    const chRecovered = new StreamChunkChannel();
    await runCodexStreamTurn(
      {
        provider: 'codex-cli',
        model: 'gpt-5.4',
        sessionId: 'sess-recover',
        messages: [{ role: 'user', content: 'Recovered ok' }],
      },
      codexScript,
      15_000,
      chRecovered,
      { sessionManager },
    );
    const chunksRecovered = await drainChannel(chRecovered);
    assert.deepEqual(chunksRecovered.at(-1), { type: 'finish', reason: { kind: 'stop' } });
    assert.match(collectText(chunksRecovered), /reply:Recovered ok/);
    const pidRecovered = (await readEventLog(logFile)).filter((e) => e.method === 'turn/start').at(-1)!.pid;
    assert.notEqual(pidRecovered, pidTool);
    assert.equal(await waitForProcessExit(pidTool), true, 'abandoned suspended tool process must be killed on rebuild');
    assert.equal(sessionManager.getStats().activeSessions, 1);
    assert.equal(isProcessAlive(pidRecovered), true);

    await sessionManager.disposeAll();
    assert.equal(await waitForProcessExit(pidRecovered), true);
  } finally {
    await sessionManager.disposeAll();
    await rm(dir, { recursive: true, force: true });
  }
});

test('CliSessionManager.disposeAll terminates all persistent Codex worker processes cleanly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nexus-codex-dispose-'));
  const logFile = join(dir, 'rpc-log.jsonl');
  const sessionManager = new CliSessionManager({ maxSessions: 4, idleTtlMs: 60_000 });

  try {
    const codexScript = await createMockCodexScript(dir, logFile);

    for (const sessionId of ['sess-one', 'sess-two']) {
      const ch = new StreamChunkChannel();
      await runCodexStreamTurn(
        {
          provider: 'codex-cli',
          model: 'gpt-5.4',
          sessionId,
          messages: [{ role: 'user', content: `hello ${sessionId}` }],
        },
        codexScript,
        15_000,
        ch,
        { sessionManager },
      );
      const chunks = await drainChannel(ch);
      assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } });
    }

    const pids = (await readEventLog(logFile))
      .filter((e) => e.method === 'turn/start')
      .map((e) => e.pid);
    assert.equal(pids.length, 2);
    assert.notEqual(pids[0], pids[1]);
    assert.equal(isProcessAlive(pids[0]), true);
    assert.equal(isProcessAlive(pids[1]), true);
    assert.equal(sessionManager.getStats().activeSessions, 2);

    await sessionManager.disposeAll();

    assert.equal(sessionManager.getStats().activeSessions, 0);
    assert.equal(await waitForProcessExit(pids[0]), true, 'session 1 process must be terminated');
    assert.equal(await waitForProcessExit(pids[1]), true, 'session 2 process must be terminated');
  } finally {
    await sessionManager.disposeAll();
    await rm(dir, { recursive: true, force: true });
  }
});
