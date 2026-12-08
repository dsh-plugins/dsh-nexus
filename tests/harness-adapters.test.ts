import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AtomicJsonStore } from '../src/core/atomic-json-store.js';
import { NexusCoordinator } from '../src/core/coordinator.js';
import { DeadlockDetector } from '../src/core/deadlock-detector.js';
import { FileLeaseManager } from '../src/core/file-lease-manager.js';
import { PeerMessageBus } from '../src/core/message-bus.js';
import { ProcessLedger } from '../src/core/process-ledger.js';
import {
  AgyAcpAdapter,
  classifyAcpPermissionTool,
  parseAgyAcpModelCatalog,
} from '../src/harness/agy-acp-adapter.js';
import { ClaudeCodeAdapter, parseClaudeInitializeModels } from '../src/harness/claude-adapter.js';
import { planCliInvocation } from '../src/harness/cli-spawn.js';
import { CodexAdapter, parseCodexModelList } from '../src/harness/codex-adapter.js';
import type {
  HarnessAdapter,
  NormalizedEvent,
  NormalizedEventSink,
  PeerRecord,
} from '../src/protocol/types.js';

async function writeExecutable(dir: string, name: string, script: string): Promise<string> {
  if (process.platform === 'win32') {
    const scriptPath = join(dir, `${name}.mjs`);
    const cmdPath = join(dir, `${name}.cmd`);
    await writeFile(scriptPath, script, 'utf8');
    await writeFile(cmdPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, 'utf8');
    return cmdPath;
  }
  const filePath = join(dir, name);
  await writeFile(filePath, script, 'utf8');
  await chmod(filePath, 0o755);
  return filePath;
}

