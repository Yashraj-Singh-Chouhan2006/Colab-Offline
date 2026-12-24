/** Shared marketplace types (registry metadata, installed records, compatibility). */

export interface ExtensionSnippet {
  label: string;
  detail: string;
  info: string;
  template: string;
  /** Language ids from `detectLanguage`, or `*` for every file type. */
  languages: string[];
}

export interface MarketplaceExtension {
  id: string;
  name: string;
  publisher: string;
  version: string;
  category: 'Languages' | 'Snippets' | 'Themes' | 'Tools' | 'Collaboration';
  description: string;
  downloads: string;
  rating: number;
  tags: string[];
  contributes: {
    snippets?: ExtensionSnippet[];
  };
}

export type OpenVsxSort = 'downloadCount' | 'rating' | 'timestamp' | 'name';

export interface RemoteExtension {
  id: string;
  namespace: string;
  name: string;
  displayName: string;
  publisher: string;
  version: string;
  description: string;
  downloads: number;
  rating: number;
  reviewCount: number;
  categories: string[];
  tags: string[];
  iconUrl: string | null;
  downloadUrl: string;
  deprecated: boolean;
}

export interface InstalledTheme {
  label: string;
  dark: boolean;
  vars: Record<string, string>;
}

export interface InstalledRemoteExtension {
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
  installedAt: number;
  snippets: ExtensionSnippet[];
  themeCount: number;
  themes?: InstalledTheme[];
  sizeBytes: number;
  /** Runtime (JS extension host) metadata extracted from package.json. */
  main?: string;
  moduleType?: 'cjs' | 'esm';
  hasRuntime?: boolean;
  commands?: import('../vsix').ParsedCommandContribution[];
  languages?: import('../vsix').ParsedLanguageContribution[];
  /** Set when installed from a local .vsix file (no registry update checks). */
  source?: 'openvsx' | 'local';
  /** Registry metadata captured at install time (for dependency checks). */
  extensionDependencies?: string[];
  engines?: Record<string, string>;
}

export interface OpenVsxSearchResult {
  totalSize: number;
  extensions: RemoteExtension[];
}

export interface OpenVsxPublisher {
  loginName?: string;
  fullName?: string;
  avatarUrl?: string;
  homepage?: string;
}

export interface OpenVsxExtensionDetails {
  id: string;
  namespace: string;
  namespaceDisplayName?: string;
  name: string;
  displayName: string;
  publisher: string;
  version: string;
  description: string;
  downloads: number;
  rating: number;
  reviewCount: number;
  categories: string[];
  tags: string[];
  timestamp: number | null;
  license: string | null;
  repositoryUrl: string | null;
  homepage: string | null;
  bugsUrl: string | null;
  engines: Record<string, string>;
  extensionDependencies: string[];
  dependencies: string[];
  allVersions: string[];
  deprecated: boolean;
  preview: boolean;
  verified: boolean;
  iconUrl: string | null;
  downloadUrl: string;
  manifestUrl: string | null;
  readmeUrl: string | null;
  changelogUrl: string | null;
  downloadSizes?: Record<string, number>;
  extensionKind: string[];
  publishedBy?: OpenVsxPublisher | null;
  openVsxUrl: string;
  /** Preview images discovered from the registry README (never fabricated). */
  screenshots: string[];
}

export interface OpenVsxSearchOptions {
  category?: string;
  sortBy?: OpenVsxSort;
  size?: number;
  offset?: number;
  signal?: AbortSignal;
  includeAllVersions?: boolean;
}

export type CompatibilityLevel = 'full' | 'partial' | 'runtime-only' | 'incompatible';

export interface CompatibilityReport {
  level: CompatibilityLevel;
  usable: boolean;
  snippets: boolean;
  themes: boolean;
  prettier: boolean;
  runtime: boolean;
  runtimeNotExecuted: boolean;
  engineCompatible: boolean | null;
  requiredEngine: string | null;
  installedEngine: string;
  missingDependencies: string[];
  warnings: string[];
  summary: string;
}

export interface DiscoverQueryOptions {
  category?: string;
  size?: number;
  signal?: AbortSignal;
}

export interface MarketplaceSourceResult {
  extensions: RemoteExtension[];
  totalSize: number;
  error?: string;
}

export interface InstallProgress {
  stage:
    | 'validating'
    | 'resolving-dependencies'
    | 'downloading'
    | 'verifying'
    | 'installing'
    | 'activating'
    | 'done';
  message: string;
  percent?: number;
  dependencyOf?: string;
}

export interface InstallOptions {
  /** Install missing extensionDependencies first (recursively, with a guard). */
  installDependencies?: boolean;
  onProgress?: (progress: InstallProgress) => void;
  signal?: AbortSignal;
  /** Internal dependency recursion depth guard. */
  depth?: number;
}
