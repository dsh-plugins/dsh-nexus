import { randomUUID } from 'node:crypto';
import { normalizeTokenUsage } from '../protocol/messages.js';
import type {
  HarnessId,
  NormalizedEvent,
  NormalizedPrompt,
  NormalizedTokenUsage,
} from '../protocol/types.js';
import { OpenBracketTracker, type OpenBlockInfo } from './open-bracket-tracker.js';

export interface DshSessionAppendPort {
  readonly id: string;
  readonly seq: number;
  append(
    type: string,
    data: Record<string, unknown>,
    opts?: { surfaceOp?: 'append'; sourceEventSeqs?: number[] },
  ): { seq: number };
}

/**
 * 将 `NormalizedEvent` 实时翻译为 DSH 原生 `SessionEvent`。
 * 严格仅发射 DSH `KNOWN_SESSION_EVENT_TYPES` 白名单事件：
 * - 同一 `(turn, step)` 内至多发射一条 `assistant/message`；
 * - 工具执行完成（或并行工具中已提交消息后收到新 `tool-call`）时，自动切分新 `step`；
 * - 首次开启对话或模型切换时发射白名单 `request/context`，驱动 `nexusPeer` 投影；
 * - 步末或回合末到达的 `usage` 即使无新正文也确保落盘不丢失。
 */
export class EventTranslator {
  readonly tracker: OpenBracketTracker;
  private chunkSeqs: number[] = [];
  private stepToolCalls: Array<{ id: string; name: string; arguments: string }> = [];
  private pendingToolCallsBuffer: Array<{ callId: string; name: string; argumentsJson: string }> = [];
  private stepMessageEmitted = false;
  private stepEndedTools = false;
  private contextEmitted = false;
  private latestUsage: NormalizedTokenUsage | undefined;
  private stepTextBuffer = '';
  private stepReasoningBuffer = '';

  constructor(
    private readonly session: DshSessionAppendPort,
    private readonly harness: HarnessId,
    private modelName = 'unknown',
    initialLastTurn = 0,
  ) {
    this.tracker = new OpenBracketTracker(initialLastTurn);
  }

  beginUserTurn(prompt: NormalizedPrompt): void {
    if (this.tracker.isTurnOpen()) {
      this.closeAbruptly({ kind: 'interrupted' });
    }
    const turn = this.tracker.openTurn();
    this.session.append('turn/start', { turn });

    const source =
      prompt.sourceKind === 'relay'
        ? {
            kind: 'plugin',
            plugin: 'dsh-nexus',
            form: 'relay',
          }
        : prompt.sourceKind === 'system'
          ? {
              kind: 'plugin',
              plugin: 'dsh-nexus',
              form: 'notice',
              summary: 'dsh-nexus 系统通知',
            }
          : { kind: 'user' };

    this.session.append(
      'user/message',
      {
        id: `msg-${randomUUID().slice(0, 12)}`,
        role: 'user',
        content: [{ type: 'text', text: prompt.text }],
        source,
      },
      { surfaceOp: 'append' },
    );

    if (!this.contextEmitted) {
      this.session.append('request/context', {
        provider: this.harness,
        model: this.modelName,
      });
      this.contextEmitted = true;
    }

    const step = this.tracker.openStep();
    this.session.append('step/start', { turn, step });
    this.resetStepAccumulators();
  }

  /** 确保审批发生前存在已开启的 turn 与 step（对齐 `ctx.approval.request` 前置不变量）。 */
  ensureTurnAndStepOpen(): void {
    if (!this.tracker.isTurnOpen()) {
      const turn = this.tracker.openTurn();
      this.session.append('turn/start', { turn });
    }
    if (!this.contextEmitted) {
      this.session.append('request/context', {
        provider: this.harness,
        model: this.modelName,
      });
      this.contextEmitted = true;
    }
    if (!this.tracker.isStepOpen()) {
      const step = this.tracker.openStep();
      this.session.append('step/start', { turn: this.tracker.currentTurn!, step });
      this.resetStepAccumulators();
    }
  }

