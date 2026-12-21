import React from 'react';
import { FileRecord } from '@offlinemesh/contracts';
import { CollaboratorPresence } from '../types/ide';
import { getBaseName } from '../utils/fileTree';
import { UsersIcon } from './Icons';

export interface CollaborationPanelProps {
  collaborators: CollaboratorPresence[];
  files: FileRecord[];
  isOnline: boolean;
  usingNativeCrdtApi: boolean;
}

export const CollaborationPanel: React.FC<CollaborationPanelProps> = ({
  collaborators,
  files,
  isOnline,
  usingNativeCrdtApi,
}) => {
  const fileMap = new Map(files.map((f) => [f.fileId, f]));

  return (
    <aside className="sidebar-panel" aria-label="Active collaborators">
      <div className="sidebar-panel__header">
        <span>COLLABORATORS ({collaborators.length})</span>
      </div>

      <div className="collab-panel__body">
        <div className={`info-banner ${isOnline ? 'info-banner--info' : 'info-banner--warn'}`}>
          {isOnline
            ? usingNativeCrdtApi
              ? 'Live CRDT awareness connected via @offlinemesh/crdt-engine.'
              : 'Waiting for openCollaborativeFile() awareness stream from @offlinemesh/crdt-engine.'
            : 'Offline mode — remote collaborator cursors resume when reconnected.'}
        </div>

        <ul className="collab-list">
          {collaborators.map((c) => {
            const activeFile = c.activeFileId ? fileMap.get(c.activeFileId) : undefined;
            return (
              <li key={c.clientId} className="collab-item">
                <span
                  className="avatar avatar--md"
                  style={{ backgroundColor: c.color }}
                  aria-hidden="true"
                >
                  {c.name.slice(0, 2).toUpperCase()}
                </span>
                <div className="collab-item__meta">
                  <div className="collab-item__name">
                    <span>{c.name}</span>
                    {c.isLocal && <span className="pill">You</span>}
                  </div>
                  <div className="collab-item__detail">
                    {activeFile ? getBaseName(activeFile.path) : 'No file open'}
                    {c.cursorLine !== undefined && c.cursorColumn !== undefined
                      ? ` · Ln ${c.cursorLine}, Col ${c.cursorColumn}`
                      : ''}
                    {c.selectionLength && c.selectionLength > 0
                      ? ` (${c.selectionLength} sel)`
                      : ''}
                  </div>
                </div>
                <span
                  className={`presence-dot presence-dot--${c.status}`}
                  title={c.status}
                  aria-label={c.status}
                />
              </li>
            );
          })}
        </ul>

        {collaborators.length <= 1 && (
          <div className="collab-solo-note">
            <UsersIcon size={18} />
            <p>
              You are currently the only active editor in this room. Collaborators and live
              selections will appear automatically when peers join.
            </p>
          </div>
        )}
      </div>
    </aside>
  );
};