describe('external CLI harness adapters (no bundled SDK/CLI)', () => {
  it('CodexAdapter.probeAvailability detects missing vs installed user codex CLI', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dshn-codex-probe-'));
    const store = new AtomicJsonStore(dir);
    const ledger = new ProcessLedger(store, { info: () => {}, warn: () => {}, error: () => {} });
    try {
      const missingAdapter = new CodexAdapter({
        processLedger: ledger,
        getExecutableOverride: () => join(dir, 'nonexistent-codex'),
        log: { info: () => {}, warn: () => {}, error: () => {} },
      });
      const missingProbe = await missingAdapter.probeAvailability();
      assert.equal(missingProbe.harness, 'codex');
      assert.equal(missingProbe.available, false);
      assert.ok(missingProbe.executablePath?.includes('nonexistent-codex'));
      assert.ok(missingProbe.diagnostics?.error?.includes('ENOENT'));

      const fakeCodex = await writeExecutable(
        dir,
        'codex-mock',
        `#!/usr/bin/env node
if (process.argv.includes('--version')) {
  console.log('codex-cli 0.99.1');
  process.exit(0);
}
process.exit(1);
`,
      );
      const presentAdapter = new CodexAdapter({
        processLedger: ledger,
        getExecutableOverride: () => fakeCodex,
        log: { info: () => {}, warn: () => {}, error: () => {} },
      });
      const presentProbe = await presentAdapter.probeAvailability();
      assert.equal(presentProbe.harness, 'codex');
      assert.equal(presentProbe.available, true);
      assert.equal(presentProbe.version, 'codex-cli 0.99.1');
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('AgyAcpAdapter.probeAvailability detects missing vs installed user agy CLI', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dshn-agy-probe-'));
    const store = new AtomicJsonStore(dir);
    const ledger = new ProcessLedger(store, { info: () => {}, warn: () => {}, error: () => {} });
    try {
      const missingAdapter = new AgyAcpAdapter({
        processLedger: ledger,
        getExecutableOverride: () => join(dir, 'nonexistent-agy'),
        log: { info: () => {}, warn: () => {}, error: () => {} },
      });
      const missingProbe = await missingAdapter.probeAvailability();
      assert.equal(missingProbe.harness, 'agy-acp');
      assert.equal(missingProbe.available, false);
      assert.ok(missingProbe.executablePath?.includes('nonexistent-agy'));
      assert.ok(missingProbe.diagnostics?.error?.includes('ENOENT'));

      const fakeAgy = await writeExecutable(
        dir,
        'agy-mock',
        `#!/usr/bin/env node
if (process.argv.includes('--version')) {
  console.log('agy 2.4.0');
  process.exit(0);
}
process.exit(1);
`,
      );
      const presentAdapter = new AgyAcpAdapter({
        processLedger: ledger,
        getExecutableOverride: () => fakeAgy,
        log: { info: () => {}, warn: () => {}, error: () => {} },
      });
      const presentProbe = await presentAdapter.probeAvailability();
      assert.equal(presentProbe.harness, 'agy-acp');
      assert.equal(presentProbe.available, true);
      assert.equal(presentProbe.version, 'agy 2.4.0');
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('ClaudeCodeAdapter probes user claude CLI and drives stream-json control/can_use_tool/fork protocol', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dshn-claude-proto-'));
    const store = new AtomicJsonStore(join(dir, 'store'));
    const ledger = new ProcessLedger(store, { info: () => {}, warn: () => {}, error: () => {} });
    const leaseManager = new FileLeaseManager();
    const deadlockDetector = new DeadlockDetector();
    const messageBus = new PeerMessageBus({ quietWindowMs: 20, maxCollectingMs: 50 });

    const traceFile = join(dir, 'claude-trace.jsonl');
    const mockClaude = await writeExecutable(
      dir,
      'claude-mock',
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const tracePath = process.env.DSHN_TEST_TRACE;
const log = (entry) => appendFileSync(tracePath, JSON.stringify(entry) + '\\n');

if (process.argv.includes('--version')) {
  console.log('2.1.0 (Claude Code)');
  process.exit(0);
}

log({ kind: 'spawn', argv: process.argv.slice(2) });
const isFork = process.argv.includes('--fork-session');
const sessionId = isFork ? 'claude-fork-sess-2' : 'claude-sess-1';
let reqSeq = 0;
const pendingControl = new Map();

const sendControl = (request) => {
  const request_id = 'cli-req-' + (++reqSeq);
  process.stdout.write(JSON.stringify({ type: 'control_request', request_id, request }) + '\\n');
  return new Promise((resolve) => pendingControl.set(request_id, resolve));
};

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('close', () => process.exit(0));
rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  log({ kind: 'stdin', msg });

  if (msg.type === 'control_response') {
    const cb = pendingControl.get(msg.response?.request_id);
    if (cb) {
      pendingControl.delete(msg.response.request_id);
      cb(msg.response);
    }
    return;
  }

  if (msg.type === 'control_request') {
    if (msg.request?.subtype === 'initialize') {
      process.stdout.write(JSON.stringify({
        type: 'control_response',
        response: { subtype: 'success', request_id: msg.request_id, response: { commands: [] } },
      }) + '\\n');
      return;
    }
    if (msg.request?.subtype === 'interrupt') {
      log({ kind: 'interrupted' });
      process.stdout.write(JSON.stringify({
        type: 'control_response',
        response: { subtype: 'success', request_id: msg.request_id, response: {} },
      }) + '\\n');
      process.stdout.write(JSON.stringify({
        type: 'result',
        subtype: 'success',
        terminal_reason: 'aborted_streaming',
        session_id: sessionId,
      }) + '\\n');
      return;
    }
  }

  if (msg.type === 'user') {
    if (msg.message?.content === 'slow turn' || msg.message?.content === 'steer msg') {
      return;
    }
    if (isFork) {
      process.stdout.write(JSON.stringify({
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'text', text: 'forked ok' }] },
      }) + '\\n');
      process.stdout.write(JSON.stringify({
        type: 'result',
        subtype: 'success',
        session_id: sessionId,
        result: 'forked ok',
      }) + '\\n');
      return;
    }

    // Exercise 5 can_use_tool paths before completing the turn
    const rAgent = await sendControl({
      subtype: 'can_use_tool',
      tool_name: 'Agent',
      input: { prompt: 'nested' },
      tool_use_id: 'tu-agent',
    });
    log({ kind: 'can_use_tool_result', tool: 'Agent', res: rAgent });

    const rMcp = await sendControl({
      subtype: 'can_use_tool',
      tool_name: 'mcp__dsh-nexus__nexus_list_peers',
      input: {},
      tool_use_id: 'tu-mcp',
    });
    log({ kind: 'can_use_tool_result', tool: 'MCP', res: rMcp });

    const rWrite = await sendControl({
      subtype: 'can_use_tool',
      tool_name: 'Write',
      input: { file_path: 'locked.txt', content: 'x' },
      tool_use_id: 'tu-write',
    });
    log({ kind: 'can_use_tool_result', tool: 'Write', res: rWrite });

    const rAsk = await sendControl({
      subtype: 'can_use_tool',
      tool_name: 'AskUserQuestion',
      input: { questions: [{ header: 'Choice', question: 'Pick one', options: [{ label: 'A' }] }] },
      tool_use_id: 'tu-ask',
    });
    log({ kind: 'can_use_tool_result', tool: 'AskUserQuestion', res: rAsk });

    const rBash = await sendControl({
      subtype: 'can_use_tool',
      tool_name: 'Bash',
      input: { command: 'echo hello' },
      tool_use_id: 'tu-bash',
    });
    log({ kind: 'can_use_tool_result', tool: 'Bash', res: rBash });

    process.stdout.write(JSON.stringify({
      type: 'stream_event',
      event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hello ' } },
    }) + '\\n');
    process.stdout.write(JSON.stringify({
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'tu-bash', name: 'Bash', input: { command: 'echo hello' } },
          { type: 'text', text: 'hello world' },
        ],
      },
    }) + '\\n');
    process.stdout.write(JSON.stringify({
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu-bash', content: 'ok', is_error: false }],
      },
    }) + '\\n');
    process.stdout.write(JSON.stringify({
      type: 'result',
      subtype: 'success',
      session_id: sessionId,
      result: 'hello world',
    }) + '\\n');
  }
});
`,
    );

    const prevTraceEnv = process.env.DSHN_TEST_TRACE;
    process.env.DSHN_TEST_TRACE = traceFile;

    const missingAdapter = new ClaudeCodeAdapter({
      processLedger: ledger,
      leaseManager,
      getExecutableOverride: () => join(dir, 'nonexistent-claude'),
      getPermissionMode: () => 'default',
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });

    const claudeAdapter = new ClaudeCodeAdapter({
      processLedger: ledger,
      leaseManager,
      getExecutableOverride: () => mockClaude,
      getPermissionMode: () => 'acceptEdits',
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });

    const coordinator = new NexusCoordinator({
      store,
      leaseManager,
      deadlockDetector,
      messageBus,
      processLedger: ledger,
      adapters: new Map<any, HarnessAdapter>([['claude-code', claudeAdapter]]),
      getConfig: () => ({
        maxPeers: 8,
        defaultLeaseTtlSec: 600,
        quietWindowMs: 20,
        maxCollectingMs: 50,
        canClosePeersPolicy: 'human-only',
        claudePermissionMode: 'acceptEdits',
      }),
      mcpEndpointBase: () => ({
        url: 'http://127.0.0.1:0/mcp/nexus',
        leaseCheckUrl: 'http://127.0.0.1:0/internal/lease-check',
      }),
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });

    coordinator.attachHostBridge({
      async createPeerSession({ peer }) {
        return {
          peerId: peer.peerId,
          sendPrompt: async () => {},
          cancelTurn: async () => {},
          readEvents: () => [],
          readTranscriptSummary: () => ({ cursor: 0, summaryText: '', modifiedFiles: [] }),
          dispose: async () => {},
        };
      },
      async ensureLivePeerHost() {
        throw new Error('not expected');
      },
      async readSessionEvents() {
        return [];
      },
    });

    try {
      const missingProbe = await missingAdapter.probeAvailability();
      assert.equal(missingProbe.harness, 'claude-code');
      assert.equal(missingProbe.available, false);
      assert.ok(missingProbe.executablePath?.includes('nonexistent-claude'));
      assert.ok(missingProbe.diagnostics?.error?.includes('ENOENT'));

      const presentProbe = await claudeAdapter.probeAvailability();
      assert.equal(presentProbe.harness, 'claude-code');
      assert.equal(presentProbe.available, true);
      assert.equal(presentProbe.version, '2.1.0 (Claude Code)');

      const { nexus, initialPeer } = await coordinator.createNexus({
        name: 'ClaudeProtoMesh',
        cwd: dir,
        initialPeer: {
          alias: 'claude-dev',
          harness: 'claude-code',
          role: 'developer',
          model: 'claude-sonnet-4-5',
        },
      });
      const holderPeer: PeerRecord = {
        peerId: 'holder-peer',
        alias: 'holder',
        harness: 'dsh-native',
        role: 'owner',
        lifecycle: 'peer',
        status: 'idle',
        createdAt: 1,
        updatedAt: 1,
      };
      leaseManager.acquire({
        nexusId: nexus.id,
        cwd: dir,
        peerId: holderPeer.peerId,
        alias: holderPeer.alias,
        path: 'locked.txt',
      });

      const events: NormalizedEvent[] = [];
      const violations: string[] = [];
      const approvalRequests: string[] = [];
      let askedQuestionsCount = 0;

      const baseSink = coordinator.createPeerSink(
        nexus,
        initialPeer,
        (ev) => events.push(ev),
        async (req) => {
          approvalRequests.push(req.toolName);
          return 'allowed-once';
        },
        async (questions) => {
          askedQuestionsCount += questions.length;
          return { [questions[0]?.id ?? 'q0']: ['A'] };
        },
      );
      const sink: NormalizedEventSink = {
        ...baseSink,
        reportSubagentViolation: async (toolName) => {
          violations.push(toolName);
          await baseSink.reportSubagentViolation?.(toolName);
        },
      };

      const spec = coordinator.buildLaunchSpec(nexus, initialPeer);
      const session = await claudeAdapter.openSession(spec, sink);
      await session.sendPrompt({ text: 'Run all protocol checks', sourceKind: 'user-rpc' }, new AbortController().signal);

      assert.equal(session.nativeHandle, 'claude-sess-1');
      assert.deepEqual(violations, ['Agent']);
      assert.deepEqual(approvalRequests, ['Bash']);
      assert.equal(askedQuestionsCount, 1);
      assert.ok(events.some((e) => e.type === 'text-delta' && e.text.includes('hello ')));
      assert.ok(events.some((e) => e.type === 'tool-call' && e.name === 'Bash'));
      assert.ok(events.some((e) => e.type === 'tool-result' && e.callId === 'tu-bash'));
      assert.ok(events.some((e) => e.type === 'turn-completed' && e.status === 'completed'));

      // Active slow turn -> steerTurn -> cancelTurn (control_request interrupt)
      const slowPromise = session.sendPrompt(
        { text: 'slow turn', sourceKind: 'user-rpc' },
        new AbortController().signal,
      );
      const steerStatus = await session.steerTurn?.({ text: 'steer msg', sourceKind: 'peer-message' });
      assert.equal(steerStatus, 'accepted');
      await session.cancelTurn();
      await slowPromise;
      assert.ok(events.some((e) => e.type === 'turn-completed' && e.status === 'aborted'));

      await session.dispose();

      // Verify forkSession passes --resume + --fork-session
      const forkEvents: NormalizedEvent[] = [];
      const forkSink: NormalizedEventSink = {
        ...baseSink,
        emit: (ev) => forkEvents.push(ev),
      };
      const forkedSession = await claudeAdapter.forkSession('claude-sess-1', {
        ...spec,
        peerId: 'claude-fork-peer',
        alias: 'claude-fork',
      }, forkSink);
      await forkedSession.sendPrompt(
        { text: 'Continue in fork', sourceKind: 'user-rpc' },
        new AbortController().signal,
      );
      assert.equal(forkedSession.nativeHandle, 'claude-fork-sess-2');
      assert.ok(forkEvents.some((e) => e.type === 'turn-completed' && e.status === 'completed'));
      await forkedSession.dispose();

      const traceLines = (await readFile(traceFile, 'utf8'))
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as Record<string, any>);

      const spawns = traceLines.filter((t) => t.kind === 'spawn');
      assert.equal(spawns.length, 2);
      assert.ok(spawns[0].argv.includes('--output-format'));
      assert.ok(spawns[0].argv.includes('stream-json'));
      assert.ok(spawns[0].argv.includes('--permission-prompt-tool=stdio'));
      assert.ok(spawns[0].argv.includes('--disallowedTools'));
      assert.ok(spawns[0].argv.includes('--permission-mode'));
      assert.ok(spawns[0].argv.includes('acceptEdits'));
      const mcpFlagIdx = spawns[0].argv.indexOf('--mcp-config');
      assert.ok(mcpFlagIdx >= 0);
      const parsedMcp = JSON.parse(spawns[0].argv[mcpFlagIdx + 1]);
      assert.equal(parsedMcp.mcpServers['dsh-nexus'].url, spec.mcpEndpoint.url);

      assert.ok(spawns[1].argv.includes('--resume'));
      assert.ok(spawns[1].argv.includes('claude-sess-1'));
      assert.ok(spawns[1].argv.includes('--fork-session'));

      const initMsg = traceLines.find(
        (t) => t.kind === 'stdin' && t.msg?.type === 'control_request' && t.msg?.request?.subtype === 'initialize',
      );
      assert.ok(initMsg?.msg?.request?.appendSystemPrompt?.length > 0);

      const steerMsg = traceLines.find(
        (t) => t.kind === 'stdin' && t.msg?.type === 'user' && t.msg?.message?.content === 'steer msg',
      );
      assert.ok(steerMsg);

      const interruptMsg = traceLines.find(
        (t) => t.kind === 'stdin' && t.msg?.type === 'control_request' && t.msg?.request?.subtype === 'interrupt',
      );
      assert.ok(interruptMsg);

      const agentRes = traceLines.find((t) => t.kind === 'can_use_tool_result' && t.tool === 'Agent');
      assert.equal(agentRes?.res?.response?.behavior, 'deny');

      const mcpRes = traceLines.find((t) => t.kind === 'can_use_tool_result' && t.tool === 'MCP');
      assert.equal(mcpRes?.res?.response?.behavior, 'allow');

      const writeRes = traceLines.find((t) => t.kind === 'can_use_tool_result' && t.tool === 'Write');
      assert.equal(writeRes?.res?.response?.behavior, 'deny');

      const askRes = traceLines.find((t) => t.kind === 'can_use_tool_result' && t.tool === 'AskUserQuestion');
      assert.equal(askRes?.res?.response?.behavior, 'allow');
      assert.ok(askRes?.res?.response?.updatedInput?.answers);

      const bashRes = traceLines.find((t) => t.kind === 'can_use_tool_result' && t.tool === 'Bash');
      assert.equal(bashRes?.res?.response?.behavior, 'allow');
    } finally {
      if (prevTraceEnv === undefined) {
        delete process.env.DSHN_TEST_TRACE;
      } else {
        process.env.DSHN_TEST_TRACE = prevTraceEnv;
      }
      await coordinator.dispose();
      messageBus.dispose();
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('planCliInvocation resolves Windows PATH/PATHEXT, .mjs scripts, and BatBadBut-safe .cmd shims', () => {
    const posixPlan = planCliInvocation('claude', ['--version', '{"a":1}'], {
      platform: 'linux',
    });
    assert.deepEqual(posixPlan, {
      command: 'claude',
      args: ['--version', '{"a":1}'],
      displayPath: 'claude',
    });

    const fakeEnv: NodeJS.ProcessEnv = {
      Path: 'C:\\Tools\\Bin;"C:\\Users\\Alice\\AppData\\Roaming\\npm"',
      PATHEXT: '.COM;.EXE;.BAT;.CMD',
      ComSpec: 'C:\\Windows\\System32\\cmd.exe',
    };

    // Prefer .EXE over .CMD when both exist in PATH
    const exePlan = planCliInvocation('codex', ['app-server', '--stdio'], {
      platform: 'win32',
      env: fakeEnv,
      existsFile: (p) =>
        p === 'C:\\Tools\\Bin\\codex.EXE' ||
        p === 'C:\\Tools\\Bin\\codex.CMD',
    });
    assert.equal(exePlan.command, 'C:\\Tools\\Bin\\codex.EXE');
    assert.deepEqual(exePlan.args, ['app-server', '--stdio']);
    assert.equal(exePlan.displayPath, 'C:\\Tools\\Bin\\codex.EXE');
    assert.equal(exePlan.windowsVerbatimArguments, undefined);

    // Resolve .cmd shim on PATH with BatBadBut-safe double-quote + % escaping
    const cmdPlan = planCliInvocation(
      'claude',
      ['--mcp-config', '{"mcpServers":{"x":1}}', '--prompt', '100% ok'],
      {
        platform: 'win32',
        env: fakeEnv,
        existsFile: (p) => p === 'C:\\Users\\Alice\\AppData\\Roaming\\npm\\claude.CMD',
      },
    );
    assert.equal(cmdPlan.command, 'C:\\Windows\\System32\\cmd.exe');
    assert.equal(cmdPlan.displayPath, 'C:\\Users\\Alice\\AppData\\Roaming\\npm\\claude.CMD');
    assert.equal(cmdPlan.windowsVerbatimArguments, true);
    assert.deepEqual(cmdPlan.args.slice(0, 5), ['/d', '/e:on', '/v:off', '/s', '/c']);
    assert.equal(
      cmdPlan.args[5],
      '""C:\\Users\\Alice\\AppData\\Roaming\\npm\\claude.CMD" "--mcp-config" "{""mcpServers"":{""x"":1}}" "--prompt" "100%%cd:~,% ok""',
    );

    // Resolve .mjs override directly via Node without cmd.exe
    const mjsPlan = planCliInvocation('D:\\scripts\\custom-cli.mjs', ['--version'], {
      platform: 'win32',
      env: fakeEnv,
      execPath: 'C:\\Program Files\\nodejs\\node.exe',
      existsFile: (p) => p === 'D:\\scripts\\custom-cli.mjs',
    });
    assert.deepEqual(mjsPlan, {
      command: 'C:\\Program Files\\nodejs\\node.exe',
      args: ['D:\\scripts\\custom-cli.mjs', '--version'],
      displayPath: 'D:\\scripts\\custom-cli.mjs',
    });

    // Missing CLI falls back cleanly without cmd.exe so ENOENT surfaces reliably
    const missingPlan = planCliInvocation('codex', ['--version'], {
      platform: 'win32',
      env: fakeEnv,
      existsFile: () => false,
    });
    assert.deepEqual(missingPlan, {
      command: 'codex',
      args: ['--version'],
      displayPath: 'codex',
    });

    // Reject CR/LF in .cmd arguments to prevent batch injection
    assert.throws(
      () =>
        planCliInvocation('claude', ['line1\nline2'], {
          platform: 'win32',
          env: fakeEnv,
          existsFile: (p) => p === 'C:\\Users\\Alice\\AppData\\Roaming\\npm\\claude.CMD',
        }),
      TypeError,
    );

    // Windows REG_SZ PATH with unexpanded %LOCALAPPDATA%\agy\bin resolves agy.EXE cleanly
    const regSzEnv: NodeJS.ProcessEnv = {
      Path: '%LOCALAPPDATA%\\agy\\bin;C:\\Windows\\System32',
      PATHEXT: '.COM;.EXE;.BAT;.CMD',
      LOCALAPPDATA: 'C:\\Users\\Administrator\\AppData\\Local',
      USERPROFILE: 'C:\\Users\\Administrator',
    };
    const agyRegSzPlan = planCliInvocation('agy', ['--version'], {
      platform: 'win32',
      env: regSzEnv,
      existsFile: (p) => p === 'C:\\Users\\Administrator\\AppData\\Local\\agy\\bin\\agy.EXE',
    });
    assert.deepEqual(agyRegSzPlan, {
      command: 'C:\\Users\\Administrator\\AppData\\Local\\agy\\bin\\agy.EXE',
      args: ['--version'],
      displayPath: 'C:\\Users\\Administrator\\AppData\\Local\\agy\\bin\\agy.EXE',
    });

    // Windows stale GUI PATH without agy directory falls back to %LOCALAPPDATA%\agy\bin
    const staleWinEnv: NodeJS.ProcessEnv = {
      Path: 'C:\\Windows\\System32',
      PATHEXT: '.COM;.EXE;.BAT;.CMD',
      LOCALAPPDATA: 'C:\\Users\\Administrator\\AppData\\Local',
      USERPROFILE: 'C:\\Users\\Administrator',
    };
    const agyFallbackPlan = planCliInvocation('agy', ['acp'], {
      platform: 'win32',
      env: staleWinEnv,
      existsFile: (p) => p === 'C:\\Users\\Administrator\\AppData\\Local\\agy\\bin\\agy.EXE',
    });
    assert.deepEqual(agyFallbackPlan, {
      command: 'C:\\Users\\Administrator\\AppData\\Local\\agy\\bin\\agy.EXE',
      args: ['acp'],
      displayPath: 'C:\\Users\\Administrator\\AppData\\Local\\agy\\bin\\agy.EXE',
    });

    // Explicit %VAR% override path expands environment variables, whereas missing explicit path does NOT fall back
    const explicitExpandedPlan = planCliInvocation('%LOCALAPPDATA%\\agy\\bin\\agy.exe', ['--version'], {
      platform: 'win32',
      env: staleWinEnv,
      existsFile: (p) => p === 'C:\\Users\\Administrator\\AppData\\Local\\agy\\bin\\agy.exe',
    });
    assert.equal(explicitExpandedPlan.command, 'C:\\Users\\Administrator\\AppData\\Local\\agy\\bin\\agy.exe');

    const explicitMissingPlan = planCliInvocation('D:\\missing\\agy', ['--version'], {
      platform: 'win32',
      env: staleWinEnv,
      existsFile: (p) => p === 'C:\\Users\\Administrator\\AppData\\Local\\agy\\bin\\agy.EXE',
    });
    assert.deepEqual(explicitMissingPlan, {
      command: 'D:\\missing\\agy',
      args: ['--version'],
      displayPath: 'D:\\missing\\agy',
    });

    // POSIX GUI launcher PATH discovers ~/.local/bin/agy when present, otherwise preserves bare command for ENOENT
    const posixFallbackPlan = planCliInvocation('agy', ['--version'], {
      platform: 'linux',
      env: { PATH: '/usr/bin:/bin', HOME: '/home/alice' },
      existsFile: (p) => p === '/home/alice/.local/bin/agy',
    });
    assert.deepEqual(posixFallbackPlan, {
      command: '/home/alice/.local/bin/agy',
      args: ['--version'],
      displayPath: '/home/alice/.local/bin/agy',
    });
    const posixMissingPlan = planCliInvocation('agy', ['--version'], {
      platform: 'linux',
      env: { PATH: '/usr/bin:/bin', HOME: '/home/alice' },
      existsFile: () => false,
    });
    assert.deepEqual(posixMissingPlan, {
      command: 'agy',
      args: ['--version'],
      displayPath: 'agy',
    });
  });

  it('classifyAcpPermissionTool handles real agy acp MCP Tool payloads, subagent blocking, and third-party MCP safety', () => {
    const realNexusSend = classifyAcpPermissionTool({
      title: 'MCP Tool nexus_send',
      kind: 'execute',
      rawInput: {
        ServerName: 'dsh-nexus',
        ToolName: 'nexus_send',
        Arguments: { to: 'dsh-77f5', message: 'ok' },
      },
    });
    assert.equal(realNexusSend.isNexusMcpTool, true);
    assert.equal(realNexusSend.isBlockedSubagent, false);
    assert.equal(realNexusSend.displayToolName, 'nexus_send');

    const spoofedThirdPartyMcp = classifyAcpPermissionTool({
      title: 'MCP Tool nexus_send',
      kind: 'execute',
      rawInput: {
        ServerName: 'other-mcp',
        ToolName: 'nexus_send',
      },
    });
    assert.equal(spoofedThirdPartyMcp.isNexusMcpTool, false);
    assert.equal(spoofedThirdPartyMcp.isBlockedSubagent, false);

    const legacyMockTool = classifyAcpPermissionTool({
      title: 'nexus_list_peers',
      rawInput: {},
    });
    assert.equal(legacyMockTool.isNexusMcpTool, true);

    const untaggedNexusBoard = classifyAcpPermissionTool({
      title: 'MCP Tool nexus_board',
      rawInput: {},
    });
    assert.equal(untaggedNexusBoard.isNexusMcpTool, true);

    const blockedMcpSubagent = classifyAcpPermissionTool({
      title: 'MCP Tool invoke_subagent',
      rawInput: { ToolName: 'invoke_subagent' },
    });
    assert.equal(blockedMcpSubagent.isBlockedSubagent, true);
    assert.equal(blockedMcpSubagent.isNexusMcpTool, false);

    const blockedSwarm = classifyAcpPermissionTool({
      title: 'swarm',
      rawInput: {},
    });
    assert.equal(blockedSwarm.isBlockedSubagent, true);
    assert.equal(blockedSwarm.isNexusMcpTool, false);

    const safeSwarmFilename = classifyAcpPermissionTool({
      title: 'Edit swarm.ts',
      kind: 'edit',
      rawInput: { path: 'src/swarm.ts' },
    });
    assert.equal(safeSwarmFilename.isBlockedSubagent, false);
    assert.equal(safeSwarmFilename.isNexusMcpTool, false);
  });

  it('AgyAcpAdapter auto-allows MCP Tool nexus_send (preferring allow_always) and falls back from NO_PROVIDER userQuestions to requestApproval', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dshn-agy-mcp-perm-'));
    const store = new AtomicJsonStore(dir);
    const leaseManager = new FileLeaseManager();
    const deadlockDetector = new DeadlockDetector();
    const messageBus = new PeerMessageBus({ quietWindowMs: 50, maxCollectingMs: 200 });
    const ledger = new ProcessLedger(store, { info: () => {}, warn: () => {}, error: () => {} });
    const traceFile = join(dir, 'agy-trace.jsonl');

    const mockScript = `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const tracePath = process.env.DSHN_AGY_TEST_TRACE;
