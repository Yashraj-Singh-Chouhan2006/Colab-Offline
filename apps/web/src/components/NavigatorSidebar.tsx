import React, { Suspense, lazy, useMemo, useState } from 'react';
import { FileId, FileRecord } from '@offlinemesh/contracts';
import { FileExplorer, FileExplorerProps } from './FileExplorer';
import { GitPanel } from './GitPanel';
import { InstalledExtensionLogos } from './InstalledExtensionsSection';

const ExtensionMarketplace = lazy(() =>
  import('./ExtensionMarketplace').then((module) => ({ default: module.ExtensionMarketplace })),
);

export type NavigatorTab = 'files' | 'find' | 'symbols' | 'inspector' | 'git' | 'extensions';

export interface WorkspaceSearchMatch {
  fileId: FileId;
  filePath: string;
  line: number;
  preview: string;
}

export interface NavigatorSidebarProps extends FileExplorerProps {
  activeTab: NavigatorTab;
  sidebarOpen: boolean;
  onSelectSidebarTab: (tab: NavigatorTab) => void;
  typingEffectsEnabled: boolean;
  onToggleTypingEffects: () => void;
  autoRecommendEnabled: boolean;
  onToggleAutoRecommend: () => void;
  onOpenSettings: () => void;
  activeFile: FileRecord | null;
  activeFileContent: string;
  activeDocumentName: string;
  localPersisted: boolean;
  onSelectFileAtLine: (fileId: FileId, line: number) => void;
  onJumpToLine: (line: number) => void;
  onSearchAllFiles: (query: string) => WorkspaceSearchMatch[];
  onReplaceAllInWorkspace: (query: string, replacement: string) => { filesUpdated: number; replacements: number };
  onOpenFileByPath: (path: string) => void;
  onLog: (source: string, message: string) => void;
  onGitStatusSummary?: (summary: { branch: string | null; changes: number; isRepo: boolean }) => void;
  onBeforeGitAction?: () => Promise<void> | void;
  activeThemeId?: string;
  onThemeChange?: (themeId: string) => void;
}

export interface CodeSymbol {
  kind: string;
  name: string;
  line: number;
}

export function parseDocumentSymbols(content: string): CodeSymbol[] {
  const symbols: CodeSymbol[] = [];
  const lines = content.split('\n');
  const pattern =
    /^\s*(?:export\s+)?(?:async\s+)?(function|class|interface|type|enum|const|let|def)\s+([A-Za-z_][A-Za-z0-9_]*)/;
  lines.forEach((text, idx) => {
    const m = pattern.exec(text);
    if (m) {
      symbols.push({ kind: m[1]!, name: m[2]!, line: idx + 1 });
    }
  });
  return symbols;
}

