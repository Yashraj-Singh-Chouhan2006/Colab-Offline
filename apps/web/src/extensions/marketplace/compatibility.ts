import {
  CompatibilityLevel,
  CompatibilityReport,
  InstalledRemoteExtension,
  OpenVsxExtensionDetails,
  RemoteExtension,
} from './types';

/** VS Code API shim version exposed by the in-app extension host. */
export const IDE_VSCODE_ENGINE_VERSION = '1.85.0';
export const PRETTIER_EXTENSION_ID = 'esbenp.prettier-vscode';

function parseSemver(value: string): [number, number, number] | null {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(value.trim());
  if (!match) return null;
  return [Number(match[1] ?? 0), Number(match[2] ?? 0), Number(match[3] ?? 0)];
}

export function compareVersions(a: string, b: string): number {
  const left = parseSemver(a);
  const right = parseSemver(b);
  if (!left || !right) return a.localeCompare(b);
  for (let i = 0; i < 3; i += 1) {
    if (left[i]! !== right[i]!) return left[i]! - right[i]!;
  }
  return 0;
}

export function isNewerVersion(candidate: string, current: string): boolean {
  return compareVersions(candidate, current) > 0;
}

function compareTuple(a: [number, number, number], b: [number, number, number]): number {
  for (let i = 0; i < 3; i += 1) {
    if (a[i]! !== b[i]!) return a[i]! - b[i]!;
  }
  return 0;
}

function satisfiesComparator(version: [number, number, number], token: string): boolean | null {
  const trimmed = token.trim();
  if (!trimmed || trimmed === '*' || trimmed.toLowerCase() === 'x') return true;
  const match = /^(\^|~|>=|<=|>|<|=)?\s*v?(\d+)(?:\.(\d+|x|\*))?(?:\.(\d+|x|\*))?/i.exec(trimmed);
  if (!match) return null;
  const operator = match[1] ?? '';
  const major = Number(match[2]);
  const minorRaw = match[3];
  const patchRaw = match[4];
  const wildcard = minorRaw === 'x' || minorRaw === '*' || patchRaw === 'x' || patchRaw === '*';
  const minor = minorRaw && !/x|\*/i.test(minorRaw) ? Number(minorRaw) : 0;
  const patch = patchRaw && !/x|\*/i.test(patchRaw) ? Number(patchRaw) : 0;
  const target: [number, number, number] = [major, minor, patch];
  switch (operator) {
    case '^': {
      const upper: [number, number, number] =
        major > 0
          ? [major + 1, 0, 0]
          : minor > 0
            ? [0, minor + 1, 0]
            : [0, 0, patch + 1];
      return compareTuple(version, target) >= 0 && compareTuple(version, upper) < 0;
    }
    case '~': {
      const upper: [number, number, number] = [major, minor + 1, 0];
      return compareTuple(version, target) >= 0 && compareTuple(version, upper) < 0;
    }
    case '>=':
      return compareTuple(version, target) >= 0;
    case '<=':
      return compareTuple(version, target) <= 0;
    case '>':
      return compareTuple(version, target) > 0;
    case '<':
      return compareTuple(version, target) < 0;
    case '=':
      return wildcard ? version[0] === major : compareTuple(version, target) === 0;
    default:
      if (wildcard) return version[0] === major;
      return compareTuple(version, target) === 0;
  }
}

/** Lightweight semver range check for `engines.vscode` declarations. */
export function engineSatisfies(range: string | null | undefined, engine = IDE_VSCODE_ENGINE_VERSION): boolean | null {
  if (!range || !range.trim()) return null;
  const current = parseSemver(engine);
  if (!current) return null;
  const branches = range.split('||');
  let parsedAny = false;
  for (const branch of branches) {
    const parts = branch.trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) continue;
    let branchOk = true;
    for (const part of parts) {
      const result = satisfiesComparator(current, part);
      if (result === null) continue;
      parsedAny = true;
      if (!result) branchOk = false;
    }
    if (branchOk) return true;
  }
  return parsedAny ? false : null;
}

export interface CompatibilityInput {
  id: string;
  categories: string[];
  tags: string[];
  engines?: Record<string, string> | null;
  extensionDependencies?: string[] | null;
}

