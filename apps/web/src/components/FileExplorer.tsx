import React, { useMemo, useState } from 'react';
import { FileId, FileRecord } from '@offlinemesh/contracts';
import { detectLanguage } from '../languages';
import { Modal } from './Modal';
import { FileIcon } from './FileIcon';
import { InstalledExtensionsSection } from './InstalledExtensionsSection';

export interface FileExplorerProps {
  files: FileRecord[];
  activeFileId: FileId | null;
  onSelectFile: (fileId: FileId) => void;
  onCreateFile: () => void;
  onCreateFolder?: () => void;
  /** Real folders on disk under the workspace root (shown as context). */
  folders?: string[];
  /** Absolute workspace root path (used for the project name header). */
  workspaceRoot?: string;
  onDeleteFile?: (fileId: FileId) => void;
  /** Returns an error message when the rename is rejected, otherwise null. */
  onRenameFile?: (fileId: FileId, newPath: string) => string | null | Promise<string | null>;
  onOpenExtensions?: () => void;
}

interface TreeNode {
  name: string;
  path: string;
  type: 'folder' | 'file';
  children: TreeNode[];
  file?: FileRecord;
}

function normalizeTreePath(value: string): string {
  return value.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
}

function basenameOf(path: string): string {
  const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normalized) return 'workspace';
  const parts = normalized.split('/');
  return parts[parts.length - 1] || normalized;
}

function buildProjectTree(files: FileRecord[], folders: string[], rootName: string): TreeNode {
  const root: TreeNode = {
    name: rootName,
    path: '',
    type: 'folder',
    children: [],
  };
  const folderNodes = new Map<string, TreeNode>();
  folderNodes.set('', root);

  const ensureFolder = (rawPath: string): TreeNode => {
    const path = normalizeTreePath(rawPath);
    if (!path) return root;
    const existing = folderNodes.get(path);
    if (existing) return existing;
    const parts = path.split('/');
    const name = parts[parts.length - 1]!;
    const parentPath = parts.slice(0, -1).join('/');
    const parent = ensureFolder(parentPath);
    const node: TreeNode = { name, path, type: 'folder', children: [] };
    folderNodes.set(path, node);
    parent.children.push(node);
    return node;
  };

  for (const folder of folders) {
    ensureFolder(folder);
  }

  for (const file of files) {
    const path = normalizeTreePath(file.path);
    if (!path) continue;
    const parts = path.split('/');
    if (parts.length === 1) {
      root.children.push({
        name: parts[0]!,
        path,
        type: 'file',
        children: [],
        file,
      });
      continue;
    }
    const parentPath = parts.slice(0, -1).join('/');
    const parent = ensureFolder(parentPath);
    // A folder and a file can never share the same path; if a stale folder node
    // exists for a leaf path, ignore the duplicate safely.
    if (folderNodes.has(path)) continue;
    parent.children.push({
      name: parts[parts.length - 1]!,
      path,
      type: 'file',
      children: [],
      file,
    });
  }

  const sortTree = (node: TreeNode): void => {
    node.children.sort((a, b) => {
      if (a.type !== b.type) return a.type === 'folder' ? -1 : 1;
      return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
    });
    for (const child of node.children) {
      if (child.type === 'folder') sortTree(child);
    }
  };
  sortTree(root);
  return root;
}

function filterTree(node: TreeNode, query: string): TreeNode | null {
  const q = query.trim().toLowerCase();
  if (!q) return node;
  if (node.type === 'file') {
    return node.path.toLowerCase().includes(q) || node.name.toLowerCase().includes(q) ? node : null;
  }
  const children = node.children
    .map((child) => filterTree(child, q))
    .filter((child): child is TreeNode => child !== null);
  if (children.length === 0) {
    return node.path === '' ? { ...node, children: [] } : null;
  }
  return { ...node, children };
}

function countFiles(node: TreeNode): number {
  if (node.type === 'file') return 1;
  return node.children.reduce((sum, child) => sum + countFiles(child), 0);
}

