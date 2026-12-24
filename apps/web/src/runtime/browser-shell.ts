/**
 * Minimal in-browser shell fallback used when the host/desktop terminal API is
 * not reachable (for example a guest opened an invite link after the host went
 * offline). File operations modify the shared CRDT workspace, so changes made
 * here sync back to every peer once connectivity returns.
 */

import type { WorkspaceFile } from './pyodide-runner';

export interface BrowserShellContext {
  files: WorkspaceFile[];
  cwd: string;
  writeFile: (path: string, content: string, append: boolean) => Promise<void> | void;
  deleteFile: (path: string) => Promise<void> | void;
  renameFile?: (oldPath: string, newPath: string) => Promise<void> | void;
}

export interface BrowserShellResult {
  handled: boolean;
  output: string;
  newCwd?: string;
  exitCode?: number;
}

function tokenize(command: string): string[] {
  const tokens: string[] = [];
  const regex = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(command)) !== null) {
    tokens.push(match[1] ?? match[2] ?? match[3] ?? '');
  }
  return tokens;
}

function normalizePath(raw: string): string {
  const parts: string[] = [];
  for (const segment of raw.replace(/\\/g, '/').split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      parts.pop();
      continue;
    }
    parts.push(segment);
  }
  return parts.join('/');
}

function resolvePath(cwd: string, raw: string): string {
  const cleaned = raw.replace(/\\/g, '/');
  if (cleaned.startsWith('/')) {
    const rel = cleaned.replace(/^\/+/, '');
    return normalizePath(rel.startsWith('workspace/') ? rel.slice('workspace/'.length) : rel);
  }
  return normalizePath(cwd && cwd !== '.' ? `${cwd}/${cleaned}` : cleaned);
}

function childrenOf(files: WorkspaceFile[], dir: string): { files: string[]; dirs: string[] } {
  const prefix = dir ? `${dir}/` : '';
  const fileNames = new Set<string>();
  const dirNames = new Set<string>();
  for (const file of files) {
    const path = normalizePath(file.path);
    if (!path.startsWith(prefix)) continue;
    const rest = path.slice(prefix.length);
    if (!rest) continue;
    const slash = rest.indexOf('/');
    if (slash >= 0) dirNames.add(rest.slice(0, slash));
    else fileNames.add(rest);
  }
  return {
    files: Array.from(fileNames).sort((a, b) => a.localeCompare(b)),
    dirs: Array.from(dirNames).sort((a, b) => a.localeCompare(b)),
  };
}

function directoryExists(files: WorkspaceFile[], dir: string): boolean {
  if (!dir) return true;
  const prefix = `${dir}/`;
  return files.some((file) => normalizePath(file.path).startsWith(prefix));
}

function displayCwd(cwd: string): string {
  return cwd ? `/workspace/${cwd}` : '/workspace';
}

function stringifyValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

