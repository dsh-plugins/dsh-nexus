import assert from 'node:assert/strict';
import { chmodSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runClaudeStreamTurn } from '../src/providers/claude-driver.js';
import type { GenerateOptions, RequestMessage, StreamChunk, ToolCallBlock, ToolSchema } from '../src/providers/dsh-llm-types.js';
import { CliSessionManager } from '../src/providers/session-manager.js';
import { StreamChunkChannel } from '../src/providers/stream-emitter.js';

interface LoggedEvent {
  readonly type:
    | 'spawn'
    | 'initialize'
    | 'user'
    | 'interrupt'
    | 'can_use_tool_result'
    | 'mcp_tool_result'
    | 'mcp_client_aborted';
  readonly pid: number;
  readonly systemPrompt?: string;
  readonly sessionId?: string;
  readonly content?: string;
  readonly callId?: string;
  readonly toolName?: string;
  readonly behavior?: string;
  readonly isError?: boolean;
  readonly resultText?: string;
}

const SAMPLE_TOOLS: ToolSchema[] = [
  {
    name: 'read_alpha',
    description: 'Read alpha value',
    parameters: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] },
  },
  {
    name: 'read_beta',
    description: 'Read beta value',
    parameters: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] },
  },
  {
    name: 'compute_next',
    description: 'Compute second step value',
    parameters: { type: 'object', properties: { seed: { type: 'string' } }, required: ['seed'] },
  },
];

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

async function readEventLog(logPath: string): Promise<LoggedEvent[]> {
  const raw = await readFile(logPath, 'utf8');
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as LoggedEvent);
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

async function runTurn(
  claudeScript: string,
  options: GenerateOptions,
  manager: CliSessionManager,
  timeoutMs = 15_000,
): Promise<StreamChunk[]> {
  const ch = new StreamChunkChannel();
  await runClaudeStreamTurn(options, claudeScript, timeoutMs, ch, { sessionManager: manager });
  return drainChannel(ch);
}

