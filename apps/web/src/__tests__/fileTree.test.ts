import { describe, expect, it } from 'vitest';
import { FileRecord } from '@offlinemesh/contracts';
import {
  buildFileTree,
  collectFolderPaths,
  filterFilesByQuery,
  getBaseName,
  getParentPath,
  validateRelativePath,
} from '../utils/fileTree';

function makeFile(fileId: string, path: string, status: FileRecord['status'] = 'active'): FileRecord {
  const now = '2026-12-21T00:00:00.000Z';
  return {
    fileId,
    path,
    kind: 'file',
    languageId: 'typescript',
    status,
    createdAt: now,
    createdBy: 'u1',
    updatedAt: now,
    updatedBy: 'u1',
  };
}

describe('fileTree utilities', () => {
  it('validates and normalizes relative paths', () => {
    expect(validateRelativePath('/src\\utils//format.ts/')).toEqual({
      valid: true,
      path: 'src/utils/format.ts',
    });
    expect(validateRelativePath('')).toEqual({
      valid: false,
      error: 'Path cannot be empty.',
    });
    expect(validateRelativePath('../secret.ts').valid).toBe(false);
    expect(validateRelativePath('src/./index.ts').valid).toBe(false);
  });

  it('builds a sorted hierarchical tree preserving stable fileIds', () => {
    const files = [
      makeFile('id-readme', 'README.md'),
      makeFile('id-app', 'src/App.tsx'),
      makeFile('id-util', 'src/utils/helpers.ts'),
      makeFile('id-deleted', 'src/old.ts', 'tombstoned'),
    ];

    const tree = buildFileTree(files);
    expect(tree.map((n) => n.name)).toEqual(['src', 'README.md']);
    const srcNode = tree[0]!;
    expect(srcNode.kind).toBe('folder');
    expect(srcNode.children.map((n) => n.name)).toEqual(['utils', 'App.tsx']);
    expect(srcNode.children[1]?.id).toBe('id-app');
    expect(srcNode.children[0]?.children[0]?.id).toBe('id-util');
  });

  it('filters files case-insensitively and collects nested folders', () => {
    const files = [
      makeFile('id-1', 'src/components/Editor.tsx'),
      makeFile('id-2', 'src/styles/main.css'),
    ];

    expect(filterFilesByQuery(files, 'EDITOR').map((f) => f.fileId)).toEqual(['id-1']);
    expect(filterFilesByQuery(files, '')).toHaveLength(2);
    expect(collectFolderPaths(files)).toEqual(['src', 'src/components', 'src/styles']);
    expect(getBaseName('src/components/Editor.tsx')).toBe('Editor.tsx');
    expect(getParentPath('src/components/Editor.tsx')).toBe('src/components');
  });
});
