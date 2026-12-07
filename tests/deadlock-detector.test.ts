import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DeadlockDetector, DeadlockError } from '../src/core/deadlock-detector.js';

describe('Wait-For 有向图 DFS 死锁检测器', () => {
  it('直接拒绝自环等待', () => {
    const detector = new DeadlockDetector();
    assert.throws(
      () => detector.enterWait('peer-a', ['peer-a']),
      (err: unknown) => err instanceof DeadlockError && err.cycle.join('->') === 'peer-a->peer-a',
    );
  });

  it('检测二元与多元间接等待环并返回完整环路', () => {
    const detector = new DeadlockDetector();
    detector.enterWait('peer-a', ['peer-b']);
    detector.enterWait('peer-b', ['peer-c']);

    assert.throws(
      () => detector.enterWait('peer-c', ['peer-a']),
      (err: unknown) =>
        err instanceof DeadlockError
        && err.code === 'DEADLOCK_DETECTED'
        && err.cycle[0] === 'peer-c'
        && err.cycle[err.cycle.length - 1] === 'peer-c',
    );
  });

  it('放行无环 DAG 菱形依赖并在释放边后允许后续等待', () => {
    const detector = new DeadlockDetector();
    detector.enterWait('peer-a', ['peer-b', 'peer-c']);
    detector.enterWait('peer-b', ['peer-d']);
    detector.enterWait('peer-c', ['peer-d']);

    assert.equal(detector.detectCycle('peer-d', ['peer-a'])?.includes('peer-d'), true);
    detector.leaveWait('peer-a');
    assert.equal(detector.detectCycle('peer-d', ['peer-a']), null);
    detector.enterWait('peer-d', ['peer-a']);
  });
});
