import * as React from 'react';
import { Icon } from '@dsh-plugin/dsh-ui-components';
import { PACKAGE_NAME } from '../shared/types.js';
import { ProvidersSettingsPage } from './ProvidersSettingsPage.js';

export const name = PACKAGE_NAME;
export const inject = ['slots'] as const;

interface ClientSlotContextLike {
  slots: {
    inject(slotName: string, callback: () => () => void): () => void;
    register(options: Record<string, unknown>, component: unknown): () => void;
  };
  get?(serviceName: string): unknown;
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
  ctx.slots.inject('settings.section', () =>
    ctx.slots.register(
      {
        name: 'settings.section',
        id: 'dsh-nexus',
        order: 25,
        label: () => (isChineseLocale(ctx) ? 'CLI 模型源' : 'CLI Providers'),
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
}
