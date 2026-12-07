import { randomUUID } from 'node:crypto';
import { isAbsolute, relative, resolve, win32, posix } from 'node:path';
import type { FileLease } from '../protocol/types.js';

export interface NormalizedWorkspacePath {
  normalizedPath: string;
  matchKey: string;
  isDirectory: boolean;
}

export class LeaseConflictError extends Error {
  readonly code = 'LEASE_CONFLICT';
  constructor(
    public readonly conflictLease: FileLease,
    message: string,
  ) {
    super(message);
    this.name = 'LeaseConflictError';
  }
}

/**
 * 将工作区路径规范化为相对 `cwd` 的 POSIX 风格路径，并拒绝越出工作区根目录的访问。
 */
export function normalizeWorkspacePath(
  cwd: string,
  rawPath: string,
  platform: NodeJS.Platform = process.platform,
): NormalizedWorkspacePath {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new Error('锁路径不能为空。');
  }
  const useWin = platform === 'win32';
  const pathImpl = useWin ? win32 : posix;
  const resolvedRoot = pathImpl.resolve(cwd);
  const candidate = (useWin ? win32.isAbsolute(trimmed) : isAbsolute(trimmed))
    ? pathImpl.resolve(trimmed)
    : pathImpl.resolve(resolvedRoot, trimmed);
  const rel = useWin ? win32.relative(resolvedRoot, candidate) : relative(resolvedRoot, candidate);

  if (rel === '..' || rel.startsWith(`..${pathImpl.sep}`) || pathImpl.isAbsolute(rel)) {
    throw new Error(`拒绝越出工作区根目录的路径：${rawPath}`);
  }

  let posixRel = rel.replaceAll('\\', '/').replace(/^\.\/+/, '');
  if (!posixRel || posixRel === '.') {
    posixRel = './';
  }
  const explicitlyDir = trimmed.endsWith('/') || trimmed.endsWith('\\') || posixRel === './';
  const isDirectory = explicitlyDir || posixRel === './';
  const normalizedPath = isDirectory && !posixRel.endsWith('/') ? `${posixRel}/` : posixRel;
  const matchKey = useWin ? normalizedPath.toLowerCase() : normalizedPath;

  return { normalizedPath, matchKey, isDirectory };
}

/**
 * 判定两条规范路径是否发生写锁冲突（精确相等或任一方为另一方的目录前缀）。
 */
export function pathsConflict(
  a: { matchKey: string; isDirectory: boolean },
  b: { matchKey: string; isDirectory: boolean },
): boolean {
  if (a.matchKey === b.matchKey) return true;
  if (a.matchKey === './' || b.matchKey === './') return true;
  const aPrefix = a.isDirectory ? a.matchKey : `${a.matchKey}/`;
  const bPrefix = b.isDirectory ? b.matchKey : `${b.matchKey}/`;
  return b.matchKey.startsWith(aPrefix) || a.matchKey.startsWith(bPrefix);
}

/**
 * 纯内存共享目录路径前缀租约锁管理器。
 * DSH 进程重启后所有活进程自然终结，纯内存存储可从根源杜绝僵尸锁残留。
 */
export class FileLeaseManager {
  private readonly byNexus = new Map<string, Map<string, FileLease>>();

  constructor(
    private readonly now: () => number = () => Date.now(),
    private readonly platform: NodeJS.Platform = process.platform,
  ) {}

  acquire(params: {
    nexusId: string;
    cwd: string;
    peerId: string;
    alias: string;
    path: string;
    ttlSec?: number;
    reason?: string;
  }): FileLease {
    this.pruneExpired(params.nexusId);
    const norm = normalizeWorkspacePath(params.cwd, params.path, this.platform);
    const ttlMs = Math.max(10, Math.min(3600, params.ttlSec ?? 600)) * 1000;
    const nowMs = this.now();
    const map = this.ensureNexusMap(params.nexusId);

    for (const existing of map.values()) {
      if (existing.ownerPeerId === params.peerId && existing.matchKey === norm.matchKey) {
        const renewed: FileLease = {
          ...existing,
          reason: params.reason ?? existing.reason,
          expiresAt: nowMs + ttlMs,
        };
        map.set(norm.matchKey, renewed);
        return renewed;
      }
      if (
        existing.ownerPeerId !== params.peerId
        && pathsConflict(
          { matchKey: norm.matchKey, isDirectory: norm.isDirectory },
          { matchKey: existing.matchKey, isDirectory: existing.isDirectory },
        )
      ) {
        throw new LeaseConflictError(
          existing,
          `路径 "${norm.normalizedPath}" 与节点 "${existing.ownerAlias}" 持有的写锁 "${existing.normalizedPath}" 冲突（过期时间 ${new Date(existing.expiresAt).toISOString()}）。`,
        );
      }
    }

    const lease: FileLease = {
      id: `lease-${randomUUID().slice(0, 8)}`,
      nexusId: params.nexusId,
      ownerPeerId: params.peerId,
      ownerAlias: params.alias,
      normalizedPath: norm.normalizedPath,
      matchKey: norm.matchKey,
      isDirectory: norm.isDirectory,
      ...(params.reason ? { reason: params.reason } : {}),
      acquiredAt: nowMs,
      expiresAt: nowMs + ttlMs,
    };
    map.set(norm.matchKey, lease);
    return lease;
  }

