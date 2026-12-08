import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { statSync } from 'node:fs';
import { win32 } from 'node:path';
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

function defaultExistsFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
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

function resolveWindowsCommand(
  cleanedCommand: string,
  env: NodeJS.ProcessEnv,
  existsFile: (filePath: string) => boolean,
): string | undefined {
  const pathExtRaw = getEnvCaseInsensitive(env, 'PATHEXT') || DEFAULT_PATHEXT;
  const parsedExts = pathExtRaw
    .split(';')
    .map((entry) => entry.trim())
    .filter(Boolean);
  const exts = parsedExts.length > 0 ? parsedExts : ['.COM', '.EXE', '.BAT', '.CMD'];
  const hasExplicitExt = /\.[a-z0-9]+$/i.test(cleanedCommand);

  if (/[\\/]/.test(cleanedCommand)) {
    const normalized = win32.normalize(cleanedCommand);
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
  const dirs = pathVar
    .split(';')
    .map((entry) => entry.trim().replace(/^"+|"+$/g, ''))
    .filter(Boolean);

  for (const dir of dirs) {
    if (hasExplicitExt) {
      const candidate = win32.join(dir, cleanedCommand);
      if (existsFile(candidate)) {
        return candidate;
      }
    } else {
      for (const ext of exts) {
        const candidate = win32.join(dir, `${cleanedCommand}${ext}`);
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
 * - 非 Windows 原样透传命令与参数；
 * - Windows 解析 PATH + PATHEXT 并区分原生可执行文件、Node 脚本 (.mjs/.cjs/.js) 与批处理 (.cmd/.bat)：
 *   - 找不到可执行文件时不经 cmd.exe，确保立即触发标准 ENOENT；
 *   - `.cmd/.bat` 采用 BatBadBut（CVE-2024-24576）安全的双引号 + `%%cd:~,%` 转义，
 *     配合 `windowsVerbatimArguments: true` 经 `ComSpec /d /e:on /v:off /s /c` 执行，完整保留 JSON 参数与引号。
 */
export function planCliInvocation(
  rawCommand: string,
  rawArgs: readonly string[],
  options: PlanCliOptions = {},
): CliSpawnPlan {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') {
    return {
      command: rawCommand,
      args: [...rawArgs],
      displayPath: rawCommand,
    };
  }

  const env = options.env ?? process.env;
  const existsFile = options.existsFile ?? defaultExistsFile;
  const cleaned = rawCommand.replace(/"/g, '').trim();
  const resolved = resolveWindowsCommand(cleaned, env, existsFile);

  if (!resolved) {
    const fallback = /[\\/]/.test(cleaned) ? win32.normalize(cleaned) : cleaned;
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