export function classifyExtension(
  ext: Pick<RemoteExtension, 'id' | 'categories' | 'tags'> & Partial<Pick<RemoteExtension, 'version'>>,
  installedRecord?: InstalledRemoteExtension,
  extra?: {
    details?: Pick<OpenVsxExtensionDetails, 'engines' | 'extensionDependencies' | 'dependencies'> | null;
    installedIds?: string[];
  },
): CompatibilityReport {
  const cats = ext.categories.join(' ').toLowerCase();
  const tags = ext.tags.join(' ').toLowerCase();
  const prettier = ext.id === PRETTIER_EXTENSION_ID;
  const snippets =
    /\bsnippets?\b/.test(cats) ||
    /\bsnippets?\b/.test(tags) ||
    Boolean(installedRecord && installedRecord.snippets.length > 0);
  const themes =
    /\bthemes?\b/.test(cats) ||
    /\bthemes?\b/.test(tags) ||
    Boolean(installedRecord && installedRecord.themeCount > 0);
  const runtime = Boolean(installedRecord && installedRecord.hasRuntime);
  const runtimeCategory =
    /(programming languages|debuggers|linters|formatters|extension packs|language packs|keymaps|notebooks|scm providers|testing|other)/.test(
      cats,
    );
  const runtimeNotExecuted = runtimeCategory && !prettier && !themes && !runtime;

  const requiredEngine =
    extra?.details?.engines?.vscode ??
    installedRecord?.engines?.vscode ??
    null;
  const engineCompatible = engineSatisfies(requiredEngine);
  const declaredDeps =
    extra?.details?.extensionDependencies ??
    installedRecord?.extensionDependencies ??
    [];
  const installedIdSet = new Set(extra?.installedIds ?? []);
  const missingDependencies = declaredDeps.filter((dep) => !installedIdSet.has(dep));

  const warnings: string[] = [];
  if (engineCompatible === false) {
    warnings.push(
      `Declares VS Code engine ${requiredEngine}; OfflineMesh targets ${IDE_VSCODE_ENGINE_VERSION}. Basic APIs may still work.`,
    );
  }
  if (missingDependencies.length > 0) {
    warnings.push(`Requires extension dependencies: ${missingDependencies.join(', ')}.`);
  }
  if (runtimeNotExecuted) {
    warnings.push('Language server / Node-only runtime code is not executed in the browser extension host.');
  }

  const usable = snippets || themes || prettier || runtime;
  let level: CompatibilityLevel;
  if (usable) {
    if (runtimeNotExecuted || missingDependencies.length > 0 || (runtime && engineCompatible === false)) {
      level = 'partial';
    } else {
      level = 'full';
    }
  } else if (runtimeNotExecuted) {
    level = 'runtime-only';
  } else {
    level = 'incompatible';
  }

  let summary: string;
  if (usable) {
    const parts: string[] = [];
    if (prettier) parts.push('Prettier formatter engine');
    if (snippets) parts.push('snippets in IntelliSense');
    if (themes) parts.push('color themes');
    if (runtime) parts.push('extension runtime (commands/providers)');
    summary = parts.join(' + ');
    if (runtimeNotExecuted) summary += ' — language server/runtime not executed';
    if (engineCompatible === false) summary += ` — built for VS Code ${requiredEngine}`;
    if (missingDependencies.length > 0) summary += ` — missing ${missingDependencies.join(', ')}`;
  } else if (runtimeNotExecuted) {
    summary = 'Requires the VS Code extension runtime (not executed in OfflineMesh browser host)';
  } else {
    summary = 'Nothing runnable in OfflineMesh — no snippets/themes/runtime entry';
  }

  return {
    level,
    usable,
    snippets,
    themes,
    prettier,
    runtime,
    runtimeNotExecuted,
    engineCompatible,
    requiredEngine,
    installedEngine: IDE_VSCODE_ENGINE_VERSION,
    missingDependencies,
    warnings,
    summary,
  };
}

/** Class wrapper kept for architectural symmetry and future rule extensions. */
export class ExtensionCompatibilityChecker {
  readonly engineVersion: string;

  constructor(engineVersion: string = IDE_VSCODE_ENGINE_VERSION) {
    this.engineVersion = engineVersion;
  }

  check(
    ext: Pick<RemoteExtension, 'id' | 'categories' | 'tags'> & Partial<Pick<RemoteExtension, 'version'>>,
    installedRecord?: InstalledRemoteExtension,
    extra?: {
      details?: Pick<OpenVsxExtensionDetails, 'engines' | 'extensionDependencies' | 'dependencies'> | null;
      installedIds?: string[];
    },
  ): CompatibilityReport {
    return classifyExtension(ext, installedRecord, extra);
  }

  checkEngine(range: string | null | undefined): boolean | null {
    return engineSatisfies(range, this.engineVersion);
  }
}

export const extensionCompatibilityChecker = new ExtensionCompatibilityChecker();
