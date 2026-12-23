import React, { useEffect, useMemo, useRef, useState } from 'react';
import { FileRecord } from '@offlinemesh/contracts';

export type WorkbenchTab = 'problems' | 'output' | 'debug' | 'terminal' | 'ports';

export interface ProblemDiagnostic {
  id: string;
  severity: 'error' | 'warning' | 'info';
  filePath: string;
  line: number;
  column: number;
  message: string;
}

export interface OutputLogEntry {
  id: string;
  timestamp: string;
  source: string;
  message: string;
}

export interface PortInfo {
  port: number;
  label: string;
  protocol: 'HTTP' | 'WS';
  url: string;
  status: 'online' | 'offline' | 'checking';
}

export interface WorkbenchPanelProps {
  open: boolean;
  activeTab: WorkbenchTab;
  onTabChange: (tab: WorkbenchTab) => void;
  onClose: () => void;
  files: FileRecord[];
  activeFilePath: string | null;
  activeFileContent: string;
  outputLogs: OutputLogEntry[];
  terminalCwd?: string;
  onJumpToLine: (line: number, column?: number) => void;
  onRunCommand: (cmd: string) => Promise<string> | string;
}

export function analyzeProblems(filePath: string | null, content: string): ProblemDiagnostic[] {
  if (!filePath) return [];
  const diagnostics: ProblemDiagnostic[] = [];
  const lines = content.split('\n');

  // 1. Bracket balance check
  const stack: { ch: string; line: number; col: number }[] = [];
  const pairs: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
  const closing: Record<string, string> = { ')': '(', ']': '[', '}': '{' };

  lines.forEach((lineText, idx) => {
    const lineNum = idx + 1;
    // Check TODO/FIXME markers
    const todoMatch = /\b(TODO|FIXME)\b[:\s]*(.*)/.exec(lineText);
    if (todoMatch) {
      diagnostics.push({
        id: `todo-${lineNum}`,
        severity: todoMatch[1] === 'FIXME' ? 'warning' : 'info',
        filePath,
        line: lineNum,
        column: todoMatch.index + 1,
        message: `${todoMatch[1]}: ${todoMatch[2] || 'Pending item'}`,
      });
    }

    // Check .env empty values
    if (filePath.toLowerCase().includes('.env')) {
      const trimmed = lineText.trim();
      if (trimmed && !trimmed.startsWith('#')) {
        const eqIdx = trimmed.indexOf('=');
        if (eqIdx === -1) {
          diagnostics.push({
            id: `env-eq-${lineNum}`,
            severity: 'error',
            filePath,
            line: lineNum,
            column: 1,
            message: 'Expected KEY=VALUE assignment in .env file',
          });
        } else if (trimmed.slice(eqIdx + 1).trim() === '') {
          diagnostics.push({
            id: `env-val-${lineNum}`,
            severity: 'warning',
            filePath,
            line: lineNum,
            column: eqIdx + 2,
            message: `Environment variable "${trimmed.slice(0, eqIdx)}" has no value`,
          });
        }
      }
    }

    for (let c = 0; c < lineText.length; c += 1) {
      const ch = lineText[c]!;
      if (pairs[ch]) {
        stack.push({ ch, line: lineNum, col: c + 1 });
      } else if (closing[ch]) {
        const top = stack[stack.length - 1];
        if (!top || top.ch !== closing[ch]) {
          diagnostics.push({
            id: `brk-${lineNum}-${c}`,
            severity: 'error',
            filePath,
            line: lineNum,
            column: c + 1,
            message: `Unexpected closing "${ch}"`,
          });
        } else {
          stack.pop();
        }
      }
    }
  });

  for (const unclosed of stack) {
    diagnostics.push({
      id: `unclosed-${unclosed.line}-${unclosed.col}`,
      severity: 'error',
      filePath,
      line: unclosed.line,
      column: unclosed.col,
      message: `Unclosed "${unclosed.ch}"`,
    });
  }

  return diagnostics;
}

