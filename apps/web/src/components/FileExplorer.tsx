import React from 'react';
import { FileId, FileRecord } from '@offlinemesh/shared-types';

export interface FileExplorerProps {
  files: FileRecord[];
  activeFileId: FileId | null;
  onSelectFile: (fileId: FileId) => void;
  onCreateFile: () => void;
}

export const FileExplorer: React.FC<FileExplorerProps> = ({
  files,
  activeFileId,
  onSelectFile,
  onCreateFile,
}) => {
  return (
    <aside className="explorer" aria-label="Project files">
      <div className="explorer__header">
        <span>FILES</span>
        <button type="button" onClick={onCreateFile} aria-label="New file">
          + New
        </button>
      </div>
      <ul className="explorer__list">
        {files.map((file) => (
          <li key={file.fileId}>
            <button
              type="button"
              className={`explorer__item ${file.fileId === activeFileId ? 'is-active' : ''}`}
              onClick={() => onSelectFile(file.fileId)}
            >
              <span>{file.path}</span>
              {file.status === 'collision' && <span className="tag-collision">collision</span>}
            </button>
          </li>
        ))}
      </ul>
    </aside>
  );
};