  applyEvent(event: NormalizedEvent): void {
    switch (event.type) {
      case 'native-handle':
        return;

      case 'model-resolved':
        if (this.modelName !== event.model || !this.contextEmitted) {
          this.modelName = event.model;
          this.session.append('request/context', {
            provider: this.harness,
            model: this.modelName,
          });
          this.contextEmitted = true;
        }
        return;

      case 'turn-started':
        this.ensureTurnAndStepOpen();
        return;

      case 'reasoning-delta':
        if (!event.text) return;
        this.advanceStepIfNeeded();
        this.ensureTurnAndStepOpen();
        this.stepReasoningBuffer += event.text;
        this.emitDelta('reasoning', event.text);
        return;

      case 'text-delta':
        if (!event.text) return;
        this.advanceStepIfNeeded();
        this.ensureTurnAndStepOpen();
        this.stepTextBuffer += event.text;
        this.emitDelta('text', event.text);
        return;

      case 'tool-call': {
        // 若当前步骤已经发射过 assistant/message（例如已有部分并行工具返回，又新来工具调用），必须推进新 step 以避免裸 tool/call。
        this.advanceStepIfNeeded();
        this.ensureTurnAndStepOpen();
        this.stepToolCalls.push({
          id: event.callId,
          name: event.name,
          arguments: event.argumentsJson,
        });
        this.pendingToolCallsBuffer.push({
          callId: event.callId,
          name: event.name,
          argumentsJson: event.argumentsJson,
        });
        return;
      }

      case 'tool-result': {
        this.ensureTurnAndStepOpen();
        const turn = this.tracker.currentTurn!;
        const step = this.tracker.currentStep!;
        this.commitPendingToolCalls(turn, step);

        const callSeq = this.tracker.getToolCallSeq(event.callId);
        this.tracker.resolveToolCall(event.callId);
        this.session.append(
          'tool/result',
          {
            turn,
            step,
            message: {
              id: `msg-${randomUUID().slice(0, 12)}`,
              role: 'user',
              content: [
                {
                  type: 'tool-result',
                  toolCallId: event.callId,
                  content: [{ type: 'text', text: event.contentText }],
                  isError: event.isError,
                },
              ],
              source: {
                kind: 'tool',
                callId: event.callId,
              },
            },
            ...(event.meta ? { meta: event.meta } : {}),
          },
          {
            surfaceOp: 'append',
            ...(callSeq !== undefined ? { sourceEventSeqs: [callSeq] } : {}),
          },
        );
        if (!this.tracker.hasPendingToolCalls()) {
          this.stepEndedTools = true;
        }
        return;
      }

      case 'todo-write':
        this.session.append('todo/write', { todos: event.todos });
        return;

      case 'usage':
        this.latestUsage = normalizeTokenUsage(event.usage) ?? this.latestUsage;
        return;

      case 'notice':
        this.ensureTurnAndStepOpen();
        this.session.append(
          'user/message',
          {
            id: `msg-${randomUUID().slice(0, 12)}`,
            role: 'user',
            content: [{ type: 'text', text: event.text }],
            source: {
              kind: 'plugin',
              plugin: 'dsh-nexus',
              form: 'notice',
              summary: event.summary.slice(0, 120),
            },
          },
          { surfaceOp: 'append' },
        );
        return;

      case 'file-changed':
        return;

      case 'turn-completed': {
        if (!this.tracker.isTurnOpen()) return;
        if (event.usage) {
          this.latestUsage = normalizeTokenUsage(event.usage) ?? this.latestUsage;
        }

        if (event.status !== 'completed') {
          this.closeAbruptly(
            event.status === 'aborted'
              ? { kind: 'aborted', reason: { kind: 'user' } }
              : {
                  kind: 'error',
                  error: { message: event.errorMessage ?? '外部 Harness 执行失败', code: 'HARNESS_ERROR' },
                },
          );
          return;
        }

        // 先切分已完成的工具步骤，确保在工具调用后仅随 turn-completed 到达的 answerText 或汇总 usage 拥有独立新 step。
        if (this.stepMessageEmitted && (event.answerText || this.latestUsage)) {
          this.advanceStepIfNeeded(true);
        }

        if (event.answerText && !this.stepTextBuffer && !this.stepMessageEmitted) {
          this.ensureTurnAndStepOpen();
          this.stepTextBuffer = event.answerText;
          this.emitDelta('text', event.answerText);
        }

        const turn = this.tracker.currentTurn!;
        const step = this.tracker.currentStep;
        if (step !== null) {
          this.commitPendingToolCalls(turn, step);
          this.flushOpenAssistantBlocks();
          if (!this.stepMessageEmitted) {
            this.emitAssistantMessageIfNonEmpty(turn, step, Boolean(this.latestUsage));
          }
          this.tracker.closeStep();
          this.session.append('step/end', { turn, step });
        }
        this.tracker.closeTurn();
        this.session.append('turn/end', {
          turn,
          reason: { kind: 'completed' },
        });
        this.resetStepAccumulators();
      }
    }
  }