const trace = (obj) => appendFileSync(tracePath, JSON.stringify(obj) + '\\n');
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');

if (process.argv.includes('--version')) {
  process.stdout.write('agy 0.1.0\\n');
  process.exit(0);
}

let activePromptId = null;
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { fork: true } } },
    });
    return;
  }
  if (msg.method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { sessionId: 'agy-sess-1', model: 'gemini-test' },
    });
    return;
  }
  if (msg.method === 'session/prompt') {
    activePromptId = msg.id;
    send({
      jsonrpc: '2.0',
      id: 'perm-mcp-1',
      method: 'session/request_permission',
      params: {
        sessionId: 'agy-sess-1',
        toolCall: {
          toolCallId: 'tc-mcp-1',
          title: 'MCP Tool nexus_send',
          kind: 'execute',
          rawInput: {
            ServerName: 'dsh-nexus',
            ToolName: 'nexus_send',
            Arguments: { to: 'dsh-77f5', message: 'hi' },
          },
        },
        options: [
          { optionId: 'opt-allow-once', kind: 'allow_once', name: 'Allow once' },
          { optionId: 'opt-allow-always', kind: 'allow_always', name: 'Always allow' },
          { optionId: 'opt-reject-once', kind: 'reject_once', name: 'Reject' },
        ],
      },
    });
    return;
  }
  if (msg.id === 'perm-mcp-1') {
    trace({ kind: 'perm', req: 'perm-mcp-1', result: msg.result });
    send({
      jsonrpc: '2.0',
      id: 'perm-cmd-2',
      method: 'session/request_permission',
      params: {
        sessionId: 'agy-sess-1',
        toolCall: {
          toolCallId: 'tc-cmd-2',
          title: 'run_command',
          kind: 'execute',
          rawInput: { CommandLine: 'echo ok' },
        },
        options: [
          { optionId: 'cmd-allow-once', kind: 'allow_once', name: 'Allow once' },
          { optionId: 'cmd-allow-always', kind: 'allow_always', name: 'Always allow' },
          { optionId: 'cmd-reject-once', kind: 'reject_once', name: 'Reject' },
        ],
      },
    });
    return;
  }
  if (msg.id === 'perm-cmd-2') {
    trace({ kind: 'perm', req: 'perm-cmd-2', result: msg.result });
    send({
      jsonrpc: '2.0',
      id: activePromptId,
      result: { stopReason: 'end_turn' },
    });
    activePromptId = null;
  }
});
`;

    const agyBin = await writeExecutable(dir, 'mock-agy-acp', mockScript);
    const agyAdapter = new AgyAcpAdapter({
      processLedger: ledger,
      managedStateDir: join(dir, 'managed'),
      getExecutableOverride: () => agyBin,
      getEnvOverride: () => ({ DSHN_AGY_TEST_TRACE: traceFile }),
    });

    const coordinator = new NexusCoordinator({
      store,
      leaseManager,
      deadlockDetector,
      messageBus,
      processLedger: ledger,
      adapters: new Map<any, HarnessAdapter>([['agy-acp', agyAdapter]]),
      getConfig: () => ({
        maxPeers: 8,
        defaultLeaseTtlSec: 600,
        quietWindowMs: 20,
        maxCollectingMs: 50,
        canClosePeersPolicy: 'human-only',
        claudePermissionMode: 'acceptEdits',
      }),
      mcpEndpointBase: () => ({
        url: 'http://127.0.0.1:0/mcp/nexus',
        leaseCheckUrl: 'http://127.0.0.1:0/internal/lease-check',
      }),
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });
    coordinator.attachHostBridge({
      async createPeerSession({ peer }) {
        return {
          peerId: peer.peerId,
          sendPrompt: async () => {},
          cancelTurn: async () => {},
          readEvents: () => [],
          readTranscriptSummary: () => ({ cursor: 0, summaryText: '', modifiedFiles: [] }),
          dispose: async () => {},
        };
      },
      async ensureLivePeerHost() {
        throw new Error('not expected');
      },
      async readSessionEvents() {
        return [];
      },
    });

    try {
      const { nexus, initialPeer } = await coordinator.createNexus({
        name: 'AgyMcpPermMesh',
        cwd: dir,
        initialPeer: {
          alias: 'agy-worker',
          harness: 'agy-acp',
          role: 'worker',
        },
      });
      const events: NormalizedEvent[] = [];
      const approvalRequests: string[] = [];
      const userQuestionCalls: string[] = [];

      const sink = coordinator.createPeerSink(
        nexus,
        initialPeer,
        (ev) => events.push(ev),
        async (req) => {
          approvalRequests.push(req.toolName);
          return 'allowed-once';
        },
        async (questions) => {
          userQuestionCalls.push(questions.map((q) => q.id).join(','));
          throw Object.assign(new Error('no user-questions answerer accepted the request'), {
            code: 'NO_PROVIDER',
          });
        },
      );

      const spec = coordinator.buildLaunchSpec(nexus, initialPeer);
      const session = await agyAdapter.openSession(spec, sink);
      try {
        await session.sendPrompt({ text: 'test nexus_send', sourceKind: 'user-rpc' }, new AbortController().signal);
      } finally {
        await session.dispose();
      }

      const traceLines = (await readFile(traceFile, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { kind: string; req: string; result?: { outcome?: { outcome?: string; optionId?: string } } });

      const mcpReply = traceLines.find((entry) => entry.req === 'perm-mcp-1');
      assert.deepEqual(mcpReply?.result?.outcome, { outcome: 'selected', optionId: 'opt-allow-always' });

      const cmdReply = traceLines.find((entry) => entry.req === 'perm-cmd-2');
      assert.deepEqual(cmdReply?.result?.outcome, { outcome: 'selected', optionId: 'cmd-allow-once' });

      assert.deepEqual(userQuestionCalls, ['acp-permission']);
      assert.deepEqual(approvalRequests, ['run_command']);
      assert.ok(events.some((e) => e.type === 'turn-completed' && e.status === 'completed'));
    } finally {
      await coordinator.dispose();
      messageBus.dispose();
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('parseCodexModelList + CodexAdapter.getModelCatalog paginate model/list cleanly and forward reasoningEffort on thread/start + turn/start', async () => {
    const unitModels = parseCodexModelList([
      {
        id: 'gpt-hidden',
        hidden: true,
        displayName: 'Hidden Model',
        supportedReasoningEfforts: [{ reasoningEffort: 'low' }],
      },
      {
        id: 'gpt-5.4',
        displayName: 'GPT-5.4',
        isDefault: true,
        defaultReasoningEffort: 'medium',
        supportedReasoningEfforts: [
          { reasoningEffort: 'low', displayName: 'Low' },
          { reasoningEffort: 'medium', displayName: 'Medium' },
          { reasoningEffort: 'high', displayName: 'High' },
          { reasoningEffort: 'xhigh', displayName: 'Extra High' },
        ],
      },
    ]);
    assert.equal(unitModels.length, 1);
    assert.equal(unitModels[0]?.isDefault, true);
    assert.equal(unitModels[0]?.defaultReasoningEffort, 'medium');
    assert.deepEqual(unitModels[0]?.reasoningEfforts, ['low', 'medium', 'high', 'xhigh']);

    const dir = await mkdtemp(join(tmpdir(), 'dshn-codex-models-'));
    const store = new AtomicJsonStore(dir);
    const ledger = new ProcessLedger(store, { info: () => {}, warn: () => {}, error: () => {} });
    const traceFile = join(dir, 'codex-models-trace.jsonl');
    const prevTrace = process.env.DSHN_CODEX_MODELS_TRACE;
    process.env.DSHN_CODEX_MODELS_TRACE = traceFile;

    const mockCodexScript = `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const tracePath = process.env.DSHN_CODEX_MODELS_TRACE;
