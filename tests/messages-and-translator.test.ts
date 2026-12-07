import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCrossHarnessSeedPrompt,
  completedTurnPrefix,
  normalizeTokenUsage,
  type SessionEventLike,
} from '../src/protocol/messages.js';
import { EventTranslator } from '../src/harness/event-translator.js';

describe('Token 口径规整、Fork 前缀截断与事件翻译', () => {
  it('normalizeTokenUsage 在输入含缓存读取时扣除 cacheReadTokens', () => {
    const normalized = normalizeTokenUsage({
      inputTokens: 1200,
      cacheReadTokens: 800,
      outputTokens: 300,
      inputIncludesCacheRead: true,
    });
    assert.deepEqual(normalized, {
      inputTokens: 400,
      outputTokens: 300,
      cacheReadTokens: 800,
    });
  });

  it('completedTurnPrefix 严格截断至最后一个已闭合 turn/end，丢弃正在进行的悬空 tool/call', () => {
    const events: SessionEventLike[] = [
      { type: 'turn/start', seq: 0, data: { turn: 1 } },
      { type: 'user/message', seq: 1, data: { content: [{ type: 'text', text: '分析模块 A' }] } },
      { type: 'assistant/message', seq: 2, data: { message: { content: [{ type: 'text', text: '模块 A 结构清晰' }] } } },
      { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } },
      // 正在进行中的 Turn 2（包含悬空的 nexus_fork_peer tool/call）
      { type: 'turn/start', seq: 4, data: { turn: 2 } },
      { type: 'tool/call', seq: 5, data: { callId: 'c1', name: 'nexus_fork_peer', arguments: '{}' } },
    ];

    const prefix = completedTurnPrefix(events);
    assert.equal(prefix.length, 4);
    assert.equal(prefix[prefix.length - 1].type, 'turn/end');

    const seed = buildCrossHarnessSeedPrompt(events, 'arch-agy', 'reviewer');
    assert.ok(seed.includes('分析模块 A'));
    assert.ok(seed.includes('模块 A 结构清晰'));
    assert.ok(!seed.includes('nexus_fork_peer'));
  });

  it('EventTranslator 将异常退出时的悬空工具与文本闭合为完整 DSH 事件序列', () => {
    const logged: Array<{ type: string; seq: number; data: Record<string, unknown> }> = [];
    const translator = new EventTranslator(
      {
        id: 'peer-1',
        get seq() {
          return logged.length;
        },
        append(type, data) {
          const seq = logged.length;
          logged.push({ type, seq, data });
          return { seq };
        },
      },
      'codex',
      'gpt-5.4',
    );

    translator.beginUserTurn({ text: '检查测试', sourceKind: 'relay' });
    translator.applyEvent({ type: 'reasoning-delta', text: '先跑测试' });
    translator.applyEvent({ type: 'tool-call', callId: 't1', name: 'codex_shell', argumentsJson: '{"command":"pnpm test"}' });
    translator.applyEvent({ type: 'turn-completed', status: 'error', errorMessage: '进程崩溃' });

    const types = logged.map((e) => e.type);
    assert.equal(types[0], 'turn/start');
    assert.equal(types[1], 'user/message');
    assert.equal((logged[1].data.source as Record<string, unknown>).form, 'relay');
    const callEvent = logged.find((e) => e.type === 'tool/call');
    const resultEvent = logged.find((e) => e.type === 'tool/result') as
      | (typeof logged[number] & { sourceEventSeqs?: number[] })
      | undefined;
    assert.ok(callEvent && resultEvent);
    const resultMessage = (resultEvent.data as {
      message?: {
        role?: string;
        toolCallId?: string;
        isError?: boolean;
        content?: Array<{ type?: string; text?: string }>;
      };
    }).message;
    assert.equal(resultMessage?.role, 'tool');
    assert.ok(resultMessage?.toolCallId);
    assert.equal(typeof resultMessage?.isError, 'boolean');
    assert.equal(resultMessage?.content?.[0]?.type, 'text');
    assert.equal(types[types.length - 2], 'step/end');
    assert.equal(types[types.length - 1], 'turn/end');
  });

  it('EventTranslator 在多轮工具调用时递增 step 并记录 tool/result 的 sourceEventSeqs', () => {
    const logged: Array<{
      type: string;
      seq: number;
      data: Record<string, unknown>;
      sourceEventSeqs?: number[];
    }> = [];
    const translator = new EventTranslator(
      {
        id: 'peer-2',
        get seq() {
          return logged.length;
        },
        append(type, data, opts) {
          const seq = logged.length;
          logged.push({ type, seq, data, ...(opts?.sourceEventSeqs ? { sourceEventSeqs: opts.sourceEventSeqs } : {}) });
          return { seq };
        },
      },
      'agy-acp',
      'gemini-3-pro',
    );

    translator.beginUserTurn({ text: '多步修复', sourceKind: 'user-rpc' });
    translator.applyEvent({ type: 'text-delta', text: '第一步检查' });
    translator.applyEvent({ type: 'tool-call', callId: 'c1', name: 'read_file', argumentsJson: '{}' });
    translator.applyEvent({ type: 'tool-result', callId: 'c1', contentText: 'ok', isError: false });
    translator.applyEvent({ type: 'text-delta', text: '第二步总结' });
    translator.applyEvent({ type: 'turn-completed', status: 'completed' });

    const stepsStarted = logged.filter((e) => e.type === 'step/start').map((e) => e.data.step);
    const assistantSteps = logged.filter((e) => e.type === 'assistant/message').map((e) => e.data.step);
    const callSeq = logged.find((e) => e.type === 'tool/call')?.seq;
    const resultEvent = logged.find((e) => e.type === 'tool/result');
    assert.deepEqual(stepsStarted, [1, 2]);
    assert.deepEqual(assistantSteps, [1, 2]);
    assert.deepEqual(resultEvent?.sourceEventSeqs, [callSeq!]);
    const resultMessage = (resultEvent?.data as {
      message?: {
        role?: string;
        toolCallId?: string;
        isError?: boolean;
        content?: Array<{ type?: string; text?: string }>;
      };
    } | undefined)?.message;
    assert.equal(resultMessage?.role, 'tool');
    assert.ok(resultMessage?.toolCallId);
    assert.equal(typeof resultMessage?.isError, 'boolean');
    assert.equal(resultMessage?.content?.[0]?.type, 'text');
    assert.equal(logged.some((e) => e.type === 'assistant/chunk'), false);
    const assistantEvents = logged.filter((e) => e.type === 'assistant/message');
    assert.equal(assistantEvents.length, 2);
    for (const ev of assistantEvents) {
      assert.equal(ev.sourceEventSeqs, undefined);
      assert.ok(Array.isArray(ev.data.stream));
    }
  });

  it('EventTranslator 在工具后仅凭 turn-completed.answerText 与汇总 usage 收尾时也能完整落盘', () => {
    const logged: Array<{ type: string; seq: number; data: Record<string, unknown> }> = [];
    const translator = new EventTranslator(
      {
        id: 'peer-3',
        get seq() {
          return logged.length;
        },
        append(type, data) {
          const seq = logged.length;
          logged.push({ type, seq, data });
          return { seq };
        },
      },
      'claude-code',
      'claude-sonnet-4-6',
    );

    translator.beginUserTurn({ text: '并发工具后汇总', sourceKind: 'user-rpc' });
    translator.applyEvent({ type: 'tool-call', callId: 't1', name: 'Read', argumentsJson: '{}' });
    translator.applyEvent({ type: 'tool-call', callId: 't2', name: 'Read', argumentsJson: '{}' });
    translator.applyEvent({ type: 'tool-result', callId: 't1', contentText: 'a', isError: false });
    // t2 尚未返回时又发起 t3，必须自动切进 step 2 而非产生裸 tool/call
    translator.applyEvent({ type: 'tool-call', callId: 't3', name: 'Read', argumentsJson: '{}' });
    translator.applyEvent({ type: 'tool-result', callId: 't2', contentText: 'b', isError: false });
    translator.applyEvent({ type: 'tool-result', callId: 't3', contentText: 'c', isError: false });
    translator.applyEvent({
      type: 'turn-completed',
      status: 'completed',
      answerText: '最终结论',
      usage: { inputTokens: 500, outputTokens: 120 },
    });

    const assistantMsgs = logged.filter((e) => e.type === 'assistant/message');
    const lastAssistant = assistantMsgs[assistantMsgs.length - 1];
    assert.ok(assistantMsgs.length >= 3);
    assert.equal((lastAssistant?.data.usage as Record<string, unknown>)?.inputTokens, 500);
    const reqCtx = logged.find((e) => e.type === 'request/context');
    assert.equal(reqCtx?.data.provider, 'claude-code');
  });

  it('EventTranslator 与 notice 事件使用 DSH v4 plugin:dsh-nexus source 且不含 retired plugin 字段', () => {
    const logged: Array<{ type: string; seq: number; data: Record<string, unknown> }> = [];
    const translator = new EventTranslator(
      {
        id: 'peer-v4-src',
        get seq() {
          return logged.length;
        },
        append(type, data) {
          const seq = logged.length;
          logged.push({ type, seq, data });
          return { seq };
        },
      },
      'codex',
      'gpt-5',
    );

    translator.beginUserTurn({ text: '来自 lead 的中继任务', sourceKind: 'relay' });
    translator.applyEvent({ type: 'notice', summary: '文件租约提醒', text: 'locked.txt 已锁定' });
    translator.applyEvent({ type: 'turn-completed', status: 'completed', answerText: '收到' });

    translator.beginUserTurn({ text: '系统警告', sourceKind: 'system' });
    translator.applyEvent({ type: 'turn-completed', status: 'completed', answerText: '明白' });

    const userMsgs = logged.filter((e) => e.type === 'user/message');
    assert.equal(userMsgs.length, 3);

    const relaySrc = userMsgs[0].data.source as Record<string, unknown>;
    assert.deepEqual(relaySrc, { kind: 'plugin:dsh-nexus', form: 'relay' });
    assert.equal('plugin' in relaySrc, false);

    const noticeSrc = userMsgs[1].data.source as Record<string, unknown>;
    assert.deepEqual(noticeSrc, {
      kind: 'plugin:dsh-nexus',
      form: 'notice',
      summary: '文件租约提醒',
    });
    assert.equal('plugin' in noticeSrc, false);

    const systemSrc = userMsgs[2].data.source as Record<string, unknown>;
    assert.deepEqual(systemSrc, {
      kind: 'plugin:dsh-nexus',
      form: 'notice',
      summary: 'dsh-nexus 系统通知',
    });
    assert.equal('plugin' in systemSrc, false);
  });
});
