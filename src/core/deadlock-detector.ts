/**
 * 纯内存 Wait-For 有向图死锁检测器。
 *
 * 维护等待边 `waiterPeerId -> Set<targetPeerId>`。
 * 每次 `nexus_wait` 阻塞前执行 DFS 可达性检验：若目标节点可直接或间接到达等待方，
 * 说明将产生互相等待环路，立即抛出 `DeadlockError` 拒绝阻塞并给出环路路径。
 */
export class DeadlockError extends Error {
  readonly code = 'DEADLOCK_DETECTED';

  constructor(
    public readonly cycle: string[],
    message = `检测到 Wait-For 死锁环路：${cycle.join(' -> ')}`,
  ) {
    super(message);
    this.name = 'DeadlockError';
  }
}

export class DeadlockDetector {
  private readonly edges = new Map<string, Set<string>>();

  /**
   * 检查若新增 `waiterId -> targets` 等待边，是否会形成有向环。
   * @returns 命中的完整环路节点列表（首尾闭合），无环返回 `null`。
   */
  detectCycle(waiterId: string, targets: readonly string[]): string[] | null {
    for (const target of targets) {
      if (target === waiterId) {
        return [waiterId, waiterId];
      }
      const path = this.findPath(target, waiterId);
      if (path) {
        return [waiterId, ...path];
      }
    }
    return null;
  }

  /** 前置判环后登记等待边；若成环则立即抛出 `DeadlockError`。 */
  enterWait(waiterId: string, targets: readonly string[]): void {
    const uniqueTargets = [...new Set(targets)];
    const cycle = this.detectCycle(waiterId, uniqueTargets);
    if (cycle) {
      throw new DeadlockError(cycle);
    }
    let set = this.edges.get(waiterId);
    if (!set) {
      set = new Set();
      this.edges.set(waiterId, set);
    }
    for (const target of uniqueTargets) {
      set.add(target);
    }
  }

  /** 移除指定等待方的活跃等待边（等待结束、超时或节点关闭时调用）。 */
  leaveWait(waiterId: string): void {
    this.edges.delete(waiterId);
  }

  /** 当某个目标节点已终结/关闭时，从所有等待集合中移除对它的引用。 */
  removePeer(peerId: string): void {
    this.edges.delete(peerId);
    for (const [waiter, targets] of this.edges) {
      targets.delete(peerId);
      if (targets.size === 0) {
        this.edges.delete(waiter);
      }
    }
  }

  snapshotEdges(): Array<{ waiterPeerId: string; targetPeerId: string }> {
    const result: Array<{ waiterPeerId: string; targetPeerId: string }> = [];
    for (const [waiterPeerId, targets] of this.edges) {
      for (const targetPeerId of targets) {
        result.push({ waiterPeerId, targetPeerId });
      }
    }
    return result;
  }

  private findPath(start: string, goal: string): string[] | null {
    const visited = new Set<string>();
    const dfs = (current: string): string[] | null => {
      if (current === goal) return [current];
      if (visited.has(current)) return null;
      visited.add(current);
      const nexts = this.edges.get(current);
      if (!nexts) return null;
      for (const next of nexts) {
        const sub = dfs(next);
        if (sub) return [current, ...sub];
      }
      return null;
    };
    return dfs(start);
  }
}
