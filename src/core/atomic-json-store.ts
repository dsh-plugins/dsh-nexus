import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, open } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { NexusRecord, ProcessLedgerRecord } from '../protocol/types.js';

const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

/**
 * 零数据库依赖的轻量原子写 JSON 存储：
 * - 同路径串行写锁（Per-File Mutex），杜绝并发交错覆盖；
 * - 写入同目录临时文件 -> fsync -> 原子 rename，防止崩溃产生半截 JSON。
 */
export class AtomicJsonStore {
  private readonly fileLocks = new Map<string, Promise<void>>();

  constructor(
    private readonly baseDir: string,
    private readonly logError: (context: string, error: unknown) => void = (ctx, err) => {
      console.error(`[dsh-nexus][store] ${ctx}:`, err);
    },
  ) {}

  get nexusesDir(): string {
    return join(this.baseDir, 'nexuses');
  }

  get processesPath(): string {
    return join(this.baseDir, 'processes.json');
  }

  nexusPath(nexusId: string): string {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(nexusId)) {
      throw new Error(`非法的 nexusId：${nexusId}`);
    }
    return join(this.nexusesDir, `${nexusId}.json`);
  }

  async ensureDirs(): Promise<void> {
    await mkdir(this.nexusesDir, { recursive: true });
  }

  async writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
    const previous = this.fileLocks.get(filePath) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(async () => {
      await mkdir(dirname(filePath), { recursive: true });
      const tmpPath = `${filePath}.tmp-${process.pid}-${randomUUID()}`;
      const payload = `${JSON.stringify(data, null, 2)}\n`;
      const handle = await open(tmpPath, 'w', 0o600);
      try {
        await handle.writeFile(payload, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      try {
        await renameWithRetry(tmpPath, filePath);
      } catch (error) {
        await rm(tmpPath, { force: true }).catch((cleanupErr) => {
          this.logError(`清理临时文件 ${tmpPath} 失败`, cleanupErr);
        });
        throw error;
      }
    });
    this.fileLocks.set(filePath, next);
    try {
      await next;
    } finally {
      if (this.fileLocks.get(filePath) === next) {
        this.fileLocks.delete(filePath);
      }
    }
  }

  async readJsonOrUndefined<T>(filePath: string): Promise<T | undefined> {
    let raw: string;
    try {
      raw = await readFile(filePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return undefined;
      }
      throw error;
    }
    try {
      return JSON.parse(raw) as T;
    } catch (error) {
      this.logError(`解析 JSON 文件失败 (${filePath})`, error);
      throw new Error(`JSON 文件已损坏：${filePath}`, { cause: error });
    }
  }

  async loadAllNexuses(): Promise<NexusRecord[]> {
    await this.ensureDirs();
    const entries = await readdir(this.nexusesDir, { withFileTypes: true });
    const records: NexusRecord[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const fullPath = join(this.nexusesDir, entry.name);
      try {
        const parsed = await this.readJsonOrUndefined<NexusRecord>(fullPath);
        if (!parsed) continue;
        if (parsed.version !== 1 || typeof parsed.id !== 'string' || !Array.isArray(parsed.peers)) {
          this.logError(`跳过版本或结构不合法的 Nexus 文件 ${fullPath}`, new Error('Invalid NexusRecord schema'));
          continue;
        }
        records.push(parsed);
      } catch (error) {
        this.logError(`加载 Nexus 文件 ${fullPath} 失败`, error);
      }
    }
    records.sort((a, b) => b.updatedAt - a.updatedAt);
    return records;
  }

  async saveNexus(record: NexusRecord): Promise<void> {
    await this.writeJsonAtomic(this.nexusPath(record.id), record);
  }

  async loadProcessLedger(): Promise<ProcessLedgerRecord> {
    await this.ensureDirs();
    const existing = await this.readJsonOrUndefined<ProcessLedgerRecord>(this.processesPath);
    if (!existing) {
      return { version: 1, processes: [] };
    }
    if (existing.version !== 1 || !Array.isArray(existing.processes)) {
      throw new Error(`processes.json 结构不合法：${this.processesPath}`);
    }
    return existing;
  }

  async saveProcessLedger(ledger: ProcessLedgerRecord): Promise<void> {
    await this.writeJsonAtomic(this.processesPath, ledger);
  }
}

async function renameWithRetry(src: string, dest: string): Promise<void> {
  let attempt = 0;
  while (true) {
    try {
      await rename(src, dest);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!code || !RETRYABLE_RENAME_CODES.has(code) || attempt >= 4) {
        throw error;
      }
      attempt += 1;
      await new Promise((resolve) => setTimeout(resolve, 25 * attempt));
    }
  }
}
