/**
 * Extension marketplace facade.
 *
 * The implementation is split into focused modules under ./marketplace:
 *  - OpenVSXClient / OpenVSXClient: registry HTTP client (search, details, download)
 *  - ExtensionSearchService: cached search + discover feeds
 *  - ExtensionDownloadManager / ExtensionInstaller: VSIX download, validation, install
 *  - ExtensionManager: installed/enabled/disabled state + persistence
 *  - ExtensionCompatibilityChecker: capability, engine and dependency checks
 *
 * Existing imports from `extensions/marketplace` continue to work via these
 * re-exports.
 */
export * from './marketplace/types';
export * from './marketplace/offline-catalog';
export * from './marketplace/open-vsx-client';
export * from './marketplace/compatibility';
export * from './marketplace/extension-manager';
export * from './marketplace/extension-installer';
export * from './marketplace/extension-search-service';