async function runJavaScript(code: string): Promise<{ output: string; failed: boolean }> {
  const logs: string[] = [];
  const fmt = (prefix: string, args: unknown[]): void => {
    logs.push(prefix + args.map(stringifyValue).join(' '));
  };
  const sandboxConsole = {
    log: (...args: unknown[]) => fmt('', args),
    info: (...args: unknown[]) => fmt('', args),
    warn: (...args: unknown[]) => fmt('[warn] ', args),
    error: (...args: unknown[]) => fmt('[error] ', args),
    table: (...args: unknown[]) => fmt('', args),
  };
  try {
    // AsyncFunction allows top-level await in snippets/files.
    const AsyncFunction = Object.getPrototypeOf(async function () {
      return undefined;
    }).constructor as new (...args: string[]) => (...args: unknown[]) => Promise<unknown>;
    const fn = new AsyncFunction('console', 'setTimeout', 'clearTimeout', code);
    const result = await fn(
      sandboxConsole,
      (handler: (...args: unknown[]) => void, ms?: number) => setTimeout(handler, ms),
      (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    );
    if (result !== undefined) logs.push(stringifyValue(result));
    return { output: logs.join('\n') || '(executed with no console output)', failed: false };
  } catch (err) {
    return {
      output: `JavaScript error: ${err instanceof Error ? err.message : String(err)}`,
      failed: true,
    };
  }
}

export async function runBrowserShellCommand(
  command: string,
  ctx: BrowserShellContext,
): Promise<BrowserShellResult> {
  const trimmed = command.trim();
  if (!trimmed) return { handled: true, output: '' };
  const tokens = tokenize(trimmed);
  const cmd = (tokens[0] ?? '').toLowerCase();
  const args = tokens.slice(1);

  switch (cmd) {
    case 'pwd':
      return { handled: true, output: displayCwd(ctx.cwd) };

    case 'ls':
    case 'dir': {
      const targetArg = args.find((arg) => !arg.startsWith('-'));
      const dir = targetArg ? resolvePath(ctx.cwd, targetArg) : ctx.cwd;
      if (!directoryExists(ctx.files, dir)) {
        return { handled: true, output: `ls: cannot access '${targetArg}': No such directory`, exitCode: 1 };
      }
      const { files, dirs } = childrenOf(ctx.files, dir);
      const entries = [...dirs.map((name) => `${name}/`), ...files];
      return { handled: true, output: entries.length > 0 ? entries.join('\n') : '(empty directory)' };
    }

    case 'cd': {
      const targetArg = args[0] ?? '';
      if (!targetArg || targetArg === '~' || targetArg === '/' || targetArg === '/workspace') {
        return { handled: true, output: '', newCwd: '' };
      }
      const next = resolvePath(ctx.cwd, targetArg);
      if (!directoryExists(ctx.files, next)) {
        return { handled: true, output: `cd: no such directory: ${targetArg}`, exitCode: 1 };
      }
      return { handled: true, output: '', newCwd: next };
    }

    case 'cat':
    case 'type': {
      if (!args[0]) return { handled: true, output: 'Usage: cat <file>', exitCode: 1 };
      const path = resolvePath(ctx.cwd, args[0]);
      const file = ctx.files.find((entry) => normalizePath(entry.path) === path);
      if (!file) return { handled: true, output: `cat: ${args[0]}: No such file`, exitCode: 1 };
      return { handled: true, output: file.content };
    }

    case 'echo': {
      const redirectIndex = args.findIndex((arg) => arg === '>' || arg === '>>');
      if (redirectIndex >= 0) {
        const append = args[redirectIndex] === '>>';
        const target = args[redirectIndex + 1];
        if (!target) return { handled: true, output: 'echo: missing redirect target', exitCode: 1 };
        const text = `${args.slice(0, redirectIndex).join(' ')}\n`;
        const path = resolvePath(ctx.cwd, target);
        await ctx.writeFile(path, text, append);
        return { handled: true, output: '' };
      }
      return { handled: true, output: args.join(' ') };
    }

    case 'touch': {
      if (!args[0]) return { handled: true, output: 'Usage: touch <file>', exitCode: 1 };
      for (const arg of args) {
        const path = resolvePath(ctx.cwd, arg);
        const file = ctx.files.find((entry) => normalizePath(entry.path) === path);
        if (!file) await ctx.writeFile(path, '', false);
      }
      return { handled: true, output: '' };
    }

    case 'rm':
    case 'del': {
      const targets = args.filter((arg) => !arg.startsWith('-'));
      if (targets.length === 0) return { handled: true, output: `Usage: ${cmd} <file>`, exitCode: 1 };
      let failed = false;
      for (const target of targets) {
        const path = resolvePath(ctx.cwd, target);
        const file = ctx.files.find((entry) => normalizePath(entry.path) === path);
        if (!file) {
          failed = true;
        } else {
          await ctx.deleteFile(path);
        }
      }
      return {
        handled: true,
        output: failed ? `${cmd}: some path(s) not found` : '',
        exitCode: failed ? 1 : 0,
      };
    }

    case 'mv':
    case 'move':
    case 'rename': {
      if (args.length < 2) return { handled: true, output: `Usage: ${cmd} <old> <new>`, exitCode: 1 };
      const oldPath = resolvePath(ctx.cwd, args[0]!);
      const newPath = resolvePath(ctx.cwd, args[1]!);
      const file = ctx.files.find((entry) => normalizePath(entry.path) === oldPath);
      if (!file) return { handled: true, output: `${cmd}: ${args[0]}: No such file`, exitCode: 1 };
      if (ctx.renameFile) {
        await ctx.renameFile(oldPath, newPath);
      } else {
        await ctx.writeFile(newPath, file.content, false);
        await ctx.deleteFile(oldPath);
      }
      return { handled: true, output: '' };
    }

    case 'mkdir': {
      const dirs = args.filter((arg) => !arg.startsWith('-'));
      if (dirs.length === 0) return { handled: true, output: 'Usage: mkdir <dir>', exitCode: 1 };
      // Workspace model derives folders from file paths; virtual mkdir is a no-op.
      return { handled: true, output: '' };
    }

    case 'cp':
    case 'copy': {
      if (args.length < 2) return { handled: true, output: `Usage: ${cmd} <src> <dst>`, exitCode: 1 };
      const src = resolvePath(ctx.cwd, args[0]!);
      const dst = resolvePath(ctx.cwd, args[1]!);
      const file = ctx.files.find((entry) => normalizePath(entry.path) === src);
      if (!file) return { handled: true, output: `${cmd}: ${args[0]}: No such file`, exitCode: 1 };
      await ctx.writeFile(dst, file.content, false);
      return { handled: true, output: '' };
    }

    case 'node':
    case 'nodejs':
    case 'deno':
    case 'bun': {
      if (args.length === 0) {
        return {
          handled: true,
          output: 'Browser JS sandbox: use `node -e "console.log(1)"`, `node file.js`, or the Run button.',
        };
      }
      if (args[0] === '-v' || args[0] === '--version') {
        return { handled: true, output: 'Node.js-compatible browser JS sandbox (v20.0.0-browser)' };
      }
      let code = '';
      if (args[0] === '-e' || args[0] === '--eval') {
        code = args[1] ?? '';
      } else {
        const path = resolvePath(ctx.cwd, args[0]!);
        const file = ctx.files.find((entry) => normalizePath(entry.path) === path);
        if (!file) return { handled: true, output: `node: Cannot find module '${args[0]}'`, exitCode: 1 };
        code = file.content;
      }
      const result = await runJavaScript(code);
      return { handled: true, output: result.output, exitCode: result.failed ? 1 : 0 };
    }

    case 'whoami':
      return { handled: true, output: 'guest (browser)' };

    case 'uname':
      return { handled: true, output: 'ColabOffline-Browser' };

    case 'clear':
    case 'cls':
      return { handled: true, output: '' };

    default:
      return { handled: false, output: '' };
  }
}