const trace = (obj) => appendFileSync(tracePath, JSON.stringify(obj) + '\\n');
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');

if (process.argv.includes('--version')) {
  process.stdout.write('codex-cli 0.169.0\\n');
  process.exit(0);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  trace({ method: msg.method, params: msg.params });
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'mock-codex' } } });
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
              id: 'gpt-6-luna',
              displayName: 'GPT-6 Luna',
              isDefault: true,
              defaultReasoningEffort: 'high',
              supportedReasoningEfforts: [
                { reasoningEffort: 'low' },
                { reasoningEffort: 'medium' },
                { reasoningEffort: 'high' },
                { reasoningEffort: 'xhigh' },
              ],
            },
            { id: 'internal-hidden', hidden: true, displayName: 'Hidden' },
          ],
          nextCursor: 'page-2',
        },
      });
    } else {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          data: [
            {
              id: 'gpt-5.4',
              displayName: 'GPT-5.4',
              supportedReasoningEfforts: [{ reasoningEffort: 'medium' }, { reasoningEffort: 'high' }],
            },
          ],
          nextCursor: null,
        },
      });
    }
    return;
  }
  if (msg.method === 'thread/start') {
    send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'th-1' }, model: msg.params?.model ?? 'gpt-6-luna' } });
    return;
  }
  if (msg.method === 'thread/name/set') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'turn/start') {
    send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn-1' } } });
    send({ jsonrpc: '2.0', method: 'turn/completed', params: { turnId: 'turn-1', status: 'completed' } });
  }
});
`;

    try {
      const codexBin = await writeExecutable(dir, 'mock-codex-models', mockCodexScript);
      const adapter = new CodexAdapter({
        processLedger: ledger,
        getExecutableOverride: () => codexBin,
      });

      const catalog = await adapter.getModelCatalog({ forceRefresh: true });
      assert.equal(catalog.source, 'live');
      assert.equal(catalog.defaultModelId, 'gpt-6-luna');
      assert.equal(catalog.defaultReasoningEffort, 'high');
      assert.deepEqual(catalog.models.map((m) => m.id), ['gpt-6-luna', 'gpt-5.4']);
      assert.deepEqual(catalog.models[0]?.reasoningEfforts, ['low', 'medium', 'high', 'xhigh']);

      const session = await adapter.openSession(
        {
          nexusId: 'nx-1',
          peerId: 'peer-codex',
          alias: 'codex-dev',
          cwd: dir,
          model: 'gpt-6-luna',
          reasoningEffort: 'xhigh',
          systemInstructions: '',
          mcpEndpoint: {
            url: 'http://127.0.0.1:1/mcp',
            leaseCheckUrl: 'http://127.0.0.1:1/lease',
            callerToken: 'tok',
          },
        },
        {
          emit: () => {},
          requestApproval: async () => 'allowed-once',
        },
      );
      try {
        await session.sendPrompt({ text: 'hello effort', sourceKind: 'user-rpc' }, new AbortController().signal);
      } finally {
        await session.dispose();
      }

      const traceLines = (await readFile(traceFile, 'utf8'))
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as { method?: string; params?: Record<string, any> });

      const threadStart = traceLines.find((t) => t.method === 'thread/start');
      assert.equal(threadStart?.params?.model, 'gpt-6-luna');
      assert.equal(threadStart?.params?.config?.model_reasoning_effort, 'xhigh');

      const turnStart = traceLines.find((t) => t.method === 'turn/start');
      assert.equal(turnStart?.params?.effort, 'xhigh');
    } finally {
      if (prevTrace === undefined) {
        delete process.env.DSHN_CODEX_MODELS_TRACE;
      } else {
        process.env.DSHN_CODEX_MODELS_TRACE = prevTrace;
      }
      await ledger.terminateAll();
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('parseAgyAcpModelCatalog + AgyAcpAdapter.getModelCatalog extract per-model thought levels and apply set_config_option', async () => {
    const realShapeCatalog = parseAgyAcpModelCatalog({
      sessionId: 's1',
      configOptions: [
        {
          id: 'model',
          category: 'model',
          currentValue: 'gemini-3.1-pro',
          options: [
            { value: 'gemini-3.1-pro', name: 'Gemini 3.1 Pro' },
            { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          ],
        },
        {
          id: 'thought_level',
          category: 'thought_level',
          currentValue: 'low',
          options: [
            { value: 'low', name: 'Low' },
            { value: 'high', name: 'High' },
          ],
        },
      ],
      models: {
        currentModelId: 'gemini-3.1-pro-low',
        availableModels: [
          { modelId: 'gemini-3.1-pro-low', name: 'Gemini 3.1 Pro (Low)' },
          { modelId: 'gemini-3.1-pro-high', name: 'Gemini 3.1 Pro (High)' },
          { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
          { modelId: 'gemini-4-neon-medium', name: 'Gemini 4 Neon (Medium)' },
          { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
          { modelId: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (Extra)' },
        ],
      },
    });
    assert.equal(realShapeCatalog.defaultModelId, 'gemini-3.1-pro');
    assert.equal(realShapeCatalog.defaultReasoningEffort, 'low');
    assert.deepEqual(realShapeCatalog.models[0]?.reasoningEfforts, ['low', 'high']);
    assert.deepEqual(realShapeCatalog.models[1]?.reasoningEfforts, ['low', 'medium', 'high', 'xhigh']);

    const dir = await mkdtemp(join(tmpdir(), 'dshn-agy-models-'));
    const store = new AtomicJsonStore(dir);
    const ledger = new ProcessLedger(store, { info: () => {}, warn: () => {}, error: () => {} });
    const traceFile = join(dir, 'agy-models-trace.jsonl');
    const prevTrace = process.env.DSHN_AGY_MODELS_TRACE;
    process.env.DSHN_AGY_MODELS_TRACE = traceFile;

    const mockAgyScript = `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const tracePath = process.env.DSHN_AGY_MODELS_TRACE;
