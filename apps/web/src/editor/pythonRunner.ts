interface PyodideInstance {
  setStdout: (options: { batched: (msg: string) => void }) => void;
  setStderr: (options: { batched: (msg: string) => void }) => void;
  runPythonAsync: (code: string) => Promise<unknown>;
  loadPackage: (packages: string | string[]) => Promise<void>;
}

declare global {
  interface Window {
    loadPyodide?: (options?: { indexURL?: string }) => Promise<PyodideInstance>;
    __pyodideInstancePromise?: Promise<PyodideInstance>;
  }
}

const PYODIDE_CDN = 'https://cdn.jsdelivr.net/pyodide/v0.27.2/full/';

async function getPyodide(): Promise<PyodideInstance> {
  if (window.__pyodideInstancePromise) {
    return window.__pyodideInstancePromise;
  }

  window.__pyodideInstancePromise = (async () => {
    if (!window.loadPyodide) {
      await new Promise<void>((resolve, reject) => {
        const script = document.createElement('script');
        script.src = `${PYODIDE_CDN}pyodide.js`;
        script.async = true;
        script.onload = () => resolve();
        script.onerror = () => reject(new Error('Failed to load Pyodide runtime'));
        document.head.appendChild(script);
      });
    }
    if (!window.loadPyodide) {
      throw new Error('Pyodide loader unavailable');
    }
    return window.loadPyodide({ indexURL: PYODIDE_CDN });
  })();

  return window.__pyodideInstancePromise;
}

export async function runPythonInBrowser(code: string): Promise<{ ok: boolean; output: string }> {
  const lines: string[] = [];
  const pyodide = await getPyodide();
  pyodide.setStdout({ batched: (msg) => lines.push(msg) });
  pyodide.setStderr({ batched: (msg) => lines.push(`[stderr] ${msg}`) });

  try {
    const result = await pyodide.runPythonAsync(code);
    if (result !== undefined && result !== null && lines.length === 0) {
      lines.push(String(result));
    }
    return {
      ok: true,
      output: lines.join('\n') || '(completed with no output)',
    };
  } catch (err) {
    lines.push(err instanceof Error ? err.message : String(err));
    return {
      ok: false,
      output: lines.join('\n'),
    };
  }
}

export async function createPythonEnvironment(envName = '.venv'): Promise<{ ok: boolean; output: string }> {
  try {
    const pyodide = await getPyodide();
    await pyodide.loadPackage('micropip');
    const safeName = envName.replace(/[^a-zA-Z0-9._-]/g, '') || '.venv';
    await pyodide.runPythonAsync(`
import os, sys
env_dir = "/workspace/${safeName}"
os.makedirs(os.path.join(env_dir, "bin"), exist_ok=True)
os.makedirs(os.path.join(env_dir, "lib", "python3.12", "site-packages"), exist_ok=True)
with open(os.path.join(env_dir, "pyvenv.cfg"), "w") as f:
    f.write("home = /usr/bin\\ninclude-system-site-packages = false\\nversion = " + sys.version.split()[0] + "\\n")
`);
    return {
      ok: true,
      output: `Created Python virtual environment in ${safeName}/ (Pyodide WebAssembly + micropip ready).`,
    };
  } catch (err) {
    return {
      ok: false,
      output: `Failed to create Python environment: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export async function installPythonPackage(pkg: string): Promise<{ ok: boolean; output: string }> {
  const trimmed = pkg.trim();
  if (!trimmed) {
    return { ok: false, output: 'Usage: pip install <package>' };
  }
  try {
    const pyodide = await getPyodide();
    await pyodide.loadPackage('micropip');
    await pyodide.runPythonAsync(`
import micropip
await micropip.install(${JSON.stringify(trimmed)})
`);
    return {
      ok: true,
      output: `Successfully installed ${trimmed} in browser Python environment.`,
    };
  } catch (err) {
    return {
      ok: false,
      output: `pip install failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
