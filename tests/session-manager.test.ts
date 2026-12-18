import assert from 'node:assert/strict';
import test from 'node:test';
import type { GenerateOptions, RequestMessage } from '../src/providers/dsh-llm-types.js';
import {
  computeMessageFingerprints,
  computeToolsFingerprint,
  serializeMessagesDelta,
} from '../src/providers/prompt-serializer.js';
import {
  CliSessionManager,
  planSessionContinuation,
  type ManagedCliSession,
} from '../src/providers/session-manager.js';

function createFakeSession(
  id: string,
  overrides: Partial<{
    kind: 'codex' | 'claude' | 'agy';
    providerId: string;
    sessionId: string;
    sessionSignature: string;
    alive: boolean;
  }> = {},
) {
  let alive = overrides.alive ?? true;
  let disposeCount = 0;
  const session: ManagedCliSession & {
    readonly id: string;
    readonly disposeCount: () => number;
    readonly kill: () => void;
  } = {
    id,
    kind: overrides.kind ?? 'codex',
    providerId: overrides.providerId ?? 'codex-cli',
    sessionId: overrides.sessionId ?? 'sess-1',
    remoteSessionId: `remote-${id}`,
    pid: 1000 + Number(id.replace(/\D/g, '') || 0),
    sessionSignature: overrides.sessionSignature ?? 'sig-v1',
    isAlive: () => alive,
    dispose: async () => {
      disposeCount += 1;
      alive = false;
    },
    disposeCount: () => disposeCount,
    kill: () => {
      alive = false;
    },
  };
  return session;
}

function makeOptions(
  messages: RequestMessage[],
  overrides: Partial<GenerateOptions> = {},
): GenerateOptions {
  return {
    provider: 'codex-cli',
    model: 'gpt-5.4',
    sessionId: 'sess-1',
    messages,
    ...overrides,
  };
}