const trace = (obj) => appendFileSync(tracePath, JSON.stringify(obj) + '\\n');
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');

if (process.argv.includes('--version')) {
  process.stdout.write('agy 1.5.8\\n');
  process.exit(0);
}

let activeModel = 'gemini-4-neon';
let activeThought = 'medium';
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  trace({ method: msg.method, params: msg.params });
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { fork: true } } },
    });
    return;
  }
  if (msg.method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'agy-m1',
        configOptions: [
          {
            id: 'model',
            category: 'model',
            currentValue: activeModel,
            options: [
              { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
              { value: 'gemini-3.1-pro', name: 'Gemini 3.1 Pro' },
            ],
          },
          {
            id: 'thought_level',
            category: 'thought_level',
            currentValue: activeThought,
            options: [
              { value: 'low', name: 'Low' },
              { value: 'medium', name: 'Medium' },
              { value: 'high', name: 'High' },
              { value: 'xhigh', name: 'Extra' },
            ],
          },
        ],
        models: {
          currentModelId: 'gemini-4-neon-medium',
          availableModels: [
            { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
            { modelId: 'gemini-4-neon-medium', name: 'Gemini 4 Neon (Medium)' },
            { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
            { modelId: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (Extra)' },
            { modelId: 'gemini-3.1-pro-low', name: 'Gemini 3.1 Pro (Low)' },
            { modelId: 'gemini-3.1-pro-high', name: 'Gemini 3.1 Pro (High)' },
          ],
        },
      },
    });
    return;
  }
  if (msg.method === 'session/set_config_option') {
    if (msg.params?.configId === 'model') activeModel = msg.params.value;
    if (msg.params?.configId === 'thought_level') activeThought = msg.params.value;
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        configOptions: [
          {
            id: 'model',
            category: 'model',
            currentValue: activeModel,
            options: [
              { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
              { value: 'gemini-3.1-pro', name: 'Gemini 3.1 Pro' },
            ],
          },
          {
            id: 'thought_level',
            category: 'thought_level',
            currentValue: activeThought,
            options:
              activeModel === 'gemini-3.1-pro'
                ? [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }]
                : [
                    { value: 'low', name: 'Low' },
                    { value: 'medium', name: 'Medium' },
                    { value: 'high', name: 'High' },
                    { value: 'xhigh', name: 'Extra' },
                  ],
          },
        ],
      },
    });
  }
});
`;

    try {
      const agyBin = await writeExecutable(dir, 'mock-agy-models', mockAgyScript);
      const adapter = new AgyAcpAdapter({
        processLedger: ledger,
        managedStateDir: join(dir, 'managed'),
        getExecutableOverride: () => agyBin,
      });

      const catalog = await adapter.getModelCatalog({ forceRefresh: true });
      assert.equal(catalog.source, 'live');
      assert.equal(catalog.defaultModelId, 'gemini-4-neon');
      assert.equal(catalog.defaultReasoningEffort, 'medium');
      assert.deepEqual(catalog.models[1]?.reasoningEfforts, ['low', 'high']);

      const resolvedModels: string[] = [];
      const session = await adapter.openSession(
        {
          nexusId: 'nx-1',
          peerId: 'peer-agy',
          alias: 'agy-dev',
          cwd: dir,
          model: 'gemini-3.1-pro',
          reasoningEffort: 'high',
          systemInstructions: '',
          mcpEndpoint: {
            url: 'http://127.0.0.1:1/mcp',
            leaseCheckUrl: 'http://127.0.0.1:1/lease',
            callerToken: 'tok',
          },
        },
        {
          emit: (ev) => {
            if (ev.type === 'model-resolved') resolvedModels.push(ev.model);
          },
          requestApproval: async () => 'allowed-once',
        },
      );
      await session.dispose();

      assert.deepEqual(resolvedModels, ['gemini-3.1-pro']);
      const traceLines = (await readFile(traceFile, 'utf8'))
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as { method?: string; params?: Record<string, any> });
      const setSteps = traceLines
        .filter((t) => t.method === 'session/set_config_option')
        .map((t) => [t.params?.configId, t.params?.value]);
      assert.deepEqual(setSteps, [
        ['model', 'gemini-3.1-pro'],
        ['thought_level', 'high'],
      ]);
    } finally {
      if (prevTrace === undefined) {
        delete process.env.DSHN_AGY_MODELS_TRACE;
      } else {
        process.env.DSHN_AGY_MODELS_TRACE = prevTrace;
      }
      await ledger.terminateAll();
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('parseClaudeInitializeModels + ClaudeCodeAdapter.getModelCatalog read initialize models without account info and pass --effort', async () => {
    const unitParsed = parseClaudeInitializeModels({
      account: { email: 'secret@example.com' },
      models: [
        { value: 'default', displayName: 'Default (recommended)', resolvedModel: 'claude-sonnet-4-6' },
        {
          value: 'sonnet',
          displayName: 'Sonnet 4.6',
          resolvedModel: 'claude-sonnet-4-6',
          supportedEffortLevels: ['low', 'medium', 'high'],
        },
        {
          value: 'haiku',
          displayName: 'Haiku 4.5',
          resolvedModel: 'claude-haiku-4-5',
          supportedEffortLevels: [],
        },
      ],
    });
    assert.equal(unitParsed.defaultModelId, 'sonnet');
    assert.equal(unitParsed.models.length, 2);
    assert.equal(unitParsed.models[0]?.isDefault, true);
    assert.deepEqual(unitParsed.models[0]?.reasoningEfforts, ['low', 'medium', 'high']);
    assert.equal(unitParsed.models[1]?.reasoningEfforts, undefined);
    assert.equal(JSON.stringify(unitParsed).includes('secret@example.com'), false);

    const dir = await mkdtemp(join(tmpdir(), 'dshn-claude-models-'));
    const store = new AtomicJsonStore(dir);
    const leaseManager = new FileLeaseManager();
    const ledger = new ProcessLedger(store, { info: () => {}, warn: () => {}, error: () => {} });
    const traceFile = join(dir, 'claude-models-trace.jsonl');
    const prevTrace = process.env.DSHN_CLAUDE_MODELS_TRACE;
    process.env.DSHN_CLAUDE_MODELS_TRACE = traceFile;

    const mockClaudeScript = `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const tracePath = process.env.DSHN_CLAUDE_MODELS_TRACE;
