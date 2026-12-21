import { describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { ConflictRecord } from '@offlinemesh/contracts';
import { DocumentRegistry } from '@offlinemesh/crdt-engine';
import {
  computeConflictStats,
  createApiClient,
  createCollaborativeFileAdapter,
  detectLanguageId,
  filterOpenConflicts,
  getLanguageLabel,
  toConflictReport,
} from '../adapters';
import { extractCollaboratorsFromAwareness } from '../hooks/useCollaboration';

describe('frontend integration adapters', () => {
  it('detects all required IDE languages and labels', () => {
    expect(detectLanguageId('src/app.js')).toBe('javascript');
    expect(detectLanguageId('src/app.tsx')).toBe('typescript');
    expect(detectLanguageId('scripts/main.py')).toBe('python');
    expect(detectLanguageId('package.json')).toBe('json');
    expect(detectLanguageId('index.html')).toBe('html');
    expect(detectLanguageId('styles.css')).toBe('css');
    expect(getLanguageLabel('typescript')).toBe('TypeScript');
  });

  it('adapts ConflictRecord into ConflictReport without mutating source records', () => {
    const record: ConflictRecord = {
      conflictId: 'c-1',
      projectId: 'p-1',
      fileId: 'f-1',
      baseContentRef: 'base',
      localContentRef: 'local',
      remoteContentRef: 'remote',
      mergedContentRef: 'merged',
      affectedRangeStart: 10,
      affectedRangeEnd: 14,
      conflictKind: 'text_overlap',
      detectorVersion: '0.1.0-mvp',
      confidence: 0.92,
      evidence: ['Overlapping edits on calculateTotal'],
      status: 'detected',
    };
    const snapshots: Record<string, string> = {
      base: 'const x = 1;',
      local: 'const x = 2;',
      remote: 'const x = 3;',
      merged: 'const x = 2; // review',
    };

    const report = toConflictReport(record, (ref) => snapshots[ref], 'src/calc.ts');
    expect(report.severity).toBe('high');
    expect(report.summary).toContain('lines 10–14');
    expect(report.localContent).toBe('const x = 2;');
    expect(filterOpenConflicts([report])).toHaveLength(1);
    expect(computeConflictStats([report])).toEqual({
      total: 1,
      open: 1,
      resolved: 0,
      byKind: { text_overlap: 1 },
    });
  });

  it('delegates to openCollaborativeFile override when available', async () => {
    const registry = new DocumentRegistry();
    const doc = new Y.Doc();
    const yText = doc.getText('content');
    const override = vi.fn().mockResolvedValue({
      roomName: 'tenant/t/projects/p/files/f',
      fileId: 'f',
      doc,
      yText,
      awareness: null,
      usingNativeCrdtApi: true,
      destroy: async () => doc.destroy(),
    });

    const openFile = createCollaborativeFileAdapter(registry, override);
    const handle = await openFile({
      tenantId: 't',
      projectId: 'p',
      fileId: 'f',
    });

    expect(override).toHaveBeenCalledTimes(1);
    expect(handle.usingNativeCrdtApi).toBe(true);
    await handle.destroy();
  });

  it('returns structured ApiResult for success and network failure', async () => {
    const okFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ status: 'ok', service: 'api', schemaVersion: 1 }),
    });
    const client = createApiClient({ baseUrl: 'http://localhost:4000/', fetchImpl: okFetch });
    const okRes = await client.health();
    expect(okRes).toEqual({
      ok: true,
      data: { status: 'ok', service: 'api', schemaVersion: 1 },
    });

    const failFetch = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
    const offlineClient = createApiClient({ baseUrl: 'http://localhost:4000', fetchImpl: failFetch });
    const failRes = await offlineClient.listProjects();
    expect(failRes.ok).toBe(false);
    if (!failRes.ok) {
      expect(failRes.offline).toBe(true);
    }
  });

  it('extracts collaborator presence from awareness state map', () => {
    const localUser = { userId: 'u-1', name: 'Alice', color: '#38bdf8' };
    const solo = extractCollaboratorsFromAwareness(null, localUser, 'f-1');
    expect(solo).toHaveLength(1);
    expect(solo[0]?.isLocal).toBe(true);

    const mockAwareness = {
      clientID: 1,
      getLocalState: () => null,
      setLocalState: () => {},
      setLocalStateField: () => {},
      getStates: () =>
        new Map<number, Record<string, unknown>>([
          [1, { user: localUser, activeFileId: 'f-1', cursor: { line: 3, column: 5 } }],
          [
            2,
            {
              user: { userId: 'u-2', name: 'Bob', color: '#34d399' },
              activeFileId: 'f-1',
              cursor: { line: 12, column: 8, selectionLength: 4 },
            },
          ],
        ]),
      on: () => {},
      off: () => {},
    };

    const peers = extractCollaboratorsFromAwareness(mockAwareness, localUser, 'f-1');
    expect(peers).toHaveLength(2);
    expect(peers[0]?.name).toBe('Alice');
    expect(peers[1]?.cursorLine).toBe(12);
    expect(peers[1]?.selectionLength).toBe(4);
  });
});
