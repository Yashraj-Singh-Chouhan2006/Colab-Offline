/**
 * In-browser Python runtime using Pyodide (CPython compiled to WebAssembly).
 *
 * Used as a fallback when the local desktop/Fastify runner is not reachable
 * (for example a guest who opened an invite link in a browser). The first run
 * downloads Pyodide from jsDelivr (buffered by the browser HTTP cache); runs
 * afterwards work without re-downloading.
 */

const PYODIDE_VERSION = '0.27.7';
const PYODIDE_BASE = `https://cdn.jsdelivr.net/pyodide/v${PYODIDE_VERSION}/full/`;
const PYODIDE_SCRIPT = `${PYODIDE_BASE}pyodide.js`;

export interface WorkspaceFile {
  path: string;
  content: string;
}

export interface PythonRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

interface PyodideFs {
  mkdirTree(path: string): void;
  writeFile(path: string, data: string, options?: { encoding?: string }): void;
  readFile?(path: string): Uint8Array;
  analyzePath?(path: string): { exists: boolean };
}

interface PyodideInstance {
  FS: PyodideFs;
  globals: {
    set(name: string, value: unknown): void;
    delete(name: string): void;
    get(name: string): unknown;
  };
  toPy(value: unknown): unknown;
  runPythonAsync(code: string): Promise<unknown>;
  loadPackagesFromImports?(code: string): Promise<void>;
  setStdout(options: { batched?: (text: string) => void }): void;
  setStderr(options: { batched?: (text: string) => void }): void;
  setStdin?(options: { stdin?: () => string }): void;
  version?: string;
}

type LoadPyodide = (options: { indexURL: string }) => Promise<PyodideInstance>;

let pyodidePromise: Promise<PyodideInstance> | null = null;
let loadedPyodide: PyodideInstance | null = null;
let runChain: Promise<unknown> = Promise.resolve();

export function isPyodideLoaded(): boolean {
  return loadedPyodide !== null;
}

function loadScript(src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>(`script[data-pyodide="true"]`);
    if (existing) {
      if ((window as unknown as { loadPyodide?: LoadPyodide }).loadPyodide) {
        resolve();
        return;
      }
      existing.addEventListener('load', () => resolve(), { once: true });
      existing.addEventListener('error', () => reject(new Error('Failed to load Pyodide.')), {
        once: true,
      });
      return;
    }
    const script = document.createElement('script');
    script.src = src;
    script.async = true;
    script.dataset.pyodide = 'true';
    script.onload = () => resolve();
    script.onerror = () => reject(new Error('Failed to load Pyodide script from jsDelivr.'));
    document.head.appendChild(script);
  });
}

async function ensurePyodide(): Promise<PyodideInstance> {
  if (pyodidePromise) return pyodidePromise;
  pyodidePromise = (async () => {
    try {
      const win = window as unknown as { loadPyodide?: LoadPyodide };
      if (!win.loadPyodide) {
        await loadScript(PYODIDE_SCRIPT);
      }
      const loader = win.loadPyodide;
      if (!loader) throw new Error('Pyodide loader did not initialize.');
      const py = await loader({ indexURL: PYODIDE_BASE });
      try {
        py.setStdin?.({ stdin: () => '' });
      } catch {
        // stdin shim is optional.
      }
      loadedPyodide = py;
      return py;
    } catch (err) {
      pyodidePromise = null;
      throw new Error(
        `Could not load Python in the browser (Pyodide): ${
          err instanceof Error ? err.message : String(err)
        }. Connect to the internet once, or use the desktop backend.`,
      );
    }
  })();
  return pyodidePromise;
}

