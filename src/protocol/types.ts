/**
 * `@dsh-plugin/dsh-nexus` 共享协议与领域契约定义。
 */

export const PACKAGE_NAME = '@dsh-plugin/dsh-nexus';
export const NEXUS_API_PREFIX = '/_dsh/dsh-nexus';

export type HarnessId = 'dsh-native' | 'codex' | 'agy-acp' | 'claude-code';
export type PeerLifecycle = 'peer' | 'one-shot';
export type PeerStatus =
  | 'initializing'
  | 'idle'
  | 'running'
  | 'waiting_approval'
  | 'error'
  | 'closed';
export type ForkMode = 'native' | 'cross-harness-seed';
export type DeliveryMode = 'queue' | 'steer' | 'interrupt';
export type TaskStatus = 'open' | 'claimed' | 'in_review' | 'done' | 'blocked';
export type CanClosePeersPolicy = 'human-only' | 'any-peer';
export type SessionSandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';

export const NEXUS_PRESET_IDS: Record<HarnessId, string> = {
  'dsh-native': 'nexus-dsh',
  codex: 'nexus-codex',
  'agy-acp': 'nexus-agy',
  'claude-code': 'nexus-claude',
};

export const PRESET_TO_HARNESS: Record<string, HarnessId> = {
  'nexus-dsh': 'dsh-native',
  'nexus-codex': 'codex',
  'nexus-agy': 'agy-acp',
  'nexus-claude': 'claude-code',
};

export interface NexusConfig {
  maxPeers: number;
  defaultLeaseTtlSec: number;
  quietWindowMs: number;
  maxCollectingMs: number;
  canClosePeersPolicy: CanClosePeersPolicy;
}

export interface PeerRecord {
  peerId: string;
  alias: string;
  harness: HarnessId;
  model?: string;
  reasoningEffort?: string;
  role: string;
  lifecycle: PeerLifecycle;
  status: PeerStatus;
  nativeHandle?: string;
  forkedFromPeerId?: string;
  forkMode?: ForkMode;
  activeTaskSummary?: string;
  lastError?: string;
  violationCount?: number;
  createdAt: number;
  updatedAt: number;
}

export interface BoardTask {
  id: string;
  title: string;
  description: string;
  status: TaskStatus;
  assigneePeerId?: string;
  createdByPeerId: string;
  createdAt: number;
  updatedAt: number;
}

export interface BoardNote {
  id: string;
  authorPeerId: string;
  topic: string;
  content: string;
  createdAt: number;
}

export interface NexusRecord {
  version: 1;
  id: string;
  name: string;
  cwd: string;
  status: 'active' | 'archived';
  config: NexusConfig;
  peers: PeerRecord[];
  board: {
    tasks: BoardTask[];
    notes: BoardNote[];
  };
  createdAt: number;
  updatedAt: number;
}

export interface FileLease {
  id: string;
  nexusId: string;
  ownerPeerId: string;
  ownerAlias: string;
  /** 相对于 nexus.cwd 的 POSIX 风格路径（目录保留末尾 /）。 */
  normalizedPath: string;
  /** 用于路径比较的规范键（Windows 下小写，POSIX 保持原样）。 */
  matchKey: string;
  isDirectory: boolean;
  reason?: string;
  acquiredAt: number;
  expiresAt: number;
}

export interface ProcessLedgerEntry {
  pid: number;
  peerId: string;
  nexusId: string;
  harness: Exclude<HarnessId, 'dsh-native'>;
  command: string;
  startedAtMs: number;
}

export interface ProcessLedgerRecord {
  version: 1;
  processes: ProcessLedgerEntry[];
}

export interface CallerIdentity {
  nexusId: string;
  peerId: string;
  alias: string;
}

export interface NormalizedPrompt {
  text: string;
  sourceKind: 'user-rpc' | 'relay' | 'system';
  fromPeerId?: string;
  fromAlias?: string;
  messageId?: string;
}

export interface TokenUsageInput {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  /** 若提供方将缓存读取计入总 inputTokens，设为 true 以便减去 cacheReadTokens。 */
  inputIncludesCacheRead?: boolean;
}

export interface NormalizedTokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
}

export interface TodoItemSnapshot {
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
}

export type NormalizedEvent =
  | { type: 'native-handle'; nativeHandle: string }
  | { type: 'model-resolved'; model: string; provider?: string }
  | { type: 'turn-started'; turnId?: string }
  | { type: 'reasoning-delta'; text: string }
  | { type: 'text-delta'; text: string }
  | { type: 'tool-call'; callId: string; name: string; argumentsJson: string }
  | {
      type: 'tool-result';
      callId: string;
      contentText: string;
      isError: boolean;
      meta?: Record<string, unknown>;
    }
  | { type: 'todo-write'; todos: TodoItemSnapshot[] }
  | { type: 'usage'; usage: TokenUsageInput }
  | { type: 'notice'; summary: string; text: string }
  | { type: 'file-changed'; paths: string[] }
  | {
      type: 'turn-completed';
      status: 'completed' | 'aborted' | 'error';
      answerText?: string;
      errorMessage?: string;
      usage?: TokenUsageInput;
    };