test('planSessionContinuation handles cold start, incremental continuation, assistant edit, compaction rewrite, and tool-resume', () => {
  const u1: RequestMessage = { role: 'user', content: 'Remember code ALPHA_1' };
  const a1: RequestMessage = { role: 'assistant', content: [{ type: 'text', text: 'OK, noted.' }] };
  const u2: RequestMessage = { role: 'user', content: 'What code?' };

  // 1. Cold start
  const cold = planSessionContinuation({
    nextSignature: 'sig-1',
    nonSystemMessages: [u1],
  });
  assert.equal(cold.kind, 'cold');
  assert.equal(cold.deltaMessages.length, 1);

  // 2. Normal turn 2 continuation skips committed assistant A1 and sends only U2
  const cont = planSessionContinuation({
    existing: {
      alive: true,
      sessionSignature: 'sig-1',
      committedInputFingerprints: cold.nextCommittedPrefix,
      lastAssistantOutput: { text: 'OK, noted.', toolCallIds: [] },
      awaitingToolCallIds: [],
    },
    nextSignature: 'sig-1',
    nonSystemMessages: [u1, a1, u2],
  });
  assert.equal(cont.kind, 'continue');
  assert.deepEqual(cont.deltaMessages, [u2]);
  assert.equal(serializeMessagesDelta(cont.deltaMessages, { isContinuation: true }), 'What code?');

  // 3. Edited assistant triggers rebuild
  const editedA1: RequestMessage = { role: 'assistant', content: [{ type: 'text', text: 'Edited reply.' }] };
  const editedPlan = planSessionContinuation({
    existing: {
      alive: true,
      sessionSignature: 'sig-1',
      committedInputFingerprints: cold.nextCommittedPrefix,
      lastAssistantOutput: { text: 'OK, noted.', toolCallIds: [] },
      awaitingToolCallIds: [],
    },
    nextSignature: 'sig-1',
    nonSystemMessages: [u1, editedA1, u2],
  });
  assert.equal(editedPlan.kind, 'rebuild');
  assert.equal(editedPlan.reason, 'assistant_edited');

  // 4. DSH compaction / rewritten history triggers rebuild
  const compactedSummary: RequestMessage = { role: 'user', content: '[Summary of prior turns]' };
  const compactedPlan = planSessionContinuation({
    existing: {
      alive: true,
      sessionSignature: 'sig-1',
      committedInputFingerprints: cont.nextCommittedPrefix,
      lastAssistantOutput: { text: 'ALPHA_1', toolCallIds: [] },
      awaitingToolCallIds: [],
    },
    nextSignature: 'sig-1',
    nonSystemMessages: [compactedSummary, { role: 'user', content: 'Next question' }],
  });
  assert.equal(compactedPlan.kind, 'rebuild');
  assert.equal(compactedPlan.reason, 'history_rewritten');

  // 5. Signature change triggers rebuild
  const sigPlan = planSessionContinuation({
    existing: {
      alive: true,
      sessionSignature: 'sig-1',
      committedInputFingerprints: cold.nextCommittedPrefix,
      lastAssistantOutput: { text: 'OK, noted.', toolCallIds: [] },
      awaitingToolCallIds: [],
    },
    nextSignature: 'sig-2',
    nonSystemMessages: [u1, a1, u2],
  });
  assert.equal(sigPlan.kind, 'rebuild');
  assert.equal(sigPlan.reason, 'signature_changed');

  // 6. Tool-resume mode matches expected pending tool call IDs
  const assistantToolCall: RequestMessage = {
    role: 'assistant',
    content: [
      { type: 'text', text: 'Checking files...' },
      { type: 'tool-call', id: 'call_1', name: 'read_file', arguments: '{"path":"a.ts"}' },
      { type: 'tool-call', id: 'call_2', name: 'read_file', arguments: '{"path":"b.ts"}' },
    ],
  };
  const toolRes1: RequestMessage = { role: 'tool', source: { callId: 'call_1' }, content: 'file a' };
  const toolRes2: RequestMessage = { role: 'tool', source: { callId: 'call_2' }, content: 'file b' };
  const toolPlan = planSessionContinuation({
    existing: {
      alive: true,
      sessionSignature: 'sig-1',
      committedInputFingerprints: cold.nextCommittedPrefix,
      lastAssistantOutput: { text: 'Checking files...', toolCallIds: ['call_1', 'call_2'] },
      awaitingToolCallIds: ['call_1', 'call_2'],
    },
    nextSignature: 'sig-1',
    nonSystemMessages: [u1, assistantToolCall, toolRes1, toolRes2],
  });
  assert.equal(toolPlan.kind, 'tool-resume');
  assert.equal(toolPlan.toolMessages.length, 2);

  // 7. Missing tool result triggers tool_mismatch rebuild
  const partialToolPlan = planSessionContinuation({
    existing: {
      alive: true,
      sessionSignature: 'sig-1',
      committedInputFingerprints: cold.nextCommittedPrefix,
      lastAssistantOutput: { text: 'Checking files...', toolCallIds: ['call_1', 'call_2'] },
      awaitingToolCallIds: ['call_1', 'call_2'],
    },
    nextSignature: 'sig-1',
    nonSystemMessages: [u1, assistantToolCall, toolRes1],
  });
  assert.equal(partialToolPlan.kind, 'rebuild');
  assert.equal(partialToolPlan.reason, 'tool_mismatch');
});

test('computeMessageFingerprints ignores reasoning blocks and computeToolsFingerprint is key-order invariant', () => {
  const m1: RequestMessage = {
    role: 'assistant',
    content: [
      { type: 'reasoning', text: 'step 1' },
      { type: 'text', text: 'hello' },
    ],
  };
  const m2: RequestMessage = {
    role: 'assistant',
    content: [{ type: 'text', text: 'hello' }],
  };
  assert.deepEqual(computeMessageFingerprints([m1]), computeMessageFingerprints([m2]));

  const fpA = computeToolsFingerprint([
    { name: 'read', description: 'read file', parameters: { type: 'object', properties: { b: { type: 'string' }, a: { type: 'number' } } } },
  ]);
  const fpB = computeToolsFingerprint([
    { name: 'read', description: 'read file', parameters: { properties: { a: { type: 'number' }, b: { type: 'string' } }, type: 'object' } },
  ]);
  assert.equal(fpA, fpB);
});