  /** 按逆序安全闭合所有未完成工具调用、助手块、step 与 turn。 */
  closeAbruptly(reason: Record<string, unknown>): void {
    const turn = this.tracker.currentTurn;
    const step = this.tracker.currentStep;
    if (turn !== null && step !== null) {
      this.commitPendingToolCalls(turn, step);
    }

    const plan = this.tracker.extractAbruptClosePlan();
    if (plan.activeTurn === null) return;
    const closedTurn = plan.activeTurn;
    const closedStep = plan.activeStep ?? 1;

    for (const block of plan.openBlocks) {
      this.appendBlockEnd(closedTurn, closedStep, block);
    }

    if (!this.stepMessageEmitted) {
      this.emitAssistantMessageIfNonEmpty(closedTurn, closedStep, Boolean(this.latestUsage));
    }

    for (const tool of plan.pendingTools) {
      this.session.append(
        'tool/result',
        {
          turn: closedTurn,
          step: closedStep,
          message: {
            id: `msg-${randomUUID().slice(0, 12)}`,
            role: 'user',
            content: [
              {
                type: 'tool-result',
                toolCallId: tool.callId,
                content: [{ type: 'text', text: '[dsh-nexus] 工具执行被中止或外部进程已退出。' }],
                isError: true,
              },
            ],
            source: { kind: 'tool', callId: tool.callId },
          },
          error: { name: 'ToolAbortedError', code: 'ABORTED' },
        },
        {
          surfaceOp: 'append',
          ...(tool.callSeq >= 0 ? { sourceEventSeqs: [tool.callSeq] } : {}),
        },
      );
    }

    if (plan.activeStep !== null) {
      this.session.append('step/end', { turn: closedTurn, step: plan.activeStep });
    }
    this.session.append('turn/end', { turn: closedTurn, reason });
    this.resetStepAccumulators();
  }

  /**
   * 当本步已发射过 `assistant/message` 且工具已落地（或强制为新回合收尾/并行后继呼出推进步骤）时，
   * 先闭合旧 step 再开启新 step。
   */
  private advanceStepIfNeeded(force = false): void {
    if (!this.stepMessageEmitted) return;
    if (!force && !this.stepEndedTools && this.tracker.hasPendingToolCalls()) {
      // 即使仍有并行工具未返回，收到新输出/新 tool-call 时也必须切入新 step，避免同一步内产生无消息包裹的裸 tool/call。
    }
    const turn = this.tracker.currentTurn;
    const oldStep = this.tracker.currentStep;
    if (turn === null || oldStep === null) return;
    this.tracker.closeStep();
    this.session.append('step/end', { turn, step: oldStep });
    const nextStep = this.tracker.openStep();
    this.session.append('step/start', { turn, step: nextStep });
    this.resetStepAccumulators();
  }

