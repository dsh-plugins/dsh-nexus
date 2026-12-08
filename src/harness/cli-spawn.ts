import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { accessSync, constants as fsConstants, lstatSync, statSync } from 'node:fs';
import { posix, win32 } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface CliSpawnPlan {
  command: string;
  args: string[];
  displayPath: string;
  windowsVerbatimArguments?: boolean;
}

export interface PlanCliOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  execPath?: string;
  existsFile?: (filePath: string) => boolean;
}

const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD';
const NODE_SCRIPT_EXT_RE = /\.(?:mjs|cjs|js)$/i;
const WINDOWS_BATCH_EXT_RE = /\.(?:cmd|bat)$/i;
const TRAILING_DOTS_SPACES_RE = /[.\s]+$/;
const LINE_BREAK_RE = /[\r\n]/;

function getEnvCaseInsensitive(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const upper = key.toUpperCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === upper && typeof v === 'string') {
      return v;
    }
  }
  return undefined;
}

function expandWindowsEnvVars(value: string, env: NodeJS.ProcessEnv): string {
  return value.replace(/%([^%]+)%/g, (match, varName: string) => {
    const resolved = getEnvCaseInsensitive(env, varName);
    return resolved !== undefined ? resolved : match;
  });
}

function expandPosixHome(value: string, env: NodeJS.ProcessEnv): string {
  const home = env.HOME?.trim();
  if (!home) return value;
  if (value === '~') return home;
  if (value.startsWith('~/')) return posix.join(home, value.slice(2));
  return value;
}

