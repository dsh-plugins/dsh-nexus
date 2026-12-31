import { z } from 'zod';

export const ACP_TOOL_NAMES = [
  'acp_execute',
  'acp_read',
  'acp_edit',
  'acp_delete',
  'acp_move',
  'acp_search',
  'acp_fetch',
  'acp_think',
  'acp_tool',
] as const;

export type AcpToolWireName = (typeof ACP_TOOL_NAMES)[number];

export function acpToolNameForKind(kind?: string): AcpToolWireName {
  switch (kind) {
    case 'execute':
      return 'acp_execute';
    case 'read':
      return 'acp_read';
    case 'edit':
      return 'acp_edit';
    case 'delete':
      return 'acp_delete';
    case 'move':
      return 'acp_move';
    case 'search':
      return 'acp_search';
    case 'fetch':
      return 'acp_fetch';
    case 'think':
      return 'acp_think';
    default:
      return 'acp_tool';
  }
}

export interface AgyPermissionOption {
  readonly optionId: string;
  readonly name: string;
  readonly kind?: string;
  readonly raw?: Record<string, unknown>;
}

export interface AgyPendingPermissionRequest {
  readonly requestId: string;
  readonly sessionId: string;
  readonly acpSessionId: string;
  readonly createdAt: number;
  readonly toolCall: Record<string, unknown>;
  readonly options: readonly AgyPermissionOption[];
  readonly rawParams: Record<string, unknown>;
}

export const AgyPermissionRespondBodySchema = z.discriminatedUnion('outcome', [
  z.object({
    outcome: z.literal('selected'),
    optionId: z.string().min(1),
  }),
  z.object({
    outcome: z.literal('cancelled'),
  }),
]);

export type AgyPermissionResolution = z.infer<typeof AgyPermissionRespondBodySchema>;

export interface AgyToolLocation {
  readonly path: string;
  readonly line?: number;
}

export interface AgyToolDiff {
  readonly path: string;
  readonly oldText?: string | null;
  readonly newText: string;
}

export type AgyToolContentItem =
  | { readonly type: 'text'; readonly text: string }
  | ({ readonly type: 'diff' } & AgyToolDiff)
  | { readonly type: 'terminal'; readonly terminalId: string }
  | { readonly type: 'resource'; readonly uri?: string; readonly text?: string };

export type AgyToolStatus = 'pending' | 'in_progress' | 'completed' | 'failed';

export interface AgyToolMeta {
  readonly acp: true;
  readonly callId: string;
  readonly title: string;
  readonly kind?: string;
  readonly status: AgyToolStatus;
  readonly locations?: readonly AgyToolLocation[];
  readonly rawInput?: unknown;
  readonly rawOutput?: unknown;
  readonly content?: readonly AgyToolContentItem[];
}

export interface AgyLiveToolSnapshot {
  readonly sessionId: string;
  readonly callId: string;
  readonly toolName: AcpToolWireName;
  readonly meta: AgyToolMeta;
}

export interface AgySseSnapshotPayload {
  readonly permissions: readonly AgyPendingPermissionRequest[];
  readonly activeTools: readonly AgyLiveToolSnapshot[];
}

export type AgySseEvent =
  | { readonly type: 'snapshot'; readonly data: AgySseSnapshotPayload }
  | { readonly type: 'permission_requested'; readonly data: AgyPendingPermissionRequest }
  | { readonly type: 'permission_resolved'; readonly data: { readonly requestId: string; readonly sessionId: string } }
  | { readonly type: 'tool_updated'; readonly data: AgyLiveToolSnapshot }
  | { readonly type: 'tool_cleared'; readonly data: { readonly sessionId: string; readonly callId: string } };
