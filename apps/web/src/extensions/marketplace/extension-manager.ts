import { registerExtensionThemes, removeExtensionThemes } from '../../themes';
import { isIndexedDBAvailable, removeCachedVsix } from '../vsix-cache';
import { EXTENSION_CATALOG } from './offline-catalog';
import { InstalledRemoteExtension, MarketplaceExtension, RemoteExtension } from './types';

/**
 * ExtensionManager: owns installed/disabled extension state and persistence.
 * Registry communication is isolated in OpenVSXClient and installation in
 * ExtensionInstaller.
 */

const STORAGE_KEY = 'offlinemesh.extensions.v1';
const REMOTE_STORAGE_KEY = 'offlinemesh.extensions.openvsx.v1';
const DISABLED_STORAGE_KEY = 'offlinemesh.extensions.disabled.v1';
const DEFAULT_BUNDLED = ['python-essentials', 'js-ts-supercharge'];
const listeners = new Set<() => void>();

let installed: string[] = loadInstalled();
let remoteInstalled: InstalledRemoteExtension[] = loadRemoteInstalled();
let disabledIds: string[] = loadDisabled();

function loadInstalled(): string[] {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_BUNDLED.slice();
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return DEFAULT_BUNDLED.slice();
    return parsed.filter((id): id is string => typeof id === 'string');
  } catch {
    return DEFAULT_BUNDLED.slice();
  }
}

function loadRemoteInstalled(): InstalledRemoteExtension[] {
  try {
    const raw = window.localStorage.getItem(REMOTE_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is InstalledRemoteExtension =>
        Boolean(item) &&
        typeof item === 'object' &&
        typeof (item as InstalledRemoteExtension).id === 'string' &&
        Array.isArray((item as InstalledRemoteExtension).snippets),
    );
  } catch {
    return [];
  }
}

function loadDisabled(): string[] {
  try {
    const raw = window.localStorage.getItem(DISABLED_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((id): id is string => typeof id === 'string');
  } catch {
    return [];
  }
}

function notify(): void {
  listeners.forEach((listener) => {
    try {
      listener();
    } catch {
      // Ignore subscriber errors.
    }
  });
}

function persist(): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(installed));
  } catch {
    // Best-effort persistence.
  }
  notify();
}

function persistRemote(): void {
  try {
    window.localStorage.setItem(REMOTE_STORAGE_KEY, JSON.stringify(remoteInstalled));
  } catch {
    // Storage full: keep the extension installed for this session and notify.
  }
  notify();
}

function persistDisabled(): void {
  try {
    window.localStorage.setItem(DISABLED_STORAGE_KEY, JSON.stringify(disabledIds));
  } catch {
    // Best-effort persistence.
  }
  notify();
}

