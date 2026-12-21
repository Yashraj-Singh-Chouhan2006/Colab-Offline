import React, { useMemo, useState } from 'react';
import { FileId, FileRecord, SyncState } from '@offlinemesh/shared-types';
import { WorkspaceManifest } from '@offlinemesh/project-manifest';
import { DocumentRegistry, deriveSyncState } from '@offlinemesh/sync-client';
import { ConflictJournal } from '@offlinemesh/conflict-core';
import { SyncStatusBadge } from './components/SyncStatusBadge';
import { FileExplorer } from './components/FileExplorer';
import { CodeEditor } from './components/CodeEditor';
import { ConflictPanel } from './components/ConflictPanel';

const DEMO_TENANT_ID = 'demo-tenant';
const DEMO_PROJECT_ID = 'demo-project';
const DEMO_USER_ID = 'demo-user';

export const App: React.FC = () => {
  const manifest = useMemo(() => {
    const m = new WorkspaceManifest(DEMO_PROJECT_ID);
    if (m.listActiveFiles().length === 0) {
      m.createFile({ fileId: 'file-app', path: 'src/App.tsx', actorId: DEMO_USER_ID });
      m.createFile({ fileId: 'file-api', path: 'src/api.ts', actorId: DEMO_USER_ID });
    }
    return m;
  }, []);

  const registry = useMemo(() => new DocumentRegistry(), []);
  const journal = useMemo(() => new ConflictJournal(), []);

  const [files, setFiles] = useState<FileRecord[]>(() => manifest.listActiveFiles());
  const [activeFileId, setActiveFileId] = useState<FileId | null>(files[0]?.fileId ?? null);
  const [isOnline, setIsOnline] = useState<boolean>(
    typeof navigator !== 'undefined' ? navigator.onLine : true,
  );
  const [localPersisted, setLocalPersisted] = useState<boolean>(false);
  const [hasLocalError, setHasLocalError] = useState<boolean>(false);

  React.useEffect(() => {
    const onOnline = () => setIsOnline(true);
    const onOffline = () => setIsOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  const conflicts = journal.listByProject(DEMO_PROJECT_ID);
  const syncState: SyncState = deriveSyncState({
    isOnline,
    hasLocalError,
    hasUnresolvedConflicts: conflicts.some((c) => c.status !== 'resolved'),
    localPersisted,
    pendingUpdates: isOnline ? 0 : 1,
    isSyncing: false,
  });

  const activeEntry = activeFileId
    ? registry.acquireFileDoc(DEMO_TENANT_ID, DEMO_PROJECT_ID, activeFileId)
    : null;

  const handleCreateFile = () => {
    const name = window.prompt('New file path (e.g. src/utils/format.ts):');
    if (!name) return;
    const fileId = crypto.randomUUID();
    manifest.createFile({ fileId, path: name, actorId: DEMO_USER_ID });
    setFiles(manifest.listActiveFiles());
    setActiveFileId(fileId);
  };

  return (
    <div className="workspace-shell">
      <header className="topbar">
        <div className="topbar__brand">OfflineMesh</div>
        <SyncStatusBadge state={syncState} />
      </header>

      <main className="workspace-main">
        <FileExplorer
          files={files}
          activeFileId={activeFileId}
          onSelectFile={setActiveFileId}
          onCreateFile={handleCreateFile}
        />

        <section className="editor-pane">
          {activeEntry ? (
            <CodeEditor
              docName={activeEntry.roomName}
              doc={activeEntry.doc}
              onLocalPersisted={() => setLocalPersisted(true)}
              onLocalError={() => setHasLocalError(true)}
            />
          ) : (
            <div className="empty-state">Select or create a file to begin editing.</div>
          )}
          <ConflictPanel
            conflicts={conflicts}
            getSnapshot={(ref) => journal.getSnapshot(ref)}
            onResolve={(id, strategy) => journal.resolveConflict(id, strategy, DEMO_USER_ID)}
          />
        </section>
      </main>
    </div>
  );
};