function normalizeVirtualPath(raw: string): string {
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

function joinVirtual(base: string, rel: string): string {
  const cleaned = rel.replace(/\\/g, '/').replace(/^\/+/, '');
  if (base === '' || base === '.') return normalizeVirtualPath(cleaned);
  return normalizeVirtualPath(`${base}/${cleaned}`);
}

function dirnameVirtual(path: string): string {
  const idx = path.lastIndexOf('/');
  return idx < 0 ? '' : path.slice(0, idx);
}

const WORKSPACE_ROOT = '/workspace';

function workspacePath(relative: string): string {
  const normalized = normalizeVirtualPath(relative);
  return normalized ? `${WORKSPACE_ROOT}/${normalized}` : WORKSPACE_ROOT;
}

function syncWorkspaceFiles(py: PyodideInstance, files: WorkspaceFile[]): void {
  py.FS.mkdirTree(WORKSPACE_ROOT);
  for (const file of files) {
    const relative = normalizeVirtualPath(file.path);
    if (!relative) continue;
    const target = workspacePath(relative);
    const dir = dirnameVirtual(target);
    py.FS.mkdirTree(dir || WORKSPACE_ROOT);
    try {
      py.FS.writeFile(target, file.content ?? '', { encoding: 'utf8' });
    } catch {
      // Ignore individual unwritable files.
    }
  }
}

function formatPythonError(err: unknown): string {
  if (err && typeof err === 'object') {
    const maybe = err as { message?: string; type?: string; stack?: string };
    if (typeof maybe.message === 'string' && maybe.message.trim()) {
      return maybe.message.trim() + '\n';
    }
    if (typeof maybe.stack === 'string' && maybe.stack.trim()) {
      return maybe.stack.trim() + '\n';
    }
  }
  return `${String(err)}\n`;
}

export interface RunPythonOptions {
  files: WorkspaceFile[];
  /** Inline Python code (`python -c`). */
  code?: string;
  /** Workspace-relative script path. */
  scriptPath?: string;
  args?: string[];
  /** Working directory relative to the workspace root. */
  cwd?: string;
}

async function runWithPyodide(options: RunPythonOptions): Promise<PythonRunResult> {
  const py = await ensurePyodide();
  let stdout = '';
  let stderr = '';
  py.setStdout({ batched: (text) => { stdout += `${text}\n`; } });
  py.setStderr({ batched: (text) => { stderr += `${text}\n`; } });
  syncWorkspaceFiles(py, options.files);

  const cwdRelative = normalizeVirtualPath(options.cwd ?? '.');
  const cwdVirtual = workspacePath(cwdRelative);
  py.FS.mkdirTree(cwdVirtual);
  let exitCode = 0;

  try {
    if (options.code !== undefined) {
      try {
        await py.loadPackagesFromImports?.(options.code);
      } catch {
        // Packages that aren't in the Pyodide distribution are reported by the import itself.
      }
      py.globals.set('__om_code', options.code);
      py.globals.set('__om_cwd', cwdVirtual);
      py.globals.set('__om_args', py.toPy(options.args ?? []));
      await py.runPythonAsync(
        [
          'import sys, os',
          'os.chdir(__om_cwd)',
          'sys.path.insert(0, __om_cwd)',
          "sys.argv = ['-c'] + list(__om_args)",
          "g = {'__name__': '__main__'}",
          "exec(compile(__om_code, '<string>', 'exec'), g)",
        ].join('\n'),
      );
    } else if (options.scriptPath) {
      const relativeScript = joinVirtual(cwdRelative, options.scriptPath);
      const virtualScript = workspacePath(relativeScript);
      const scriptDir = workspacePath(dirnameVirtual(relativeScript));
      const source = options.files.find((f) => normalizeVirtualPath(f.path) === relativeScript)?.content;
      if (source) {
        try {
          await py.loadPackagesFromImports?.(source);
        } catch {
          // Missing packages surface naturally on import.
        }
      }
      py.FS.mkdirTree(scriptDir);
      // Verify the script exists in the virtual FS.
      if (py.FS.analyzePath && !py.FS.analyzePath(virtualScript).exists) {
        return {
          exitCode: 2,
          stdout: stdout.trimEnd(),
          stderr: `python: can't open file '${options.scriptPath}': [Errno 2] No such file or directory\n`,
        };
      }
      py.globals.set('__om_script', virtualScript);
      py.globals.set('__om_script_dir', scriptDir);
      py.globals.set('__om_cwd', cwdVirtual);
      py.globals.set('__om_args', py.toPy([relativeScript, ...(options.args ?? [])]));
      await py.runPythonAsync(
        [
          'import sys, os, runpy',
          'os.chdir(__om_cwd)',
          'if __om_script_dir not in sys.path: sys.path.insert(0, __om_script_dir)',
          'sys.argv = list(__om_args)',
          "runpy.run_path(__om_script, run_name='__main__')",
        ].join('\n'),
      );
    }
  } catch (err) {
    exitCode = 1;
    stderr += formatPythonError(err);
  } finally {
    for (const key of ['__om_code', '__om_script', '__om_script_dir', '__om_cwd', '__om_args']) {
      try {
        py.globals.delete(key);
      } catch {
        // Ignore cleanup failures.
      }
    }
  }
  return { exitCode, stdout: stdout.trimEnd(), stderr: stderr.trimEnd() };
}

/** Serializes runs so concurrent commands do not mix stdout/stderr. */
function enqueueRun(options: RunPythonOptions): Promise<PythonRunResult> {
  const next = runChain.then(
    () => runWithPyodide(options),
    () => runWithPyodide(options),
  );
  runChain = next.catch(() => undefined);
  return next;
}

/** Runs a Python workspace file in the browser via Pyodide. */
export function runPythonFileInBrowser(
  scriptPath: string,
  files: WorkspaceFile[],
  args: string[] = [],
  cwd = '.',
): Promise<PythonRunResult> {
  return enqueueRun({ files, scriptPath, args, cwd });
}

function tokenizeCommand(command: string): string[] {
  const tokens: string[] = [];
  const regex = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(command)) !== null) {
    tokens.push(match[1] ?? match[2] ?? match[3] ?? '');
  }
  return tokens;
}

