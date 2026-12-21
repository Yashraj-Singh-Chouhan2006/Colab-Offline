import React from 'react';
import { ConflictRecord, ResolutionStrategy } from '@offlinemesh/shared-types';

export interface ConflictPanelProps {
  conflicts: ConflictRecord[];
  getSnapshot: (ref: string) => string | undefined;
  onResolve: (conflictId: string, strategy: ResolutionStrategy) => void;
}

export const ConflictPanel: React.FC<ConflictPanelProps> = ({
  conflicts,
  getSnapshot,
  onResolve,
}) => {
  const openConflicts = conflicts.filter((c) => c.status !== 'resolved');
  if (openConflicts.length === 0) return null;

  return (
    <section className="conflict-panel" aria-label="Conflict recovery">
      <h2>Changes Need Review ({openConflicts.length})</h2>
      {openConflicts.map((c) => (
        <div key={c.conflictId} className="conflict-card">
          <div className="conflict-card__meta">
            <strong>{c.conflictKind}</strong> — File {c.fileId}
          </div>
          <div className="conflict-card__snapshots">
            <div>
              <h4>Base</h4>
              <pre>{getSnapshot(c.baseContentRef) ?? '(unavailable)'}</pre>
            </div>
            <div>
              <h4>Local</h4>
              <pre>{getSnapshot(c.localContentRef) ?? '(unavailable)'}</pre>
            </div>
            <div>
              <h4>Remote</h4>
              <pre>{getSnapshot(c.remoteContentRef) ?? '(unavailable)'}</pre>
            </div>
          </div>
          <div className="conflict-card__actions">
            <button type="button" onClick={() => onResolve(c.conflictId, 'keep_local')}>
              Keep Local
            </button>
            <button type="button" onClick={() => onResolve(c.conflictId, 'keep_remote')}>
              Keep Remote
            </button>
            <button type="button" onClick={() => onResolve(c.conflictId, 'manual_merge')}>
              Manual Merge
            </button>
            <button type="button" onClick={() => onResolve(c.conflictId, 'keep_both')}>
              Keep Both
            </button>
          </div>
        </div>
      ))}
    </section>
  );
};