  renew(nexusId: string, cwd: string, peerId: string, rawPath: string, ttlSec = 600): FileLease {
    this.pruneExpired(nexusId);
    const norm = normalizeWorkspacePath(cwd, rawPath, this.platform);
    const map = this.byNexus.get(nexusId);
    const existing = map?.get(norm.matchKey);
    if (!existing || existing.ownerPeerId !== peerId) {
      throw new Error(`节点未持有路径 "${norm.normalizedPath}" 的活跃写锁。`);
    }
    const updated: FileLease = {
      ...existing,
      expiresAt: this.now() + Math.max(10, Math.min(3600, ttlSec)) * 1000,
    };
    map!.set(norm.matchKey, updated);
    return updated;
  }

  renewAllForPeer(nexusId: string, peerId: string, ttlSec = 600): number {
    this.pruneExpired(nexusId);
    const map = this.byNexus.get(nexusId);
    if (!map) return 0;
    let count = 0;
    const expiresAt = this.now() + Math.max(10, Math.min(3600, ttlSec)) * 1000;
    for (const [key, lease] of map) {
      if (lease.ownerPeerId === peerId) {
        map.set(key, { ...lease, expiresAt });
        count += 1;
      }
    }
    return count;
  }

  release(nexusId: string, cwd: string, peerId: string, rawPath: string): boolean {
    this.pruneExpired(nexusId);
    const norm = normalizeWorkspacePath(cwd, rawPath, this.platform);
    const map = this.byNexus.get(nexusId);
    const existing = map?.get(norm.matchKey);
    if (!existing || existing.ownerPeerId !== peerId) {
      return false;
    }
    return map!.delete(norm.matchKey);
  }

  forceRelease(nexusId: string, leaseId: string): boolean {
    this.pruneExpired(nexusId);
    const map = this.byNexus.get(nexusId);
    if (!map) return false;
    for (const [key, lease] of map) {
      if (lease.id === leaseId) {
        return map.delete(key);
      }
    }
    return false;
  }

  releaseAllForPeer(nexusId: string, peerId: string): number {
    const map = this.byNexus.get(nexusId);
    if (!map) return 0;
    let count = 0;
    for (const [key, lease] of map) {
      if (lease.ownerPeerId === peerId) {
        map.delete(key);
        count += 1;
      }
    }
    return count;
  }

  /**
   * 校验某节点是否有权写入指定路径：
   * - 若路径落入其他节点的活跃写锁范围，立即拒绝；
   * - 若 `requireOwnLease` 为 true，则自身也必须显式持有覆盖该路径的写锁。
   */
  checkWriteAccess(
    nexusId: string,
    cwd: string,
    peerId: string,
    rawPath: string,
    requireOwnLease = true,
  ): { allowed: true } | { allowed: false; reason: string; conflict?: FileLease } {
    this.pruneExpired(nexusId);
    let norm: NormalizedWorkspacePath;
    try {
      norm = normalizeWorkspacePath(cwd, rawPath, this.platform);
    } catch (error) {
      return { allowed: false, reason: error instanceof Error ? error.message : String(error) };
    }

    const map = this.byNexus.get(nexusId);
    let ownMatch = false;
    if (map) {
      for (const lease of map.values()) {
        if (lease.ownerPeerId === peerId) {
          if (
            lease.matchKey === norm.matchKey
            || lease.matchKey === './'
            || (lease.isDirectory && norm.matchKey.startsWith(lease.matchKey))
          ) {
            ownMatch = true;
          }
          continue;
        }
        if (
          pathsConflict(
            { matchKey: norm.matchKey, isDirectory: norm.isDirectory },
            { matchKey: lease.matchKey, isDirectory: lease.isDirectory },
          )
        ) {
          return {
            allowed: false,
            conflict: lease,
            reason: `路径 "${norm.normalizedPath}" 正被平级节点 "${lease.ownerAlias}" 锁定修改（锁路径：${lease.normalizedPath}）。`,
          };
        }
      }
    }

    if (requireOwnLease && !ownMatch) {
      return {
        allowed: false,
        reason: `修改 "${norm.normalizedPath}" 前请先调用 nexus_board(action="acquire_lock", path="${norm.normalizedPath}") 申请写锁。`,
      };
    }

    return { allowed: true };
  }

  listLeases(nexusId?: string): FileLease[] {
    const result: FileLease[] = [];
    if (nexusId) {
      this.pruneExpired(nexusId);
      const map = this.byNexus.get(nexusId);
      if (map) result.push(...map.values());
      return result;
    }
    for (const id of this.byNexus.keys()) {
      this.pruneExpired(id);
      const map = this.byNexus.get(id);
      if (map) result.push(...map.values());
    }
    return result;
  }

  private ensureNexusMap(nexusId: string): Map<string, FileLease> {
    let map = this.byNexus.get(nexusId);
    if (!map) {
      map = new Map();
      this.byNexus.set(nexusId, map);
    }
    return map;
  }

  private pruneExpired(nexusId: string): void {
    const map = this.byNexus.get(nexusId);
    if (!map) return;
    const nowMs = this.now();
    for (const [key, lease] of map) {
      if (lease.expiresAt <= nowMs) {
        map.delete(key);
      }
    }
  }
}

export function resolveSafeCwd(cwd: string): string {
  return resolve(cwd);
}
