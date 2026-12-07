import { z } from 'zod';
import type { HostAPI } from '@dsh-plugin/dsh-loader';
import { PRESET_TO_HARNESS, type HarnessId } from '../protocol/types.js';
import type { DshProjectionRegistryLike } from './dsh-types.js';

const nexusSessionProjectionSchema = z.object({
  harness: z.enum(['dsh-native', 'codex', 'agy-acp', 'claude-code']),
  model: z.string().optional(),
  pendingApprovalCount: z.number(),
});

const foldStateSchema = z.object({
  harness: z.enum(['dsh-native', 'codex', 'agy-acp', 'claude-code']).nullable(),
  model: z.string().optional(),
  pendingApprovalIds: z.array(z.string()),
});

interface FoldState {
  harness: HarnessId | null;
  model?: string;
  pendingApprovalIds: string[];
}

const PROVIDER_HARNESS_SET = new Set<HarnessId>(['dsh-native', 'codex', 'agy-acp', 'claude-code']);

/**
 * 向 `sessionProjections` 注册纯数学折叠单元 `nexusPeer`：
 * 严格遵循 `SessionProjectionRegistry` 同步纯函数契约（仅依赖白名单事件）：
 * - `request/context` 识别外部 Harness 路由与模型名；
 * - `approval/asked` 与 `approval/decided` 实时统计本会话活跃待审批数量。
 */
export async function registerNexusProjection(loader: HostAPI): Promise<() => void | Promise<void>> {
  const projections = loader.services.get('sessionProjections') as DshProjectionRegistryLike | undefined;
  if (!projections) {
    return () => {};
  }

  const registration = projections.register<FoldState>({
    key: 'nexusPeer',
    stateSchema: foldStateSchema,
    stateVersion: 2,
    init: () => ({ harness: null, pendingApprovalIds: [] }),
    apply: (state, event) => {
      const type = event.type;
      const data = (event.data && typeof event.data === 'object'
        ? (event.data as Record<string, unknown>)
        : {}) as Record<string, unknown>;

      if (type === 'request/context') {
        const provider = typeof data.provider === 'string' ? data.provider : '';
        const model = typeof data.model === 'string' ? data.model : undefined;
        const resolved =
          PROVIDER_HARNESS_SET.has(provider as HarnessId)
            ? (provider as HarnessId)
            : PRESET_TO_HARNESS[provider] ?? null;
        if (!resolved && state.harness === null) return state;
        return {
          ...state,
          harness: resolved ?? state.harness,
          model: model ?? state.model,
        };
      }

      if (type === 'approval/asked' && typeof data.id === 'string') {
        if (state.pendingApprovalIds.includes(data.id)) return state;
        return {
          ...state,
          pendingApprovalIds: [...state.pendingApprovalIds, data.id],
        };
      }

      if (type === 'approval/decided' && typeof data.id === 'string') {
        if (!state.pendingApprovalIds.includes(data.id)) return state;
        return {
          ...state,
          pendingApprovalIds: state.pendingApprovalIds.filter((id) => id !== data.id),
        };
      }

      return state;
    },
    wire: {
      viewSchema: nexusSessionProjectionSchema.nullable(),
      view: (state) => {
        if (!state.harness) return null;
        return {
          harness: state.harness,
          ...(state.model ? { model: state.model } : {}),
          pendingApprovalCount: state.pendingApprovalIds.length,
        };
      },
    },
  });

  if (
    registration
    && (typeof registration === 'object' || typeof registration === 'function')
    && 'then' in registration
    && typeof registration.then === 'function'
  ) {
    const handle = (await registration) as
      | { dispose?: () => void | Promise<void> }
      | (() => void | Promise<void>)
      | undefined;
    if (handle && typeof (handle as { dispose?: unknown }).dispose === 'function') {
      const disposeFn = (handle as { dispose: () => void | Promise<void> }).dispose;
      return () => disposeFn();
    }
    if (typeof registration === 'function') {
      return () => (registration as () => void | Promise<void>)();
    }
    return () => {};
  }

  return typeof registration === 'function' ? () => registration() : () => {};
}
