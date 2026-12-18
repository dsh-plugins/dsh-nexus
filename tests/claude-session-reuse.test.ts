import assert from 'node:assert/strict';
import { chmodSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runClaudeStreamTurn } from '../src/providers/claude-driver.js';
import type { GenerateOptions, StreamChunk } from '../src/providers/dsh-llm-types.js';
import { CliSessionManager } from '../src/providers/session-manager.js';
import { StreamChunkChannel } from '../src/providers/stream-emitter.js';

interface LoggedTurnEvent {
  readonly type: 'spawn' | 'initialize' | 'user' | 'interrupt';
  readonly pid: number;
  readonly args?: readonly string[];
  readonly systemPrompt?: string;
  readonly appendSystemPrompt?: string;
  readonly sessionId?: string;
  readonly parentToolUseId?: unknown;
  readonly uuid?: string;
  readonly content?: string;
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

async function readEventLog(logPath: string): Promise<LoggedTurnEvent[]> {
  const raw = await readFile(logPath, 'utf8');
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as LoggedTurnEvent);
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code !== 'ESRCH';
  }
}

async function waitForProcessExit(pid: number, maxWaitMs = 2_000): Promise<boolean> {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return !isProcessAlive(pid);
}

async function createPersistentMockClaude(dir: string, logPath: string): Promise<string> {
  const scriptPath = join(dir, 'mock-claude-persistent.mjs');
  const script = `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const logPath = ${JSON.stringify(logPath)};
const pid = process.pid;
const remoteSessionId = 'claude_sess_' + pid;
let initCount = 0;
let turnIndex = 0;

function parseMcpBridgeConfig(argv) {
  const idx = argv.indexOf('--mcp-config');
  if (idx === -1 || !argv[idx + 1]) return null;
  try {
    const parsed = JSON.parse(argv[idx + 1]);
    const srv = parsed?.mcpServers?.dsh_bridge;
    if (!srv?.url) return null;
    const auth = srv.headers?.Authorization || '';
    return {
      url: srv.url,
      token: auth.replace(/^Bearer\\s+/i, ''),
    };
  } catch {
    return null;
  }
}

const mcpBridge = parseMcpBridgeConfig(process.argv.slice(2));
const pendingCanUseTool = new Map();

function log(event) {
  appendFileSync(logPath, JSON.stringify({ pid, ...event }) + '\\n', 'utf8');
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

log({ type: 'spawn', args: process.argv.slice(2) });

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);

  if (msg.type === 'control_request') {
    const subtype = msg.request?.subtype;
    if (subtype === 'initialize') {
      initCount += 1;
      log({
        type: 'initialize',
        systemPrompt: msg.request?.systemPrompt,
        appendSystemPrompt: msg.request?.appendSystemPrompt,
      });
      send({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: msg.request_id,
          response: {
            models: [{ value: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6' }],
          },
        },
      });
      return;
    }
    if (subtype === 'interrupt') {
      log({ type: 'interrupt' });
      send({
        type: 'control_response',
        response: { subtype: 'success', request_id: msg.request_id, response: {} },
      });
      return;
    }
  }

  if (msg.type === 'control_response') {
    const reqId = msg.response?.request_id;
    const resolver = reqId ? pendingCanUseTool.get(reqId) : undefined;
    if (resolver) {
      pendingCanUseTool.delete(reqId);
      resolver(msg.response?.response);
    }
    return;
  }

  if (msg.type === 'user') {
    turnIndex += 1;
    const content = typeof msg.message?.content === 'string' ? msg.message.content : '';
    log({
      type: 'user',
      sessionId: msg.session_id,
      parentToolUseId: msg.parent_tool_use_id,
      uuid: msg.uuid,
      content,
    });

    send({
      type: 'system',
      subtype: 'init',
      session_id: remoteSessionId,
    });

    if (content.includes('[HANG_FOR_ABORT]')) {
      send({
        type: 'stream_event',
        session_id: remoteSessionId,
        event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'partial-' } },
      });
      return;
    }

    if (content.includes('[TRIGGER_ERROR]')) {
      send({
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        session_id: remoteSessionId,
        errors: ['HTTP 429 rate limit exceeded'],
        usage: { input_tokens: 10, output_tokens: 0 },
      });
      return;
    }

    if (content.includes('[TRIGGER_STOP]')) {
      send({
        type: 'stream_event',
        session_id: remoteSessionId,
        event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'before-STOP_HERE-after' } },
      });
      send({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: remoteSessionId,
        usage: { input_tokens: 12, output_tokens: 6 },
      });
      return;
    }

    if (content.includes('[TRIGGER_TOOL]')) {
      send({
        type: 'assistant',
        session_id: remoteSessionId,
        message: {
          content: [
            { type: 'tool_use', id: 'toolu_p1_1', name: 'mcp__dsh_bridge__lookup', input: { key: 'alpha' } },
          ],
        },
      });
      if (mcpBridge) {
        const permReqId = 'perm_' + turnIndex;
        const permPromise = new Promise((resolve) => {
          pendingCanUseTool.set(permReqId, resolve);
        });
        send({
          type: 'control_request',
          request_id: permReqId,
          request: {
            subtype: 'can_use_tool',
            tool_name: 'mcp__dsh_bridge__lookup',
            tool_use_id: 'toolu_p1_1',
            input: { key: 'alpha' },
          },
        });
        void permPromise.then(async (decision) => {
          if (decision?.behavior !== 'allow') return;
          try {
            await fetch(mcpBridge.url, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: 'Bearer ' + mcpBridge.token,
              },
              body: JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                method: 'tools/call',
                params: {
                  name: 'lookup',
                  arguments: { key: 'alpha' },
                  _meta: { 'claudecode/toolUseId': 'toolu_p1_1' },
                },
              }),
            });
          } catch {
            // ignore abort/close errors on dispose
          }
        });
      }
      return;
    }

    const reply = 'pid=' + pid + ';init=' + initCount + ';turn=' + turnIndex + ';sid=' + (msg.session_id || 'EMPTY') + ';echo=' + content;
    send({
      type: 'stream_event',
      session_id: remoteSessionId,
      event: { type: 'content_block_delta', delta: { type: 'text_delta', text: reply } },
    });
    send({
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: remoteSessionId,
      usage: {
        input_tokens: turnIndex === 1 ? 100 : 12,
        output_tokens: 20,
        cache_read_input_tokens: turnIndex === 1 ? 0 : 95,
        cache_creation_input_tokens: turnIndex === 1 ? 80 : 0,
      },
      modelUsage: {
        'claude-sonnet-4-6': {
          inputTokens: turnIndex * 1000,
          outputTokens: turnIndex * 500,
        },
      },
    });
  }
});
`;
  await writeFile(scriptPath, script, 'utf8');
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

async function runTurn(
  claudeScript: string,
  options: GenerateOptions,
  sessionManager?: CliSessionManager,
  timeoutMs = 15_000,
): Promise<StreamChunk[]> {
  const ch = new StreamChunkChannel();
  await runClaudeStreamTurn(
    options,
    claudeScript,
    timeoutMs,
    ch,
    sessionManager ? { sessionManager } : undefined,
  );
  return drainChannel(ch);
}

test('Claude persistent session reuses same PID, initializes once with systemPrompt, and sends incremental delta with captured session_id', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nexus-claude-reuse-'));
  const logPath = join(dir, 'events.jsonl');
  const manager = new CliSessionManager();

  try {
    const claudeScript = await createPersistentMockClaude(dir, logPath);

    // Turn 1 (cold start)
    const chunks1 = await runTurn(
      claudeScript,
      {
        provider: 'claude-cli',
        model: 'claude-sonnet-4-6',
        sessionId: 'sess-main-1',
        system: 'You are a concise assistant.',
        messages: [{ role: 'user', content: 'Remember secret code ORION-42.' }],
      },
      manager,
    );
    const reply1 = collectText(chunks1);
    assert.deepEqual(chunks1.at(-1), { type: 'finish', reason: { kind: 'stop' } });
    // Verify per-turn incremental usage (not cumulative modelUsage)
    assert.deepEqual(chunks1.find((c) => c.type === 'usage'), {
      type: 'usage',
      usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 80 },
    });

    // Turn 2 (continuation on same session)
    const chunks2 = await runTurn(
      claudeScript,
      {
        provider: 'claude-cli',
        model: 'claude-sonnet-4-6',
        sessionId: 'sess-main-1',
        system: 'You are a concise assistant.',
        messages: [
          { role: 'user', content: 'Remember secret code ORION-42.' },
          { role: 'assistant', content: reply1 },
          { role: 'user', content: 'What was the secret code?' },
        ],
      },
      manager,
    );
    const reply2 = collectText(chunks2);
    assert.deepEqual(chunks2.at(-1), { type: 'finish', reason: { kind: 'stop' } });
    assert.deepEqual(chunks2.find((c) => c.type === 'usage'), {
      type: 'usage',
      usage: { inputTokens: 12, outputTokens: 20, cacheReadTokens: 95, cacheWriteTokens: 0 },
    });

    const events = await readEventLog(logPath);
    const spawns = events.filter((e) => e.type === 'spawn');
    const inits = events.filter((e) => e.type === 'initialize');
    const users = events.filter((e) => e.type === 'user');

    assert.equal(spawns.length, 1, 'should spawn only one persistent claude process');
    assert.equal(inits.length, 1, 'should send initialize only once');
    assert.equal(inits[0].systemPrompt, 'You are a concise assistant.');
    assert.equal(inits[0].appendSystemPrompt, undefined);

    assert.equal(users.length, 2);
    assert.equal(users[0].pid, users[1].pid, 'both turns must run on the exact same PID');
    assert.equal(users[0].sessionId, '');
    assert.equal(users[0].parentToolUseId, null);
    assert.ok(typeof users[0].uuid === 'string' && users[0].uuid.length > 0);
    assert.equal(users[0].content, 'Remember secret code ORION-42.');

    assert.equal(users[1].sessionId, `claude_sess_${users[0].pid}`);
    assert.equal(users[1].parentToolUseId, null);
    assert.ok(typeof users[1].uuid === 'string' && users[1].uuid.length > 0);
    assert.notEqual(users[0].uuid, users[1].uuid);
    assert.equal(users[1].content, 'What was the secret code?');
    assert.ok(!users[1].content?.includes('ORION-42'), 'continuation must not resend prior user history');
    assert.ok(reply2.includes(`sid=claude_sess_${users[0].pid}`));

    const stats = manager.getStats();
    assert.equal(stats.coldStarts, 1);
    assert.equal(stats.hits, 1);
    assert.equal(stats.activeSessions, 1);
    assert.equal(stats.byKind.claude, 1);

    const hotPid = users[0].pid;
    assert.equal(isProcessAlive(hotPid), true);

    await manager.disposeAll();
    assert.equal(manager.getStats().activeSessions, 0);
    assert.equal(await waitForProcessExit(hotPid), true, 'disposeAll must terminate persistent process');
  } finally {
    await manager.disposeAll();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Claude session isolates purpose=compaction and requests without sessionId without disturbing hot session', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nexus-claude-isolate-'));
  const logPath = join(dir, 'events.jsonl');
  const manager = new CliSessionManager();

  try {
    const claudeScript = await createPersistentMockClaude(dir, logPath);

    // Establish hot session
    const chunks1 = await runTurn(
      claudeScript,
      {
        provider: 'claude-cli',
        model: 'claude-sonnet-4-6',
        sessionId: 'sess-iso-1',
        messages: [{ role: 'user', content: 'Turn one' }],
      },
      manager,
    );
    const reply1 = collectText(chunks1);

    // Compaction request on same sessionId must be isolated
    const compactChunks = await runTurn(
      claudeScript,
      {
        provider: 'claude-cli',
        model: 'claude-sonnet-4-6',
        sessionId: 'sess-iso-1',
        purpose: 'compaction',
        messages: [{ role: 'user', content: 'Summarize conversation' }],
      },
      manager,
    );
    assert.deepEqual(compactChunks.at(-1), { type: 'finish', reason: { kind: 'stop' } });

    // Request without sessionId must also be isolated
    const noSidChunks = await runTurn(
      claudeScript,
      {
        provider: 'claude-cli',
        model: 'claude-sonnet-4-6',
        messages: [{ role: 'user', content: 'One-off prompt' }],
      },
      manager,
    );
    assert.deepEqual(noSidChunks.at(-1), { type: 'finish', reason: { kind: 'stop' } });

    // Continue original hot session
    const chunks2 = await runTurn(
      claudeScript,
      {
        provider: 'claude-cli',
        model: 'claude-sonnet-4-6',
        sessionId: 'sess-iso-1',
        messages: [
          { role: 'user', content: 'Turn one' },
          { role: 'assistant', content: reply1 },
          { role: 'user', content: 'Turn two' },
        ],
      },
      manager,
    );
    assert.deepEqual(chunks2.at(-1), { type: 'finish', reason: { kind: 'stop' } });

    const events = await readEventLog(logPath);
    const users = events.filter((e) => e.type === 'user');
    assert.equal(users.length, 4);

    const hotPid = users[0].pid;
    const compactPid = users[1].pid;
    const noSidPid = users[2].pid;

    assert.notEqual(compactPid, hotPid, 'compaction must spawn isolated process');
    assert.notEqual(noSidPid, hotPid, 'sessionless turn must spawn isolated process');
    assert.equal(users[3].pid, hotPid, 'original hot session must remain intact and reused');
    assert.equal(await waitForProcessExit(compactPid), true, 'isolated compaction process must exit after turn');
    assert.equal(await waitForProcessExit(noSidPid), true, 'isolated sessionless process must exit after turn');

    const stats = manager.getStats();
    assert.equal(stats.isolatedRuns, 2);
    assert.equal(stats.hits, 1);
    assert.equal(stats.activeSessions, 1);
  } finally {
    await manager.disposeAll();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Claude session rebuilds cleanly on history rewrite, model switch, effort switch, or systemPrompt change', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nexus-claude-rebuild-'));
  const logPath = join(dir, 'events.jsonl');
  const manager = new CliSessionManager();

  try {
    const claudeScript = await createPersistentMockClaude(dir, logPath);

    // 1. Cold start
    const c1 = await runTurn(
      claudeScript,
      {
        provider: 'claude-cli',
        model: 'claude-sonnet-4-6',
        reasoningEffort: 'low',
        sessionId: 'sess-rebuild-1',
        system: 'Sys v1',
        messages: [{ role: 'user', content: 'Hello v1' }],
      },
      manager,
    );
    const r1 = collectText(c1);

    // 2. Model switch -> rebuild
    const c2 = await runTurn(
      claudeScript,
      {
        provider: 'claude-cli',
        model: 'claude-haiku-4-5',
        reasoningEffort: 'low',
        sessionId: 'sess-rebuild-1',
        system: 'Sys v1',
        messages: [
          { role: 'user', content: 'Hello v1' },
          { role: 'assistant', content: r1 },
          { role: 'user', content: 'After model switch' },
        ],
      },
      manager,
    );
    const r2 = collectText(c2);

    // 3. Effort switch -> rebuild
    const c3 = await runTurn(
      claudeScript,
      {
        provider: 'claude-cli',
        model: 'claude-haiku-4-5',
        reasoningEffort: 'high',
        sessionId: 'sess-rebuild-1',
        system: 'Sys v1',
        messages: [
          { role: 'user', content: 'Hello v1' },
          { role: 'assistant', content: r1 },
          { role: 'user', content: 'After model switch' },
          { role: 'assistant', content: r2 },
          { role: 'user', content: 'After effort switch' },
        ],
      },
      manager,
    );
    const r3 = collectText(c3);

    // 4. History rewrite / compaction -> rebuild
    const c4 = await runTurn(
      claudeScript,
      {
        provider: 'claude-cli',
        model: 'claude-haiku-4-5',
        reasoningEffort: 'high',
        sessionId: 'sess-rebuild-1',
        system: 'Sys v1',
        messages: [
          { role: 'user', content: 'Compacted summary of prior turns' },
          { role: 'user', content: 'Fresh question after compaction' },
        ],
      },
      manager,
    );
    assert.deepEqual(c4.at(-1), { type: 'finish', reason: { kind: 'stop' } });
    assert.ok(r3.length > 0);

    const events = await readEventLog(logPath);
    const spawns = events.filter((e) => e.type === 'spawn');
    const users = events.filter((e) => e.type === 'user');

    assert.equal(spawns.length, 4);
    const pids = users.map((u) => u.pid);
    assert.equal(new Set(pids).size, 4, 'each signature change or history rewrite must spawn a fresh process');

    // Verify previous processes were disposed on rebuild
    assert.equal(await waitForProcessExit(pids[0]), true);
    assert.equal(await waitForProcessExit(pids[1]), true);
    assert.equal(await waitForProcessExit(pids[2]), true);

    // Rebuilt sessions start with empty session_id and full serialized history
    assert.equal(users[1].sessionId, '');
    assert.ok(users[1].content?.includes('Hello v1'));
    assert.ok(users[1].content?.includes('After model switch'));

    assert.equal(users[3].sessionId, '');
    assert.ok(users[3].content?.includes('Compacted summary of prior turns'));
    assert.ok(users[3].content?.includes('Fresh question after compaction'));

    const stats = manager.getStats();
    assert.equal(stats.coldStarts, 1);
    assert.equal(stats.rebuilds, 3);
    assert.equal(stats.activeSessions, 1);
  } finally {
    await manager.disposeAll();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Claude session disposes dirty processes on abort, error, stop sequence, and tool handoff, then rebuilds cleanly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nexus-claude-dirty-'));
  const logPath = join(dir, 'events.jsonl');
  const manager = new CliSessionManager();

  try {
    const claudeScript = await createPersistentMockClaude(dir, logPath);

    // 1. Abort mid-stream (wait until partial text arrives before aborting)
    const ac = new AbortController();
    const chAbort = new StreamChunkChannel();
    const abortPromise = runClaudeStreamTurn(
      {
        provider: 'claude-cli',
        model: 'claude-sonnet-4-6',
        sessionId: 'sess-dirty-1',
        messages: [{ role: 'user', content: '[HANG_FOR_ABORT]' }],
        signal: ac.signal,
      },
      claudeScript,
      15_000,
      chAbort,
      { sessionManager: manager },
    );
    const abortChunks: StreamChunk[] = [];
    for await (const chunk of chAbort) {
      abortChunks.push(chunk);
      if (chunk.type === 'text-delta' && !ac.signal.aborted) {
        ac.abort();
      }
    }
    await abortPromise;
    assert.equal(collectText(abortChunks), 'partial-');
    assert.equal(abortChunks.at(-1)?.type, 'finish');
    assert.equal((abortChunks.at(-1) as { reason: { kind: string } }).reason.kind, 'aborted');
    assert.equal(manager.getStats().activeSessions, 0, 'aborted session must be evicted and disposed');

    // 2. Next turn recovers cleanly with a new process
    const recoverChunks = await runTurn(
      claudeScript,
      {
        provider: 'claude-cli',
        model: 'claude-sonnet-4-6',
        sessionId: 'sess-dirty-1',
        messages: [{ role: 'user', content: 'Recovered after abort' }],
      },
      manager,
    );
    const recoverReply = collectText(recoverChunks);
    assert.deepEqual(recoverChunks.at(-1), { type: 'finish', reason: { kind: 'stop' } });
    assert.equal(manager.getStats().activeSessions, 1);

    // 3. Error turn evicts hot session
    const errChunks = await runTurn(
      claudeScript,
      {
        provider: 'claude-cli',
        model: 'claude-sonnet-4-6',
        sessionId: 'sess-dirty-1',
        messages: [
          { role: 'user', content: 'Recovered after abort' },
          { role: 'assistant', content: recoverReply },
          { role: 'user', content: '[TRIGGER_ERROR]' },
        ],
      },
      manager,
    );
    assert.deepEqual(errChunks.at(-1), {
      type: 'finish',
      reason: { kind: 'error', failure: { code: 'RATE_LIMIT', message: 'HTTP 429 rate limit exceeded' } },
    });
    assert.equal(manager.getStats().activeSessions, 0, 'errored session must be disposed');

    // 4. Stop sequence truncation evicts session
    const stopChunks = await runTurn(
      claudeScript,
      {
        provider: 'claude-cli',
        model: 'claude-sonnet-4-6',
        sessionId: 'sess-dirty-1',
        stop: ['STOP_HERE'],
        messages: [{ role: 'user', content: '[TRIGGER_STOP]' }],
      },
      manager,
    );
    assert.equal(collectText(stopChunks), 'before-');
    assert.deepEqual(stopChunks.at(-1), { type: 'finish', reason: { kind: 'stop' } });
    assert.equal(manager.getStats().activeSessions, 0, 'stop-sequence truncated session must be disposed');

    // 5. P2 deferred tool call keeps hot session alive awaiting tool results, and invalidation disposes it cleanly
    const toolChunks = await runTurn(
      claudeScript,
      {
        provider: 'claude-cli',
        model: 'claude-sonnet-4-6',
        sessionId: 'sess-dirty-1',
        tools: [{ name: 'lookup', description: 'lookup', parameters: { type: 'object', properties: {} } }],
        messages: [{ role: 'user', content: '[TRIGGER_TOOL]' }],
      },
      manager,
    );
    assert.deepEqual(toolChunks.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } });
    assert.equal(
      manager.getStats().activeSessions,
      1,
      'P2 deferred tool call must keep hot session suspended awaiting real tool results',
    );
    await manager.invalidateSession('claude-cli', 'sess-dirty-1');
    assert.equal(manager.getStats().activeSessions, 0, 'invalidating suspended tool session must dispose it cleanly');

    const events = await readEventLog(logPath);
    const spawns = events.filter((e) => e.type === 'spawn');
    assert.equal(spawns.length, 4, 'abort->recover(reused by error)->stop->tool = 4 spawns total');
    for (const sp of spawns) {
      assert.equal(await waitForProcessExit(sp.pid), true, `process ${sp.pid} must have exited cleanly`);
    }
  } finally {
    await manager.disposeAll();
    await rm(dir, { recursive: true, force: true });
  }
});
