import { access, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AttachmentStoreLike, LlmRuntimeLike } from '../providers/dsh-llm-types.js';
import { AgyAcpRuntime, type AgyHostContextLike } from '../providers/agy-acp-session.js';
import { AgyPermissionBroker } from '../providers/agy-permission-broker.js';
import { CliProviderRegistry } from '../providers/cli-llm-adapter.js';
import { ConfigStore } from './config-store.js';
import { registerNexusHttpApi, type WebServerLike } from './http-api.js';

export interface HostCordisContextLike extends AgyHostContextLike {
  llm: LlmRuntimeLike;
  get?<T = unknown>(name: string): T | undefined;
  logger?: {
    info?(msg: string): void;
    warn(msg: string): void;
    error(msg: string, err?: unknown): void;
  };
  inject?(
    deps: readonly string[],
    callback: (ctx: {
      webServer?: WebServerLike;
      effect: HostCordisContextLike['effect'];
    }) => void,
  ): () => void;
}

const LEGACY_NEXUS_PRESET_IDS = ['nexus-dsh', 'nexus-codex', 'nexus-agy', 'nexus-claude'] as const;
const LEGACY_MANAGED_MARKER = '.dsh-nexus-managed';

async function cleanupLegacyManagedPresets(): Promise<void> {
  const dshHome = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh');
  const presetsRoot = join(dshHome, '.agent-presets');
  for (const id of LEGACY_NEXUS_PRESET_IDS) {
    const dir = join(presetsRoot, id);
    try {
      await access(join(dir, LEGACY_MANAGED_MARKER));
      await rm(dir, { recursive: true, force: true });
    } catch {
      // absent or inaccessible — ignore silently
    }
  }
}

export async function startNexusHost(ctx: HostCordisContextLike): Promise<CliProviderRegistry> {
  const log = {
    info: (msg: string) => ctx.logger?.info?.(msg),
    warn: (msg: string) => (ctx.logger ? ctx.logger.warn(msg) : console.warn(`[dsh-nexus] ${msg}`)),
    error: (msg: string, err?: unknown) =>
      ctx.logger ? ctx.logger.error(msg, err) : console.error(`[dsh-nexus] ${msg}`, err),
  };

  void cleanupLegacyManagedPresets().catch(() => {});

  const configStore = new ConfigStore(undefined, log);
  const agyBroker = new AgyPermissionBroker();
  let agyRuntime: AgyAcpRuntime | undefined;

  const registry = new CliProviderRegistry({
    llm: ctx.llm,
    configStore,
    getAttachments: () => ctx.get?.<AttachmentStoreLike>('attachments'),
    onConfigUpdated: (nextConfig, prevConfig) => {
      const prevAgy = prevConfig.providers.agy;
      const nextAgy = nextConfig.providers.agy;
      if (
        prevAgy.enabled !== nextAgy.enabled
        || prevAgy.binPath.trim() !== nextAgy.binPath.trim()
        || prevAgy.envJson.trim() !== nextAgy.envJson.trim()
      ) {
        agyRuntime?.invalidateConfig();
      }
    },
    log,
  });

  agyRuntime = new AgyAcpRuntime({
    ctx,
    registry,
    broker: agyBroker,
    log,
  });
  agyRuntime.install();

  ctx.effect(() => () => {
    void agyRuntime?.dispose().catch((err) => {
      log.warn(`清理 Antigravity ACP 运行时失败: ${String(err)}`);
    });
    agyBroker.dispose();
    registry.dispose();
  }, 'dsh-nexus: dispose CLI LlmAdapter and Antigravity ACP runtime');

  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (webCtx) => {
      if (!webCtx.webServer) {
        return;
      }
      webCtx.effect(
        () => registerNexusHttpApi(webCtx.webServer!, registry, agyBroker),
        'dsh-nexus: register webServer API',
      );
    });
  }

  await registry.initialize();
  return registry;
}
