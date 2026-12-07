import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  FileLeaseManager,
  LeaseConflictError,
  normalizeWorkspacePath,
  pathsConflict,
} from '../src/core/file-lease-manager.js';

describe('路径前缀写租约锁算法', () => {
  it('拒绝越出工作区根目录的逃逸路径，并在 Windows 平台统一小写匹配', () => {
    assert.throws(
      () => normalizeWorkspacePath('C:\\repo', '..\\secret.txt', 'win32'),
      /越出工作区/,
    );
    const norm = normalizeWorkspacePath('C:\\repo', 'Src\\Api\\User.ts', 'win32');
    assert.equal(norm.normalizedPath, 'Src/Api/User.ts');
    assert.equal(norm.matchKey, 'src/api/user.ts');
    assert.equal(norm.isDirectory, false);
  });

  it('精确路径冲突与目录前缀包含冲突均被拦截', () => {
    assert.equal(
      pathsConflict(
        { matchKey: 'src/server/', isDirectory: true },
        { matchKey: 'src/server/auth.ts', isDirectory: false },
      ),
      true,
    );
    assert.equal(
      pathsConflict(
        { matchKey: 'src/server/auth.ts', isDirectory: false },
        { matchKey: 'src/server/auth-test.ts', isDirectory: false },
      ),
      false,
    );
  });

  it('支持同节点续租、TTL 过期自动回收与跨节点抢锁冲突报错', () => {
    let clock = 1_000_000;
    const manager = new FileLeaseManager(() => clock, 'linux');

    const lease1 = manager.acquire({
      nexusId: 'n1',
      cwd: '/repo',
      peerId: 'p1',
      alias: 'be',
      path: 'src/api/',
      ttlSec: 60,
    });
    assert.equal(lease1.normalizedPath, 'src/api/');

    assert.throws(
      () =>
        manager.acquire({
          nexusId: 'n1',
          cwd: '/repo',
          peerId: 'p2',
          alias: 'fe',
          path: 'src/api/routes.ts',
        }),
      LeaseConflictError,
    );

    const checkDenied = manager.checkWriteAccess('n1', '/repo', 'p2', 'src/api/routes.ts', true);
    assert.equal(checkDenied.allowed, false);

    // 推进时钟超出 60 秒 TTL 后应自动失效释放。
    clock += 61_000;
    const lease2 = manager.acquire({
      nexusId: 'n1',
      cwd: '/repo',
      peerId: 'p2',
      alias: 'fe',
      path: 'src/api/routes.ts',
      ttlSec: 60,
    });
    assert.equal(lease2.ownerPeerId, 'p2');
    assert.equal(manager.checkWriteAccess('n1', '/repo', 'p2', 'src/api/routes.ts', true).allowed, true);
  });
});
