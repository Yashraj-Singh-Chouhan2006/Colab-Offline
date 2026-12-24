import {
  InstallProgress,
  OpenVsxExtensionDetails,
  OpenVsxSearchOptions,
  OpenVsxSearchResult,
  RemoteExtension,
} from './types';

/** Open VSX public registry API base (same registry used by VS Code forks). */
export const OPEN_VSX_BASE = 'https://open-vsx.org/api';
export const MAX_VSIX_BYTES = 200 * 1024 * 1024;

interface OpenVsxRawExtension {
  namespace?: string;
  name?: string;
  displayName?: string;
  publisher?: string;
  version?: string;
  description?: string;
  downloadCount?: number;
  averageRating?: number | null;
  reviewCount?: number;
  categories?: string[] | null;
  tags?: string[] | null;
  deprecated?: boolean;
  preview?: boolean;
  verified?: boolean;
  files?: {
    download?: string;
    icon?: string;
    manifest?: string;
    readme?: string;
    changelog?: string;
  };
  downloads?: Record<string, string>;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

function toRemoteExtension(raw: OpenVsxRawExtension | null | undefined): RemoteExtension | null {
  if (!raw || typeof raw.namespace !== 'string' || typeof raw.name !== 'string') return null;
  const downloadUrl =
    typeof raw.files?.download === 'string'
      ? raw.files.download
      : raw.downloads && typeof raw.downloads.universal === 'string'
        ? raw.downloads.universal
        : '';
  if (!downloadUrl) return null;
  return {
    id: `${raw.namespace}.${raw.name}`,
    namespace: raw.namespace,
    name: raw.name,
    displayName:
      typeof raw.displayName === 'string' && raw.displayName.trim()
        ? raw.displayName.trim()
        : raw.name,
    publisher: typeof raw.publisher === 'string' && raw.publisher ? raw.publisher : raw.namespace,
    version: typeof raw.version === 'string' ? raw.version : '0.0.0',
    description: typeof raw.description === 'string' ? raw.description : '',
    downloads: typeof raw.downloadCount === 'number' ? raw.downloadCount : 0,
    rating: typeof raw.averageRating === 'number' ? raw.averageRating : 0,
    reviewCount: typeof raw.reviewCount === 'number' ? raw.reviewCount : 0,
    categories: stringArray(raw.categories),
    tags: stringArray(raw.tags),
    iconUrl: typeof raw.files?.icon === 'string' ? raw.files.icon : null,
    downloadUrl,
    deprecated: Boolean(raw.deprecated),
  };
}

/** Registry client: all HTTP communication with Open VSX lives here. */
export class OpenVSXClient {
  constructor(private readonly baseUrl: string = OPEN_VSX_BASE) {}

  getBaseUrl(): string {
    return this.baseUrl;
  }