export const FileExplorer: React.FC<FileExplorerProps> = ({
  files,
  activeFileId,
  onSelectFile,
  onCreateFile,
  onCreateFolder,
  folders = [],
  workspaceRoot = '',
  onDeleteFile,
  onRenameFile,
  onOpenExtensions,
}) => {
  const [query, setQuery] = useState('');
  const [collapsedPaths, setCollapsedPaths] = useState<Set<string>>(() => new Set());
  const [renameTarget, setRenameTarget] = useState<FileRecord | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [renameError, setRenameError] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<FileRecord | null>(null);

  const rootName = workspaceRoot ? basenameOf(workspaceRoot) : 'workspace';
  const tree = useMemo(
    () => buildProjectTree(files, folders, rootName),
    [files, folders, rootName],
  );
  const visibleTree = useMemo(
    () => (query.trim() ? filterTree(tree, query) ?? { ...tree, children: [] } : tree),
    [query, tree],
  );
  const filtering = Boolean(query.trim());

  const toggleFolder = (path: string): void => {
    const key = path || '__root__';
    setCollapsedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const isCollapsed = (path: string): boolean =>
    !filtering && collapsedPaths.has(path || '__root__');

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

  const renderNode = (node: TreeNode, depth: number): React.ReactNode => {
    if (node.type === 'folder') {
      const collapsed = isCollapsed(node.path);
      const hasChildren = node.children.length > 0;
      return (
        <li key={`folder:${node.path || '__root__'}`} className="explorer__tree-node">
          <div
            className={`explorer__row explorer__row--folder ${depth === 0 ? 'explorer__row--root' : ''}`}
            style={{ paddingLeft: 2 + depth * 12 }}
          >
            <button
              type="button"
              className="explorer__chevron-btn"
              onClick={() => toggleFolder(node.path)}
              aria-label={`${collapsed ? 'Expand' : 'Collapse'} folder ${node.name}`}
              aria-expanded={!collapsed}
              title={collapsed ? 'Expand' : 'Collapse'}
            >
              {hasChildren || depth === 0 ? (collapsed ? '▸' : '▾') : '▸'}
            </button>
            <button
              type="button"
              className="explorer__item explorer__item--folder"
              onClick={() => toggleFolder(node.path)}
              title={`${node.name}${node.path ? ` — ${node.path}/` : ''}`}
            >
              <FileIcon name={node.name} kind={collapsed ? 'folder' : 'folder-open'} size={15} />
              <span className="explorer__name">{node.name}</span>
              {depth === 0 && (
                <span className="explorer__count" title="Files in project">
                  {countFiles(node)}
                </span>
              )}
            </button>
          </div>
          {!collapsed && hasChildren && (
            <ul className="explorer__children">
              {node.children.map((child) => renderNode(child, depth + 1))}
            </ul>
          )}
          {!collapsed && !hasChildren && depth > 0 && (
            <div className="explorer__folder-empty" style={{ paddingLeft: 22 + depth * 12 }}>
              empty
            </div>
          )}
        </li>
      );
    }

    const file = node.file;
    if (!file) return null;
    const language = detectLanguage(file.path);
    const active = file.fileId === activeFileId;
    return (
      <li key={file.fileId} className="explorer__tree-node">
        <div
          className={`explorer__row ${active ? 'is-active' : ''}`}
          style={{ paddingLeft: 2 + depth * 12 }}
        >
          <span className="explorer__chevron-spacer" aria-hidden="true" />
          <button
            type="button"
            className="explorer__item"
            onClick={() => onSelectFile(file.fileId)}
            title={`${file.path} — ${language.label}`}
          >
            <FileIcon name={file.path} size={15} />
            <span className="explorer__name">{node.name}</span>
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
                ⌫
              </button>
            )}
          </div>
        </div>
      </li>
    );
  };

  const hasAnyProjectContent = files.length > 0 || folders.length > 0;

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

      <label className="explorer__search">
        <span aria-hidden="true">⌕</span>
        <input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Filter files"
          aria-label="Filter files"
        />
      </label>

      <div className="explorer__tree-scroll">
        {!hasAnyProjectContent && !query.trim() ? (
          <div className="explorer__empty">
            No files yet. Use + (New File) or the folder button (New Folder / Open Folder) to
            start a project.
          </div>
        ) : (
          <ul className="explorer__list explorer__tree" role="tree" aria-label={rootName}>
            {renderNode(visibleTree, 0)}
          </ul>
        )}

        {hasAnyProjectContent && query.trim() && visibleTree.children.length === 0 && (
          <div className="explorer__empty">No files match that filter.</div>
        )}
      </div>

      <InstalledExtensionsSection onOpenExtensions={onOpenExtensions} />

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
