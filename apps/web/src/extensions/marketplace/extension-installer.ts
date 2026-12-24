import { registerExtensionThemes } from '../../themes';
import {
  cacheVsix,
  getCachedVsix,
  isIndexedDBAvailable,
} from '../vsix-cache';
import { parseVsix } from '../vsix';
import { classifyExtension } from './compatibility';
import {
  getInstalledExtensions,
  getInstalledExtensionIds,
  isExtensionInstalled,
  isExtensionEnabled,
  saveInstalledRemoteExtension,
} from './extension-manager';
import {
  MAX_VSIX_BYTES,
  openVsxClient,
} from './open-vsx-client';
import {
  ExtensionSnippet,
  InstallOptions,
  InstallProgress,
  InstalledRemoteExtension,
  OpenVsxExtensionDetails,
  RemoteExtension,
} from './types';

export function normalizeSnippetTemplate(template: string): string {
  // The editor's snippet inserter understands a single `$0` cursor marker.
  if (template.includes('$0')) return template;
  return template;
}

export class VsixValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VsixValidationError';
  }
}

function validateVsixBuffer(buffer: ArrayBuffer): void {
  if (!buffer || buffer.byteLength === 0) {
    throw new VsixValidationError('VSIX package is empty.');
  }
  if (buffer.byteLength > MAX_VSIX_BYTES) {
    throw new VsixValidationError('VSIX package exceeds the 200 MB install limit.');
  }
  const bytes = new Uint8Array(buffer, 0, Math.min(4, buffer.byteLength));
  const looksLikeZip =
    bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07);
  if (!looksLikeZip) {
    throw new VsixValidationError('File is not a valid VSIX/ZIP archive (missing ZIP signature).');
  }
}

/** ExtensionDownloadManager: fetches VSIX archives (with cache + retries). */
export class ExtensionDownloadManager {
  async acquire(
    ext: RemoteExtension,
    options: InstallOptions = {},
  ): Promise<ArrayBuffer> {
    const { onProgress, signal } = options;
    onProgress?.({ stage: 'validating', message: 'Checking local cache…' });
    if (isIndexedDBAvailable()) {
      const cached = await getCachedVsix(ext.id);
      if (cached && cached.version === ext.version && cached.sizeBytes > 0) {
        onProgress?.({
          stage: 'downloading',
          message: `Using cached VSIX (${Math.round(cached.sizeBytes / 1024)} KB)…`,
          percent: 100,
        });
        return cached.buffer;
      }
    }
    onProgress?.({ stage: 'downloading', message: 'Connecting to Open VSX…', percent: 0 });
    const buffer = await openVsxClient.downloadVsix(
      ext.downloadUrl,
      (progress) => onProgress?.(progress),
      signal,
    );
    if (isIndexedDBAvailable()) {
      await cacheVsix(ext.id, ext.version, buffer);
    }
    return buffer;
  }
}

/** Converts resolved Open VSX details into search-card metadata. */
export function remoteFromOpenVsxDetails(details: OpenVsxExtensionDetails): RemoteExtension {
  return {
    id: details.id,
    namespace: details.namespace,
    name: details.name,
    displayName: details.displayName,
    publisher: details.publisher,
    version: details.version,
    description: details.description,
    downloads: details.downloads,
    rating: details.rating,
    reviewCount: details.reviewCount,
    categories: details.categories,
    tags: details.tags,
    iconUrl: details.iconUrl,
    downloadUrl: details.downloadUrl,
    deprecated: details.deprecated,
  };
}

/** ExtensionInstaller: validates, resolves deps, parses and persists VSIX installs. */
export class ExtensionInstaller {
  private readonly downloadManager = new ExtensionDownloadManager();
  private readonly inFlight = new Set<string>();

