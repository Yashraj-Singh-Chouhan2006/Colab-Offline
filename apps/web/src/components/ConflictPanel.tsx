import React from 'react';
import { ConflictRecord, FileRecord, ResolutionStrategy } from '@offlinemesh/contracts';

export interface ConflictPanelProps {
  conflicts: ConflictRecord[];
  files?: FileRecord[];
  getSnapshot: (ref: string) => string | undefined;
  onResolve: (conflictId: string, strategy: ResolutionStrategy) => void;
}

export const ConflictPanel: React.FC<ConflictPanelProps> = ({
  conflicts,
  files = [],
  getSnapshot,
  onResolve,
}) => {
  const openConflicts = conflicts.filter((c) => c.status !== 'resolved');
  if (openConflicts.length === 0) return null;

  const fileNameFor = (fileId: string): string =>
    files.find((f) => f.fileId === fileId)?.path ?? fileId;

  return (
    <section className="conflict-panel sync-capsule" aria-label="Offline Sync Capsule">
      <div className="sync-capsule__header">
        <div>
          <span className="sync-capsule__badge">SYNC CAPSULE</span>
          <h2>Offline Changes Ready for Review ({openConflicts.length})</h2>
        </div>
      </div>
      {openConflicts.map((c) => (
        <div key={c.conflictId} className="conflict-card">
          <div className="conflict-card__meta">
            <strong>{fileNameFor(c.fileId)}</strong> —{' '}
            <span>{c.evidence?.[0] ?? c.conflictKind}</span>
          </div>
          <div className="conflict-card__snapshots">
            <div>
              <h4>Current (Your File)</h4>
              <pre>{getSnapshot(c.localContentRef) ?? '(unavailable)'}</pre>
            </div>
            <div>
              <h4>Incoming (Offline Peer)</h4>
              <pre>{getSnapshot(c.remoteContentRef) ?? '(unavailable)'}</pre>
            </div>
            <div>
              <h4>Combined Preview</h4>
              <pre>{getSnapshot(c.mergedContentRef ?? '') ?? '(unavailable)'}</pre>
            </div>
          </div>
          <div className="conflict-card__actions">
            <button
              type="button"
              className="secondary-button"
              onClick={() => onResolve(c.conflictId, 'keep_local')}
            >
              Keep Current
            </button>
            <button
              type="button"
              className="primary-button"
              onClick={() => onResolve(c.conflictId, 'keep_remote')}
            >
              Overwrite with Incoming
            </button>
            <button
              type="button"
              className="secondary-button"
              onClick={() => onResolve(c.conflictId, 'keep_both')}
            >
              Add Both
            </button>
            <button
              type="button"
              className="secondary-button"
              onClick={() => onResolve(c.conflictId, 'manual_merge')}
            >
              Use Combined
            </button>
          </div>
        </div>
      ))}
    </section>
  );
};
