import React from 'react';
import { SyncState } from '@offlinemesh/contracts';
import { SyncStatusBadge } from './SyncStatusBadge';

export interface SyncInfoPanelProps {
  syncState: SyncState;
  isOnline: boolean;
  localPersisted: boolean;
  serverPersisted: boolean;
  lastLocalSaveAt: string | null;
  lastServerSyncAt: string | null;
  usingNativeCrdtApi: boolean;
  apiBaseUrl: string;
}

export const SyncInfoPanel: React.FC<SyncInfoPanelProps> = ({
  syncState,
  isOnline,
  localPersisted,
  serverPersisted,
  lastLocalSaveAt,
  lastServerSyncAt,
  usingNativeCrdtApi,
  apiBaseUrl,
}) => {
  return (
    <aside className="sidebar-panel" aria-label="Sync and integration status">
      <div className="sidebar-panel__header">
        <span>SYNC &amp; INTEGRATION</span>
      </div>
      <div className="sync-info__body">
        <div className="sync-info__section">
          <h4>Status</h4>
          <SyncStatusBadge state={syncState} />
        </div>

        <div className="sync-info__section">
          <h4>Persistence Layers</h4>
          <dl className="kv-list">
            <dt>Network</dt>
            <dd>{isOnline ? 'Online' : 'Offline'}</dd>
            <dt>IndexedDB</dt>
            <dd>{localPersisted ? 'Persisted' : 'Idle'}</dd>
            <dt>Last local save</dt>
            <dd>{lastLocalSaveAt ? new Date(lastLocalSaveAt).toLocaleTimeString() : '—'}</dd>
            <dt>Server ack</dt>
            <dd>{serverPersisted ? 'Confirmed' : 'Pending'}</dd>
            <dt>Last server sync</dt>
            <dd>{lastServerSyncAt ? new Date(lastServerSyncAt).toLocaleTimeString() : '—'}</dd>
          </dl>
        </div>

        <div className="sync-info__section">
          <h4>Module Adapters</h4>
          <dl className="kv-list">
            <dt>@offlinemesh/crdt-engine</dt>
            <dd>
              {usingNativeCrdtApi
                ? 'openCollaborativeFile()'
                : 'DocumentRegistry bridge'}
            </dd>
            <dt>@offlinemesh/conflict-engine</dt>
            <dd>ConflictReport adapter</dd>
            <dt>API endpoint</dt>
            <dd className="mono">{apiBaseUrl}</dd>
          </dl>
        </div>
      </div>
    </aside>
  );
};