function isPythonExecutable(token: string): boolean {
  const base = token.replace(/\\/g, '/').split('/').pop()?.toLowerCase() ?? '';
  return base === 'python' || base === 'python3' || base === 'py' || base === 'python.exe';
}

/**
 * Parses and runs a terminal `python ...` command in Pyodide.
 * Returns null when the command is not a Python command.
 */
export async function runPythonTerminalCommand(
  command: string,
  files: WorkspaceFile[],
  cwd = '.',
): Promise<PythonRunResult | null> {
  const tokens = tokenizeCommand(command.trim());
  if (tokens.length === 0) return null;
  // Skip common prefixes like `&`, `./`? Support plain python / python3 / py / python.exe.
  let first = tokens[0]!;
  if (first.startsWith('&')) {
    first = first.slice(1);
  }
  if (!isPythonExecutable(first)) return null;
  const args = tokens.slice(1);
  if (args.length === 0) {
    return {
      exitCode: 0,
      stdout: '',
      stderr:
        'Interactive Python REPL is not available in browser fallback.\n' +
        'Use the Run button on a .py file, or run `python main.py` / `python -c "print(1)"`.\n',
    };
  }
  const firstArg = args[0]!;
  if (firstArg === '--version' || firstArg === '-V') {
    return {
      exitCode: 0,
      stdout: `Python 3.12 (Pyodide ${PYODIDE_VERSION}, WebAssembly in browser)\n`,
      stderr: '',
    };
  }
  if (firstArg === '-c') {
    const code = args[1] ?? '';
    const result = await enqueueRun({ files, code, args: args.slice(2), cwd });
    return result;
  }
  if (firstArg === '-m') {
    return {
      exitCode: 1,
      stdout: '',
      stderr: `python -m ${args[1] ?? ''} is not supported in the browser Pyodide fallback.\nUse the desktop backend for module execution.\n`,
    };
  }
  if (firstArg.startsWith('-')) {
    return {
      exitCode: 1,
      stdout: '',
      stderr: `Unsupported Python option in browser fallback: ${firstArg}\n`,
    };
  }
  // Script execution relative to terminal cwd.
  return await enqueueRun({
    files,
    scriptPath: firstArg,
    args: args.slice(1),
    cwd,
  });
}
