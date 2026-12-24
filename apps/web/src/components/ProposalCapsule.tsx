import React, { useMemo, useState } from 'react';
import {
  buildPreviewLines,
  ChangeProposal,
  describeProposal,
} from '../collaboration/offline-proposals';

export interface ProposalCapsuleItem {
  proposal: ChangeProposal;
  status: 'pending' | 'approved' | 'rejected';
  resolvedBy?: string;
  resolvedAt?: number;
}

export interface ProposalCapsuleProps {
  items: ProposalCapsuleItem[];
  onApprove: (proposalId: string) => void;
  onReject: (proposalId: string) => void;
  onDismiss: (proposalId: string) => void;
}

export const ProposalCapsule: React.FC<ProposalCapsuleProps> = ({
  items,
  onApprove,
  onReject,
  onDismiss,
}) => {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  if (items.length === 0) return null;
  return (
    <div className="proposal-capsules" aria-live="polite">
      {items.map((item) => (
        <ProposalCapsuleCard
          key={item.proposal.id}
          item={item}
          expanded={
            expanded[item.proposal.id] !== undefined
              ? expanded[item.proposal.id]!
              : item.status === 'approved'
          }
          onToggle={() =>
            setExpanded((prev) => ({
              ...prev,
              [item.proposal.id]: !(prev[item.proposal.id] !== undefined
                ? prev[item.proposal.id]!
                : item.status === 'approved'),
            }))
          }
          onApprove={() => {
            setExpanded((prev) => ({ ...prev, [item.proposal.id]: true }));
            onApprove(item.proposal.id);
          }}
          onReject={() => onReject(item.proposal.id)}
          onDismiss={() => onDismiss(item.proposal.id)}
        />
      ))}
    </div>
  );
};

interface ProposalCapsuleCardProps {
  item: ProposalCapsuleItem;
  expanded: boolean;
  onToggle: () => void;
  onApprove: () => void;
  onReject: () => void;
  onDismiss: () => void;
}

const ProposalCapsuleCard: React.FC<ProposalCapsuleCardProps> = ({
  item,
  expanded,
  onToggle,
  onApprove,
  onReject,
  onDismiss,
}) => {
  const { proposal, status, resolvedBy } = item;
  const preview = useMemo(
    () => buildPreviewLines(proposal.baseText, proposal.proposedText),
    [proposal.baseText, proposal.proposedText],
  );
  const initial = (proposal.author.name.trim()[0] ?? '?').toUpperCase();
  const lineLabel = proposal.summary.insertionLine
    ? `line ${proposal.summary.insertionLine}`
    : 'end of file';

  return (
    <div
      className={`proposal-capsule proposal-capsule--${status} ${
        expanded ? 'is-expanded' : ''
      }`}
      role="group"
      aria-label={`Offline change from ${proposal.author.name}`}
    >
      <div className="proposal-capsule__row">
        <span
          className="proposal-capsule__avatar"
          style={{ background: proposal.author.color }}
          aria-hidden="true"
        >
          {initial}
        </span>
        <div className="proposal-capsule__summary">
          <div className="proposal-capsule__title">
            <strong>{proposal.author.name}</strong>{' '}
            {status === 'pending' ? (
              <>
                added <b>{describeProposal(proposal)}</b> offline in{' '}
                <code>{proposal.filePath}</code>
              </>
            ) : status === 'approved' ? (
              <>
                &apos;s change was approved and inserted into{' '}
                <code>{proposal.filePath}</code>
              </>
            ) : (
              <>
                &apos;s offline change to <code>{proposal.filePath}</code> was rejected
              </>
            )}
          </div>
          <div className="proposal-capsule__meta">
            {status === 'pending'
              ? `Conflicts with your edits · lands at ${lineLabel}`
              : status === 'approved'
                ? `Inserted at ${lineLabel}${resolvedBy ? ` · approved by ${resolvedBy}` : ''}`
                : `File kept as-is${resolvedBy ? ` · rejected by ${resolvedBy}` : ''}`}
          </div>
        </div>
        <div className="proposal-capsule__actions">
          {status === 'pending' && (
            <>
              <button
                type="button"
                className="proposal-capsule__btn proposal-capsule__btn--approve"
                onClick={onApprove}
              >
                Approve
              </button>
              <button
                type="button"
                className="proposal-capsule__btn proposal-capsule__btn--reject"
                onClick={onReject}
              >
                Reject
              </button>
            </>
          )}
          {status !== 'pending' && (
            <button
              type="button"
              className="proposal-capsule__icon-btn"
              onClick={onDismiss}
              aria-label="Dismiss"
              title="Dismiss"
            >
              ×
            </button>
          )}
          <button
            type="button"
            className="proposal-capsule__toggle"
            onClick={onToggle}
            aria-expanded={expanded}
          >
            {expanded ? 'Hide' : 'View'}
          </button>
        </div>
      </div>
      {expanded && (
        <div className="proposal-capsule__body">
          <div className="proposal-capsule__preview" role="region" aria-label="Incoming code">
            {preview.map((line, index) => {
              if (line.kind === 'gap') {
                return (
                  <div key={`gap-${index}`} className="proposal-capsule__line is-gap">
                    ⋯ {line.hidden} unchanged {line.hidden === 1 ? 'line' : 'lines'}
                  </div>
                );
              }
              const lineNo = line.kind === 'removed' ? line.oldLine : line.newLine;
              return (
                <div
                  key={`${line.kind}-${lineNo}-${index}`}
                  className={`proposal-capsule__line is-${line.kind}`}
                >
                  <span className="proposal-capsule__gutter">
                    {line.kind === 'added' ? '+' : line.kind === 'removed' ? '-' : ' '}
                  </span>
                  <span className="proposal-capsule__lineno">{lineNo}</span>
                  <span className="proposal-capsule__code">{line.text || ' '}</span>
                </div>
              );
            })}
          </div>
          {status === 'approved' && (
            <div className="proposal-capsule__done">
              ✓ Inserted into the file at {lineLabel}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