  async search(query: string, options: OpenVsxSearchOptions = {}): Promise<OpenVsxSearchResult> {
    const {
      category,
      sortBy = 'downloadCount',
      size = 20,
      offset = 0,
      signal,
      includeAllVersions = false,
    } = options;
    const params = new URLSearchParams();
    params.set('query', query.trim());
    params.set('size', String(Math.max(1, Math.min(size, 50))));
    params.set('offset', String(Math.max(0, offset)));
    params.set('includeAllVersions', String(includeAllVersions));
    const apiSortBy = (sortBy as string) === 'averageRating' ? 'rating' : sortBy;
    params.set('sortBy', apiSortBy);
    params.set('sortOrder', sortBy === 'name' ? 'asc' : 'desc');
    if (category && category !== 'All') params.set('category', category);

    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/-/search?${params.toString()}`, {
        signal,
        headers: { Accept: 'application/json' },
      });
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') throw err;
      throw new Error(
        'Could not reach the Open VSX marketplace. Check your internet connection or use the Offline Pack tab.',
      );
    }
    if (!response.ok) {
      throw new Error(`Open VSX marketplace returned HTTP ${response.status}.`);
    }
    const data = (await response.json()) as {
      totalSize?: number;
      extensions?: OpenVsxRawExtension[];
    };
    const extensions = (Array.isArray(data.extensions) ? data.extensions : [])
      .map(toRemoteExtension)
      .filter((ext): ext is RemoteExtension => Boolean(ext));
    return {
      totalSize: typeof data.totalSize === 'number' ? data.totalSize : extensions.length,
      extensions,
    };
  }

  async fetchDetails(
    namespace: string,
    name: string,
    signal?: AbortSignal,
  ): Promise<OpenVsxExtensionDetails> {
    let response: Response;
    try {
      response = await fetch(
        `${this.baseUrl}/${encodeURIComponent(namespace)}/${encodeURIComponent(name)}`,
        { signal, headers: { Accept: 'application/json' } },
      );
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') throw err;
      throw new Error('Could not reach Open VSX details. Check your internet connection.');
    }
    if (!response.ok) {
      throw new Error(`Open VSX details unavailable (HTTP ${response.status}).`);
    }
    const raw = (await response.json()) as {
      namespace?: string;
      namespaceDisplayName?: string;
      name?: string;
      displayName?: string;
      publisher?: string;
      version?: string;
      description?: string;
      downloadCount?: number;
      averageRating?: number | null;
      reviewCount?: number;
      categories?: string[] | null;
      tags?: string[] | null;
      timestamp?: string | number | null;
      license?: string | null;
      repository?: { url?: string } | string | null;
      homepage?: string | null;
      bugs?: string | null;
      engines?: Record<string, string> | null;
      extensionDependencies?: string[] | null;
      dependencies?: Array<{ namespace?: string; extension?: string } | string> | null;
      allVersions?: Record<string, string> | string[] | null;
      deprecated?: boolean;
      preview?: boolean;
      verified?: boolean;
      extensionKind?: string[] | null;
      publishedBy?: {
        loginName?: string;
        fullName?: string;
        avatarUrl?: string;
        homepage?: string;
      } | null;
      downloadSizes?: Record<string, number> | null;
      files?: {
        icon?: string;
        download?: string;
        manifest?: string;
        readme?: string;
        changelog?: string;
      };
      downloads?: Record<string, string>;
    };
    let timestamp: number | null = null;
    if (typeof raw.timestamp === 'string') {
      const parsed = Date.parse(raw.timestamp);
      if (!Number.isNaN(parsed)) timestamp = parsed;
    } else if (typeof raw.timestamp === 'number') {
      timestamp = raw.timestamp;
    }
    const repositoryUrl =
      typeof raw.repository === 'string'
        ? raw.repository
        : raw.repository && typeof raw.repository.url === 'string'
          ? raw.repository.url
          : null;
    const allVersions = raw.allVersions
      ? Array.isArray(raw.allVersions)
        ? raw.allVersions
        : Object.values(raw.allVersions)
      : [];
    const resolvedNamespace = raw.namespace ?? namespace;
    const resolvedName = raw.name ?? name;
    const dependencies = (Array.isArray(raw.dependencies) ? raw.dependencies : [])
      .map((dep) => {
        if (typeof dep === 'string') return dep;
        if (dep && typeof dep.namespace === 'string' && typeof dep.extension === 'string') {
          return `${dep.namespace}.${dep.extension}`;
        }
        return '';
      })
      .filter(Boolean);
    const downloadUrl =
      typeof raw.files?.download === 'string'
        ? raw.files.download
        : raw.downloads && typeof raw.downloads.universal === 'string'
          ? raw.downloads.universal
          : '';
    return {
      id: `${resolvedNamespace}.${resolvedName}`,
      namespace: resolvedNamespace,
      namespaceDisplayName: raw.namespaceDisplayName,
      name: resolvedName,
      displayName: raw.displayName?.trim() || resolvedName,
      publisher:
        typeof raw.publisher === 'string' && raw.publisher
          ? raw.publisher
          : raw.namespaceDisplayName || resolvedNamespace,
      version: raw.version ?? '0.0.0',
      description: raw.description ?? '',
      downloads: typeof raw.downloadCount === 'number' ? raw.downloadCount : 0,
      rating: typeof raw.averageRating === 'number' ? raw.averageRating : 0,
      reviewCount: typeof raw.reviewCount === 'number' ? raw.reviewCount : 0,
      categories: stringArray(raw.categories),
      tags: stringArray(raw.tags),
      timestamp,
      license: raw.license ?? null,
      repositoryUrl,
      homepage: raw.homepage ?? null,
      bugsUrl: raw.bugs ?? null,
      engines: raw.engines && typeof raw.engines === 'object' ? raw.engines : {},
      extensionDependencies: stringArray(raw.extensionDependencies),
      dependencies,
      allVersions,
      deprecated: Boolean(raw.deprecated),
      preview: Boolean(raw.preview),
      verified: Boolean(raw.verified),
      iconUrl: typeof raw.files?.icon === 'string' ? raw.files.icon : null,
      downloadUrl,
      manifestUrl: typeof raw.files?.manifest === 'string' ? raw.files.manifest : null,
      readmeUrl: typeof raw.files?.readme === 'string' ? raw.files.readme : null,
      changelogUrl: typeof raw.files?.changelog === 'string' ? raw.files.changelog : null,
      downloadSizes: raw.downloadSizes && typeof raw.downloadSizes === 'object' ? raw.downloadSizes : undefined,
      extensionKind: stringArray(raw.extensionKind),
      publishedBy: raw.publishedBy ?? null,
      openVsxUrl: `https://open-vsx.org/extension/${encodeURIComponent(resolvedNamespace)}/${encodeURIComponent(resolvedName)}`,
      screenshots: [],
    };
  }

