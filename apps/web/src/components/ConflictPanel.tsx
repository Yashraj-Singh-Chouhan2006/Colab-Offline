import React from 'react';
import { ConflictId, ResolutionStrategy } from '@offlinemesh/contracts';
import {
  ConflictReport,
  filterOpenConflicts,
  getConflictKindLabel,
} from '../adapters/conflictAdapter';
import { CheckCircleIcon, GitConflictIcon } from './Icons';
import { EmptyState } from './StateViews';

export interface ConflictPanelProps {
  reports: ConflictReport[];
  onResolve: (conflictId: ConflictId, strategy: ResolutionStrategy) => void;
  onSelectFile?: (fileId: string) => void;
  showEmptyState?: boolean;
}

export const ConflictPanel: React.FC<ConflictPanelProps> = ({
  reports,
  onResolve,
  onSelectFile,
  showEmptyState = true,
}) => {
  const openReports = filterOpenConflicts(reports);
  const resolvedCount = reports.length - openReports.length;

  if (openReports.length === 0) {
    if (!showEmptyState) return null;
    return (
      <section className="conflict-panel" aria-label="Conflict review">
        <div className="conflict-panel__header">
          <div className="conflict-panel__title">
            <GitConflictIcon size={15} />
            <span>Conflict Review</span>
          </div>
          {resolvedCount > 0 && (
            <span className="pill pill--success">{resolvedCount} resolved</span>
          )}
        </div>
        <EmptyState
          icon={<CheckCircleIcon size={26} />}
          title="No unresolved conflicts"
          description="Incoming ConflictReport objects from @offlinemesh/conflict-engine will appear here for explicit human review."
        />
      </section>
    );
  }

  return (
    <section className="conflict-panel" aria-label="Conflict recovery">
      <div className="conflict-panel__header">
        <div className="conflict-panel__title">
          <GitConflictIcon size={15} />
          <span>Changes Need Review ({openReports.length})</span>
        </div>
        {resolvedCount > 0 && (
          <span className="pill pill--success">{resolvedCount} resolved</span>
        )}
      </div>

      <div className="conflict-list">
        {openReports.map((report) => (
          <article
            key={report.conflictId}
            className={`conflict-card conflict-card--${report.severity}`}
          >
            <header className="conflict-card__header">
              <div>
                <span className={`severity-badge severity-badge--${report.severity}`}>
                  {report.severity.toUpperCase()}
                </span>
                <strong className="conflict-card__kind">
                  {getConflictKindLabel(report.conflictKind)}
                </strong>
                <span className="conflict-card__summary">{report.summary}</span>
              </div>
              <div className="conflict-card__meta">
                {onSelectFile ? (
                  <button
                    type="button"
                    className="link-btn"
                    onClick={() => onSelectFile(report.fileId)}
                  >
                    {report.filePath ?? `File ${report.fileId.slice(0, 8)}`}
                  </button>
                ) : (
                  <span>{report.filePath ?? `File ${report.fileId.slice(0, 8)}`}</span>
                )}
                <span className="muted">detector {report.detectorVersion}</span>
                {report.confidence !== undefined && (
                  <span className="muted">{Math.round(report.confidence * 100)}% confidence</span>
                )}
              </div>
            </header>

            {report.evidence.length > 0 && (
              <ul className="conflict-card__evidence">
                {report.evidence.map((item, idx) => (
                  <li key={idx}>{item}</li>
                ))}
              </ul>
            )}

            <div
              className={`conflict-card__snapshots ${
                report.mergedContent !== null ? 'conflict-card__snapshots--four' : ''
              }`}
            >
              <div className="snapshot-box">
                <h4>Base</h4>
                <pre>{report.baseContent ?? '(unavailable)'}</pre>
              </div>
              <div className="snapshot-box snapshot-box--local">
                <h4>Local</h4>
                <pre>{report.localContent ?? '(unavailable)'}</pre>
              </div>
              <div className="snapshot-box snapshot-box--remote">
                <h4>Remote</h4>
                <pre>{report.remoteContent ?? '(unavailable)'}</pre>
              </div>
              {report.mergedContent !== null && (
                <div className="snapshot-box snapshot-box--merged">
                  <h4>Proposed Merge</h4>
                  <pre>{report.mergedContent}</pre>
                </div>
              )}
            </div>

            <footer className="conflict-card__actions">
              <button
                type="button"
                className="btn btn--secondary btn--xs"
                onClick={() => onResolve(report.conflictId, 'keep_local')}
              >
                Keep Local
              </button>
              <button
                type="button"
                className="btn btn--secondary btn--xs"
                onClick={() => onResolve(report.conflictId, 'keep_remote')}
              >
                Keep Remote
              </button>
              <button
                type="button"
                className="btn btn--primary btn--xs"
                onClick={() => onResolve(report.conflictId, 'manual_merge')}
              >
                Manual Merge
              </button>
              <button
                type="button"
                className="btn btn--ghost btn--xs"
                onClick={() => onResolve(report.conflictId, 'keep_both')}
              >
                Keep Both
              </button>
            </footer>
          </article>
        ))}
      </div>
    </section>
  );
};