  async install(
    ext: RemoteExtension,
    onProgressOrOptions?: ((message: string, percent?: number) => void) | InstallOptions,
    maybeOptions?: InstallOptions,
  ): Promise<InstalledRemoteExtension> {
    const options: InstallOptions =
      typeof onProgressOrOptions === 'function'
        ? {
            ...maybeOptions,
            onProgress: (progress) => onProgressOrOptions(progress.message, progress.percent),
          }
        : (onProgressOrOptions ?? {});
    const onProgress = options.onProgress;

    if (this.inFlight.has(ext.id)) {
      throw new Error(`${ext.displayName} is already being installed.`);
    }
    this.inFlight.add(ext.id);
    try {
      onProgress?.({ stage: 'validating', message: 'Fetching extension metadata…' });
      let details: OpenVsxExtensionDetails | null = null;
      try {
        details = await openVsxClient.fetchDetails(ext.namespace, ext.name, options.signal);
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') throw err;
        // Metadata fetch can fail independently from download; continue with search metadata.
        details = null;
      }

      // Dependency checks + optional recursive install.
      const deps = details?.extensionDependencies ?? [];
      const missing = deps.filter((dep) => !isExtensionInstalled(dep));
      if (missing.length > 0) {
        if (!options.installDependencies) {
          throw new Error(
            `Missing extension dependencies: ${missing.join(', ')}. Enable "install dependencies" or install them first.`,
          );
        }
        const depth = options.depth ?? 0;
        if (depth >= 3) {
          throw new Error(`Dependency chain is too deep while installing ${ext.displayName}.`);
        }
        for (const dep of missing) {
          const dot = dep.indexOf('.');
          if (dot <= 0) throw new Error(`Invalid dependency id: ${dep}`);
          const depNs = dep.slice(0, dot);
          const depName = dep.slice(dot + 1);
          onProgress?.({
            stage: 'resolving-dependencies',
            message: `Installing dependency ${dep}…`,
            dependencyOf: ext.id,
          });
          let depDetails: OpenVsxExtensionDetails;
          try {
            depDetails = await openVsxClient.fetchDetails(depNs, depName, options.signal);
          } catch (err) {
            throw new Error(
              `Could not resolve dependency ${dep}: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
          if (!depDetails.downloadUrl) {
            throw new Error(`Dependency ${dep} has no downloadable VSIX.`);
          }
          await this.install(remoteFromOpenVsxDetails(depDetails), {
            ...options,
            depth: depth + 1,
            onProgress: (progress) => {
              onProgress?.({
                ...progress,
                message: `Dependency ${dep}: ${progress.message}`,
                dependencyOf: ext.id,
              });
            },
          });
        }
      }

      // Compatibility check (real engine + declared dependencies).
      const compatibility = classifyExtension(
        { id: ext.id, categories: ext.categories, tags: ext.tags, version: ext.version },
        undefined,
        { details, installedIds: getInstalledExtensionIds() },
      );
      if (compatibility.level === 'incompatible') {
        onProgress?.({
          stage: 'validating',
          message: 'Compatible metadata installed; runtime support is limited in OfflineMesh.',
        });
      }
      if (details?.deprecated) {
        onProgress?.({
          stage: 'validating',
          message: 'Warning: this extension is marked deprecated on Open VSX.',
        });
      }

      const buffer = await this.downloadManager.acquire(ext, options);
      return await this.installArchive(ext, buffer, options, details);
    } finally {
      this.inFlight.delete(ext.id);
    }
  }

  async installLocal(buffer: ArrayBuffer, fallbackName = 'local-extension'): Promise<InstalledRemoteExtension> {
    validateVsixBuffer(buffer);
    const parsed = await parseVsix(buffer);
    const namespace = parsed.publisher?.trim() || 'local';
    const name =
      parsed.name?.trim() ||
      fallbackName.replace(/\.vsix$/i, '').replace(/[^A-Za-z0-9_-]+/g, '-') ||
      `ext-${Date.now()}`;
    const id = `${namespace}.${name}`;
    const version = parsed.version?.trim() || '0.0.0';
    const displayName = parsed.displayName?.trim() || name;
    const installedThemes = parsed.themes.map((theme) => ({
      label: theme.label,
      dark: theme.dark,
      vars: theme.vars,
    }));
    const categories: string[] = [];
    if (parsed.snippets.length > 0) categories.push('Snippets');
    if (parsed.themes.length > 0) categories.push('Themes');
    if (parsed.main) categories.push('Other');
    registerExtensionThemes(id, displayName, installedThemes);
    const record = this.buildRecord({
      id,
      namespace,
      name,
      displayName,
      version,
      description: parsed.description ?? '',
      downloads: 0,
      rating: 0,
      categories,
      iconUrl: parsed.iconDataUrl ?? null,
      buffer,
      parsed,
      installedThemes,
      source: 'local',
      engines: undefined,
      extensionDependencies: undefined,
    });
    if (isIndexedDBAvailable()) {
      await cacheVsix(id, version, buffer);
    }
    saveInstalledRemoteExtension(record);
    return record;
  }

  private async installArchive(
    ext: RemoteExtension,
    buffer: ArrayBuffer,
    options: InstallOptions,
    details: OpenVsxExtensionDetails | null,
  ): Promise<InstalledRemoteExtension> {
    const onProgress = options.onProgress;
    onProgress?.({ stage: 'verifying', message: 'Validating VSIX package…' });
    validateVsixBuffer(buffer);
    let parsed: Awaited<ReturnType<typeof parseVsix>>;
    try {
      parsed = await parseVsix(buffer);
    } catch (err) {
      throw new VsixValidationError(
        `Invalid VSIX package: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!parsed.name && !parsed.publisher && !parsed.version) {
      throw new VsixValidationError('VSIX package.json is missing required extension metadata.');
    }
    onProgress?.({ stage: 'installing', message: 'Registering snippets and themes…' });

    const snippets: ExtensionSnippet[] = parsed.snippets.slice(0, 350).map((snippet) => ({
      label: snippet.label,
      detail: snippet.description,
      info: snippet.description,
      template: normalizeSnippetTemplate(snippet.template),
      languages: snippet.languages,
    }));
    const installedThemes = parsed.themes.map((theme) => ({
      label: theme.label,
      dark: theme.dark,
      vars: theme.vars,
    }));
    registerExtensionThemes(ext.id, ext.displayName, installedThemes);

    const record = this.buildRecord({
      id: ext.id,
      namespace: ext.namespace,
      name: ext.name,
      displayName: ext.displayName,
      version: ext.version,
      description: ext.description,
      downloads: ext.downloads,
      rating: ext.rating,
      categories: ext.categories,
      iconUrl: ext.iconUrl ?? parsed.iconDataUrl ?? null,
      buffer,
      parsed,
      installedThemes,
      source: 'openvsx',
      engines: details?.engines,
      extensionDependencies:
        details?.extensionDependencies && details.extensionDependencies.length > 0
          ? details.extensionDependencies
          : undefined,
    });
    onProgress?.({
      stage: record.hasRuntime ? 'activating' : 'done',
      message: record.hasRuntime ? 'Activating extension runtime…' : 'Extension installed.',
      percent: 100,
    });
    saveInstalledRemoteExtension(record);
    return record;
  }

  private buildRecord(input: {
    id: string;
    namespace: string;
    name: string;
    displayName: string;
    version: string;
    description: string;
    downloads: number;
    rating: number;
    categories: string[];
    iconUrl: string | null;
    buffer: ArrayBuffer;
    parsed: Awaited<ReturnType<typeof parseVsix>>;
    installedThemes: InstalledRemoteExtension['themes'];
    source: 'openvsx' | 'local';
    engines?: Record<string, string>;
    extensionDependencies?: string[];
  }): InstalledRemoteExtension {
    return {
      id: input.id,
      namespace: input.namespace,
      name: input.name,
      displayName: input.displayName,
      version: input.version,
      description: input.description,
      downloads: input.downloads,
      rating: input.rating,
      categories: input.categories,
      iconUrl: input.iconUrl,
      installedAt: Date.now(),
      snippets: input.parsed.snippets.slice(0, 350).map((snippet) => ({
        label: snippet.label,
        detail: snippet.description,
        info: snippet.description,
        template: normalizeSnippetTemplate(snippet.template),
        languages: snippet.languages,
      })),
      themeCount: input.installedThemes?.length ?? 0,
      themes: input.installedThemes,
      sizeBytes: input.buffer.byteLength,
      main: input.parsed.main,
      moduleType: input.parsed.moduleType,
      // Prettier is handled by OfflineMesh's bundled formatter engine; its
      // optional VS Code extension JS is not needed and is not activated.
      hasRuntime: Boolean(input.parsed.main) && input.id !== 'esbenp.prettier-vscode',
      commands: input.parsed.commands.length > 0 ? input.parsed.commands : undefined,
      languages: input.parsed.languages.length > 0 ? input.parsed.languages : undefined,
      source: input.source,
      engines: input.engines,
      extensionDependencies: input.extensionDependencies,
    };
  }
}

const installer = new ExtensionInstaller();

/**
 * Installs a real extension from Open VSX: validates metadata, resolves
 * dependencies, downloads + verifies the VSIX, parses contributions and
 * persists the installed record.
 */
export async function installOpenVsxExtension(
  ext: RemoteExtension,
  onProgressOrOptions?: ((message: string, percent?: number) => void) | InstallOptions,
  maybeOptions?: InstallOptions,
): Promise<InstalledRemoteExtension> {
  return installer.install(ext, onProgressOrOptions, maybeOptions);
}

/** Installs a VSIX file picked from local disk (no marketplace/network needed). */
export async function installLocalVsix(
  buffer: ArrayBuffer,
  fallbackName = 'local-extension',
): Promise<InstalledRemoteExtension> {
  return installer.installLocal(buffer, fallbackName);
}

/** Snippets contributed by enabled, installed extensions for a language. */
export function getInstalledExtensionSnippets(
  languageId: string,
): Array<ExtensionSnippet & { extensionName: string }> {
  const result: Array<ExtensionSnippet & { extensionName: string }> = [];
  for (const ext of getInstalledExtensions()) {
    if (!isExtensionEnabled(ext.id)) continue;
    for (const snippet of ext.contributes.snippets ?? []) {
      if (snippet.languages.includes('*') || snippet.languages.includes(languageId)) {
        result.push({ ...snippet, extensionName: ext.name });
      }
    }
  }
  return result;
}

