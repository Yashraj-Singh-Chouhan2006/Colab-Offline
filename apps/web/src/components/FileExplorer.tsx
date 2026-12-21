import React, { useMemo, useState } from 'react';
import { FileId, FileRecord } from '@offlinemesh/contracts';
import { FileTreeNode } from '../types/ide';
import { buildFileTree, collectFolderPaths, filterFilesByQuery } from '../utils/fileTree';
import {
  ChevronDownIcon,
  ChevronRightIcon,
  EditIcon,
  FileCodeIcon,
  FolderIcon,
  FolderOpenIcon,
  MoveIcon,
  PlusIcon,
  SearchIcon,
  TrashIcon,
  XIcon,
} from './Icons';
import { EmptyState, LoadingState } from './StateViews';

export interface FileExplorerProps {
  files: FileRecord[];
  activeFileId: FileId | null;
  isLoading?: boolean;
  onSelectFile: (fileId: FileId) => void;
  onCreateFile: (path: string) => Promise<{ ok: boolean; error?: string }> | { ok: boolean; error?: string };
  onRenameFile: (
    fileId: FileId,
    newPath: string,
  ) => Promise<{ ok: boolean; error?: string }> | { ok: boolean; error?: string };
  onMoveFile?: (
    fileId: FileId,
    targetPath: string,
  ) => Promise<{ ok: boolean; error?: string }> | { ok: boolean; error?: string };
  onDeleteFile: (fileId: FileId) => Promise<{ ok: boolean; error?: string }> | { ok: boolean; error?: string };
}

type ActiveForm =
  | { mode: 'none' }
  | { mode: 'create'; value: string; error?: string }
  | { mode: 'rename'; fileId: FileId; value: string; error?: string }
  | { mode: 'move'; fileId: FileId; value: string; error?: string };

function getFileExtensionColor(name: string): string {
  const ext = name.split('.').pop()?.toLowerCase();
  switch (ext) {
    case 'ts':
    case 'tsx':
      return '#38bdf8';
    case 'js':
    case 'jsx':
      return '#fbbf24';
    case 'py':
      return '#34d399';
    case 'json':
      return '#f59e0b';
    case 'html':
      return '#fb7185';
    case 'css':
    case 'scss':
      return '#a78bfa';
    default:
      return '#94a3b8';
  }
}

