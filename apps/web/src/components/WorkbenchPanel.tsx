import React, { useEffect, useMemo, useRef, useState } from 'react';
import { FileRecord } from '@offlinemesh/contracts';

export type WorkbenchTab = 'problems' | 'output' | 'debug' | 'terminal' | 'ports';

export type TerminalStream = 'stdout' | 'stderr';

export interface TerminalRunHooks {
  onOutput?: (text: string, stream: TerminalStream) => void;
  signal?: AbortSignal;
}

export type RunCommandHandler = (cmd: string, hooks?: TerminalRunHooks) => Promise<string> | string;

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
  onRunCommand: RunCommandHandler;
}

interface TerminalLine {
  text: string;
  kind: 'info' | 'command' | 'stdout' | 'stderr';
}

interface TerminalSuggestion {
  cmd: string;
  detail: string;
}

const ANSI_PATTERN = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, '');
}

function buildTerminalSuggestions(activeFilePath: string | null): TerminalSuggestion[] {
  const suggestions: TerminalSuggestion[] = [
    { cmd: 'run', detail: activeFilePath ? `Compile & run ${activeFilePath}` : 'Compile & run active file' },
    { cmd: 'toolchains', detail: 'Check installed compilers & runtimes' },
    { cmd: 'cd ~', detail: 'Go to your user home folder (real filesystem)' },
    { cmd: 'mkdir ', detail: 'Create a real folder in the current directory' },
    { cmd: 'help', detail: 'Show OfflineMesh terminal commands' },
    { cmd: 'ide:files', detail: 'List in-browser workspace files' },
    { cmd: 'clear', detail: 'Clear terminal output' },
    { cmd: 'sync', detail: 'Show CRDT & sync status' },
    { cmd: 'ports', detail: 'Show active local ports' },
    { cmd: 'touch .env', detail: 'Create a file in the IDE workspace' },
    { cmd: 'ls', detail: 'List workspace files on disk' },
    { cmd: 'pwd', detail: 'Print current directory' },
    { cmd: 'cd ..', detail: 'Go up one directory' },
    { cmd: 'git status -sb', detail: 'Short git status' },
    { cmd: 'git log --oneline -5', detail: 'Recent commits' },
    { cmd: 'pnpm test', detail: 'Run repository test suite' },
    { cmd: 'node --version', detail: 'Node.js version' },
    { cmd: 'python --version', detail: 'Python version' },
    { cmd: 'javac -version', detail: 'Java compiler version' },
    { cmd: 'gcc --version', detail: 'C compiler version' },
    { cmd: 'g++ --version', detail: 'C++ compiler version' },
    { cmd: 'kotlinc -version', detail: 'Kotlin compiler version' },
    { cmd: 'ruby --version', detail: 'Ruby version' },
    { cmd: 'dart --version', detail: 'Dart SDK version' },
    { cmd: 'flutter --version', detail: 'Flutter SDK version' },
    { cmd: 'npx tsx --version', detail: 'TypeScript runner version' },
  ];

  if (activeFilePath) {
    const lower = activeFilePath.toLowerCase();
    if (lower.endsWith('.py')) {
      suggestions.unshift({ cmd: `python ${activeFilePath}`, detail: 'Run active Python file' });
    } else if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) {
      suggestions.unshift({ cmd: `node ${activeFilePath}`, detail: 'Run active JavaScript file' });
    } else if (lower.endsWith('.ts') || lower.endsWith('.tsx')) {
      suggestions.unshift({ cmd: `npx tsx ${activeFilePath}`, detail: 'Run active TypeScript file' });
    } else if (lower.endsWith('.c')) {
      suggestions.unshift(
        { cmd: `gcc -Wall -O2 -o out.exe ${activeFilePath}`, detail: 'Compile active C file' },
        { cmd: '.\\out.exe', detail: 'Run compiled out.exe' },
      );
    } else if (/\.(cpp|cc|cxx)$/.test(lower)) {
      suggestions.unshift(
        { cmd: `g++ -std=c++17 -Wall -O2 -o out.exe ${activeFilePath}`, detail: 'Compile active C++ file' },
        { cmd: '.\\out.exe', detail: 'Run compiled out.exe' },
      );
    } else if (lower.endsWith('.java')) {
      const base = activeFilePath.split('/').pop()?.replace(/\.java$/i, '') ?? 'Main';
      suggestions.unshift(
        { cmd: `javac ${activeFilePath}`, detail: 'Compile active Java file' },
        { cmd: `java ${base}`, detail: 'Run compiled Java class' },
      );
    } else if (lower.endsWith('.kt') || lower.endsWith('.kts')) {
      suggestions.unshift(
        { cmd: `kotlinc ${activeFilePath} -include-runtime -d out.jar`, detail: 'Compile active Kotlin file' },
        { cmd: 'java -jar out.jar', detail: 'Run compiled Kotlin jar' },
      );
    } else if (lower.endsWith('.rb')) {
      suggestions.unshift({ cmd: `ruby ${activeFilePath}`, detail: 'Run active Ruby file' });
    } else if (lower.endsWith('.dart')) {
      suggestions.unshift({ cmd: `dart run ${activeFilePath}`, detail: 'Run active Dart file' });
    }
  }

  return suggestions;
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
  const [terminalLines, setTerminalLines] = useState<TerminalLine[]>([
    {
      text: 'OfflineMesh Terminal (PowerShell) — run any command (ls, cd, git status, run, toolchains) or type "help". Use ↑/↓ for history, Tab for suggestions.',
      kind: 'info',
    },
  ]);
  const [termInput, setTermInput] = useState('');
  const [termBusy, setTermBusy] = useState(false);
  const [history, setHistory] = useState<string[]>([]);
  const [historyIdx, setHistoryIdx] = useState(-1);
  const [suggestionIdx, setSuggestionIdx] = useState(0);
  const [suggestionActive, setSuggestionActive] = useState(false);
  const [suggestionDismissed, setSuggestionDismissed] = useState(false);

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
  const terminalInputRef = useRef<HTMLInputElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const pendingStreamRef = useRef<Record<TerminalStream, string>>({ stdout: '', stderr: '' });

  const problems = useMemo(
    () => analyzeProblems(activeFilePath, activeFileContent),
    [activeFilePath, activeFileContent],
  );

  const allSuggestions = useMemo(
    () => buildTerminalSuggestions(activeFilePath),
    [activeFilePath],
  );

  const filteredSuggestions = useMemo(() => {
    const query = termInput.trim().toLowerCase();
    if (!query) return [];
    const starts = allSuggestions.filter((s) => s.cmd.toLowerCase().startsWith(query));
    const contains = allSuggestions.filter(
      (s) => !s.cmd.toLowerCase().startsWith(query) && s.cmd.toLowerCase().includes(query),
    );
    return [...starts, ...contains].slice(0, 8);
  }, [allSuggestions, termInput]);

  const suggestionsVisible =
    !termBusy &&
    !suggestionDismissed &&
    termInput.trim().length > 0 &&
    filteredSuggestions.length > 0 &&
    activeTab === 'terminal';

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

  useEffect(() => {
    setSuggestionIdx(0);
  }, [termInput]);

  if (!open) return null;

  const appendTerminalLine = (text: string, kind: TerminalLine['kind']): void => {
    setTerminalLines((prev) => [...prev, { text, kind }]);
  };

  const flushPendingStream = (): void => {
    const pending = pendingStreamRef.current;
    const leftover: TerminalLine[] = [];
    if (pending.stdout) leftover.push({ text: stripAnsi(pending.stdout), kind: 'stdout' });
    if (pending.stderr) leftover.push({ text: stripAnsi(pending.stderr), kind: 'stderr' });
    pendingStreamRef.current = { stdout: '', stderr: '' };
    if (leftover.length > 0) {
      setTerminalLines((prev) => [...prev, ...leftover]);
    }
  };

  const handleStreamChunk = (text: string, stream: TerminalStream): void => {
    const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const combined = pendingStreamRef.current[stream] + normalized;
    const parts = combined.split('\n');
    const rest = parts.pop() ?? '';
    pendingStreamRef.current[stream] = rest;
    if (parts.length === 0) return;
    setTerminalLines((prev) => [
      ...prev,
      ...parts.map((part) => ({ text: stripAnsi(part), kind: stream })),
    ]);
  };

  const acceptSuggestion = (suggestion: TerminalSuggestion): void => {
    setTermInput(suggestion.cmd);
    setSuggestionActive(false);
    setSuggestionDismissed(false);
    terminalInputRef.current?.focus();
  };

  const submitTerminal = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    const cmd = termInput.trim();
    if (!cmd || termBusy) return;

    // When the suggestion menu is active (arrow keys), Enter accepts instead of running.
    if (suggestionsVisible && suggestionActive && filteredSuggestions[suggestionIdx]) {
      acceptSuggestion(filteredSuggestions[suggestionIdx]!);
      return;
    }

    setTermInput('');
    setSuggestionActive(false);
    setSuggestionDismissed(false);
    setHistory((prev) => [cmd, ...prev.slice(0, 49)]);
    setHistoryIdx(-1);

    if (cmd === 'clear' || cmd === 'cls') {
      setTerminalLines([]);
      return;
    }

    appendTerminalLine(`${terminalCwd} $ ${cmd}`, 'command');
    setTermBusy(true);
    pendingStreamRef.current = { stdout: '', stderr: '' };
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const output = await onRunCommand(cmd, {
        onOutput: handleStreamChunk,
        signal: controller.signal,
      });
      flushPendingStream();
      if (output) {
        for (const line of stripAnsi(output).split('\n')) {
          appendTerminalLine(line, 'stdout');
        }
      }
    } catch (err) {
      flushPendingStream();
      if (controller.signal.aborted) {
        appendTerminalLine('^C (command stopped)', 'info');
      } else {
        appendTerminalLine(
          `Error: ${err instanceof Error ? err.message : String(err)}`,
          'stderr',
        );
      }
    } finally {
      abortRef.current = null;
      setTermBusy(false);
      terminalInputRef.current?.focus();
    }
  };

  const stopTerminalCommand = (): void => {
    abortRef.current?.abort();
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
                <div key={i} className={`workbench-terminal__line is-${line.kind}`}>
                  {line.text || '\u00a0'}
                </div>
              ))}
              <div ref={terminalEndRef} />
            </div>
            <div className="workbench-terminal__prompt-wrap">
              {suggestionsVisible && (
                <div className="terminal-suggestions" role="listbox" aria-label="Command suggestions">
                  {filteredSuggestions.map((suggestion, idx) => (
                    <button
                      key={suggestion.cmd}
                      type="button"
                      role="option"
                      aria-selected={suggestionActive && idx === suggestionIdx}
                      className={`terminal-suggestion ${suggestionActive && idx === suggestionIdx ? 'is-active' : ''}`}
                      onMouseDown={(event) => {
                        event.preventDefault();
                        acceptSuggestion(suggestion);
                      }}
                    >
                      <span className="terminal-suggestion__cmd">{suggestion.cmd}</span>
                      <span className="terminal-suggestion__detail">{suggestion.detail}</span>
                    </button>
                  ))}
                </div>
              )}
              <form className="workbench-terminal__prompt" onSubmit={submitTerminal}>
                <span>{termBusy ? 'running…' : `${terminalCwd} $`}</span>
                <input
                  ref={terminalInputRef}
                  type="text"
                  value={termInput}
                  disabled={termBusy}
                  onChange={(e) => {
                    setTermInput(e.target.value);
                    setSuggestionActive(false);
                    setSuggestionDismissed(false);
                  }}
                  onKeyDown={(e) => {
                    if (suggestionsVisible) {
                      if (e.key === 'ArrowDown') {
                        e.preventDefault();
                        setSuggestionActive(true);
                        setSuggestionIdx((prev) => (prev + 1) % filteredSuggestions.length);
                        return;
                      }
                      if (e.key === 'ArrowUp') {
                        e.preventDefault();
                        setSuggestionActive(true);
                        setSuggestionIdx((prev) => (prev - 1 + filteredSuggestions.length) % filteredSuggestions.length);
                        return;
                      }
                      if (e.key === 'Tab') {
                        e.preventDefault();
                        acceptSuggestion(filteredSuggestions[suggestionIdx] ?? filteredSuggestions[0]!);
                        return;
                      }
                      if (e.key === 'Escape') {
                        e.preventDefault();
                        setSuggestionDismissed(true);
                        setSuggestionActive(false);
                        return;
                      }
                    }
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
                  placeholder="Type a command (help, run, toolchains, gcc, python, git…) — Tab autocompletes"
                />
                {termBusy && (
                  <button
                    type="button"
                    className="workbench-terminal__stop"
                    onClick={stopTerminalCommand}
                  >
                    Stop
                  </button>
                )}
              </form>
            </div>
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
