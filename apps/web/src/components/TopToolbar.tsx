import React from 'react';
import { ProjectId, SyncState } from '@offlinemesh/contracts';
import { CachedProjectEntry, CollaboratorPresence, ConnectionStatus } from '../types/ide';
import { SyncStatusBadge } from './SyncStatusBadge';
import {
  GitConflictIcon,
  PanelBottomIcon,
  PanelLeftIcon,
  RefreshIcon,
  WifiIcon,
  WifiOffIcon,
} from './Icons';

export interface TopToolbarProps {
  projects: CachedProjectEntry[];
  activeProjectId: ProjectId;
  onSelectProject: (projectId: ProjectId) => void;
  syncState: SyncState;
  connectionStatus: ConnectionStatus;
  onRetryConnection: () => void;
  collaborators: CollaboratorPresence[];
  openConflictCount: number;
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  bottomPanelOpen: boolean;
  onToggleBottomPanel: () => void;
  conflictPanelOpen: boolean;
  onToggleConflictPanel: () => void;
}

export const TopToolbar: React.FC<TopToolbarProps> = ({
  projects,
  activeProjectId,
  onSelectProject,
  syncState,
  connectionStatus,
  onRetryConnection,
  collaborators,
  openConflictCount,
  sidebarOpen,
  onToggleSidebar,
  bottomPanelOpen,
  onToggleBottomPanel,
  conflictPanelOpen,
  onToggleConflictPanel,
}) => {
  return (
    <header className="topbar">
      <div className="topbar__left">
        <div className="topbar__brand" aria-label="OfflineMesh IDE">
          <span className="topbar__logo" aria-hidden="true">
            OM
          </span>
          <span className="topbar__title">OfflineMesh</span>
        </div>

        <span className="topbar__divider" aria-hidden="true" />

        <label className="project-selector" aria-label="Active project">
          <select
            value={activeProjectId}
            onChange={(e) => onSelectProject(e.target.value)}
            className="project-selector__select"
          >
            {projects.map((p) => (
              <option key={p.projectId} value={p.projectId}>
                {p.name}
                {p.isAvailableOffline ? ' (Cached)' : ''}
              </option>
            ))}
          </select>
        </label>
      </div>

      <div className="topbar__center">
        <SyncStatusBadge state={syncState} />
        <button
          type="button"
          className={`conn-pill conn-pill--${connectionStatus}`}
          onClick={onRetryConnection}
          title={
            connectionStatus === 'online'
              ? 'Connected — click to check sync'
              : connectionStatus === 'reconnecting'
                ? 'Reconnecting…'
                : 'Offline — click to retry'
          }
        >
          {connectionStatus === 'offline' ? (
            <WifiOffIcon size={13} />
          ) : connectionStatus === 'reconnecting' ? (
            <RefreshIcon size={13} className="spin" />
          ) : (
            <WifiIcon size={13} />
          )}
          <span>
            {connectionStatus === 'online'
              ? 'Online'
              : connectionStatus === 'reconnecting'
                ? 'Reconnecting'
                : 'Offline'}
          </span>
        </button>
      </div>

      <div className="topbar__right">
        <div className="avatar-stack" aria-label={`${collaborators.length} active collaborators`}>
          {collaborators.slice(0, 4).map((c) => (
            <span
              key={c.clientId}
              className="avatar"
              style={{ backgroundColor: c.color }}
              title={`${c.name}${c.isLocal ? ' (You)' : ''}`}
            >
              {c.name.slice(0, 2).toUpperCase()}
            </span>
          ))}
          {collaborators.length > 4 && (
            <span className="avatar avatar--more">+{collaborators.length - 4}</span>
          )}
        </div>

        <button
          type="button"
          className={`icon-btn ${conflictPanelOpen ? 'is-active' : ''} ${
            openConflictCount > 0 ? 'icon-btn--danger' : ''
          }`}
          onClick={onToggleConflictPanel}
          aria-label="Toggle conflict review panel"
          title="Conflict Review"
        >
          <GitConflictIcon size={15} />
          {openConflictCount > 0 && <span className="badge-count">{openConflictCount}</span>}
        </button>

        <button
          type="button"
          className={`icon-btn ${sidebarOpen ? 'is-active' : ''}`}
          onClick={onToggleSidebar}
          aria-label="Toggle explorer sidebar"
          title="Toggle Sidebar"
        >
          <PanelLeftIcon size={15} />
        </button>

        <button
          type="button"
          className={`icon-btn ${bottomPanelOpen ? 'is-active' : ''}`}
          onClick={onToggleBottomPanel}
          aria-label="Toggle bottom panel"
          title="Toggle Bottom Panel"
        >
          <PanelBottomIcon size={15} />
        </button>
      </div>
    </header>
  );
};
