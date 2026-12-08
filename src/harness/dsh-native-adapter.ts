import type {
  HarnessAdapter,
  HarnessAvailability,
  HarnessCapabilities,
  HarnessLaunchSpec,
  HarnessModelCatalog,
  HarnessModelInfo,
  HarnessSession,
  NormalizedEventSink,
  NormalizedPrompt,
} from '../protocol/types.js';

const FALLBACK_DSH_MODELS: readonly HarnessModelInfo[] = [
  { id: 'deepseek-chat', name: 'DeepSeek Chat' },
  { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' },
];

/**
 * DSH 原生（DeepSeek）适配器元数据声明：
 * 实际执行由宿主 `ReactLoopAgent` 与当前 DSH 激活 Preset（如标准/PTC 模式）驱动，
 * 工具直接通过 `ctx.tools` 进程内注入，分叉直接走 `SessionStore` + `completedTurnPrefix`。
 */
export class DshNativeAdapter implements HarnessAdapter {
  readonly id = 'dsh-native' as const;
  readonly capabilities: HarnessCapabilities = {
    supportsStreaming: true,
    supportsReasoningStream: true,
    supportsNativeTools: true,
    supportsHttpMcp: false,
    supportsSteerInTurn: true,
    supportsSessionResume: true,
    supportsNativeFork: true,
    subagentBlockerMode: 'preset-omit',
  };

  constructor(
    private readonly listNativeModels?: () => Promise<HarnessModelInfo[] | HarnessModelCatalog>,
  ) {}

  async probeAvailability(): Promise<HarnessAvailability> {
    return {
      harness: this.id,
      available: true,
      diagnostics: { protocol: 'In-Process ReactLoopAgent (DSH active preset)' },
    };
  }

  async getModelCatalog(): Promise<HarnessModelCatalog> {
    if (this.listNativeModels) {
      const result = await this.listNativeModels();
      if (!Array.isArray(result)) {
        return result;
      }
      if (result.length > 0) {
        const def = result.find((m) => m.isDefault);
        return {
          harness: this.id,
          models: result,
          ...(def ? { defaultModelId: def.id } : {}),
          ...(def?.defaultReasoningEffort ? { defaultReasoningEffort: def.defaultReasoningEffort } : {}),
          source: 'live',
        };
      }
    }
    return {
      harness: this.id,
      models: [...FALLBACK_DSH_MODELS],
      source: 'fallback',
    };
  }

  async listModels(): Promise<HarnessModelInfo[]> {
    return (await this.getModelCatalog()).models;
  }

  async openSession(spec: HarnessLaunchSpec, _sink: NormalizedEventSink): Promise<HarnessSession> {
    return new NoopDshSessionBridge(spec.peerId);
  }
}

class NoopDshSessionBridge implements HarnessSession {
  readonly nativeHandle = null;

  constructor(readonly peerId: string) {}

  async sendPrompt(_input: NormalizedPrompt): Promise<void> {
    throw new Error('dsh-native 节点应通过 HostBridgePort 的 ReactLoopAgent 直接驱动。');
  }

  async cancelTurn(): Promise<void> {
    // 由 ReactLoopAgent.cancel 处理
  }

  async dispose(): Promise<void> {
    // 由 AgentHandle.dispose 处理
  }
}
