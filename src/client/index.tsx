import * as React from 'react';
import { Icon } from '@dsh-plugin/dsh-ui-components';
import { ACP_TOOL_NAMES, PACKAGE_NAME } from '../shared/types.js';
import { createAcpToolView } from './AcpToolView.js';
import {
  AgyEventsClient,
  AgyLiveToolStore,
  PendingAgyPermission,
  type PendingInteractionPublisherLike,
} from './agy-events.js';
import { AgyPermissionPanel } from './AgyPermissionPanel.js';
import { ProvidersSettingsPage } from './ProvidersSettingsPage.js';

export const name = PACKAGE_NAME;
export const inject = ['slots'] as const;

interface UiSessionServiceLike {
  registerPendingInteraction<T>(precedence: (pending: T) => number): PendingInteractionPublisherLike<T>;
}

interface ClientSlotContextLike {
  slots: {
    inject(slotName: string, callback: () => () => void): () => void;
    register(options: Record<string, unknown>, component: unknown): () => void;
  };
  get?(serviceName: string): unknown;
  effect?(fn: () => void | (() => void), name?: string): () => void;
  inject?(
    deps: readonly string[],
    callback: (scope: {
      uiSession?: UiSessionServiceLike;
      effect?(fn: () => void | (() => void), name?: string): () => void;
    }) => void,
  ): () => void;
}

function isChineseLocale(ctx: ClientSlotContextLike): boolean {
  try {
    const localeService = ctx.get?.('locale') as {
      getSnapshot?: () => { language?: string };
    } | undefined;
    const snap = localeService?.getSnapshot?.();
    if (typeof snap?.language === 'string' && snap.language.trim()) {
      return snap.language.toLowerCase().startsWith('zh');
    }
  } catch {
    // ignore optional locale read failures
  }
  if (typeof document !== 'undefined' && document.documentElement.lang) {
    return document.documentElement.lang.toLowerCase().startsWith('zh');
  }
  if (typeof navigator !== 'undefined' && navigator.language) {
    return navigator.language.toLowerCase().startsWith('zh');
  }
  return true;
}

export function apply(ctx: ClientSlotContextLike): void {
  const isZh = () => isChineseLocale(ctx);

  ctx.slots.inject('settings.section', () =>
    ctx.slots.register(
      {
        name: 'settings.section',
        id: 'dsh-nexus',
        order: 25,
        label: () => (isZh() ? 'CLI 模型源' : 'CLI Providers'),
        module: PACKAGE_NAME,
      },
      ProvidersSettingsPage,
    ),
  );

  ctx.slots.inject('settings.section.icon', () =>
    ctx.slots.register(
      {
        name: 'settings.section.icon',
        id: 'dsh-nexus',
      },
      ({ size }: { size: number; active: boolean }) =>
        React.createElement(Icon, { name: 'Terminal', size: size || 16 }),
    ),
  );

  const liveToolStore = new AgyLiveToolStore();
  const AcpToolView = createAcpToolView(liveToolStore, isZh);

  ctx.slots.inject('tool.call.toolview', () => {
    const disposers = ACP_TOOL_NAMES.map((toolName) =>
      ctx.slots.register(
        {
          name: 'tool.call.toolview',
          key: toolName,
        },
        AcpToolView,
      ),
    );
    return () => {
      for (const dispose of disposers) {
        dispose();
      }
    };
  });

  const mountPermissionBridge = (
    uiSession: UiSessionServiceLike,
    registerEffect?: ClientSlotContextLike['effect'],
  ) => {
    const publishPermission = uiSession.registerPendingInteraction<PendingAgyPermission>(() => 1);
    const eventsClient = new AgyEventsClient({
      publishPermission,
      liveToolStore,
    });
    eventsClient.start();

    const disposeComposer = ctx.slots.inject('conversation.composer', () =>
      ctx.slots.register(
        {
          name: 'conversation.composer',
          priority: 2,
          select: ({ pendingInteraction }: { pendingInteraction?: unknown }) =>
            pendingInteraction instanceof PendingAgyPermission ? pendingInteraction : null,
        },
        (props: { matched: PendingAgyPermission }) =>
          React.createElement(AgyPermissionPanel, { matched: props.matched, isZh }),
      ),
    );

    const cleanup = () => {
      disposeComposer();
      eventsClient.dispose();
    };
    if (typeof registerEffect === 'function') {
      registerEffect(() => cleanup, 'dsh-nexus: agy permission bridge');
    } else if (typeof ctx.effect === 'function') {
      ctx.effect(() => cleanup, 'dsh-nexus: agy permission bridge');
    }
  };

  if (typeof ctx.inject === 'function') {
    ctx.inject(['uiSession'], (uiCtx) => {
      if (uiCtx.uiSession?.registerPendingInteraction) {
        mountPermissionBridge(uiCtx.uiSession, uiCtx.effect?.bind(uiCtx));
      }
    });
  } else {
    const uiSession = ctx.get?.('uiSession') as UiSessionServiceLike | undefined;
    if (uiSession?.registerPendingInteraction) {
      mountPermissionBridge(uiSession);
    }
  }
}