function canExecutePosix(filePath: string): boolean {
  try {
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function defaultExistsFile(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    const st = statSync(filePath);
    if (platform === 'win32') {
      return st.isFile();
    }
    return st.isFile() && ((st.mode & 0o111) !== 0 || canExecutePosix(filePath));
  } catch {
    if (platform === 'win32') {
      try {
        return !lstatSync(filePath).isDirectory();
      } catch {
        return false;
      }
    }
    return false;
  }
}

function assertNoLineBreaks(value: string): void {
  if (LINE_BREAK_RE.test(value)) {
    throw new TypeError('The command and its arguments cannot contain line breaks when executed through cmd.exe');
  }
}

function escapePercent(value: string): string {
  return value.replace(/%/g, '%%cd:~,%');
}

function escapeBatchCommand(command: string): string {
  assertNoLineBreaks(command);
  return `"${escapePercent(command)}"`;
}

function quoteWindowsBatchArg(arg: string): string {
  let quoted = '"';
  let backslashes = 0;

  for (const ch of arg) {
    if (ch === '\\') {
      backslashes += 1;
      continue;
    }
    if (ch === '"') {
      quoted += '\\'.repeat(backslashes * 2) + '""';
    } else {
      quoted += '\\'.repeat(backslashes) + ch;
    }
    backslashes = 0;
  }

  return `${quoted}${'\\'.repeat(backslashes * 2)}"`;
}

function escapeBatchArgument(raw: string): string {
  const arg = `${raw}`;
  assertNoLineBreaks(arg);
  return escapePercent(quoteWindowsBatchArg(arg));
}

function getWindowsFallbackDirs(bareCommand: string, env: NodeJS.ProcessEnv): string[] {
  const base = bareCommand.replace(/\.[a-z0-9]+$/i, '').toLowerCase();
  const localAppData = getEnvCaseInsensitive(env, 'LOCALAPPDATA');
  const appData = getEnvCaseInsensitive(env, 'APPDATA');
  const homeDrive = getEnvCaseInsensitive(env, 'HOMEDRIVE');
  const homePath = getEnvCaseInsensitive(env, 'HOMEPATH');
  const userProfile =
    getEnvCaseInsensitive(env, 'USERPROFILE') ||
    (homeDrive && homePath ? `${homeDrive}${homePath}` : undefined);
  const programFiles = getEnvCaseInsensitive(env, 'ProgramFiles');

  const raw: Array<string | undefined> = [];
  if (base === 'agy') {
    if (localAppData) {
      raw.push(
        win32.join(localAppData, 'agy', 'bin'),
        win32.join(localAppData, 'Antigravity'),
        win32.join(localAppData, 'Antigravity', 'bin'),
        win32.join(localAppData, 'Programs', 'Antigravity'),
        win32.join(localAppData, 'Programs', 'Antigravity', 'bin'),
      );
    }
    if (userProfile) {
      raw.push(
        win32.join(userProfile, '.gemini', 'bin'),
        win32.join(userProfile, '.local', 'bin'),
      );
    }
    if (programFiles) raw.push(win32.join(programFiles, 'agy'));
    if (appData) raw.push(win32.join(appData, 'npm'));
  } else if (base === 'claude') {
    if (userProfile) raw.push(win32.join(userProfile, '.local', 'bin'));
    if (localAppData) raw.push(win32.join(localAppData, 'Programs', 'claude'));
    if (appData) raw.push(win32.join(appData, 'npm'));
  } else if (base === 'codex') {
    if (appData) raw.push(win32.join(appData, 'npm'));
    if (userProfile) raw.push(win32.join(userProfile, '.local', 'bin'));
  }

  // Common Windows CLI shim dirs
  if (localAppData) raw.push(win32.join(localAppData, 'pnpm'));
  if (userProfile) raw.push(win32.join(userProfile, 'scoop', 'shims'));
  if (localAppData) raw.push(win32.join(localAppData, 'Microsoft', 'WinGet', 'Links'));
  if (userProfile) raw.push(win32.join(userProfile, '.cargo', 'bin'));

  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    const trimmed = entry?.trim();
    if (!trimmed) continue;
    const key = win32.normalize(trimmed).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

function getPosixFallbackDirs(bareCommand: string, env: NodeJS.ProcessEnv): string[] {
  const base = bareCommand.toLowerCase();
  const home = env.HOME?.trim();
  const dirs: string[] = [];
  if (base === 'agy') {
    if (home) {
      dirs.push(
        posix.join(home, '.local', 'bin'),
        posix.join(home, '.gemini', 'bin'),
        posix.join(home, '.antigravity', 'bin'),
      );
    }
    dirs.push('/opt/homebrew/bin', '/usr/local/bin');
  } else if (base === 'claude') {
    if (home) {
      dirs.push(posix.join(home, '.local', 'bin'), posix.join(home, '.claude', 'local'));
    }
    dirs.push('/opt/homebrew/bin', '/usr/local/bin');
  } else if (base === 'codex') {
    if (home) {
      dirs.push(posix.join(home, '.local', 'bin'), posix.join(home, '.npm-global', 'bin'));
    }
    dirs.push('/opt/homebrew/bin', '/usr/local/bin');
  }
  return [...new Set(dirs)];
}

function resolveWindowsCommand(
  expandedCommand: string,
  env: NodeJS.ProcessEnv,
  existsFile: (filePath: string) => boolean,
): string | undefined {
  const pathExtRaw = getEnvCaseInsensitive(env, 'PATHEXT') || DEFAULT_PATHEXT;
  const parsedExts = pathExtRaw
    .split(';')
    .map((entry) => entry.trim())
    .filter(Boolean);
  const exts = parsedExts.length > 0 ? parsedExts : ['.COM', '.EXE', '.BAT', '.CMD'];
  const hasExplicitExt = /\.[a-z0-9]+$/i.test(expandedCommand);

  if (/[\\/]/.test(expandedCommand)) {
    const normalized = win32.normalize(expandedCommand);
    if (existsFile(normalized)) {
      return normalized;
    }
    if (!hasExplicitExt) {
      for (const ext of exts) {
        const candidate = `${normalized}${ext}`;
        if (existsFile(candidate)) {
          return candidate;
        }
      }
    }
    return undefined;
  }

  const pathVar = getEnvCaseInsensitive(env, 'PATH') || '';
  const pathDirs = pathVar
    .split(';')
    .map((entry) => expandWindowsEnvVars(entry.trim().replace(/^"+|"+$/g, ''), env).trim())
    .filter(Boolean);

  const seenDirs = new Set(pathDirs.map((dir) => win32.normalize(dir).toLowerCase()));
  const dirs = [...pathDirs];
  for (const fallbackDir of getWindowsFallbackDirs(expandedCommand, env)) {
    const key = win32.normalize(fallbackDir).toLowerCase();
    if (!seenDirs.has(key)) {
      seenDirs.add(key);
      dirs.push(fallbackDir);
    }
  }

  for (const dir of dirs) {
    if (hasExplicitExt) {
      const candidate = win32.join(dir, expandedCommand);
      if (existsFile(candidate)) {
        return candidate;
      }
    } else {
      for (const ext of exts) {
        const candidate = win32.join(dir, `${expandedCommand}${ext}`);
        if (existsFile(candidate)) {
          return candidate;
        }
      }
    }
  }

  return undefined;
}

/**
 * 跨平台外部 CLI 启动规划：
 * - 非 Windows 展开 `~/`；裸命令先查 `PATH`，未命中再兜底检查常见用户安装目录；
 * - Windows 先展开 `%VAR%`（兼容注册表 `REG_SZ` 字面量 PATH 与自定义 CLI 安装器），再按 `PATH` + 常见本地 CLI 安装目录 + `PATHEXT` 解析；
 *   - 找不到可执行文件时不经 cmd.exe，确保立即触发标准 ENOENT；
 *   - `.mjs/.cjs/.js` 直接由 Node 拉起；
 *   - `.cmd/.bat` 采用 BatBadBut（CVE-2024-24576）安全的双引号 + `%%cd:~,%` 转义，
 *     配合 `windowsVerbatimArguments: true` 经 `ComSpec /d /e:on /v:off /s /c` 执行，完整保留 JSON 参数与引号。
 */
export function planCliInvocation(
  rawCommand: string,
  rawArgs: readonly string[],
  options: PlanCliOptions = {},
): CliSpawnPlan {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const existsFile = options.existsFile ?? ((filePath: string) => defaultExistsFile(filePath, platform));

  if (platform !== 'win32') {
    const expanded = expandPosixHome(rawCommand.trim(), env);
    if (!expanded.includes('/')) {
      const pathDirs = (env.PATH || '')
        .split(':')
        .map((entry) => expandPosixHome(entry.trim(), env))
        .filter(Boolean);
      const inPath = pathDirs.some((dir) => existsFile(posix.join(dir, expanded)));
      if (!inPath) {
        for (const fallbackDir of getPosixFallbackDirs(expanded, env)) {
          const candidate = posix.join(fallbackDir, expanded);
          if (existsFile(candidate)) {
            return {
              command: candidate,
              args: [...rawArgs],
              displayPath: candidate,
            };
          }
        }
      }
    }
    return {
      command: expanded,
      args: [...rawArgs],
      displayPath: expanded,
    };
  }

  const cleaned = rawCommand.replace(/"/g, '').trim();
  const expandedCommand = expandWindowsEnvVars(cleaned, env);
  const resolved = resolveWindowsCommand(expandedCommand, env, existsFile);

  if (!resolved) {
    const fallback = /[\\/]/.test(expandedCommand) ? win32.normalize(expandedCommand) : expandedCommand;
    return {
      command: fallback,
      args: [...rawArgs],
      displayPath: fallback,
    };
  }

  const trimmedExtTarget = resolved.replace(TRAILING_DOTS_SPACES_RE, '');
  if (NODE_SCRIPT_EXT_RE.test(trimmedExtTarget)) {
    return {
      command: options.execPath ?? process.execPath,
      args: [resolved, ...rawArgs],
      displayPath: resolved,
    };
  }

  if (WINDOWS_BATCH_EXT_RE.test(trimmedExtTarget)) {
    const escapedCommand = escapeBatchCommand(resolved);
    const escapedArgs = rawArgs.map((arg) => escapeBatchArgument(arg));
    const shellCommand = [escapedCommand, ...escapedArgs].join(' ');
    const comspec = getEnvCaseInsensitive(env, 'ComSpec') || 'cmd.exe';
    return {
      command: comspec,
      args: ['/d', '/e:on', '/v:off', '/s', '/c', `"${shellCommand}"`],
      displayPath: resolved,
      windowsVerbatimArguments: true,
    };
  }

  return {
    command: resolved,
    args: [...rawArgs],
    displayPath: resolved,
  };
}

export async function execCliFile(
  command: string,
  args: readonly string[],
  options: { env?: NodeJS.ProcessEnv; timeout?: number } = {},
): Promise<{ stdout: string; stderr: string; displayPath: string }> {
  const plan = planCliInvocation(command, args, { env: options.env });
  const { stdout, stderr } = await execFileAsync(plan.command, plan.args, {
    env: options.env ?? process.env,
    timeout: options.timeout,
    windowsVerbatimArguments: plan.windowsVerbatimArguments,
    windowsHide: true,
  });
  return {
    stdout: typeof stdout === 'string' ? stdout : String(stdout),
    stderr: typeof stderr === 'string' ? stderr : String(stderr),
    displayPath: plan.displayPath,
  };
}

export function spawnCli(
  command: string,
  args: readonly string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): { child: ChildProcess; displayPath: string } {
  const plan = planCliInvocation(command, args, { env: options.env });
  const child = spawn(plan.command, plan.args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsVerbatimArguments: plan.windowsVerbatimArguments,
    windowsHide: true,
  });
  return {
    child,
    displayPath: plan.displayPath,
  };
}
