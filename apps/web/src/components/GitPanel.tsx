import React, { useCallback, useEffect, useState } from 'react';
import { fetchGitStatus, gitStatusLabel, GitStatus, runGit } from '../workspace/git';

export interface GitPanelProps {
  onOpenFile: (path: string) => void;
  onLog: (source: string, message: string) => void;
  onStatusSummary?: (summary: { branch: string | null; changes: number; isRepo: boolean }) => void;
  /** Flush editor edits to disk before any git command runs. */
  onBeforeAction?: () => Promise<void> | void;
}

const formatDiff = (stdout: string): string => {
  const lines = stdout.replace(/\r/g, '').split('\n');
  const clipped = lines.slice(0, 120).join('\n');
  return clipped + (lines.length > 120 ? `\n… (${lines.length - 120} more lines)` : '');
};

export const GitPanel: React.FC<GitPanelProps> = ({
  onOpenFile,
  onLog,
  onStatusSummary,
  onBeforeAction,
}) => {
  const [status, setStatus] = useState<GitStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [output, setOutput] = useState('');
  const [history, setHistory] = useState<string[]>([]);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [diff, setDiff] = useState('');

  const refresh = useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      await onBeforeAction?.();
      const next = await fetchGitStatus();
      setStatus(next);
      onStatusSummary?.({
        branch: next?.isRepo ? next.branch : null,
        changes: next?.isRepo ? next.files.length : 0,
        isRepo: Boolean(next?.isRepo),
      });
      if (next?.isRepo) {
        const log = await runGit(['log', '--oneline', '-15']);
        if (log.ok) setHistory(log.stdout.replace(/\r/g, '').split('\n').filter(Boolean));
      } else {
        setHistory([]);
      }
    } finally {
      setLoading(false);
    }
  }, [onBeforeAction, onStatusSummary]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const execute = async (args: string[], label: string): Promise<boolean> => {
    setBusy(true);
    try {
      await onBeforeAction?.();
      const result = await runGit(args);
      const text = [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
      setOutput(text || (result.ok ? `${label}: done` : `${label}: failed (exit ${result.exitCode})`));
      onLog('Git', `git ${args.join(' ')} → ${result.ok ? 'ok' : `exit ${result.exitCode}`}`);
      await refresh();
      return result.ok;
    } finally {
      setBusy(false);
    }
  };

  const handleInit = async (): Promise<void> => {
    await execute(['init'], 'Initialize repository');
  };

  const handleStageAll = async (): Promise<void> => {
    await execute(['add', '-A'], 'Stage all');
  };

  const handleStageFile = async (path: string): Promise<void> => {
    await execute(['add', '--', path], `Stage ${path}`);
  };

  const handleCommit = async (): Promise<void> => {
    const text = message.trim();
    if (!text) return;
    const ok = await execute(['commit', '-m', text], 'Commit');
    if (ok) setMessage('');
  };

  const handleBranch = async (): Promise<void> => {
    const name = window.prompt('Branch name (create/switch):', status?.branch ?? 'main');
    if (!name?.trim()) return;
    const branches = await runGit(['branch', '--list', name.trim()]);
    if (branches.ok && branches.stdout.trim()) {
      await execute(['checkout', name.trim()], `Switch to ${name.trim()}`);
    } else {
      await execute(['checkout', '-b', name.trim()], `Create branch ${name.trim()}`);
    }
  };

  const handleShowDiff = async (path: string): Promise<void> => {
    setSelectedFile(path);
    const unstaged = await runGit(['diff', '--', path]);
    const staged = await runGit(['diff', '--cached', '--', path]);
    const combined = [unstaged.stdout, staged.stdout].filter(Boolean).join('\n');
    setDiff(combined ? formatDiff(combined) : '(no textual diff — new/deleted or binary file)');
  };

  const changeCount = status?.isRepo ? status.files.length : 0;
  const branchLine = status?.raw.split('\n')[0]?.replace(/\r/g, '') ?? '';

  return (
    <aside className="explorer navigator-pane git-panel" aria-label="Source Control">
      <div className="explorer__header">
        <span className="eyebrow">SOURCE CONTROL</span>
        <div className="explorer__header-actions">
          <button
            type="button"
            className="icon-button"
            title="Refresh git status"
            onClick={() => void refresh()}
            disabled={loading}
          >
            ↻
          </button>
        </div>
      </div>

      {!status ? (
        <div className="git-empty">Connecting to local git backend…</div>
      ) : !status.isRepo ? (
        <div className="git-empty">
          <p>No Git repository in this workspace folder.</p>
          <button
            type="button"
            className="primary-button"
            disabled={busy}
            onClick={() => void handleInit()}
          >
            Initialize Repository
          </button>
          {output && <pre className="git-output">{output}</pre>}
        </div>
      ) : (
        <>
          <div className="git-summary">
            <button
              type="button"
              className="git-branch"
              title="Create or switch branch"
              onClick={() => void handleBranch()}
              disabled={busy}
            >
              ⑂ {status.branch || '(detached)'}
            </button>
            <span className="git-count">{changeCount} change{changeCount === 1 ? '' : 's'}</span>
            {branchLine.includes('ahead') || branchLine.includes('behind') ? (
              <span className="git-track">{branchLine.replace(/^##\s*/, '')}</span>
            ) : null}
          </div>

          <div className="git-actions">
            <button type="button" className="secondary-button" disabled={busy} onClick={() => void handleStageAll()}>
              Stage All
            </button>
            <button
              type="button"
              className="secondary-button"
              disabled={busy}
              onClick={() => void execute(['fetch'], 'Fetch')}
            >
              Fetch
            </button>
            <button
              type="button"
              className="secondary-button"
              disabled={busy}
              onClick={() => void execute(['pull'], 'Pull')}
            >
              Pull
            </button>
            <button
              type="button"
              className="secondary-button"
              disabled={busy}
              onClick={() => void execute(['push'], 'Push')}
            >
              Push
            </button>
          </div>

          <div className="git-commit">
            <textarea
              className="text-input git-commit__input"
              placeholder="Commit message (Ctrl+Enter to commit)"
              value={message}
              rows={2}
              onChange={(event) => setMessage(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                  event.preventDefault();
                  void handleCommit();
                }
              }}
            />
            <button
              type="button"
              className="primary-button"
              disabled={busy || !message.trim()}
              onClick={() => void handleCommit()}
            >
              ✓ Commit
            </button>
          </div>

          <div className="git-files">
            {status.files.length === 0 && <div className="git-empty">Working tree clean.</div>}
            {status.files.map((file) => (
              <div
                key={`${file.index}${file.worktree}:${file.path}`}
                className={`git-file ${selectedFile === file.path ? 'is-selected' : ''}`}
              >
                <button
                  type="button"
                  className="git-file__main"
                  title="Open file"
                  onClick={() => {
                    onOpenFile(file.path);
                    void handleShowDiff(file.path);
                  }}
                >
                  <span className={`git-file__badge is-${gitStatusLabel(file).toLowerCase()}`}>
                    {gitStatusLabel(file)}
                  </span>
                  <span className="git-file__path">{file.path}</span>
                </button>
                <button
                  type="button"
                  className="git-file__stage"
                  title="Stage file"
                  disabled={busy}
                  onClick={() => void handleStageFile(file.path)}
                >
                  +
                </button>
              </div>
            ))}
          </div>

          {diff && (
            <div className="git-diff">
              <div className="git-section-title">Diff — {selectedFile}</div>
              <pre className="git-diff__body">{diff}</pre>
            </div>
          )}

          {output && (
            <div className="git-diff">
              <div className="git-section-title">Output</div>
              <pre className="git-output">{output}</pre>
            </div>
          )}

          <div className="git-history">
            <div className="git-section-title">Recent commits</div>
            {history.length === 0 ? (
              <div className="git-empty">No commits yet.</div>
            ) : (
              history.map((line) => (
                <div key={line} className="git-history__row" title={line}>
                  {line}
                </div>
              ))
            )}
          </div>

          <div className="git-remote">
            <button
              type="button"
              className="secondary-button"
              disabled={busy}
              onClick={() => {
                const remote = window.prompt('Remote URL (https://github.com/user/repo.git):');
                if (remote?.trim()) {
                  void execute(['remote', 'add', 'origin', remote.trim()], 'Add remote').then((ok) => {
                    if (!ok) void execute(['remote', 'set-url', 'origin', remote.trim()], 'Update remote');
                  });
                }
              }}
            >
              Set origin remote
            </button>
          </div>
        </>
      )}
    </aside>
  );
};