export const FileExplorer: React.FC<FileExplorerProps> = ({
  files,
  activeFileId,
  isLoading = false,
  onSelectFile,
  onCreateFile,
  onRenameFile,
  onMoveFile,
  onDeleteFile,
}) => {
  const [filterQuery, setFilterQuery] = useState('');
  const [expandedFolders, setExpandedFolders] = useState<Set<string>>(
    () => new Set(collectFolderPaths(files)),
  );
  const [activeForm, setActiveForm] = useState<ActiveForm>({ mode: 'none' });

  const filteredFiles = useMemo(
    () => filterFilesByQuery(files, filterQuery),
    [files, filterQuery],
  );
  const tree = useMemo(() => buildFileTree(filteredFiles), [filteredFiles]);

  const toggleFolder = (path: string) => {
    setExpandedFolders((prev) => {
      const next = new Set(prev);
      if (next.has(path)) {
        next.delete(path);
      } else {
        next.add(path);
      }
      return next;
    });
  };

  const handleSubmitForm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (activeForm.mode === 'none') return;

    if (activeForm.mode === 'create') {
      const result = await onCreateFile(activeForm.value);
      if (!result.ok) {
        setActiveForm({ ...activeForm, error: result.error ?? 'Could not create file.' });
        return;
      }
      setActiveForm({ mode: 'none' });
      return;
    }

    if (activeForm.mode === 'rename') {
      const result = await onRenameFile(activeForm.fileId, activeForm.value);
      if (!result.ok) {
        setActiveForm({ ...activeForm, error: result.error ?? 'Could not rename file.' });
        return;
      }
      setActiveForm({ mode: 'none' });
      return;
    }

    if (activeForm.mode === 'move') {
      const handler = onMoveFile ?? onRenameFile;
      const result = await handler(activeForm.fileId, activeForm.value);
      if (!result.ok) {
        setActiveForm({ ...activeForm, error: result.error ?? 'Could not move file.' });
        return;
      }
      setActiveForm({ mode: 'none' });
    }
  };

  const renderNode = (node: FileTreeNode, depth: number): React.ReactNode => {
    if (node.kind === 'folder') {
      const isExpanded = filterQuery.trim().length > 0 || expandedFolders.has(node.path);
      return (
        <li key={node.id}>
          <button
            type="button"
            className="tree-row tree-row--folder"
            style={{ paddingLeft: `${10 + depth * 14}px` }}
            onClick={() => toggleFolder(node.path)}
            aria-expanded={isExpanded}
          >
            {isExpanded ? <ChevronDownIcon size={13} /> : <ChevronRightIcon size={13} />}
            {isExpanded ? (
              <FolderOpenIcon size={14} className="tree-icon tree-icon--folder" />
            ) : (
              <FolderIcon size={14} className="tree-icon tree-icon--folder" />
            )}
            <span className="tree-row__label">{node.name}</span>
          </button>
          {isExpanded && node.children.length > 0 && (
            <ul className="explorer__list">{node.children.map((child) => renderNode(child, depth + 1))}</ul>
          )}
        </li>
      );
    }

    const file = node.fileRecord!;
    const isActive = file.fileId === activeFileId;
    const isEditingThis =
      (activeForm.mode === 'rename' || activeForm.mode === 'move') &&
      activeForm.fileId === file.fileId;

    return (
      <li key={file.fileId} className="tree-item">
        <div
          className={`tree-row tree-row--file ${isActive ? 'is-active' : ''}`}
          style={{ paddingLeft: `${22 + depth * 14}px` }}
        >
          <button
            type="button"
            className="tree-row__main"
            onClick={() => onSelectFile(file.fileId)}
            title={`${file.path} (id: ${file.fileId})`}
          >
            <FileCodeIcon
              size={14}
              className="tree-icon"
              strokeWidth={1.8}
            />
            <span
              className="tree-row__label"
              style={{ color: isActive ? '#f8fafc' : getFileExtensionColor(node.name) === '#94a3b8' ? undefined : undefined }}
            >
              {node.name}
            </span>
            <span
              className="tree-row__dot"
              style={{ backgroundColor: getFileExtensionColor(node.name) }}
              aria-hidden="true"
            />
            {file.status === 'collision' && <span className="tag-collision">collision</span>}
          </button>

          <div className="tree-row__actions">
            <button
              type="button"
              className="tree-action-btn"
              onClick={() =>
                setActiveForm({ mode: 'rename', fileId: file.fileId, value: file.path })
              }
              aria-label={`Rename ${file.path}`}
              title="Rename file"
            >
              <EditIcon size={12} />
            </button>
            <button
              type="button"
              className="tree-action-btn"
              onClick={() =>
                setActiveForm({ mode: 'move', fileId: file.fileId, value: file.path })
              }
              aria-label={`Move ${file.path}`}
              title="Move file"
            >
              <MoveIcon size={12} />
            </button>
            <button
              type="button"
              className="tree-action-btn tree-action-btn--danger"
              onClick={() => {
                void onDeleteFile(file.fileId);
              }}
              aria-label={`Delete ${file.path}`}
              title="Delete file"
            >
              <TrashIcon size={12} />
            </button>
          </div>
        </div>

        {isEditingThis && (
          <form className="explorer-form" onSubmit={(e) => void handleSubmitForm(e)}>
            <label className="explorer-form__label">
              {activeForm.mode === 'rename' ? 'Rename path' : 'Move to path'}
            </label>
            <input
              type="text"
              className="explorer-form__input"
              value={activeForm.value}
              onChange={(e) =>
                setActiveForm({ ...activeForm, value: e.target.value, error: undefined })
              }
              autoFocus
            />
            {activeForm.error && <p className="explorer-form__error">{activeForm.error}</p>}
            <div className="explorer-form__actions">
              <button type="submit" className="btn btn--primary btn--xs">
                {activeForm.mode === 'rename' ? 'Rename' : 'Move'}
              </button>
              <button
                type="button"
                className="btn btn--ghost btn--xs"
                onClick={() => setActiveForm({ mode: 'none' })}
              >
                Cancel
              </button>
            </div>
          </form>
        )}
      </li>
    );
  };

  return (
    <aside className="sidebar-panel" aria-label="Project files">
      <div className="sidebar-panel__header">
        <span>EXPLORER</span>
        <button
          type="button"
          className="icon-btn icon-btn--sm"
          onClick={() => setActiveForm({ mode: 'create', value: 'src/' })}
          aria-label="New file"
          title="New file"
        >
          <PlusIcon size={14} />
        </button>
      </div>

      <div className="explorer-search">
        <SearchIcon size={13} className="explorer-search__icon" />
        <input
          type="text"
          className="explorer-search__input"
          placeholder="Filter files…"
          value={filterQuery}
          onChange={(e) => setFilterQuery(e.target.value)}
          aria-label="Filter files"
        />
        {filterQuery && (
          <button
            type="button"
            className="tree-action-btn"
            onClick={() => setFilterQuery('')}
            aria-label="Clear filter"
          >
            <XIcon size={12} />
          </button>
        )}
      </div>

      {activeForm.mode === 'create' && (
        <form className="explorer-form" onSubmit={(e) => void handleSubmitForm(e)}>
          <label className="explorer-form__label">New file path</label>
          <input
            type="text"
            className="explorer-form__input"
            placeholder="src/utils/format.ts"
            value={activeForm.value}
            onChange={(e) =>
              setActiveForm({ ...activeForm, value: e.target.value, error: undefined })
            }
            autoFocus
          />
          {activeForm.error && <p className="explorer-form__error">{activeForm.error}</p>}
          <div className="explorer-form__actions">
            <button type="submit" className="btn btn--primary btn--xs">
              Create
            </button>
            <button
              type="button"
              className="btn btn--ghost btn--xs"
              onClick={() => setActiveForm({ mode: 'none' })}
            >
              Cancel
            </button>
          </div>
        </form>
      )}

      <div className="explorer__body">
        {isLoading ? (
          <LoadingState compact label="Loading project files…" />
        ) : tree.length === 0 ? (
          <EmptyState
            title={filterQuery ? 'No matching files' : 'No files yet'}
            description={
              filterQuery
                ? `No files match "${filterQuery}".`
                : 'Create your first source file to start editing offline.'
            }
            actionLabel={filterQuery ? undefined : 'Create file'}
            onAction={filterQuery ? undefined : () => setActiveForm({ mode: 'create', value: 'src/index.ts' })}
          />
        ) : (
          <ul className="explorer__list" role="tree">
            {tree.map((node) => renderNode(node, 0))}
          </ul>
        )}
      </div>
    </aside>
  );
};
