import React from 'react';
import { SyncState } from '@offlinemesh/contracts';
import { getLanguageLabel } from '../adapters/languageSupport';
import { ConnectionStatus, CursorPosition } from '../types/ide';
import {
  CloudCheckIcon,
  GitConflictIcon,
  HardDriveIcon,
  UsersIcon,
  WifiIcon,
  WifiOffIcon,
} from './Icons';

export interface StatusBarProps {
  connectionStatus: ConnectionStatus;
  syncState: SyncState;
  localPersisted: boolean;
  serverPersisted: boolean;
  pendingUpdates: number;
  activeLanguageId?: string;
  cursorPosition: CursorPosition;
  openConflictCount: number;
  collaboratorCount: number;
  onOpenConflicts: () => void;
  onOpenCollaboration: () => void;
}

export const StatusBar: React.FC<StatusBarProps> = ({
  connectionStatus,
  syncState,
  localPersisted,
  serverPersisted,
  pendingUpdates,
  activeLanguageId,
  cursorPosition,
  openConflictCount,
  collaboratorCount,
  onOpenConflicts,
  onOpenCollaboration,
}) => {
  const localLabel = localPersisted ? 'Saved locally' : 'Local cache ready';
  const cloudLabel =
    connectionStatus === 'offline'
      ? pendingUpdates > 0
        ? `Offline (${pendingUpdates} pending)`
        : 'Offline'
      : serverPersisted
        ? 'Cloud synced'
        : syncState === 'syncing'
          ? 'Syncing…'
          : 'Awaiting server ack';

  return (
    <footer className="status-bar" aria-label="Editor status">
      <div className="status-bar__group">
        <span className={`status-item status-item--${connectionStatus}`}>
          {connectionStatus === 'offline' ? <WifiOffIcon size={12} /> : <WifiIcon size={12} />}
          <span>
            {connectionStatus === 'online'
              ? 'Online'
              : connectionStatus === 'reconnecting'
                ? 'Reconnecting'
                : 'Offline'}
          </span>
        </span>

        <span className="status-item" title="Local IndexedDB persistence state">
          <HardDriveIcon size={12} />
          <span>{localLabel}</span>
        </span>

        <span className="status-item" title="Durable team server sync state">
          <CloudCheckIcon size={12} />
          <span>{cloudLabel}</span>
        </span>

        <button
          type="button"
          className={`status-item status-item--btn ${openConflictCount > 0 ? 'status-item--danger' : ''}`}
          onClick={onOpenConflicts}
          title="Open conflict review panel"
        >
          <GitConflictIcon size={12} />
          <span>{openConflictCount} conflicts</span>
        </button>

        <button
          type="button"
          className="status-item status-item--btn"
          onClick={onOpenCollaboration}
          title="Open collaborators panel"
        >
          <UsersIcon size={12} />
          <span>{collaboratorCount}</span>
        </button>
      </div>

      <div className="status-bar__group">
        <span className="status-item">
          Ln {cursorPosition.line}, Col {cursorPosition.column}
          {cursorPosition.selectionLength > 0 ? ` (${cursorPosition.selectionLength} sel)` : ''}
        </span>
        <span className="status-item">UTF-8</span>
        <span className="status-item">{getLanguageLabel(activeLanguageId ?? 'plaintext')}</span>
      </div>
    </footer>
  );
};