export const WorkbenchPanel: React.FC<WorkbenchPanelProps> = ({
  open,
  activeTab,
  onTabChange,
  onClose,
  files,
  activeFilePath,
  activeFileContent,
  outputLogs,
  terminalCwd = '.',
  onJumpToLine,
  onRunCommand,
}) => {
  const [terminalLines, setTerminalLines] = useState<string[]>([
    'Colab Offline Terminal (PowerShell) — run any command (ls, cd, git status, node -v, pnpm test) or type "help".',
  ]);
  const [termInput, setTermInput] = useState('');
  const [termBusy, setTermBusy] = useState(false);
  const [history, setHistory] = useState<string[]>([]);
  const [historyIdx, setHistoryIdx] = useState(-1);

  const [debugLines, setDebugLines] = useState<string[]>([
    'Debug Console ready. Enter a JavaScript expression (e.g. files.length or 2 + 2).',
  ]);
  const [debugInput, setDebugInput] = useState('');

  const [ports, setPorts] = useState<PortInfo[]>([
    { port: 5173, label: 'Web IDE (Vite)', protocol: 'HTTP', url: 'http://localhost:5173', status: 'online' },
    { port: 4000, label: 'API Server (Fastify)', protocol: 'HTTP', url: 'http://localhost:4000/health', status: 'checking' },
    { port: 4001, label: 'Sync Server (Hocuspocus)', protocol: 'WS', url: 'ws://localhost:4001', status: 'checking' },
  ]);

  const terminalEndRef = useRef<HTMLDivElement | null>(null);
  const problems = useMemo(
    () => analyzeProblems(activeFilePath, activeFileContent),
    [activeFilePath, activeFileContent],
  );

  const checkPorts = async (): Promise<void> => {
    setPorts((prev) => prev.map((p) => (p.port === 5173 ? p : { ...p, status: 'checking' })));

    let apiOk = false;
    try {
      const res = await fetch('http://localhost:4000/health');
      apiOk = res.ok;
    } catch {
      apiOk = false;
    }

    let wsOk = false;
    try {
      const res = await fetch('http://localhost:4001');
      wsOk = res.status > 0;
    } catch {
      wsOk = false;
    }

    setPorts([
      { port: 5173, label: 'Web IDE (Vite)', protocol: 'HTTP', url: 'http://localhost:5173', status: 'online' },
      { port: 4000, label: 'API Server (Fastify)', protocol: 'HTTP', url: 'http://localhost:4000/health', status: apiOk ? 'online' : 'offline' },
      { port: 4001, label: 'Sync Server (Hocuspocus)', protocol: 'WS', url: 'ws://localhost:4001', status: wsOk ? 'online' : 'offline' },
    ]);
  };

  useEffect(() => {
    if (open && activeTab === 'ports') {
      void checkPorts();
    }
  }, [open, activeTab]);

  useEffect(() => {
    terminalEndRef.current?.scrollIntoView({ block: 'end' });
  }, [terminalLines, open, activeTab]);

  if (!open) return null;

  const submitTerminal = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    const cmd = termInput.trim();
    if (!cmd || termBusy) return;
    setTermInput('');
    setHistory((prev) => [cmd, ...prev.slice(0, 49)]);
    setHistoryIdx(-1);

    if (cmd === 'clear' || cmd === 'cls') {
      setTerminalLines([]);
      return;
    }

    setTerminalLines((prev) => [...prev, `${terminalCwd} $ ${cmd}`]);
    setTermBusy(true);
    try {
      const output = await onRunCommand(cmd);
      if (output) {
        setTerminalLines((prev) => [...prev, ...output.split('\n')]);
      }
    } finally {
      setTermBusy(false);
    }
  };

  const submitDebug = (e: React.FormEvent): void => {
    e.preventDefault();
    const expr = debugInput.trim();
    if (!expr) return;
    setDebugInput('');
    try {
      // Evaluate expression in a small sandboxed scope with active workspace info
      const fn = new Function('files', 'activeFile', 'content', `return (${expr});`);
      const result = fn(files, activeFilePath, activeFileContent);
      const formatted =
        typeof result === 'string' ? result : JSON.stringify(result, null, 2) ?? String(result);
      setDebugLines((prev) => [...prev, `> ${expr}`, `< ${formatted}`]);
    } catch (err) {
      setDebugLines((prev) => [
        ...prev,
        `> ${expr}`,
        `! ${err instanceof Error ? err.message : String(err)}`,
      ]);
    }
  };

  return (
    <section className="workbench-panel" aria-label="Workbench Panel">
      <div className="workbench-panel__tabs">
        <div className="workbench-panel__tab-list" role="tablist">
          {(
            [
              { id: 'problems', label: 'Problems', count: problems.length },
              { id: 'output', label: 'Output', count: outputLogs.length },
              { id: 'debug', label: 'Debug Console' },
              { id: 'terminal', label: 'Terminal' },
              { id: 'ports', label: 'Ports' },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={activeTab === tab.id}
              className={`workbench-panel__tab ${activeTab === tab.id ? 'is-active' : ''}`}
              onClick={() => onTabChange(tab.id)}
            >
              <span>{tab.label}</span>
              {'count' in tab && tab.count > 0 && (
                <span className="workbench-panel__badge">{tab.count}</span>
              )}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="workbench-panel__close"
          onClick={onClose}
          title="Close Panel (Ctrl+`)"
          aria-label="Close Panel"
        >
          ✕
        </button>
      </div>

      <div className="workbench-panel__body">
        {activeTab === 'problems' && (
          <div className="workbench-problems">
            {problems.length === 0 ? (
              <div className="workbench-empty">
                No problems have been detected in {activeFilePath ?? 'the workspace'}.
              </div>
            ) : (
              problems.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  className={`workbench-problem is-${p.severity}`}
                  onClick={() => onJumpToLine(p.line, p.column)}
                >
                  <span className="workbench-problem__sev">{p.severity.toUpperCase()}</span>
                  <span className="workbench-problem__msg">{p.message}</span>
                  <span className="workbench-problem__loc">
                    {p.filePath} [{p.line}, {p.column}]
                  </span>
                </button>
              ))
            )}
          </div>
        )}

        {activeTab === 'output' && (
          <div className="workbench-output">
            {outputLogs.map((entry) => (
              <div key={entry.id} className="workbench-output__line">
                <span className="workbench-output__time">[{entry.timestamp}]</span>
                <span className="workbench-output__src">[{entry.source}]</span>
                <span>{entry.message}</span>
              </div>
            ))}
          </div>
        )}

        {activeTab === 'debug' && (
          <div className="workbench-terminal">
            <div className="workbench-terminal__log">
              {debugLines.map((line, i) => (
                <div key={i} className="workbench-terminal__line">
                  {line}
                </div>
              ))}
            </div>
            <form className="workbench-terminal__prompt" onSubmit={submitDebug}>
              <span>&gt;</span>
              <input
                type="text"
                value={debugInput}
                onChange={(e) => setDebugInput(e.target.value)}
                placeholder="Evaluate JS expression (e.g. files.map(f => f.path))"
              />
            </form>
          </div>
        )}

        {activeTab === 'terminal' && (
          <div className="workbench-terminal">
            <div className="workbench-terminal__log">
              {terminalLines.map((line, i) => (
                <div key={i} className="workbench-terminal__line">
                  {line}
                </div>
              ))}
              <div ref={terminalEndRef} />
            </div>
            <form className="workbench-terminal__prompt" onSubmit={submitTerminal}>
              <span>{termBusy ? 'running…' : `${terminalCwd} $`}</span>
              <input
                type="text"
                value={termInput}
                disabled={termBusy}
                onChange={(e) => setTermInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowUp' && history.length > 0) {
                    e.preventDefault();
                    const nextIdx = Math.min(history.length - 1, historyIdx + 1);
                    setHistoryIdx(nextIdx);
                    setTermInput(history[nextIdx] ?? '');
                  } else if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    if (historyIdx <= 0) {
                      setHistoryIdx(-1);
                      setTermInput('');
                    } else {
                      const nextIdx = historyIdx - 1;
                      setHistoryIdx(nextIdx);
                      setTermInput(history[nextIdx] ?? '');
                    }
                  }
                }}
                placeholder="Type a command (help, ls, touch .env, run, ports, clear)…"
              />
            </form>
          </div>
        )}

        {activeTab === 'ports' && (
          <div className="workbench-ports">
            <div className="workbench-ports__toolbar">
              <span>Forwarded &amp; Active Local Ports</span>
              <button type="button" onClick={() => void checkPorts()}>
                Refresh
              </button>
            </div>
            <table className="workbench-ports__table">
              <thead>
                <tr>
                  <th>Port</th>
                  <th>Service</th>
                  <th>Protocol</th>
                  <th>Address</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {ports.map((p) => (
                  <tr key={p.port}>
                    <td>{p.port}</td>
                    <td>{p.label}</td>
                    <td>{p.protocol}</td>
                    <td>
                      {p.protocol === 'HTTP' ? (
                        <a href={p.url} target="_blank" rel="noreferrer">
                          {p.url}
                        </a>
                      ) : (
                        <code>{p.url}</code>
                      )}
                    </td>
                    <td>
                      <span className={`port-status is-${p.status}`}>{p.status}</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </section>
  );
};
