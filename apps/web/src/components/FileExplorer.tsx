import React, { useMemo, useState } from 'react';
import { FileId, FileRecord } from '@offlinemesh/contracts';
import { detectLanguage } from '../languages';

export interface FileExplorerProps {
  files: FileRecord[];
  activeFileId: FileId | null;
  onSelectFile: (fileId: FileId) => void;
  onCreateFile: () => void;
  onDeleteFile?: (fileId: FileId) => void;
  onRenameFile?: (fileId: FileId, newPath: string) => void;
}

export const FileExplorer: React.FC<FileExplorerProps> = ({
  files,
  activeFileId,
  onSelectFile,
  onCreateFile,
  onDeleteFile,
  onRenameFile,
}) => {
  const [query, setQuery] = useState('');
  const filtered = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    if (!normalized) return files;
    return files.filter((file) => file.path.toLowerCase().includes(normalized));
  }, [files, query]);

  const handleRename = (file: FileRecord): void => {
    if (!onRenameFile) return;
    const next = window.prompt('Rename file', file.path);
    if (!next || next.trim() === file.path) return;
    onRenameFile(file.fileId, next.trim());
  };

  const handleDelete = (file: FileRecord): void => {
    if (!onDeleteFile) return;
    if (window.confirm(`Delete "${file.path}" from this workspace?`)) {
      onDeleteFile(file.fileId);
    }
  };

  return (
    <aside className="explorer" aria-label="Project files">
      <div className="explorer__header">
        <span className="explorer__title">EXPLORER</span>
        <button
          type="button"
          className="icon-button"
          onClick={onCreateFile}
          aria-label="New file"
          title="New file"
        >
          +
        </button>
      </div>

      <div className="explorer__project">
        <span className="explorer__chevron">▾</span>
        <span>offlinemesh-demo</span>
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
                <span
                  className="explorer__dot"
                  style={{ background: language.color }}
                  aria-hidden="true"
                />
                <span className="explorer__path">{file.path}</span>
                {file.status === 'collision' && <span className="tag-collision">collision</span>}
              </button>
              <div className="explorer__actions">
                {onRenameFile && (
                  <button
                    type="button"
                    className="explorer__action"
                    onClick={() => handleRename(file)}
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
                    onClick={() => handleDelete(file)}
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
    </aside>
  );
};
