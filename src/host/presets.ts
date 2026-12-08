import { access, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { HostAPI } from '@dsh-plugin/dsh-loader';
import type { DshAgentPresetsServiceLike, HostCordisContext } from './dsh-types.js';

const LEGACY_NEXUS_PRESET_IDS = ['nexus-dsh', 'nexus-codex', 'nexus-agy', 'nexus-claude'] as const;
const LEGACY_NEXUS_PRESET_SET = new Set<string>(LEGACY_NEXUS_PRESET_IDS);
const MANAGED_MARKER = '.dsh-nexus-managed';

function isPresetNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return /Unknown agent preset|agent-preset\/not-found/i.test(String(err));
  }
  const rec = err as { code?: unknown; cause?: unknown };
  if (rec.code === 'agent-preset/not-found') return true;
  if (rec.cause && typeof rec.cause === 'object' && (rec.cause as { code?: unknown }).code === 'agent-preset/not-found') {
    return true;
  }
  return /Unknown agent preset|agent-preset\/not-found/i.test(String(err));
}

/**
 * 清理旧版受管 `nexus-*` 预设目录并安装兼容回退补丁，不再向 DSH 顶部「模式选择」下拉菜单注入任何条目：
 * - DSH 顶部「模式选择」控制原生 `ReactLoopAgent` 的工具组合/执行模式（如标准模式、PTC 模式）；
 * - 外部 Agent Harness（Codex / Claude Code / Antigravity）在「Nexus 协同」工作区中创建与切换，避免与原生模式混淆或冲突；
 * - 若本地历史会话记录了旧版 `nexus-dsh` / `nexus-codex` / `nexus-agy` / `nexus-claude` preset，
 *   对 `agentPresets.resolve` 与 `mount` 提供兼容回退，在未找到旧 preset 时自动回落至 DSH 当前默认模式。
 */
export async function registerNexusPresets(
  loader: HostAPI,
  dshHome: string,
  log: { warn(msg: string): void; error(msg: string, err?: unknown): void },
  ownerCtx?: HostCordisContext,
): Promise<() => Promise<void>> {
  const userPresetsRoot = join(dshHome, '.agent-presets');
  for (const id of LEGACY_NEXUS_PRESET_IDS) {
    const dir = join(userPresetsRoot, id);
    if (await pathExists(join(dir, MANAGED_MARKER))) {
      await rm(dir, { recursive: true, force: true }).catch((err) => {
        log.warn(`清理旧版受管预设目录 ${dir} 失败: ${String(err)}`);
      });
    }
  }

  const disposers: Array<() => void> = [];
  const presets = loader.services.get('agentPresets') as DshAgentPresetsServiceLike | undefined;
  if (presets && typeof loader.patch?.method === 'function') {
    const rawPresets = (
      (presets as unknown as Record<symbol, unknown>)[Symbol.for('cordis.original')] ?? presets
    ) as DshAgentPresetsServiceLike;

    if (typeof rawPresets.resolve === 'function') {
      const resolveHandle = loader.patch.method(
        rawPresets as unknown as {
          resolve: (id?: string) => Promise<{ id: string; name?: string; broken?: string }>;
        },
        'resolve',
        (original) => {
          return async function (this: unknown, id?: string) {
            if (typeof id === 'string' && LEGACY_NEXUS_PRESET_SET.has(id)) {
              try {
                return await original.call(this, id);
              } catch (err) {
                if (!isPresetNotFoundError(err)) throw err;
                return await original.call(this, undefined);
              }
            }
            return original.call(this, id);
          };
        },
        {
          id: '@dsh-plugin/dsh-nexus:legacy-preset-resolve',
          ...(ownerCtx ? { owner: ownerCtx } : {}),
        },
      );
      disposers.push(() => resolveHandle.dispose());
    }

    if (typeof rawPresets.mount === 'function') {
      const mountHandle = loader.patch.method(
        rawPresets as unknown as {
          mount: (agentCtx: HostCordisContext, id?: string) => Promise<unknown>;
        },
        'mount',
        (original) => {
          return async function (this: unknown, agentCtx: HostCordisContext, id?: string) {
            if (typeof id === 'string' && LEGACY_NEXUS_PRESET_SET.has(id)) {
              try {
                return await original.call(this, agentCtx, id);
              } catch (err) {
                if (!isPresetNotFoundError(err)) throw err;
                return await original.call(this, agentCtx, undefined);
              }
            }
            return original.call(this, agentCtx, id);
          };
        },
        {
          id: '@dsh-plugin/dsh-nexus:legacy-preset-mount',
          ...(ownerCtx ? { owner: ownerCtx } : {}),
        },
      );
      disposers.push(() => mountHandle.dispose());
    }
  }

  return async () => {
    for (const dispose of [...disposers].reverse()) {
      try {
        dispose();
      } catch (err) {
        log.warn(`卸载旧版 Nexus 预设兼容补丁失败: ${String(err)}`);
      }
    }
  };
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}
