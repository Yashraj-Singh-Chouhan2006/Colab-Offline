import React, { useState } from 'react';
import { ConflictRecord, FileRecord, ResolutionStrategy } from '@offlinemesh/contracts';

export interface ConflictPanelProps {
  conflicts: ConflictRecord[];
  files?: FileRecord[];
  getSnapshot: (ref: string) => string | undefined;
  onResolve: (conflictId: string, strategy: ResolutionStrategy) => void;
}

const POWDER_PARTICLES = Array.from({ length: 14 }, (_, i) => i);

export const ConflictPanel: React.FC<ConflictPanelProps> = ({
  conflicts,
  files = [],
  getSnapshot,
  onResolve,
}) => {
  const [isOpen, setIsOpen] = useState(false);
  const [pastingId, setPastingId] = useState<string | null>(null);

  const openConflicts = conflicts.filter((c) => c.status !== 'resolved');
  if (openConflicts.length === 0) return null;

  const fileNameFor = (fileId: string): string =>
    files.find((f) => f.fileId === fileId)?.path ?? fileId;

  const handleApprove = (conflictId: string, strategy: ResolutionStrategy): void => {
    setPastingId(conflictId);
    window.setTimeout(() => {
      setPastingId(null);
      onResolve(conflictId, strategy);
    }, 520);
  };

  if (!isOpen) {
    return (
      <div className="med-capsule-dock" aria-label="Offline Sync Capsule">
        <button
          type="button"
          className="med-capsule-pill"
          onClick={() => setIsOpen(true)}
          title="Click to open Sync Capsule and review offline changes"
        >
          <span className="med-capsule-pill__left" />
          <span className="med-capsule-pill__right" />
          <span className="med-capsule-pill__gloss" />
          <span className="med-capsule-pill__label">
            Sync Capsule <strong>{openConflicts.length}</strong>
          </span>
        </button>
      </div>
    );
  }

  return (
    <section
      className={`conflict-panel sync-capsule sync-capsule--open${pastingId ? ' sync-capsule--pasting' : ''}`}
      aria-label="Offline Sync Capsule"
    >
      <div className="med-capsule-split" aria-hidden="true">
        <span className="med-capsule-split__half med-capsule-split__half--left" />
        <span className="med-capsule-split__half med-capsule-split__half--right" />
        <div className="med-capsule-powder">
          {POWDER_PARTICLES.map((idx) => (
            <span
              key={idx}
              className="med-capsule-powder__grain"
              style={{ '--grain-i': idx } as React.CSSProperties}
            />
          ))}
        </div>
      </div>

      <div className="sync-capsule__header">
        <div>
          <span className="sync-capsule__badge">MEDICAL SYNC CAPSULE</span>
          <h2>Offline Changes Ready for Review ({openConflicts.length})</h2>
        </div>
        <button
          type="button"
          className="secondary-button"
          onClick={() => setIsOpen(false)}
          title="Minimize back into capsule"
        >
          Close Capsule
        </button>
      </div>
      {openConflicts.map((c) => {
        const isPasting = pastingId === c.conflictId;
        return (
          <div
            key={c.conflictId}
            className={`conflict-card${isPasting ? ' conflict-card--pasting' : ''}`}
          >
            <div className="conflict-card__meta">
              <strong>{fileNameFor(c.fileId)}</strong> —{' '}
              <span>{c.evidence?.[0] ?? c.conflictKind}</span>
            </div>
            <div className="conflict-card__snapshots">
              <div>
                <h4>Current (Your File)</h4>
                <pre>{getSnapshot(c.localContentRef) ?? '(unavailable)'}</pre>
              </div>
              <div className="conflict-card__powder-target">
                <h4>Incoming (Offline Peer Powder)</h4>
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
                disabled={Boolean(pastingId)}
                onClick={() => handleApprove(c.conflictId, 'keep_local')}
              >
                Keep Current
              </button>
              <button
                type="button"
                className="primary-button"
                disabled={Boolean(pastingId)}
                onClick={() => handleApprove(c.conflictId, 'keep_remote')}
              >
                {isPasting ? 'Pasting Powder…' : 'Overwrite with Incoming'}
              </button>
              <button
                type="button"
                className="secondary-button"
                disabled={Boolean(pastingId)}
                onClick={() => handleApprove(c.conflictId, 'keep_both')}
              >
                Add Both
              </button>
              <button
                type="button"
                className="secondary-button"
                disabled={Boolean(pastingId)}
                onClick={() => handleApprove(c.conflictId, 'manual_merge')}
              >
                Use Combined
              </button>
            </div>
          </div>
        );
      })}
    </section>
  );
};
