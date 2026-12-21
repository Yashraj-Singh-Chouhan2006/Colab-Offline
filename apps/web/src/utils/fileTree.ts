import { FileRecord } from '@offlinemesh/contracts';
import { FileTreeNode } from '../types/ide';

/**
 * Validates and normalizes a relative project path entered in the explorer UI.
 */
export function validateRelativePath(rawPath: string): { valid: true; path: string } | { valid: false; error: string } {
  const cleaned = rawPath
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+/g, '/')
    .replace(/\/+$/, '')
    .trim();

  if (!cleaned) {
    return { valid: false, error: 'Path cannot be empty.' };
  }

  const segments = cleaned.split('/');
  if (segments.some((s) => s === '' || s === '.' || s === '..')) {
    return { valid: false, error: 'Path cannot contain "." or ".." segments.' };
  }

  return { valid: true, path: cleaned };
}

export function getBaseName(path: string): string {
  const parts = path.split('/');
  return parts[parts.length - 1] ?? path;
}

export function getParentPath(path: string): string {
  const idx = path.lastIndexOf('/');
  return idx === -1 ? '' : path.slice(0, idx);
}

export function joinPath(folder: string, name: string): string {
  const cleanFolder = folder.replace(/^\/+|\/+$/g, '');
  const cleanName = name.replace(/^\/+|\/+$/g, '');
  return cleanFolder ? `${cleanFolder}/${cleanName}` : cleanName;
}

/**
 * Builds a deterministic hierarchical tree from flat `FileRecord[]`.
 * Always preserves immutable `fileId` on file nodes so rename/move never break identity.
 */
export function buildFileTree(files: FileRecord[]): FileTreeNode[] {
  const root: FileTreeNode = {
    id: '__root__',
    name: '',
    path: '',
    kind: 'folder',
    children: [],
  };

  const folderMap = new Map<string, FileTreeNode>();
  folderMap.set('', root);

  const ensureFolder = (folderPath: string): FileTreeNode => {
    const existing = folderMap.get(folderPath);
    if (existing) return existing;

    const parentPath = getParentPath(folderPath);
    const parent = ensureFolder(parentPath);
    const node: FileTreeNode = {
      id: `folder:${folderPath}`,
      name: getBaseName(folderPath),
      path: folderPath,
      kind: 'folder',
      children: [],
    };
    folderMap.set(folderPath, node);
    parent.children.push(node);
    return node;
  };

  for (const file of files) {
    if (file.status === 'tombstoned') continue;
    const parentPath = getParentPath(file.path);
    const parent = ensureFolder(parentPath);
    parent.children.push({
      id: file.fileId,
      name: getBaseName(file.path),
      path: file.path,
      kind: 'file',
      fileRecord: file,
      children: [],
    });
  }

  const sortNodes = (nodes: FileTreeNode[]): FileTreeNode[] => {
    return nodes
      .sort((a, b) => {
        if (a.kind !== b.kind) {
          return a.kind === 'folder' ? -1 : 1;
        }
        return a.name.localeCompare(b.name);
      })
      .map((node) =>
        node.kind === 'folder' ? { ...node, children: sortNodes(node.children) } : node,
      );
  };

  return sortNodes(root.children);
}

/**
 * Filters a flat file list by case-insensitive substring match against path.
 */
export function filterFilesByQuery(files: FileRecord[], query: string): FileRecord[] {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return files;
  return files.filter((f) => f.path.toLowerCase().includes(trimmed));
}

/**
 * Collects all folder paths present in a list of files.
 */
export function collectFolderPaths(files: FileRecord[]): string[] {
  const folders = new Set<string>();
  for (const file of files) {
    if (file.status === 'tombstoned') continue;
    let parent = getParentPath(file.path);
    while (parent) {
      folders.add(parent);
      parent = getParentPath(parent);
    }
  }
  return Array.from(folders).sort();
}
