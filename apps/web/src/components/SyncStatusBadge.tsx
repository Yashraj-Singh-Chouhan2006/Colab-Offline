import React from 'react';
import { SyncState } from '@offlinemesh/contracts';

const STATE_LABELS: Record<SyncState, { text: string; tone: string }> = {
  local_saved: { text: 'Saved on this device', tone: 'neutral' },
  offline_pending: { text: 'Offline — changes waiting to sync', tone: 'warning' },
  syncing: { text: 'Synchronizing changes', tone: 'info' },
  server_persisted: { text: 'Saved to team workspace', tone: 'success' },
  fully_synced: { text: 'All changes synchronized', tone: 'success' },
  conflict_review: { text: 'Changes need review', tone: 'danger' },
  storage_warning: { text: 'Local storage is low / at risk', tone: 'danger' },
  offline_unavailable: { text: 'Not cached on this device', tone: 'warning' },
};

export interface SyncStatusBadgeProps {
  state: SyncState;
}

export const SyncStatusBadge: React.FC<SyncStatusBadgeProps> = ({ state }) => {
  const meta = STATE_LABELS[state];
  return (
    <span className={`sync-badge sync-badge--${meta.tone}`} role="status" aria-live="polite">
      <span className="sync-badge__dot" aria-hidden="true" />
      {meta.text}
    </span>
  );
};
