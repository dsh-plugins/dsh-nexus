import { access, copyFile, mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { HostAPI } from '@dsh-plugin/dsh-loader';
import type { DshAgentPresetsServiceLike } from './dsh-types.js';

const PRESET_IDS = ['nexus-dsh', 'nexus-codex', 'nexus-agy', 'nexus-claude'] as const;
const MANAGED_MARKER = '.dsh-nexus-managed';

/**
 * 兼容双代 DSH 预设机制：
 * - 若宿主 `agentPresets` 存在 `register()`（DSH 0.2.2+），走运行时编程注册；
 * - 否则（DSH 0.1.x 目录扫描模式），把包内随附的 `presets/nexus-*` 同步安装到 `$DSH_HOME/.agent-presets/`
 *   并附上受管标记文件；卸载时仅删除带受管标记的目录，绝不覆盖用户自定义预设。
 */
export async function registerNexusPresets(
  loader: HostAPI,
  dshHome: string,
  log: { warn(msg: string): void; error(msg: string, err?: unknown): void },
): Promise<() => Promise<void>> {
  const presets = loader.services.get('agentPresets') as DshAgentPresetsServiceLike | undefined;

  if (presets && typeof presets.register === 'function') {
    const disposers: Array<() => Promise<void>> = [];
    const definitions = [
      {
        id: 'nexus-dsh',
        name: 'Nexus · DeepSeek 原生',
        description: '完整 DSH 编码工具集，禁用原生 subagent/workflow/ralph，统一接入 nexus_* 协同总线。',
        order: 50,
        plugins: [
          {
            id: 'persona',
            name: '@deepseek-ai/dsh-persona',
            config: {
              text: 'You are a peer agent in a dsh-nexus mesh powered by {{model}} in {{cwd}}. Built-in subagent/workflow/ralph tools are disabled. Use nexus_* tools for peer collaboration and acquire a file lease via nexus_board(acquire_lock) before modifying any file.',
            },
          },
          { id: 'agent-instructions', name: '@deepseek-ai/dsh-agent-instructions', config: { maxBytes: 65536 } },
          { id: 'tool-bash', name: '@deepseek-ai/dsh-tool-bash', disabled: process.platform === 'win32' },
          { id: 'tool-pwsh', name: '@deepseek-ai/dsh-tool-pwsh', disabled: process.platform !== 'win32' },
          { id: 'tool-fs', name: '@deepseek-ai/dsh-tool-fs' },
          { id: 'tool-fs-search', name: '@deepseek-ai/dsh-tool-fs-search', config: { sampleOverCapGlobResults: false } },
          { id: 'tool-jobs', name: '@deepseek-ai/dsh-tool-jobs' },
          { id: 'skill-filesystem', name: '@deepseek-ai/dsh-skill-filesystem' },
          { id: 'tool-skill', name: '@deepseek-ai/dsh-tool-skill' },
          { id: 'tool-goal', name: '@deepseek-ai/dsh-tool-goal' },
          { id: 'tool-ask-user', name: '@deepseek-ai/dsh-tool-ask-user' },
          { id: 'tool-todo', name: '@deepseek-ai/dsh-tool-todo', config: { allowParallelInProgress: true } },
          { id: 'tool-web', name: '@deepseek-ai/dsh-tool-web', config: { fetch: false, searchTimeoutMs: 60000 } },
        ],
      },
      {
        id: 'nexus-codex',
        name: 'Nexus · Codex 原生',
        description: '通过 codex app-server --stdio 驱动 OpenAI Codex，禁用原生 spawn_agent，接入 dsh-nexus 总线。',
        order: 51,
        plugins: [
          {
            id: 'persona',
            name: '@deepseek-ai/dsh-persona',
            config: { text: 'External Codex peer agent managed by @dsh-plugin/dsh-nexus in {{cwd}}.' },
          },
        ],
      },
      {
        id: 'nexus-agy',
        name: 'Nexus · Antigravity 原生',
        description: '通过 agy acp 驱动 Google Antigravity，Hook + ACP 双层拦截原生 subagent，接入 dsh-nexus 总线。',
        order: 52,
        plugins: [
          {
            id: 'persona',
            name: '@deepseek-ai/dsh-persona',
            config: { text: 'External Antigravity peer agent managed by @dsh-plugin/dsh-nexus in {{cwd}}.' },
          },
        ],
      },
      {
        id: 'nexus-claude',
        name: 'Nexus · Claude Code 原生',
        description: '通过 Claude Agent SDK 驱动 Claude Code，disallowedTools + canUseTool 双层拦截原生子代理。',
        order: 53,
        plugins: [
          {
            id: 'persona',
            name: '@deepseek-ai/dsh-persona',
            config: { text: 'External Claude Code peer agent managed by @dsh-plugin/dsh-nexus in {{cwd}}.' },
          },
        ],
      },
    ];

    const existing = new Set((await presets.list()).map((r) => r.id));
    for (const def of definitions) {
      if (existing.has(def.id)) continue;
      const dispose = await presets.register(def);
      disposers.push(dispose);
    }

    return async () => {
      for (const dispose of disposers) {
        await dispose().catch((err) => log.warn(`注销 Nexus 预设失败: ${String(err)}`));
      }
    };
  }

  // 目录扫描模式：同步包内 presets/nexus-* 至 $DSH_HOME/.agent-presets/
  const packageRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
  const sourcePresetsRoot = join(packageRoot, 'presets');
  const userPresetsRoot = join(dshHome, '.agent-presets');
  await mkdir(userPresetsRoot, { recursive: true });

  const installedDirs: string[] = [];
  for (const id of PRESET_IDS) {
    const srcDir = join(sourcePresetsRoot, id);
    const dstDir = join(userPresetsRoot, id);
    const markerPath = join(dstDir, MANAGED_MARKER);

    const exists = await pathExists(dstDir);
    const isManaged = await pathExists(markerPath);
    if (exists && !isManaged) {
      // 用户手工创建过同名预设，不越权覆盖。
      continue;
    }

    await mkdir(dstDir, { recursive: true });
    await copyFile(join(srcDir, 'agent.cordis.yml'), join(dstDir, 'agent.cordis.yml'));
    await copyFile(join(srcDir, 'preset.yml'), join(dstDir, 'preset.yml'));
    await writeFile(markerPath, 'managed by @dsh-plugin/dsh-nexus\n', 'utf8');
    installedDirs.push(dstDir);
  }

  return async () => {
    for (const dir of installedDirs) {
      if (await pathExists(join(dir, MANAGED_MARKER))) {
        await rm(dir, { recursive: true, force: true }).catch((err) => {
          log.warn(`清理受管预设目录 ${dir} 失败: ${String(err)}`);
        });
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
