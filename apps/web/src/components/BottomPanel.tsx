import React from 'react';
import { BottomPanelTab, OutputLogEntry } from '../types/ide';
import { ConflictReport, filterOpenConflicts } from '../adapters/conflictAdapter';
import { TerminalIcon, XIcon } from './Icons';

export interface BottomPanelProps {
  activeTab: BottomPanelTab;
  onSelectTab: (tab: BottomPanelTab) => void;
  onClose: () => void;
  logs: OutputLogEntry[];
  onClearLogs: () => void;
  conflicts: ConflictReport[];
  isOnline: boolean;
  onSelectFile?: (fileId: string) => void;
}

const TABS: Array<{ id: BottomPanelTab; label: string }> = [
  { id: 'output', label: 'Output' },
  { id: 'terminal', label: 'Terminal' },
  { id: 'problems', label: 'Problems' },
  { id: 'sync-log', label: 'Sync Log' },
];

export const BottomPanel: React.FC<BottomPanelProps> = ({
  activeTab,
  onSelectTab,
  onClose,
  logs,
  onClearLogs,
  conflicts,
  isOnline,
  onSelectFile,
}) => {
  const openConflicts = filterOpenConflicts(conflicts);
  const syncLogs = logs.filter((l) => l.source === 'sync' || l.source === 'crdt' || l.source === 'api');

  return (
    <section className="bottom-panel" aria-label="Workspace output panel">
      <div className="bottom-panel__header">
        <div className="bottom-panel__tabs" role="tablist">
          {TABS.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={activeTab === tab.id}
              className={`bottom-panel__tab ${activeTab === tab.id ? 'is-active' : ''}`}
              onClick={() => onSelectTab(tab.id)}
            >
              {tab.label}
              {tab.id === 'problems' && openConflicts.length > 0 && (
                <span className="tab-pill">{openConflicts.length}</span>
              )}
            </button>
          ))}
        </div>

        <div className="bottom-panel__actions">
          {(activeTab === 'output' || activeTab === 'sync-log') && logs.length > 0 && (
            <button type="button" className="btn btn--ghost btn--xs" onClick={onClearLogs}>
              Clear
            </button>
          )}
          <button
            type="button"
            className="icon-btn icon-btn--sm"
            onClick={onClose}
            aria-label="Close bottom panel"
          >
            <XIcon size={14} />
          </button>
        </div>
      </div>

      <div className="bottom-panel__content">
        {activeTab === 'output' && (
          <div className="log-list" role="log" aria-live="polite">
            {logs.length === 0 ? (
              <p className="muted">No output messages yet.</p>
            ) : (
              logs.map((entry) => (
                <div key={entry.id} className={`log-row log-row--${entry.level}`}>
                  <span className="log-row__time">
                    {new Date(entry.timestamp).toLocaleTimeString()}
                  </span>
                  <span className="log-row__source">[{entry.source}]</span>
                  <span className="log-row__msg">{entry.message}</span>
                </div>
              ))
            )}
          </div>
        )}

        {activeTab === 'terminal' && (
          <div className="terminal-placeholder">
            <TerminalIcon size={18} />
            <div>
              <strong>Terminal (Placeholder)</strong>
              <p className="muted">
                Browser-based workspace is running in local-first mode. Interactive shell execution
                connects to the optional sandboxed local agent (<code>apps/local-agent</code>, P2).
              </p>
              <div className="terminal-placeholder__prompt">
                <span className="prompt-symbol">$</span>
                <span className="muted">
                  status: {isOnline ? 'online' : 'offline'} · awaiting local-agent bridge
                </span>
              </div>
            </div>
          </div>
        )}

        {activeTab === 'problems' && (
          <div className="log-list">
            {openConflicts.length === 0 ? (
              <p className="muted">No problems or unresolved conflicts detected.</p>
            ) : (
              openConflicts.map((c) => (
                <div key={c.conflictId} className="log-row log-row--warn">
                  <span className="log-row__source">[{c.severity.toUpperCase()}]</span>
                  <button
                    type="button"
                    className="link-btn"
                    onClick={() => onSelectFile?.(c.fileId)}
                  >
                    {c.filePath ?? c.fileId}
                  </button>
                  <span className="log-row__msg">{c.summary}</span>
                </div>
              ))
            )}
          </div>
        )}

        {activeTab === 'sync-log' && (
          <div className="log-list">
            {syncLogs.length === 0 ? (
              <p className="muted">No sync events recorded yet.</p>
            ) : (
              syncLogs.map((entry) => (
                <div key={entry.id} className={`log-row log-row--${entry.level}`}>
                  <span className="log-row__time">
                    {new Date(entry.timestamp).toLocaleTimeString()}
                  </span>
                  <span className="log-row__source">[{entry.source}]</span>
                  <span className="log-row__msg">{entry.message}</span>
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </section>
  );
};
