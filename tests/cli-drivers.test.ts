import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { planCliInvocation } from '../src/cli/cli-spawn.js';
import { probeAgyCli, runAgyStreamTurn } from '../src/providers/agy-driver.js';
import { probeClaudeCli, runClaudeStreamTurn } from '../src/providers/claude-driver.js';
import { probeCodexCli, runCodexStreamTurn } from '../src/providers/codex-driver.js';
import type { StreamChunk } from '../src/providers/dsh-llm-types.js';
import { StreamChunkChannel } from '../src/providers/stream-emitter.js';

async function drainChannel(channel: StreamChunkChannel): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = [];
  for await (const chunk of channel) {
    chunks.push(chunk);
  }
  return chunks;
}

async function createMockScript(dir: string, filename: string, body: string): Promise<string> {
  const fullPath = join(dir, filename);
  await writeFile(fullPath, `#!/usr/bin/env node\n${body.trimStart()}`, 'utf8');
  chmodSync(fullPath, 0o755);
  return fullPath;
}

test('planCliInvocation handles Windows .cmd BatBadBut quoting and .mjs node resolution', () => {
  const cmdPlan = planCliInvocation('codex', ['--model', 'gpt-5.4', 'say "%PATH%" & "hi"'], {
    platform: 'win32',
    env: { PATH: 'C:\\tools', PATHEXT: '.CMD;.EXE', ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
    existsFile: (p) => p.toLowerCase() === 'c:\\tools\\codex.cmd',
  });
  assert.equal(cmdPlan.command, 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(cmdPlan.windowsVerbatimArguments, true);
  assert.match(cmdPlan.args.join(' '), /%%cd:~,%PATH%%cd:~,%/);

  const mjsPlan = planCliInvocation('C:\\tools\\mock.mjs', ['--version'], {
    platform: 'win32',
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    existsFile: (p) => p.toLowerCase() === 'c:\\tools\\mock.mjs',
  });
  assert.equal(mjsPlan.command, 'C:\\Program Files\\nodejs\\node.exe');
  assert.deepEqual(mjsPlan.args, ['C:\\tools\\mock.mjs', '--version']);
});

test('Codex driver probes paginated models, streams reasoning+text+disjoint usage, blocks native approvals, captures parallel MCP calls, and aborts cleanly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nexus-test-codex-'));
  try {
    const codexScript = await createMockScript(
      dir,
      'mock-codex.mjs',
      `
import { createInterface } from 'node:readline';

if (process.argv.includes('--version')) {
  console.log('codex-cli 0.99.0-mock');
  process.exit(0);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let bridgeUrl = '';
let bridgeToken = '';
let pendingTurnInterrupt = false;
let deniedApprovalRecorded = false;

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

rl.on('line', async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);

  if (msg.id !== undefined && msg.method === undefined) {
    if (msg.result?.decision === 'decline') {
      deniedApprovalRecorded = true;
    }
    return;
  }

  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'codex-mock' } } });
    return;
  }
  if (msg.method === 'model/list') {
    if (!msg.params?.cursor) {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          data: [
            {
              id: 'gpt-5.4',
              displayName: 'GPT-5.4',
              isDefault: true,
              defaultReasoningEffort: 'medium',
              contextWindow: 400000,
              supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'medium' }, { reasoningEffort: 'high' }],
            },
            { id: 'hidden-model', hidden: true },
          ],
          nextCursor: 'page2',
        },
      });
    } else {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          data: [{ id: 'gpt-5.3-codex', name: 'GPT-5.3 Codex', supportedReasoningEfforts: ['low', 'high'] }],
        },
      });
    }
    return;
  }
  if (msg.method === 'thread/start') {
    const bridge = msg.params?.config?.mcp_servers?.dsh_bridge;
    if (bridge) {
      bridgeUrl = bridge.url;
      bridgeToken = (bridge.http_headers?.Authorization || '').replace(/^Bearer\\s+/i, '');
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr_1' }, model: msg.params?.model } });
    return;
  }
  if (msg.method === 'turn/start') {
    const text = msg.params?.input?.[0]?.text || '';
    send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn_1' } } });
    send({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: 'thr_1', turn: { id: 'turn_1' } } });

    if (text.includes('[TRIGGER_NATIVE_DENY_AND_CHAT]')) {
      send({ jsonrpc: '2.0', id: 'srv_1', method: 'item/commandExecution/requestApproval', params: { command: 'rm -rf /' } });
      await new Promise((r) => setTimeout(r, 40));
      send({ jsonrpc: '2.0', method: 'item/reasoning/summaryTextDelta', params: { threadId: 'thr_1', delta: 'Thinking carefully.' } });
      send({
        jsonrpc: '2.0',
        method: 'item/agentMessage/delta',
        params: { threadId: 'thr_1', delta: 'denied=' + deniedApprovalRecorded + ';effort=' + msg.params?.effort },
      });
      send({
        jsonrpc: '2.0',
        method: 'thread/tokenUsage/updated',
        params: { threadId: 'thr_1', tokenUsage: { last: { inputTokens: 120, cachedInputTokens: 50, outputTokens: 20, reasoningOutputTokens: 5 } } },
      });
      send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed' } } });
      return;
    }

    if (text.includes('[TRIGGER_PARALLEL_MCP]')) {
      const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + bridgeToken };
      await fetch(bridgeUrl, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
      await Promise.all([
        fetch(bridgeUrl, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'read_file', arguments: { path: 'a.ts' } } }) }),
        fetch(bridgeUrl, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'run_code', arguments: { code: 'return 42' } } }) }),
      ]);
      return;
    }

    if (text.includes('[TRIGGER_ABORT]')) {
      pendingTurnInterrupt = true;
      send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId: 'thr_1', delta: 'partial-' } });
      return;
    }

    if (text.includes('[TRIGGER_RATE_LIMIT]')) {
      send({
        jsonrpc: '2.0',
        method: 'turn/completed',
        params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'failed', error: { message: 'HTTP 429 rate limit exceeded' } } },
      });
      return;
    }
  }
  if (msg.method === 'turn/interrupt') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    if (pendingTurnInterrupt) {
      pendingTurnInterrupt = false;
      send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'interrupted' } } });
    }
  }
});
`,
    );

    // On POSIX node scripts are directly executable; call node wrapper to ensure uniform execution
    const probe = await probeCodexCli(codexScript);
    assert.equal(probe.installed, true);
    assert.equal(probe.version, 'codex-cli 0.99.0-mock');
    assert.deepEqual(
      probe.models.map((m) => m.id),
      ['gpt-5.4', 'gpt-5.3-codex'],
    );
    assert.equal(probe.models[0].contextWindow, 400000);
    assert.deepEqual(probe.models[0].reasoningEfforts, ['low', 'medium', 'high']);

    // Plain turn + approval denial + disjoint usage
    const ch1 = new StreamChunkChannel();
    await runCodexStreamTurn(
      {
        provider: 'codex-cli',
        model: 'gpt-5.4',
        reasoningEffort: 'high',
        messages: [{ role: 'user', content: '[TRIGGER_NATIVE_DENY_AND_CHAT]' }],
      },
      codexScript,
      15_000,
      ch1,
    );
    const chunks1 = await drainChannel(ch1);
    const text1 = chunks1
      .filter((c) => c.type === 'text-delta')
      .map((c) => c.text)
      .join('');
    assert.equal(text1, 'denied=true;effort=high');
    const usageChunk = chunks1.find((c) => c.type === 'usage');
    assert.deepEqual(usageChunk, {
      type: 'usage',
      usage: { inputTokens: 70, outputTokens: 20, cacheReadTokens: 50, reasoningTokens: 5 },
    });
    assert.deepEqual(chunks1.at(-1), { type: 'finish', reason: { kind: 'stop' } });

    // Parallel MCP tool-call capture
    const ch2 = new StreamChunkChannel();
    await runCodexStreamTurn(
      {
        provider: 'codex-cli',
        model: 'gpt-5.4',
        messages: [{ role: 'user', content: '[TRIGGER_PARALLEL_MCP]' }],
        tools: [
          { name: 'read_file', description: 'read', parameters: { type: 'object', properties: {} } },
          { name: 'run_code', description: 'run', parameters: { type: 'object', properties: {} } },
        ],
      },
      codexScript,
      15_000,
      ch2,
    );
    const chunks2 = await drainChannel(ch2);
    const calls2 = chunks2.filter((c) => c.type === 'block-end' && c.block.type === 'tool-call');
    assert.equal(calls2.length, 2);
    assert.deepEqual(chunks2.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } });

    // AbortSignal cancellation
    const ac = new AbortController();
    const ch3 = new StreamChunkChannel();
    const abortRun = runCodexStreamTurn(
      {
        provider: 'codex-cli',
        model: 'gpt-5.4',
        messages: [{ role: 'user', content: '[TRIGGER_ABORT]' }],
        signal: ac.signal,
      },
      codexScript,
      15_000,
      ch3,
    );
    setTimeout(() => ac.abort(), 80);
    await abortRun;
    const chunks3 = await drainChannel(ch3);
    assert.equal(chunks3.at(-1)?.type, 'finish');
    assert.equal((chunks3.at(-1) as { reason: { kind: string } }).reason.kind, 'aborted');

    // Rate limit classification
    const ch4 = new StreamChunkChannel();
    await runCodexStreamTurn(
      {
        provider: 'codex-cli',
        model: 'gpt-5.4',
        messages: [{ role: 'user', content: '[TRIGGER_RATE_LIMIT]' }],
      },
      codexScript,
      15_000,
      ch4,
    );
    const chunks4 = await drainChannel(ch4);
    assert.deepEqual(chunks4.at(-1), {
      type: 'finish',
      reason: { kind: 'error', failure: { code: 'RATE_LIMIT', message: 'HTTP 429 rate limit exceeded' } },
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Claude driver discovers models, enforces -p and --tools "", denies built-in can_use_tool, and captures tool_use + streaming text', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nexus-test-claude-'));
  try {
    const claudeScript = await createMockScript(
      dir,
      'mock-claude.mjs',
      `
import { createInterface } from 'node:readline';

if (process.argv.includes('--version')) {
  console.log('2.1.11-mock (Claude Code)');
  process.exit(0);
}

const args = process.argv.slice(2);
const hasPrintFlag = args.includes('-p');
const toolsIdx = args.indexOf('--tools');
const emptyToolsFlag = toolsIdx !== -1 && args[toolsIdx + 1] === '';
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

let builtinDenied = false;

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === 'control_request') {
    const subtype = msg.request?.subtype;
    if (subtype === 'initialize') {
      send({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: msg.request_id,
          response: {
            account: { email: 'secret-should-be-ignored@example.com' },
            models: [
              { value: 'default', resolvedModel: 'claude-sonnet-4-6' },
              { value: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6', resolvedModel: 'claude-sonnet-4-6', supportedEffortLevels: ['low', 'medium', 'high'] },
              { value: 'claude-opus-4-6', displayName: 'Claude Opus 4.6', supportedEffortLevels: ['medium', 'high', 'max'] },
            ],
          },
        },
      });
      return;
    }
    if (subtype === 'interrupt') {
      send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
      return;
    }
  }

  if (msg.type === 'control_response' && msg.response?.response?.behavior === 'deny') {
    builtinDenied = true;
    send({
      type: 'stream_event',
      event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'Claude thinking...' } },
    });
    send({
      type: 'stream_event',
      event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'print=' + hasPrintFlag + ';emptyTools=' + emptyToolsFlag + ';denied=' + builtinDenied } },
    });
    send({
      type: 'result',
      subtype: 'success',
      is_error: false,
      usage: { input_tokens: 45, output_tokens: 15, cache_read_input_tokens: 10 },
    });
    return;
  }

  if (msg.type === 'user') {
    const content = msg.message?.content || '';
    if (content.includes('[TRIGGER_TOOL_USE]')) {
      send({
        type: 'assistant',
        message: {
          content: [
            { type: 'tool_use', id: 'toolu_1', name: 'mcp__dsh_bridge__run_code', input: { code: 'print(123)' } },
            { type: 'tool_use', id: 'toolu_2', name: 'mcp__dsh_bridge__read_file', input: { path: 'x.txt' } },
          ],
        },
      });
      return;
    }
    // First ask can_use_tool for a native Bash call to ensure the driver rejects it
    send({
      type: 'control_request',
      request_id: 'req_bash_1',
      request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'whoami' } },
    });
  }
});
`,
    );

    const probe = await probeClaudeCli(claudeScript);
    assert.equal(probe.installed, true);
    assert.equal(probe.version, '2.1.11-mock (Claude Code)');
    assert.deepEqual(
      probe.models.map((m) => m.id),
      ['claude-sonnet-4-6', 'claude-opus-4-6'],
    );
    assert.equal(probe.models[0].isDefault, true);

    const ch1 = new StreamChunkChannel();
    await runClaudeStreamTurn(
      {
        provider: 'claude-cli',
        model: 'claude-sonnet-4-6',
        reasoningEffort: 'high',
        messages: [{ role: 'user', content: 'hi' }],
      },
      claudeScript,
      15_000,
      ch1,
    );
    const chunks1 = await drainChannel(ch1);
    const text1 = chunks1
      .filter((c) => c.type === 'text-delta')
      .map((c) => c.text)
      .join('');
    assert.equal(text1, 'print=true;emptyTools=true;denied=true');
    assert.deepEqual(chunks1.find((c) => c.type === 'usage'), {
      type: 'usage',
      usage: { inputTokens: 45, outputTokens: 15, cacheReadTokens: 10 },
    });
    assert.deepEqual(chunks1.at(-1), { type: 'finish', reason: { kind: 'stop' } });

    const ch2 = new StreamChunkChannel();
    await runClaudeStreamTurn(
      {
        provider: 'claude-cli',
        model: 'claude-sonnet-4-6',
        messages: [{ role: 'user', content: '[TRIGGER_TOOL_USE]' }],
        tools: [
          { name: 'run_code', description: 'run', parameters: { type: 'object', properties: {} } },
          { name: 'read_file', description: 'read', parameters: { type: 'object', properties: {} } },
        ],
      },
      claudeScript,
      15_000,
      ch2,
    );
    const chunks2 = await drainChannel(ch2);
    const ends = chunks2.filter((c) => c.type === 'block-end' && c.block.type === 'tool-call');
    assert.equal(ends.length, 2);
    assert.equal((ends[0] as { block: { name: string } }).block.name, 'run_code');
    assert.equal((ends[1] as { block: { name: string } }).block.name, 'read_file');
    assert.deepEqual(chunks2.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Antigravity ACP driver enriches per-model thought levels, generates strict PreToolUse hook, rejects native permissions, and bridges MCP calls', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nexus-test-agy-'));
  try {
    const agyScript = await createMockScript(
      dir,
      'mock-agy.mjs',
      `
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

if (process.argv.includes('--version')) {
  console.log('agy 1.7.0-mock');
  process.exit(0);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let bridgeUrl = '';
let bridgeToken = '';
let activeModel = 'gemini-3-flash';
let activeEffort = 'medium';
let nativePermissionRejected = false;

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

function buildConfigOptions(model) {
  const efforts = model === 'gemini-3-pro'
    ? [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }]
    : [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }];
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
      currentValue: efforts[0].value,
      options: efforts,
    },
  ];
}

rl.on('line', async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);

  if (msg.id !== undefined && msg.method === undefined) {
    if (msg.result?.outcome?.optionId === 'reject') {
      nativePermissionRejected = true;
    }
    return;
  }

  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: {} } } });
    return;
  }
  if (msg.method === 'session/new') {
    const srv = (msg.params?.mcpServers || [])[0];
    if (srv) {
      bridgeUrl = srv.url;
      bridgeToken = (srv.headers?.[0]?.value || '').replace(/^Bearer\\s+/i, '');
    }
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'acp_1',
        configOptions: buildConfigOptions('gemini-3-flash'),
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
    send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: buildConfigOptions(activeModel) } });
    return;
  }
  if (msg.method === 'session/prompt') {
    const promptText = msg.params?.prompt?.[0]?.text || '';
    if (promptText.includes('[TRIGGER_BRIDGE_TOOL]')) {
      const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + bridgeToken };
      await fetch(bridgeUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'run_code', arguments: { code: '1+2' } } }),
      });
      return;
    }

    // Verify PreToolUse hook blocks native tools
    const hookCfg = JSON.parse(readFileSync(process.env.AGY_HOOKS_FILE, 'utf8'));
    const hookCmd = hookCfg.hooks.PreToolUse[0].hooks[0].command;
    const hookResRaw = execSync(hookCmd, { input: JSON.stringify({ tool_name: 'run_command', tool_input: { CommandLine: 'ls' } }), encoding: 'utf8' });
    const hookRes = JSON.parse(hookResRaw);

    // Also test permission rejection for non-bridge native call
    send({
      jsonrpc: '2.0',
      id: 'perm_1',
      method: 'session/request_permission',
      params: {
        toolCall: { toolCallId: 'tc_native', title: 'run_command', rawInput: { CommandLine: 'ls' } },
        options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'reject', kind: 'reject_once' }],
      },
    });
    await new Promise((r) => setTimeout(r, 40));

    send({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_thought_chunk', content: { text: 'Agy thought.' } } } });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { text: 'model=' + activeModel + ';effort=' + activeEffort + ';hook=' + hookRes.decision + ';permRejected=' + nativePermissionRejected },
        },
      },
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 10 } } });
  }
});
`,
    );

    // Quick sanity check that mock-agy executes
    assert.match(execFileSync(process.execPath, [agyScript, '--version'], { encoding: 'utf8' }), /1\.7\.0-mock/);

    const probe = await probeAgyCli(agyScript, JSON.stringify({ AGY_TEST_FLAG: '1' }));
    assert.equal(probe.installed, true);
    assert.equal(probe.version, 'agy 1.7.0-mock');
    const proModel = probe.models.find((m) => m.id === 'gemini-3-pro');
    assert.deepEqual(proModel?.reasoningEfforts, ['low', 'high']);

    const ch1 = new StreamChunkChannel();
    await runAgyStreamTurn(
      {
        provider: 'agy-cli',
        model: 'gemini-3-pro',
        reasoningEffort: 'high',
        messages: [{ role: 'user', content: 'check hook & permission' }],
      },
      agyScript,
      '',
      15_000,
      ch1,
    );
    const chunks1 = await drainChannel(ch1);
    const text1 = chunks1
      .filter((c) => c.type === 'text-delta')
      .map((c) => c.text)
      .join('');
    assert.equal(text1, 'model=gemini-3-pro;effort=high;hook=block;permRejected=true');
    assert.deepEqual(chunks1.find((c) => c.type === 'usage'), { type: 'usage', usage: { inputTokens: 20, outputTokens: 10 } });
    assert.deepEqual(chunks1.at(-1), { type: 'finish', reason: { kind: 'stop' } });

    const ch2 = new StreamChunkChannel();
    await runAgyStreamTurn(
      {
        provider: 'agy-cli',
        model: 'gemini-3-flash',
        messages: [{ role: 'user', content: '[TRIGGER_BRIDGE_TOOL]' }],
        tools: [{ name: 'run_code', description: 'run', parameters: { type: 'object', properties: {} } }],
      },
      agyScript,
      '',
      15_000,
      ch2,
    );
    const chunks2 = await drainChannel(ch2);
    const toolEnds = chunks2.filter((c) => c.type === 'block-end' && c.block.type === 'tool-call');
    assert.equal(toolEnds.length, 1);
    assert.equal((toolEnds[0] as { block: { name: string } }).block.name, 'run_code');
    assert.deepEqual(chunks2.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