  private commitPendingToolCalls(turn: number, step: number): void {
    if (this.pendingToolCallsBuffer.length === 0) return;
    this.flushOpenAssistantBlocks();
    if (!this.stepMessageEmitted) {
      this.emitAssistantMessageIfNonEmpty(turn, step, false);
    }
    const calls = this.pendingToolCallsBuffer.splice(0, this.pendingToolCallsBuffer.length);
    for (const call of calls) {
      const seq = this.session.append('tool/call', {
        turn,
        step,
        callId: call.callId,
        name: call.name,
        arguments: call.argumentsJson,
      }).seq;
      this.tracker.trackToolCall(call.callId, call.name, call.argumentsJson, seq);
    }
  }

  private emitDelta(blockType: 'text' | 'reasoning', text: string): void {
    const turn = this.tracker.currentTurn!;
    const step = this.tracker.currentStep!;
    const { index, newlyOpened } = this.tracker.appendBlockDelta(blockType, text);
    if (newlyOpened) {
      const startSeq = this.session.append('assistant/chunk', {
        turn,
        step,
        chunk: { type: 'block-start', index, blockType },
      }).seq;
      this.chunkSeqs.push(startSeq);
    }
    const deltaSeq = this.session.append('assistant/chunk', {
      turn,
      step,
      chunk: {
        type: blockType === 'reasoning' ? 'reasoning-delta' : 'text-delta',
        index,
        text,
      },
    }).seq;
    this.chunkSeqs.push(deltaSeq);
  }

  private flushOpenAssistantBlocks(): void {
    const turn = this.tracker.currentTurn;
    const step = this.tracker.currentStep;
    if (turn === null || step === null) return;
    for (const block of this.tracker.drainOpenBlocks()) {
      this.appendBlockEnd(turn, step, block);
    }
  }

  private appendBlockEnd(turn: number, step: number, block: OpenBlockInfo): void {
    const seq = this.session.append('assistant/chunk', {
      turn,
      step,
      chunk: {
        type: 'block-end',
        index: block.index,
        block: { type: block.blockType, text: block.buffer },
      },
    }).seq;
    this.chunkSeqs.push(seq);
  }

  private emitAssistantMessageIfNonEmpty(turn: number, step: number, allowEmptyWithUsage: boolean): void {
    const content: Array<Record<string, unknown>> = [];
    if (this.stepReasoningBuffer) {
      content.push({ type: 'reasoning', text: this.stepReasoningBuffer });
    }
    if (this.stepTextBuffer) {
      content.push({ type: 'text', text: this.stepTextBuffer });
    }
    for (const call of this.stepToolCalls) {
      content.push({
        type: 'tool-call',
        id: call.id,
        name: call.name,
        arguments: call.arguments,
      });
    }
    if (content.length === 0 && !(allowEmptyWithUsage && this.latestUsage)) {
      return;
    }

    this.session.append(
      'assistant/message',
      {
        turn,
        step,
        message: {
          id: `msg-${randomUUID().slice(0, 12)}`,
          role: 'assistant',
          content,
          source: {
            kind: 'model',
            provider: this.harness,
            model: this.modelName,
          },
        },
        ...(this.latestUsage ? { usage: this.latestUsage } : {}),
      },
      {
        surfaceOp: 'append',
        ...(this.chunkSeqs.length > 0 ? { sourceEventSeqs: [...this.chunkSeqs] } : {}),
      },
    );
    this.stepMessageEmitted = true;
    this.chunkSeqs = [];
    this.stepToolCalls = [];
    this.stepTextBuffer = '';
    this.stepReasoningBuffer = '';
    this.latestUsage = undefined;
  }

  private resetStepAccumulators(): void {
    this.chunkSeqs = [];
    this.stepToolCalls = [];
    this.pendingToolCallsBuffer = [];
    this.stepMessageEmitted = false;
    this.stepEndedTools = false;
    this.stepTextBuffer = '';
    this.stepReasoningBuffer = '';
  }
}
