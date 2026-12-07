import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ProcessLedgerEntry, ProcessLedgerRecord } from '../protocol/types.js';
import type { AtomicJsonStore } from './atomic-json-store.js';

const execFileAsync = promisify(execFile);

/**
 * 托管外部子进程账本（Managed Process Ledger）：
 * - spawn() 返回句柄后第一时间同步登记进内存并持久化到 `processes.json`；
 * - 正常退出清理记录；
 * - 插件启动时执行 `reconcile()`：对账残留 PID，仅当 PID 仍存活且进程命令行/特征匹配时
 *   才执行整树强制清理（防止 OS PID 复用误杀宿主机无关进程）。
 */
export class ProcessLedger {
  private entries = new Map<number, ProcessLedgerEntry>();
  private persistChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly store: AtomicJsonStore,
    private readonly log: {
      info(msg: string): void;
      warn(msg: string): void;
      error(msg: string, err?: unknown): void;
    } = {
      info: (msg) => console.info(`[dsh-nexus][ledger] ${msg}`),
      warn: (msg) => console.warn(`[dsh-nexus][ledger] ${msg}`),
      error: (msg, err) => console.error(`[dsh-nexus][ledger] ${msg}`, err),
    },
  ) {}

  async recordSpawn(entry: ProcessLedgerEntry): Promise<void> {
    this.entries.set(entry.pid, entry);
    await this.flushToDisk();
  }

  async removePid(pid: number): Promise<void> {
    if (!this.entries.delete(pid)) return;
    await this.flushToDisk();
  }

  listActive(): ProcessLedgerEntry[] {
    return [...this.entries.values()];
  }

  /** 启动对账：清理上一次 DSH 异常崩溃遗留的孤儿外部子进程。 */
  async reconcile(): Promise<{ killed: number; pruned: number }> {
    let disk: ProcessLedgerRecord;
    try {
      disk = await this.store.loadProcessLedger();
    } catch (error) {
      this.log.error('读取进程账本失败，跳过对账并等待后续覆写', error);
      return { killed: 0, pruned: 0 };
    }

    let killed = 0;
    let pruned = 0;

    for (const entry of disk.processes) {
      if (!Number.isInteger(entry.pid) || entry.pid <= 0) {
        pruned += 1;
        continue;
      }
      if (!isPidAlive(entry.pid)) {
        pruned += 1;
        continue;
      }

      const matched = await verifyProcessIdentity(entry);
      if (!matched) {
        this.log.warn(
          `PID ${entry.pid} 进程特征与账本记录 (${entry.harness}: ${entry.command}) 不匹配，判定为 OS PID 复用，仅清理账本条目`,
        );
        pruned += 1;
        continue;
      }

      this.log.warn(`检测到遗留孤儿进程 PID=${entry.pid} (${entry.harness}, peer=${entry.peerId})，正在执行进程树清理`);
      await terminateProcessTree(entry.pid, this.log);
      killed += 1;
    }

    if (disk.processes.length > 0) {
      await this.flushToDisk();
    }
    return { killed, pruned };
  }

  async terminateAll(): Promise<void> {
    const active = [...this.entries.values()];
    for (const entry of active) {
      await terminateProcessTree(entry.pid, this.log);
      this.entries.delete(entry.pid);
    }
    await this.flushToDisk();
  }

  private flushToDisk(): Promise<void> {
    const snapshot: ProcessLedgerRecord = {
      version: 1,
      processes: [...this.entries.values()],
    };
    const next = this.persistChain
      .catch(() => undefined)
      .then(() => this.store.saveProcessLedger(snapshot));
    this.persistChain = next;
    return next;
  }
}

export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function verifyProcessIdentity(entry: ProcessLedgerEntry): Promise<boolean> {
  const token = entry.harness === 'codex'
    ? 'codex'
    : entry.harness === 'agy-acp'
      ? 'agy'
      : 'claude';
  try {
    if (process.platform === 'win32') {
      const script = `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${entry.pid}" -ErrorAction SilentlyContinue; if ($p) { "$($p.CommandLine)" }`;
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', script],
        { timeout: 4000 },
      );
      const cmdLine = stdout.trim().toLowerCase();
      return cmdLine.length > 0 && (cmdLine.includes(token) || cmdLine.includes('app-server') || cmdLine.includes('acp'));
    }
    const { stdout } = await execFileAsync('ps', ['-p', String(entry.pid), '-o', 'args='], { timeout: 3000 });
    const cmdLine = stdout.trim().toLowerCase();
    return cmdLine.length > 0 && (cmdLine.includes(token) || cmdLine.includes('app-server') || cmdLine.includes('acp'));
  } catch (error) {
    console.warn(`[dsh-nexus][ledger] 校验进程 PID=${entry.pid} 特征失败: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

export async function terminateProcessTree(
  pid: number,
  log?: { warn(msg: string): void; error(msg: string, err?: unknown): void },
): Promise<void> {
  if (!isPidAlive(pid)) return;
  try {
    if (process.platform === 'win32') {
      await execFileAsync('taskkill', ['/PID', String(pid), '/T', '/F'], { timeout: 5000 });
    } else {
      try {
        process.kill(-pid, 'SIGTERM');
      } catch {
        process.kill(pid, 'SIGTERM');
      }
      await new Promise((resolve) => setTimeout(resolve, 400));
      if (isPidAlive(pid)) {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          process.kill(pid, 'SIGKILL');
        }
      }
    }
  } catch (error) {
    if (isPidAlive(pid)) {
      log?.error(`终止进程树 PID=${pid} 失败`, error);
    }
  }
}
