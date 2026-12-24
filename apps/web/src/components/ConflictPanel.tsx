import React, { useState } from 'react';
import { ConflictRecord, FileRecord, ResolutionStrategy } from '@offlinemesh/contracts';

export interface ConflictPanelProps {
  conflicts: ConflictRecord[];
  files?: FileRecord[];
  getSnapshot: (ref: string) => string | undefined;
  onResolve: (conflictId: string, strategy: ResolutionStrategy) => void;
}

const POWDER_PARTICLES = Array.from({ length: 18 }, (_, i) => i);

interface DiffLine {
  lineNumber: number;
  text: string;
  kind: 'same' | 'removed' | 'added';
}

function computeSideBySideDiff(
  localText: string,
  remoteText: string,
): { localLines: DiffLine[]; remoteLines: DiffLine[]; addedCount: number; removedCount: number } {
  const a = localText.split('\n');
  const b = remoteText.split('\n');
  const m = a.length;
  const n = b.length;

  // Guard for very large files: fall back to simple set-based line comparison.
  if (m * n > 250000) {
    const aSet = new Set(a);
    const bSet = new Set(b);
    let removedCount = 0;
    let addedCount = 0;
    const localLines: DiffLine[] = a.map((text, idx) => {
      const removed = !bSet.has(text);
      if (removed) removedCount += 1;
      return { lineNumber: idx + 1, text, kind: removed ? 'removed' : 'same' };
    });
    const remoteLines: DiffLine[] = b.map((text, idx) => {
      const added = !aSet.has(text);
      if (added) addedCount += 1;
      return { lineNumber: idx + 1, text, kind: added ? 'added' : 'same' };
    });
    return { localLines, remoteLines, addedCount, removedCount };
  }

  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i][j] =
        a[i] === b[j] ? 1 + dp[i + 1][j + 1] : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const localLines: DiffLine[] = [];
  const remoteLines: DiffLine[] = [];
  let i = 0;
  let j = 0;
  let removedCount = 0;
  let addedCount = 0;

  while (i < m && j < n) {
    if (a[i] === b[j]) {
      localLines.push({ lineNumber: i + 1, text: a[i], kind: 'same' });
      remoteLines.push({ lineNumber: j + 1, text: b[j], kind: 'same' });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      localLines.push({ lineNumber: i + 1, text: a[i], kind: 'removed' });
      removedCount += 1;
      i += 1;
    } else {
      remoteLines.push({ lineNumber: j + 1, text: b[j], kind: 'added' });
      addedCount += 1;
      j += 1;
    }
  }
  while (i < m) {
    localLines.push({ lineNumber: i + 1, text: a[i], kind: 'removed' });
    removedCount += 1;
    i += 1;
  }
  while (j < n) {
    remoteLines.push({ lineNumber: j + 1, text: b[j], kind: 'added' });
    addedCount += 1;
    j += 1;
  }

  return { localLines, remoteLines, addedCount, removedCount };
}

export const ConflictPanel: React.FC<ConflictPanelProps> = ({
  conflicts,
  files = [],
  getSnapshot,
  onResolve,
}) => {
  const [isOpen, setIsOpen] = useState(false);
  const [pastingId, setPastingId] = useState<string | null>(null);
  const [showCombinedFor, setShowCombinedFor] = useState<Record<string, boolean>>({});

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
          <span className="med-capsule-pill__seam" />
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
    <div
      className="med-capsule-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Offline Sync Capsule"
      onClick={() => {
        if (!pastingId) setIsOpen(false);
      }}
    >
      <section
        className={`med-capsule-modal${pastingId ? ' med-capsule-modal--pasting' : ''}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="med-capsule-split" aria-hidden="true">
          <div className="med-capsule-split__shells">
            <span className="med-capsule-split__half med-capsule-split__half--left" />
            <span className="med-capsule-split__half med-capsule-split__half--right" />
          </div>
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

        <header className="med-capsule-modal__header">
          <div>
            <span className="sync-capsule__badge">SYNC CAPSULE</span>
            <h2>Offline Changes Ready for Review ({openConflicts.length})</h2>
          </div>
          <button
            type="button"
            className="secondary-button"
            disabled={Boolean(pastingId)}
            onClick={() => setIsOpen(false)}
            title="Minimize back into capsule"
          >
            Minimize
          </button>
        </header>

        <div className="med-capsule-modal__body">
          {openConflicts.map((c) => {
            const isPasting = pastingId === c.conflictId;
            const showCombined = Boolean(showCombinedFor[c.conflictId]);
            const localText = getSnapshot(c.localContentRef) ?? '';
            const remoteText = getSnapshot(c.remoteContentRef) ?? '';
            const { localLines, remoteLines, addedCount, removedCount } = computeSideBySideDiff(
              localText,
              remoteText,
            );
            return (
              <div
                key={c.conflictId}
                className={`med-capsule-card${isPasting ? ' med-capsule-card--pasting' : ''}`}
              >
                <div className="med-capsule-card__top">
                  <div className="conflict-card__meta">
                    <strong>{fileNameFor(c.fileId)}</strong> —{' '}
                    <span>{c.evidence?.[0] ?? c.conflictKind}</span>
                    <span className="med-diff-summary">
                      <span className="med-diff-summary__add">+{addedCount}</span>
                      <span className="med-diff-summary__del">-{removedCount}</span>
                    </span>
                  </div>
                  <button
                    type="button"
                    className="secondary-button med-capsule-toggle-btn"
                    onClick={() =>
                      setShowCombinedFor((prev) => ({
                        ...prev,
                        [c.conflictId]: !prev[c.conflictId],
                      }))
                    }
                  >
                    {showCombined ? 'Hide Combined' : 'Preview Combined'}
                  </button>
                </div>

                <div className="med-capsule-diff-grid">
                  <div className="med-capsule-pane">
                    <h4>Current (Your File)</h4>
                    <div className="med-diff-code" role="region" aria-label="Current file diff">
                      {localLines.map((line) => (
                        <div
                          key={`l-${line.lineNumber}`}
                          className={`med-diff-line med-diff-line--${line.kind}`}
                        >
                          <span className="med-diff-ln">{line.lineNumber}</span>
                          <span className="med-diff-sign">
                            {line.kind === 'removed' ? '-' : ' '}
                          </span>
                          <span className="med-diff-text">{line.text || ' '}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                  <div className="med-capsule-pane med-capsule-pane--powder">
                    <h4>Incoming (Offline Peer)</h4>
                    <div className="med-diff-code" role="region" aria-label="Incoming file diff">
                      {remoteLines.map((line) => (
                        <div
                          key={`r-${line.lineNumber}`}
                          className={`med-diff-line med-diff-line--${line.kind}`}
                        >
                          <span className="med-diff-ln">{line.lineNumber}</span>
                          <span className="med-diff-sign">
                            {line.kind === 'added' ? '+' : ' '}
                          </span>
                          <span className="med-diff-text">{line.text || ' '}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>

                {showCombined && (
                  <div className="med-capsule-pane med-capsule-pane--combined">
                    <h4>Combined Preview</h4>
                    <pre>{getSnapshot(c.mergedContentRef ?? '') ?? '(unavailable)'}</pre>
                  </div>
                )}

                <div className="med-capsule-card__actions">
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
        </div>
      </section>
    </div>
  );
};
