import { SyncState } from '@offlinemesh/contracts';

export type ConnectionStatus = 'disconnected' | 'connecting' | 'connected';

export interface ReconnectPolicyOptions {
  baseDelayMs?: number;
  maxDelayMs?: number;
  jitterRatio?: number;
  /** Optional maximum reconnect attempts before pausing (undefined = retry indefinitely). */
  maxAttempts?: number;
}

export interface SyncTransportConfig {
  url: string;
  roomName: string;
  token?: string;
}

/**
 * Awareness interface compatible with `y-protocols/awareness` and `y-codemirror.next`'s `yCollab`.
 */
export interface CollaborativeAwareness {
  readonly clientID: number;
  getLocalState(): Record<string, unknown> | null;
  setLocalState(state: Record<string, unknown> | null): void;
  setLocalStateField(field: string, value: unknown): void;
  getStates(): Map<number, Record<string, unknown>>;
  on(event: 'change' | 'update', handler: (...args: unknown[]) => void): void;
  off(event: 'change' | 'update', handler: (...args: unknown[]) => void): void;
}

export interface AwarenessDelta {
  added: number[];
  updated: number[];
  removed: number[];
}

export function areAwarenessStatesEqual(a: unknown, b: unknown): boolean {
  return isDeeplyEqual(a, b);
}

function isDeeplyEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b) return false;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!isDeeplyEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const aRecord = a as Record<string, unknown>;
  const bRecord = b as Record<string, unknown>;
  const aKeys = Object.keys(aRecord);
  const bKeys = Object.keys(bRecord);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(bRecord, key)) return false;
    if (!isDeeplyEqual(aRecord[key], bRecord[key])) return false;
  }
  return true;
}

/**
 * Minimal in-memory Awareness implementation compatible with `y-codemirror.next`.
 * Used before a remote HocuspocusProvider attaches or when operating offline.
 */
export class LocalAwareness implements CollaborativeAwareness {
  public readonly clientID: number;
  private readonly states = new Map<number, Record<string, unknown>>();
  private readonly listeners = new Map<'change' | 'update', Set<(...args: unknown[]) => void>>([
    ['change', new Set()],
    ['update', new Set()],
  ]);

  constructor(clientID: number) {
    this.clientID = clientID;
  }

  getLocalState(): Record<string, unknown> | null {
    return this.states.get(this.clientID) ?? null;
  }

  setLocalState(state: Record<string, unknown> | null): void {
    const existed = this.states.has(this.clientID);
    if (state === null) {
      this.states.delete(this.clientID);
      if (existed) {
        this.emit({ added: [], updated: [], removed: [this.clientID] }, 'local');
      }
      return;
    }
    this.states.set(this.clientID, { ...state });
    this.emit(
      {
        added: existed ? [] : [this.clientID],
        updated: existed ? [this.clientID] : [],
        removed: [],
      },
      'local',
    );
  }

  setLocalStateField(field: string, value: unknown): void {
    const current = this.getLocalState() ?? {};
    this.setLocalState({ ...current, [field]: value });
  }

  getStates(): Map<number, Record<string, unknown>> {
    return new Map(this.states);
  }

  /**
   * Reconciles mirrored remote peer states with the authoritative snapshot from a
   * provider Awareness instance. Emits exact `{ added, updated, removed }` deltas
   * with a `'remote'` origin so local-change forwarders do not echo them back.
   * Never overwrites the local client's own state.
   */
  applyRemoteStates(remoteStates: Map<number, Record<string, unknown>>): AwarenessDelta {
    const delta: AwarenessDelta = { added: [], updated: [], removed: [] };

    const nextIds = new Set<number>();
    remoteStates.forEach((state, id) => {
      if (id === this.clientID) return;
      if (state && typeof state === 'object') nextIds.add(id);
    });

    for (const id of Array.from(this.states.keys())) {
      if (id === this.clientID) continue;
      if (!nextIds.has(id)) {
        this.states.delete(id);
        delta.removed.push(id);
      }
    }

    remoteStates.forEach((state, id) => {
      if (id === this.clientID) return;
      if (!state || typeof state !== 'object') return;
      const existed = this.states.has(id);
      if (!existed) {
        this.states.set(id, { ...state });
        delta.added.push(id);
      } else if (!isDeeplyEqual(this.states.get(id), state)) {
        this.states.set(id, { ...state });
        delta.updated.push(id);
      }
    });

    if (delta.added.length > 0 || delta.updated.length > 0 || delta.removed.length > 0) {
      this.emit(delta, 'remote');
    }
    return delta;
  }

  on(event: 'change' | 'update', handler: (...args: unknown[]) => void): void {
    this.listeners.get(event)?.add(handler);
  }

  off(event: 'change' | 'update', handler: (...args: unknown[]) => void): void {
    this.listeners.get(event)?.delete(handler);
  }

  destroy(): void {
    this.states.clear();
    this.listeners.get('change')?.clear();
    this.listeners.get('update')?.clear();
  }

  private emit(delta: AwarenessDelta, origin: 'local' | 'remote'): void {
    this.listeners.get('change')?.forEach((handler) => handler(delta, origin));
    this.listeners.get('update')?.forEach((handler) => handler(delta, origin));
  }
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
 * Manages automatic reconnection timers using bounded exponential backoff with jitter.
 * Guarantees at most one pending timer and clean cancellation on teardown.
 */
export class ReconnectScheduler {
  private readonly policy: ReconnectPolicyOptions;
  private attempt = 0;
  private timerId: ReturnType<typeof setTimeout> | null = null;
  private cancelled = false;

  constructor(policy: ReconnectPolicyOptions = {}) {
    this.policy = policy;
  }

  getAttempt(): number {
    return this.attempt;
  }

  hasPendingRetry(): boolean {
    return this.timerId !== null;
  }

  schedule(task: () => void): number | null {
    if (this.cancelled) return null;
    if (
      this.policy.maxAttempts !== undefined &&
      this.attempt >= this.policy.maxAttempts
    ) {
      return null;
    }
    this.cancelTimer();
    const delayMs = computeReconnectDelayMs(this.attempt, this.policy);
    this.attempt += 1;
    this.timerId = setTimeout(() => {
      this.timerId = null;
      if (!this.cancelled) {
        task();
      }
    }, delayMs);
    return delayMs;
  }

  reset(): void {
    this.attempt = 0;
    this.cancelTimer();
  }

  cancel(): void {
    this.cancelled = true;
    this.cancelTimer();
  }

  private cancelTimer(): void {
    if (this.timerId !== null) {
      clearTimeout(this.timerId);
      this.timerId = null;
    }
  }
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
  serverAcked?: boolean;
}): SyncState {
  if (params.hasLocalError) return 'storage_warning';
  if (params.hasUnresolvedConflicts) return 'conflict_review';
  if (!params.isOnline) {
    return params.pendingUpdates > 0 ? 'offline_pending' : 'local_saved';
  }
  if (params.isSyncing) return 'syncing';
  if (params.pendingUpdates === 0 && params.serverAcked === true) return 'fully_synced';
  if (params.pendingUpdates === 0 && params.localPersisted && params.serverAcked === undefined) {
    return 'local_saved';
  }
  return params.pendingUpdates > 0 ? 'offline_pending' : 'local_saved';
}
