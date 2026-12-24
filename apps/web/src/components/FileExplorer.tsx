import React, { useMemo, useState } from 'react';
import { FileId, FileRecord } from '@offlinemesh/contracts';
import { detectLanguage } from '../languages';
import { Modal } from './Modal';

export interface FileExplorerProps {
  files: FileRecord[];
  activeFileId: FileId | null;
  onSelectFile: (fileId: FileId) => void;
  onCreateFile: () => void;
  onCreateFolder?: () => void;
  /** Real folders on disk under the workspace root (shown as context). */
  folders?: string[];
  onDeleteFile?: (fileId: FileId) => void;
  /** Returns an error message when the rename is rejected, otherwise null. */
  onRenameFile?: (fileId: FileId, newPath: string) => string | null | Promise<string | null>;
}

const FileExtensionSvg: React.FC<{ path: string; color: string }> = ({ path, color }) => {
  const base = path.split('/').pop() ?? path;
  const ext = base.includes('.') ? base.split('.').pop()?.toLowerCase() ?? '' : '';

  switch (ext) {
    case 'py':
      return (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true" style={{ flexShrink: 0 }}>
          <path d="M11.9 2C7.4 2 7.7 4 7.7 4v2.1h4.3v.6H6.1S3 6.4 3 11s2.7 4.4 2.7 4.4h1.6v-2.1s-.1-2.7 2.6-2.7h4.5s2.5 0 2.5-2.4V4.4S17.3 2 11.9 2Zm-2.4 1.4a.8.8 0 1 1 0 1.6.8.8 0 0 1 0-1.6Z" fill="#3776AB" />
          <path d="M12.1 22c4.5 0 4.2-2 4.2-2v-2.1H12v-.6h5.9s3.1.3 3.1-4.3-2.7-4.4-2.7-4.4h-1.6v2.1s.1 2.7-2.6 2.7H9.6s-2.5 0-2.5 2.4v3.8S6.7 22 12.1 22Zm2.4-1.4a.8.8 0 1 1 0-1.6.8.8 0 0 1 0 1.6Z" fill="#FFD43B" />
        </svg>
      );
    case 'ts':
    case 'tsx':
      return (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true" style={{ flexShrink: 0 }}>
          <rect x="2" y="2" width="20" height="20" rx="3" fill={ext === 'tsx' ? '#0284C7' : '#3178C6'} />
          <text x="12" y="16.5" textAnchor="middle" fill="#FFFFFF" fontSize="10" fontWeight="800" fontFamily="system-ui, sans-serif">
            {ext === 'tsx' ? 'TX' : 'TS'}
          </text>
        </svg>
      );
    case 'js':
    case 'jsx':
      return (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true" style={{ flexShrink: 0 }}>
          <rect x="2" y="2" width="20" height="20" rx="3" fill="#F7DF1E" />
          <text x="12" y="16.5" textAnchor="middle" fill="#111827" fontSize="10" fontWeight="800" fontFamily="system-ui, sans-serif">
            {ext === 'jsx' ? 'JX' : 'JS'}
          </text>
        </svg>
      );
    case 'html':
      return (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true" style={{ flexShrink: 0 }}>
          <path d="M4 3h16l-1.5 16.2L12 21l-6.5-1.8L4 3Z" fill="#E34F26" />
          <path d="M12 4.5v15l5.2-1.4L18.4 4.5H12Z" fill="#EF652A" />
          <path d="M7.5 8h9l-.3 2.3H9.8l.2 2h6l-.6 5.2-3.4 1-3.4-1-.2-2.5h2.2l.1 1.1 1.3.4 1.3-.4.2-1.8H7.9L7.5 8Z" fill="#FFF" />
        </svg>
      );
    case 'css':
      return (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true" style={{ flexShrink: 0 }}>
          <path d="M4 3h16l-1.5 16.2L12 21l-6.5-1.8L4 3Z" fill="#1572B6" />
          <path d="M12 4.5v15l5.2-1.4L18.4 4.5H12Z" fill="#33A9DC" />
          <path d="M7.5 8h9l-.3 2.3H9.8l.2 2h6l-.6 5.2-3.4 1-3.4-1-.2-2.5h2.2l.1 1.1 1.3.4 1.3-.4.2-1.8H7.9L7.5 8Z" fill="#FFF" />
        </svg>
      );
    case 'json':
      return (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true" style={{ flexShrink: 0 }}>
          <rect x="2" y="2" width="20" height="20" rx="3" fill="#292D3E" stroke="#FBBF24" strokeWidth="1.5" />
          <text x="12" y="16" textAnchor="middle" fill="#FBBF24" fontSize="11" fontWeight="800" fontFamily="ui-monospace, monospace">
            {'{}'}
          </text>
        </svg>
      );
    case 'md':
      return (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true" style={{ flexShrink: 0 }}>
          <rect x="2" y="4" width="20" height="16" rx="2.5" stroke="#94A3B8" strokeWidth="1.6" fill="#1E293B" />
          <path d="M5.5 15V9l3 3.5L11.5 9v6M15.5 9v6m0 0-2-2m2 2 2-2" stroke="#E2E8F0" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    case 'dart':
      return (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true" style={{ flexShrink: 0 }}>
          <path d="M6 6h9l5 5v7l-5 4H8l-4-4V8l2-2Z" fill="#0175C2" />
          <path d="M6 6l9 9v7l-7-2-4-4V8l2-2Z" fill="#13B9FD" />
        </svg>
      );
    case 'java':
      return (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true" style={{ flexShrink: 0 }}>
          <path d="M8 17c4 1.2 8.5.3 9.5-1.2.4-.7-.5-1.3-1.5-1.5M9 14c3 .9 6.5.2 7.2-.9.3-.5-.4-1-1.2-1.1M12.5 3c1.5 1.8-1.8 3.2-1 5.2.4 1 1.6 1.5 1 2.8" stroke="#F89820" strokeWidth="1.7" strokeLinecap="round" />
          <path d="M6 19.5c3.8 1.3 9.2 1.3 12 0" stroke="#5382A1" strokeWidth="1.8" strokeLinecap="round" />
        </svg>
      );
    case 'kt':
      return (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true" style={{ flexShrink: 0 }}>
          <path d="M3 3h18L12 12l9 9H3V3Z" fill="#7F52FF" />
          <path d="M3 3h9L3 12V3Z" fill="#C711E1" />
        </svg>
      );
    case 'rb':
      return (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true" style={{ flexShrink: 0 }}>
          <path d="M6 4h12l4 5-10 12L2 9l4-5Z" fill="#CC342D" />
          <path d="M6 4h12l-2 5H8L6 4Z" fill="#E9573F" />
        </svg>
      );
    case 'cpp':
    case 'cc':
    case 'c':
      return (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true" style={{ flexShrink: 0 }}>
          <path d="M12 2 20.7 7v10L12 22l-8.7-5V7L12 2Z" fill="#00599C" />
          <text x="12" y="15.5" textAnchor="middle" fill="#FFFFFF" fontSize={ext === 'c' ? '11' : '8.5'} fontWeight="800" fontFamily="system-ui, sans-serif">
            {ext === 'c' ? 'C' : 'C++'}
          </text>
        </svg>
      );
    default: {
      const label = (ext || 'TXT').toUpperCase().slice(0, 4);
      return (
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true" style={{ flexShrink: 0 }}>
          <path
            d="M3 1.5h6.5L13 5v9.5a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1v-13a1 1 0 0 1 1-1Z"
            stroke={color}
            strokeWidth="1.2"
            fill="rgba(255,255,255,0.03)"
          />
          <path d="M9.5 1.5V5H13" stroke={color} strokeWidth="1.2" />
          <text
            x="7.5"
            y="12.2"
            textAnchor="middle"
            fill={color}
            fontSize={label.length > 3 ? '3.6' : '4.3'}
            fontWeight="700"
            fontFamily="ui-monospace, monospace"
          >
            {label}
          </text>
        </svg>
      );
    }
  }
};

export const FileExplorer: React.FC<FileExplorerProps> = ({
  files,
  activeFileId,
  onSelectFile,
  onCreateFile,
  onCreateFolder,
  folders = [],
  onDeleteFile,
  onRenameFile,
}) => {
  const [query, setQuery] = useState('');
  const [renameTarget, setRenameTarget] = useState<FileRecord | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [renameError, setRenameError] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<FileRecord | null>(null);

  const filtered = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    if (!normalized) return files;
    return files.filter((file) => file.path.toLowerCase().includes(normalized));
  }, [files, query]);

  const openRename = (file: FileRecord): void => {
    setRenameTarget(file);
    setRenameDraft(file.path);
    setRenameError('');
  };

  const submitRename = async (): Promise<void> => {
    if (!renameTarget || !onRenameFile) return;
    const next = renameDraft.trim();
    if (!next) {
      setRenameError('File path is required.');
      return;
    }
    if (next === renameTarget.path) {
      setRenameTarget(null);
      return;
    }
    const error = await onRenameFile(renameTarget.fileId, next);
    if (error) {
      setRenameError(error);
      return;
    }
    setRenameTarget(null);
  };

  const confirmDelete = (): void => {
    if (!deleteTarget || !onDeleteFile) return;
    onDeleteFile(deleteTarget.fileId);
    setDeleteTarget(null);
  };

  return (
    <aside className="explorer" aria-label="Project files">
      <div className="explorer__header">
        <span className="explorer__title">EXPLORER</span>
        <div className="explorer__header-actions">
          {onCreateFolder && (
            <button
              type="button"
              className="icon-button"
              onClick={onCreateFolder}
              aria-label="New folder"
              title="New folder (real folder on disk)"
            >
              ⊞
            </button>
          )}
          <button
            type="button"
            className="icon-button"
            onClick={onCreateFile}
            aria-label="New file"
            title="New file (real file on disk)"
          >
            +
          </button>
        </div>
      </div>

      <div className="explorer__project">
        <span className="explorer__chevron">▾</span>
        <span>colab-offline</span>
        <span className="explorer__count">{files.length}</span>
      </div>

      <label className="explorer__search">
        <span aria-hidden="true">⌕</span>
        <input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Filter files"
          aria-label="Filter files"
        />
      </label>

      {folders.length > 0 && !query.trim() && (
        <ul className="explorer__list explorer__list--folders" aria-label="Folders">
          {folders.map((folder) => (
            <li key={`folder:${folder}`} className="explorer__row explorer__row--folder">
              <span className="explorer__item explorer__item--folder" title={`${folder}/ (folder on disk)`}>
                <span className="explorer__folder-icon" aria-hidden="true">▸</span>
                <span className="explorer__path">{folder}/</span>
              </span>
            </li>
          ))}
        </ul>
      )}

      <ul className="explorer__list">
        {filtered.map((file) => {
          const language = detectLanguage(file.path);
          const active = file.fileId === activeFileId;
          return (
            <li key={file.fileId} className={`explorer__row ${active ? 'is-active' : ''}`}>
              <button
                type="button"
                className="explorer__item"
                onClick={() => onSelectFile(file.fileId)}
                title={`${file.path} · ${language.label}`}
              >
                <FileExtensionSvg path={file.path} color={language.color} />
                <span className="explorer__path">{file.path}</span>
                {file.status === 'collision' && <span className="tag-collision">collision</span>}
              </button>
              <div className="explorer__actions">
                {onRenameFile && (
                  <button
                    type="button"
                    className="explorer__action"
                    onClick={() => openRename(file)}
                    aria-label={`Rename ${file.path}`}
                    title="Rename"
                  >
                    ✎
                  </button>
                )}
                {onDeleteFile && (
                  <button
                    type="button"
                    className="explorer__action explorer__action--danger"
                    onClick={() => setDeleteTarget(file)}
                    aria-label={`Delete ${file.path}`}
                    title="Delete"
                  >
                    ×
                  </button>
                )}
              </div>
            </li>
          );
        })}
      </ul>

      {filtered.length === 0 && (
        <div className="explorer__empty">
          {files.length === 0 ? 'No files yet. Create one to start editing.' : 'No files match that filter.'}
        </div>
      )}

      <Modal
        open={renameTarget !== null}
        title="Rename file"
        description="Moves the existing file; concurrent edits stay attached to it."
        confirmLabel="Rename"
        confirmDisabled={!renameDraft.trim()}
        onConfirm={submitRename}
        onCancel={() => setRenameTarget(null)}
      >
        <label className="field-label" htmlFor="rename-path-input">
          File path
        </label>
        <input
          id="rename-path-input"
          className="text-input"
          value={renameDraft}
          onChange={(event) => {
            setRenameDraft(event.target.value);
            setRenameError('');
          }}
          placeholder="src/utils/format.py"
          spellCheck={false}
        />
        {renameError && (
          <div className="collab-error" role="alert">
            {renameError}
          </div>
        )}
      </Modal>

      <Modal
        open={deleteTarget !== null}
        title="Delete file"
        description={
          deleteTarget
            ? `Delete "${deleteTarget.path}" from this workspace? A tombstone is kept so concurrent edits can still be recovered.`
            : undefined
        }
        confirmLabel="Delete"
        danger
        onConfirm={confirmDelete}
        onCancel={() => setDeleteTarget(null)}
      />
    </aside>
  );
};
