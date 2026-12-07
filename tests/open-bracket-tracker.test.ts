import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { OpenBracketTracker } from '../src/harness/open-bracket-tracker.js';

describe('OpenBracketTracker 回合闭合完整性状态机', () => {
  it('准确维护 isTurnOpen 与 isStepOpen，并按逆序提取异常闭合计划', () => {
    const tracker = new OpenBracketTracker(2);
    assert.equal(tracker.isTurnOpen(), false);

    const turn = tracker.openTurn();
    assert.equal(turn, 3);
    assert.equal(tracker.isTurnOpen(), true);

    const step = tracker.openStep();
    assert.equal(step, 1);
    assert.equal(tracker.isStepOpen(), true);

    tracker.appendBlockDelta('reasoning', '分析中...');
    tracker.appendBlockDelta('text', '部分输出');
    tracker.trackToolCall('call-1', 'bash', '{"cmd":"npm test"}');

    const plan = tracker.extractAbruptClosePlan();
    assert.equal(plan.activeTurn, 3);
    assert.equal(plan.activeStep, 1);
    assert.equal(plan.openBlocks.length, 2);
    assert.equal(plan.pendingTools.length, 1);
    assert.equal(plan.pendingTools[0].callId, 'call-1');

    assert.equal(tracker.isTurnOpen(), false);
    assert.equal(tracker.highestTurn, 3);
  });
});