export interface ApprovalDecisionRequest {
  toolName: string;
  callId?: string;
  reason?: string;
  signal?: AbortSignal;
}

export interface QuestionOptionItem {
  id: string;
  label: string;
  description?: string;
}

export interface QuestionItem {
  id: string;
  header?: string;
  question: string;
  multiSelect?: boolean;
  options: QuestionOptionItem[];
}

export interface NormalizedEventSink {
  emit(event: NormalizedEvent): void;
  shouldAutoApprove?(): boolean;
  requestApproval(req: ApprovalDecisionRequest): Promise<'allowed-once' | 'rejected'>;
  requestUserQuestion?(questions: QuestionItem[]): Promise<Record<string, string[]>>;
  reportSubagentViolation?(toolName: string): Promise<void>;
}

export interface HarnessCapabilities {
  readonly supportsStreaming: boolean;
  readonly supportsReasoningStream: boolean;
  readonly supportsNativeTools: boolean;
  readonly supportsHttpMcp: boolean;
  readonly supportsSteerInTurn: boolean;
  readonly supportsSessionResume: boolean;
  readonly supportsNativeFork: boolean;
  readonly subagentBlockerMode:
    | 'preset-omit'
    | 'cli-flag'
    | 'hook-and-permission'
    | 'sdk-disallow';
}

export interface HarnessLaunchSpec {
  readonly nexusId: string;
  readonly peerId: string;
  readonly alias: string;
  readonly cwd: string;
  readonly model?: string;
  readonly reasoningEffort?: string;
  readonly sandboxMode?: SessionSandboxMode;
  /** one-shot fork 为保持前缀缓存命中率可传空字符串，由首条用户消息追加任务。 */
  readonly systemInstructions: string;
  readonly mcpEndpoint: {
    readonly url: string;
    readonly leaseCheckUrl: string;
    readonly callerToken: string;
  };
  readonly nativeHandle?: string;
  readonly isOneShotFork?: boolean;
}

export interface HarnessSession {
  readonly peerId: string;
  readonly nativeHandle: string | null;
  sendPrompt(input: NormalizedPrompt, signal: AbortSignal): Promise<void>;
  steerTurn?(input: NormalizedPrompt): Promise<'accepted' | 'unavailable'>;
  cancelTurn(): Promise<void>;
  dispose(): Promise<void>;
}

export interface HarnessAvailability {
  harness: HarnessId;
  available: boolean;
  version?: string;
  executablePath?: string;
  diagnostics: Record<string, string>;
}

export interface ReasoningEffortOption {
  id: string;
  name?: string;
  description?: string;
}

export interface HarnessModelInfo {
  id: string;
  name: string;
  provider?: string;
  description?: string;
  isDefault?: boolean;
  reasoningEfforts?: string[];
  reasoningEffortOptions?: ReasoningEffortOption[];
  defaultReasoningEffort?: string;
}

export interface HarnessModelCatalog {
  harness: HarnessId;
  models: HarnessModelInfo[];
  defaultModelId?: string;
  defaultReasoningEffort?: string;
  source: 'live' | 'fallback';
  warning?: string;
}

export interface HarnessAdapter {
  readonly id: HarnessId;
  readonly capabilities: HarnessCapabilities;
  probeAvailability(): Promise<HarnessAvailability>;
  listModels(options?: { forceRefresh?: boolean }): Promise<HarnessModelInfo[]>;
  getModelCatalog?(options?: { forceRefresh?: boolean }): Promise<HarnessModelCatalog>;
  openSession(spec: HarnessLaunchSpec, sink: NormalizedEventSink): Promise<HarnessSession>;
  forkSession?(
    sourceHandle: string,
    spec: HarnessLaunchSpec,
    sink: NormalizedEventSink,
  ): Promise<HarnessSession>;
}

export interface NexusPeerProjection {
  nexusId: string;
  nexusName: string;
  alias: string;
  harness: HarnessId;
  role: string;
  lifecycle: PeerLifecycle;
  forkedFromPeerId?: string;
  pendingApprovalCount: number;
}

export interface PendingApprovalSummary {
  id: string;
  nexusId: string;
  peerId: string;
  alias: string;
  harness: HarnessId;
  toolName: string;
  callId?: string;
  reason?: string;
  createdAt: number;
}

export interface TopologyEdge {
  id: string;
  kind: 'message' | 'fork' | 'wait';
  fromPeerId: string;
  toPeerId: string;
  label?: string;
  timestamp: number;
}

export interface TopologySnapshot {
  nexus: NexusRecord;
  leases: FileLease[];
  edges: TopologyEdge[];
  waitEdges: Array<{ waiterPeerId: string; targetPeerId: string }>;
  pendingApprovals: PendingApprovalSummary[];
}

export interface DeliveryReceipt {
  messageId: string;
  targets: Array<{
    peerId: string;
    alias: string;
    disposition: 'queued' | 'steered' | 'coalescing' | 'deduplicated';
  }>;
  guidance: string;
}

export interface PluginRuntimeConfig extends NexusConfig {
  codexBin?: string;
  claudeBin?: string;
  agyBin?: string;
  agyEnvJson?: string;
  claudePermissionMode: 'default' | 'acceptEdits' | 'bypassPermissions' | 'dontAsk';
}
