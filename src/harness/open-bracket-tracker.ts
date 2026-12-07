/**
 * DSH 回合与步骤闭合完整性跟踪器（`OpenBracketTracker`）。
 *
 * 严格保证：
 * 1. `turn/start`、`step/start`、`tool/call` 与对应闭合事件成对出现；
 * 2. 外部进程中途崩溃或被取消时，按确定性逆序自动闭合残留工具 -> 残留助手块 -> `step/end` -> `turn/end`；
 * 3. `isTurnOpen()` 确保 `ctx.approval.request(...)` 仅在已开启回合内调用；
 * 4. 单回合内多个顺序工具/推理周期按递增 `step = 1, 2, ...` 推进，保证同一 `(turn, step)` 至多只有一条 `assistant/message`。
 */

export type BracketBlockType = 'text' | 'reasoning';

export interface PendingToolInfo {
  callId: string;
  name: string;
  argumentsJson: string;
  callSeq: number;
}

export interface OpenBlockInfo {
  index: number;
  blockType: BracketBlockType;
  buffer: string;
}

export interface AbruptCloseAction {
  pendingTools: PendingToolInfo[];
  openBlocks: OpenBlockInfo[];
  activeStep: number | null;
  activeTurn: number | null;
}

export class OpenBracketTracker {
  private activeTurn: number | null = null;
  private activeStep: number | null = null;
  private lastStepInTurn = 0;
  private lastTurn: number;
  private nextBlockIndex = 0;
  private readonly openBlocks = new Map<number, OpenBlockInfo>();
  private readonly pendingToolCalls = new Map<string, PendingToolInfo>();
  private readonly allToolCallSeqs = new Map<string, number>();

  constructor(initialLastTurn = 0) {
    this.lastTurn = initialLastTurn;
  }

  get currentTurn(): number | null {
    return this.activeTurn;
  }

  get currentStep(): number | null {
    return this.activeStep;
  }

  get highestTurn(): number {
    return this.activeTurn ?? this.lastTurn;
  }

  isTurnOpen(): boolean {
    return this.activeTurn !== null;
  }

  isStepOpen(): boolean {
    return this.activeTurn !== null && this.activeStep !== null;
  }

  hasOpenBlock(blockType: BracketBlockType): boolean {
    for (const block of this.openBlocks.values()) {
      if (block.blockType === blockType) return true;
    }
    return false;
  }

  openTurn(): number {
    if (this.activeTurn !== null) {
      return this.activeTurn;
    }
    const turn = this.lastTurn + 1;
    this.activeTurn = turn;
    this.lastTurn = turn;
    this.activeStep = null;
    this.lastStepInTurn = 0;
    this.nextBlockIndex = 0;
    this.allToolCallSeqs.clear();
    return turn;
  }

  openStep(): number {
    if (this.activeTurn === null) {
      this.openTurn();
    }
    if (this.activeStep !== null) {
      return this.activeStep;
    }
    const step = this.lastStepInTurn + 1;
    this.lastStepInTurn = step;
    this.activeStep = step;
    this.nextBlockIndex = 0;
    return step;
  }

  ensureOpenBlock(blockType: BracketBlockType): OpenBlockInfo & { newlyOpened: boolean } {
    for (const block of this.openBlocks.values()) {
      if (block.blockType === blockType) {
        return { ...block, newlyOpened: false };
      }
    }
    const info: OpenBlockInfo = {
      index: this.nextBlockIndex++,
      blockType,
      buffer: '',
    };
    this.openBlocks.set(info.index, info);
    return { ...info, newlyOpened: true };
  }

  appendBlockDelta(blockType: BracketBlockType, delta: string): {
    index: number;
    newlyOpened: boolean;
  } {
    let target: OpenBlockInfo | undefined;
    for (const block of this.openBlocks.values()) {
      if (block.blockType === blockType) {
        target = block;
        break;
      }
    }
    let newlyOpened = false;
    if (!target) {
      target = {
        index: this.nextBlockIndex++,
        blockType,
        buffer: '',
      };
      this.openBlocks.set(target.index, target);
      newlyOpened = true;
    }
    target.buffer += delta;
    return { index: target.index, newlyOpened };
  }

  drainOpenBlocks(): OpenBlockInfo[] {
    const blocks = [...this.openBlocks.values()];
    this.openBlocks.clear();
    return blocks;
  }

  trackToolCall(callId: string, name: string, argumentsJson: string, callSeq = -1): void {
    this.pendingToolCalls.set(callId, { callId, name, argumentsJson, callSeq });
    if (callSeq >= 0) {
      this.allToolCallSeqs.set(callId, callSeq);
    }
  }

  hasPendingToolCalls(): boolean {
    return this.pendingToolCalls.size > 0;
  }

  getToolCallSeq(callId: string): number | undefined {
    return this.allToolCallSeqs.get(callId);
  }

  resolveToolCall(callId: string): PendingToolInfo | undefined {
    const found = this.pendingToolCalls.get(callId);
    if (found) {
      this.pendingToolCalls.delete(callId);
    }
    return found;
  }

  closeStep(): number | null {
    const step = this.activeStep;
    this.activeStep = null;
    this.openBlocks.clear();
    return step;
  }

  closeTurn(): number | null {
    const turn = this.activeTurn;
    this.activeTurn = null;
    this.activeStep = null;
    this.lastStepInTurn = 0;
    this.openBlocks.clear();
    this.pendingToolCalls.clear();
    this.allToolCallSeqs.clear();
    return turn;
  }

  /**
   * 异常中断或崩溃时提取全部未闭合状态并清空跟踪器，供上层按固定逆序生成补偿闭合事件。
   */
  extractAbruptClosePlan(): AbruptCloseAction {
    const plan: AbruptCloseAction = {
      pendingTools: [...this.pendingToolCalls.values()],
      openBlocks: [...this.openBlocks.values()],
      activeStep: this.activeStep,
      activeTurn: this.activeTurn,
    };
    this.pendingToolCalls.clear();
    this.openBlocks.clear();
    this.activeStep = null;
    this.activeTurn = null;
    this.lastStepInTurn = 0;
    this.allToolCallSeqs.clear();
    return plan;
  }
}