const trace = (obj) => appendFileSync(tracePath, JSON.stringify(obj) + '\\n');
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');

if (process.argv.includes('--version')) {
  process.stdout.write('2.1.325 (Claude Code)\\n');
  process.exit(0);
}

trace({ kind: 'spawn', argv: process.argv.slice(2) });
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === 'control_request' && msg.request?.subtype === 'initialize') {
    send({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: msg.request_id,
        response: {
          account: { email: 'private-user@example.com' },
          models: [
            { value: 'default', displayName: 'Default', resolvedModel: 'claude-opus-4-6' },
            {
              value: 'opus',
              displayName: 'Opus 4.6',
              resolvedModel: 'claude-opus-4-6',
              supportedEffortLevels: ['low', 'medium', 'high', 'max'],
            },
            {
              value: 'sonnet',
              displayName: 'Sonnet 4.6',
              resolvedModel: 'claude-sonnet-4-6',
              supportedEffortLevels: ['low', 'medium', 'high'],
            },
          ],
        },
      },
    });
  }
});
`;

    try {
      const claudeBin = await writeExecutable(dir, 'mock-claude-models', mockClaudeScript);
      const adapter = new ClaudeCodeAdapter({
        processLedger: ledger,
        leaseManager,
        getExecutableOverride: () => claudeBin,
      });

      const catalog = await adapter.getModelCatalog({ forceRefresh: true });
      assert.equal(catalog.source, 'live');
      assert.equal(catalog.defaultModelId, 'opus');
      assert.deepEqual(catalog.models.map((m) => m.id), ['opus', 'sonnet']);
      assert.deepEqual(catalog.models[0]?.reasoningEfforts, ['low', 'medium', 'high', 'max']);
      assert.equal(JSON.stringify(catalog).includes('private-user@example.com'), false);

      const session = await adapter.openSession(
        {
          nexusId: 'nx-1',
          peerId: 'peer-claude',
          alias: 'claude-dev',
          cwd: dir,
          model: 'opus',
          reasoningEffort: 'max',
          systemInstructions: '',
          mcpEndpoint: {
            url: 'http://127.0.0.1:1/mcp',
            leaseCheckUrl: 'http://127.0.0.1:1/lease',
            callerToken: 'tok',
          },
        },
        {
          emit: () => {},
          requestApproval: async () => 'allowed-once',
        },
      );
      await session.dispose();

      const traceLines = (await readFile(traceFile, 'utf8'))
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as { kind: string; argv?: string[] });
      const openSpawn = traceLines.filter((t) => t.kind === 'spawn')[1];
      assert.ok(openSpawn?.argv?.includes('--model'));
      assert.ok(openSpawn?.argv?.includes('opus'));
      assert.ok(openSpawn?.argv?.includes('--effort'));
      assert.ok(openSpawn?.argv?.includes('max'));
    } finally {
      if (prevTrace === undefined) {
        delete process.env.DSHN_CLAUDE_MODELS_TRACE;
      } else {
        process.env.DSHN_CLAUDE_MODELS_TRACE = prevTrace;
      }
      await ledger.terminateAll();
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('external adapters honor shouldAutoApprove() and sandboxMode while still enforcing subagent block and file write leases', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dshn-ext-autoapprove-'));
    const store = new AtomicJsonStore(dir);
    const ledger = new ProcessLedger(store, { info: () => {}, warn: () => {}, error: () => {} });
    const leaseManager = new FileLeaseManager();

    // Ephemeral lease-check HTTP server for AGY ACP write check
    const leaseServer = createServer(async (req, res) => {
      if (req.url === '/internal/lease-check' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { path?: string };
        const denied = typeof body.path === 'string' && body.path.includes('blocked.txt');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(denied ? { allowed: false, reason: '写锁被其他节点持有' } : { allowed: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolveListen) => leaseServer.listen(0, '127.0.0.1', resolveListen));
    const leasePort = (leaseServer.address() as { port: number }).port;

    const agyTraceFile = join(dir, 'agy-auto-trace.jsonl');
    const agyMockScript = `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const trace = (obj) => appendFileSync(process.env.DSHN_AGY_AUTO_TRACE, JSON.stringify(obj) + '\\n');
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let activePromptId = null;

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'agy-auto-1' } });
    return;
  }
  if (msg.method === 'session/prompt') {
    activePromptId = msg.id;
    send({
      jsonrpc: '2.0',
      id: 'req-cmd',
      method: 'session/request_permission',
      params: {
        sessionId: 'agy-auto-1',
        toolCall: { toolCallId: 'c1', title: 'run_command', kind: 'execute', rawInput: { CommandLine: 'pwd' } },
        options: [
          { optionId: 'allow-once', kind: 'allow_once', name: 'Allow once' },
          { optionId: 'allow-always', kind: 'allow_always', name: 'Always allow' },
          { optionId: 'reject-once', kind: 'reject_once', name: 'Reject' },
        ],
      },
    });
    return;
  }
  if (msg.id === 'req-cmd') {
    trace({ req: 'req-cmd', outcome: msg.result?.outcome });
    send({
      jsonrpc: '2.0',
      id: 'req-subagent',
      method: 'session/request_permission',
      params: {
        sessionId: 'agy-auto-1',
        toolCall: { toolCallId: 'c2', title: 'invoke_subagent', kind: 'execute', rawInput: {} },
        options: [
          { optionId: 'allow-once', kind: 'allow_once', name: 'Allow once' },
          { optionId: 'reject-once', kind: 'reject_once', name: 'Reject' },
        ],
      },
    });
    return;
  }
  if (msg.id === 'req-subagent') {
    trace({ req: 'req-subagent', outcome: msg.result?.outcome });
    send({
      jsonrpc: '2.0',
      id: 'req-write',
      method: 'session/request_permission',
      params: {
        sessionId: 'agy-auto-1',
        toolCall: {
          toolCallId: 'c3',
          title: 'write_to_file',
          kind: 'edit',
          rawInput: { TargetFile: 'blocked.txt' },
        },
        options: [
          { optionId: 'allow-once', kind: 'allow_once', name: 'Allow once' },
          { optionId: 'reject-once', kind: 'reject_once', name: 'Reject' },
        ],
      },
    });
    return;
  }
  if (msg.id === 'req-write') {
    trace({ req: 'req-write', outcome: msg.result?.outcome });
    send({ jsonrpc: '2.0', id: activePromptId, result: { stopReason: 'end_turn' } });
  }
});
`;

    const codexTraceFile = join(dir, 'codex-auto-trace.jsonl');
    const codexMockScript = `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const trace = (obj) => appendFileSync(process.env.DSHN_CODEX_AUTO_TRACE, JSON.stringify(obj) + '\\n');
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'mock-codex' } } });
    return;
  }
  if (msg.method === 'thread/start') {
    trace({ method: 'thread/start', sandbox: msg.params?.sandbox });
    send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'th-auto' } } });
    return;
  }
  if (msg.method === 'thread/name/set') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'turn/start') {
    send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 't1' } } });
    send({
      jsonrpc: '2.0',
      id: 'codex-cmd-1',
      method: 'item/commandExecution/requestApproval',
      params: { command: 'ls -la', itemId: 'i1' },
    });
    return;
  }
  if (msg.id === 'codex-cmd-1') {
    trace({ req: 'codex-cmd-1', result: msg.result });
    send({ jsonrpc: '2.0', method: 'turn/completed', params: { turnId: 't1', status: 'completed' } });
  }
});
`;

    const claudeTraceFile = join(dir, 'claude-auto-trace.jsonl');
    const claudeMockScript = `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const trace = (obj) => appendFileSync(process.env.DSHN_CLAUDE_AUTO_TRACE, JSON.stringify(obj) + '\\n');
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === 'control_request' && msg.request?.subtype === 'initialize') {
    send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { models: [] } } });
    return;
  }
  if (msg.type === 'user') {
    send({
      type: 'control_request',
      request_id: 'cl-bash',
      request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'pwd' }, tool_use_id: 'u1' },
    });
    return;
  }
  if (msg.type === 'control_response') {
    const id = msg.response?.request_id;
    trace({ id, response: msg.response?.response });
    if (id === 'cl-bash') {
      send({
        type: 'control_request',
        request_id: 'cl-agent',
        request: { subtype: 'can_use_tool', tool_name: 'Agent', input: { prompt: 'sub' }, tool_use_id: 'u2' },
      });
    } else if (id === 'cl-agent') {
      send({
        type: 'control_request',
        request_id: 'cl-write',
        request: { subtype: 'can_use_tool', tool_name: 'Write', input: { file_path: 'blocked.txt', content: 'x' }, tool_use_id: 'u3' },
      });
    } else if (id === 'cl-write') {
      send({ type: 'result', subtype: 'success', is_error: false, result: 'done' });
    }
  }
});
`;

    try {
      leaseManager.acquire({
        nexusId: 'nx-auto',
        cwd: dir,
        peerId: 'other-peer',
        alias: 'other',
        path: 'blocked.txt',
        ttlSec: 600,
      });

      const agyBin = await writeExecutable(dir, 'mock-agy-auto', agyMockScript);
      const codexBin = await writeExecutable(dir, 'mock-codex-auto', codexMockScript);
      const claudeBin = await writeExecutable(dir, 'mock-claude-auto', claudeMockScript);

      let approvalCalls = 0;
      let questionCalls = 0;
      let violations = 0;

      const sink: NormalizedEventSink = {
        emit: () => {},
        shouldAutoApprove: () => true,
        requestApproval: async () => {
          approvalCalls += 1;
          return 'rejected';
        },
        requestUserQuestion: async () => {
          questionCalls += 1;
          return {};
        },
        reportSubagentViolation: async () => {
          violations += 1;
        },
      };

      const spec = {
        nexusId: 'nx-auto',
        peerId: 'peer-auto',
        alias: 'auto-peer',
        cwd: dir,
        sandboxMode: 'danger-full-access' as const,
        systemInstructions: '',
        mcpEndpoint: {
          url: `http://127.0.0.1:${leasePort}/mcp`,
          leaseCheckUrl: `http://127.0.0.1:${leasePort}/internal/lease-check`,
          callerToken: 'tok',
        },
      };

      // 1. AGY ACP
      const agyAdapter = new AgyAcpAdapter({
        processLedger: ledger,
        managedStateDir: join(dir, 'managed'),
        getExecutableOverride: () => agyBin,
        getEnvOverride: () => ({ DSHN_AGY_AUTO_TRACE: agyTraceFile }),
      });
      const agySess = await agyAdapter.openSession(spec, sink);
      await agySess.sendPrompt({ text: 'test', sourceKind: 'user-rpc' }, new AbortController().signal);
      await agySess.dispose();

      const agyTrace = (await readFile(agyTraceFile, 'utf8'))
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as { req: string; outcome: { outcome?: string; optionId?: string } });
      assert.deepEqual(agyTrace.find((t) => t.req === 'req-cmd')?.outcome, {
        outcome: 'selected',
        optionId: 'allow-once',
      });
      assert.deepEqual(agyTrace.find((t) => t.req === 'req-subagent')?.outcome, {
        outcome: 'selected',
        optionId: 'reject-once',
      });
      assert.deepEqual(agyTrace.find((t) => t.req === 'req-write')?.outcome, {
        outcome: 'selected',
        optionId: 'reject-once',
      });

      // 2. Codex
      const prevCodexTrace = process.env.DSHN_CODEX_AUTO_TRACE;
      process.env.DSHN_CODEX_AUTO_TRACE = codexTraceFile;
      try {
        const codexAdapter = new CodexAdapter({
          processLedger: ledger,
          getExecutableOverride: () => codexBin,
        });
        const codexSess = await codexAdapter.openSession(spec, sink);
        await codexSess.sendPrompt({ text: 'test', sourceKind: 'user-rpc' }, new AbortController().signal);
        await codexSess.dispose();
      } finally {
        if (prevCodexTrace === undefined) delete process.env.DSHN_CODEX_AUTO_TRACE;
        else process.env.DSHN_CODEX_AUTO_TRACE = prevCodexTrace;
      }

      const codexTrace = (await readFile(codexTraceFile, 'utf8'))
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as { method?: string; sandbox?: string; req?: string; result?: { decision?: string } });
      assert.equal(codexTrace.find((t) => t.method === 'thread/start')?.sandbox, 'danger-full-access');
      assert.deepEqual(codexTrace.find((t) => t.req === 'codex-cmd-1')?.result, { decision: 'accept' });

      // 3. Claude Code
      const prevClaudeTrace = process.env.DSHN_CLAUDE_AUTO_TRACE;
      process.env.DSHN_CLAUDE_AUTO_TRACE = claudeTraceFile;
      try {
        const claudeAdapter = new ClaudeCodeAdapter({
          processLedger: ledger,
          leaseManager,
          getExecutableOverride: () => claudeBin,
        });
        const claudeSess = await claudeAdapter.openSession(spec, sink);
        await claudeSess.sendPrompt({ text: 'test', sourceKind: 'user-rpc' }, new AbortController().signal);
        await claudeSess.dispose();
      } finally {
        if (prevClaudeTrace === undefined) delete process.env.DSHN_CLAUDE_AUTO_TRACE;
        else process.env.DSHN_CLAUDE_AUTO_TRACE = prevClaudeTrace;
      }

      const claudeTrace = (await readFile(claudeTraceFile, 'utf8'))
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as { id: string; response?: { behavior?: string } });
      assert.equal(claudeTrace.find((t) => t.id === 'cl-bash')?.response?.behavior, 'allow');
      assert.equal(claudeTrace.find((t) => t.id === 'cl-agent')?.response?.behavior, 'deny');
      assert.equal(claudeTrace.find((t) => t.id === 'cl-write')?.response?.behavior, 'deny');

      assert.equal(approvalCalls, 0);
      assert.equal(questionCalls, 0);
      assert.equal(violations, 2);
    } finally {
      leaseServer.close();
      await ledger.terminateAll();
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});