async function createNativeToolMockClaude(dir: string, logPath: string): Promise<string> {
  const scriptPath = join(dir, 'mock-claude-native-tools.mjs');
  const script = `#!/usr/bin/env node
import { appendFileSync, existsSync, unlinkSync } from 'node:fs';
import { createInterface } from 'node:readline';

const logPath = ${JSON.stringify(logPath)};
const disconnectTriggerPath = logPath + '.disconnect';
const earlyResultTriggerPath = logPath + '.early-result';
const pid = process.pid;
const remoteSessionId = 'claude_p2_' + pid;
let rpcSeq = 1;
let reqSeq = 1;
let lastSummary = '';

function log(event) {
  appendFileSync(logPath, JSON.stringify({ pid, ...event }) + '\\n', 'utf8');
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

function parseMcpBridge(argv) {
  const idx = argv.indexOf('--mcp-config');
  if (idx === -1 || !argv[idx + 1]) return null;
  const parsed = JSON.parse(argv[idx + 1]);
  const srv = parsed?.mcpServers?.dsh_bridge;
  if (!srv?.url) return null;
  return {
    url: srv.url,
    token: (srv.headers?.Authorization || '').replace(/^Bearer\\s+/i, ''),
  };
}

const mcp = parseMcpBridge(process.argv.slice(2));
const pendingPermissions = new Map();

function askCanUseTool(toolName, toolUseId, input) {
  const requestId = 'perm_' + (reqSeq++);
  return new Promise((resolve) => {
    pendingPermissions.set(requestId, resolve);
    send({
      type: 'control_request',
      request_id: requestId,
      request: {
        subtype: 'can_use_tool',
        tool_name: toolName,
        tool_use_id: toolUseId,
        input,
      },
    });
  });
}

async function callBridgeTool(bridgeToolName, toolUseId, args, signal) {
  const decision = await askCanUseTool('mcp__dsh_bridge__' + bridgeToolName, toolUseId, args);
  log({
    type: 'can_use_tool_result',
    callId: toolUseId,
    toolName: bridgeToolName,
    behavior: decision?.behavior,
  });
  if (decision?.behavior !== 'allow') {
    throw new Error('Tool denied: ' + bridgeToolName);
  }
  const resp = await fetch(mcp.url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + mcp.token,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: rpcSeq++,
      method: 'tools/call',
      params: {
        name: bridgeToolName,
        arguments: args,
        _meta: { 'claudecode/toolUseId': toolUseId },
      },
    }),
    signal,
  });
  const json = await resp.json();
  const res = json?.result ?? {};
  const text = Array.isArray(res.content)
    ? res.content.filter((c) => c.type === 'text').map((c) => c.text).join('\\n')
    : '';
  const isError = Boolean(res.isError);
  log({
    type: 'mcp_tool_result',
    callId: toolUseId,
    toolName: bridgeToolName,
    isError,
    resultText: text,
  });
  return { text, isError };
}

function finishText(text, usage = { input_tokens: 40, output_tokens: 18, cache_read_input_tokens: 12 }) {
  lastSummary = text;
  send({
    type: 'stream_event',
    session_id: remoteSessionId,
    event: { type: 'content_block_delta', delta: { type: 'text_delta', text } },
  });
  send({
    type: 'result',
    subtype: 'success',
    is_error: false,
    session_id: remoteSessionId,
    result: text,
    usage,
  });
}

log({ type: 'spawn' });

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);

  if (msg.type === 'control_request') {
    const subtype = msg.request?.subtype;
    if (subtype === 'initialize') {
      log({ type: 'initialize', systemPrompt: msg.request?.systemPrompt });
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
    const resolver = reqId ? pendingPermissions.get(reqId) : undefined;
    if (resolver) {
      pendingPermissions.delete(reqId);
      resolver(msg.response?.response);
    }
    return;
  }

  if (msg.type === 'user') {
    const content = typeof msg.message?.content === 'string' ? msg.message.content : '';
    log({
      type: 'user',
      sessionId: msg.session_id,
      content,
    });
    send({ type: 'system', subtype: 'init', session_id: remoteSessionId });

    if (content.includes('[SCENARIO:PARALLEL_2]')) {
      void (async () => {
        send({
          type: 'stream_event',
          session_id: remoteSessionId,
          event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Fetching both values.' } },
        });
        send({
          type: 'assistant',
          session_id: remoteSessionId,
          message: {
            content: [
              { type: 'text', text: 'Fetching both values.' },
              { type: 'tool_use', id: 'toolu_par_a', name: 'mcp__dsh_bridge__read_alpha', input: { key: 'A' } },
              { type: 'tool_use', id: 'toolu_par_b', name: 'mcp__dsh_bridge__read_beta', input: { key: 'B' } },
            ],
          },
        });
        const p1 = callBridgeTool('read_alpha', 'toolu_par_a', { key: 'A' });
        await new Promise((r) => setTimeout(r, 25));
        const p2 = callBridgeTool('read_beta', 'toolu_par_b', { key: 'B' });
        const [r1, r2] = await Promise.all([p1, p2]);
        finishText('combined=' + r1.text + '+' + r2.text + ';pid=' + pid + ';sid=' + remoteSessionId);
      })().catch(() => {});
      return;
    }

    if (content.includes('[SCENARIO:MULTI_STEP]')) {
      void (async () => {
        send({
          type: 'assistant',
          session_id: remoteSessionId,
          message: {
            content: [
              { type: 'tool_use', id: 'toolu_step1', name: 'mcp__dsh_bridge__read_alpha', input: { key: 'seed' } },
            ],
          },
        });
        const r1 = await callBridgeTool('read_alpha', 'toolu_step1', { key: 'seed' });

        send({
          type: 'assistant',
          session_id: remoteSessionId,
          message: {
            content: [
              { type: 'tool_use', id: 'toolu_step2', name: 'mcp__dsh_bridge__compute_next', input: { seed: r1.text } },
            ],
          },
        });
        const r2 = await callBridgeTool('compute_next', 'toolu_step2', { seed: r1.text });
        finishText('chain=' + r1.text + '->' + r2.text + ';pid=' + pid);
      })().catch(() => {});
      return;
    }

    if (content.includes('[SCENARIO:TOOL_ERROR]')) {
      void (async () => {
        send({
          type: 'assistant',
          session_id: remoteSessionId,
          message: {
            content: [
              { type: 'tool_use', id: 'toolu_err_1', name: 'mcp__dsh_bridge__read_alpha', input: { key: 'missing' } },
            ],
          },
        });
        const r1 = await callBridgeTool('read_alpha', 'toolu_err_1', { key: 'missing' });
        finishText('observed_error=' + r1.isError + ';msg=' + r1.text);
      })().catch(() => {});
      return;
    }

    if (content.includes('[SCENARIO:CLIENT_DISCONNECT]')) {
      void (async () => {
        send({
          type: 'assistant',
          session_id: remoteSessionId,
          message: {
            content: [
              { type: 'tool_use', id: 'toolu_drop_1', name: 'mcp__dsh_bridge__read_alpha', input: { key: 'slow' } },
            ],
          },
        });
        const ac = new AbortController();
        const disconnectTimer = setInterval(() => {
          if (existsSync(disconnectTriggerPath)) {
            clearInterval(disconnectTimer);
            try {
              unlinkSync(disconnectTriggerPath);
            } catch {
              // ignore
            }
            log({ type: 'mcp_client_aborted', callId: 'toolu_drop_1' });
            ac.abort();
          }
        }, 15);
        disconnectTimer.unref?.();
        try {
          await callBridgeTool('read_alpha', 'toolu_drop_1', { key: 'slow' }, ac.signal);
        } catch {
          // Simulate Claude MCP timeout leaving process alive until next turn inspects it
        } finally {
          clearInterval(disconnectTimer);
        }
      })().catch(() => {});
      return;
    }

    if (content.includes('[SCENARIO:CRASH_SUSPENDED]')) {
      void (async () => {
        send({
          type: 'assistant',
          session_id: remoteSessionId,
          message: {
            content: [
              { type: 'tool_use', id: 'toolu_crash_1', name: 'mcp__dsh_bridge__read_alpha', input: { key: 'boom' } },
            ],
          },
        });
        await callBridgeTool('read_alpha', 'toolu_crash_1', { key: 'boom' });
      })().catch(() => {});
      return;
    }

    if (content.includes('[SCENARIO:EARLY_RESULT_SUSPENDED]')) {
      void (async () => {
        send({
          type: 'assistant',
          session_id: remoteSessionId,
          message: {
            content: [
              { type: 'tool_use', id: 'toolu_early_1', name: 'mcp__dsh_bridge__read_alpha', input: { key: 'early' } },
            ],
          },
        });
        const earlyTimer = setInterval(() => {
          if (existsSync(earlyResultTriggerPath)) {
            clearInterval(earlyTimer);
            try {
              unlinkSync(earlyResultTriggerPath);
            } catch {
              // ignore
            }
            send({
              type: 'result',
              subtype: 'error_during_execution',
              is_error: true,
              session_id: remoteSessionId,
              errors: ['MCP tool execution timed out after 60s'],
            });
          }
        }, 15);
        earlyTimer.unref?.();
        try {
          await callBridgeTool('read_alpha', 'toolu_early_1', { key: 'early' });
        } finally {
          clearInterval(earlyTimer);
        }
      })().catch(() => {});
      return;
    }

    if (content.includes('[SCENARIO:HANG_AFTER_RESUME]')) {
      void (async () => {
        send({
          type: 'assistant',
          session_id: remoteSessionId,
          message: {
            content: [
              { type: 'tool_use', id: 'toolu_abort_1', name: 'mcp__dsh_bridge__read_alpha', input: { key: 'wait' } },
            ],
          },
        });
        await callBridgeTool('read_alpha', 'toolu_abort_1', { key: 'wait' });
        send({
          type: 'stream_event',
          session_id: remoteSessionId,
          event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'resumed-partial-' } },
        });
        // Hang waiting for caller abort
      })().catch(() => {});
      return;
    }

    // Normal continuation turn
    finishText('followup;prev=' + lastSummary + ';sid_in=' + (msg.session_id || 'EMPTY') + ';echo=' + content);
  }
});
`;
  await writeFile(scriptPath, script, 'utf8');
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

test('Claude deferred MCP resolves parallel tool_use out-of-order on same PID/session without interrupt, then continues seamlessly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nexus-claude-p2-parallel-'));
  const logPath = join(dir, 'events.jsonl');
  const manager = new CliSessionManager();

  try {
    const claudeScript = await createNativeToolMockClaude(dir, logPath);
    const baseOpts = {
      provider: 'claude-cli',
      model: 'claude-sonnet-4-6',
      sessionId: 'sess-p2-parallel',
      system: 'Be exact.',
      tools: SAMPLE_TOOLS,
    };

    // Turn 1A: trigger 2 parallel tool calls
    const u1: RequestMessage = { role: 'user', content: '[SCENARIO:PARALLEL_2] fetch A and B' };
    const chunks1A = await runTurn(claudeScript, { ...baseOpts, messages: [u1] }, manager);
    const text1A = collectText(chunks1A);
    const calls1A = collectToolCalls(chunks1A);
    assert.equal(text1A, 'Fetching both values.');
    assert.equal(calls1A.length, 2);
    assert.deepEqual(
      calls1A.map((c) => ({ id: c.id, name: c.name })),
      [
        { id: 'toolu_par_a', name: 'read_alpha' },
        { id: 'toolu_par_b', name: 'read_beta' },
      ],
    );
    assert.deepEqual(chunks1A.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } });
    assert.equal(manager.getStats().activeSessions, 1);

    // Turn 1B: return tool results in REVERSE order (toolu_par_b first, then toolu_par_a)
    const a1: RequestMessage = {
      role: 'assistant',
      content: [
        { type: 'text', text: text1A },
        ...calls1A,
      ],
    };
    const tB: RequestMessage = {
      role: 'tool',
      source: { callId: 'toolu_par_b' },
      content: 'VAL_BETA_99',
    };
    const tA: RequestMessage = {
      role: 'tool',
      source: { callId: 'toolu_par_a' },
      content: 'VAL_ALPHA_42',
    };

    const chunks1B = await runTurn(claudeScript, { ...baseOpts, messages: [u1, a1, tB, tA] }, manager);
    const text1B = collectText(chunks1B);
    assert.deepEqual(chunks1B.at(-1), { type: 'finish', reason: { kind: 'stop' } });
    assert.match(text1B, /^combined=VAL_ALPHA_42\+VAL_BETA_99;pid=\d+;sid=claude_p2_\d+$/);
    assert.equal(manager.getStats().toolResumes, 1);
    assert.equal(manager.getStats().rebuilds, 0);

    // Turn 2: normal continuation on the exact same session and PID
    const a2: RequestMessage = { role: 'assistant', content: text1B };
    const u2: RequestMessage = { role: 'user', content: 'Repeat the values.' };
    const chunks2 = await runTurn(claudeScript, { ...baseOpts, messages: [u1, a1, tB, tA, a2, u2] }, manager);
    const text2 = collectText(chunks2);
    assert.deepEqual(chunks2.at(-1), { type: 'finish', reason: { kind: 'stop' } });
    assert.ok(text2.includes('prev=combined=VAL_ALPHA_42+VAL_BETA_99'));
    assert.ok(text2.includes('echo=Repeat the values.'));

    const events = await readEventLog(logPath);
    const spawns = events.filter((e) => e.type === 'spawn');
    const inits = events.filter((e) => e.type === 'initialize');
    const users = events.filter((e) => e.type === 'user');
    const interrupts = events.filter((e) => e.type === 'interrupt');

    assert.equal(spawns.length, 1, 'must reuse a single Claude process across Turn 1A, 1B, and Turn 2');
    assert.equal(interrupts.length, 0, 'must never prematurely interrupt assistant.tool_use');
    assert.ok(inits[0].systemPrompt?.includes('[DSH Runtime Tools]'), 'must inject native tool directive');
    assert.ok(!inits[0].systemPrompt?.includes('immediately hands the call back'), 'must not use handoff directive');
    assert.equal(users.length, 2, 'only Turn 1A and Turn 2 send user frames; Turn 1B resumes via MCP');
    assert.equal(users[0].pid, users[1].pid);
    assert.equal(users[1].sessionId, `claude_p2_${spawns[0].pid}`);

    const stats = manager.getStats();
    assert.equal(stats.coldStarts, 1);
    assert.equal(stats.toolResumes, 1);
    assert.equal(stats.hits, 1);
    assert.equal(stats.rebuilds, 0);

    const pid = spawns[0].pid;
    await manager.disposeAll();
    assert.equal(await waitForProcessExit(pid), true, 'disposeAll must leave zero orphan processes');
  } finally {
    await manager.disposeAll();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Claude deferred MCP supports multi-step nested tool chains on one persistent session', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nexus-claude-p2-chain-'));
  const logPath = join(dir, 'events.jsonl');
  const manager = new CliSessionManager();

  try {
    const claudeScript = await createNativeToolMockClaude(dir, logPath);
    const baseOpts = {
      provider: 'claude-cli',
      model: 'claude-sonnet-4-6',
      sessionId: 'sess-p2-chain',
      tools: SAMPLE_TOOLS,
    };

    // Step 1A: first tool batch
    const u1: RequestMessage = { role: 'user', content: '[SCENARIO:MULTI_STEP]' };
    const c1 = await runTurn(claudeScript, { ...baseOpts, messages: [u1] }, manager);
    const calls1 = collectToolCalls(c1);
    assert.equal(calls1.length, 1);
    assert.equal(calls1[0].id, 'toolu_step1');
    assert.deepEqual(c1.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } });

    // Step 1B: resolve first tool -> Claude triggers second tool batch
    const a1: RequestMessage = { role: 'assistant', content: calls1 };
    const t1: RequestMessage = { role: 'tool', source: { callId: 'toolu_step1' }, content: 'SEED-7' };
    const c2 = await runTurn(claudeScript, { ...baseOpts, messages: [u1, a1, t1] }, manager);
    const calls2 = collectToolCalls(c2);
    assert.equal(calls2.length, 1);
    assert.equal(calls2[0].id, 'toolu_step2');
    assert.equal(calls2[0].name, 'compute_next');
    assert.deepEqual(JSON.parse(calls2[0].arguments), { seed: 'SEED-7' });
    assert.deepEqual(c2.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } });

    // Step 1C: resolve second tool -> final text stop
    const a2: RequestMessage = { role: 'assistant', content: calls2 };
    const t2: RequestMessage = { role: 'tool', source: { callId: 'toolu_step2' }, content: 'FINAL-49' };
    const c3 = await runTurn(claudeScript, { ...baseOpts, messages: [u1, a1, t1, a2, t2] }, manager);
    const finalText = collectText(c3);
    assert.deepEqual(c3.at(-1), { type: 'finish', reason: { kind: 'stop' } });
    assert.match(finalText, /^chain=SEED-7->FINAL-49;pid=\d+$/);

    const events = await readEventLog(logPath);
    const spawns = events.filter((e) => e.type === 'spawn');
    const interrupts = events.filter((e) => e.type === 'interrupt');
    assert.equal(spawns.length, 1);
    assert.equal(interrupts.length, 0);
    assert.equal(manager.getStats().toolResumes, 2);
    assert.equal(manager.getStats().rebuilds, 0);

    await manager.disposeAll();
    assert.equal(await waitForProcessExit(spawns[0].pid), true);
  } finally {
    await manager.disposeAll();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Claude deferred MCP propagates tool isError=true back through MCP result payload', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nexus-claude-p2-toolerr-'));
  const logPath = join(dir, 'events.jsonl');
  const manager = new CliSessionManager();

  try {
    const claudeScript = await createNativeToolMockClaude(dir, logPath);
    const baseOpts = {
      provider: 'claude-cli',
      model: 'claude-sonnet-4-6',
      sessionId: 'sess-p2-err',
      tools: SAMPLE_TOOLS,
    };

    const u1: RequestMessage = { role: 'user', content: '[SCENARIO:TOOL_ERROR]' };
    const c1 = await runTurn(claudeScript, { ...baseOpts, messages: [u1] }, manager);
    const calls1 = collectToolCalls(c1);
    assert.equal(calls1.length, 1);
    assert.equal(calls1[0].id, 'toolu_err_1');

    const a1: RequestMessage = { role: 'assistant', content: calls1 };
    const t1: RequestMessage = {
      role: 'tool',
      source: { callId: 'toolu_err_1', isError: true },
      isError: true,
      content: 'ENOENT: key missing',
    };
    const c2 = await runTurn(claudeScript, { ...baseOpts, messages: [u1, a1, t1] }, manager);
    assert.deepEqual(c2.at(-1), { type: 'finish', reason: { kind: 'stop' } });
    assert.equal(collectText(c2), 'observed_error=true;msg=ENOENT: key missing');

    const events = await readEventLog(logPath);
    const mcpRes = events.find((e) => e.type === 'mcp_tool_result' && e.callId === 'toolu_err_1');
    assert.equal(mcpRes?.isError, true);
    assert.equal(mcpRes?.resultText, 'ENOENT: key missing');
    assert.equal(manager.getStats().activeSessions, 1, 'tool error result keeps healthy Claude session reusable');

    const pid = events.find((e) => e.type === 'spawn')!.pid;
    await manager.disposeAll();
    assert.equal(await waitForProcessExit(pid), true);
  } finally {
    await manager.disposeAll();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Claude deferred MCP fails explicitly without re-running tools on mid-suspend disconnect, process exit, early result, or abort', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nexus-claude-p2-fail-'));
  const manager = new CliSessionManager();

  try {
    // 1. Mid-suspend MCP client disconnect (simulates Claude MCP 60s timeout)
    {
      const logPath = join(dir, 'disconnect.jsonl');
      const claudeScript = await createNativeToolMockClaude(dir, logPath);
      const baseOpts = {
        provider: 'claude-cli',
        model: 'claude-sonnet-4-6',
        sessionId: 'sess-p2-disconnect',
        tools: SAMPLE_TOOLS,
      };

      const u1: RequestMessage = { role: 'user', content: '[SCENARIO:CLIENT_DISCONNECT]' };
      const c1 = await runTurn(claudeScript, { ...baseOpts, messages: [u1] }, manager);
      const calls1 = collectToolCalls(c1);
      assert.equal(calls1.length, 1);

      const eventsBeforeDrop = await readEventLog(logPath);
      const pid = eventsBeforeDrop.find((e) => e.type === 'spawn')!.pid;
      // Deterministically trigger MCP client HTTP abort while suspended
      await writeFile(`${logPath}.disconnect`, '1', 'utf8');
      for (let i = 0; i < 40; i++) {
        const evs = await readEventLog(logPath);
        if (evs.some((e) => e.type === 'mcp_client_aborted')) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      await new Promise((r) => setTimeout(r, 80));

      const a1: RequestMessage = { role: 'assistant', content: calls1 };
      const t1: RequestMessage = { role: 'tool', source: { callId: 'toolu_drop_1' }, content: 'LATE_RESULT' };
      const c2 = await runTurn(claudeScript, { ...baseOpts, messages: [u1, a1, t1] }, manager);
      const finish = c2.at(-1);
      assert.equal(finish?.type, 'finish');
      assert.equal(finish.reason.kind, 'error');
      assert.equal(finish.reason.failure.code, 'TRANSPORT');
      assert.equal(manager.getStats().activeSessions, 0);

      const events = await readEventLog(logPath);
      const spawns = events.filter((e) => e.type === 'spawn');
      const users = events.filter((e) => e.type === 'user');
      assert.equal(spawns.length, 1, 'must NOT spawn a new process or silently re-run side-effectful tools');
      assert.equal(users.length, 1);
      assert.equal(await waitForProcessExit(spawns[0].pid), true);
    }

    // 2. Mid-suspend process exit
    {
      const logPath = join(dir, 'crash.jsonl');
      const claudeScript = await createNativeToolMockClaude(dir, logPath);
      const baseOpts = {
        provider: 'claude-cli',
        model: 'claude-sonnet-4-6',
        sessionId: 'sess-p2-crash',
        tools: SAMPLE_TOOLS,
      };

      const u1: RequestMessage = { role: 'user', content: '[SCENARIO:CRASH_SUSPENDED]' };
      const c1 = await runTurn(claudeScript, { ...baseOpts, messages: [u1] }, manager);
      const calls1 = collectToolCalls(c1);
      assert.equal(calls1.length, 1);

      const eventsBeforeCrash = await readEventLog(logPath);
      const pid = eventsBeforeCrash.find((e) => e.type === 'spawn')!.pid;
      process.kill(pid, 'SIGKILL');
      assert.equal(await waitForProcessExit(pid), true);
      await new Promise((r) => setTimeout(r, 50));

      const a1: RequestMessage = { role: 'assistant', content: calls1 };
      const t1: RequestMessage = { role: 'tool', source: { callId: 'toolu_crash_1' }, content: 'RESULT' };
      const c2 = await runTurn(claudeScript, { ...baseOpts, messages: [u1, a1, t1] }, manager);
      const finish = c2.at(-1);
      assert.equal(finish?.type, 'finish');
      assert.equal(finish.reason.kind, 'error');
      assert.equal(finish.reason.failure.code, 'TRANSPORT');
      assert.equal(manager.getStats().activeSessions, 0);

      const events = await readEventLog(logPath);
      assert.equal(events.filter((e) => e.type === 'spawn').length, 1, 'must NOT silently rebuild after crash during tool suspend');
      assert.equal(events.filter((e) => e.type === 'user').length, 1);
    }

    // 3. Premature result frame during suspend
    {
      const logPath = join(dir, 'early-result.jsonl');
      const claudeScript = await createNativeToolMockClaude(dir, logPath);
      const baseOpts = {
        provider: 'claude-cli',
        model: 'claude-sonnet-4-6',
        sessionId: 'sess-p2-early',
        tools: SAMPLE_TOOLS,
      };

      const u1: RequestMessage = { role: 'user', content: '[SCENARIO:EARLY_RESULT_SUSPENDED]' };
      const c1 = await runTurn(claudeScript, { ...baseOpts, messages: [u1] }, manager);
      const calls1 = collectToolCalls(c1);
      assert.equal(calls1.length, 1);

      const eventsBeforeEarly = await readEventLog(logPath);
      const pid = eventsBeforeEarly.find((e) => e.type === 'spawn')!.pid;
      await writeFile(`${logPath}.early-result`, '1', 'utf8');
      for (let i = 0; i < 50; i++) {
        try {
          await readFile(`${logPath}.early-result`, 'utf8');
          await new Promise((r) => setTimeout(r, 20));
        } catch {
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 120));

      const a1: RequestMessage = { role: 'assistant', content: calls1 };
      const t1: RequestMessage = { role: 'tool', source: { callId: 'toolu_early_1' }, content: 'RESULT' };
      const c2 = await runTurn(claudeScript, { ...baseOpts, messages: [u1, a1, t1] }, manager);
      const finish = c2.at(-1);
      assert.equal(finish?.type, 'finish');
      assert.equal(finish.reason.kind, 'error');
      assert.equal(finish.reason.failure.code, 'TRANSPORT');
      assert.equal(manager.getStats().activeSessions, 0);

      const events = await readEventLog(logPath);
      const spawns = events.filter((e) => e.type === 'spawn');
      assert.equal(spawns.length, 1);
      assert.equal(await waitForProcessExit(spawns[0].pid), true);
    }

    // 4. Caller abort during resumed tool turn cleans up process without orphans
    {
      const logPath = join(dir, 'abort-resume.jsonl');
      const claudeScript = await createNativeToolMockClaude(dir, logPath);
      const baseOpts = {
        provider: 'claude-cli',
        model: 'claude-sonnet-4-6',
        sessionId: 'sess-p2-abort',
        tools: SAMPLE_TOOLS,
      };

      const u1: RequestMessage = { role: 'user', content: '[SCENARIO:HANG_AFTER_RESUME]' };
      const c1 = await runTurn(claudeScript, { ...baseOpts, messages: [u1] }, manager);
      const calls1 = collectToolCalls(c1);
      assert.equal(calls1.length, 1);

      const a1: RequestMessage = { role: 'assistant', content: calls1 };
      const t1: RequestMessage = { role: 'tool', source: { callId: 'toolu_abort_1' }, content: 'OK' };
      const ac = new AbortController();
      const ch = new StreamChunkChannel();
      const resumePromise = runClaudeStreamTurn(
        { ...baseOpts, messages: [u1, a1, t1], signal: ac.signal },
        claudeScript,
        15_000,
        ch,
        { sessionManager: manager },
      );

      const resumedChunks: StreamChunk[] = [];
      for await (const chunk of ch) {
        resumedChunks.push(chunk);
        if (chunk.type === 'text-delta' && !ac.signal.aborted) {
          ac.abort();
        }
      }
      await resumePromise;

      assert.equal(collectText(resumedChunks), 'resumed-partial-');
      const finish = resumedChunks.at(-1);
      assert.equal(finish?.type, 'finish');
      assert.equal(finish.reason.kind, 'aborted');
      assert.equal(manager.getStats().activeSessions, 0);

      const events = await readEventLog(logPath);
      const spawns = events.filter((e) => e.type === 'spawn');
      assert.equal(spawns.length, 1);
      assert.equal(await waitForProcessExit(spawns[0].pid), true, 'aborted tool-resume process must exit cleanly');
    }
  } finally {
    await manager.disposeAll();
    await rm(dir, { recursive: true, force: true });
  }
});