test('CliSessionManager reuses hot sessions incrementally and isolates purpose/no-sessionId calls', async () => {
  const manager = new CliSessionManager({ maxSessions: 4, idleTtlMs: 60_000 });
  let createdCount = 0;
  let ephemeralCount = 0;
  const sessions: ReturnType<typeof createFakeSession>[] = [];
  const modes: string[] = [];
  const deltas: string[] = [];

  try {
    // Turn 1 (cold)
    await manager.runWithSession({
      kind: 'codex',
      options: makeOptions([{ role: 'user', content: 'Remember NEBULA' }]),
      sessionSignature: 'sig-v1',
      createSession: async () => {
        const s = createFakeSession(`s${++createdCount}`);
        sessions.push(s);
        return s;
      },
      runTurn: async ({ mode, deltaMessages }) => {
        modes.push(mode);
        deltas.push(serializeMessagesDelta(deltaMessages, { isContinuation: mode === 'continue' }));
        return { keepSession: true, assistantOutput: { text: 'OK', toolCallIds: [] } };
      },
      runEphemeral: async () => {
        ephemeralCount += 1;
      },
    });

    // Auxiliary compaction call with SAME sessionId must be isolated and NOT touch the hot session
    await manager.runWithSession({
      kind: 'codex',
      options: makeOptions([{ role: 'user', content: 'Summarize conversation' }], { purpose: 'compaction' }),
      sessionSignature: 'sig-compaction',
      createSession: async () => {
        throw new Error('Compaction must not create a pooled session');
      },
      runTurn: async () => {
        throw new Error('Compaction must not hit pooled runTurn');
      },
      runEphemeral: async () => {
        ephemeralCount += 1;
      },
    });

    // Request without sessionId must also be isolated
    await manager.runWithSession({
      kind: 'codex',
      options: makeOptions([{ role: 'user', content: 'One-shot' }], { sessionId: undefined }),
      sessionSignature: 'sig-v1',
      createSession: async () => {
        throw new Error('No-sessionId call must not create a pooled session');
      },
      runTurn: async () => {
        throw new Error('No-sessionId call must not hit pooled runTurn');
      },
      runEphemeral: async () => {
        ephemeralCount += 1;
      },
    });

    // Turn 2 on same sessionId hits the original hot session with delta only
    await manager.runWithSession({
      kind: 'codex',
      options: makeOptions([
        { role: 'user', content: 'Remember NEBULA' },
        { role: 'assistant', content: [{ type: 'text', text: 'OK' }] },
        { role: 'user', content: 'What was it?' },
      ]),
      sessionSignature: 'sig-v1',
      createSession: async () => {
        const s = createFakeSession(`s${++createdCount}`);
        sessions.push(s);
        return s;
      },
      runTurn: async ({ mode, deltaMessages, session }) => {
        assert.equal(session.id, 's1');
        modes.push(mode);
        deltas.push(serializeMessagesDelta(deltaMessages, { isContinuation: mode === 'continue' }));
        return { keepSession: true, assistantOutput: { text: 'NEBULA', toolCallIds: [] } };
      },
      runEphemeral: async () => {
        ephemeralCount += 1;
      },
    });

    assert.equal(createdCount, 1);
    assert.equal(ephemeralCount, 2);
    assert.deepEqual(modes, ['cold', 'continue']);
    assert.deepEqual(deltas, ['Remember NEBULA', 'What was it?']);
    assert.equal(sessions[0].disposeCount(), 0);
    assert.equal(manager.getStats().hits, 1);
    assert.equal(manager.getStats().isolatedRuns, 2);
  } finally {
    await manager.disposeAll();
  }
  assert.equal(sessions[0].disposeCount(), 1);
});