export const NavigatorSidebar: React.FC<NavigatorSidebarProps> = ({
  activeTab,
  sidebarOpen,
  onSelectSidebarTab,
  typingEffectsEnabled,
  onToggleTypingEffects,
  autoRecommendEnabled,
  onToggleAutoRecommend,
  onOpenSettings,
  activeFile,
  activeFileContent,
  activeDocumentName,
  localPersisted,
  onSelectFileAtLine,
  onJumpToLine,
  onSearchAllFiles,
  onReplaceAllInWorkspace,
  onOpenFileByPath,
  onLog,
  onGitStatusSummary,
  onBeforeGitAction,
  activeThemeId,
  onThemeChange,
  ...explorerProps
}) => {
  const [findQuery, setFindQuery] = useState('');
  const [replaceQuery, setReplaceQuery] = useState('');
  const [replaceNotice, setReplaceNotice] = useState<string | null>(null);

  const matches = useMemo(() => {
    if (!findQuery.trim()) return [];
    return onSearchAllFiles(findQuery.trim());
  }, [findQuery, onSearchAllFiles]);

  const symbols = useMemo(
    () => parseDocumentSymbols(activeFileContent),
    [activeFileContent],
  );

  const lineCount = activeFileContent ? activeFileContent.split('\n').length : 0;
  const byteSize = new TextEncoder().encode(activeFileContent).byteLength;

  return (
    <div className={`navigator-shell ${sidebarOpen ? '' : 'is-collapsed'}`}>
      <aside className="activity-bar" aria-label="Activity Bar">
        <div className="activity-bar__top" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={sidebarOpen && activeTab === 'files'}
            className={`activity-bar__btn ${sidebarOpen && activeTab === 'files' ? 'is-active' : ''}`}
            onClick={() => onSelectSidebarTab('files')}
            title="Explorer (Ctrl+Shift+E)"
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7">
              <path d="M3 6a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6z" />
            </svg>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={sidebarOpen && activeTab === 'find'}
            className={`activity-bar__btn ${sidebarOpen && activeTab === 'find' ? 'is-active' : ''}`}
            onClick={() => onSelectSidebarTab('find')}
            title="Search & Replace (Ctrl+Shift+F)"
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7">
              <circle cx="11" cy="11" r="7" />
              <path d="m20 20-3.5-3.5" />
            </svg>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={sidebarOpen && activeTab === 'symbols'}
            className={`activity-bar__btn ${sidebarOpen && activeTab === 'symbols' ? 'is-active' : ''}`}
            onClick={() => onSelectSidebarTab('symbols')}
            title="Outline / Symbols (Ctrl+Shift+O)"
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7">
              <path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01" />
            </svg>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={sidebarOpen && activeTab === 'git'}
            className={`activity-bar__btn ${sidebarOpen && activeTab === 'git' ? 'is-active' : ''}`}
            onClick={() => onSelectSidebarTab('git')}
            title="Source Control (Git)"
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7">
              <circle cx="6" cy="5" r="2.2" />
              <circle cx="6" cy="19" r="2.2" />
              <circle cx="18" cy="9" r="2.2" />
              <path d="M6 7.2v9.6M8.2 7.5c2 0 3.5-.3 5.2-1.2 1.7-.9 2.6-.9 4.6-.7" />
              <path d="M18 11.2c0 3.4-3.4 4.3-7.5 5.1-1.8.4-3.2 1-4.5 2.3" />
            </svg>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={sidebarOpen && activeTab === 'extensions'}
            className={`activity-bar__btn ${sidebarOpen && activeTab === 'extensions' ? 'is-active' : ''}`}
            onClick={() => onSelectSidebarTab('extensions')}
            title="Extensions Marketplace"
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7">
              <path d="M4 7h4.2a2 2 0 1 1 4 0H16a2 2 0 0 1 2 2v3.2a2 2 0 1 1 0 3.6V18a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-3.2a2 2 0 1 0 0-3.6V9a2 2 0 0 1 2-2z" />
            </svg>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={sidebarOpen && activeTab === 'inspector'}
            className={`activity-bar__btn ${sidebarOpen && activeTab === 'inspector' ? 'is-active' : ''}`}
            onClick={() => onSelectSidebarTab('inspector')}
            title="File & CRDT Inspector"
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7">
              <circle cx="12" cy="12" r="9" />
              <path d="M12 16v-4M12 8h.01" />
            </svg>
          </button>
        </div>

        <div className="activity-bar__bottom">
          <InstalledExtensionLogos onOpenExtensions={() => onSelectSidebarTab('extensions')} />
          <button
            type="button"
            className={`activity-bar__btn ${typingEffectsEnabled ? 'is-accent' : ''}`}
            onClick={onToggleTypingEffects}
            title={typingEffectsEnabled ? 'Typing Sparks: ON' : 'Typing Sparks: OFF'}
          >
            ✦
          </button>
          <button
            type="button"
            className={`activity-bar__btn ${autoRecommendEnabled ? 'is-accent' : ''}`}
            onClick={onToggleAutoRecommend}
            title={autoRecommendEnabled ? 'Auto Recommendations: ON' : 'Auto Recommendations: OFF'}
            aria-label="Toggle Auto Recommendations"
          >
            💡
          </button>
          <button
            type="button"
            className="activity-bar__btn"
            onClick={onOpenSettings}
            title="Settings (Ctrl+,)"
          >
            <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7">
              <circle cx="12" cy="12" r="3" />
              <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
            </svg>
          </button>
        </div>
      </aside>

      {sidebarOpen && activeTab === 'files' && (
        <FileExplorer
          {...explorerProps}
          onOpenExtensions={() => onSelectSidebarTab('extensions')}
        />
      )}

      {sidebarOpen && activeTab === 'git' && (
        <GitPanel
          onOpenFile={onOpenFileByPath}
          onLog={onLog}
          onStatusSummary={onGitStatusSummary}
          onBeforeAction={onBeforeGitAction}
        />
      )}

      {sidebarOpen && activeTab === 'extensions' && (
        <Suspense
          fallback={
            <aside className="explorer navigator-pane extensions-panel" aria-label="Extensions Marketplace">
              <div className="marketplace-loading" aria-live="polite">
                Loading marketplace…
              </div>
            </aside>
          }
        >
          <ExtensionMarketplace
            onLog={onLog}
            activeThemeId={activeThemeId}
            onThemeChange={onThemeChange}
          />
        </Suspense>
      )}

      {sidebarOpen && activeTab === 'find' && (
        <aside className="explorer navigator-pane" aria-label="Find and Replace">
          <div className="explorer__header">
            <span className="explorer__title">FIND &amp; REPLACE</span>
          </div>
          <div className="navigator-find__inputs">
            <input
              type="text"
              value={findQuery}
              onChange={(e) => {
                setFindQuery(e.target.value);
                setReplaceNotice(null);
              }}
              placeholder="Search across all CRDT files…"
            />
            <input
              type="text"
              value={replaceQuery}
              onChange={(e) => setReplaceQuery(e.target.value)}
              placeholder="Replace with…"
            />
            <button
              type="button"
              className="navigator-find__replace-btn"
              disabled={!findQuery.trim() || matches.length === 0}
              onClick={() => {
                const res = onReplaceAllInWorkspace(findQuery.trim(), replaceQuery);
                setReplaceNotice(
                  `Replaced ${res.replacements} occurrence(s) in ${res.filesUpdated} file(s).`,
                );
              }}
            >
              Replace All ({matches.length})
            </button>
            {replaceNotice && <div className="navigator-find__notice">{replaceNotice}</div>}
          </div>
          <div className="navigator-list">
            {findQuery.trim() && matches.length === 0 ? (
              <div className="navigator-empty">No matches found.</div>
            ) : (
              matches.map((m, idx) => (
                <button
                  key={`${m.fileId}:${m.line}:${idx}`}
                  type="button"
                  className="navigator-list__item"
                  onClick={() => onSelectFileAtLine(m.fileId, m.line)}
                >
                  <span className="navigator-list__meta">
                    {m.filePath}:{m.line}
                  </span>
                  <span className="navigator-list__preview">{m.preview.trim() || '(blank)'}</span>
                </button>
              ))
            )}
          </div>
        </aside>
      )}

      {sidebarOpen && activeTab === 'symbols' && (
        <aside className="explorer navigator-pane" aria-label="Document Symbols">
          <div className="explorer__header">
            <span className="explorer__title">SYMBOLS</span>
          </div>
          <div className="navigator-list">
            {symbols.length === 0 ? (
              <div className="navigator-empty">
                No symbols detected in {activeFile?.path ?? 'current file'}.
              </div>
            ) : (
              symbols.map((sym) => (
                <button
                  key={`${sym.line}:${sym.name}`}
                  type="button"
                  className="navigator-list__item"
                  onClick={() => onJumpToLine(sym.line)}
                >
                  <span className="navigator-symbol__kind">{sym.kind}</span>
                  <span className="navigator-list__preview">{sym.name}</span>
                  <span className="navigator-list__meta">Ln {sym.line}</span>
                </button>
              ))
            )}
          </div>
        </aside>
      )}

      {sidebarOpen && activeTab === 'inspector' && (
        <aside className="explorer navigator-pane" aria-label="File Inspector">
          <div className="explorer__header">
            <span className="explorer__title">FILE INSPECTOR</span>
          </div>
          {!activeFile ? (
            <div className="navigator-empty">Select a file to inspect metadata.</div>
          ) : (
            <dl className="inspector-grid">
              <dt>Path</dt>
              <dd>{activeFile.path}</dd>
              <dt>Language</dt>
              <dd>{activeFile.languageId}</dd>
              <dt>Lines / Chars</dt>
              <dd>{lineCount} lines · {activeFileContent.length} chars</dd>
              <dt>Size</dt>
              <dd>{byteSize} bytes</dd>
              <dt>IndexedDB</dt>
              <dd>{localPersisted ? 'Persisted locally' : 'Pending / Memory'}</dd>
              <dt>File ID</dt>
              <dd><code>{activeFile.fileId}</code></dd>
              <dt>CRDT Doc</dt>
              <dd><code>{activeDocumentName}</code></dd>
              <dt>Updated</dt>
              <dd>{new Date(activeFile.updatedAt).toLocaleString()}</dd>
            </dl>
          )}
        </aside>
      )}
    </div>
  );
};
