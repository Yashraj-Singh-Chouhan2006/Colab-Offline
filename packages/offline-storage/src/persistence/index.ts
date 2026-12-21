export interface PersistenceHealth {
  persisted: boolean;
  quotaError: boolean;
  lastErrorMessage?: string;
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