export function subscribeExtensions(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getInstalledExtensionIds(): string[] {
  return [...installed, ...remoteInstalled.map((record) => record.id)];
}

export function getInstalledRemoteExtensions(): InstalledRemoteExtension[] {
  return remoteInstalled.slice();
}

export function getInstalledRemoteExtension(id: string): InstalledRemoteExtension | undefined {
  return remoteInstalled.find((record) => record.id === id);
}

export function getDisabledExtensionIds(): string[] {
  return disabledIds.slice();
}

export function isExtensionEnabled(id: string): boolean {
  if (!isExtensionInstalled(id)) return false;
  return !disabledIds.includes(id);
}

export function setExtensionEnabled(id: string, enabled: boolean): void {
  if (!isExtensionInstalled(id)) return;
  const currentlyEnabled = !disabledIds.includes(id);
  if (currentlyEnabled === enabled) return;
  const record = remoteInstalled.find((item) => item.id === id);
  if (enabled) {
    disabledIds = disabledIds.filter((item) => item !== id);
    if (record && record.themes && record.themes.length > 0) {
      registerExtensionThemes(record.id, record.displayName, record.themes);
    }
  } else {
    disabledIds = [...disabledIds, id];
    if (record) removeExtensionThemes(id);
  }
  persistDisabled();
}

export function enableExtension(id: string): void {
  setExtensionEnabled(id, true);
}

export function disableExtension(id: string): void {
  setExtensionEnabled(id, false);
}

export function getBundledCatalog(): MarketplaceExtension[] {
  return EXTENSION_CATALOG.slice();
}

function mapRemoteCategory(categories: string[]): MarketplaceExtension['category'] {
  const joined = categories.join(' ').toLowerCase();
  if (joined.includes('theme')) return 'Themes';
  if (joined.includes('snippet')) return 'Snippets';
  if (joined.includes('language') || joined.includes('programming')) return 'Languages';
  return 'Tools';
}

export function getInstalledExtensions(): MarketplaceExtension[] {
  const bundled = installed
    .map((id) => EXTENSION_CATALOG.find((ext) => ext.id === id))
    .filter((ext): ext is MarketplaceExtension => Boolean(ext));
  const remote: MarketplaceExtension[] = remoteInstalled.map((record) => ({
    id: record.id,
    name: record.displayName,
    publisher: record.namespace,
    version: record.version,
    category: mapRemoteCategory(record.categories),
    description: record.description,
    downloads: formatDownloadCount(record.downloads),
    rating: record.rating,
    tags: record.categories,
    contributes: { snippets: record.snippets },
  }));
  return [...bundled, ...remote];
}

export function isExtensionInstalled(id: string): boolean {
  return installed.includes(id) || remoteInstalled.some((record) => record.id === id);
}

export function installExtension(id: string): void {
  if (!EXTENSION_CATALOG.some((ext) => ext.id === id)) return;
  if (installed.includes(id)) return;
  installed = [...installed, id];
  disabledIds = disabledIds.filter((item) => item !== id);
  persist();
}

export function uninstallExtension(id: string): void {
  if (!installed.includes(id)) return;
  installed = installed.filter((item) => item !== id);
  disabledIds = disabledIds.filter((item) => item !== id);
  persist();
}

export function saveInstalledRemoteExtension(record: InstalledRemoteExtension): void {
  remoteInstalled = [record, ...remoteInstalled.filter((item) => item.id !== record.id)];
  disabledIds = disabledIds.filter((item) => item !== record.id);
  persistRemote();
}

export function uninstallOpenVsxExtension(id: string): void {
  if (!remoteInstalled.some((record) => record.id === id)) return;
  remoteInstalled = remoteInstalled.filter((record) => record.id !== id);
  disabledIds = disabledIds.filter((item) => item !== id);
  removeExtensionThemes(id);
  if (isIndexedDBAvailable()) {
    void removeCachedVsix(id);
  }
  persistRemote();
  try {
    window.localStorage.setItem(DISABLED_STORAGE_KEY, JSON.stringify(disabledIds));
  } catch {
    // Best-effort.
  }
}

export function toggleExtension(id: string): void {
  if (installed.includes(id) || remoteInstalled.some((record) => record.id === id)) {
    if (installed.includes(id)) uninstallExtension(id);
    else uninstallOpenVsxExtension(id);
  } else {
    installExtension(id);
  }
}

export function formatDownloadCount(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return '0';
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(count >= 10_000_000 ? 0 : 1)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(count >= 100_000 ? 0 : 1)}k`;
  return String(Math.round(count));
}

export function remoteFromInstalled(record: InstalledRemoteExtension): RemoteExtension {
  return {
    id: record.id,
    namespace: record.namespace,
    name: record.name,
    displayName: record.displayName,
    publisher: record.namespace,
    version: record.version,
    description: record.description,
    downloads: record.downloads,
    rating: record.rating,
    reviewCount: 0,
    categories: record.categories,
    tags: [],
    iconUrl: record.iconUrl,
    downloadUrl: '',
    deprecated: false,
  };
}
