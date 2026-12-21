import React, { useMemo, useState } from 'react';
import { CollaborativeAwareness, detectLanguageId } from './adapters';
import {
  ActivityBar,
  BottomPanel,
  CodeEditor,
  CollaborationPanel,
  ConflictPanel,
  EditorTabs,
  EmptyState,
  ErrorBoundary,
  ErrorState,
  FileExplorer,
  LoadingState,
  ReconnectingBanner,
  StatusBar,
  SyncInfoPanel,
  TopToolbar,
} from './components';
import { pickPresenceColor, useCollaboration, useWorkspace } from './hooks';
import { ActivityView } from './types/ide';

export const App: React.FC = () => {
  const workspace = useWorkspace();
  const [awareness, setAwareness] = useState<CollaborativeAwareness | null>(null);
  const [searchBarOpen, setSearchBarOpen] = useState(false);

  const localUser = useMemo(
    () => ({
      userId: workspace.userId,
      name: workspace.userName,
      color: pickPresenceColor(workspace.userId),
    }),
    [workspace.userId, workspace.userName],
  );

  const collaborators = useCollaboration({
    awareness,
    localUser,
    activeFileId: workspace.activeFileId,
  });

  const handleSelectActivity = (view: ActivityView) => {
    if (view === 'search') {
      setSearchBarOpen(true);
      workspace.setActiveActivity('explorer');
      if (!workspace.sidebarOpen) workspace.setSidebarOpen(true);
      return;
    }

    if (view === 'conflicts') {
      workspace.setConflictPanelOpen(true);
      workspace.setActiveActivity('conflicts');
      return;
    }

    if (workspace.sidebarOpen && workspace.activeActivity === view) {
      workspace.setSidebarOpen(false);
    } else {
      workspace.setActiveActivity(view);
      workspace.setSidebarOpen(true);
    }
  };

  const activeLanguageId = workspace.activeFile
    ? detectLanguageId(workspace.activeFile.path)
    : undefined;

  const apiBaseUrl =
    typeof import.meta !== 'undefined' && import.meta.env?.VITE_API_URL
      ? String(import.meta.env.VITE_API_URL)
      : 'http://localhost:4000';

  return (
    <div className="ide-shell">
      <TopToolbar
        projects={workspace.projects}
        activeProjectId={workspace.activeProjectId}
        onSelectProject={workspace.selectProject}
        syncState={workspace.syncState}
        connectionStatus={workspace.connectionStatus}
        onRetryConnection={workspace.retryConnection}
        collaborators={collaborators}
        openConflictCount={workspace.openConflicts.length}
        sidebarOpen={workspace.sidebarOpen}
        onToggleSidebar={() => workspace.setSidebarOpen((v) => !v)}
        bottomPanelOpen={workspace.bottomPanelOpen}
        onToggleBottomPanel={() => workspace.setBottomPanelOpen((v) => !v)}
        conflictPanelOpen={workspace.conflictPanelOpen}
        onToggleConflictPanel={() => workspace.setConflictPanelOpen((v) => !v)}
      />

      {workspace.connectionStatus === 'reconnecting' && (
        <ReconnectingBanner onRetry={workspace.retryConnection} />
      )}

      {workspace.errorMessage && (
        <div className="global-error-bar" role="alert">
          <span>{workspace.errorMessage}</span>
          <button
            type="button"
            className="btn btn--ghost btn--xs"
            onClick={() => workspace.setErrorMessage(null)}
          >
            Dismiss
          </button>
        </div>
      )}

      <div className="ide-body">
        <ActivityBar
          activeView={workspace.activeActivity}
          sidebarOpen={workspace.sidebarOpen}
          conflictCount={workspace.openConflicts.length}
          collaboratorCount={collaborators.length}
          onSelectView={handleSelectActivity}
        />

        {workspace.sidebarOpen && (
          <div className="ide-sidebar">
            {workspace.activeActivity === 'collaboration' ? (
              <CollaborationPanel
                collaborators={collaborators}
                files={workspace.files}
                isOnline={workspace.isOnline}
                usingNativeCrdtApi={workspace.usingNativeCrdtApi}
              />
            ) : workspace.activeActivity === 'settings' ? (
              <SyncInfoPanel
                syncState={workspace.syncState}
                isOnline={workspace.isOnline}
                localPersisted={workspace.localPersisted}
                serverPersisted={workspace.serverPersisted}
                lastLocalSaveAt={workspace.lastLocalSaveAt}
                lastServerSyncAt={workspace.lastServerSyncAt}
                usingNativeCrdtApi={workspace.usingNativeCrdtApi}
                apiBaseUrl={apiBaseUrl}
              />
            ) : (
              <FileExplorer
                files={workspace.files}
                activeFileId={workspace.activeFileId}
                isLoading={workspace.isLoading}
                onSelectFile={workspace.selectFile}
                onCreateFile={workspace.createFile}
                onRenameFile={workspace.renameFile}
                onMoveFile={workspace.moveFile}
                onDeleteFile={workspace.deleteFile}
              />
            )}
          </div>
        )}

        <main className="ide-main">
          <div className="ide-editor-area">
            <EditorTabs
              tabs={workspace.tabs}
              files={workspace.files}
              activeFileId={workspace.activeFileId}
              onSelectTab={workspace.selectFile}
              onCloseTab={workspace.closeTab}
              onTogglePinTab={workspace.togglePinTab}
            />

            <div className="ide-editor-canvas">
              <ErrorBoundary fallbackTitle="Code editor encountered an error">
                {workspace.isLoading ? (
                  <LoadingState label="Opening workspace…" />
                ) : workspace.activeFile ? (
                  <CodeEditor
                    tenantId={workspace.tenantId}
                    projectId={workspace.activeProjectId}
                    fileId={workspace.activeFile.fileId}
                    filePath={workspace.activeFile.path}
                    languageId={workspace.activeFile.languageId}
                    user={localUser}
                    openCollaborativeFile={workspace.openCollaborativeFile}
                    onLocalPersisted={workspace.handleLocalPersisted}
                    onLocalError={workspace.handleLocalError}
                    onDocumentEdited={workspace.handleDocumentEdited}
                    onCursorChange={workspace.setCursorPosition}
                    onAwarenessReady={setAwareness}
                    searchBarOpen={searchBarOpen}
                    onSearchBarOpenChange={setSearchBarOpen}
                  />
                ) : workspace.errorMessage ? (
                  <ErrorState
                    message={workspace.errorMessage}
                    onRetry={() => workspace.setErrorMessage(null)}
                  />
                ) : (
                  <EmptyState
                    title="No file open"
                    description="Select a file from the explorer or create a new source file. Your work is automatically persisted locally for offline editing."
                    actionLabel="Create src/index.ts"
                    onAction={() => {
                      void workspace.createFile('src/index.ts');
                    }}
                  />
                )}
              </ErrorBoundary>
            </div>

            {workspace.conflictPanelOpen && (
              <ConflictPanel
                reports={workspace.conflictReports}
                onResolve={(id, strategy) => {
                  void workspace.resolveConflict(id, strategy);
                }}
                onSelectFile={workspace.selectFile}
                showEmptyState
              />
            )}
          </div>

          {workspace.bottomPanelOpen && (
            <BottomPanel
              activeTab={workspace.bottomPanelTab}
              onSelectTab={workspace.setBottomPanelTab}
              onClose={() => workspace.setBottomPanelOpen(false)}
              logs={workspace.logs}
              onClearLogs={workspace.clearLogs}
              conflicts={workspace.conflictReports}
              isOnline={workspace.isOnline}
              onSelectFile={workspace.selectFile}
            />
          )}
        </main>
      </div>

      <StatusBar
        connectionStatus={workspace.connectionStatus}
        syncState={workspace.syncState}
        localPersisted={workspace.localPersisted}
        serverPersisted={workspace.serverPersisted}
        pendingUpdates={workspace.pendingUpdates}
        activeLanguageId={activeLanguageId}
        cursorPosition={workspace.cursorPosition}
        openConflictCount={workspace.openConflicts.length}
        collaboratorCount={collaborators.length}
        onOpenConflicts={() => workspace.setConflictPanelOpen(true)}
        onOpenCollaboration={() => {
          workspace.setActiveActivity('collaboration');
          workspace.setSidebarOpen(true);
        }}
      />
    </div>
  );
};
