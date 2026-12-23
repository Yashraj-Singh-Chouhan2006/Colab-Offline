export interface PersistenceHealth {
  persisted: boolean;
  quotaError: boolean;
  available: boolean;
  lastErrorMessage?: string;
}

export interface StorageDiagnostics {
  available: boolean;
  indexedDBSupported: boolean;
  persisted: boolean;
  quotaBytes?: number;
  usageBytes?: number;
  usageRatio?: number;
  reason?: string;
}

/** Default usage ratio at which callers should warn users about low storage. */
export const DEFAULT_STORAGE_WARNING_THRESHOLD = 0.85;

/**
 * Returns true when browser storage usage is at or above the configured warning
 * threshold. Purely advisory: never triggers deletion of local data.
 */
export function isStorageNearQuota(
  diagnostics: StorageDiagnostics | null | undefined,
  thresholdRatio: number = DEFAULT_STORAGE_WARNING_THRESHOLD,
): boolean {
  if (!diagnostics) return false;
  let ratio = diagnostics.usageRatio;
  if (typeof ratio !== 'number' || !Number.isFinite(ratio)) {
    if (
      typeof diagnostics.quotaBytes === 'number' &&
      diagnostics.quotaBytes > 0 &&
      typeof diagnostics.usageBytes === 'number' &&
      Number.isFinite(diagnostics.usageBytes)
    ) {
      ratio = diagnostics.usageBytes / diagnostics.quotaBytes;
    }
  }
  if (typeof ratio !== 'number' || !Number.isFinite(ratio)) return false;
  const threshold = Number.isFinite(thresholdRatio) ? thresholdRatio : DEFAULT_STORAGE_WARNING_THRESHOLD;
  const clampedThreshold = Math.min(1, Math.max(0, threshold));
  return ratio >= clampedThreshold;
}

/**
 * Checks whether an unknown error represents a browser storage quota failure.
 */
export function isQuotaExceededError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { name?: unknown; code?: unknown; message?: unknown };
  if (candidate.name === 'QuotaExceededError' || candidate.name === 'NS_ERROR_DOM_QUOTA_REACHED') {
    return true;
  }
  if (candidate.code === 22 || candidate.code === 1014) {
    return true;
  }
  if (typeof candidate.message === 'string' && /quota/i.test(candidate.message)) {
    return true;
  }
  return false;
}

/**
 * Formats an unknown storage error into a safe message string.
 */
export function formatStorageError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return 'Unknown local storage error';
}

/**
 * Returns true when IndexedDB is exposed in the current runtime environment.
 */
export function isIndexedDBAvailable(): boolean {
  try {
    return typeof globalThis !== 'undefined' && 'indexedDB' in globalThis && globalThis.indexedDB != null;
  } catch {
    return false;
  }
}

/**
 * Requests browser persistent storage where supported (PRD §7 & Risk R2).
 */
export async function requestDurableBrowserStorage(): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.storage?.persist) {
    try {
      return await navigator.storage.persist();
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Returns diagnostic information about local IndexedDB availability and quota.
 */
export async function checkStorageAvailability(): Promise<StorageDiagnostics> {
  const indexedDBSupported = isIndexedDBAvailable();
  if (!indexedDBSupported) {
    return {
      available: false,
      indexedDBSupported: false,
      persisted: false,
      reason: 'IndexedDB is not available in this runtime environment.',
    };
  }

  let persisted = false;
  let quotaBytes: number | undefined;
  let usageBytes: number | undefined;
  let usageRatio: number | undefined;

  if (typeof navigator !== 'undefined' && navigator.storage) {
    if (typeof navigator.storage.persisted === 'function') {
      try {
        persisted = await navigator.storage.persisted();
      } catch {
        persisted = false;
      }
    }
    if (typeof navigator.storage.estimate === 'function') {
      try {
        const estimate = await navigator.storage.estimate();
        quotaBytes = estimate.quota;
        usageBytes = estimate.usage;
        if (typeof quotaBytes === 'number' && quotaBytes > 0 && typeof usageBytes === 'number') {
          usageRatio = usageBytes / quotaBytes;
        }
      } catch {
        // Estimate is optional; leave undefined when blocked by browser privacy rules.
      }
    }
  }

  return {
    available: true,
    indexedDBSupported: true,
    persisted,
    quotaBytes,
    usageBytes,
    usageRatio,
  };
}