  async fetchText(url: string, signal?: AbortSignal): Promise<string> {
    const response = await fetch(url, { signal, headers: { Accept: 'text/plain, text/markdown, */*' } });
    if (!response.ok) throw new Error(`Open VSX file request failed (HTTP ${response.status}).`);
    return response.text();
  }

  async fetchLatestVersion(
    namespace: string,
    name: string,
    signal?: AbortSignal,
  ): Promise<string | null> {
    try {
      const response = await fetch(
        `${this.baseUrl}/${encodeURIComponent(namespace)}/${encodeURIComponent(name)}/latest`,
        { signal, headers: { Accept: 'application/json' } },
      );
      if (!response.ok) return null;
      const data = (await response.json()) as { version?: string };
      return typeof data.version === 'string' ? data.version : null;
    } catch {
      return null;
    }
  }

  async downloadVsix(
    url: string,
    onProgress?: (progress: InstallProgress) => void,
    signal?: AbortSignal,
  ): Promise<ArrayBuffer> {
    const response = await fetch(url, {
      headers: { Accept: 'application/octet-stream' },
      signal,
    });
    if (!response.ok) {
      throw new Error(`VSIX download failed (HTTP ${response.status}).`);
    }
    const declaredSize = Number(response.headers.get('content-length') ?? 0);
    if (declaredSize > MAX_VSIX_BYTES) {
      throw new Error(`Extension is too large to install (${(declaredSize / 1024 / 1024).toFixed(1)} MB).`);
    }
    if (!response.body) {
      onProgress?.({ stage: 'downloading', message: 'Downloading extension…' });
      const buffer = await response.arrayBuffer();
      if (buffer.byteLength > MAX_VSIX_BYTES) throw new Error('Extension is too large to install.');
      if (buffer.byteLength === 0) throw new Error('Downloaded VSIX is empty.');
      return buffer;
    }

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let received = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      received += value.byteLength;
      if (received > MAX_VSIX_BYTES) {
        await reader.cancel();
        throw new Error('Extension is too large to install.');
      }
      chunks.push(value);
      if (declaredSize > 0) {
        const percent = Math.min(100, Math.round((received / declaredSize) * 100));
        onProgress?.({ stage: 'downloading', message: `Downloading ${percent}%`, percent });
      } else {
        onProgress?.({
          stage: 'downloading',
          message: `Downloading ${(received / 1024 / 1024).toFixed(1)} MB`,
        });
      }
    }
    if (received === 0) throw new Error('Downloaded VSIX is empty.');
    const combined = new Uint8Array(received);
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return combined.buffer;
  }
}

export const openVsxClient = new OpenVSXClient();

/** Extracts real image URLs from a Markdown README (badges filtered out). */
export function extractScreenshotUrls(markdown: string, baseUrl?: string | null): string[] {
  if (!markdown) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string): void => {
    let value = raw.trim().replace(/^<|>$/g, '');
    if (!value) return;
    if (value.startsWith('data:')) return;
    if (/shields\.io|badgen\.net|badge|travis-ci|coveralls|codecov|github\.com\/.*\/actions\/workflows/i.test(value)) {
      return;
    }
    try {
      const resolved = baseUrl ? new URL(value, baseUrl).toString() : new URL(value).toString();
      if (!/^https?:\/\//i.test(resolved)) return;
      const lower = resolved.toLowerCase();
      if (!/\.(png|jpe?g|gif|webp|svg)(\?|#|$)/i.test(lower)) return;
      if (seen.has(resolved)) return;
      seen.add(resolved);
      out.push(resolved);
    } catch {
      // Ignore relative/unparseable image links.
    }
  };
  const markdownImage = /!\[[^\]]*\]\(\s*([^)\s]+)(?:\s+["'][^"']*["'])?\s*\)/g;
  for (const match of markdown.matchAll(markdownImage)) {
    push(match[1] ?? '');
    if (out.length >= 8) return out;
  }
  const htmlImage = /<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi;
  for (const match of markdown.matchAll(htmlImage)) {
    push(match[1] ?? '');
    if (out.length >= 8) return out;
  }
  return out;
}

// Backwards-compatible function exports used by older imports.
export async function searchOpenVsx(
  query: string,
  options: OpenVsxSearchOptions = {},
): Promise<OpenVsxSearchResult> {
  return openVsxClient.search(query, options);
}

export async function fetchOpenVsxDetails(
  namespace: string,
  name: string,
  signal?: AbortSignal,
): Promise<OpenVsxExtensionDetails> {
  return openVsxClient.fetchDetails(namespace, name, signal);
}
