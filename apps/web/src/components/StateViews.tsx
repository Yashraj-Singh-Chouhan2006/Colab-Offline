import React from 'react';
import { AlertTriangleIcon, FileCodeIcon, RefreshIcon } from './Icons';

export interface LoadingStateProps {
  label?: string;
  compact?: boolean;
}

export const LoadingState: React.FC<LoadingStateProps> = ({
  label = 'Loading workspace…',
  compact = false,
}) => (
  <div className={`state-view ${compact ? 'state-view--compact' : ''}`} role="status" aria-live="polite">
    <span className="spinner" aria-hidden="true" />
    <p className="state-view__text">{label}</p>
  </div>
);

export interface ErrorStateProps {
  title?: string;
  message: string;
  onRetry?: () => void;
}

export const ErrorState: React.FC<ErrorStateProps> = ({
  title = 'Something went wrong',
  message,
  onRetry,
}) => (
  <div className="state-view state-view--error" role="alert">
    <AlertTriangleIcon size={24} className="state-view__icon" />
    <h3 className="state-view__title">{title}</h3>
    <p className="state-view__text">{message}</p>
    {onRetry && (
      <button type="button" className="btn btn--secondary" onClick={onRetry}>
        <RefreshIcon size={14} />
        Retry
      </button>
    )}
  </div>
);

export interface EmptyStateProps {
  title: string;
  description?: string;
  icon?: React.ReactNode;
  actionLabel?: string;
  onAction?: () => void;
}

export const EmptyState: React.FC<EmptyStateProps> = ({
  title,
  description,
  icon,
  actionLabel,
  onAction,
}) => (
  <div className="state-view">
    <div className="state-view__icon">{icon ?? <FileCodeIcon size={28} />}</div>
    <h3 className="state-view__title">{title}</h3>
    {description && <p className="state-view__text">{description}</p>}
    {actionLabel && onAction && (
      <button type="button" className="btn btn--primary" onClick={onAction}>
        {actionLabel}
      </button>
    )}
  </div>
);

export interface ReconnectingBannerProps {
  onRetry?: () => void;
}

export const ReconnectingBanner: React.FC<ReconnectingBannerProps> = ({ onRetry }) => (
  <div className="reconnecting-banner" role="status" aria-live="polite">
    <span className="spinner spinner--sm" aria-hidden="true" />
    <span>Reconnecting to team sync server… Local edits remain safely saved on this device.</span>
    {onRetry && (
      <button type="button" className="btn btn--ghost btn--xs" onClick={onRetry}>
        Retry now
      </button>
    )}
  </div>
);