test('CliSessionManager serializes same-session turns, runs distinct sessions in parallel, and aborts queued waiters', async () => {
  const manager = new CliSessionManager({ maxSessions: 4, idleTtlMs: 60_000 });
  const events: string[] = [];

  try {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const p1 = manager.runWithSession({
      kind: 'agy',
      options: makeOptions([{ role: 'user', content: 'turn1' }], { provider: 'agy-cli', sessionId: 'A' }),
      sessionSignature: 'sig-a',
      createSession: async () => createFakeSession('a1', { kind: 'agy', providerId: 'agy-cli', sessionId: 'A', sessionSignature: 'sig-a' }),
      runTurn: async () => {
        events.push('A1:start');
        await firstGate;
        events.push('A1:end');
        return { keepSession: true, assistantOutput: { text: 'r1', toolCallIds: [] } };
      },
      runEphemeral: async () => {},
    });

    // Different session B should run immediately in parallel without waiting for A1
    const pB = manager.runWithSession({
      kind: 'agy',
      options: makeOptions([{ role: 'user', content: 'turnB' }], { provider: 'agy-cli', sessionId: 'B' }),
      sessionSignature: 'sig-b',
      createSession: async () => createFakeSession('b1', { kind: 'agy', providerId: 'agy-cli', sessionId: 'B', sessionSignature: 'sig-b' }),
      runTurn: async () => {
        events.push('B1:run');
        return { keepSession: true, assistantOutput: { text: 'rb', toolCallIds: [] } };
      },
      runEphemeral: async () => {},
    });

    await pB;
    assert.deepEqual(events, ['A1:start', 'B1:run']);

    // Queued call on session A that aborts before acquiring lock
    const ac = new AbortController();
    const pAborted = manager.runWithSession({
      kind: 'agy',
      options: makeOptions([{ role: 'user', content: 'aborted' }], { provider: 'agy-cli', sessionId: 'A', signal: ac.signal }),
      sessionSignature: 'sig-a',
      createSession: async () => createFakeSession('a-bad'),
      runTurn: async () => {
        events.push('A-aborted:should-not-run');
        return { keepSession: true };
      },
      runEphemeral: async () => {},
    });

    // Queued third call on session A should still run after A1 finishes
    const pA2 = manager.runWithSession({
      kind: 'agy',
      options: makeOptions(
        [
          { role: 'user', content: 'turn1' },
          { role: 'assistant', content: [{ type: 'text', text: 'r1' }] },
          { role: 'user', content: 'turn2' },
        ],
        { provider: 'agy-cli', sessionId: 'A' },
      ),
      sessionSignature: 'sig-a',
      createSession: async () => createFakeSession('a2', { kind: 'agy', providerId: 'agy-cli', sessionId: 'A', sessionSignature: 'sig-a' }),
      runTurn: async ({ mode }) => {
        events.push(`A2:${mode}`);
        return { keepSession: true, assistantOutput: { text: 'r2', toolCallIds: [] } };
      },
      runEphemeral: async () => {},
    });

    ac.abort();
    await assert.rejects(pAborted, /aborted/i);

    releaseFirst();
    await Promise.all([p1, pA2]);

    assert.deepEqual(events, ['A1:start', 'B1:run', 'A1:end', 'A2:continue']);
  } finally {
    await manager.disposeAll();
  }
});

test('CliSessionManager enforces LRU eviction, idle TTL sweep, dirty teardown, and invalidateByKind', async () => {
  let fakeNow = 10_000;
  const manager = new CliSessionManager({
    maxSessions: 2,
    idleTtlMs: 5_000,
    sweepIntervalMs: 60_000,
    now: () => fakeNow,
  });

  const created = new Map<string, ReturnType<typeof createFakeSession>>();

  const runSimple = async (kind: 'codex' | 'claude', sessionId: string, keepSession = true) => {
    const provider = kind === 'codex' ? 'codex-cli' : 'claude-cli';
    await manager.runWithSession({
      kind,
      options: makeOptions([{ role: 'user', content: `hi ${sessionId}` }], { provider, sessionId }),
      sessionSignature: `sig-${sessionId}`,
      createSession: async () => {
        const s = createFakeSession(`${kind}-${sessionId}`, {
          kind,
          providerId: provider,
          sessionId,
          sessionSignature: `sig-${sessionId}`,
        });
        created.set(sessionId, s);
        return s;
      },
      runTurn: async () => ({ keepSession, assistantOutput: { text: 'ok', toolCallIds: [] } }),
      runEphemeral: async () => {},
    });
  };

  try {
    fakeNow = 10_000;
    await runSimple('codex', 's1');
    fakeNow = 11_000;
    await runSimple('claude', 's2');
    assert.equal(manager.getStats().activeSessions, 2);

    // Creating s3 evicts oldest idle s1 (LRU)
    fakeNow = 12_000;
    await runSimple('codex', 's3');
    assert.equal(created.get('s1')?.disposeCount(), 1);
    assert.equal(created.get('s2')?.disposeCount(), 0);
    assert.equal(created.get('s3')?.disposeCount(), 0);
    assert.equal(manager.getStats().activeSessions, 2);

    // Dirty session (keepSession=false) is immediately disposed
    await runSimple('codex', 's-dirty', false);
    assert.equal(created.get('s-dirty')?.disposeCount(), 1);

    // invalidateByKind only disposes matching kind
    await manager.invalidateByKind('claude');
    assert.equal(created.get('s2')?.disposeCount(), 1);
    assert.equal(created.get('s3')?.disposeCount(), 0);

    // Idle TTL sweep cleans remaining expired sessions
    fakeNow = 20_000;
    const swept = await manager.sweepIdleSessions();
    assert.equal(swept, 1);
    assert.equal(created.get('s3')?.disposeCount(), 1);
    assert.equal(manager.getStats().activeSessions, 0);
  } finally {
    await manager.disposeAll();
  }
});
