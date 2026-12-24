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
  const ext = base.includes('.') ? base.split('.').pop()?.toUpperCase().slice(0, 4) ?? '' : 'TXT';
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      style={{ flexShrink: 0 }}
    >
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
        fontSize={ext.length > 3 ? '3.6' : '4.3'}
        fontWeight="700"
        fontFamily="ui-monospace, monospace"
      >
        {ext}
      </text>
    </svg>
  );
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
