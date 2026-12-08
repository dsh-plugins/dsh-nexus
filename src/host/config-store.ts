import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  DEFAULT_PROVIDERS_CONFIG,
  normalizeProvidersConfig,
  type NexusProvidersConfig,
} from '../shared/types.js';

const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

export function resolveDefaultConfigPath(): string {
  const dshHome = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh');
  return join(dshHome, 'dsh-nexus-providers.json');
}

export class ConfigStore {
  private writeLock: Promise<void> = Promise.resolve();

  constructor(
    readonly filePath: string = resolveDefaultConfigPath(),
    private readonly log: { warn(msg: string): void; error(msg: string, err?: unknown): void } = {
      warn: (msg) => console.warn(`[dsh-nexus][config] ${msg}`),
      error: (msg, err) => console.error(`[dsh-nexus][config] ${msg}`, err),
    },
  ) {}

  async load(): Promise<NexusProvidersConfig> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return structuredClone(DEFAULT_PROVIDERS_CONFIG);
      }
      this.log.warn(`读取配置失败 (${this.filePath})，使用默认配置: ${String(err)}`);
      return structuredClone(DEFAULT_PROVIDERS_CONFIG);
    }

    try {
      const parsed = JSON.parse(raw) as unknown;
      return normalizeProvidersConfig(parsed);
    } catch (err) {
      this.log.warn(`配置文件结构无效 (${this.filePath})，回退默认配置: ${String(err)}`);
      return structuredClone(DEFAULT_PROVIDERS_CONFIG);
    }
  }

  async save(config: NexusProvidersConfig): Promise<void> {
    const normalized = normalizeProvidersConfig(config);
    const run = this.writeLock.catch(() => undefined).then(async () => {
      await mkdir(dirname(this.filePath), { recursive: true });
      const tmpPath = `${this.filePath}.tmp-${process.pid}-${randomUUID()}`;
      const payload = `${JSON.stringify(normalized, null, 2)}\n`;
      const handle = await open(tmpPath, 'w', 0o600);
      try {
        await handle.writeFile(payload, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      try {
        await renameWithRetry(tmpPath, this.filePath);
      } catch (err) {
        await rm(tmpPath, { force: true }).catch(() => {});
        throw err;
      }
    });
    this.writeLock = run;
    await run;
  }
}

async function renameWithRetry(src: string, dest: string): Promise<void> {
  let attempt = 0;
  while (true) {
    try {
      await rename(src, dest);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (!code || !RETRYABLE_RENAME_CODES.has(code) || attempt >= 4) {
        throw err;
      }
      attempt += 1;
      await new Promise((resolve) => setTimeout(resolve, 25 * attempt));
    }
  }
}
