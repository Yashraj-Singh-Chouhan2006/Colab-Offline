interface PyodideInstance {
  setStdout: (options: { batched: (msg: string) => void }) => void;
  setStderr: (options: { batched: (msg: string) => void }) => void;
  runPythonAsync: (code: string) => Promise<unknown>;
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
