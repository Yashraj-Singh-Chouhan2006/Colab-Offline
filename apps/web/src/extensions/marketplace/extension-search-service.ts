import { OpenVSXClient, openVsxClient } from './open-vsx-client';
import {
  DiscoverQueryOptions,
  OpenVsxSearchOptions,
  OpenVsxSearchResult,
  RemoteExtension,
} from './types';

export interface DiscoverSections {
  featured: RemoteExtension[];
  popular: RemoteExtension[];
  recentlyUpdated: RemoteExtension[];
  recommended: RemoteExtension[];
  errors: string[];
}

interface CacheEntry {
  expiresAt: number;
  result: OpenVsxSearchResult;
}

const CACHE_TTL_MS = 2 * 60 * 1000;

/** ExtensionSearchService: cached Open VSX search + discover feeds. */
export class ExtensionSearchService {
  private readonly cache = new Map<string, CacheEntry>();

  constructor(private readonly client: OpenVSXClient = openVsxClient) {}

  private cacheKey(query: string, options: OpenVsxSearchOptions): string {
    return JSON.stringify({
      query: query.trim().toLowerCase(),
      category: options.category ?? '',
      sortBy: options.sortBy ?? 'downloadCount',
      size: options.size ?? 20,
      offset: options.offset ?? 0,
    });
  }

  async search(query: string, options: OpenVsxSearchOptions = {}): Promise<OpenVsxSearchResult> {
    const key = this.cacheKey(query, options);
    const cached = this.cache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.result;
    const result = await this.client.search(query, options);
    this.cache.set(key, { expiresAt: Date.now() + CACHE_TTL_MS, result });
    if (this.cache.size > 80) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    return result;
  }

  invalidateCache(): void {
    this.cache.clear();
  }

  async searchByCategory(
    category: string,
    options: Omit<OpenVsxSearchOptions, 'category'> = {},
  ): Promise<OpenVsxSearchResult> {
    return this.search('', { ...options, category });
  }

  async searchMostPopular(options: DiscoverQueryOptions = {}): Promise<OpenVsxSearchResult> {
    return this.search('', {
      category: options.category === 'All' ? undefined : options.category,
      sortBy: 'downloadCount',
      size: options.size ?? 12,
      signal: options.signal,
    });
  }

  async searchRecentlyUpdated(options: DiscoverQueryOptions = {}): Promise<OpenVsxSearchResult> {
    return this.search('', {
      category: options.category === 'All' ? undefined : options.category,
      sortBy: 'timestamp',
      size: options.size ?? 12,
      signal: options.signal,
    });
  }

  async searchTopRated(options: DiscoverQueryOptions = {}): Promise<OpenVsxSearchResult> {
    return this.search('', {
      category: options.category === 'All' ? undefined : options.category,
      sortBy: 'rating',
      size: options.size ?? 12,
      signal: options.signal,
    });
  }

  async searchRecommended(options: DiscoverQueryOptions = {}): Promise<OpenVsxSearchResult> {
    // Real registry query focused on things that work great in OfflineMesh:
    // snippets, themes and formatters, ranked by popularity.
    return this.search('snippets themes formatter', {
      category: options.category === 'All' ? undefined : options.category,
      sortBy: 'downloadCount',
      size: options.size ?? 12,
      signal: options.signal,
    });
  }

  /** Fetches all discover feeds in parallel, tolerating partial failures. */
  async fetchDiscoverSections(signal?: AbortSignal): Promise<DiscoverSections> {
    const errors: string[] = [];
    const guard = async (label: string, promise: Promise<OpenVsxSearchResult>): Promise<RemoteExtension[]> => {
      try {
        return (await promise).extensions;
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') throw err;
        errors.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
        return [];
      }
    };
    const [featured, popular, recentlyUpdated, recommended] = await Promise.all([
      guard('Featured', this.searchTopRated({ size: 12, signal })),
      guard('Popular', this.searchMostPopular({ size: 12, signal })),
      guard('Recently updated', this.searchRecentlyUpdated({ size: 12, signal })),
      guard('Recommended', this.searchRecommended({ size: 12, signal })),
    ]);
    if (
      errors.length === 4 &&
      featured.length + popular.length + recentlyUpdated.length + recommended.length === 0
    ) {
      throw new Error(errors[0] ?? 'Could not load the Open VSX marketplace.');
    }
    return { featured, popular, recentlyUpdated, recommended, errors };
  }
}

export const extensionSearchService = new ExtensionSearchService();
