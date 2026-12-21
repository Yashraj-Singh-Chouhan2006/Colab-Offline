import { SyncState } from '@offlinemesh/contracts';

export interface ReconnectPolicyOptions {
  baseDelayMs?: number;
  maxDelayMs?: number;
  jitterRatio?: number;
}

export interface SyncTransportConfig {
  url: string;
  roomName: string;
  token?: string;
}

/**
 * Bounded exponential backoff with jitter (TRD §5.3).
 */
export function computeReconnectDelayMs(
  attempt: number,
  options: ReconnectPolicyOptions = {},
): number {
  const base = options.baseDelayMs ?? 500;
  const max = options.maxDelayMs ?? 30_000;
  const jitterRatio = options.jitterRatio ?? 0.2;
  const exp = Math.min(max, base * Math.pow(2, Math.max(0, attempt)));
  const jitter = exp * jitterRatio * (Math.random() * 2 - 1);
  return Math.max(100, Math.round(exp + jitter));
}

/**
 * Tracks client durability state (PRD §7 & TRD §5.2).
 * Never reports 'server_persisted' or 'fully_synced' until durable server ack is received.
 */
export function deriveSyncState(params: {
  isOnline: boolean;
  hasLocalError: boolean;
  hasUnresolvedConflicts: boolean;
  localPersisted: boolean;
  pendingUpdates: number;
  isSyncing: boolean;
}): SyncState {
  if (params.hasLocalError) return 'storage_warning';
  if (params.hasUnresolvedConflicts) return 'conflict_review';
  if (!params.isOnline) {
    return params.pendingUpdates > 0 ? 'offline_pending' : 'local_saved';
  }
  if (params.isSyncing) return 'syncing';
  if (params.pendingUpdates === 0 && params.localPersisted) return 'fully_synced';
  return 'local_saved';
}
